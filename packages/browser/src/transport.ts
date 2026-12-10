/** Byte stream over a ticket-authorized WebSocket. Payloads are TLS ciphertext. */
export interface Io {
  read(): Promise<Uint8Array | null>;
  write(bytes: Uint8Array): Promise<void>;
  close(): Promise<void>;
}
export async function socket(url: string, registration?: unknown): Promise<Io> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    let queue: Uint8Array[] = [];
    let waiting: ((bytes: Uint8Array | null) => void) | null = null;
    let ended = false;
    let ready = !registration;
    let connected = false;
    const timer = setTimeout(() => {
      ws.close();
      reject(Error('Connection timed out'));
    }, 15000);
    const io: Io = {
      read: () =>
        queue.length
          ? Promise.resolve(queue.shift()!)
          : ended
            ? Promise.resolve(null)
            : new Promise((r) => {
                waiting = r;
              }),
      write: (bytes) => {
        if (ended || ws.readyState !== WebSocket.OPEN) throw Error('Connection closed');
        ws.send(Uint8Array.from(bytes));
        return Promise.resolve();
      },
      close: async () => {
        ws.close();
      },
    };
    const finish = () => {
      ended = true;
      waiting?.(null);
      waiting = null;
      clearTimeout(timer);
    };
    ws.onopen = () => {
      if (registration) ws.send(JSON.stringify(registration));
      else {
        clearTimeout(timer);
        connected = true;
        resolve(io);
      }
    };
    ws.onmessage = (event) => {
      if (!ready) {
        try {
          const response = JSON.parse(event.data);
          if (!response.ready) throw Error();
          ready = true;
          clearTimeout(timer);
          connected = true;
          resolve(io);
        } catch {
          ws.close();
          reject(Error('Browser connection rejected'));
        }
        return;
      }
      const data = new Uint8Array(event.data);
      if (waiting) {
        const r = waiting;
        waiting = null;
        r(data);
      } else {
        queue.push(data);
        if (queue.reduce((n, b) => n + b.length, 0) > 4 * 1024 * 1024) {
          ws.close();
          finish();
        }
      }
    };
    ws.onerror = () => {
      finish();
      reject(Error('Could not reach verification service'));
    };
    ws.onclose = () => {
      finish();
      if (!connected) reject(Error('Connection closed before setup completed'));
    };
  });
}
export function websocketUrl(origin: string, path: string): string {
  const url = new URL(path, origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.href;
}
