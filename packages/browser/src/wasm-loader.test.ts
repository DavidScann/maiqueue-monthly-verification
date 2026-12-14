import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { wasmResponse } from "./wasm-loader";
// @ts-expect-error The build helper is a JavaScript module.
import { patchWasmSpawn } from "../patch-wasm-spawn.mjs";

describe("resumable WASM download", () => {
  const base = new URL("https://example.test/browser/tlsn-wasm/0123456789abcdef/");
  const parts = [
    { size: 2, integrity: "sha256-first" },
    { size: 1, integrity: "sha256-second" },
    { size: 1, integrity: "sha256-third" },
  ];
  const fetchPart = vi.fn<(url: URL, init: RequestInit) => Promise<Response>>();
  const progress = vi.fn();
  function pending(_url: URL, { signal }: RequestInit) {
    return new Promise<Response>((_, reject) => {
      signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", fetchPart.mockReset());
    progress.mockClear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("retains a later part while retrying an interrupted body and a short response in order", async () => {
    fetchPart
      .mockResolvedValueOnce(new Response(new ReadableStream({
        start(controller) { controller.error(new TypeError("interrupted")); },
      })))
      .mockResolvedValueOnce(new Response("C"))
      .mockResolvedValueOnce(new Response("A"))
      .mockResolvedValueOnce(new Response("AB"))
      .mockResolvedValueOnce(new Response("D"));
    const response = wasmResponse(base, parts, progress);
    expect(response.headers.get("content-type")).toBe("application/wasm");
    const bytes = response.text();
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchPart).toHaveBeenCalledTimes(2);
    expect(progress).toHaveBeenCalledWith(expect.stringContaining("retrying part 1 of 3"));
    await vi.advanceTimersByTimeAsync(2_001);
    expect(await bytes).toBe("ABCD");
    const expectedOrder = [0, 1, 0, 0, 2];
    expect(fetchPart).toHaveBeenCalledTimes(expectedOrder.length);
    for (const [n, index] of expectedOrder.entries()) {
      const [url, init] = fetchPart.mock.calls[n];
      expect(url.href).toBe(new URL(index + ".wasm", base).href);
      expect(init).toMatchObject({
        integrity: parts[index].integrity, credentials: "omit", redirect: "error",
        cache: expectedOrder.indexOf(index) === n ? "default" : "reload",
      });
    }
    expect(progress).toHaveBeenLastCalledWith(expect.stringContaining("3 of 3 parts ready"));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts a stalled part and retries it with a fresh signal", async () => {
    fetchPart.mockImplementationOnce(pending).mockResolvedValueOnce(new Response("AB"));
    const bytes = wasmResponse(base, parts.slice(0, 1), progress).text();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchPart.mock.calls[0][1].signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await bytes).toBe("AB");
    expect(fetchPart.mock.calls[1][1].signal?.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops after four network failures and aborts the in-flight part", async () => {
    fetchPart.mockRejectedValue(new TypeError("offline"))
      .mockRejectedValueOnce(new TypeError("offline")).mockImplementationOnce(pending);
    const failure = expect(wasmResponse(base, parts, progress).arrayBuffer()).rejects.toThrow("interrupted");
    await vi.advanceTimersByTimeAsync(7_000);
    await failure;
    expect(fetchPart).toHaveBeenCalledTimes(5);
    expect(fetchPart.mock.calls[1][1].signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([404, 410])("does not retry a missing version (HTTP %i)", async status => {
    fetchPart.mockResolvedValueOnce(new Response(null, { status }));
    await expect(wasmResponse(base, parts.slice(0, 1), progress).arrayBuffer()).rejects.toThrow("interrupted");
    expect(fetchPart).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels both active downloads when the compiler stops reading", async () => {
    fetchPart.mockImplementation(pending);
    const reader = wasmResponse(base, parts, progress).body!.getReader();
    const read = reader.read();
    await vi.advanceTimersByTimeAsync(0);
    await reader.cancel();
    expect((await read).done).toBe(true);
    await vi.runAllTimersAsync();
    expect(fetchPart).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchPart.mock.calls) expect(init.signal?.aborted).toBe(true);
    expect(progress).not.toHaveBeenCalled();
  });
});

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
