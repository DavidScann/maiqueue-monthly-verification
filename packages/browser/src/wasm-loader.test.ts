import { describe, expect, it } from "vitest";
// @ts-expect-error The build helper is a JavaScript module.
import { patchWasmSpawn } from "../patch-wasm-spawn.mjs";

describe("spawned WASM threads", () => {
  it("passes the compiled module and shared memory to async init without another fetch", async () => {
    const input = "const a = await pkg.default({ module, memory }); const b = await pkg.default({ module, memory }); return [a, b];";
    const patched = patchWasmSpawn(input);
    const module = await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    const memory = new WebAssembly.Memory({initial: 1, maximum: 1, shared: true});
    const received: unknown[] = [];
    const pkg = {default: async (options: {module_or_path?: WebAssembly.Module; memory?: WebAssembly.Memory}) => {
      // This is the pinned wasm-bindgen API: an absent module_or_path triggers a fetch.
      if (options.module_or_path === undefined) throw Error("unexpected WASM download");
      expect(options.module_or_path).toBe(module);
      expect(options.memory).toBe(memory);
      received.push(options);
      return "reused";
    }};
    const run = new Function("pkg", "module", "memory", `return (async () => {${patched}})()`);
    expect(await run(pkg, module, memory)).toEqual(["reused", "reused"]);
    expect(received).toHaveLength(2);
  });
  it("fails visibly if an upstream loader changes instead of silently shipping the wrong initializer", () => {
    expect(() => patchWasmSpawn("await pkg.default({ module });")).toThrow("Unexpected web-spawn loader");
  });
});
