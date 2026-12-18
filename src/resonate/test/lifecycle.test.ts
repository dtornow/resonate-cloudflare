import { readFileSync } from "node:fs";
import { quickjs, quickjsBundle } from "../quickjs.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { isValidId, joinId, parentOf, uuidv5 } from "../id.js";
import { CanceledError, TimeoutError, constant, createExecution, executeUntilBlocked, exponential, linear, options, type Context, type Future, type Workflow } from "../sdk.js";
import { Store, type OutboxEntry, type PromiseRecord, type SqlLike } from "../store.js";

function makeSql(): SqlLike {
  const db = new DatabaseSync(":memory:");
  return {
    exec(query: string, ...bindings: unknown[]) {
      if (bindings.length === 0 && query.includes("CREATE TABLE")) {
        db.exec(query);
        return { toArray: () => [] };
      }
      const stmt = db.prepare(query);
      const args = bindings as (string | number | null | Uint8Array)[];
      if (/^\s*SELECT\b|\bRETURNING\b/i.test(query)) {
        return { toArray: () => stmt.all(...args) };
      }
      stmt.run(...args);
      return { toArray: () => [] };
    },
  };
}

class FakeDo {
  readonly store: Store;
  private runCount = 0;

  constructor(
    readonly id: string,
    private cluster: FakeCluster,
    retentionMs = 10_000,
  ) {
    const sql = makeSql();
    Store.migrate(sql);
    this.store = new Store(sql, id, undefined, retentionMs);
  }

  async create(req: { id?: string; param?: unknown; tags?: Record<string, string>; timeoutAt?: number }): Promise<PromiseRecord> {
    const id = req.id ?? this.id;
    const { promise, created } = this.store.createPromiseInternal(
      id,
      req.param,
      req.tags ?? {},
      req.timeoutAt ?? this.cluster.now + 60_000,
      this.cluster.now,
    );
    if (created && id === this.id && promise.state === "pending" && this.workflowOf(promise)) {
      await this.run();
    }
    return this.store.getInternal(id)!;
  }

  async settle(id: string, state: "resolved" | "rejected" | "rejected_canceled", value?: unknown): Promise<PromiseRecord | undefined> {
    const res = this.store.settlePromiseInternal(id, state, value, this.cluster.now);
    if (res.wake) await this.run();
    return res.promise;
  }

  registerCallback(id: string, address: string) {
    return this.store.registerCallbackExternal(id, address);
  }

  async execute(promise?: PromiseRecord): Promise<void> {
    let wake = promise === undefined;
    if (promise && promise.state !== "pending") {
      if (this.store.settlePromiseExternal(promise.id, promise.state, promise.value, promise.settledAt ?? this.cluster.now, this.cluster.now)) {
        wake = true;
      }
    }
    if (wake) await this.run();
  }

  async alarm(): Promise<void> {
    const s = this.store.sweep(this.cluster.now);
    if (s.wake) await this.run();
  }

  async flushOutbox(drop = false): Promise<OutboxEntry[]> {
    const { entries, wake } = this.store.claimOutbox(this.cluster.now);
    if (wake) await this.run();
    if (drop) return entries;
    for (const e of entries) await this.deliver(e);
    return entries;
  }

  private async deliver(entry: OutboxEntry): Promise<void> {
    const name = entry.address.slice("do://RESONATE/".length);
    const peer = this.cluster.get(name);
    if (entry.kind === "create") {
      const p = entry.payload as { id: string; param: unknown; tags: Record<string, string>; timeoutAt: number };
      const res = await peer.create(p);
      this.store.confirmOutbox(entry.key);
      if (res.state !== "pending") {
        if (this.store.settlePromiseExternal(res.id, res.state, res.value, res.settledAt ?? this.cluster.now, this.cluster.now)) await this.run();
      }
    } else if (entry.kind === "registerCallback") {
      const p = entry.payload as { id: string; address: string };
      const res = peer.registerCallback(p.id, p.address);
      this.store.confirmOutbox(entry.key);
      if (!res) {
        if (this.store.settlePromiseExternal(p.id, "rejected", "External promise not found", this.cluster.now, this.cluster.now)) await this.run();
      } else if (res.state !== "pending") {
        if (this.store.settlePromiseExternal(res.id, res.state, res.value, res.settledAt ?? this.cluster.now, this.cluster.now)) {
          await this.run();
        }
      }
    } else if (entry.kind === "execute") {
      const p = entry.payload as { promise: PromiseRecord };
      await peer.execute(p.promise);
      this.store.confirmOutbox(entry.key);
    }
  }

  private workflowOf(p: PromiseRecord): { fn: Workflow<unknown>; args: unknown[] } | undefined {
    const param = p.param as { func?: string; args?: unknown[] } | undefined;
    if (!param?.func) return undefined;
    const fn: Workflow<unknown> | undefined = Object.hasOwn(this.cluster.workflows, param.func) ? this.cluster.workflows[param.func] : undefined;
    return fn ? { fn, args: param.args ?? [] } : undefined;
  }

  async run(): Promise<void> {
    const root = this.store.getInternal(this.id);
    if (!root || root.state !== "pending") return;
    const wf = this.workflowOf(root);
    if (!wf) return;
    if (!this.store.acquireTask(this.cluster.now, 30_000)) return;
    this.runCount++;
    const outcome = await executeUntilBlocked({
      store: this.store,
      now: () => this.cluster.now,
      env: {},
      service: "RESONATE",
      workflow: wf.fn,
      args: wf.args,
    });
    if (outcome.kind === "halted") this.store.haltTask(outcome.reason);
    else if (outcome.kind === "blocked") this.store.suspendTask();
  }

  get runs() {
    return this.runCount;
  }
}

class FakeCluster {
  now = 1_000_000;
  dos = new Map<string, FakeDo>();

  constructor(readonly workflows: Record<string, Workflow<unknown>>) {}

  get(id: string): FakeDo {
    let d = this.dos.get(id);
    if (!d) {
      d = new FakeDo(id, this);
      this.dos.set(id, d);
    }
    return d;
  }

  async drainOutboxes(): Promise<void> {
    for (let round = 0; round < 10; round++) {
      let moved = false;
      for (const d of [...this.dos.values()]) {
        const claimed = await d.flushOutbox();
        if (claimed.length > 0) moved = true;
      }
      if (!moved) break;
    }
  }
}

function* checkTypes(ctx: Context<unknown, { label: (n: number) => Promise<string> }>) {
  const double = (_: Context, n: number) => n * 2;
  const a = yield* ctx.beginRun(double, 2, options({ timeout: 100 }));
  const b = yield* ctx.beginRpc("label", 2);
  const pair: readonly [number, string] = [yield* a, yield* b];
  // @ts-expect-error local arguments must match the function
  ctx.run(double, "2");
  // @ts-expect-error options must not be passed as a plain extra argument
  ctx.beginRun(double, 2, { timeout: 100 });
  // @ts-expect-error typed RPC arguments must match the contract
  ctx.rpc("label", false);
  // @ts-expect-error unknown RPC name
  ctx.beginRpc("missing");
  // @ts-expect-error only RPCs accept explicit IDs
  ctx.run(double, 2, options({ id: "1", timeout: 100 }));
  // @ts-expect-error promise IDs are positional, even with wrapped options
  ctx.promise(options({ id: "signal", timeout: 100 }));
  // @ts-expect-error sleep has no ID option
  ctx.sleep(10, { id: "timer" });
  return pair;
}

async function main() {
  const stepCalls: string[] = [];

  const workflows: Record<string, Workflow<unknown>> = {
    *countdown(ctx: Context, n: number) {
      const log: number[] = [];
      for (let i = n; i > 0; i--) {
        const v = yield* ctx.run(() => {
          stepCalls.push(`cd:${ctx.id}:${i}`);
          return i;
        });
        log.push(v);
        yield* ctx.sleep(1000);
      }
      return log;
    },

    *double(ctx: Context, x: number) {
      return yield* ctx.run(() => x * 2);
    },

    *fanout(ctx: Context, xs: number[]) {
      const futures = [];
      for (const x of xs) futures.push(yield* ctx.beginRpc<number>("double", x));
      const results = [];
      for (const f of futures) results.push(yield* f);
      return results;
    },

    *singleRpc(ctx: Context, x: number) {
      const f = yield* ctx.beginRpc<number>("double", x);
      return yield* f;
    },

    *implicitJoin(ctx: Context, x: number) {
      const f = yield* ctx.beginRpc<number>("double", x);
      return f.id;
    },

    *approval(ctx: Context) {
      const p = yield* ctx.promise<string>({ timeout: 5000 });
      return yield* p;
    },

    *earlySettle(ctx: Context) {
      yield* ctx.sleep(500);
      const p = yield* ctx.promise<string>();
      return yield* p;
    },

    *rpcWithOverride(ctx: Context, childId: string, x: number) {
      return yield* ctx.rpc<number>("double", x, options({ id: childId }));
    },

    *nestedRun(ctx: Context, x: number) {
      return yield* ctx.run(function* (sub: Context) {
        const a = yield* sub.run(() => x + 1);
        yield* sub.sleep(500);
        const b = yield* sub.run(() => a * 10);
        return b;
      });
    },

    *catchStepError(ctx: Context) {
      try {
        yield* ctx.run(() => {
          throw new Error("boom");
        });
        return "unreachable";
      } catch (e) {
        return `caught:${(e as Error).message}`;
      }
    },

    *parallelBeginRun(ctx: Context) {
      const order: string[] = [];
      const a = yield* ctx.beginRun(async () => {
        order.push("a:start");
        await new Promise((r) => setTimeout(r, 30));
        order.push("a:end");
        return 10;
      });
      const b = yield* ctx.beginRun(async () => {
        order.push("b:start");
        await new Promise((r) => setTimeout(r, 5));
        order.push("b:end");
        return 20;
      });
      const vals = [yield* a, yield* b];
      return { vals, order };
    },

    *beginRunMixedSleep(ctx: Context) {
      const slow = yield* ctx.beginRun(function* (sub: Context) {
        yield* sub.sleep(500);
        return yield* sub.run(() => {
          stepCalls.push("br:slow");
          return "slow-ok";
        });
      });
      const fast = yield* ctx.beginRun(() => {
        stepCalls.push("br:fast");
        return "fast-ok";
      });
      return [yield* slow, yield* fast];
    },

    *fooStructured(ctx: Context) {
      const bars = [];
      for (let i = 1; i <= 10; i++) {
        bars.push(
          yield* ctx.beginRun(function* bar(bctx: Context, n: number) {
            yield* bctx.beginRun(function* bg(bgCtx: Context) {
              yield* bgCtx.sleep(500);
              return yield* bgCtx.run(() => {
                stepCalls.push(`bg:${n}`);
                return n;
              });
            });
            const baz = yield* bctx.beginRun(function* bazFn(zctx: Context) {
              const internal = yield* zctx.beginRun(async () => {
                await new Promise((r) => setTimeout(r, 5));
                return n * 10;
              });
              const rpc = yield* zctx.beginRpc<number>("double", n);
              const rv = yield* rpc;
              const iv = yield* internal;
              return rv + iv;
            });
            return yield* baz;
          }, i),
        );
      }
      const results = [];
      for (const f of bars) results.push(yield* f);
      return results;
    },
  };

  {
    const c = new FakeCluster(workflows);
    const d = c.get("cd1");
    await d.create({ param: { func: "countdown", args: [3] } });
    assert.equal(d.store.getInternal("cd1")!.state, "pending");
    assert.deepEqual(stepCalls, ["cd:cd1:3"]);
    c.now += 1000;
    await d.alarm();
    assert.deepEqual(stepCalls, ["cd:cd1:3", "cd:cd1:2"]);
    c.now += 1000;
    await d.alarm();
    assert.deepEqual(stepCalls, ["cd:cd1:3", "cd:cd1:2", "cd:cd1:1"]);
    c.now += 1000;
    await d.alarm();
    const done = d.store.getInternal("cd1")!;
    assert.equal(done.state, "resolved");
    assert.deepEqual(done.value, [3, 2, 1]);
    assert.equal(stepCalls.length, 3);
  }

  {
    const c = new FakeCluster(workflows);
    const d = c.get("nested1");
    await d.create({ param: { func: "nestedRun", args: [4] } });
    assert.equal(d.store.getInternal("nested1")!.state, "pending");
    c.now += 500;
    await d.alarm();
    assert.equal(d.store.getInternal("nested1")!.state, "resolved");
    assert.equal(d.store.getInternal("nested1")!.value, 50);
  }

  {
    const c = new FakeCluster(workflows);
    const d = c.get("err1");
    await d.create({ param: { func: "catchStepError", args: [] } });
    assert.equal(d.store.getInternal("err1")!.state, "resolved");
    assert.equal(d.store.getInternal("err1")!.value, "caught:boom");
  }

  {
    const c = new FakeCluster(workflows);
    const d = c.get("fan1");
    await d.create({ param: { func: "fanout", args: [[1, 2, 3]] } });
    assert.equal(d.store.getInternal("fan1")!.state, "pending");
    const expectedFirst = await uuidv5("fan1:1");
    assert.ok(d.store.getExternal(expectedFirst));
    await c.drainOutboxes();
    assert.ok(c.dos.has(expectedFirst));
    assert.equal(d.store.getInternal("fan1")!.state, "resolved");
    assert.deepEqual(d.store.getInternal("fan1")!.value, [2, 4, 6]);
  }

  {
    const c = new FakeCluster(workflows);
    const d = c.get("single1");
    await d.create({ param: { func: "singleRpc", args: [7] } });
    await c.drainOutboxes();
    assert.equal(d.store.getInternal("single1")!.value, 14);
  }

  {
    const c = new FakeCluster(workflows);
    const d = c.get("implicit");
    await d.create({ param: { func: "implicitJoin", args: [9] } });
    assert.equal(d.store.getInternal(d.id)!.state, "pending");
    assert.equal(d.store.getTask()!.state, "suspended");
    await c.drainOutboxes();
    const childId = await uuidv5("implicit:1");
    assert.equal(d.store.getInternal(d.id)!.value, childId);
    assert.equal(d.store.getExternal(childId)!.value, 18);
  }

  {
    const c = new FakeCluster({
      *parent(ctx: Context, throws: boolean) {
        yield* ctx.beginRpc("approval", options({ id: "approval-child" }));
        if (throws) throw new Error("parent failure");
        return "parent result";
      },
      approval: workflows.approval,
    });
    for (const throws of [true, false]) {
      const d = c.get(String(throws));
      await d.create({ param: { func: "parent", args: [throws] } });
    }
    await c.drainOutboxes();
    const child = c.get("approval-child");
    assert.equal(child.store.getInternal(child.id)!.state, "pending");
    for (const id of ["true", "false"]) assert.equal(c.get(id).store.getTask()!.state, "suspended");
    await child.settle("approval-child:1", "rejected", "child failure");
    await c.drainOutboxes();
    const failed = c.get("true").store.getInternal("true")!;
    const succeeded = c.get("false").store.getInternal("false")!;
    assert.equal(failed.state, "rejected");
    assert.equal(failed.value, "parent failure");
    assert.equal(succeeded.state, "resolved");
    assert.equal(succeeded.value, "parent result");
  }

  {
    const c = new FakeCluster(workflows);
    const a = c.get("raceA");
    await a.create({ param: { func: "rpcWithOverride", args: ["shared-child", 21] } });
    const nextBefore = a.store.nextAlarm();
    assert.equal(nextBefore, c.now);
    const dropped = await a.flushOutbox(true);
    assert.equal(dropped.length, 1);
    assert.equal(dropped[0].kind, "create");
    const nextAfterDrop = a.store.nextAlarm()!;
    assert.ok(nextAfterDrop > c.now, "nextAlarm must not spin on blocked registerCallback");

    await c.get("shared-child").create({ param: { func: "double", args: [21] } });
    assert.equal(c.get("shared-child").store.getInternal("shared-child")!.state, "resolved");

    c.now = nextAfterDrop;
    await c.drainOutboxes();
    assert.equal(a.store.getInternal("raceA")!.state, "resolved");
    assert.equal(a.store.getInternal("raceA")!.value, 42);
  }

  {
    const c = new FakeCluster(workflows);
    const a = c.get("dupA");
    await a.create({ param: { func: "rpcWithOverride", args: ["child-dup", 5] } });
    await c.drainOutboxes();
    assert.equal(a.store.getInternal("dupA")!.value, 10);
    const runsBefore = a.runs;
    await a.execute(c.get("child-dup").store.getInternal("child-dup")!);
    assert.equal(a.runs, runsBefore);
  }

  {
    const c = new FakeCluster(workflows);
    const a = c.get("hitl1");
    await a.create({ param: { func: "approval", args: [] } });
    assert.equal(a.store.getInternal("hitl1")!.state, "pending");
    await a.settle("hitl1:1", "resolved", "yes-approved");
    assert.equal(a.store.getInternal("hitl1")!.state, "resolved");
    assert.equal(a.store.getInternal("hitl1")!.value, "yes-approved");
  }

  {
    const c = new FakeCluster(workflows);
    const a = c.get("hitl-to");
    await a.create({ param: { func: "approval", args: [] } });
    c.now += 5000;
    await a.alarm();
    assert.equal(a.store.getInternal("hitl-to")!.state, "rejected");
    assert.equal(a.store.getInternal("hitl-to")!.value, "rejected_timedout");
  }

  {
    const c = new FakeCluster(workflows);
    const a = c.get("early1");
    await a.create({ param: { func: "earlySettle", args: [] } });
    await a.create({ id: "early1:2", tags: { "resonate:external": "true" } });
    const runsBefore = a.runs;
    await a.settle("early1:2", "resolved", "pre-settled");
    assert.equal(a.runs, runsBefore, "early settle must not spuriously wake workflow");
    c.now += 500;
    await a.alarm();
    assert.equal(a.store.getInternal("early1")!.state, "resolved");
    assert.equal(a.store.getInternal("early1")!.value, "pre-settled");
  }

  {
    const c = new FakeCluster(workflows);
    const b2 = c.get("gc-pending");
    await b2.create({ tags: { "resonate:external": "true" } });
    b2.registerCallback("gc-pending", "do://RESONATE/parent");
    await b2.settle("gc-pending", "resolved", "ok");
    c.now += 20_000;
    await b2.alarm();
    assert.ok(b2.store.getInternal("gc-pending"), "GC must wait while outbox execute is pending");
    await b2.flushOutbox();
    await b2.alarm();
    assert.equal(b2.store.getInternal("gc-pending"), undefined, "GC must collect once outbox is confirmed");
  }

  {
    const c = new FakeCluster(workflows);
    const d = c.get("br-par");
    await d.create({ param: { func: "parallelBeginRun", args: [] } });
    const done = d.store.getInternal("br-par")!;
    assert.equal(done.state, "resolved");
    const val = done.value as { vals: number[]; order: string[] };
    assert.deepEqual(val.vals, [10, 20]);
    assert.equal(val.order[0], "a:start");
    assert.equal(val.order[1], "b:start");
    assert.equal(val.order[2], "b:end");
    assert.equal(val.order[3], "a:end");
  }

  {
    const c = new FakeCluster(workflows);
    const d = c.get("br-mix");
    await d.create({ param: { func: "beginRunMixedSleep", args: [] } });
    assert.equal(d.store.getInternal("br-mix")!.state, "pending");
    assert.equal(stepCalls.filter((s) => s === "br:fast").length, 1);
    c.now += 500;
    await d.alarm();
    const done = d.store.getInternal("br-mix")!;
    assert.equal(done.state, "resolved");
    assert.deepEqual(done.value, ["slow-ok", "fast-ok"]);
    assert.equal(stepCalls.filter((s) => s === "br:fast").length, 1, "fast beginRun must be memoized across replay");
    assert.equal(stepCalls.filter((s) => s === "br:slow").length, 1);
  }

  {
    const c = new FakeCluster(workflows);
    const d = c.get("foo1");
    await d.create({ param: { func: "fooStructured", args: [] } });
    await c.drainOutboxes();
    assert.equal(d.store.getInternal("foo1")!.state, "pending", "foo must stay pending while unawaited bar beginRuns sleep");
    assert.equal(d.store.getInternal("foo1:1")!.state, "pending", "bar must not settle before its unawaited beginRun settles");
    c.now += 500;
    await d.alarm();
    const done = d.store.getInternal("foo1")!;
    assert.equal(done.state, "resolved");
    assert.deepEqual(done.value, [12, 24, 36, 48, 60, 72, 84, 96, 108, 120]);
    for (let i = 1; i <= 10; i++) {
      assert.equal(stepCalls.filter((s) => s === `bg:${i}`).length, 1);
    }
  }

  {
    const c = new FakeCluster(workflows);
    const d = c.get("halt1");
    d.store.createPromiseInternal("halt1", { func: "double", args: [5] }, {}, c.now + 600_000, c.now);
    assert.equal(d.store.getTask()!.state, "pending");
    for (let i = 0; i < 5; i++) {
      assert.equal(d.store.acquireTask(c.now, 30_000), true);
      assert.equal(d.store.getTask()!.state, "acquired");
      if (i === 0) {
        c.now += 15_000;
        assert.equal(d.store.heartbeatTask(c.now, 30_000), true);
        assert.equal(d.store.getTask()!.leaseTimeoutAt, c.now + 30_000);
      }
      c.now += 30_000;
      d.store.sweep(c.now);
      if (i < 4) {
        const t = d.store.getTask()!;
        assert.equal(t.state, "pending");
        assert.equal(t.retries, i + 1);
        c.now = t.retryTimeoutAt!;
      }
    }
    const halted = d.store.getTask()!;
    assert.equal(halted.state, "halted");
    assert.equal(halted.retries, 5);
    assert.equal(halted.retryTimeoutAt, undefined);
    assert.equal(halted.leaseTimeoutAt, undefined);
    assert.equal(d.store.acquireTask(c.now, 30_000), false);

    const cont = d.store.continueTask(c.now);
    assert.equal(cont.continued, true);
    assert.equal(cont.task!.state, "pending");
    assert.equal(cont.task!.retries, 0);
    await d.run();
    assert.equal(d.store.getInternal("halt1")!.value, 10);
    assert.equal(d.store.getTask()!.state, "fulfilled");
  }

  {
    let calls = 0;
    const retryWorkflows: Record<string, Workflow<unknown>> = {
      *flaky(ctx: Context<unknown>) {
        return yield* ctx.run(
          () => {
            calls++;
            if (calls < 3) throw new Error(`boom-${calls}`);
            return "ok-on-3";
          },
          options({ retryPolicy: exponential({ delay: 1_000, maxRetries: 3 }) }),
        );
      },
      *exhaustReject(ctx: Context<unknown>) {
        try {
          return yield* ctx.run(
            () => {
              throw new Error("always-fails");
            },
            options({ retryPolicy: constant({ delay: 500, maxRetries: 2 }) }),
          );
        } catch (e) {
          return `caught:${(e as Error).message}`;
        }
      },
      *exhaustHalt(ctx: Context<unknown>) {
        const before = yield* ctx.run(() => {
          calls++;
          return "step1";
        });
        const after = yield* ctx.run(
          () => {
            if (calls < 10) throw new Error("downstream-down");
            return "step2";
          },
          options({ retryPolicy: constant({ delay: 500, maxRetries: 2 }), onExhausted: "halt" }),
        );
        return `${before}+${after}`;
      },
    };

    const c = new FakeCluster(retryWorkflows);
    const d1 = c.get("retry-ok");
    await d1.create({ param: { func: "flaky", args: [] } });
    assert.equal(d1.store.getInternal("retry-ok")!.state, "pending");
    assert.equal(d1.store.getTask()!.state, "suspended");
    assert.equal(d1.store.getInternal("retry-ok:1")!.attempts, 1);
    assert.equal(d1.store.nextAlarm(), c.now + 1_000);

    c.now += 1_000;
    await d1.alarm();
    assert.equal(d1.store.getInternal("retry-ok:1")!.attempts, 2);
    assert.equal(d1.store.nextAlarm(), c.now + 2_000);

    c.now += 2_000;
    await d1.alarm();
    assert.equal(d1.store.getInternal("retry-ok")!.state, "resolved");
    assert.equal(d1.store.getInternal("retry-ok")!.value, "ok-on-3");
    assert.equal(d1.store.getTask()!.state, "fulfilled");

    const d2 = c.get("retry-rej");
    await d2.create({ param: { func: "exhaustReject", args: [] } });
    c.now += 500;
    await d2.alarm();
    c.now += 500;
    await d2.alarm();
    assert.equal(d2.store.getInternal("retry-rej")!.state, "resolved");
    assert.equal(d2.store.getInternal("retry-rej")!.value, "caught:always-fails");

    calls = 0;
    const d3 = c.get("retry-halt");
    await d3.create({ param: { func: "exhaustHalt", args: [] } });
    c.now += 500;
    await d3.alarm();
    c.now += 500;
    await d3.alarm();
    assert.equal(d3.store.getInternal("retry-halt")!.state, "pending");
    assert.equal(d3.store.getInternal("retry-halt:2")!.state, "pending");
    assert.equal(d3.store.getTask()!.state, "halted");
    assert.equal(d3.store.getTask()!.lastError, "downstream-down");
    assert.equal(calls, 1, "step1 must not re-run");

    calls = 10;
    const cont = d3.store.continueTask(c.now);
    assert.equal(cont.continued, true);
    assert.equal(d3.store.getInternal("retry-halt:2")!.attempts, undefined);
    await d3.run();
    assert.equal(d3.store.getInternal("retry-halt")!.state, "resolved");
    assert.equal(d3.store.getInternal("retry-halt")!.value, "step1+step2");
    assert.equal(d3.store.getTask()!.state, "fulfilled");
  }

  {
    const c = new FakeCluster(workflows);
    const a = c.get("skewA");
    await a.create({ param: { func: "rpcWithOverride", args: ["skew-child", 3] } });
    assert.equal(a.store.getTask()!.state, "suspended");
    const wake = a.store.settlePromiseExternal("skew-child", "resolved", 6, c.now + 60_000, c.now);
    assert.equal(wake, true);
    assert.equal(a.store.getTask()!.state, "pending");
    assert.equal(a.store.getTask()!.retryTimeoutAt, c.now, "skewed peer settledAt must not delay task resumption");
  }

  {
    let attempts = 0;
    const unawaitedRetryWorkflows: Record<string, Workflow> = {
      *bgRetryBeforeSleep(ctx: Context) {
        const bg = yield* ctx.beginRun(
          () => {
            attempts++;
            if (attempts === 1) throw new Error("transient");
            return "bg-ok";
          },
          options({ retryPolicy: constant({ delay: 1_000, maxRetries: 2 }) }),
        );
        yield* ctx.sleep(5_000);
        return yield* bg;
      },
    };

    const c = new FakeCluster(unawaitedRetryWorkflows);
    const d = c.get("unawaited-retry");
    await d.create({ param: { func: "bgRetryBeforeSleep", args: [] } });
    assert.equal(attempts, 1);
    assert.equal(d.store.getTask()!.state, "suspended");
    assert.equal(d.store.getInternal("unawaited-retry:1")!.state, "pending");
    assert.equal(d.store.nextAlarm(), c.now + 1_000);

    c.now += 1_000;
    await d.alarm();
    assert.equal(attempts, 2, "alarm must wake suspended task for due retry even when blocked on another promise");
    assert.equal(d.store.getInternal("unawaited-retry:1")!.state, "resolved");
    assert.equal(d.store.getInternal("unawaited-retry:1")!.value, "bg-ok");

    c.now += 4_000;
    await d.alarm();
    assert.equal(d.store.getInternal("unawaited-retry")!.state, "resolved");
    assert.equal(d.store.getInternal("unawaited-retry")!.value, "bg-ok");
  }

  {
    const c = new FakeCluster({
      ...workflows,
      *positions(ctx: Context, named: boolean) {
        const first = yield* ctx.beginRun(() => 10);
        const child = yield* ctx.beginRpc<number>("double", 5, options(named ? { id: "shared" } : {}));
        yield* child;
        yield* ctx.sleep(1);
        const signal = yield* ctx.promise();
        return [first.id, child.id, signal.id];
      },
    });
    for (const named of [true, false]) {
      const id = named ? "named" : "automatic";
      const d = c.get(id);
      await d.create({ param: { func: "positions", args: [named] } });
      await c.drainOutboxes();
      assert.equal(d.store.getInternal(`${id}:3`)!.tags["resonate:timer"], "true");
      c.now++;
      await d.alarm();
      assert.deepEqual(d.store.getInternal(id)!.value, [`${id}:1`, named ? "shared" : await uuidv5(`${id}:2`), `${id}:4`]);
    }
  }

  {
    assert.equal(isValidId(joinId("2", ".")), false);
    assert.equal(isValidId("2:.a"), false);
    assert.equal(isValidId("2:a."), false);
    assert.equal(isValidId("2:a..b"), false);
    assert.equal(isValidId("2:a.b"), true);
    assert.equal(parentOf("2:."), "2");
    assert.equal(parentOf("2:a"), "2");
    assert.equal(parentOf("2:a.b"), "2:a");

    assert.equal(constant({ delay: -5, maxRetries: 3 }).next(1), 0);
    assert.equal(constant({ delay: 100, maxRetries: 3 }).next(0), null);
    assert.equal(linear({ delay: -5, maxRetries: 3 }).next(2), 0);
    assert.equal(linear({ delay: 100, maxRetries: 3 }).next(0), null);
    assert.equal(exponential({ delay: 0, factor: 2, maxDelay: 60_000, maxRetries: 10_000 }).next(2_000), 0);
    assert.equal(exponential({ delay: -5, factor: -2, maxDelay: -10, maxRetries: 3 }).next(1), 0);
    assert.equal(exponential({ delay: 100, factor: 2, maxDelay: 60_000, maxRetries: 3 }).next(0), null);
  }

  {
    const c = new FakeCluster({
      *join(ctx: Context) {
        yield* ctx.promise();
        const signal = yield* ctx.promise(options({ timeout: 10 }));
        try {
          yield* signal;
        } catch (e) {
          if (e instanceof TimeoutError) return "timeout";
          if (e instanceof CanceledError) return e.message;
          throw e;
        }
      },
    });
    const d = c.get("cancel");
    await d.create({ param: { func: "join" } });
    await d.settle("cancel:2", "rejected_canceled", "stopped");
    assert.equal(d.store.getInternal("cancel")!.state, "resolved");
    assert.equal(d.store.getInternal("cancel")!.value, "stopped");
    assert.equal(d.store.getInternal("cancel:1")!.state, "pending");
    const t = c.get("timeout");
    await t.create({ param: { func: "join" } });
    c.now += 10;
    await t.alarm();
    assert.equal(t.store.getInternal("timeout")!.value, "timeout");
  }

  {
    let release!: () => void;
    let caught = false;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const c = new FakeCluster({
      *join(ctx: Context) {
        yield* ctx.beginRun(() => gate);
        yield* ctx.beginRun(function* (sub: Context) {
          yield* sub.sleep(100);
        });
        const failed = yield* ctx.beginRun(async () => { throw new Error("failed"); });
        try {
          yield* failed;
        } catch (e) {
          caught = true;
          throw e;
        }
      },
    });
    const d = c.get("await-failure");
    const result = d.create({ param: { func: "join" } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(caught, "the awaited failure must reach the generator before the slow child finishes");
    assert.equal(d.store.getInternal(d.id)!.state, "pending");
    release();
    assert.equal((await result).state, "pending");
    assert.equal(d.store.getTask()!.state, "suspended");
    assert.equal(d.store.getInternal("await-failure:2.1")!.state, "pending");
    c.now += 100;
    await d.alarm();
    assert.equal(d.store.getInternal("await-failure:2")!.state, "resolved");
    assert.equal(d.store.getInternal(d.id)!.state, "rejected");
    assert.equal(d.store.getInternal(d.id)!.value, "failed");
  }

  {
    const c = new FakeCluster({
      approval: workflows.approval,
      *tree(ctx: Context) {
        return yield* ctx.run(function* branch(sub: Context) {
          yield* sub.beginRpc("approval", options({ id: "decision" }));
          const failed = yield* sub.beginRun(() => { throw new Error("failed"); });
          try {
            yield* failed;
          } catch {
            return "recovered";
          }
        });
      },
    });
    const d = c.get("recover");
    await d.create({ param: { func: "tree" } });
    await c.drainOutboxes();
    for (const id of [d.id, "recover:1"]) assert.equal(d.store.getInternal(id)!.state, "pending");
    await c.get("decision").settle("decision:1", "resolved", "yes");
    await c.drainOutboxes();
    for (const id of [d.id, "recover:1"]) assert.equal(d.store.getInternal(id)!.value, "recovered");
  }

  {
    for (const state of ["resolved", "rejected", "rejected_canceled"] as const) {
      for (const at of [99, 100, 101]) {
        const store = new FakeCluster({}).get("deadline").store;
        store.createPromiseInternal("deadline", { func: "work" }, {}, 100, 0);
        store.registerCallbackExternal("deadline", "do://RESONATE/parent");
        const result = store.settlePromiseInternal("deadline", state, "payload", at).promise!;
        assert.equal(result.state, at < 100 ? state : "rejected_timedout");
        assert.equal(result.settledAt, Math.min(at, 100));
        assert.equal(result.value, at < 100 ? "payload" : undefined);
        assert.equal(store.getTask()!.state, "fulfilled");
        assert.deepEqual(store.settlePromiseInternal("deadline", "resolved", "late", 200).promise, result);
        assert.deepEqual(store.sweep(200).settled, []);
        assert.deepEqual(store.claimOutbox(200).entries.map((e) => e.payload), [{ promise: result }]);
      }
    }
    const store = new FakeCluster({}).get("timer").store;
    store.createPromiseInternal("timer:1", undefined, { "resonate:timer": "true" }, 100, 0);
    const timer = store.settlePromiseInternal("timer:1", "rejected_canceled", "late", 110).promise!;
    assert.equal(timer.state, "resolved");
    assert.equal(timer.settledAt, 100);
    assert.equal(timer.value, undefined);
  }

  {
    const c = new FakeCluster({
      *tree(ctx: Context) {
        yield* ctx.beginRun(function* branch(sub: Context) {
          yield* sub.beginRun(function* grandchild(leaf: Context) {
            yield* leaf.sleep(100);
          });
        }, options({ timeout: 10 }));
      },
    });
    const d = c.get("deadline-tree");
    await d.create({ param: { func: "tree" } });
    c.now += 10;
    await d.alarm();
    for (const id of ["deadline-tree:1", "deadline-tree:1.1"]) {
      assert.equal(d.store.getInternal(id)!.state, "rejected_timedout");
      assert.equal(d.store.getInternal(id)!.settledAt, c.now);
    }
    assert.equal(d.store.getInternal(d.id)!.state, "resolved");
  }

  {
    let calls = 0;
    const c = new FakeCluster({
      *late(ctx: Context, mode: string) {
        try {
          yield* ctx.run(async () => {
            calls++;
            c.now += 10;
            if (mode !== "success") throw new Error("too late");
            return 42;
          }, options({ timeout: 10, retryPolicy: mode === "retry" ? constant() : undefined, onExhausted: "halt" }));
        } catch (e) {
          if (e instanceof TimeoutError) return "expired";
          throw e;
        }
      },
      *root(ctx: Context) {
        yield* ctx.run(() => { c.now += 10; });
        yield* ctx.run(() => { calls++; });
      },
    });
    for (const mode of ["success", "retry", "halt"]) {
      const d = c.get(mode);
      const result = await d.create({ param: { func: "late", args: [mode] } });
      assert.equal(result.value, "expired");
      assert.equal(d.store.getInternal(`${d.id}:1`)!.attempts, undefined);
    }
    const root = c.get("root");
    const deadline = c.now + 10;
    const result = await root.create({ param: { func: "root" }, timeoutAt: deadline });
    assert.equal(result.state, "rejected_timedout");
    assert.equal(result.settledAt, deadline);
    assert.equal(root.store.getTask()!.state, "fulfilled");
    assert.equal(calls, 3, "expired root must not dispatch another step");
  }

  {
    const c = new FakeCluster({
      *caller(ctx: Context) {
        return yield* ctx.rpc("double", 5, options({ id: "peer", timeout: 10 }));
      },
    });
    const caller = c.get("caller");
    await caller.create({ param: { func: "caller" } });
    const deadline = c.now + 10;
    const peer = c.get("peer");
    await peer.create({ timeoutAt: deadline });
    peer.registerCallback("peer", "do://RESONATE/caller");
    c.now = deadline - 1;
    await peer.settle("peer", "resolved", 10);
    c.now = deadline + 1;
    await peer.flushOutbox();
    assert.equal(caller.store.getExternal("peer")!.settledAt, deadline - 1);
    assert.equal(caller.store.getInternal("caller")!.value, 10);
  }

  {
    const handles = new Map<string, unknown>();
    function* branch(ctx: Context) {
      const remote = yield* ctx.beginRpc<string>("approval", options({ id: "shared-approval" }));
      handles.set(ctx.id, remote);
      return ctx.id;
    }
    const c = new FakeCluster({
      approval: workflows.approval,
      *tree(ctx: Context) {
        const left = yield* ctx.beginRun(branch);
        const right = yield* ctx.beginRun(branch);
        return [yield* left, yield* right];
      },
    });
    const root = c.get("tree");
    await root.create({ param: { func: "tree" } });
    await c.drainOutboxes();
    assert.deepEqual([...handles.keys()], ["tree:1", "tree:2"]);
    assert.notEqual(handles.get("tree:1"), handles.get("tree:2"));
    for (const id of ["tree", ...handles.keys()]) assert.equal(root.store.getInternal(id)!.state, "pending");
    const peer = c.get("shared-approval");
    assert.equal(peer.runs, 1);
    await peer.settle("shared-approval:1", "resolved", "yes");
    await c.drainOutboxes();
    assert.equal(root.store.getExternal(peer.id)!.value, "yes");
    assert.deepEqual(root.store.getInternal(root.id)!.value, ["tree:1", "tree:2"]);
  }

  {
    let finished = false;
    const c = new FakeCluster({
      *tree(ctx: Context) {
        yield* ctx.run(function* branch(sub: Context) {
          yield* sub.beginRun(async () => {
            await new Promise((resolve) => setImmediate(resolve));
            finished = true;
          });
          yield* sub.sleep(10);
        });
      },
    });
    const root = c.get("drain");
    await root.create({ param: { func: "tree" } });
    assert.ok(finished, "a suspended pass must drain local work below a blocked child");
    assert.equal(root.store.getTask()!.state, "suspended");
    c.now += 10;
    await root.alarm();
    assert.equal(root.store.getInternal(root.id)!.state, "resolved");
  }

  {
    let passes = 0;
    const c = new FakeCluster({
      *tree(ctx: Context) {
        passes++;
        yield* ctx.beginRun(function* branch(sub: Context) {
          return yield* sub.run(function* grandchild(leaf: Context) {
            yield* leaf.sleep(10);
            return "awake";
          });
        });
        yield* ctx.beginRun(async () => {
          await new Promise((resolve) => setImmediate(resolve));
          c.now += 10;
        });
        yield* ctx.sleep(100);
      },
    });
    const d = c.get("nested");
    await d.create({ param: { func: "tree" } });
    assert.equal(passes, 1);
    assert.equal(d.store.getInternal("nested:1")!.value, "awake");
    assert.equal(d.store.getTask()!.state, "suspended");
    c.now += 90;
    await d.alarm();
    assert.equal(d.store.getInternal(d.id)!.state, "resolved");
  }

  {
    const seen: string[] = [];
    const c = new FakeCluster({
      *tree(ctx: Context) {
        yield* ctx.beginRun(function* (sub: Context) {
          yield* sub.sleep(10);
          throw new Error("late");
        });
        const early = yield* ctx.beginRun(() => { throw new Error("early"); });
        try {
          yield* early;
        } catch (e) {
          seen.push((e as Error).message);
          throw e;
        }
      },
    });
    const d = c.get("two-failures");
    await d.create({ param: { func: "tree" } });
    assert.equal(d.store.getInternal(d.id)!.state, "pending");
    c.now += 10;
    await d.alarm();
    assert.deepEqual(seen, ["early", "early"]);
    assert.equal(d.store.getInternal(d.id)!.value, "early");
  }

  {
    const events: string[] = [];
    const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
    const c = new FakeCluster({
      *tree(ctx: Context) {
        yield* ctx.beginRun(function* branch(sub: Context) {
          yield* sub.run(tick);
          events.push("spawn");
          yield* sub.beginRun(async () => {
            await tick();
            events.push("finish");
          });
          const failed = yield* sub.beginRun(() => { throw new Error("failed"); });
          yield* failed;
        });
        events.push("sleep");
        yield* ctx.sleep(10);
      },
    });
    const d = c.get("late-child");
    await d.create({ param: { func: "tree" } });
    assert.equal(d.store.getTask()!.state, "suspended");
    assert.equal(d.store.getInternal("late-child:1")!.state, "rejected");
    assert.deepEqual(events, ["sleep", "spawn", "finish"]);
    assert.equal(d.store.getInternal("late-child:1.2")!.state, "resolved");
  }

  {
    const c = new FakeCluster({
      *sibling(ctx: Context) {
        const other = yield* ctx.beginRun(() => 42);
        yield* other;
        return yield* ctx.run(function* () { return yield* other; });
      },
      *self(ctx: Context) {
        let self: Future<number>;
        self = yield* ctx.beginRun(function* (sub: Context) {
          yield* sub.run(() => 1);
          return yield* self;
        });
        return yield* self;
      },
      *signal(ctx: Context) {
        const signal = yield* ctx.promise<number>();
        return yield* ctx.run(function* () { return yield* signal; });
      },
    });
    for (const func of ["sibling", "self"]) {
      const d = c.get(func);
      const result = await d.create({ param: { func } });
      assert.equal(result.state, "rejected");
      assert.equal(result.value, `Only ${func} can await local execution ${func}:1`);
    }
    const d = c.get("signal");
    await d.create({ param: { func: "signal" } });
    await d.settle("signal:1", "resolved", 42);
    assert.equal(d.store.getInternal(d.id)!.value, 42);
  }

  // @ts-expect-error Workers require precompiled modules; this test runs in Node.
  const wasm = new WebAssembly.Module(readFileSync(new URL(import.meta.resolve("quickjs-wasi/quickjs.wasm"))));
  {
    const bundle = readFileSync(new URL("../../../generated/workflows.txt", import.meta.url), "utf8");
    const workflow = quickjsBundle(wasm, bundle, "snapshot");
    const sql = makeSql();
    Store.migrate(sql);
    const store = new Store(sql, "bundled");
    store.createPromiseInternal("bundled", {}, {}, 1000, 0);
    const turn = (time: number) => executeUntilBlocked({
      store, workflow, env: {}, service: "APP", args: [7], now: () => time,
    });
    assert.equal((await turn(0)).kind, "blocked");
    store.createPromiseInternal = () => assert.fail("Restoring the guest should not recreate its child or timer");
    assert.equal((await turn(151)).kind, "blocked");
    const rpc = await uuidv5("bundled:2");
    assert.equal(store.getExternal(rpc)?.tags["resonate:target"], "do://MATH");
    assert.deepEqual(store.getExternal(rpc)?.param, { func: "double", args: [7] });
    store.settlePromiseExternal(rpc, "resolved", 14, 152);
    assert.equal((await turn(152)).kind, "settled");
    assert.equal((store.getInternal("bundled")?.value as { result: number }).result, 21);
  }

  for (const mode of ["native", "warm", "restore", "replay"]) {
    const sql = makeSql();
    Store.migrate(sql);
    const store = new Store(sql, "tickets");
    store.createPromiseInternal("tickets", {}, {}, 1000, 0);
    function* tickets(ctx: Context) {
      async function issue(name: string) {
        return Number(await (await fetch(`https://fixture.test/${name}`, { method: "POST" })).text());
      }
      const a = yield* ctx.beginRun(function* (child) {
        yield* (yield* child.promise());
        return yield* child.run(() => issue("A"));
      });
      const b = yield* ctx.beginRun(function* (child) {
        yield* child.sleep(1);
        return yield* child.run(() => issue("B"));
      });
      return [yield* a, yield* b];
    }
    const workflow = mode === "native" ? tickets : quickjs(wasm, tickets);
    let time = 0;
    const open = () => createExecution({ store, workflow, env: {}, args: [], now: () => time, service: "APP" });
    let execution = open();
    const original = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = async url => new Response(String(calls.push(String(url))));
    try {
      assert.equal((await execution.executeUntilBlocked()).kind, "blocked");
      if (mode === "restore") {
        const image = await execution.snapshot();
        assert.ok(image);
        store.saveSnapshot(image);
      }
      if (mode === "restore" || mode === "replay") {
        execution.dispose();
        execution = open();
      }
      time = 1;
      store.sweep(time);
      store.settlePromiseInternal("tickets:1.1", "resolved", true, time);
      assert.equal((await execution.executeUntilBlocked()).kind, "settled");
      assert.deepEqual(calls, ["https://fixture.test/A", "https://fixture.test/B"], mode);
      assert.deepEqual(store.getInternal("tickets")?.value, [1, 2], mode);
    } finally {
      execution.dispose();
      globalThis.fetch = original;
    }
  }

  for (const mode of ["native", "restore"]) {
    const sql = makeSql();
    Store.migrate(sql);
    const store = new Store(sql, "retry");
    store.createPromiseInternal("retry", {}, {}, 1000, 0);
    function* retry(ctx: Context) {
      let attempts = 0;
      return yield* ctx.run(async () => {
        if (++attempts === 1) throw new Error("retry me");
        return attempts;
      }, ctx.options({ retryPolicy: { next: attempt => attempt === 1 ? 10 : null } }));
    }
    const workflow = mode === "native" ? retry : quickjs(wasm, retry);
    let time = 0;
    const open = () => createExecution({ store, workflow, env: {}, args: [], now: () => time, service: "APP" });
    let execution = open();
    assert.equal((await execution.executeUntilBlocked()).kind, "blocked");
    assert.equal(store.getInternal("retry:1")?.nextAttemptAt, 10);
    if (mode === "restore") {
      const image = await execution.snapshot();
      assert.ok(image);
      store.saveSnapshot(image);
      execution.dispose();
      execution = open();
    }
    time = 9;
    assert.equal((await execution.executeUntilBlocked()).kind, "blocked");
    time = 10;
    store.sweep(time);
    assert.equal((await execution.executeUntilBlocked()).kind, "settled");
    assert.equal(store.getInternal("retry")?.value, 2);
    execution.dispose();
  }

  for (const strategy of ["warm", "restore", "replay"]) {
    const sql = makeSql();
    Store.migrate(sql);
    const store = new Store(sql, "live");
    store.createPromiseInternal("live", {}, {}, 10000, 0);
    let time = 0;
    let loads = 0;
    const visits: string[] = [];
    const load = store.snapshot.bind(store);
    store.snapshot = version => { loads++; return load(version); };
    const create = store.createPromiseInternal.bind(store);
    store.createPromiseInternal = (...args) => { visits.push(args[0]); return create(...args); };
    const workflow = quickjs(wasm, function* (ctx) {
      const scale = yield* ctx.run(() => 2);
      const a = yield* ctx.beginRun(function* (child) {
        const apply = (x: number) => x * scale;
        return yield* child.run(function* (grandchild) {
          yield* grandchild.sleep(20);
          return apply(11);
        });
      });
      const b = yield* ctx.beginRun(function* (child) {
        yield* child.sleep(10);
        return scale * 10;
      });
      return (yield* a) + (yield* b);
    });
    const open = () => createExecution({ store, now: () => time, env: {}, service: "APP", workflow, args: [] });
    let execution = open();
    assert.throws(() => execution.snapshot(), /blocked/);
    const first = execution.executeUntilBlocked();
    await assert.rejects(execution.executeUntilBlocked(), /running/);
    assert.equal((await first).kind, "blocked");
    const image = await execution.snapshot();
    assert.ok(image);
    assert.deepEqual(sql.exec("SELECT 1 FROM __resonate_v1_snapshot").toArray(), []);
    if (strategy === "restore") store.saveSnapshot(image);
    visits.length = 0;
    for (time of [0, 11, 21]) {
      if (strategy !== "warm") {
        execution.dispose();
        execution = open();
      }
      assert.equal((await execution.executeUntilBlocked()).kind, time < 21 ? "blocked" : "settled");
      if (time === 11) {
        assert.equal(store.getInternal("live:3")?.value, 20);
        assert.equal(store.getInternal("live:2")?.state, "pending");
      }
    }
    assert.equal(store.getInternal("live")?.value, 42);
    assert.equal(loads, strategy === "warm" ? 1 : 4);
    if (strategy !== "replay") assert.deepEqual(visits, []);
    if (strategy === "replay") assert.ok(visits.includes("live:1"));
    assert.throws(() => execution.snapshot(), /blocked/);
    await assert.rejects(execution.executeUntilBlocked(), /finished/);
    execution.dispose();
    execution.dispose();
    await assert.rejects(execution.executeUntilBlocked(), /disposed/);
  }

  {
    const sql = makeSql();
    Store.migrate(sql);
    const store = new Store(sql, "joins");
    store.createPromiseInternal("joins", {}, {}, 10000, 0);
    let time = 0;
    const workflow = quickjs(wasm, function* (ctx) {
      const signal = yield* ctx.promise<number>();
      const rpc = yield* ctx.beginRpc<number>("price", ctx.options({ id: "remote" }));
      yield* ctx.beginRun(function* (child) { yield* child.sleep(100); });
      try {
        yield* signal;
      } catch (error) {
        return (error as Error).message + (yield* rpc);
      }
    });
    const execution = createExecution({ store, workflow, now: () => time, env: {}, service: "APP", args: [] });
    assert.equal((await execution.executeUntilBlocked()).kind, "blocked");
    assert.ok(store.settlePromiseInternal("joins:1", "rejected", "price:", ++time).wake);
    assert.equal((await execution.executeUntilBlocked()).kind, "blocked");
    assert.ok(store.settlePromiseExternal("remote", "resolved", 42, ++time));
    assert.equal((await execution.executeUntilBlocked()).kind, "blocked");
    assert.equal(store.getInternal("joins")?.state, "pending");
    time = 101;
    assert.equal((await execution.executeUntilBlocked()).kind, "settled");
    assert.equal(store.getInternal("joins")?.value, "price:42");
    execution.dispose();
  }

  {
    const sql = makeSql();
    Store.migrate(sql);
    const store = new Store(sql, "long");
    store.createPromiseInternal("long", {}, {}, 10000, 0);
    let time = 0;
    const workflow = quickjs(wasm, function* (ctx) {
      let sum = 0;
      for (let i = 1; i <= 1000; i++) {
        sum += yield* ctx.run(function* (child) {
          yield* child.sleep(1);
          return i;
        });
      }
      return sum;
    });
    const open = () => createExecution({ store, workflow, now: () => time, env: {}, service: "APP", args: [] });
    let execution = open();
    for (; time < 1000; time++) {
      assert.equal((await execution.executeUntilBlocked()).kind, "blocked");
      if (time === 499 || time === 999) {
        const snapshot = await execution.snapshot();
        assert.ok(snapshot, `Snapshot exceeded the image limit at turn ${time + 1}`);
        store.saveSnapshot(snapshot);
        if (time === 499) {
          execution.dispose();
          execution = open();
        }
      }
    }
    assert.equal((await execution.executeUntilBlocked()).kind, "settled");
    assert.equal(store.getInternal("long")?.value, 500500);
    execution.dispose();
  }

  for (const reason of ["cancel", "expire"]) {
    const sql = makeSql();
    Store.migrate(sql);
    const store = new Store(sql, reason);
    store.createPromiseInternal(reason, {}, {}, 10, 0);
    let time = 0;
    const workflow = quickjs(wasm, function* (ctx) {
      yield* ctx.sleep(20);
      return yield* ctx.run(() => 42);
    });
    const execution = createExecution({ store, workflow, now: () => time, env: {}, service: "APP", args: [] });
    assert.equal((await execution.executeUntilBlocked()).kind, "blocked");
    const image = execution.snapshot();
    if (reason === "cancel") store.settlePromiseInternal(reason, "rejected_canceled", undefined, 1);
    time = 21;
    assert.equal((await execution.executeUntilBlocked()).kind, "settled");
    store.saveSnapshot(await image);
    assert.equal(store.getInternal(reason)?.state, reason === "cancel" ? "rejected_canceled" : "rejected_timedout");
    assert.equal(store.getInternal(`${reason}:2`), undefined);
    assert.deepEqual(sql.exec("SELECT 1 FROM __resonate_v1_snapshot").toArray(), []);
    execution.dispose();
  }

  for (const mode of ["resume", "replay"]) {
    const sql = makeSql();
    Store.migrate(sql);
    const store = new Store(sql, mode);
    store.createPromiseInternal(mode, {}, {}, 10000, 0);
    const workflow = quickjs(wasm, function* (ctx) {
      const a = yield* ctx.beginRun(async () => {
        const first = await fetch("https://fixture.test/a");
        const second = await fetch("https://fixture.test/b");
        return Number(await first.text()) + Number(await second.text());
      });
      const b = yield* ctx.beginRun(function* (child) {
        yield* child.sleep(10);
        return 3;
      });
      const sum = (yield* a) + (yield* b);
      return yield* ctx.run(async () => {
        const response = await fetch("https://fixture.test/c", { method: "POST", body: String(sum) });
        return response.json();
      });
    });
    const turn = (time: number) => executeUntilBlocked({ store, workflow, args: [], env: {}, service: "APP", now: () => time });
    const calls: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const pending = new Promise<void>(resolve => { started = resolve; });
    const original = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      calls.push(String(url));
      if (calls.length === 2) {
        started();
        await gate;
      }
      return new Response(init?.body ?? (calls.length === 1 ? "19" : "20"));
    };
    try {
      const running = turn(0);
      await Promise.race([pending, running.then(() => assert.fail("Turn ended before HTTP completed"))]);
      assert.equal(store.getInternal(`${mode}:2.1`)?.state, "pending");
      assert.equal(store.getInternal(`${mode}:1`)?.state, "pending");
      assert.deepEqual(sql.exec("SELECT 1 FROM __resonate_v1_snapshot").toArray(), []);
      release();
      assert.equal((await running).kind, "blocked");
      assert.equal(store.getInternal(`${mode}:1`)?.value, 39);
      assert.equal(sql.exec("SELECT 1 FROM __resonate_v1_snapshot").toArray().length, 1);
      if (mode === "replay") sql.exec("DELETE FROM __resonate_v1_snapshot");
      assert.equal((await turn(11)).kind, "settled");
      assert.equal(store.getInternal(mode)?.value, 42);
      assert.deepEqual(calls, ["https://fixture.test/a", "https://fixture.test/b", "https://fixture.test/c"]);
      assert.equal(store.spans().spans.length, 5); // Root, three local runs and one timer, no HTTP spans.
    } finally {
      release();
      globalThis.fetch = original;
    }
  }

  {
    const sql = makeSql();
    Store.migrate(sql);
    const store = new Store(sql, "http-error");
    store.createPromiseInternal("http-error", {}, {}, 10000, 0);
    const workflow = quickjs(wasm, function* (ctx) {
      try {
        yield* ctx.run(async () => {
          await fetch("https://fixture.test/fail");
        });
      } catch (error) {
        return (error as Error).message;
      }
    });
    const original = globalThis.fetch;
    globalThis.fetch = async () => { throw new TypeError("connection lost"); };
    try {
      const outcome = await executeUntilBlocked({ store, workflow, args: [], env: {}, service: "APP", now: () => 0 });
      assert.equal(outcome.kind, "settled");
      assert.equal(store.getInternal("http-error:1")?.state, "rejected");
      assert.equal(store.getInternal("http-error")?.state, "resolved");
      assert.equal(store.getInternal("http-error")?.value, "connection lost");
    } finally {
      globalThis.fetch = original;
    }
  }

  for (const mode of ["restore", "missing", "corrupt", "incompatible", "cancel"]) {
    const sql = makeSql();
    Store.migrate(sql);
    const store = new Store(sql, mode);
    store.createPromiseInternal(mode, {}, {}, 10000, 0);
    const workflow = quickjs(wasm, function* (ctx) {
      const offset = yield* ctx.run(() => 1);
      const add = (n: number) => n + offset;
      const signal = yield* ctx.promise<number>();
      const value = yield* signal;
      yield* ctx.sleep(10);
      return add(value);
    });
    const image = () => sql.exec("SELECT length(image) AS size FROM __resonate_v1_snapshot").toArray() as { size: number }[];
    const turn = (store: Store, time: number) => executeUntilBlocked({
      store, now: () => time, env: {}, service: "APP", workflow, args: [],
    });
    assert.equal((await turn(store, 0)).kind, "blocked");
    assert.ok(image()[0].size > 65536);
    if (mode === "cancel") {
      store.settlePromiseInternal(mode, "rejected_canceled", undefined, 1);
      assert.deepEqual(image(), []);
      continue;
    }
    if (mode === "corrupt") sql.exec("UPDATE __resonate_v1_snapshot SET image = zeroblob(length(image))");
    if (mode === "missing") sql.exec("DELETE FROM __resonate_v1_snapshot");
    if (mode === "incompatible") workflow.source += " ";
    store.settlePromiseInternal(`${mode}:2`, "resolved", 41, 1);
    const cold = new Store(sql, mode);
    const create = cold.createPromiseInternal.bind(cold);
    const visited: string[] = [];
    cold.createPromiseInternal = (...args) => {
      visited.push(args[0]);
      return create(...args);
    };
    assert.equal((await turn(cold, 1)).kind, "blocked");
    assert.deepEqual(visited, (mode === "restore" ? [3] : [1, 2, 3]).map(i => `${mode}:${i}`));
    visited.length = 0;
    assert.equal((await turn(cold, 12)).kind, "settled");
    assert.deepEqual(visited, []);
    assert.equal(cold.getInternal(mode)?.value, 42);
    assert.deepEqual(image(), []);
  }

  {
    const sql = makeSql();
    Store.migrate(sql);
    new Store(sql, "tree").createPromiseInternal("tree", {}, {}, 10000, 0);
    const workflow = quickjs(wasm, function* (ctx) {
      const offset = yield* ctx.run(async () => 2);
      const scale = (x: number) => x * offset;
      const a = yield* ctx.beginRun(function* (child: Context, transform: (n: number) => number) {
        const base = yield* child.run(() => 10);
        return yield* child.run(function* (grandchild) {
          yield* grandchild.sleep(10);
          return transform(base);
        });
      }, scale);
      const b = yield* ctx.beginRun(function* (child) {
        yield* child.sleep(20);
        return scale(11);
      });
      return (yield* a) + (yield* b);
    });
    const turn = async (time: number, expected: string[]) => {
      const store = new Store(sql, "tree");
      const visited: string[] = [];
      const create = store.createPromiseInternal.bind(store);
      store.createPromiseInternal = (...args) => {
        visited.push(args[0]);
        return create(...args);
      };
      const outcome = await executeUntilBlocked({ store, workflow, args: [], env: {}, service: "APP", now: () => time });
      assert.deepEqual(visited.sort(), expected.sort());
      return outcome.kind;
    };
    assert.equal(await turn(0, ["tree:1", "tree:2", "tree:2.1", "tree:3", "tree:3.1", "tree:2.2", "tree:2.2.1"]), "blocked");
    assert.equal(await turn(11, []), "blocked");
    assert.equal(await turn(21, []), "settled");
    assert.equal(new Store(sql, "tree").getInternal("tree")?.value, 42);
  }

  {
    const sql = makeSql();
    Store.migrate(sql);
    const store = new Store(sql, "implicit");
    store.createPromiseInternal("implicit", {}, {}, 10000, 0);
    const workflow = quickjs(wasm, function* (ctx) {
      yield* ctx.beginRun(function* (child) { yield* child.sleep(10); });
      throw new Error("parent failed");
    });
    const turn = (time: number) => executeUntilBlocked({ store, workflow, args: [], env: {}, service: "APP", now: () => time });
    assert.equal((await turn(0)).kind, "blocked");
    assert.equal((await turn(11)).kind, "settled");
    assert.equal(store.getInternal("implicit:1")?.state, "resolved");
    assert.equal(store.getInternal("implicit")?.state, "rejected");
    assert.equal(store.getInternal("implicit")?.value, "parent failed");
  }

  for (const mode of ["child", "oversized"]) {
    const sql = makeSql();
    Store.migrate(sql);
    const store = new Store(sql, mode);
    store.createPromiseInternal(mode, {}, {}, 10000, 0);
    const workflow = quickjs(wasm, function* (ctx) {
      const data = new Uint8Array(ctx.id === "oversized" ? 2_000_000 : 1);
      if (ctx.id === "child") yield* ctx.run(function* (child) { yield* child.sleep(10); });
      else yield* ctx.sleep(10);
      return data.length;
    });
    const turn = (time: number) => executeUntilBlocked({ store, workflow, args: [], env: {}, service: "APP", now: () => time });
    assert.equal((await turn(0)).kind, "blocked");
    assert.equal(sql.exec("SELECT 1 FROM __resonate_v1_snapshot").toArray().length, mode === "child" ? 1 : 0);
    assert.equal((await turn(12)).kind, "settled");
    assert.equal(store.getInternal(mode)?.value, mode === "child" ? 1 : 2_000_000);
  }

  console.log("ok: all deterministic lifecycle tests passed");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
