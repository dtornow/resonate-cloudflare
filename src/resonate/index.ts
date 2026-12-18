import type { QuickWorkflow } from "./quickjs.js";
export { quickjs, quickjsBundle, type QuickWorkflow } from "./quickjs.js";
import { DurableObject } from "cloudflare:workers";
import { MAX_BODY, isValidId, originOf, parseId } from "./id.js";
import { DEFAULT_TIMEOUT, createExecution, toError, type ExecuteOutcome, type Workflow } from "./sdk.js";
import { Store, type OutboxEntry, type PromiseRecord, type SettledState, type Span, type TaskRecord, type TaskState } from "./store.js";

export { createClusterWorker, type ClusterWorkerOptions } from "./cluster.js";
export { CanceledError, Context, DEFAULT_TIMEOUT, TimeoutError, Future, Options, constant, exponential, linear, never, options, type Effect, type PromiseOptions, type RetryPolicy, type RpcOptions, type RunOptions, type Workflow } from "./sdk.js";
export { type PromiseRecord, type PromiseState, type SettledState, type Span, type SpanKind, type TaskRecord, type TaskState } from "./store.js";

const LEASE_MS = 30_000;
const SETTLED_STATES = new Set<string>(["resolved", "rejected", "rejected_canceled", "rejected_timedout"]);

const INDEX_DDL = [
  `CREATE TABLE IF NOT EXISTS __resonate_v1_index (
    id         TEXT    PRIMARY KEY,
    binding    TEXT    NOT NULL DEFAULT 'RESONATE',
    func       TEXT,
    state      TEXT    NOT NULL,
    task_state TEXT,
    last_error TEXT,
    parent_id  TEXT,
    created_at INTEGER NOT NULL,
    settled_at INTEGER
  )`,
  "CREATE INDEX IF NOT EXISTS __resonate_v1_index_created ON __resonate_v1_index (created_at DESC)",
  "CREATE INDEX IF NOT EXISTS __resonate_v1_index_state ON __resonate_v1_index (state, created_at DESC)",
];

const indexReady = new WeakMap<D1Database, Promise<void>>();

export function getIndexDb(env: Record<string, any>, binding: string): D1Database | undefined {
  const db = env[binding] as D1Database | undefined;
  return db && typeof db.prepare === "function" ? db : undefined;
}

export function ensureIndex(db: D1Database): Promise<void> {
  let p = indexReady.get(db);
  if (!p) {
    p = db.batch(INDEX_DDL.map((q) => db.prepare(q))).then(() => undefined);
    indexReady.set(db, p);
  }
  return p;
}

export interface IndexRow {
  id: string;
  binding: string;
  func: string | null;
  state: string;
  task_state: TaskState | null;
  last_error: string | null;
  parent_id: string | null;
  created_at: number;
  settled_at: number | null;
}

export interface CreateMsg {
  id?: string;
  param?: { func?: string; args?: unknown[] } | unknown;
  tags?: Record<string, string>;
  timeoutAt?: number;
}

export interface SettleMsg {
  id?: string;
  state: SettledState;
  value?: unknown;
}

export interface RegisterCallbackMsg {
  id?: string;
  address: string;
}

export interface ExecuteMsg {
  promise?: PromiseRecord;
}

type PublicMsg =
  | ({ kind: "create" } & CreateMsg)
  | ({ kind: "settle" } & SettleMsg);

interface ResonatePeer {
  create(req: CreateMsg): Promise<PromiseRecord>;
  registerCallback(req: RegisterCallbackMsg): Promise<PromiseRecord | null>;
  execute(req?: ExecuteMsg): Promise<void>;
}

function parseDoAddress(address: string): { binding: string; name: string } | undefined {
  if (!address.startsWith("do://")) return undefined;
  const rest = address.slice(5);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) return undefined;
  return { binding: rest.slice(0, slash), name: rest.slice(slash + 1) };
}

function validTags(tags: unknown): Record<string, string> | undefined {
  if (tags === undefined) return {};
  if (!tags || typeof tags !== "object" || Array.isArray(tags)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(tags)) {
    if (typeof v !== "string") return undefined;
    out[k] = v;
  }
  return out;
}

export abstract class Resonate<Env extends Record<string, any> = Record<string, any>> extends DurableObject<Env> {
  abstract readonly workflows: Record<string, Workflow<Env> | QuickWorkflow>;
  readonly service: string = "RESONATE";
  readonly indexBinding: string = "INDEX";

  private _store?: Store;
  private parked?: ReturnType<typeof createExecution<Env>>;
  private running = false;
  private pendingRun = false;
  private alarmQueue: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (ctx.id.name === undefined) throw new Error("Resonate DO must be addressed by name");
  }

  private get store(): Store {
    if (!this._store) {
      Store.migrate(this.ctx.storage.sql);
      this._store = new Store(this.ctx.storage.sql, this.ctx.id.name!, (fn) => this.ctx.storage.transactionSync(fn));
    }
    return this._store;
  }

  private discardParked() {
    this.parked?.dispose();
    this.parked = undefined;
  }

  describe(): { functions: string[] } {
    return { functions: Object.keys(this.workflows).sort() };
  }

  async create(req: CreateMsg): Promise<PromiseRecord> {
    const id = req.id ?? this.store.origin;
    if (!isValidId(id) || originOf(id) !== this.store.origin) throw new Error("Invalid promise ID");
    const tags = validTags(req.tags);
    if (!tags) throw new Error("Invalid tags");
    if (id === this.store.origin && !tags["resonate:target"]) {
      tags["resonate:target"] = `do://${this.service}`;
    }
    const now = Date.now();
    const timeoutAt = req.timeoutAt ?? now + DEFAULT_TIMEOUT;
    if (typeof timeoutAt !== "number" || !Number.isFinite(timeoutAt)) throw new Error("Invalid timeoutAt");
    const sweep = this.store.sweep(now, !this.running);
    const res = this.store.createPromiseInternal(id, req.param, tags, timeoutAt, now);
    const task = this.store.getTask();
    const shouldStart = res.created && id === this.store.origin && res.promise.state === "pending" && task !== undefined;
    if (res.created && id === this.store.origin) this.indexUpsert(res.promise, task);
    this.afterSweep(sweep, now, shouldStart);
    return res.promise;
  }

  async get(id?: string): Promise<PromiseRecord | null> {
    const target = id ?? this.store.origin;
    const now = Date.now();
    const sweep = this.store.sweep(now, !this.running);
    const promise = this.store.getInternal(target);
    this.afterSweep(sweep, now, false);
    return promise ?? null;
  }

  async settle(req: SettleMsg): Promise<PromiseRecord | null> {
    if (!SETTLED_STATES.has(req.state)) throw new Error("Invalid state");
    const id = req.id ?? this.store.origin;
    const now = Date.now();
    const sweep = this.store.sweep(now, !this.running);
    const res = this.store.settlePromiseInternal(id, req.state, req.value, now);
    if (res.transitioned && res.promise) {
      this.unblockSockets(res.promise);
      if (res.promise.id === this.store.origin) {
        this.discardParked();
        this.indexUpsert(res.promise);
      }
    }
    this.afterSweep(sweep, now, res.wake, res.transitioned);
    return res.promise ?? null;
  }

  async registerCallback(req: RegisterCallbackMsg): Promise<PromiseRecord | null> {
    const id = req.id ?? this.store.origin;
    const now = Date.now();
    const sweep = this.store.sweep(now, !this.running);
    const promise = this.store.registerCallbackExternal(id, req.address);
    this.afterSweep(sweep, now, false);
    return promise ?? null;
  }

  async execute(req?: ExecuteMsg): Promise<void> {
    if (req?.promise && req.promise.state !== "pending" && !SETTLED_STATES.has(req.promise.state)) {
      throw new Error("Invalid promise state");
    }
    const now = Date.now();
    const sweep = this.store.sweep(now, !this.running);
    let wake = req?.promise === undefined;
    if (req?.promise && req.promise.state !== "pending") {
      const settledAt = typeof req.promise.settledAt === "number" && Number.isFinite(req.promise.settledAt) ? req.promise.settledAt : now;
      if (this.store.settlePromiseExternal(req.promise.id, req.promise.state, req.promise.value, settledAt, now)) {
        wake = true;
      }
    }
    this.afterSweep(sweep, now, wake);
  }

  private refreshDeadlines(): void {
    const now = Date.now();
    const expiry = this.store.expire(now);
    if (expiry.settled.length) this.afterSweep({ ...expiry, collected: false, taskChanged: expiry.wake }, now, false);
  }

  async trace(): Promise<{ traceId: string; spans: Span[] }> {
    this.refreshDeadlines();
    return this.store.spans();
  }

  async task(): Promise<TaskRecord | null> {
    this.refreshDeadlines();
    return this.store.getTask() ?? null;
  }

  async halt(reason?: string): Promise<TaskRecord | null> {
    const now = Date.now();
    const sweep = this.store.sweep(now, !this.running);
    const res = this.store.haltTask(reason ?? "Halted by operator");
    if (res.halted) {
      this.discardParked();
      this.indexRoot(res.task);
    }
    this.afterSweep(sweep, now, false);
    return res.task ?? null;
  }

  async continue(): Promise<TaskRecord | null> {
    const now = Date.now();
    const sweep = this.store.sweep(now, !this.running);
    const res = this.store.continueTask(now);
    if (res.continued) this.indexRoot(res.task);
    this.afterSweep(sweep, now, res.continued);
    return res.task ?? null;
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const sweep = this.store.sweep(now, !this.running);
    this.afterSweep(sweep, now, false, true);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const id = url.pathname.startsWith("/p/") ? parseId(url.pathname.slice(3)) : null;
    if (!id || originOf(id) !== this.store.origin) {
      return Response.json({ error: "invalid promise id" }, { status: 400 });
    }
    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const now = Date.now();
      const sweep = this.store.sweep(now, !this.running);
      const promise = this.store.getInternal(id);
      const pair = new WebSocketPair();
      if (promise && promise.state === "pending") {
        this.ctx.acceptWebSocket(pair[1], [id]);
        pair[1].send(JSON.stringify({ promise }));
      } else {
        pair[1].accept();
        pair[1].send(JSON.stringify(promise ? { promise } : { error: "not found" }));
        pair[1].close(1000, promise ? "settled" : "not found");
      }
      this.afterSweep(sweep, now, false);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (request.method === "GET") {
      if (url.searchParams.has("trace")) return Response.json(await this.trace());
      const p = await this.get(id);
      return p ? Response.json(p) : Response.json({ error: "not found" }, { status: 404 });
    }
    if (request.method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
    const cl = request.headers.get("content-length");
    if (cl !== null && Number(cl) > MAX_BODY) return Response.json({ error: "body too large" }, { status: 413 });
    const buf = await request.arrayBuffer();
    if (buf.byteLength > MAX_BODY) return Response.json({ error: "body too large" }, { status: 413 });
    let msg: PublicMsg;
    try {
      msg = JSON.parse(new TextDecoder().decode(buf)) as PublicMsg;
    } catch {
      return Response.json({ error: "body is not JSON" }, { status: 400 });
    }
    try {
      switch (msg.kind) {
        case "create":
          return Response.json(await this.create({ ...msg, id }));
        case "settle": {
          const p = await this.settle({ ...msg, id });
          return p ? Response.json(p) : Response.json({ error: "not found" }, { status: 404 });
        }
        default:
          return Response.json({ error: "unknown message kind" }, { status: 400 });
      }
    } catch (e) {
      return Response.json({ error: toError(e).message }, { status: 400 });
    }
  }

  async webSocketMessage(ws: WebSocket): Promise<void> {
    ws.send(JSON.stringify({ error: "read-only wait socket" }));
  }

  private workflowOf(p: PromiseRecord): { fn: Workflow<Env> | QuickWorkflow; args: unknown[] } | undefined {
    const param = p.param as { func?: unknown; args?: unknown } | undefined;
    if (!param || typeof param.func !== "string") return undefined;
    const fn = this.workflows[param.func];
    if (!fn) return undefined;
    return { fn, args: Array.isArray(param.args) ? param.args : [] };
  }

  private afterSweep(
    sweep: { settled: PromiseRecord[]; wake: boolean; collected: boolean; taskChanged: boolean },
    now: number,
    extraWake: boolean,
    forceFlush = false,
  ): void {
    if (sweep.collected || sweep.settled.some(p => p.id === this.store.origin)) this.discardParked();
    for (const p of sweep.settled) {
      this.unblockSockets(p);
      if (p.id === this.store.origin) this.indexUpsert(p);
    }
    if (sweep.taskChanged && !sweep.collected && !sweep.settled.some((p) => p.id === this.store.origin)) {
      this.indexRoot();
    }
    if (sweep.collected) {
      this.indexDelete(this.store.origin);
      for (const ws of this.ctx.getWebSockets()) {
        try { ws.close(1001, "collected"); } catch {}
      }
    }
    if (forceFlush || sweep.settled.length > 0) this.flushOutbox(now);
    this.armAlarm();
    if (sweep.wake || extraWake) this.scheduleRun();
  }

  private indexRoot(task?: TaskRecord): void {
    const root = this.store.getInternal(this.store.origin);
    if (root) this.indexUpsert(root, task);
  }

  private indexUpsert(p: PromiseRecord, task?: TaskRecord): void {
    const db = getIndexDb(this.env, this.indexBinding);
    if (!db) return;
    const t = task ?? this.store.getTask();
    const func = (p.param as { func?: string } | undefined)?.func ?? null;
    const parentId = p.tags["resonate:parent"] ?? null;
    this.ctx.waitUntil(
      ensureIndex(db)
        .then(() =>
          db
            .prepare(
              `INSERT INTO __resonate_v1_index (id, binding, func, state, task_state, last_error, parent_id, created_at, settled_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 state = excluded.state,
                 task_state = excluded.task_state,
                 last_error = excluded.last_error,
                 settled_at = excluded.settled_at,
                 func = COALESCE(excluded.func, func)
               WHERE __resonate_v1_index.settled_at IS NULL`,
            )
            .bind(
              p.id,
              this.service,
              func,
              p.state,
              t?.state ?? null,
              t?.lastError ?? null,
              parentId,
              p.createdAt,
              p.settledAt ?? null,
            )
            .run(),
        )
        .catch(() => {}),
    );
  }

  private indexDelete(id: string): void {
    const db = getIndexDb(this.env, this.indexBinding);
    if (!db) return;
    this.ctx.waitUntil(
      ensureIndex(db)
        .then(() => db.prepare("DELETE FROM __resonate_v1_index WHERE id = ?").bind(id).run())
        .catch(() => {}),
    );
  }

  private scheduleRun(): void {
    if (this.running) {
      this.pendingRun = true;
      return;
    }
    this.ctx.waitUntil(this.runLoop());
  }

  private async runLoop(): Promise<void> {
    this.running = true;
    try {
      do {
        this.pendingRun = false;
        this.refreshDeadlines();
        const root = this.store.getInternal(this.store.origin);
        if (!root || root.state !== "pending") break;
        const wf = this.workflowOf(root);
        if (!wf) {
          const fnName = (root.param as { func?: unknown } | undefined)?.func;
          if (typeof fnName === "string") {
            const res = this.store.haltTask(`Unknown workflow function: ${fnName}`);
            this.indexUpsert(root, res.task);
          }
          break;
        }
        if (!this.store.acquireTask(Date.now(), LEASE_MS)) break;
        this.armAlarm();
        let outcome: ExecuteOutcome;
        const hb = setInterval(() => {
          this.refreshDeadlines();
          if (this.store.heartbeatTask(Date.now(), LEASE_MS)) this.armAlarm();
        }, Math.floor(LEASE_MS / 2));
        let execution = this.parked;
        this.parked = undefined;
        try {
          execution ??= createExecution({
            store: this.store,
            now: () => Date.now(),
            env: this.env,
            service: this.service,
            workflow: wf.fn,
            args: wf.args,
            onOutbox: () => this.flushOutbox(Date.now()),
            onSettled: (p) => {
              this.unblockSockets(p);
              if (p.id === this.store.origin) this.indexUpsert(p);
            },
          });
          outcome = await execution.executeUntilBlocked();
          if (outcome.kind === "blocked") {
            if (!this.pendingRun && typeof wf.fn !== "function") this.store.saveSnapshot(await execution.snapshot());
            if (this.store.getTask()?.state === "acquired") this.parked = execution;
          }
        } catch (e) {
          this.refreshDeadlines();
          if (this.store.getTask()?.state === "acquired") {
            const task = this.store.releaseTask(Date.now(), toError(e).message);
            this.indexUpsert(root, task);
            break;
          }
          continue;
        } finally {
          clearInterval(hb);
          if (!this.parked) execution?.dispose();
        }
        if (outcome.kind === "halted") {
          if (this.store.getTask()?.state === "acquired") {
            const res = this.store.haltTask(outcome.reason);
            this.indexRoot(res.task);
            break;
          }
          continue;
        }
        if (outcome.kind === "blocked") {
          this.store.suspendTask();
          if (this.pendingRun) this.store.resumeTask(Date.now());
          else this.indexRoot();
        }
      } while (this.pendingRun);
    } finally {
      this.running = false;
      this.armAlarm();
    }
  }

  private unblockSockets(promise: PromiseRecord): void {
    const msg = JSON.stringify({ promise });
    for (const ws of this.ctx.getWebSockets(promise.id)) {
      try {
        ws.send(msg);
        ws.close(1000, "settled");
      } catch {}
    }
  }

  private armAlarm(): void {
    const at = this.store.nextAlarm();
    this.alarmQueue = this.alarmQueue
      .then(() => (at === undefined ? this.ctx.storage.deleteAlarm() : this.ctx.storage.setAlarm(at)))
      .catch(() => {});
    this.ctx.waitUntil(this.alarmQueue);
  }

  private flushOutbox(now: number): void {
    const { entries, wake } = this.store.claimOutbox(now);
    for (const entry of entries) this.ctx.waitUntil(this.deliver(entry));
    if (entries.length > 0 || wake) this.armAlarm();
    if (wake) this.scheduleRun();
  }

  private confirmAndSettle(
    key: string,
    settle?: { id: string; state: SettledState; value: unknown; settledAt: number },
    flushAfter = false,
  ): void {
    const now = Date.now();
    this.store.confirmOutbox(key);
    const wake = settle ? this.store.settlePromiseExternal(settle.id, settle.state, settle.value, settle.settledAt, now) : false;
    if (flushAfter) this.flushOutbox(now);
    this.armAlarm();
    if (wake) this.scheduleRun();
  }

  private async deliver(entry: OutboxEntry): Promise<void> {
    const target = parseDoAddress(entry.address);
    const ns = target ? (this.env[target.binding] as DurableObjectNamespace | undefined) : undefined;
    if (!target || !ns || typeof ns.getByName !== "function") {
      const p = entry.payload as { id?: string };
      const reason = !target ? `Invalid target address: ${entry.address}` : `Missing DO binding: ${target.binding}`;
      this.confirmAndSettle(
        entry.key,
        p.id && entry.kind !== "execute" ? { id: p.id, state: "rejected", value: reason, settledAt: Date.now() } : undefined,
      );
      return;
    }
    const stub = ns.getByName(target.name) as unknown as ResonatePeer;
    try {
      if (entry.kind === "create") {
        const res = await stub.create(entry.payload as CreateMsg);
        this.confirmAndSettle(
          entry.key,
          res.state !== "pending" ? { id: res.id, state: res.state, value: res.value, settledAt: res.settledAt ?? Date.now() } : undefined,
          true,
        );
      } else if (entry.kind === "registerCallback") {
        const p = entry.payload as { id: string; address: string };
        const res = await stub.registerCallback(p);
        this.confirmAndSettle(
          entry.key,
          !res
            ? { id: p.id, state: "rejected", value: "External promise not found", settledAt: Date.now() }
            : res.state !== "pending"
              ? { id: res.id, state: res.state, value: res.value, settledAt: res.settledAt ?? Date.now() }
              : undefined,
        );
      } else {
        await stub.execute(entry.payload as ExecuteMsg);
        this.confirmAndSettle(entry.key);
      }
    } catch (e) {
      if (entry.exhausted) {
        const p = entry.payload as { id?: string };
        const reason = `Delivery failed: ${toError(e).message}`;
        this.confirmAndSettle(
          entry.key,
          p.id && entry.kind !== "execute" ? { id: p.id, state: "rejected", value: reason, settledAt: Date.now() } : undefined,
        );
      } else {
        this.armAlarm();
      }
    }
  }
}
