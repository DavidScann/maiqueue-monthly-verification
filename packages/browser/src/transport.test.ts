import { afterEach, expect, it, vi } from "vitest";
import { socket } from "./transport";

function stubRelay(reply: string | null) {
  vi.stubGlobal("WebSocket", class {
    static OPEN = 1;
    readyState = 1;
    bufferedAmount = 0;
    binaryType = "";
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onerror?: () => void;
    onclose?: () => void;
    constructor() { queueMicrotask(() => this.onopen?.()); }
    send() {
      queueMicrotask(() => reply === null ? this.onerror?.() : this.onmessage?.({ data: reply }));
    }
    close() {}
  });
}
afterEach(() => vi.unstubAllGlobals());

it("keeps the relay's reason code on a refused registration", async () => {
  stubRelay(JSON.stringify({ error: "Browser connection rejected", code: "limit" }));
  await expect(socket("wss://example.test/browser-relay", { ticket: "t", host: "h" }))
    .rejects.toMatchObject({ message: "Browser connection rejected", code: "limit" });
});
it("marks malformed refusals and network failures without trusting server text", async () => {
  stubRelay(JSON.stringify({ error: "x", code: "<script>" }));
  await expect(socket("wss://example.test/browser-relay", {})).rejects.toMatchObject({ code: "rejected" });
  stubRelay(null);
  await expect(socket("wss://example.test/browser-relay", {})).rejects.toMatchObject({ code: "net" });
});
