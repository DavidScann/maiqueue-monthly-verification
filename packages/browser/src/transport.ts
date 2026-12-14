/** Ordered byte stream for the proof protocol and the private TLS relay. */
export interface Io {
  /** Bytes handed off by the browser. This does not imply peer acknowledgement. */
  readonly sentBytes: number;
  /** Bytes read by the prover. Excludes buffered messages waiting for it. */
  readonly receivedBytes: number;
  read(): Promise<Uint8Array | null>;
  write(bytes: Uint8Array): Promise<void> | void;
  close(): Promise<void>;
}

// The proof engine can stall if it receives a burst of TLS records in one
// event-loop turn. WebSocket messages can split or coalesce those records.
// Apply this only to game-server reads during a proof.
export function proofTlsRelay(io: Io): Io {
  const header = new Uint8Array(5);
  let pending: Uint8Array = new Uint8Array();
  let first = true;

  async function fill(target: Uint8Array, offset = 0) {
    while (offset < target.length) {
      if (!pending.length) {
        const chunk = await io.read();
        if (chunk === null && offset === 0) return false;
        if (!chunk?.length) throw Error('Incomplete TLS record');
        pending = chunk;
      }
      const count = Math.min(target.length - offset, pending.length);
      target.set(pending.subarray(0, count), offset);
      pending = pending.subarray(count);
      offset += count;
    }
    return true;
  }

  return {
    get sentBytes() { return io.sentBytes; },
    get receivedBytes() { return io.receivedBytes; },
    write: bytes => io.write(bytes),
    close: () => io.close(),
    async read() {
      if (!await fill(header)) return null;
      const [type, major, , high, low] = header;
      const size = high * 256 + low;
      // Mirror TLSNotary's OpaqueMessage::read before allocating the payload.
      if (type < 20 || type > 24 || major !== 3 || size >= 16384 + 2048 || (!size && type !== 23)) {
        throw Error('Invalid TLS record');
      }
      const record = new Uint8Array(header.length + size);
      record.set(header);
      await fill(record, header.length);
      if (!first) await new Promise(resolve => setTimeout(resolve, 0));
      first = false;
      return record;
    },
  };
}

// Wasm copies each write into a new Uint8Array. WebSocket.send takes its own
// snapshot. Hold off further Wasm writes when the phone outpaces its uplink.
const HIGH_WATER = 256 * 1024;
const LOW_WATER = 64 * 1024;
const MAX_QUEUED = 4 * 1024 * 1024;
const MAX_STALL_MS = 300_000;

export async function socket(url: string, registration?: unknown, onDisconnect?: () => void): Promise<Io> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    const queue: Uint8Array[] = [];
    let queued = 0, written = 0, consumed = 0;
    let waiting: ((bytes: Uint8Array | null) => void) | null = null;
    let ended = false;
    let closing = false;
    let connected = false;
    // The relay's short reason code survives so the page can say what failed.
    const failed = (message: string, code: string) => Object.assign(Error(message), { code });
    const timer = setTimeout(() => {
      reject(failed('Connection timed out', 'net'));
      ws.close();
    }, 15_000);
    function ready() {
      clearTimeout(timer);
      connected = true;
      resolve(io);
    }
    function finish() {
      if (ended) return;
      ended = true;
      if (connected && !closing) onDisconnect?.();
      waiting?.(null);
      waiting = null;
      clearTimeout(timer);
      if (!connected) reject(failed('Connection closed before setup completed', 'net'));
    }
    async function drain() {
      let previous = ws.bufferedAmount;
      let updated = performance.now();
      let delay = 10;
      while (ws.bufferedAmount > LOW_WATER) {
        await new Promise(resolve => setTimeout(resolve, delay));
        if (ended || ws.readyState !== WebSocket.OPEN) throw Error('Connection closed');
        // Avoid waking a slow phone 100 times a second while the radio is idle.
        if (ws.bufferedAmount < previous) {
          updated = performance.now();
          delay = 10;
        } else delay = Math.min(100, delay * 2);
        if (performance.now() - updated >= MAX_STALL_MS) {
          ws.close();
          throw Error('Upload stalled');
        }
        previous = ws.bufferedAmount;
      }
    }
    const io: Io = {
      get sentBytes() { return Math.max(0, written - ws.bufferedAmount); },
      get receivedBytes() { return consumed; },
      read() {
        const bytes = queue.shift();
        if (bytes) {
          queued -= bytes.length;
          consumed += bytes.length;
          return Promise.resolve(bytes);
        }
        if (ended) return Promise.resolve(null);
        return new Promise(resolve => { waiting = resolve; });
      },
      write(bytes) {
        if (ended || ws.readyState !== WebSocket.OPEN) throw Error('Connection closed');
        ws.send(bytes.buffer instanceof ArrayBuffer ? bytes as Uint8Array<ArrayBuffer> : Uint8Array.from(bytes));
        written += bytes.byteLength;
        if (ws.bufferedAmount >= HIGH_WATER) return drain();
      },
      async close() { closing = true; ws.close(); },
    };
    ws.onopen = () => {
      if (registration) ws.send(JSON.stringify(registration));
      else ready();
    };
    ws.onmessage = (event) => {
      if (ended) return;
      if (!connected) {
        let reply: { ready?: unknown; code?: unknown } | undefined;
        try { reply = JSON.parse(event.data); } catch { /* Invalid registration reply. */ }
        if (reply?.ready === true) return ready();
        const code = typeof reply?.code === 'string' && /^[a-z]{1,16}$/.test(reply.code) ? reply.code : 'rejected';
        reject(failed('Browser connection rejected', code));
        ws.close();
        return;
      }
      if (!(event.data instanceof ArrayBuffer) || !event.data.byteLength || queued + event.data.byteLength > MAX_QUEUED) {
        ws.close();
        finish();
        return;
      }
      const data = new Uint8Array(event.data);
      if (waiting) {
        const deliver = waiting;
        waiting = null;
        consumed += data.length;
        deliver(data);
      } else {
        queue.push(data);
        queued += data.length;
      }
    };
    ws.onerror = () => {
      reject(failed('Could not reach verification service', 'net'));
      finish();
    };
    ws.onclose = finish;
  });
}
export function websocketUrl(origin: string, path: string): string {
  const url = new URL(path, origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.href;
}
