import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { proofTlsRelay, socket } from './transport';

const high = 256 * 1024, low = 64 * 1024;
let ws: TestSocket;

class TestSocket {
  static OPEN = 1;
  readyState = 0;
  bufferedAmount = 0;
  binaryType = 'blob';
  onopen!: () => void;
  onmessage!: (event: { data: string | ArrayBuffer }) => void;
  onclose!: () => void;
  onerror!: () => void;
  constructor() { ws = this; }
  open() { this.readyState = TestSocket.OPEN; this.onopen(); }
  send = vi.fn((data: string | Uint8Array) => {
    this.bufferedAmount += typeof data === 'string' ? new TextEncoder().encode(data).length : data.byteLength;
  });
  close() { this.readyState = 3; this.onclose(); }
}

function open(registration?: unknown) {
  const pending = socket('wss://verifier.test/', registration);
  ws.open();
  return pending;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', TestSocket);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('proof uploads', () => {
  it('reports a dropped proof socket once, and ignores an intentional close', async () => {
    const interrupted = vi.fn();
    for (const drop of [false, true]) {
      const ready = socket('wss://verifier.test/', undefined, interrupted);
      ws.open();
      const io = await ready;
      const read = io.read();
      if (drop) { ws.onerror(); ws.onclose(); }
      else await io.close();
      expect(await read).toBeNull();
      expect(interrupted).toHaveBeenCalledTimes(drop ? 1 : 0);
    }
  });
  it('reports bytes drained from the browser and pauses writes between the watermarks', async () => {
    const io = await open();
    expect(io.write(new Uint8Array(high - 1))).toBeUndefined();
    const resumed = vi.fn();
    const pending = Promise.resolve(io.write(new Uint8Array(1))).then(resumed);
    expect(io.sentBytes).toBe(0);
    ws.bufferedAmount = low + 1;
    await vi.advanceTimersByTimeAsync(100);
    expect(resumed).not.toHaveBeenCalled();
    expect(io.sentBytes).toBe(high - low - 1);
    ws.bufferedAmount = low;
    await vi.advanceTimersByTimeAsync(100);
    await pending;
    expect(resumed).toHaveBeenCalledOnce();
    expect(io.sentBytes).toBe(high - low);
    ws.bufferedAmount = 0;
    expect(io.sentBytes).toBe(high);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('copies just the requested view from shared Wasm memory', async () => {
    const io = await open();
    const bytes = new Uint8Array(new SharedArrayBuffer(4));
    bytes.set([1, 2, 3, 4]);
    await io.write(bytes.subarray(1, 3));
    bytes.fill(0);
    expect(ws.send).toHaveBeenCalledWith(Uint8Array.of(2, 3));
  });

  it('allows a slow upload to progress beyond two minutes, then closes after five idle minutes', async () => {
    const io = await open();
    const read = io.read();
    const failed = expect(io.write(new Uint8Array(high))).rejects.toThrow('Upload stalled');
    await vi.advanceTimersByTimeAsync(110_000);
    ws.bufferedAmount -= 1024;
    await vi.advanceTimersByTimeAsync(299_000);
    expect(ws.readyState).toBe(TestSocket.OPEN);
    await vi.advanceTimersByTimeAsync(2_000);
    await failed;
    expect(await read).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects a blocked write and releases a waiting reader on disconnect', async () => {
    const io = await open();
    const read = io.read();
    const failed = expect(io.write(new Uint8Array(high))).rejects.toThrow('Connection closed');
    ws.close();
    await vi.advanceTimersByTimeAsync(100);
    await failed;
    expect(await read).toBeNull();
    expect(() => io.write(new Uint8Array(1))).toThrow('Connection closed');
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('relay registration and reads', () => {
  it('waits for readiness and delivers buffered and pending reads in order', async () => {
    const pending = open({ host: 'fixture.test' });
    expect(ws.binaryType).toBe('arraybuffer');
    expect(ws.send).toHaveBeenCalledWith('{"host":"fixture.test"}');
    ws.bufferedAmount = 0;
    ws.onmessage({ data: '{"ready":true}' });
    const io = await pending;
    expect(vi.getTimerCount()).toBe(0);
    expect(io.sentBytes).toBe(0);
    ws.onmessage({ data: Uint8Array.of(1).buffer });
    ws.onmessage({ data: Uint8Array.of(2).buffer });
    expect(io.receivedBytes).toBe(0);
    expect(await io.read()).toEqual(Uint8Array.of(1));
    expect(io.receivedBytes).toBe(1);
    expect(await io.read()).toEqual(Uint8Array.of(2));
    const read = io.read();
    ws.onmessage({ data: Uint8Array.of(3).buffer });
    expect(await read).toEqual(Uint8Array.of(3));
    expect(io.receivedBytes).toBe(3);
    await io.close();
    expect(await io.read()).toBeNull();
  });

  it('closes an unacknowledged registration after 15 seconds', async () => {
    const failed = expect(open({})).rejects.toThrow('Connection timed out');
    await vi.advanceTimersByTimeAsync(15_000);
    await failed;
    expect(ws.readyState).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects a malformed registration acknowledgment and clears its timer', async () => {
    const pending = open({});
    ws.onmessage({ data: '{"ready":"false"}' });
    await expect(pending).rejects.toThrow('Browser connection rejected');
    expect(ws.readyState).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports an early connection failure without waiting for registration to time out', async () => {
    const pending = socket('wss://verifier.test/');
    ws.onerror();
    ws.close();
    await expect(pending).rejects.toThrow('Could not reach verification service');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds unread bytes and restores space as the reader consumes them', async () => {
    const io = await open();
    const data = new ArrayBuffer(4 * 1024 * 1024);
    ws.onmessage({ data });
    expect((await io.read())?.length).toBe(data.byteLength);
    ws.onmessage({ data });
    expect(ws.readyState).toBe(TestSocket.OPEN);
    ws.onmessage({ data: new ArrayBuffer(1) });
    expect(ws.readyState).toBe(3);
    expect((await io.read())?.length).toBe(data.byteLength);
    expect(await io.read()).toBeNull();
  });
});

describe('game-server TLS reads during a proof', () => {
  it('separates coalesced records and yields a turn between each, even after the peer closes', async () => {
    const io = proofTlsRelay(await open());
    const handshake = Uint8Array.of(22, 3, 3, 0, 2, 1, 2);
    const data = Uint8Array.of(23, 3, 3, 0, 3, 3, 4, 5);
    const alert = Uint8Array.of(21, 3, 3, 0, 2, 1, 0);
    ws.onmessage({ data: Uint8Array.of(...handshake, ...data, ...alert).buffer });
    ws.close();
    expect(await io.read()).toEqual(handshake);
    for (const record of [data, alert]) {
      let yielded = false;
      setTimeout(() => { yielded = true; }, 0);
      const read = io.read().then(bytes => ({ bytes, yielded }));
      await vi.runAllTimersAsync();
      expect(await read).toEqual({ bytes: record, yielded: true });
    }
    expect(await io.read()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reassembles a record one byte at a time, retaining the next partial header', async () => {
    const io = proofTlsRelay(await open());
    const record = Uint8Array.of(23, 3, 3, 1, 1, ...new Uint8Array(257).fill(7));
    const next = Uint8Array.of(23, 3, 3, 0, 0);
    const first = io.read();
    for (const byte of record.subarray(0, -1)) ws.onmessage({ data: Uint8Array.of(byte).buffer });
    ws.onmessage({ data: Uint8Array.of(7, ...next.subarray(0, 3)).buffer });
    expect(await first).toEqual(record);
    const second = io.read();
    ws.onmessage({ data: next.slice(3).buffer });
    await vi.runAllTimersAsync();
    expect(await second).toEqual(next);
  });

  it.each([
    { kind: 'type', bytes: [19, 3, 3, 0, 1] },
    { kind: 'version', bytes: [23, 2, 3, 0, 1] },
    { kind: 'empty handshake', bytes: [22, 3, 3, 0, 0] },
    { kind: 'oversize length', bytes: [23, 3, 3, 72, 0] },
  ])('rejects invalid $kind before waiting for a body', async ({ bytes }) => {
    const io = proofTlsRelay(await open());
    ws.onmessage({ data: Uint8Array.from(bytes).buffer });
    await expect(io.read()).rejects.toThrow('Invalid TLS record');
  });

  it.each([
    { kind: 'header', bytes: [23, 3, 3, 0] },
    { kind: 'missing payload', bytes: [23, 3, 3, 0, 2] },
    { kind: 'partial payload', bytes: [23, 3, 3, 0, 2, 7] },
  ])('rejects a truncated record with $kind at EOF', async ({ bytes }) => {
    const io = proofTlsRelay(await open());
    ws.onmessage({ data: Uint8Array.from(bytes).buffer });
    ws.close();
    await expect(io.read()).rejects.toThrow('Incomplete TLS record');
  });

  it('forwards writes, backpressure, byte counts and close to the original socket', async () => {
    const io = proofTlsRelay(await open());
    const bytes = new Uint8Array(high);
    const drain = io.write(bytes);
    expect(drain).toBeInstanceOf(Promise);
    expect(ws.send.mock.calls[0][0]).toBe(bytes);
    expect(io.sentBytes).toBe(0);
    ws.bufferedAmount = 0;
    await vi.runAllTimersAsync();
    await drain;
    expect(io.sentBytes).toBe(high);
    const pending = io.read();
    await io.close();
    expect(ws.readyState).toBe(3);
    expect(await pending).toBeNull();
  });
});
