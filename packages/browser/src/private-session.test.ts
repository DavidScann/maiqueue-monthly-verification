import { afterEach, expect, it, vi } from 'vitest';
import { PrivateSession } from './private-session';
import { AUTH_HOST, GAMES } from './policy';

const home = new URL('https://' + GAMES.maimai.host + GAMES.maimai.home);
const login = new URL('https://' + AUTH_HOST + '/common_auth/login/sid');
const play = new URL('https://' + GAMES.chunithm.host + '/mobile/record/playlog/sendPlaylogDetail/');
const get = { method: 'GET', headers: {} };
const post = { ...get, method: 'POST', body: 'fixture' };
const ok = { status: 200, headers: [] as [string, string][], body: '' };
const dropped = Object.assign(Error(), { name: 'PrivateReuseError' });

function setup() {
  const ios: ReturnType<typeof makeIo>[] = [];
  const sessions: ReturnType<typeof makeTls>[] = [];
  const makeIo = () => ({ closed: false, sentBytes: 0, read: async () => null, write() {}, close: vi.fn(async () => {}) });
  const makeTls = () => ({ closed: false, request: vi.fn(async () => ok), close: vi.fn() });
  const relay = vi.fn(async () => { const io = makeIo(); ios.push(io); return io; });
  const open = vi.fn(async () => { const tls = makeTls(); sessions.push(tls); return tls; });
  return { client: new PrivateSession(relay, open), ios, sessions, open, relay };
}
afterEach(() => vi.useRealTimers());

it('reuses the same TLS session, drains it before switching hosts and honors server close', async () => {
  const { client, sessions, ios } = setup();
  await client.request(home, get);
  await client.request(new URL('record/', home), get);
  expect(sessions[0].request).toHaveBeenCalledTimes(2);
  await client.request(login, get);
  expect(sessions[0].close).toHaveBeenCalledOnce();
  expect(ios[0].close).toHaveBeenCalledOnce();
  sessions[1].request.mockImplementationOnce(async () => {
    // The WASM handle retires itself after draining a Connection: close response.
    sessions[1].closed = true;
    return { ...ok, headers: [['connection', 'close']] };
  });
  await client.request(login, post);
  expect(sessions[1].close).toHaveBeenCalledOnce();
  await client.request(login, get);
  expect(sessions).toHaveLength(3);
  ios[2].closed = true;
  await client.request(login, post);
  expect(sessions).toHaveLength(4);
  expect(sessions[2].request).toHaveBeenCalledOnce();
  await client.close();
  for (const io of ios) expect(io.close).toHaveBeenCalledOnce();
});

it('expires idle connections even if a sleeping tab delays the timer, never during a request', async () => {
  vi.useFakeTimers();
  const { client, sessions } = setup();
  await client.request(home, get);
  await vi.advanceTimersByTimeAsync(19_999);
  sessions[0].request.mockImplementationOnce(async () => {
    await vi.advanceTimersByTimeAsync(25_000);
    expect(sessions[0].close).not.toHaveBeenCalled();
    return ok;
  });
  await client.request(home, get);
  expect(sessions).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(sessions[0].close).toHaveBeenCalledOnce();
  await client.request(home, get);
  vi.setSystemTime(Date.now() + 21_000);
  await client.request(home, get);
  expect(sessions).toHaveLength(3);
  await client.close();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([[home, get], [play, post]] as const)('reconnects once for a stale game request', async (url, input) => {
  const { client, sessions, ios } = setup();
  await client.request(url, get);
  sessions[0].request.mockRejectedValueOnce(dropped);
  expect(await client.request(url, input)).toBe(ok);
  expect(ios[0].close).toHaveBeenCalledOnce();
  expect(sessions[1].request).toHaveBeenCalledExactlyOnceWith({ ...input, url: url.href });
  await client.close();
});

it('stops after one reconnect and closes a failed TLS handshake', async () => {
  const { client, sessions, ios, open, relay } = setup();
  await client.request(home, get);
  sessions[0].request.mockRejectedValueOnce(dropped);
  open.mockResolvedValueOnce({ ...sessions[0], request: vi.fn(async () => { throw dropped; }) });
  await expect(client.request(home, get)).rejects.toBe(dropped);
  expect(relay).toHaveBeenCalledTimes(2);
  expect(ios[1].close).toHaveBeenCalledOnce();
  open.mockRejectedValueOnce(Error('handshake'));
  await expect(client.request(home, get)).rejects.toThrow('handshake');
  expect(ios[2].close).toHaveBeenCalledOnce();
});

it('never replays credentials or retries a protocol, size or policy error', async () => {
  const { client, sessions, relay } = setup();
  await client.request(login, get);
  sessions[0].request.mockRejectedValueOnce(dropped);
  await expect(client.request(login, post)).rejects.toBe(dropped);
  expect(relay).toHaveBeenCalledOnce();
  expect(sessions[0].request).toHaveBeenCalledTimes(2);
  await client.request(home, get);
  sessions[1].request.mockRejectedValueOnce(Error('limit'));
  await expect(client.request(home, get)).rejects.toThrow('limit');
  expect(relay).toHaveBeenCalledTimes(2);
  expect(sessions[1].close).toHaveBeenCalledOnce();
});
