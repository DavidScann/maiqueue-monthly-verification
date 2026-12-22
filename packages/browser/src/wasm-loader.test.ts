import { afterEach, describe, expect, it, vi } from "vitest";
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

import { startVerifier } from "./wasm-loader";

describe("verifier startup", () => {
  const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
  const pkg = () => ({ default: vi.fn(async () => {}), initialize: vi.fn(async () => {}) });
  afterEach(() => vi.restoreAllMocks());

  it("uses the original shared memory and thread settings on capable browsers", async () => {
    const memory = vi.spyOn(WebAssembly, "Memory");
    const api = pkg();
    await startVerifier(api, module, 31, vi.fn());
    expect(memory).toHaveBeenCalledExactlyOnceWith({ initial: 31, maximum: 65536, shared: true });
    expect(api.initialize).toHaveBeenCalledExactlyOnceWith({level: "Off"}, Math.min(4, navigator.hardwareConcurrency || 2));
  });

  it("retries a rejected reservation before instantiating the module exactly once", async () => {
    const memory = vi.spyOn(WebAssembly, "Memory").mockImplementationOnce(function () { throw RangeError(); });
    const api = pkg();
    await startVerifier(api, module, 37, vi.fn());
    expect(memory).toHaveBeenNthCalledWith(2, { initial: 37, maximum: 16384, shared: true });
    expect(api.default).toHaveBeenCalledExactlyOnceWith({ module_or_path: module, memory: memory.mock.results[1].value });
    expect(api.initialize).toHaveBeenCalledTimes(1);
  });

  it("stops if neither shared allocation works", async () => {
    vi.spyOn(WebAssembly, "Memory").mockImplementation(function () { throw Error("secret-test-value"); });
    const api = pkg();
    await expect(startVerifier(api, module, 31, vi.fn())).rejects.toThrow(/LOAD-MEMORY/);
    expect(api.default).not.toHaveBeenCalled();
  });

  it.each([["default", "INSTANCE"], ["initialize", "THREADS"]] as const)("isolates %s failures", async (method, stage) => {
    const api = pkg();
    api[method].mockRejectedValueOnce(Error("secret-test-value"));
    const error = await startVerifier(api, module, 31, vi.fn()).catch(e => e);
    expect(error.message).toContain("LOAD-" + stage);
    expect(error.message).not.toContain("secret-test-value");
    expect(api[method]).toHaveBeenCalledTimes(1);
  });
});
