import { GAMES } from './policy';
import type { Io } from './transport';

interface PrivateRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}
interface PrivateHttps {
  readonly closed: boolean;
  request(input: PrivateRequest): Promise<{ status: number; headers: [string, string][]; body: string }>;
  close(): void;
}
interface Connection {
  host: string;
  io: Io;
  tls: PrivateHttps;
}
const IDLE_MS = 20_000;

async function dispose({ io, tls }: Connection) {
  try { tls.close(); } finally { await io.close(); }
}

/** The worker serializes operations. Only a completely drained session can be idle. */
export class PrivateSession {
  private idle?: Connection;
  private deadline = 0;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private relay: (host: string) => Promise<Io>,
    private open: (io: Io, host: string) => Promise<PrivateHttps>,
  ) {}

  private async connect(host: string): Promise<Connection> {
    const io = await this.relay(host);
    try {
      return { host, io, tls: await this.open(io, host) };
    } catch (error) {
      await io.close();
      throw error;
    }
  }

  async close() {
    clearTimeout(this.timer);
    const connection = this.idle;
    this.idle = undefined;
    if (connection) await dispose(connection);
  }

  async request(url: URL, input: Omit<PrivateRequest, 'url'>) {
    const host = url.hostname;
    // A suspended tab may resume with its idle timer still waiting to run.
    if (this.idle && (this.idle.host !== host || Date.now() >= this.deadline ||
        this.idle.io.closed || this.idle.tls.closed)) await this.close();
    clearTimeout(this.timer);
    let connection = this.idle;
    this.idle = undefined;
    for (;;) {
      const reused = !!connection;
      connection ??= await this.connect(host);
      let response;
      try {
        response = await connection.tls.request({ ...input, url: url.href });
      } catch (error) {
        await dispose(connection);
        // Only CHUNITHM's read-only play selection may repeat a POST. A stale
        // auth connection must never cause a second credential submission.
        const retryable = input.method === 'GET' || (input.method === 'POST' &&
          host === GAMES.chunithm.host && url.pathname === '/mobile/record/playlog/sendPlaylogDetail/');
        if (!reused || !retryable || !(error instanceof Error) || error.name !== 'PrivateReuseError') throw error;
        connection = undefined; // the new connection can never qualify for another retry
        continue;
      }
      if (connection.tls.closed || connection.io.closed) {
        await dispose(connection);
      } else {
        this.idle = connection;
        this.deadline = Date.now() + IDLE_MS;
        this.timer = setTimeout(() => { void this.close(); }, IDLE_MS);
      }
      return response;
    }
  }
}
