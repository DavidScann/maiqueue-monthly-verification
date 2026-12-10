import * as Comlink from 'comlink';
import { CookieJar } from 'tough-cookie';
import {
  GAMES,
  allowedUrl,
  canonicalCookies,
  bindingPlan,
  bootstrapRedirect,
  type Game,
} from './policy';
import { socket, websocketUrl } from './transport';
// TLS, credentials, cookie jar and equality blinder stay in this worker's memory.
let wasm: any;
let ticket = '';
let origin = '';
let game: Game;
let jar = new CookieJar();
let current = '';
let blinder = new Uint8Array(16);
const UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/UQ1A.240205.004) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.122 Mobile Safari/537.36';
let privateHeader = '';
async function relay(host: string) {
  return socket(websocketUrl(origin, '/browser-relay'), { ticket, host });
}
async function request(
  url: string,
  method = 'GET',
  body?: string,
): Promise<{ url: string; status: number; html: string }> {
  for (let redirects = 0; redirects < 12; redirects++) {
    const parsed = allowedUrl(url, game);
    const cookie = await jar.getCookieString(url);
    const headers: Record<string, string> = { 'User-Agent': UA, Accept: 'text/html' };
    if (cookie) headers.Cookie = cookie;
    if (method === 'POST') {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      headers.Origin = new URL(current || url).origin;
      headers.Referer = current || url;
    }
    const io = await relay(parsed.hostname);
    let response: any;
    try {
      response = await wasm.private_https_request(io, { url, method, headers, body });
    } finally {
      await io.close();
    }
    for (const [name, value] of response.headers as [string, string][])
      if (name === 'set-cookie') await jar.setCookie(value, url);
    const location = (response.headers as [string, string][]).find(([k]) => k === 'location')?.[1];
    if ([301, 302, 303, 307, 308].includes(response.status) && location) {
      const next = allowedUrl(new URL(location, url).href, game);
      if (body && [307, 308].includes(response.status) && next.origin !== parsed.origin)
        throw Error('Cross-origin form redirect rejected');
      url = next.href;
      if ([301, 302, 303].includes(response.status)) {
        method = 'GET';
        body = undefined;
      }
      continue;
    }
    // CHUNITHM bootstraps its login with one literal location assignment.
    // Follow the allowlisted URL; never evaluate any returned game JavaScript.
    const bootstrap = response.status === 200 ? bootstrapRedirect(response.body, url, game) : null;
    if (bootstrap) {
      url = bootstrap;
      method = 'GET';
      body = undefined;
      continue;
    }
    current = url;
    return { url, status: response.status, html: response.body };
  }
  throw Error('Game login redirected too many times');
}
async function init(token: string, verifier: string) {
  if (!self.crossOriginIsolated)
    throw Error(
      'Browser isolation is unavailable. Open the verification link in a current browser.',
    );
  ticket = token;
  origin = verifier;
  jar = new CookieJar();
  blinder = crypto.getRandomValues(new Uint8Array(16));
  const response = await fetch(new URL('/challenge/ticket', origin), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket }),
    cache: 'no-store',
  });
  if (!response.ok) throw Error('Challenge link expired');
  const data = await response.json();
  game = data.challenge.game;
  if (!GAMES[game]) throw Error('Unsupported game');
  if (!wasm) {
    const moduleUrl = new URL('/browser/tlsn-wasm/tlsn_wasm.js', self.location.origin).href;
    wasm = await import(/* @vite-ignore */ moduleUrl);
    await wasm.default();
    await wasm.initialize({ level: 'Off' }, Math.min(4, navigator.hardwareConcurrency || 2));
  }
  return data;
}
async function openLogin() {
  const cfg = GAMES[game];
  return request(`https://${cfg.host}${cfg.home}`);
}
async function submit(url: string, fields: Record<string, string>) {
  allowedUrl(url, game);
  if (
    new URL(url).hostname !== 'lng-tgk-aime-gw.am-all.net' ||
    new URL(url).pathname !== '/common_auth/login/sid'
  )
    throw Error('Unsupported login form');
  return request(url, 'POST', new URLSearchParams(fields).toString());
}
async function records() {
  return request(`https://${GAMES[game].host}${GAMES[game].records}`);
}
async function select(url: string, method: string, fields: Record<string, string>) {
  const u = allowedUrl(url, game);
  if (
    u.host !== GAMES[game].host ||
    !(
      u.pathname === '/maimai-mobile/record/playlogDetail/' ||
      (game === 'chunithm' &&
        ['/mobile/record/playlogDetail/', '/mobile/record/playlog/sendPlaylogDetail/'].includes(
          u.pathname,
        ))
    )
  )
    throw Error('Unsupported play selection');
  return method === 'POST'
    ? request(url, 'POST', new URLSearchParams(fields).toString())
    : request(new URL(url).href);
}
async function proveOne(
  url: string,
  role: 'account' | 'record',
  progress: (value: string) => void,
) {
  const parsed = allowedUrl(url, game);
  const cookie = privateHeader;
  let completed = false;
  const control = new WebSocket(websocketUrl(origin, '/session'));
  const session = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Proof registration timed out')), 15000);
    control.onopen = () =>
      control.send(
        JSON.stringify({
          type: 'register',
          maxRecvData: 65536,
          maxSentData: 8192,
          sessionData: { challengeTicket: ticket, role },
        }),
      );
    control.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.type === 'session_registered') {
        clearTimeout(timer);
        resolve(m.sessionId || m.session_id);
      } else if (m.type === 'error') {
        clearTimeout(timer);
        reject(Error(m.message));
      }
    };
    control.onerror = () => {
      clearTimeout(timer);
      reject(Error('Verifier connection failed'));
    };
  });
  let io: Awaited<ReturnType<typeof socket>> | undefined;
  let prover: any;
  try {
    const id = await session;
    const result = new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Proof timed out')), 150000);
      control.onmessage = (e) => {
        const m = JSON.parse(e.data);
        if (m.type === 'error') {
          clearTimeout(timer);
          reject(Error(m.message));
        } else if (m.type === 'session_completed') {
          completed = true;
          clearTimeout(timer);
          resolve(m);
        }
      };
      control.onclose = () => {
        if (!completed) {
          clearTimeout(timer);
          reject(Error('Verification connection closed'));
        }
      };
    });
    result.catch(() => {});
    prover = new wasm.Prover({
      server_name: parsed.host,
      mode: 'Mpc',
      max_sent_data: 8192,
      max_recv_data: 65536,
      network: 'Latency',
    });
    io = await socket(websocketUrl(origin, `/verifier?sessionId=${id}`));
    await prover.setup(io);
    progress(`Proving ${role === 'account' ? 'account identity' : 'selected score'}…`);
    const payload = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(atob(ticket.split('.')[0].replace(/-/g, '+').replace(/_/g, '/')), (c) =>
          c.charCodeAt(0),
        ),
      ),
    );
    const headers = {
      Host: parsed.host,
      Cookie: cookie,
      'User-Agent': UA,
      Accept: 'text/html',
      'Accept-Encoding': 'identity',
      Connection: 'close',
      'X-Saltqueue-Session': payload.sessionId,
    };
    const server = await relay(parsed.host);
    let response: any;
    try {
      response = await prover.send_request(server, {
        uri: url,
        method: 'GET',
        headers: Object.fromEntries(
          Object.entries(headers).map(([k, v]) => [k, [...new TextEncoder().encode(v)]]),
        ),
      });
    } finally {
      await server.close();
    }
    if (response.status !== 200) throw Error('Game login expired. Sign in again.');
    const transcript = prover.transcript();
    const sent = Uint8Array.from(transcript.sent),
      recv = Uint8Array.from(transcript.recv);
    const plan = bindingPlan(sent, recv);
    // Select only the independently validated source fields, plus response framing.
    const handlers =
      role === 'account'
        ? [
            field(
              game === 'maimai'
                ? '<div\\s+class="see_through_block m_t_5 m_b_5 p_5 t_c f_15">\\s*\\d{8,20}\\s*</div>'
                : 'Your Friend Code[^0-9]{0,200}\\d{13}',
            ),
          ]
        : game === 'maimai'
          ? [
              field(
                '<div\\s+class="basic_block m_5 m_t_17 m_r_60 p_5 p_l_10 f_13 break">[\\s\\S]{0,500}?</div>\\s*</div>\\s*[^<>]+</div>',
              ),
              field(
                'src="https://maimaidx-eng\\.com/maimai-mobile/img/diff_(?:basic|advanced|expert|master|remaster)\\.png"',
              ),
              field(
                'src="https://maimaidx-eng\\.com/maimai-mobile/img/music_(?:dx|standard)\\.png"',
              ),
              field(
                '<div\\s+class="playlog_achievement_txt t_r">\\d+<span\\s+class="f_20">\\.\\d{4}%</span></div>',
              ),
              field('<span\\s+class="v_b">\\d{4}/\\d{2}/\\d{2} \\d{2}:\\d{2}</span>'),
            ]
          : [
              field('<div\\s+class="play_musicdata_title">[^<>]+</div>'),
              field(
                'src="https://chunithm-net-eng\\.com/mobile/images/musiclevel_(?:basic|advanced|expert|master|ultima)\\.png"',
              ),
              field('<div\\s+class="play_musicdata_score_text">[0-9,]+</div>'),
              field('\\d{4}/\\d{2}/\\d{2} \\d{2}:\\d{2}'),
            ];
    const fields = wasm.compute_reveal(sent, recv, handlers);
    plan.reveal.recv.push(...fields.reveal.recv);
    const descriptor = (start: number, end: number, type: string, action: unknown) => ({
      start,
      end,
      handler: { type, part: 'ALL', action },
    });
    control.send(
      JSON.stringify({
        type: 'reveal_config',
        sent: [
          ...plan.reveal.sent.map((r) => descriptor(r.start, r.end, 'SENT', { kind: 'REVEAL' })),
          ...plan.commit.sent.map((r) =>
            descriptor(r.start, r.end, 'SENT', { kind: 'HASH', algorithm: 'SHA256' }),
          ),
        ],
        recv: plan.reveal.recv.map((r) => descriptor(r.start, r.end, 'RECV', { kind: 'REVEAL' })),
      }),
    );
    await prover.reveal_with_blinder(plan.reveal, plan.commit, blinder);
    await result;
  } finally {
    control.close();
    await io?.close();
    prover?.free();
  }
}
function field(regex: string) {
  return {
    type: 'RECV',
    part: 'ALL',
    action: { kind: 'REVEAL' },
    params: { type: 'regex', regex },
  };
}
async function prove(url: string, progress: (value: string) => void) {
  const cfg = GAMES[game];
  const u = allowedUrl(url, game);
  if (u.host !== cfg.host || !/\/record\/playlogDetail\/$/.test(u.pathname))
    throw Error('Select a game play first');
  privateHeader = canonicalCookies(await jar.getCookieString(url));
  try {
    await proveOne(`https://${cfg.host}${cfg.account}`, 'account', progress);
    await proveOne(url, 'record', progress);
  } finally {
    privateHeader = '';
  }
}
function clear() {
  jar = new CookieJar();
  ticket = '';
  privateHeader = '';
  blinder.fill(0);
}
Comlink.expose({ init, openLogin, submit, records, select, prove, clear });
