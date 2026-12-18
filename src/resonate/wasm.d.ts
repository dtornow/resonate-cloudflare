declare module "quickjs-wasi/quickjs.wasm" {
  const wasm: WebAssembly.Module;
  export default wasm;
}

declare module "*.txt" {
  const source: string;
  export default source;
}
