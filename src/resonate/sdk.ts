import { isValidId, isValidRootId, joinId, uuidv5 } from "./id.js";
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
  | { kind: "await"; futures: Future<any>[] };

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
    const values = (yield { kind: "await", futures: [this] }) as [T];
    return values[0];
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
  private seq = 0;

  constructor(
    readonly id: string,
    readonly env: Env,
    private service: string,
  ) {}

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

  *all<const T extends readonly Future<any>[]>(
    futures: T,
  ): Generator<Effect, { [K in keyof T]: T[K] extends Future<infer V> ? V : never }, any> {
    return (yield { kind: "await", futures: [...futures] }) as any;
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

type Completion =
  | { status: "resolved"; value: unknown }
  | { status: "rejected"; error: Error; leaf: boolean };

export async function executeUntilBlocked<Env>(opts: {
  store: Store;
  now: () => number;
  env: Env;
  service: string;
  workflow: Workflow<Env>;
  args: unknown[];
  onOutbox?: () => void;
  onSettled?: (p: PromiseRecord) => void;
}): Promise<ExecuteOutcome> {
  const { store, now, env, service, workflow, args, onOutbox, onSettled } = opts;
  const selfAddress = `do://${service}/${store.origin}`;
  let halt: { id: string; reason: string } | undefined;
  const root = store.getInternal(store.origin)!;
  const traceId = root.tags["resonate:trace"] ?? store.origin;
  let checkedAt = -Infinity;

  async function replay(): Promise<ExecuteOutcome> {
    while (true) {
      store.clearCallbacksInternal();
      const tree = new Execution(root.id, root.timeoutAt);
      await tree.drive(workflow, args);
      if (!tree.result && !tree.expired()) await tree.finishLocalWork();
      if (tree.expired()) return { kind: "settled" };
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
    private readonly joined = new Set<Future>();
    private active?: Promise<void>;
    private state: Completion | { status: "running" | "retry" }
      | { status: "waiting"; pending: Future[]; failFast: boolean } = { status: "running" };

    constructor(readonly id: string, readonly deadline: number) {}

    get result() {
      return this.state.status === "resolved" || this.state.status === "rejected" ? this.state : undefined;
    }

    isBlocked(): boolean {
      return !this.result && !this.canProgress();
    }

    private canProgress(): boolean {
      if (this.deadline <= checkedAt) return false;
      if (this.state.status === "running") return true;
      if (this.state.status !== "waiting") return false;
      const states = this.state.pending.map((f) => lookup(f)?.state ?? "pending");
      if (!states.includes("pending")) return true;
      if (this.state.failFast && states.some((s) => s !== "pending" && s !== "resolved")) return true;
      return [...this.children.values()].some((child) => child?.canProgress());
    }

    expired() { return advanceClock() >= Math.min(this.deadline, root.timeoutAt); }

    async drive(fn: Workflow<Env>, args: unknown[]): Promise<void> {
      if (this.expired()) return;
      let out: unknown;
      let step: IteratorResult<Effect, unknown>;
      try {
        out = fn(new Context(this.id, env, service), ...args);
        if (!isGenerator(out)) {
          this.state = { status: "resolved", value: await out };
          return;
        }
        step = out.next();
      } catch (e) {
        this.state = { status: "rejected", error: toError(e), leaf: !isGenerator(out) };
        return;
      }
      while (!step.done) {
        if (this.expired()) return;
        const effect = this.perform(step.value);
        const resume = effect instanceof Promise ? await effect : effect;
        if (!resume) return;
        try {
          step = resume.ok ? out.next(resume.value) : out.throw(resume.error);
        } catch (e) {
          return this.close({ status: "rejected", error: toError(e), leaf: false });
        }
      }
      return this.close({ status: "resolved", value: step.value });
    }

    async finishLocalWork(): Promise<void> {
      if (this.active) await this.active;
      await Promise.all([...this.children.values()].map((child) => child?.finishLocalWork()));
    }

    private async close(result: Completion) {
      const unjoined = [...this.children.keys()].filter((f) => !this.joined.has(f));
      if (unjoined.length) await Promise.all(unjoined.map((f) => this.children.get(f)?.active));
      const pending = unjoined.filter((f) => lookup(f)?.state === "pending");
      if (pending.length) return this.wait(pending, false);
      this.state = result;
    }

    private wait(pending: Future[], failFast: boolean) {
      this.state = { status: "waiting", pending, failFast };
      const t = now();
      for (const f of pending) {
        if (f.scope === "external" && f.address) store.awaitExternal(f.id, f.address, selfAddress, t);
        else store.registerCallbackInternal(f.id);
      }
      onOutbox?.();
    }

    private perform(eff: Effect) {
      if (eff.kind === "await") return this.join(eff.futures);
      const ms = eff.kind === "sleep" ? eff.ms : eff.timeout;
      if (!Number.isFinite(ms)) {
        const name = eff.kind === "sleep" ? "Sleep duration" : "Timeout";
        return { ok: false as const, error: new RangeError(`${name} must be a finite number`) };
      }
      if (eff.kind === "beginRpc") return this.rpc(eff);
      const t = now();
      const tags = eff.kind === "promise" ? eff.tags : eff.kind === "sleep" ? { "resonate:timer": "true" } : {};
      const { promise } = store.createPromiseInternal(eff.id, undefined, tags, Math.trunc(t + Math.max(0, ms)), t);
      const future = new Future(eff.id, "internal");
      if (eff.kind === "sleep") return promise.state === "pending" ? this.wait([future], false) : unwrapSettled(promise);
      if (eff.kind === "beginRun" && promise.state === "pending") {
        const child = new Execution(eff.id, promise.timeoutAt);
        this.children.set(future, child);
        if (!halt && (promise.nextAttemptAt ?? t) <= t) child.active = child.run(eff);
        else child.state = { status: "retry" };
      }
      return { ok: true as const, value: future };
    }

    private async run(eff: Extract<Effect, { kind: "beginRun" }>) {
      await this.drive(eff.fn, eff.args);
      const result = this.result;
      if (this.expired() || !result) return;
      if (result.status === "rejected" && result.leaf) {
        const cur = store.getInternal(this.id);
        if (cur?.state !== "pending") return;
        const delay = eff.retryPolicy?.next((cur.attempts ?? 0) + 1) ?? null;
        if (delay !== null && Number.isFinite(delay)) {
          this.state = { status: "retry" };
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

    private async waitForLocal(futures: Future[]) {
      if (futures.length === 1) return this.children.get(futures[0])?.active;
      if (!futures.some((f) => this.children.get(f)?.active)) return;
      const failed = Symbol();
      try {
        await Promise.all(futures.map(async (f) => {
          const active = this.children.get(f)?.active;
          if (active) await active;
          const p = lookup(f);
          if (p && p.state !== "pending" && p.state !== "resolved") throw failed;
        }));
      } catch (e) {
        if (e !== failed) throw e;
      }
    }

    private async join(futures: Future[]) {
      await this.waitForLocal(futures);
      if (this.expired()) return;
      const pending: Future[] = [];
      const values: unknown[] = [];
      let failure: Error | undefined;
      for (const f of futures) {
        const p = lookup(f);
        if (!p || p.state === "pending") pending.push(f);
        else {
          const result = unwrapSettled(p);
          if (result.ok) values.push(result.value);
          else failure ??= result.error;
        }
      }
      if (!failure && pending.length) return this.wait(pending, true);
      for (const f of futures) this.joined.add(f);
      return failure ? { ok: false as const, error: failure } : { ok: true as const, value: values };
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

  return replay();
}
