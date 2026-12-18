import { options, Context } from "../../engine.js";
import { sum } from "./math.js";

export function* http(ctx: Context, port: number) {
  async function triple(value: number) {
    const response = await fetch(`http://127.0.0.1:${Number(port)}/number`, {
      method: "POST", headers: { "X-Run": ctx.id }, body: String(value),
    });
    if (!response.ok || response.headers.get("X-Run") !== ctx.id) throw new Error("Invalid response");
    return await response.json<number>();
  }
  const a = yield* ctx.beginRun(() => triple(7));
  const b = yield* ctx.beginRun(function* (child) {
    yield* child.sleep(150);
    return yield* child.run(() => triple(5));
  });
  return (yield* a) + (yield* b);
}

export function* warm(ctx: Context) {
  // Too large to persist: only a warm VM can keep the original start time.
  const data = new Uint8Array(2_000_000);
  const start = Date.now();
  const recorded = yield* ctx.run(() => start);
  yield* ctx.sleep(150);
  return { warm: start === recorded, bytes: data.length };
}

export function* snapshot(ctx: Context, n: number) {
  const start = Date.now();
  if (!(ctx instanceof Context)) throw new Error("Duplicate SDK in workflow bundle");
  const add = (x: number) => sum(x, n);
  const resumed = yield* ctx.run(function* (child) {
    const before = Date.now();
    yield* child.sleep(150);
    return Date.now() > before && before >= start;
  });
  const doubled = yield* ctx.rpc<number>("double", n, options({ target: "do://MATH" }));
  return { resumed, result: add(doubled) };
}
