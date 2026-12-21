/** Ordered byte stream for the proof protocol and the private TLS relay. */
export interface Io {
  /** Bytes handed off by the browser. This does not imply peer acknowledgement. */
  readonly sentBytes: number;
  readonly closed: boolean;
  read(): Promise<Uint8Array | null>;
  write(bytes: Uint8Array): Promise<void> | void;
  close(): Promise<void>;
}

// Wasm copies each write into a new Uint8Array. WebSocket.send takes its own
// snapshot. Hold off further Wasm writes when the phone outpaces its uplink.
const HIGH_WATER = 256 * 1024;
const LOW_WATER = 64 * 1024;
const MAX_QUEUED = 4 * 1024 * 1024;
const MAX_STALL_MS = 120_000;

export async function socket(url: string, registration?: unknown): Promise<Io> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    const queue: Uint8Array[] = [];
    let queued = 0, written = 0;
    let waiting: ((bytes: Uint8Array | null) => void) | null = null;
    let ended = false;
    let connected = false;
    // The relay's short reason code survives so the page can say what failed.
    const failed = (message: string, code: string) => Object.assign(Error(message), { code });
    // The managed relay allows 12s for authorization and 10s to connect.
    const timer = setTimeout(() => {
      reject(failed('Connection timed out', 'net'));
      ws.close();
    }, registration ? 35_000 : 15_000);
    function ready() {
      clearTimeout(timer);
      connected = true;
      resolve(io);
    }
    function finish() {
      ended = true;
      waiting?.(null);
      waiting = null;
      clearTimeout(timer);
      if (!connected) reject(failed('Connection closed before setup completed', 'net'));
    }
    async function drain() {
      let previous = ws.bufferedAmount;
      let updated = performance.now();
      while (ws.bufferedAmount > LOW_WATER) {
        await new Promise(resolve => setTimeout(resolve, 10));
        if (ended || ws.readyState !== WebSocket.OPEN) throw Error('Connection closed');
        if (ws.bufferedAmount < previous) updated = performance.now();
        if (performance.now() - updated >= MAX_STALL_MS) {
          ws.close();
          throw Error('Upload stalled');
        }
        previous = ws.bufferedAmount;
      }
    }
    const io: Io = {
      get closed() { return ended || ws.readyState !== WebSocket.OPEN; },
      get sentBytes() { return Math.max(0, written - ws.bufferedAmount); },
      read() {
        const bytes = queue.shift();
        if (bytes) {
          queued -= bytes.length;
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
      async close() { ws.close(); },
    };
    ws.onopen = () => {
      if (registration) ws.send(JSON.stringify(registration));
      else ready();
    };
    ws.onmessage = (event) => {
      if (ended) return;
      if (!connected) {
        let reply: { ready?: unknown; code?: unknown } | undefined;
        try { reply = JSON.parse(event.data); } catch { /* Not a registration reply. */ }
        if (reply?.ready === true) {
          ready();
          return;
        }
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
