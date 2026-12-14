/** Adapt web-spawn 0.2.1 to the pinned wasm-bindgen asynchronous init API. */
export function patchWasmSpawn(source) {
  // initSync uses `module`; async init uses `module_or_path`. Passing `module`
  // to async init silently discards the compiled module and fetches the WASM
  // binary again for every spawned thread.
  const calls = source.match(/pkg\.default\(\{ module, memory \}\)/g) || [];
  if (calls.length !== 2) throw Error("Unexpected web-spawn loader: review the WASM initializer before building");
  return source
    .replace(/import\(['"]\.\.\/\.\.\/\.\.['"]\)/g, "import('../../../tlsn_wasm.js')")
    .replaceAll("pkg.default({ module, memory })", "pkg.default({ module_or_path: module, memory })");
}
