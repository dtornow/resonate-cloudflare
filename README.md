![Resonate on Cloudflare Durable Objects: Millions of Tiny Workflow Engines](web/header.svg)

Durable execution on Cloudflare Durable Objects. Each workflow is one Durable Object instance in its own SQLite database.

## Get started

Point your coding agent to this repository, or paste:

```text
Read https://github.com/dtornow/resonate-do and set up a Resonate Durable Objects workflow in this project.
```

## QuickJS checkpoints (experimental)

Opt individual root generators into Vercel's `quickjs-wasi` runtime. Wrangler
imports the compiled Wasm module. Both runtimes use `src/resonate/engine.ts`
for the SDK, scheduler and execution tree. `npm ci` and the build scripts bundle
that same source for QuickJS. Native workflows use it directly, without Wasm.

### Workflow modules with imports

From the repository root, `npm run dev` runs Wrangler. Its custom build hook
uses esbuild to bundle the workflow module, its imports and the shared engine
into `generated/workflows.txt`. Wrangler loads that file as text and the Wasm
as a compiled module. No separate build process is needed.

For a root-level Wrangler config and an entry at `src/guest/workflows.ts`:

```jsonc
{
  "build": {
    "command": "node bundle-engine.mjs ./src/guest/workflows.ts",
    "watch_dir": ["src/guest", "src/resonate/engine.ts", "src/resonate/id.ts"]
  }
}
```

```ts
// src/guest/workflows.ts
import { type Context, options } from "../resonate/engine.js";
import { triple } from "./math.js";

export function* foo(ctx: Context, n: number) {
  yield* ctx.sleep(1000);
  return yield* ctx.run(() => triple(n), options({ timeout: 5000 }));
}
```

Register the same export twice to choose the runtime by workflow name:

```ts
// src/worker.ts
import wasm from "quickjs-wasi/quickjs.wasm";
import bundle from "../generated/workflows.txt";
import { quickjsBundle, Resonate } from "./resonate/index.js";
import { foo } from "./guest/workflows.js";

export class App extends Resonate<Env> {
  workflows = {
    native: foo,
    snapshot: quickjsBundle(wasm, bundle, "foo"),
  };
}
```

Use the guest-safe `engine.js` entry for SDK imports inside workflows. Only
include dependencies that can run in QuickJS; bundling does not provide Node
or Worker APIs. Add any other imported source directories to `watch_dir`;
keep generated files and `.wrangler` outside it. The bundle and selected
export are part of the snapshot key, so changing a helper invalidates old
images. See `src/resonate/test/guest` for a working example.

### Inline workflows without imports

```ts
import wasm from "quickjs-wasi/quickjs.wasm";
import { quickjs, Resonate } from "./resonate/index.js";

export class App extends Resonate<Env> {
  readonly service = "APP";
  workflows = {
    approval: quickjs(wasm, function* (ctx, price: number) {
      const quote = yield* ctx.beginRun(function* (child) {
        yield* child.sleep(1000);
        return price * 2;
      });
      const decision = yield* ctx.promise<string>();
      return (yield* decision) === "yes" ? (yield* quote) : 0;
    }),
  };
}
```

Use a self-contained `function*` expression. The bundled function source runs
inside QuickJS, not its surrounding module. `ctx.run(fn, ...args)` and
`ctx.beginRun(fn, ...args)` run local functions in the **same VM**. Functions,
arguments and captured variables stay in the guest. Local calls can be sync,
async, or generators that yield durable operations.
Results are still journaled as JSON, so return data, not live objects.

The Worker provides the promise store, clock, alarms, RPC delivery and HTTP. Use
`ctx.rpc`/`beginRpc` with `ctx.options({ target: "do://MATH" })` to call another
service. Worker imports and `ctx.env` aren't available in the guest.

### HTTP inside an async run

```ts
quickjs(wasm, function* (ctx, x: number) {
  const a = yield* ctx.beginRun(async () => {
    const response = await fetch("https://example.com/number");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return Number(await response.text());
  });
  const b = yield* ctx.beginRun(function* (child) {
    yield* child.sleep(2000);
    return x * 3;
  });
  return (yield* a) + (yield* b);
});
```

QuickJS runs the async function; the Worker performs HTTP. `fetch` accepts a
URL string, method, plain headers and optional string body. Responses are
buffered and expose status, `ok`, headers, `text()`, `json()` and `arrayBuffer()`.
Read the body and return JSON data, not the Response. Streaming isn't supported.

**The run is durable, not each fetch.** Await all I/O inside `ctx.run` or
`ctx.beginRun`, not directly in the generator. The scheduler waits for async
runs to finish before reporting a blocked tree and saving its snapshot. A crash
before the result is recorded can repeat every request in that run. Use stable
idempotency keys for writes. A recorded result is reused even on full replay.

### Blocking, snapshotting and recovery

`createExecution` in `src/resonate/sdk.ts` returns a handle. Calling
`execution.executeUntilBlocked()` advances it until it is blocked, settled or
halted. Both runtimes keep a blocked tree alive for warm resume.
`await execution.snapshot()` captures a blocked VM without writing to storage
or consuming the handle. `execution.dispose()` releases it. The standalone
`executeUntilBlocked(options)` helper still snapshots and disposes after one turn.

The Durable Object owns at most one parked execution for its root:

1. **Warm resume:** reuse the same iterators and check existing promises. This
   also works when a snapshot was too large to save.
2. **Cold restore (QuickJS):** load the checksummed SQLite image, rebind host
   callbacks and resume the same scheduler, children, retries and iterators.
   The host does not rebuild the tree or reissue pending operations.
3. **Replay:** after native eviction or if no compatible image survives, use
   journaled results instead of repeating completed runs.

For QuickJS the Worker normally saves a checkpoint when blocked, but skips the copy if
another wake is already queued. Halting drops the in-memory execution; continuing
can use the last checkpoint. Settlement releases the execution and deletes the
image. Do not rely on mutations made by a completed child during replay. Return
its result instead, and keep effect order stable for running workflows. Replay
or resuming an older image may reorder independent concurrent effects. When
order matters, await one run before starting the next.

This stores raw VM memory (including workflow data), not an encrypted export.
The cap is 1.9 MB per image. The implementation trades a full image write at
each eligible suspension for less replay; it does not truncate promise history.
