import { beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ api: {} as any, request: vi.fn(), close: vi.fn(async () => {}) }));
vi.mock('comlink', () => ({ expose: (value: any) => Object.assign(h.api, value) }));
vi.mock('./wasm-loader', () => ({ loadWasm: async () => ({}) }));
vi.mock('./private-session', () => ({ PrivateSession: class { request = h.request; close = h.close; } }));
const AUTH = 'https://lng-tgk-aime-gw.am-all.net/common_auth/';
const HOME = 'https://maimaidx-eng.com/maimai-mobile/';
const page = (body = '', headers: [string, string][] = [], status = 200) => ({ status, headers, body });
let finish: () => ReturnType<typeof page>;
let sent: { method: string; url: string; body?: string; cookie?: string }[];
beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  sent = [];
  let session = 0;
  finish = () => page('', [['set-cookie', 'clal=remember; Path=/common_auth; Secure; HttpOnly'], ['location', HOME + '?ssid=1']], 302);
  h.request.mockImplementation(async (u: URL, { method, headers, body }: any) => {
    sent.push({ method, url: u.href, body, cookie: headers.Cookie });
    if (u.href === HOME) return page('', [['location', AUTH + 'login?site_id=maimaidxex']], 302);
    if (u.pathname === '/common_auth/login') return page('<form id="sidForm"></form>', [['set-cookie', `JSESSIONID=s${++session}; Path=/common_auth; Secure; HttpOnly`]]);
    if (u.pathname === '/common_auth/facebook/signin') return page('', [['location', 'https://facebook.com/dialog/oauth?client_id=1']], 302);
    if (u.pathname === '/common_auth/login/sid') return page('<form id="sidForm"></form>');
    if (u.pathname === '/common_auth/facebook/success') return finish();
    if (u.href === HOME + '?ssid=1') return page('<p>home</p>', [['set-cookie', 'userId=player; Path=/; Secure']]);
    throw Error('unexpected ' + u.href);
  });
  vi.stubGlobal('self', { crossOriginIsolated: true });
  vi.stubGlobal('__TLSN_WASM__', {});
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ expiresAt: Date.now() + 600000, challenge: { game: 'maimai', tier: 'MASTER' } })));
  await import('./prover.worker');
  await h.api.init('ticket', 'https://verify.test', () => {});
});
describe('social sign-in worker', () => {
  it('redeems the pasted code once, in the session that started the sign-in', async () => {
    const started = await h.api.startSocial('facebook');
    expect(started).toBe('https://facebook.com/dialog/oauth?client_id=1');
    expect(sent.at(-1)).toMatchObject({ method: 'POST', body: 'retention=1&sns=facebook', cookie: 'JSESSIONID=s1' });
    const result = await h.api.finishSocial(AUTH + 'facebook/success?code=one-time#_=_');
    expect(result.url).toBe(HOME + '?ssid=1');
    const redeemed = sent.filter(r => r.url.includes('/success'));
    expect(redeemed).toEqual([{ method: 'GET', url: AUTH + 'facebook/success?code=one-time', body: undefined, cookie: 'JSESSIONID=s1' }]);
    // The provider itself is never contacted through the relay.
    expect(sent.every(r => /am-all\.net|maimaidx-eng\.com/.test(new URL(r.url).hostname))).toBe(true);
    await expect(h.api.finishSocial(AUTH + 'facebook/success?code=one-time')).rejects.toThrow('SNS-START');
  });
  it('keeps the sign-in open after a wrong paste and sends nothing', async () => {
    await h.api.startSocial('facebook');
    const before = sent.length;
    await expect(h.api.finishSocial('https://facebook.com/')).rejects.toThrow('SNS-PASTE');
    expect(sent.length).toBe(before);
    await expect(h.api.finishSocial(AUTH + 'facebook/success?code=ok')).resolves.toMatchObject({ status: 200 });
  });
  it.each([['error page', () => page('{"status":200}')], ['lost session', () => page('{"status":999}', [], 500)],
    ['back to login', () => page('', [['location', AUTH + 'login?site_id=maimaidxex']], 302)]])(
    'reports a refused code: %s', async (_name, answer) => {
      finish = answer;
      await h.api.startSocial('facebook');
      await expect(h.api.finishSocial(AUTH + 'facebook/success?code=used')).rejects.toThrow('SNS-REFUSED');
    });
  it('says when the account has no Aime card and never submits that form', async () => {
    finish = () => page('<form name="myRedirectForm" action="https://common-access.am-all.net/access/code/add" method="post"></form>');
    await h.api.startSocial('facebook');
    await expect(h.api.finishSocial(AUTH + 'facebook/success?code=unlinked')).rejects.toThrow('SNS-NOCARD');
    expect(sent.at(-1)!.url).toContain('/facebook/success');
  });
  it('gives the SEGA ID form a new session after an abandoned attempt', async () => {
    await h.api.openLogin();
    await h.api.startSocial('facebook');
    await h.api.submit(AUTH + 'login/sid', { sid: 'a', password: 'b' });
    expect(sent.at(-1)).toMatchObject({ method: 'POST', cookie: 'JSESSIONID=s3' });
    const before = sent.length;
    await h.api.submit(AUTH + 'login/sid', { sid: 'a', password: 'b' });
    expect(sent.length).toBe(before + 1);
  });
  it('starts every attempt in a new SEGA session', async () => {
    await h.api.startSocial('facebook');
    await h.api.startSocial('facebook');
    expect(sent.at(-1)!.cookie).toBe('JSESSIONID=s2');
  });
});
