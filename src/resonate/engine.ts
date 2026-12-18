import { isValidId, isValidRootId, joinId, parentOf, uuidv5 } from "./id.js";
import type { PromiseRecord, Store } from "./store.js";

export const DEFAULT_TIMEOUT = 86_400_000;

export interface RetryPolicy {
  next(attempt: number): number | null;
}

export function never(): RetryPolicy {
  return { next: () => null };
}

function nonNeg(v: number | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : fallback;
}

export function constant(opts: { delay?: number; maxRetries?: number } = {}): RetryPolicy {
  const delay = nonNeg(opts.delay, 1_000);
  const maxRetries = opts.maxRetries ?? 3;
  return { next: (attempt) => (attempt >= 1 && attempt <= maxRetries ? delay : null) };
}

export function linear(opts: { delay?: number; maxRetries?: number } = {}): RetryPolicy {
  const delay = nonNeg(opts.delay, 1_000);
  const maxRetries = opts.maxRetries ?? 3;
  return {
    next: (attempt) => (attempt >= 1 && attempt <= maxRetries ? Math.min(delay * attempt, Number.MAX_SAFE_INTEGER) : null),
  };
}

export function exponential(opts: { delay?: number; factor?: number; maxDelay?: number; maxRetries?: number } = {}): RetryPolicy {
  const delay = nonNeg(opts.delay, 1_000);
  const factor = nonNeg(opts.factor, 2);
  const maxDelay = nonNeg(opts.maxDelay, 60_000);
  const maxRetries = opts.maxRetries ?? 3;
  return {
    next: (attempt) => {
      if (!(attempt >= 1 && attempt <= maxRetries)) return null;
      if (delay === 0) return 0;
      return Math.min(delay * factor ** (attempt - 1), maxDelay);
    },
  };
}

export interface RunOptions {
  id?: never;
  timeout?: number;
  retryPolicy?: RetryPolicy;
  onExhausted?: "reject" | "halt";
}

export interface RpcOptions extends Omit<PromiseOptions, "id"> {
  id?: string;
  target?: string;
}

export interface PromiseOptions {
  id?: never;
  timeout?: number;
  tags?: Record<string, string>;
}

export class Options<T = RunOptions | RpcOptions> {
  constructor(readonly opts: T) {}
}

export function options<T extends RunOptions | RpcOptions>(opts: T): Options<T> {
  return new Options(opts);
}

export type ExecuteOutcome = { kind: "settled" } | { kind: "blocked" } | { kind: "halted"; reason: string };

export type Effect =
  | { kind: "beginRun"; id: string; fn: (...args: any[]) => any; args: unknown[]; timeout: number; retryPolicy?: RetryPolicy; onExhausted: "reject" | "halt" }
  | { kind: "beginRpc"; naturalId: string; explicitId?: string; func: string; args: unknown[]; target: string; timeout: number; tags: Record<string, string> }
  | { kind: "promise"; id: string; timeout: number; tags: Record<string, string> }
  | { kind: "sleep"; id: string; ms: number }
  | { kind: "await"; future: Future };

function extractOpts<T>(rest: unknown[]): [unknown[], Partial<T>] {
  const args = [...rest];
  const opts = args.length > 0 && args[args.length - 1] instanceof Options ? (args.pop() as Options<T>).opts : {};
  return [args, opts];
}

export function toError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}

export class Future<T = unknown> implements Iterable<Effect, T, any> {
  constructor(
    readonly id: string,
    readonly scope: "internal" | "external",
    readonly address?: string,
  ) {}

  *[Symbol.iterator](): Generator<Effect, T, any> {
    return yield { kind: "await", future: this };
  }
}

export type Workflow<Env = unknown, Args extends unknown[] = any[], R = any> = (
  ctx: Context<Env>,
  ...args: Args
) => Generator<Effect, R, any> | Promise<R> | R;

type WithOptions<A extends unknown[], O> = A | [...A, Options<O>];
type RpcRegistry = Record<string, (...args: any[]) => unknown>;
type UntypedName<R> = keyof R extends never ? string : never;

export class Context<Env = unknown, RPC extends RpcRegistry = {}> {
  constructor(
    readonly id: string,
    readonly env: Env,
    private service: string,
    private seq = 0,
  ) {}

  get sequence() { return this.seq; }

  options<T extends RunOptions | RpcOptions>(opts: T) { return options(opts); }

  private nextId(): string {
    const id = joinId(this.id, String(++this.seq));
    if (!isValidId(id)) throw new Error(`Invalid promise ID: ${id}`);
    return id;
  }

  *beginRun<T, A extends unknown[] = []>(
    fn: Workflow<Env, A, T>,
    ...rest: NoInfer<WithOptions<A, RunOptions>>
  ): Generator<Effect, Future<T>, any> {
    const [args, opts] = extractOpts<RunOptions>(rest);
    return (yield {
      kind: "beginRun",
      id: this.nextId(),
      fn,
      args,
      timeout: opts.timeout ?? DEFAULT_TIMEOUT,
      retryPolicy: opts.retryPolicy,
      onExhausted: opts.onExhausted ?? "reject",
    }) as Future<T>;
  }

  *run<T, A extends unknown[] = []>(
    fn: Workflow<Env, A, T>,
    ...rest: NoInfer<WithOptions<A, RunOptions>>
  ): Generator<Effect, T, any> {
    return yield* (yield* this.beginRun<T, A>(fn, ...rest));
  }

  *sleep(ms: number): Generator<Effect, void, any> {
    yield { kind: "sleep", id: this.nextId(), ms };
  }

  *promise<T = unknown>(opts?: PromiseOptions | Options<PromiseOptions>): Generator<Effect, Future<T>, any> {
    if (opts instanceof Options) opts = opts.opts;
    return (yield {
      kind: "promise",
      id: this.nextId(),
      timeout: opts?.timeout ?? DEFAULT_TIMEOUT,
      tags: { ...(opts?.tags ?? {}), "resonate:external": "true" },
    }) as Future<T>;
  }

  beginRpc<K extends keyof RPC & string>(
    func: K, ...rest: WithOptions<Parameters<RPC[K]>, RpcOptions>
  ): Generator<Effect, Future<Awaited<ReturnType<RPC[K]>>>, any>;
  beginRpc<T = unknown>(func: UntypedName<RPC>, ...rest: unknown[]): Generator<Effect, Future<T>, any>;
  *beginRpc<T = unknown>(func: string, ...rest: unknown[]): Generator<Effect, Future<T>, any> {
    const [args, opts] = extractOpts<RpcOptions>(rest);
    return (yield {
      kind: "beginRpc",
      naturalId: joinId(this.id, String(++this.seq)),
      explicitId: opts.id,
      func,
      args,
      target: opts.target ?? `do://${this.service}`,
      timeout: opts.timeout ?? DEFAULT_TIMEOUT,
      tags: { ...(opts.tags ?? {}), "resonate:parent": this.id },
    }) as Future<T>;
  }

  rpc<K extends keyof RPC & string>(
    func: K, ...rest: WithOptions<Parameters<RPC[K]>, RpcOptions>
  ): Generator<Effect, Awaited<ReturnType<RPC[K]>>, any>;
  rpc<T = unknown>(func: UntypedName<RPC>, ...rest: unknown[]): Generator<Effect, T, any>;
  *rpc<T = unknown>(func: string, ...rest: unknown[]): Generator<Effect, T, any> {
    return yield* (yield* this.beginRpc<T>(func as UntypedName<RPC>, ...rest));
  }
}

function isGenerator(v: unknown): v is Generator<Effect, any, any> {
  return v !== null && typeof v === "object" && typeof (v as Generator).next === "function" && typeof (v as Generator).throw === "function";
}

export class TimeoutError extends Error {
  override name = "TimeoutError";
}

export class CanceledError extends Error {
  override name = "CanceledError";
}

function unwrapSettled(p: PromiseRecord): { ok: true; value: unknown } | { ok: false; error: Error } {
  if (p.state === "resolved") return { ok: true, value: p.value };
  const msg = typeof p.value === "string" ? p.value : p.value !== undefined ? JSON.stringify(p.value) : p.state;
  const Failure = p.state === "rejected_timedout" ? TimeoutError : p.state === "rejected_canceled" ? CanceledError : Error;
  return { ok: false, error: new Failure(msg) };
}

type RunEffect = Extract<Effect, { kind: "beginRun" }>;

type Completion =
  | { status: "resolved"; value: unknown }
  | { status: "rejected"; error: Error; leaf: boolean };

export const storeMethods = [
  "getInternal", "getExternal", "createPromiseInternal", "settlePromiseInternal", "createPromiseExternal",
  "clearCallbacksInternal", "registerCallbackInternal", "awaitExternal", "scheduleRetry", "expire",
] as const satisfies readonly (keyof Store)[];

export interface EngineOptions<Env> {
  store: Pick<Store, "origin" | typeof storeMethods[number]>;
  now: () => number;
  env: Env;
  service: string;
  workflow: Workflow<Env>;
  args: unknown[];
  onOutbox?: () => void;
  onSettled?: (p: PromiseRecord) => void;
}

let inGenerator = false;

export function isDrivingGenerator() { return inGenerator; }

function advance(iterator: Generator<Effect, unknown, any>, reply?: ReturnType<typeof unwrapSettled>) {
  inGenerator = true;
  try {
    return reply && !reply.ok ? iterator.throw(reply.error) : iterator.next(reply?.value);
  } finally {
    inGenerator = false;
  }
}

export function createEngine<Env>(opts: EngineOptions<Env>) {
  const { store, now, env, service, workflow, args, onOutbox, onSettled } = opts;
  const selfAddress = `do://${service}/${store.origin}`;
  let halt: { id: string; reason: string } | undefined;
  const root = store.getInternal(store.origin)!;
  const traceId = root.tags["resonate:trace"] ?? store.origin;
  let checkedAt = -Infinity;
  let tree: Execution | undefined;

  async function driveTree(): Promise<ExecuteOutcome> {
    checkedAt = -Infinity;
    while (true) {
      if (store.getInternal(root.id)?.state !== "pending") return { kind: "settled" };
      store.clearCallbacksInternal();
      if (tree) await tree.resume();
      else {
        tree = new Execution(root.id, root.timeoutAt);
        await tree.drive(workflow, args);
      }
      if (tree.expired() || store.getInternal(root.id)?.state !== "pending") return { kind: "settled" };
      if (halt) return { kind: "halted", reason: halt.reason };
      if (tree.result) {
        settleInternal(root.id, tree.result);
        return { kind: "settled" };
      }
      if (tree.isBlocked()) return { kind: "blocked" };
    }
  }

  class Execution {
    // Local children own subtrees. RPCs are leaves, keyed by handle rather than shared promise ID.
    private readonly children = new Map<Future, Execution | null>();
    private active?: Promise<void>;
    private iterator?: Generator<Effect, unknown, any>;
    private completion?: Completion;
    private state: Completion | { status: "running" } | { status: "retry"; effect: RunEffect }
      | { status: "waiting"; pending: Future[] } = { status: "running" };

    constructor(readonly id: string, readonly deadline: number) {}

    get result() {
      return this.state.status === "resolved" || this.state.status === "rejected" ? this.state : undefined;
    }

    isBlocked(): boolean {
      if (this.state.status !== "waiting") return this.state.status === "retry";
      if (!this.state.pending.some((f) => (lookup(f)?.state ?? "pending") === "pending")) return false;
      return [...this.children.values()].every((child) => !child || child.result || child.deadline <= checkedAt || child.isBlocked());
    }

    expired() { return advanceClock() >= Math.min(this.deadline, root.timeoutAt); }

    async drive(fn: Workflow<Env>, args: unknown[]): Promise<void> {
      if (this.expired()) return;
      let out: unknown;
      let step: IteratorResult<Effect, unknown>;
      try {
        out = fn(new Context(this.id, env, service), ...args);
        if (!isGenerator(out)) return this.close({ status: "resolved", value: await out });
        step = advance(out);
      } catch (e) {
        return this.close({ status: "rejected", error: toError(e), leaf: !isGenerator(out) });
      }
      return this.pump(out, step);
    }

    private async pump(out: Generator<Effect, unknown, any>, step: IteratorResult<Effect, unknown>) {
      while (!step.done) {
        if (this.expired()) return this.close();
        const effect = this.perform(step.value);
        const resume = effect instanceof Promise ? await effect : effect;
        if (!resume) {
          this.iterator = out;
          return this.close();
        }
        try {
          step = advance(out, resume);
        } catch (e) {
          return this.close({ status: "rejected", error: toError(e), leaf: false });
        }
      }
      return this.close({ status: "resolved", value: step.value });
    }

    async resume(): Promise<void> {
      if (this.expired()) return;
      if (this.state.status !== "waiting") return;
      for (const [future, child] of this.children) {
        if (!child || lookup(future)?.state !== "pending") continue;
        child.active = child.resumeChild();
      }
      // A finished generator can still be waiting for an implicit join.
      if (this.completion) return this.close(this.completion);
      const [future] = this.state.pending;
      const out = this.iterator!;
      this.iterator = undefined;
      this.state = { status: "running" };
      // Both sleep and explicit joins have an existing durable promise.
      return this.pump(out, { done: false, value: { kind: "await", future } });
    }

    private async resumeChild() {
      if (this.state.status === "retry") {
        const promise = store.getInternal(this.id);
        if (promise?.state === "pending" && (promise.nextAttemptAt ?? 0) <= now()) {
          const { effect } = this.state;
          this.state = { status: "running" };
          await this.run(effect);
        }
        return;
      }
      await this.resume();
      if (this.result && !this.expired()) settleInternal(this.id, this.result);
    }

    private async close(result?: Completion) {
      if (this.children.size) await Promise.all([...this.children.values()].map((child) => child?.active));
      const pending: Future[] = [];
      for (const [future, child] of this.children) {
        if (child) child.active = undefined;
        if (lookup(future)?.state === "pending") pending.push(future);
        else this.children.delete(future);
      }
      if (!result) return;
      if (pending.length) {
        this.completion = result;
        return this.wait(pending);
      }
      this.state = result;
    }

    private wait(pending: Future[]) {
      this.state = { status: "waiting", pending };
      const t = now();
      for (const f of pending) {
        if (f.scope === "external" && f.address) store.awaitExternal(f.id, f.address, selfAddress, t);
        else store.registerCallbackInternal(f.id);
      }
      onOutbox?.();
    }

    private perform(eff: Effect) {
      if (eff.kind === "await") return this.join(eff.future);
      const ms = eff.kind === "sleep" ? eff.ms : eff.timeout;
      if (!Number.isFinite(ms)) {
        const name = eff.kind === "sleep" ? "Sleep duration" : "Timeout";
        return { ok: false as const, error: new RangeError(`${name} must be a finite number`) };
      }
      if (eff.kind === "beginRpc") return this.rpc(eff);
      const t = now();
      const tags = eff.kind === "promise" ? eff.tags : eff.kind === "sleep" ? { "resonate:timer": "true" } : {};
      const deadline = Math.trunc(t + Math.max(0, ms));
      const timeoutAt = eff.kind === "beginRun" ? Math.min(this.deadline, deadline) : deadline;
      const { promise } = store.createPromiseInternal(eff.id, undefined, tags, timeoutAt, t);
      const future = new Future(eff.id, "internal");
      if (eff.kind === "sleep") return this.join(future);
      if (eff.kind === "beginRun" && promise.state === "pending") {
        const child = new Execution(eff.id, promise.timeoutAt);
        this.children.set(future, child);
        if (!halt && (promise.nextAttemptAt ?? t) <= t) child.active = child.run(eff);
        else child.state = { status: "retry", effect: eff };
      }
      return { ok: true as const, value: future };
    }

    private async run(eff: RunEffect) {
      await this.drive(eff.fn, eff.args);
      const result = this.result;
      if (this.expired() || !result) return;
      if (result.status === "rejected" && result.leaf) {
        const cur = store.getInternal(this.id);
        if (cur?.state !== "pending") return;
        const delay = eff.retryPolicy?.next((cur.attempts ?? 0) + 1) ?? null;
        if (delay !== null && Number.isFinite(delay)) {
          this.state = { status: "retry", effect: eff };
          return store.scheduleRetry(this.id, Math.trunc(now() + Math.max(0, delay)), result.error.message);
        }
        if (eff.onExhausted === "halt") {
          halt ??= { id: this.id, reason: result.error.message };
          return store.scheduleRetry(this.id, null, result.error.message);
        }
      }
      settleInternal(this.id, result);
    }

    private async rpc(eff: Extract<Effect, { kind: "beginRpc" }>) {
      const id = eff.explicitId ?? (await uuidv5(eff.naturalId));
      if (this.expired()) return;
      const target = eff.target.replace(/\/+$/, "");
      try {
        if (!isValidRootId(id)) throw new Error(`Invalid RPC root ID: ${id}`);
        if (id === root.id && target === `do://${service}`) throw new Error(`Self-RPC is not allowed: ${id}`);
        const address = `${target}/${id}`;
        const t = now();
        store.createPromiseExternal(id, { func: eff.func, args: eff.args },
          { ...eff.tags, "resonate:target": target, "resonate:trace": traceId },
          Math.trunc(t + Math.max(0, eff.timeout)), t, address);
        onOutbox?.();
        const future = new Future(id, "external", address);
        this.children.set(future, null);
        return { ok: true as const, value: future };
      } catch (e) {
        return { ok: false as const, error: toError(e) };
      }
    }

    private async join(future: Future) {
      await this.children.get(future)?.active;
      if (this.expired()) return;
      const promise = lookup(future);
      if (future.scope === "internal" && promise?.tags["resonate:external"] !== "true") {
        const owner = parentOf(future.id);
        if (owner !== this.id) return { ok: false as const, error: new Error(`Only ${owner} can await local execution ${future.id}`) };
      }
      if (!promise || promise.state === "pending") return this.wait([future]);
      return unwrapSettled(promise);
    }
  }

  function advanceClock() {
    const t = now();
    if (t !== checkedAt) {
      checkedAt = t;
      const expiry = store.expire(t);
      for (const p of expiry.settled) {
        if (p.id === halt?.id) halt = undefined;
        onSettled?.(p);
      }
      if (expiry.settled.length) onOutbox?.();
    }
    return t;
  }

  function lookup(f: Future<any>) {
    return f.scope === "internal" ? store.getInternal(f.id) : store.getExternal(f.id);
  }

  function settleInternal(id: string, res: Completion) {
    let settled;
    try {
      settled = store.settlePromiseInternal(id, res.status, res.status === "resolved" ? res.value : res.error.message, now());
    } catch (e) {
      settled = store.settlePromiseInternal(id, "rejected", toError(e).message, now());
    }
    if (settled.transitioned && settled.promise) onSettled?.(settled.promise);
    onOutbox?.();
  }

  return { executeUntilBlocked: driveTree };
}
