import { QuickJS, type HostFunction } from "quickjs-wasi";
import { storeMethods, type Context, type Effect, type ExecuteOutcome } from "./engine.js";
import engine from "./engine.generated.js";
import type { ExecutionOptions } from "./sdk.js";

const MAX_SNAPSHOT = 1_900_000; // Leave room in the Durable Object SQLite row.

export interface QuickWorkflow {
  wasm: WebAssembly.Module;
  source: string;
  bundle: string;
}

export function quickjs(wasm: WebAssembly.Module,
  workflow: (ctx: Context, ...args: any[]) => Generator<Effect, unknown, any>,
): QuickWorkflow {
  return { wasm, source: workflow.toString(), bundle: engine };
}

export function quickjsBundle(wasm: WebAssembly.Module, bundle: string, name: string): QuickWorkflow {
  return { wasm, bundle, source: `sdk.workflows[${JSON.stringify(name)}]` };
}

const bootstrap = (bundle: string) => `
{
const TextEncoder = class { encode(value) { return __encode(value); } };
const crypto = { subtle: { digest(algorithm, bytes) {
  if (algorithm !== "SHA-1") throw new Error("Only SHA-1 is available for workflow IDs");
  return __sha1(bytes instanceof ArrayBuffer ? bytes : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
} } };
${bundle}
}
const __name = (fn, name) => Object.defineProperty(fn, "name", { value: name, configurable: true });
class Response {
  #body;
  constructor({ headers, body, ...metadata }) {
    Object.assign(this, metadata);
    this.#body = body;
    const entries = new Map(headers);
    this.headers = {
      get: name => entries.get(name.toLowerCase()) ?? null,
      has: name => entries.has(name.toLowerCase()),
      [Symbol.iterator]: () => entries.entries(),
    };
  }
  get bodyUsed() { return this.#body === undefined; }
  async arrayBuffer() {
    if (this.bodyUsed) throw new TypeError('Body already consumed');
    const body = this.#body;
    this.#body = undefined;
    return body;
  }
  async text() { return __decode(await this.arrayBuffer()); }
  async json() { return JSON.parse(await this.text()); }
  toJSON() { throw new TypeError('Read the response body before returning from ctx.run'); }
}
function fetch(url, init = {}) {
  if (sdk.isDrivingGenerator()) throw new Error('Use fetch inside an async ctx.run or ctx.beginRun');
  if (typeof url !== 'string' || (init.body != null && typeof init.body !== 'string')) {
    throw new TypeError('Expected a URL string and optional string body');
  }
  return __fetch(url, JSON.stringify(init)).then(response => new Response(response));
}

function start(workflow, { origin, service, args }) {
  if (typeof workflow !== "function") throw new Error("Unknown QuickJS workflow export");
  const store = { origin };
  for (const name of sdk.storeMethods) {
    const call = globalThis["__" + name];
    delete globalThis["__" + name];
    store[name] = (...values) => {
      const result = call(...values.map(value => JSON.stringify(value)));
      return result === undefined ? undefined : JSON.parse(result);
    };
  }
  return sdk.createEngine({
    workflow, args, service, store, now: __now, onOutbox: __outbox,
    onSettled: promise => __settled(JSON.stringify(promise)),
  });
}
`;

async function digest(bytes: Uint8Array<ArrayBuffer>) {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function openVM<Env>(opts: ExecutionOptions<Env> & { workflow: QuickWorkflow }) {
  const { store, service, args, workflow: def } = opts;
  const input = JSON.stringify({ origin: store.origin, service, args });
  const program = `${bootstrap(def.bundle)}\nconst execution = start((${def.source}), JSON.parse(${JSON.stringify(input)}));`;
  const key = await digest(new TextEncoder().encode("quickjs-wasi@3.10.0:" + program));
  const restored = await restore();
  const vm = restored ?? await QuickJS.create(def.wasm);

  async function restore() {
    try {
      const row = store.snapshot(key);
      if (row && await digest(row.bytes) === row.hash) {
        return await QuickJS.restore(QuickJS.deserializeSnapshot(row.bytes), def.wasm);
      }
    } catch { /* A cache miss must never prevent replay. */ }
  }

  // The WASM trampoline duplicates callback results; release each original on the next call.
  let returned: ReturnType<HostFunction> | undefined;
  function bind(name: string, callback: HostFunction) {
    const fn: HostFunction = function (...args) {
      returned?.dispose();
      returned = callback.apply(this, args);
      return returned;
    };
    if (restored) vm.registerHostCallback(name, fn);
    else vm.newFunction(name, fn).consume(handle => vm.global.setProp(name, handle));
  }

  async function request(url: string, init: RequestInit) {
    const response = await fetch(url, init);
    return {
      url: response.url, redirected: response.redirected, ok: response.ok,
      status: response.status, statusText: response.statusText,
      headers: [...response.headers], body: await response.arrayBuffer(),
    };
  }

  bind("__fetch", (url, init) => vm.hostToHandle(request(url.toString(), JSON.parse(init.toString()))));
  bind("__decode", body => vm.newString(new TextDecoder().decode(body.toArrayBuffer())));

  bind("__encode", value => vm.newUint8Array(new TextEncoder().encode(value.toString())));
  bind("__sha1", bytes => vm.hostToHandle(crypto.subtle.digest("SHA-1", bytes.toArrayBuffer())));
  bind("__now", () => vm.newNumber(opts.now()));
  bind("__outbox", () => { opts.onOutbox?.(); return vm.undefined; });
  bind("__settled", value => { opts.onSettled?.(JSON.parse(value.toString())); return vm.undefined; });
  for (const name of storeMethods) {
    bind(`__${name}`, (...values) => {
      const args = values.map(v => v.isUndefined ? undefined : JSON.parse(v.toString()));
      const result = Reflect.apply(store[name], store, args);
      return vm.hostToHandle(JSON.stringify(result));
    });
  }

  if (!restored) {
    try {
      vm.evalCode(program).dispose();
    } catch (error) {
      vm.dispose();
      throw error;
    }
  }
  return {
    async executeUntilBlocked(): Promise<ExecuteOutcome> {
      const pending = vm.evalCode("execution.executeUntilBlocked()").consume(handle => vm.resolvePromise(handle));
      vm.executePendingJobs();
      const result = await pending;
      returned?.dispose();
      returned = undefined;
      if ("error" in result) throw result.error.consume(error => vm.dump(error));
      return result.value.consume(value => vm.dump(value) as ExecuteOutcome);
    },
    dispose: () => vm.dispose(),
    async snapshot() {
      try {
        if (vm.getLinearMemorySize() > MAX_SNAPSHOT) return;
        const bytes = vm.snapshotBytes();
        if (bytes.length > MAX_SNAPSHOT) return;
        const hash = await digest(bytes as Uint8Array<ArrayBuffer>);
        return { version: key, hash, bytes };
      } catch { /* Oversized or unavailable cache: keep the promise journal. */ }
    },
  };
}
