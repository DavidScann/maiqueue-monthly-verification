import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ProofProgress } from './proof-progress';

interface WorkerApi {
  init(ticket: string, origin: string, progress: (message: string) => void, diagnostics?: undefined, sealed?: string,
    save?: (sealed: string, end: number) => boolean): Promise<any>;
  submit(url: string, fields: Record<string, string>): Promise<unknown>;
  openLogin(): Promise<unknown>;
  prove(url: string, progress: (event: ProofProgress) => void): Promise<void>;
}

const { expose, loadWasm, socket } = vi.hoisted(() => ({
  expose: vi.fn<(api: WorkerApi) => void>(), loadWasm: vi.fn(), socket: vi.fn(),
}));
vi.mock('comlink', () => ({ expose }));
vi.mock('./wasm-loader', () => ({ loadWasm }));
vi.mock('./transport', () => ({ socket, proofTlsRelay: (io: unknown) => io, websocketUrl: (_: string, path: string) => path }));

const ticket = btoa(JSON.stringify({ sessionId: '00000000-0000-4000-8000-000000000001' })) + '.synthetic';
const initialize = () => api.init(ticket, 'https://verifier.test', vi.fn());
let api: WorkerApi;
let expiresAt: number;
beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  vi.resetAllMocks();
  expiresAt = Date.now() + 10_000;
  vi.stubGlobal('self', { crossOriginIsolated: true });
  vi.stubGlobal('fetch', async () => Response.json({ expiresAt, challenge: { game: 'maimai' } }));
  await import('./prover.worker');
  api = expose.mock.calls[0][0];
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('rejects expired tickets before downloading and checks again after a slow download', async () => {
  expiresAt = Date.now();
  await expect(initialize()).rejects.toThrow('expired');
  expect(loadWasm).not.toHaveBeenCalled();
  expiresAt += 10_000;
  loadWasm.mockImplementationOnce(async () => { vi.setSystemTime(expiresAt); return {}; });
  await expect(initialize()).rejects.toThrow('expired');
  expect(socket).not.toHaveBeenCalled();
});

it.each([
  { advertised: true, compactV2: true, module: true, cookieSize: 16, budget: 512, compact: true, network: 'CompactV2' },
  { advertised: true, compactV2: true, module: true, cookieSize: 53, budget: 768, compact: true, network: 'CompactV2' },
  { advertised: true, compactV2: true, module: true, cookieSize: 54, budget: 768, compact: true, network: 'CompactV2' },
  { advertised: true, compactV2: true, module: true, cookieSize: 182, budget: 768, compact: false, network: 'Latency' },
  { advertised: false, compactV2: false, module: true, cookieSize: 53, budget: 768, compact: false, network: 'Latency' },
  { advertised: true, compactV2: undefined, module: true, cookieSize: 16, budget: 512, compact: true, network: 'Latency' },
  { advertised: true, compactV2: 'true', module: true, cookieSize: 16, budget: 512, compact: true, network: 'Latency' },
  { advertised: true, compactV2: true, module: false, cookieSize: 16, budget: 512, compact: true, network: 'Latency' },
  { advertised: undefined, compactV2: undefined, module: true, cookieSize: 16, budget: 512, compact: false, network: 'Latency' },
  { advertised: 'true', compactV2: true, module: true, cookieSize: 16, budget: 512, compact: false, network: 'Latency' },
  { advertised: true, compactV2: true, module: true, cookieSize: 1730, budget: 2304, compact: false, network: 'Latency' },
])('negotiates $network for $budget bytes with capabilities $advertised / $compactV2 and module $module', async ({ advertised, compactV2, module, cookieSize, budget, compact, network }) => {
  const register = vi.fn();
  vi.stubGlobal('WebSocket', class {
    onopen!: () => void;
    onmessage!: (event: { data: string }) => void;
    constructor() { queueMicrotask(() => this.onopen()); }
    send(data: string) {
      register(JSON.parse(data));
      this.onmessage({ data: JSON.stringify({ type: 'session_registered', sessionId: 'fixture', compactMpcV1: advertised, compactMpcV2: compactV2 }) });
    }
    close() {}
  });
  const channel = { sentBytes: 0, close: vi.fn() };
  socket.mockResolvedValue(channel);
  const options = vi.fn();
  let stopSetup!: () => void;
  loadWasm.mockResolvedValue({
    ...(module ? { supports_compact_mpc_v2: () => true } : {}),
    private_https_request: async () => ({
      status: 200, headers: [['set-cookie', 'userId=' + 'x'.repeat(cookieSize) + '; Path=/']], body: '',
    }),
    Prover: class {
      constructor(config: unknown) { options(config); }
      setup() { return new Promise((_, reject) => { stopSetup = () => reject(Error('fixture stopped')); }); }
      free() {}
    },
  });
  await initialize();
  await api.openLogin();
  const progress = vi.fn<(event: ProofProgress) => void>();
  const proof = api.prove('https://maimaidx-eng.com/maimai-mobile/record/playlogDetail/?idx=1', progress);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(register).toHaveBeenCalledWith({
    type: 'register', maxSentData: budget, maxRecvData: 65536, sessionData: { challengeTicket: ticket, role: 'account' },
  });
  expect(register).toHaveBeenCalledOnce();
  expect(options).toHaveBeenCalledWith({
    server_name: 'maimaidx-eng.com', mode: 'Mpc', network, max_sent_data: compact ? (cookieSize <= 53 ? 384 : 512) : budget, max_recv_data: 65536,
    max_recv_data_online: 0, defer_decryption_from_start: true,
    ...(compact ? { max_sent_records: 4, max_recv_records_online: 3 } : {}),
  });
  channel.sentBytes = 1000;
  await vi.advanceTimersByTimeAsync(4_000);
  channel.sentBytes = 2000;
  await vi.advanceTimersByTimeAsync(3_999);
  expect(progress.mock.calls.map(([event]) => event)).toEqual([
    { role: 'account', phase: 'setup' },
    { role: 'account', phase: 'setup', sentBytes: 1000 }, { role: 'account', phase: 'setup', sentBytes: 2000 },
  ]);
  await vi.advanceTimersByTimeAsync(1);
  expect(progress).toHaveBeenLastCalledWith({ role: 'account', phase: 'failed', reason: 'expired' });
  channel.sentBytes = 3000;
  await vi.advanceTimersByTimeAsync(2_000);
  expect(progress).toHaveBeenCalledTimes(4);
  stopSetup();
  await expect(proof).rejects.toThrow('fixture stopped');
  expect(vi.getTimerCount()).toBe(0);
});

it('reports only fresh MPC traffic during a slow request and preserves the hard deadline', async () => {
  expiresAt = Date.now() + 3600000;
  vi.stubGlobal('WebSocket', class {
    onopen!: () => void;
    onmessage!: (event: { data: string }) => void;
    constructor() { queueMicrotask(() => this.onopen()); }
    send() {
      this.onmessage({ data: JSON.stringify({ type: 'session_registered', sessionId: 'fixture' }) });
    }
    close() {}
  });
  let stop!: () => void;
  const channel = { sentBytes: 0, receivedBytes: 0, close: vi.fn() };
  socket.mockImplementation(async path => path.startsWith('/verifier?') ? channel : { close: vi.fn() });
  loadWasm.mockResolvedValue({
    private_https_request: async () => ({
      status: 200, headers: [['set-cookie', 'userId=synthetic; Path=/']], body: '',
    }),
    Prover: class {
      async setup() { channel.sentBytes = 42; }
      send_request() { return new Promise((_, reject) => { stop = () => reject(Error('fixture stopped')); }); }
      free() {}
    },
  });
  await initialize();
  await api.openLogin();
  const events: ProofProgress[] = [];
  const proof = api.prove('https://maimaidx-eng.com/maimai-mobile/record/playlogDetail/?idx=1', e => events.push(e));
  await vi.advanceTimersByTimeAsync(4_000);
  expect(events.map(e => e.phase)).toEqual(['setup', 'request']);
  channel.sentBytes++;
  await vi.advanceTimersByTimeAsync(6_000);
  channel.receivedBytes++;
  await vi.advanceTimersByTimeAsync(1_820_000);
  expect(events.slice(2)).toEqual([
    { role: 'account', phase: 'traffic' }, { role: 'account', phase: 'traffic' },
    { role: 'account', phase: 'failed', reason: 'timeout' },
  ]);
  stop();
  await expect(proof).rejects.toThrow('fixture stopped');
  expect(vi.getTimerCount()).toBe(0);
});

// A busy verifier has explicitly declined admission. A dropped socket can
// also mean that admission succeeded and its acknowledgement was lost.
async function registerWith(replies: string[]) {
  const registrations: string[] = [];
  const close = vi.fn();
  vi.stubGlobal('WebSocket', class {
    onopen!: () => void;
    onclose!: () => void;
    onmessage!: (event: { data: string }) => void;
    constructor() { queueMicrotask(() => this.onopen()); }
    send(data: string) {
      registrations.push(JSON.parse(data).sessionData.role);
      const reply = replies.shift();
      if (reply === 'closed') return this.onclose();
      if (reply === 'silent') return;
      const message = reply === 'ready' ? { type: 'session_registered', sessionId: 'fixture' }
        : { type: 'error', message: reply };
      this.onmessage({ data: JSON.stringify(message) });
    }
    close = close;
  });
  const setup = vi.fn().mockRejectedValue(Error('setup stopped'));
  socket.mockResolvedValue({ sentBytes: 0, close: vi.fn() });
  loadWasm.mockResolvedValue({
    private_https_request: async () => ({
      status: 200, headers: [['set-cookie', 'userId=synthetic; Path=/']], body: '',
    }),
    Prover: class { setup = setup; free() {} },
  });
  await initialize();
  await api.openLogin();
  const progress = vi.fn();
  const result = api.prove('https://maimaidx-eng.com/maimai-mobile/record/playlogDetail/?idx=1', progress)
    .then(() => 'unexpected success', (error: Error) => error.message);
  return { registrations, close, setup, progress, result };
}

const busy = 'Verifier busy; retry shortly';
it('waits after a busy refusal, then starts exactly one proof', async () => {
  const job = await registerWith([busy, 'ready']);
  await vi.advanceTimersByTimeAsync(1_999);
  expect(job.registrations).toEqual(['account']);
  expect(job.progress).toHaveBeenCalledWith({ role: 'account', phase: 'waiting' });
  expect(job.setup).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await job.result).toBe('setup stopped');
  expect(job.registrations).toEqual(['account', 'account']);
  expect(job.close).toHaveBeenCalledTimes(2);
  expect(job.setup).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
it('bounds busy replies and the total backoff', async () => {
  expiresAt = Date.now() + 60_000;
  const job = await registerWith(Array(6).fill(busy));
  await vi.advanceTimersByTimeAsync(29_999);
  expect(job.registrations).toHaveLength(4);
  await vi.advanceTimersByTimeAsync(1);
  expect(await job.result).toContain('still busy');
  expect(job.close).toHaveBeenCalledTimes(5);
  expect(job.setup).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
it.each([
  [busy, 'expired'], ['silent', 'expired'], ['closed', 'connection failed'],
  ['Challenge ticket rejected', 'ticket rejected'],
])('does not start another registration after %s with one second left', async (reply, expected) => {
  expiresAt = Date.now() + 1_000;
  const job = await registerWith([reply, 'ready']);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await job.result).toContain(expected);
  expect(job.registrations).toEqual(['account']);
  expect(job.close).toHaveBeenCalledOnce();
  expect(job.setup).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

const login = 'https://lng-tgk-aime-gw.am-all.net/common_auth/login/sid';
const detail = 'https://maimaidx-eng.com/maimai-mobile/record/playlogDetail/?idx=1';
const ok = { status: 200, headers: [], body: '' };
async function privateApi(request: ReturnType<typeof vi.fn>) {
  socket.mockResolvedValue({ close: vi.fn() });
  loadWasm.mockResolvedValue({ private_https_request: request });
  await initialize();
}
it('retries just the dropped GET after a credential POST redirects', async () => {
  const request = vi.fn().mockResolvedValueOnce({ status: 302, headers: [['location', detail]] })
    .mockRejectedValueOnce(Error('disconnect')).mockResolvedValueOnce(ok);
  await privateApi(request);
  const submitted = api.submit(login, { sid: 'synthetic' });
  await vi.advanceTimersByTimeAsync(800);
  await submitted;
  expect(request.mock.calls.map(([, req]) => req.method)).toEqual(['POST', 'GET', 'GET']);
  for (const [, req] of request.mock.calls.slice(1)) expect(req.body).toBeUndefined();
});
it('only retries a transport failure once and does not retry a completed HTTP error', async () => {
  const request = vi.fn().mockRejectedValue(Error('dropped'));
  await privateApi(request);
  const result = expect(api.openLogin()).rejects.toThrow(/could not be reached/);
  await vi.advanceTimersByTimeAsync(800);
  await result;
  expect(request).toHaveBeenCalledTimes(2);
  request.mockResolvedValueOnce({ ...ok, status: 503 });
  await expect(api.openLogin()).rejects.toThrow('HTTP 503');
  expect(request).toHaveBeenCalledTimes(3);
});
it.each([0, 307, 308])('never replays the credential POST after failure or redirect %i', async status => {
  const request = vi.fn();
  if (status) request.mockResolvedValue({ status, headers: [['location', login]] });
  else request.mockRejectedValue(Error('dropped'));
  await privateApi(request);
  await expect(api.submit(login, {sid: 'synthetic'})).rejects.toThrow();
  expect(request).toHaveBeenCalledOnce();
});

it('a lost acknowledgement and reload skip exactly the roles Edge accepted with this binding', async () => {
  vi.useRealTimers();
  expiresAt = Date.now() + 60_000;
  const saved = vi.fn(() => true);
  let binding: string | undefined;
  let rotate = false;
  let acknowledged = false;
  const registrations: string[] = [];
  const modes: string[] = [];
  const relayCalls: unknown[] = [];
  const status = vi.fn((url: URL, options: RequestInit) => {
    const data = JSON.parse(options.body as string);
    expect(Object.keys(data).every(k => ['ticket', 'binding', 'resumeV1'].includes(k))).toBe(true);
    if (url.pathname === '/challenge/ticket') return Response.json({ managedCompute: true, resumeV1: true,
      proxyTlsV1: true, expiresAt, challenge: { game: 'maimai' } });
    expect(url.pathname).toBe('/challenge/status');
    if (data.binding) binding ??= data.binding;
    return Response.json({state: 'pending', completed: acknowledged && binding === data.binding ? ['account', 'rating'] : [],
      exhausted: [], delivering: false });
  });
  vi.stubGlobal('fetch', status);
  vi.stubGlobal('WebSocket', class {
    onopen!: () => void;
    onmessage!: (e: {data: string}) => void;
    constructor() { queueMicrotask(() => this.onopen()); }
    send(text: string) {
      const data = JSON.parse(text);
      expect(data.sessionData.protocol).toBe('proxy-tls-v1');
      registrations.push(data.sessionData.role);
      this.onmessage({ data: JSON.stringify({type: 'session_registered', sessionId: 'fixture', proxyTlsV1: true}) });
    }
    close() {}
  });
  socket.mockImplementation(async (path, registration) => {
    if (registration) relayCalls.push(path);
    return { close: vi.fn(), sentBytes: 0, receivedBytes: 0 };
  });
  loadWasm.mockResolvedValue({ supports_proxy_tls_v1: () => true,
    private_https_request: async () => ({ ...ok, headers: [['set-cookie', 'userId=' + (rotate ? 'changed-session' : 'fixture-session') + '; Path=/']] }),
    Prover: class {
      constructor(config: {mode: string}) { modes.push(config.mode); }
      async setup() {}
      async send_request(io: unknown) { expect(io).toBeUndefined(); throw Error('disconnected'); }
      free() {}
    },
  });
  const start = (data?: string) => api.init(ticket, 'https://verifier.test', vi.fn(), undefined, data, saved);
  await start();
  await api.openLogin();
  await expect(api.prove(detail, vi.fn())).rejects.toThrow('disconnected');
  expect(binding).toMatch(/^[a-f0-9]{64}$/);
  const snapshot = (saved.mock.calls[0] as unknown as [string])[0];
  acknowledged = true;
  vi.resetModules();
  await import('./prover.worker');
  api = expose.mock.calls.at(-1)![0];
  expect(await start(snapshot)).toMatchObject({restored: true, completed: ['account', 'rating']});
  const progress = vi.fn();
  await expect(api.prove(detail, progress)).rejects.toThrow('disconnected');
  expect(progress.mock.calls.slice(0, 2).map(([e]) => e.phase)).toEqual(['complete', 'complete']);
  rotate = true;
  await start(snapshot);
  await expect(api.prove(detail, vi.fn())).rejects.toThrow('disconnected');
  expect(registrations).toEqual(['account', 'record', 'account']);
  expect(modes).toEqual(['Proxy', 'Proxy', 'Proxy']);
  expect(relayCalls).toHaveLength(4); // Sign-in and the three private preflight GETs only.
});

it('closes the negotiated control channel and resumes at rating after a mid-setup data drop', async () => {
  vi.useRealTimers();
  expiresAt = Date.now() + 60_000;
  const registered: string[] = [];
  const closed = new Set<number>();
  let checkpoint = '', accepted = '', role = '', binding = '';
  let disconnect: () => void;
  const events: ProofProgress[] = [];
  const completed: string[] = [];
  vi.stubGlobal('fetch', async (url: URL, opts: RequestInit) => {
    if (url.pathname === '/challenge/ticket') return Response.json({
      managedCompute: true, resumeV1: true, expiresAt, challenge: { game: 'maimai' },
    });
    expect(url.pathname).toBe('/challenge/status');
    binding = JSON.parse(opts.body as string).binding;
    return Response.json({ state: 'pending', completed: accepted && binding === accepted ? completed : [], exhausted: [], delivering: false });
  });
  vi.stubGlobal('WebSocket', class {
    onopen!: () => void;
    onmessage!: (event: { data: string }) => void;
    id = registered.length;
    constructor() { queueMicrotask(() => this.onopen()); }
    send(text: string) {
      const data = JSON.parse(text);
      expect(data.type).toBe('register');
      expect(data.sessionData.statusAckV1).toBe('true');
      role = data.sessionData.role;
      registered.push(role);
      this.onmessage({ data: JSON.stringify({ type: 'session_registered', sessionId: 'fixture', statusAckV1: true }) });
    }
    close() { closed.add(this.id); }
  });
  socket.mockImplementation(async (_url, registration, onDisconnect) => {
    if (!registration) disconnect = onDisconnect;
    return { close: vi.fn(), sentBytes: 0, receivedBytes: 0 };
  });
  const encode = (text: string) => new TextEncoder().encode(text);
  loadWasm.mockResolvedValue({
    private_https_request: async () => ({ ...ok, headers: [['set-cookie', 'userId=fixture-session; Path=/']] }),
    Prover: class {
      async setup() {
        expect(closed.has(registered.length - 1)).toBe(true);
        if (registered.length === 2) { disconnect(); throw Error('socket lost'); }
        if (role === 'record') throw Error('fixture finished');
      }
      async send_request() { return {status: 200}; }
      transcript() {
        const body = role === 'account' ? '<div class="see_through_block m_t_5 m_b_5 p_5 t_c f_15">1234567890123</div>' : '<div class="rating_block">15000</div>';
        return {sent: encode('GET / HTTP/1.1\r\nCookie: userId=fixture-session\r\n\r\n'),
          recv: encode('HTTP/1.1 200 OK\r\nContent-Length: ' + body.length + '\r\n\r\n' + body)};
      }
      async reveal_with_blinder() { accepted ||= binding; completed.push(role); }
      free() {}
    },
  });
  const start = () => api.init(ticket, 'https://verifier.test', vi.fn(), undefined, checkpoint,
    data => { checkpoint = data; return true; });
  await start();
  await api.openLogin();
  await expect(api.prove(detail, e => events.push(e))).rejects.toThrow('socket lost');
  expect(events.at(-1)).toEqual({role: 'rating', phase: 'failed', reason: 'connection'});
  vi.resetModules();
  await import('./prover.worker');
  api = expose.mock.calls.at(-1)![0];
  expect(await start()).toMatchObject({ restored: true, completed: ['account'] });
  await expect(api.prove(detail, vi.fn())).rejects.toThrow('fixture finished');
  expect(registered).toEqual(['account', 'rating', 'rating', 'record']);
  expect(completed).toEqual(['account', 'rating']);
});
