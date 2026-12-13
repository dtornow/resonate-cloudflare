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
  id?: string;
  timeout?: number;
  retryPolicy?: RetryPolicy;
  onExhausted?: "reject" | "halt";
}

export interface RpcOptions {
  id?: string;
  target?: string;
  timeout?: number;
  tags?: Record<string, string>;
}

export interface PromiseOptions {
  id?: string;
  timeout?: number;
  tags?: Record<string, string>;
}

export interface SleepOptions {
  id?: string;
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

  private nextId(explicit?: string): string {
    if (explicit !== undefined && (explicit.length === 0 || explicit.includes(".") || explicit.includes(":"))) {
      throw new Error(`Invalid promise ID segment: ${explicit}`);
    }
    const id = explicit !== undefined ? joinId(this.id, explicit) : joinId(this.id, String(++this.seq));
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
      id: this.nextId(opts.id),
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

  *sleep(ms: number, opts?: SleepOptions | Options<SleepOptions>): Generator<Effect, void, any> {
    if (opts instanceof Options) opts = opts.opts;
    yield { kind: "sleep", id: this.nextId(opts?.id), ms };
  }

  *promise<T = unknown>(opts?: PromiseOptions | Options<PromiseOptions>): Generator<Effect, Future<T>, any> {
    if (opts instanceof Options) opts = opts.opts;
    return (yield {
      kind: "promise",
      id: this.nextId(opts?.id),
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

type DriveResult =
  | { status: "blocked" }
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
  const inFlight = new Map<string, Promise<void>>();
  let woke = false;
  let haltReason: string | undefined;
  const traceId = store.getInternal(store.origin)?.tags["resonate:trace"] ?? store.origin;

  function lookup(f: Future<any>) {
    return f.scope === "internal" ? store.getInternal(f.id) : store.getExternal(f.id);
  }

  async function waitForJoin(futures: Future<any>[]) {
    if (!inFlight.size) return;
    if (futures.length === 1) {
      if (futures[0].scope === "internal") await inFlight.get(futures[0].id);
      return;
    }
    const failed = Symbol();
    try {
      await Promise.all(futures.map(async (f) => {
        const active = f.scope === "internal" && inFlight.get(f.id);
        if (active) await active;
        const p = lookup(f);
        if (p && p.state !== "pending" && p.state !== "resolved") throw failed;
      }));
    } catch (e) {
      if (e !== failed) throw e;
    }
  }

  function settleInternal(id: string, res: Exclude<DriveResult, { status: "blocked" }>) {
    if (res.status === "resolved") {
      try {
        return store.settlePromiseInternal(id, "resolved", res.value, now());
      } catch (e) {
        return store.settlePromiseInternal(id, "rejected", toError(e).message, now());
      }
    }
    return store.settlePromiseInternal(id, "rejected", res.error.message, now());
  }

  async function runChild(
    id: string,
    fn: Workflow<Env>,
    fnArgs: unknown[],
    retryPolicy: RetryPolicy | undefined,
    onExhausted: "reject" | "halt",
  ): Promise<void> {
    const child = await drive(id, fn, fnArgs);
    if (child.status === "blocked") return;
    if (child.status === "rejected" && child.leaf) {
      const cur = store.getInternal(id);
      if (!cur || cur.state !== "pending") return;
      const delay = retryPolicy ? retryPolicy.next((cur.attempts ?? 0) + 1) : null;
      if (delay !== null && Number.isFinite(delay)) {
        store.scheduleRetry(id, Math.trunc(now() + Math.max(0, delay)), child.error.message);
        return;
      }
      if (onExhausted === "halt") {
        store.scheduleRetry(id, null, child.error.message);
        haltReason ??= child.error.message;
        return;
      }
    }
    const settled = settleInternal(id, child);
    if (settled.wake) woke = true;
    if (settled.transitioned && settled.promise) {
      onSettled?.(settled.promise);
      onOutbox?.();
    }
  }

  async function drainScope(futures: Future<any>[]): Promise<boolean> {
    if (futures.length === 0) return false;
    await Promise.all(futures.map((f) => inFlight.get(f.id)));
    let blocked = false;
    for (const f of futures) {
      const p = store.getInternal(f.id);
      if (!p || p.state === "pending") {
        store.registerCallbackInternal(f.id);
        blocked = true;
      }
    }
    return blocked;
  }

  async function drive(promiseId: string, fn: Workflow<Env>, fnArgs: unknown[]): Promise<DriveResult> {
    const ctx = new Context(promiseId, env, service);
    const scopeRuns = new Set<Future<any>>();
    let out: unknown;
    try {
      out = fn(ctx, ...fnArgs);
    } catch (e) {
      return { status: "rejected", error: toError(e), leaf: true };
    }
    if (!isGenerator(out)) {
      try {
        return { status: "resolved", value: await out };
      } catch (e) {
        return { status: "rejected", error: toError(e), leaf: true };
      }
    }

    let step: IteratorResult<Effect, unknown>;
    try {
      step = out.next();
    } catch (e) {
      return { status: "rejected", error: toError(e), leaf: false };
    }

    while (!step.done) {
      const eff = step.value;
      let resume: { ok: true; value: unknown } | { ok: false; error: Error };

      if (eff.kind === "beginRun") {
        if (!Number.isFinite(eff.timeout)) {
          resume = { ok: false, error: new RangeError("Timeout must be a finite number") };
        } else {
          const t = now();
          const { promise } = store.createPromiseInternal(eff.id, undefined, {}, Math.trunc(t + Math.max(0, eff.timeout)), t);
          const backingOff = promise.nextAttemptAt !== undefined && promise.nextAttemptAt > t;
          if (promise.state === "pending" && !backingOff && haltReason === undefined && !inFlight.has(eff.id)) {
            const task = runChild(eff.id, eff.fn, eff.args, eff.retryPolicy, eff.onExhausted).finally(() => inFlight.delete(eff.id));
            inFlight.set(eff.id, task);
          }
          const f = new Future(eff.id, "internal");
          scopeRuns.add(f);
          resume = { ok: true, value: f };
        }
      } else if (eff.kind === "sleep") {
        if (!Number.isFinite(eff.ms)) {
          resume = { ok: false, error: new RangeError("Sleep duration must be a finite number") };
        } else {
          const t = now();
          const { promise } = store.createPromiseInternal(eff.id, undefined, { "resonate:timer": "true" }, Math.trunc(t + Math.max(0, eff.ms)), t);
          if (promise.state === "pending") {
            store.registerCallbackInternal(eff.id);
            return { status: "blocked" };
          }
          resume = unwrapSettled(promise);
        }
      } else if (eff.kind === "promise") {
        if (!Number.isFinite(eff.timeout)) {
          resume = { ok: false, error: new RangeError("Timeout must be a finite number") };
        } else {
          const t = now();
          store.createPromiseInternal(eff.id, undefined, eff.tags, Math.trunc(t + Math.max(0, eff.timeout)), t);
          resume = { ok: true, value: new Future(eff.id, "internal") };
        }
      } else if (eff.kind === "beginRpc") {
        const externalId = eff.explicitId ?? (await uuidv5(eff.naturalId));
        const target = eff.target.replace(/\/+$/, "");
        if (!Number.isFinite(eff.timeout)) {
          resume = { ok: false, error: new RangeError("Timeout must be a finite number") };
        } else if (!isValidRootId(externalId)) {
          resume = { ok: false, error: new Error(`Invalid RPC root ID: ${externalId}`) };
        } else if (externalId === store.origin && target === `do://${service}`) {
          resume = { ok: false, error: new Error(`Self-RPC is not allowed: ${externalId}`) };
        } else {
          const address = `${target}/${externalId}`;
          const t = now();
          try {
            store.createPromiseExternal(
              externalId,
              { func: eff.func, args: eff.args },
              { ...eff.tags, "resonate:target": target, "resonate:trace": traceId },
              Math.trunc(t + Math.max(0, eff.timeout)),
              t,
              address,
            );
            onOutbox?.();
            resume = { ok: true, value: new Future(externalId, "external", address) };
          } catch (e) {
            resume = { ok: false, error: toError(e) };
          }
        }
      } else {
        await waitForJoin(eff.futures);
        const pending: Future<any>[] = [];
        const vals: unknown[] = [];
        let firstErr: Error | undefined;
        for (const f of eff.futures) {
          const p = lookup(f);
          if (!p || p.state === "pending") {
            pending.push(f);
          } else {
            const u = unwrapSettled(p);
            if (u.ok) vals.push(u.value);
            else if (!firstErr) firstErr = u.error;
          }
        }
        if (firstErr) {
          for (const f of eff.futures) scopeRuns.delete(f);
          resume = { ok: false, error: firstErr };
        } else if (pending.length > 0) {
          const t = now();
          for (const f of pending) {
            if (f.scope === "external" && f.address) store.awaitExternal(f.id, f.address, selfAddress, t);
            else store.registerCallbackInternal(f.id);
          }
          onOutbox?.();
          return { status: "blocked" };
        } else {
          resume = { ok: true, value: vals };
        }
      }

      try {
        step = resume.ok ? out.next(resume.value) : out.throw(resume.error);
      } catch (e) {
        if (await drainScope([...scopeRuns])) return { status: "blocked" };
        return { status: "rejected", error: toError(e), leaf: false };
      }
    }

    if (await drainScope([...scopeRuns])) return { status: "blocked" };
    return { status: "resolved", value: step.value };
  }

  let result: DriveResult;
  do {
    woke = false;
    store.clearCallbacksInternal();
    result = await drive(store.origin, workflow, args);
    while (result.status === "blocked" && inFlight.size > 0) await Promise.allSettled([...inFlight.values()]);
  } while (result.status === "blocked" && woke && haltReason === undefined);
  if (haltReason !== undefined) return { kind: "halted", reason: haltReason };
  if (result.status === "blocked") return { kind: "blocked" };
  const settled = settleInternal(store.origin, result);
  if (settled.transitioned && settled.promise) onSettled?.(settled.promise);
  onOutbox?.();
  return { kind: "settled" };
}
