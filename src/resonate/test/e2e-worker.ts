import wasm from "quickjs-wasi/quickjs.wasm";
import bundle from "../../../generated/workflows.txt";
import { snapshot } from "./guest/workflows.js";
import { quickjsBundle, type QuickWorkflow } from "../index.js";
import { DurableObject } from "cloudflare:workers";
import { Resonate, createClusterWorker, options, type Context, type ExecuteMsg, type PromiseRecord, type Workflow } from "../index.js";

export interface Env {
  APP: DurableObjectNamespace<AppService>;
  MATH: DurableObjectNamespace<MathService>;
  CALLER: DurableObjectNamespace<CallerDo>;
  INDEX: D1Database;
}

export class CallerDo extends DurableObject<Env> {
  async execute(req?: ExecuteMsg): Promise<void> {
    if (req?.promise) await this.ctx.storage.put(`cb:${req.promise.id}`, req.promise);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST") {
      const { wfId, func, args } = (await request.json()) as { wfId: string; func?: string; args?: unknown[] };
      const stub = this.env.MATH.getByName(wfId);
      if (func) await stub.create({ param: { func, args: args ?? [] } });
      const reg = await stub.registerCallback({ address: `do://CALLER/${this.ctx.id.name}` });
      return Response.json({ reg });
    }
    const wfId = url.searchParams.get("wfId")!;
    const received = (await this.ctx.storage.get<PromiseRecord>(`cb:${wfId}`)) ?? null;
    return Response.json({ received });
  }
}

export class MathService extends Resonate<Env> {
  readonly service = "MATH";

  workflows: Record<string, Workflow<Env>> = {
    *double(ctx: Context<Env>, x: number) {
      return yield* ctx.run(() => x * 2);
    },

    *slowDouble(ctx: Context<Env>, x: number) {
      yield* ctx.sleep(150);
      return yield* ctx.run(() => x * 2);
    },

    *fib(ctx: Context<Env>, n: number): Generator<any, number, any> {
      if (n <= 1) return n;
      const a = yield* ctx.beginRpc<number>("fib", n - 1);
      const b = yield* ctx.beginRpc<number>("fib", n - 2);
      return (yield* a) + (yield* b);
    },

    *fibMemo(ctx: Context<Env>, n: number): Generator<any, number, any> {
      if (n <= 1) return n;
      const a = yield* ctx.beginRpc<number>("fibMemo", n - 1, options({ id: `fib-memo-${n - 1}` }));
      const b = yield* ctx.beginRpc<number>("fibMemo", n - 2, options({ id: `fib-memo-${n - 2}` }));
      return (yield* a) + (yield* b);
    },
  };
}

export class AppService extends Resonate<Env> {
  readonly service = "APP";

  workflows: Record<string, Workflow<Env> | QuickWorkflow> = {
    http: quickjsBundle(wasm, bundle, "http"),
    warm: quickjsBundle(wasm, bundle, "warm"),
    native: snapshot,
    snapshot: quickjsBundle(wasm, bundle, "snapshot"),

    *countdown(ctx: Context<Env>, n: number, delayMs: number) {
      const steps: number[] = [];
      for (let i = n; i > 0; i--) {
        const v = yield* ctx.run(() => i);
        steps.push(v);
        yield* ctx.sleep(delayMs);
      }
      return steps;
    },

    *fanout(ctx: Context<Env>, xs: number[]) {
      const handles = [];
      for (const x of xs) handles.push(yield* ctx.beginRpc<number>("slowDouble", x, options({ target: "do://MATH" })));
      const results = [];
      for (const f of handles) results.push(yield* f);
      return results;
    },

    *approval(ctx: Context<Env>) {
      const p = yield* ctx.promise<string>({ timeout: 300_000 });
      const decision = yield* p;
      return `approved:${decision}`;
    },

    *rpcOverride(ctx: Context<Env>, childId: string, x: number) {
      return yield* ctx.rpc<number>("slowDouble", x, options({ id: childId, target: "do://MATH" }));
    },

    *parallelInternal(ctx: Context<Env>, xs: number[]) {
      const handles = [];
      for (const x of xs) {
        handles.push(
          yield* ctx.beginRun(async () => {
            await new Promise((r) => setTimeout(r, 20));
            return x * 3;
          }),
        );
      }
      const results = [];
      for (const f of handles) results.push(yield* f);
      return results;
    },

    *fooBarBaz(ctx: Context<Env>, count: number) {
      const bars = [];
      for (let i = 1; i <= count; i++) {
        bars.push(
          yield* ctx.beginRun(function* bar(bctx: Context<Env>, n: number) {
            yield* bctx.beginRun(async () => {
              await new Promise((r) => setTimeout(r, 40 + (n % 5) * 30));
              return `bg-${n}`;
            });
            const baz = yield* bctx.beginRun(function* bazFn(zctx: Context<Env>) {
              const internal = yield* zctx.beginRun(async () => {
                await new Promise((r) => setTimeout(r, 20 + (n % 4) * 25));
                return n * 10;
              });
              const rpc = yield* zctx.beginRpc<number>("double", n, options({ target: "do://MATH" }));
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
}

const cluster = createClusterWorker<Env>({ bindings: ["APP", "MATH"] });

export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/caller/")) {
      return env.CALLER.getByName(url.pathname.slice("/caller/".length)).fetch(request);
    }
    return cluster.fetch!(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
