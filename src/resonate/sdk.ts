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
  let halt: { id: string; reason: string } | undefined;
  const root = store.getInternal(store.origin)!;
  const traceId = root.tags["resonate:trace"] ?? store.origin;
  let checkedAt: number | undefined;

  function expired(deadline = root.timeoutAt) {
    const t = now();
    if (t !== checkedAt) {
      checkedAt = t;
      const expiry = store.expire(t);
      if (expiry.wake) woke = true;
      for (const p of expiry.settled) {
        if (p.id === halt?.id) halt = undefined;
        onSettled?.(p);
      }
      if (expiry.settled.length) onOutbox?.();
    }
    return t >= deadline || t >= root.timeoutAt;
  }

  function lookup(f: Future<any>) {
    return f.scope === "internal" ? store.getInternal(f.id) : store.getExternal(f.id);
  }

  async function waitForJoin(futures: Future<any>[]) {
    if (!inFlight.size) return;
    if (futures.length === 1 && futures[0].scope === "internal") return inFlight.get(futures[0].id);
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
    let settled;
    try {
      settled = store.settlePromiseInternal(id, res.status, res.status === "resolved" ? res.value : res.error.message, now());
    } catch (e) {
      settled = store.settlePromiseInternal(id, "rejected", toError(e).message, now());
    }
    if (settled.wake) woke = true;
    if (settled.transitioned && settled.promise) onSettled?.(settled.promise);
    onOutbox?.();
  }

  async function runChild(eff: Extract<Effect, { kind: "beginRun" }>, deadline: number) {
    const { id, fn, args, retryPolicy, onExhausted } = eff;
    const child = await drive(id, fn, args, deadline);
    if (expired(deadline) || child.status === "blocked") return;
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
        halt ??= { id, reason: child.error.message };
        return;
      }
    }
    settleInternal(id, child);
  }

  async function drainScope(futures: Future<any>[]): Promise<boolean> {
    if (!futures.length) return false;
    await Promise.all(futures.map((f) => inFlight.get(f.id)));
    const pending = futures.filter((f) => store.getInternal(f.id)?.state === "pending");
    for (const f of pending) store.registerCallbackInternal(f.id);
    return pending.length > 0;
  }

  async function drive(promiseId: string, fn: Workflow<Env>, fnArgs: unknown[], deadline = root.timeoutAt): Promise<DriveResult> {
    if (expired(deadline)) return { status: "blocked" };
    const ctx = new Context(promiseId, env, service);
    const scopeRuns = new Set<Future<any>>();
    let out: unknown;
    let step: IteratorResult<Effect, unknown>;
    try {
      out = fn(ctx, ...fnArgs);
      if (!isGenerator(out)) return { status: "resolved", value: await out };
      step = out.next();
    } catch (e) {
      return { status: "rejected", error: toError(e), leaf: !isGenerator(out) };
    }

    while (!step.done) {
      if (expired(deadline)) return { status: "blocked" };
      const eff = step.value;
      let resume: { ok: true; value: unknown } | { ok: false; error: Error };

      if ("timeout" in eff && !Number.isFinite(eff.timeout)) {
        resume = { ok: false, error: new RangeError("Timeout must be a finite number") };
      } else if (eff.kind === "beginRun" || eff.kind === "promise") {
        const t = now();
        const tags = eff.kind === "promise" ? eff.tags : {};
        const { promise } = store.createPromiseInternal(eff.id, undefined, tags, Math.trunc(t + Math.max(0, eff.timeout)), t);
        const f = new Future(eff.id, "internal");
        if (eff.kind === "beginRun") {
          const backingOff = promise.nextAttemptAt !== undefined && promise.nextAttemptAt > t;
          if (promise.state === "pending" && !backingOff && !halt && !inFlight.has(eff.id)) {
            inFlight.set(eff.id, runChild(eff, promise.timeoutAt).finally(() => inFlight.delete(eff.id)));
          }
          scopeRuns.add(f);
        }
        resume = { ok: true, value: f };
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
      } else if (eff.kind === "beginRpc") {
        const externalId = eff.explicitId ?? (await uuidv5(eff.naturalId));
        if (expired(deadline)) return { status: "blocked" };
        const target = eff.target.replace(/\/+$/, "");
        if (!isValidRootId(externalId)) {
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
        if (expired(deadline)) return { status: "blocked" };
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
    while (result.status === "blocked" && inFlight.size > 0 && !expired()) await Promise.allSettled([...inFlight.values()]);
    if (expired()) return { kind: "settled" };
  } while (result.status === "blocked" && woke && !halt);
  if (halt) return { kind: "halted", reason: halt.reason };
  if (result.status === "blocked") return { kind: "blocked" };
  settleInternal(store.origin, result);
  return { kind: "settled" };
}
