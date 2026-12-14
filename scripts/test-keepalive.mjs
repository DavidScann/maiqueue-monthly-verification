// Exercise the actual baseline and candidate Comlink bundles with synthetic
// private pages and proofs. No network, player data or service keys.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const browser = resolve(import.meta.dirname, '../gateway/dist/browser');
const read = name => readFileSync(resolve(browser, name), 'utf8');
const entry = read('index.html').match(/assets\/index-[\w-]+\.js/)[0];
const candidate = read(entry).match(/assets\/prover\.worker-[\w-]+\.js/)[0];
const origin = 'https://fixture.invalid';
const auth = 'https://lng-tgk-aime-gw.am-all.net/common_auth/';
const encoder = new TextEncoder();
const text = bytes => new TextDecoder().decode(Uint8Array.from(bytes));
const roles = ['account', 'rating', 'record'];
const mai = 'https://maimaidx-eng.com/maimai-mobile/';
const chuni = 'https://chunithm-net-eng.com/mobile/';
const pages = {
  maimai: [
    '<div class="see_through_block m_t_5 m_b_5 p_5 t_c f_15">1234567890</div>',
    '<div class="rating_block">12000</div>',
    '<div class="playlog_top_container"><img class="playlog_diff" src="' + mai + 'img/diff_master.png">' +
      '<span class="v_b">2026/12/08 23:34</span></div><div class="playlog_master_container">' +
      '<img class="playlog_music_kind_icon" src="' + mai + 'img/music_standard.png">' +
      '<div class="basic_block m_5 m_t_17 m_r_60 p_5 p_l_10 f_13 break">Fixture</div>' +
      '<div class="playlog_achievement_txt">97.0123%</div><img src="' + mai + 'img/playlog/deluxscore.png">' +
      '<div class="white p_r_5 f_15 f_r">123 / 130</div></div>',
  ],
  chunithm: [
    'Your Friend Code 1234567890123',
    '<div class="player_rating_num_block">' + ['01','02','comma','00','00'].map(d =>
      '<img src="' + chuni + 'images/rating/rating_silver_' + d + '.png">').join('') + '</div>',
    '<div class="play_musicdata_title">Fixture</div><img src="' + chuni + 'images/musiclevel_master.png">' +
      '<div class="play_musicdata_score_text">987,123</div><div class="box01 w420">' +
      '<div class="box_inner01">2026/12/08 23:34</div></div>',
  ],
};
let expiresAt, game, home, receive, complete, control, scenario, requests, relays, proofs, live, submissions;
globalThis.self = globalThis;
globalThis.crossOriginIsolated = true;
globalThis.location = new URL(origin);
globalThis.addEventListener = (kind, fn) => { if (kind === 'message') receive = fn; };
globalThis.postMessage = msg => complete(msg);
globalThis.fetch = async url => {
  assert.equal(url.origin, origin);
  if (url.pathname === '/challenge/ticket')
    return Response.json({ challenge: { game, tier: 'MASTER' }, expiresAt });
  assert.match(url.pathname, /^\/browser\/tlsn-wasm\/[a-f0-9]{16}\/\d+\.wasm$/);
  return new Response(readFileSync(resolve(browser, url.pathname.slice(9))), { headers: { 'Content-Type': 'application/wasm' } });
};
globalThis.WebSocket = class {
  static OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  constructor(url) {
    this.path = new URL(url).pathname;
    queueMicrotask(() => this.onopen());
  }
  emit(data) { this.onmessage({ data: JSON.stringify(data) }); }
  send(data) {
    const msg = JSON.parse(data);
    if (this.path === '/browser-relay') {
      assert.equal(live, 0, 'overlapping SEGA relays');
      live++;
      relays++;
      return this.emit({ ready: true });
    }
    assert.equal(this.path, '/session');
    if (msg.type === 'register') {
      assert.equal(live, 0, 'private relay still open at proof registration');
      control = this;
      proofs.push(msg.sessionData.role);
      return this.emit({ type: 'session_registered', sessionId: 'fixture' });
    }
    assert.equal(msg.type, 'reveal_config');
  }
  close() { if (this.path === '/browser-relay' && this.readyState === 1) live--; this.readyState = 3; }
};
const page = (body = '', headers = []) => ({ status: 200, headers, body });
const redirect = (url, status = 302, headers = []) => ({ status, headers: [['location', url], ...headers], body: '' });
async function respond({ url, method, headers, body }) {
  requests++;
  if (url === home) {
    if (scenario === 'restart' && proofs.length) return redirect(home + 'return');
    return game === 'chunithm' ? page('location.href="' + auth + 'login"') : redirect(auth + 'login');
  }
  if (url === auth + 'login') return page('<form id="sidForm"></form>', [['set-cookie', 'form=1; Path=/; Secure']]);
  if (url === auth + 'login/sid') {
    submissions++;
    assert.equal(method, 'POST');
    assert.ok(headers.Cookie === 'form=1');
    if (scenario === 'drop') throw Object.assign(Error(), { name: 'PrivateReuseError' });
    if (scenario === 307 || scenario === 308) return redirect(auth + 'login/sid', scenario);
    return redirect(auth + 'continue', 303, scenario === 'close' ? [['connection', 'close']] : []);
  }
  if (url === auth + 'continue') {
    assert.equal(method, 'GET');
    return redirect(home + 'return');
  }
  assert.ok(!headers.Cookie?.includes('form='));
  if (url === home + 'return') return redirect(home + (scenario === 'home' ? 'home/' : 'landing'), 302,
    [['set-cookie', 'userId=1; Path=/; Secure'], ['set-cookie', '_t=fixture; Path=/; Secure']]);
  assert.ok(headers.Cookie?.includes('userId=1'));
  if (url === home + 'landing') return page();
  if (url === home + 'home/') {
    if (scenario === 'resume-stale') return page('<form id="sidForm"></form>');
    if (scenario === 'resume-limit') return { ...page(), status: 429 };
    return page(pages[game][1]);
  }
  if (url === home + (game === 'maimai' ? 'record/' : 'record/playlog')) return page();
  if (url === chuni + 'record/playlog/sendPlaylogDetail/') {
    assert.equal(method, 'POST');
    if (scenario === 'resumed') assert.equal(new URLSearchParams(body).get('token'), 'fixture');
    return redirect(home + 'record/playlogDetail/');
  }
  assert.equal(method, 'GET');
  assert.ok(url.startsWith(home + 'record/playlogDetail/'));
  return page(pages[game][2]);
}
globalThis.fixture = {
  private_https_request: (_io, input) => respond(input),
  PrivateHttps: class {
    static async open(_io, host) { return new this(host); }
    constructor(host) { this.host = host; }
    async request(input) {
      assert.equal(new URL(input.url).hostname, this.host);
      assert.ok(!this.closed);
      const response = await respond(input);
      this.closed = response.headers.some(([key, value]) => key === 'connection' && value === 'close');
      return response;
    }
    close() { this.closed = true; }
  },
  Prover: class {
    async setup() {}
    async send_request(io, { uri, method, headers }) {
      assert.equal(method, 'GET');
      assert.equal(text(headers.Connection), 'close');
      assert.ok(text(headers.Cookie) === 'userId=1');
      const role = proofs.at(-1);
      const body = pages[game][roles.indexOf(role)];
      this.sent = encoder.encode('GET ' + uri + ' HTTP/1.1\r\nCookie: ' + text(headers.Cookie) + '\r\n\r\n');
      this.recv = encoder.encode('HTTP/1.1 200 OK\r\nContent-Length: ' + encoder.encode(body).length + '\r\n\r\n' + body);
      if (scenario === 'restart' && proofs.length === 2)
        return { status: 302, headers: [['location', encoder.encode(home + 'error/')]] };
      return { status: 200, headers: [] };
    }
    transcript() { return this; }
    async reveal_with_blinder() { control.emit({ type: 'session_completed' }); }
    free() {}
  },
};
const mock = 'data:text/javascript,' + encodeURIComponent('export default async()=>{};export async function initialize(){};export const {Prover,PrivateHttps,private_https_request}=globalThis.fixture;');
registerHooks({ resolve(specifier, ctx, next) {
  if (specifier.startsWith(origin + '/browser/tlsn-wasm/') && specifier.endsWith('/tlsn_wasm.js'))
    return { shortCircuit: true, url: mock };
  return next(specifier, ctx);
} });
async function rpc(method, ...args) {
  const reply = await new Promise(resolve => {
    complete = resolve;
    receive({ origin: '', data: { type: 'APPLY', path: [method], id: 'fixture',
      argumentList: args.map(value => ({ type: 'RAW', value })) } });
  });
  if (reply.type !== 'RAW') throw Error('fixture failed at ' + method + ' ' + (reply.value?.value?.message?.match(/R-[A-Z]+/)?.[0] ?? ''));
  return reply.value;
}
async function run(which, mode) {
  game = which;
  home = game === 'maimai' ? mai : chuni;
  scenario = mode;
  expiresAt = Date.now() + 60_000;
  requests = relays = live = submissions = 0;
  proofs = [];
  const ticket = btoa(JSON.stringify({ sessionId: crypto.randomUUID() })) + '.fixture';
  await rpc('init', ticket, origin, () => {});
  await rpc('openLogin');
  if (mode === 'expired') {
    const clock = Date.now;
    Date.now = () => clock() + 61_000;
    try { await assert.rejects(rpc('submit', auth + 'login/sid', {}), /submit R-EXPIRED/); }
    finally { Date.now = clock; }
    assert.equal(submissions, 0);
    assert.equal(live, 0);
    return rpc('clear');
  }
  const submit = rpc('submit', auth + 'login/sid', {});
  if (mode === 'drop' || Number.isInteger(mode)) {
    await assert.rejects(submit, mode === 'drop' ? /submit R-TLS/ : /submit/);
  } else {
    await submit;
    await rpc('eligibility');
    await rpc('records');
    let detail;
    for (const idx of ['1', '2', '3', '1']) {
      detail = game === 'maimai'
        ? await rpc('select', mai + 'record/playlogDetail/?idx=' + idx, 'GET', {})
        : await rpc('select', chuni + 'record/playlog/sendPlaylogDetail/', 'POST', { idx, token: 'fixture' });
    }
    if (mode.startsWith('reload')) {
      const sealed = await rpc('snapshot', 'synthetic selected play');
      assert.ok(typeof sealed === 'string' && sealed.length > 50);
      await rpc('clear');
      await rpc('init', ticket, origin, () => {});
      const before = requests, beforeRelays = relays;
      scenario = mode === 'reload' ? 'resumed' : 'resume-' + mode.slice(7);
      if (mode === 'reload-limit') {
        await assert.rejects(rpc('resume', sealed), /resume/);
      } else {
        const restored = await rpc('resume', sealed);
        if (mode === 'reload-stale') assert.equal(restored, undefined);
        else {
          assert.equal(restored.summary, 'synthetic selected play');
          assert.equal(restored.page.url, detail.url);
          assert.equal(restored.page.html, pages[game][2]);
        }
      }
      const extra = requests - before;
      assert.equal(extra, mode !== 'reload' ? 1 : game === 'maimai' ? 2 : 3);
      assert.equal(relays - beforeRelays, 1);
      assert.equal(submissions, 1);
      assert.deepEqual(proofs, []);
      console.log(JSON.stringify({game, mode, requestsOnReload: extra, connectionsOnReload: relays - beforeRelays}));
      if (mode !== 'reload') { assert.equal(live, 0); return rpc('clear'); }
    }
    await rpc('prove', detail.url, () => {});
    assert.deepEqual(proofs, mode === 'restart' ? ['account', 'rating', ...roles] : roles);
  }
  assert.equal(live, 0);
  assert.equal(submissions, 1);
  await rpc('clear');
  return { game, mode, privateRequests: requests, proofRelays: proofs.length, relays };
}
for (const [mode, file] of [['baseline', 'assets/prover.worker-p5Wq4ng1.js'], ['candidate', candidate]]) {
  await import(pathToFileURL(resolve(browser, file)));
  for (const game of ['maimai', 'chunithm']) {
    const result = await run(game, mode);
    assert.equal(result.privateRequests, game === 'maimai' ? 12 : 16);
    assert.equal(result.relays, mode === 'baseline' ? result.privateRequests + 3 : 6);
    console.log(JSON.stringify(result));
  }
}
for (const game of ['maimai','chunithm']) {
  for (const mode of ['reload', 'reload-limit', 'reload-stale']) await run(game, mode);
  const fresh = await run(game, 'home');
  assert.equal(fresh.privateRequests, game === 'maimai' ? 11 : 15);
  console.log(JSON.stringify(fresh));
}
for (const mode of ['expired', 'drop', 307, 308]) await run('maimai', mode);
assert.equal((await run('chunithm', 'close')).relays, 7);
await run('chunithm', 'restart');
console.log('Credential, server-close and proof-restart checks passed.');
