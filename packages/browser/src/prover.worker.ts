import { seal, unseal } from './session-checkpoint';
import { ProofFieldError, type ReportDiagnostic } from '../../plugins/src/diagnostics';
import { proofResponse } from '../../plugins/src/proof-response';
import { preflightRecord, proofFields } from './proof-fields';
import { proofRequestBudget } from './proof-size';
import { requireAvailable, unavailable, isUnavailable } from '../../plugins/src/game-availability';
import type { ProofProgress, ProofRole, ProofPhase } from "./proof-progress";
import { readRating, requireTier } from './rating';
import * as Comlink from 'comlink';
import { CookieJar } from 'tough-cookie';
import {
  GAMES,
  AUTH_HOST,
  allowedUrl,
  canonicalCookies,
  bindingPlan,
  bootstrapRedirect,
  type Game,
} from './policy';
import { socket, websocketUrl } from './transport';
import { PrivateSession } from './private-session';
import { authorizeUrl, callbackUrl, isProvider, PROVIDERS, signinUrl, type Provider } from './social';
import { loadWasm, type WasmAssets, type LoadProgress } from './wasm-loader';
declare const __TLSN_WASM__: WasmAssets;
// TLS, credentials, plaintext game cookies and equality blinder stay in the worker.
let wasm: any;
let ticket = '';
let expiresAt = 0;
let origin = '';
let game: Game;
let tier = '';
let expertContinuation = false;
let playerRating = '';
let jar = new CookieJar();
let current = '';
let blinder = new Uint8Array(16);
const UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/UQ1A.240205.004) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.122 Mobile Safari/537.36';
let privateHeader = '';
let lastSelection: { url: string; method: string; fields: Record<string, string> } | null = null;
let selectedError: Error | undefined;
let reportDiagnostic: ReportDiagnostic | undefined;
function reportFailure(stage: 'proof' | 'preflight', error: unknown) {
  if (!(error instanceof ProofFieldError) || !reportDiagnostic) return;
  // Comlink proxies return a promise. A closed port must never replace the error.
  try { void Promise.resolve(reportDiagnostic(stage, error.detail)).catch(() => {}); } catch {}
}
async function relay(host: string) {
  return socket(websocketUrl(origin, '/browser-relay'), { ticket, host });
}
const privateSession = new PrivateSession(relay, (io, host) => wasm.PrivateHttps.open(io, host));
// Say what actually failed. Only SEGA-side and network failures stay
// "unavailable", so a scan can skip one record. Our own limits stop the run.
function relayFailure(error: unknown): Error {
  const code = (error as { code?: unknown } | null)?.code;
  switch (code) {
    case 'limit': return Error('This verification link has used up its SEGA connections. Return to maiqueue and start the verification again. (code R-LIMIT)');
    case 'expired': return Error('Challenge link expired. Return to maiqueue and start again. (code R-EXPIRED)');
    case 'done': return Error('This verification has already finished. Return to maiqueue to see the result. (code R-DONE)');
    case 'invalid': case 'policy': case 'rejected':
      return Error('The verifier refused the connection to SEGA. Return to maiqueue and try again. (code R-REFUSED)');
    case 'busy': return unavailable('The verifier is busy right now. Wait a minute and try again. (code R-BUSY)');
    case 'timeout': return unavailable('The verifier took too long to open the SEGA connection. Try again. (code R-TIMEOUT)');
    case 'sega': return unavailable('SEGA could not be reached. It may be under maintenance or temporarily unavailable. Please try again later. (code R-SEGA)');
    case 'net': return unavailable('Your connection to the verifier dropped. Check your connection and try again. (code R-NET)');
    default: return unavailable('The connection to SEGA failed partway through. Check your connection and try again. (code R-TLS)');
  }
}
const codeOf = (error: unknown) =>
  /\(code ([A-Z0-9-]+)\)\s*$/.exec(error instanceof Error ? error.message : '')?.[1];
const AUTH_ORIGIN = 'https://' + AUTH_HOST;
const DISPLACED = 'SEGA ended this game session. Another tab or a linked app may be using the account, or the session may have expired. Try signing in again in a few minutes.';
// Recover a displaced game session within the existing proof budget.
const MAX_REAUTHS = 8;
const MAX_PROOF_RESTARTS = 3;
// Pace retries even when the reason for a portal refusal is uncertain:
// wait 2, 4, 8… seconds (capped at 20) before each extra sign-in or restart.
const backoff = (attempt: number) =>
  new Promise(resolve => setTimeout(resolve, Math.min(20_000, 2_000 * 2 ** Math.max(0, attempt - 1))));
// When the session answered normally moments ago, skip a separate check.
let lastGamePage = 0;
let reauths = 0;
let segaError = '';
// SEGA's error page prints its own numeric code. It identifies the cause
// (another sign-in, timeout, maintenance) without revealing account data.
function segaErrorCode(html: string) {
  return /ERROR\s*CODE\s*[:：]?\s*(\d{3,8})/i.exec(html)?.[1] ?? '';
}
function displacedError(code = segaError ? 'S-' + segaError : '') {
  return Object.assign(Error(code ? `${DISPLACED} (code ${code})` : DISPLACED), { displaced: true });
}
const isDisplaced = (error: unknown) =>
  error instanceof Error && ((error as { displaced?: boolean }).displaced === true || error.message.startsWith(DISPLACED));
// SEGA keeps one game-site session per account. A newer sign-in sends this
// session to the game's /error/ page. The current verification takes priority:
// sign back in with SEGA's remember-me cookie, then repeat the request once.
function displaced(url: string) {
  try {
    const u = new URL(url);
    return u.hostname === GAMES[game].host && /^\/(?:maimai-mobile|mobile)\/error\/?$/.test(u.pathname);
  } catch { return false; }
}
async function reauthenticate() {
  if (reauths >= MAX_REAUTHS) throw displacedError();
  reauths++;
  await backoff(reauths);
  // Keep only the SEGA ID cookies. Stale game-site cookies lead back to /error/.
  const fresh = new CookieJar();
  for (const cookie of await jar.getCookies(AUTH_ORIGIN + '/common_auth/'))
    await fresh.setCookie(cookie, AUTH_ORIGIN + '/common_auth/');
  jar = fresh;
  current = '';
  const page = await requestOnce(`https://${GAMES[game].host}${GAMES[game].home}`);
  if (displaced(page.url)) segaError = segaErrorCode(page.html) || segaError;
  if (displaced(page.url) || new URL(page.url).hostname !== GAMES[game].host || /id="sidForm"/.test(page.html))
    throw displacedError();
}
async function request(url: string, method = 'GET', body?: string) {
  let page = await requestOnce(url, method, body);
  if (displaced(page.url) && !displaced(url)) {
    segaError = segaErrorCode(page.html) || segaError;
    await reauthenticate();
    // CHUNITHM play forms carry the session's _t cookie as a CSRF token. A
    // stale token after re-sign-in silently redirects to /mobile/home/.
    if (body && method === 'POST') {
      const fields = new URLSearchParams(body);
      if (fields.has('token')) {
        const fresh = (await jar.getCookies(url)).find(cookie => cookie.key === '_t')?.value;
        if (!fresh) throw displacedError();
        fields.set('token', fresh);
        body = fields.toString();
      }
    }
    page = await requestOnce(url, method, body);
    if (displaced(page.url)) {
      segaError = segaErrorCode(page.html) || segaError;
      throw displacedError();
    }
  }
  if (page.status === 200 && !displaced(page.url) && new URL(page.url).hostname === GAMES[game].host &&
      !/id="sidForm"/.test(page.html))
    lastGamePage = Date.now();
  return page;
}
// One HTTP exchange with the session's cookies. Redirects are left to the caller.
async function exchange(url: string, method: string, body?: string) {
  // A reused relay skips registration, so check the ticket on every hop.
  if (Date.now() >= expiresAt) throw relayFailure({ code: 'expired' });
  const parsed = allowedUrl(url, game);
  const cookie = await jar.getCookieString(url);
  const headers: Record<string, string> = { 'User-Agent': UA, Accept: 'text/html' };
  if (cookie) headers.Cookie = cookie;
  if (method === 'POST') {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    headers.Origin = new URL(current || url).origin;
    headers.Referer = current || url;
  }
  let response;
  // Keep transport failures distinct from invalid credentials, rating and plays.
  try {
    response = await privateSession.request(parsed, { method, headers, body });
  } catch (error) {
    throw relayFailure(error);
  }
  for (const [name, value] of response.headers)
    if (name === 'set-cookie') await jar.setCookie(value, url);
  return { response, location: response.headers.find(([k]) => k === 'location')?.[1] };
}
async function requestOnce(
  url: string,
  method = 'GET',
  body?: string,
): Promise<{ url: string; status: number; html: string }> {
  for (let redirects = 0; redirects < 12; redirects++) {
    const parsed = allowedUrl(url, game);
    const { response, location } = await exchange(url, method, body);
    if ([301, 302, 303, 307, 308].includes(response.status) && location) {
      const next = allowedUrl(new URL(location, url).href, game);
      if (method === 'POST' && [307, 308].includes(response.status)) {
        if (next.origin !== parsed.origin) throw Error('Cross-origin form redirect rejected');
        if (parsed.hostname === AUTH_HOST) throw Error('Sign-in form redirect rejected');
      }
      url = next.href;
      if ([301, 302, 303].includes(response.status)) {
        method = 'GET';
        body = undefined;
      }
      continue;
    }
    requireAvailable({ url, status: response.status, html: response.body });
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
  throw Error('SEGA kept redirecting this sign-in. Close other verification tabs and maimai DX NET or CHUNITHM-NET, then try again.');
}
async function init(token: string, verifier: string, progress: LoadProgress, diagnostics?: ReportDiagnostic) {
  await privateSession.close();
  if (!self.crossOriginIsolated)
    throw Error(
      'Browser isolation is unavailable. Open the verification link in a current browser.',
    );
  current = '';
  social = undefined;
  loginStale = false;
  playerRating = '';
  ticket = token;
  origin = verifier;
  selectedError = undefined;
  lastSelection = null;
  segaError = '';
  lastGamePage = 0;
  jar = new CookieJar();
  reauths = 0;
  blinder = crypto.getRandomValues(new Uint8Array(16));
  const response = await fetch(new URL('/challenge/ticket', origin), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket }),
    cache: 'no-store',
  });
  if ([400, 401, 403, 410].includes(response.status)) throw Error('Challenge link expired');
  if (!response.ok) throw Error('Could not reach the verification service. Please retry.');
  const data = await response.json();
  expiresAt = data.expiresAt;
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) throw Error('Challenge link expired');
  reportDiagnostic = data.managedCompute === true ? diagnostics : undefined;
  game = data.challenge.game;
  tier = data.challenge.tier;
  expertContinuation = data.expertContinuation === true;
  if (!GAMES[game]) throw Error('Unsupported game');
  if (!wasm) wasm = await loadWasm(__TLSN_WASM__, progress);
  if (Date.now() >= data.expiresAt) throw Error('Challenge link expired. Return to maiqueue and try again.');
  return data;
}
async function openLogin() {
  const cfg = GAMES[game];
  return request(`https://${cfg.host}${cfg.home}`);
}
async function submit(url: string, fields: Record<string, string>) {
  allowedUrl(url, game);
  if (
    new URL(url).hostname !== AUTH_HOST ||
    new URL(url).pathname !== '/common_auth/login/sid'
  )
    throw Error('Unsupported login form');
  // A social attempt replaced or used up the session this form belongs to.
  if (loginStale) {
    await resetSession();
    await openLogin();
    loginStale = false;
  }
  // Never replay credentials. A displaced session is handled after sign-in.
  return signedIn(await requestOnce(url, 'POST', new URLSearchParams(fields).toString()));
}
function signedIn(result: { url: string; status: number; html: string }) {
  const cfg = GAMES[game];
  playerRating = '';
  if (result.url === 'https://' + cfg.host + cfg.home + 'home/' && result.status === 200) {
    try { playerRating = readRating(result.html, game); }
    catch { /* Let eligibility read the canonical page once if needed. */ }
  }
  return result;
}
let social: { provider: Provider; authorize: string } | undefined;
let loginStale = false;
async function startSocial(provider: Provider) {
  if (!isProvider(provider)) throw Error('Unsupported login form');
  // SEGA allows one callback per session, so every attempt starts a new one.
  loginStale = true;
  await resetSession();
  const page = await openLogin();
  if (new URL(page.url).hostname !== AUTH_HOST) throw Error('SEGA did not open its sign-in page. Try again. (code SNS-START)');
  const { response, location } = await exchange(signinUrl(provider), 'POST',
    new URLSearchParams({ retention: '1', sns: provider }).toString());
  if (![302, 303].includes(response.status) || !location) {
    requireAvailable({ url: signinUrl(provider), status: response.status, html: response.body });
    throw Error('SEGA did not start this sign-in. Try again. (code SNS-START)');
  }
  social = { provider, authorize: authorizeUrl(provider, location) };
  return social.authorize;
}
async function finishSocial(pasted: string) {
  if (!social) throw Error('Open the sign-in page first. (code SNS-START)');
  const { provider } = social;
  const url = callbackUrl(provider, pasted, social.authorize);
  social = undefined;
  // The code works once. A fresh connection avoids the idle-reuse GET retry.
  await privateSession.close();
  let result;
  try { result = await requestOnce(url); }
  catch (error) {
    // SEGA answers 500 when the callback no longer matches a sign-in session.
    if (isUnavailable(error) && /\(HTTP 500\)/.test((error as Error).message))
      throw Error('SEGA did not accept this sign-in. The code may have expired or been used already. Try again. (code SNS-REFUSED)');
    throw error;
  }
  // A valid sign-in with no Aime card gets a form that asks for an access code.
  if (new URL(result.url).hostname === AUTH_HOST && result.html.includes('https://common-access.am-all.net/access/code/add'))
    throw Error(`This ${PROVIDERS[provider].label} account has no Aime card. If you play with a SEGA ID, sign in with that instead. (code SNS-NOCARD)`);
  if (new URL(result.url).hostname !== GAMES[game].host)
    throw Error('SEGA did not accept this sign-in. The code may have expired or been used already, or the account may need an extra step on SEGA’s site. Try again. (code SNS-REFUSED)');
  return signedIn(result);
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
  lastSelection = null;
  const page = await (method === 'POST'
    ? request(url, 'POST', new URLSearchParams(fields).toString())
    : request(new URL(url).href));
  // The last selection restores the winning play. A parsing error on an earlier
  // candidate must not cause a lower-scoring play to win or start an upload.
  selectedError = undefined;
  try {
    preflightRecord(page.html, game);
    lastSelection = { url, method, fields: { ...fields } };
  } catch (error) {
    await privateSession.close();
    selectedError = error instanceof Error ? error : Error('Could not read the selected play.');
    if (error instanceof ProofFieldError) return { ...page, preflight: error.detail };
  }
  return page;
}
function redirectClass(target: string) {
  try {
    const u = new URL(target);
    if (displaced(target)) return 'ERROR';
    if (u.hostname === new URL(AUTH_ORIGIN).hostname) return 'AUTH';
    if (u.hostname !== GAMES[game].host) return 'OFFSITE';
    if (/^\/(?:maimai-mobile|mobile)\/?$/.test(u.pathname) || u.pathname === '/') return 'LOGIN';
    const last = u.pathname.split('/').filter(Boolean).pop() ?? '';
    return /^[A-Za-z]{1,12}$/.test(last) ? last.toUpperCase() : 'OTHER';
  } catch { return 'OTHER'; }
}
async function proveOne(
  url: string,
  role: ProofRole,
  progress: (value: ProofProgress) => void,
) {
  if (expiresAt <= Date.now()) throw Error('Challenge link expired. Return to maiqueue and try again.');
  const report = (phase: ProofPhase) => progress({ role, phase });
  report("connecting");
  const parsed = allowedUrl(url, game);
  const cookie = privateHeader;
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
    ...(game === 'chunithm'
      ? { 'User-Agent': 'Mozilla/5.0 (Android; Mobile)' }
      : { 'User-Agent': UA, Accept: 'text/html' }),
    'Accept-Encoding': 'identity',
    Connection: 'close',
    'X-Saltqueue-Session': payload.sessionId,
  };
  const maxSentData = proofRequestBudget(url, headers, game);
  let settled = false;
  const control = new WebSocket(websocketUrl(origin, '/session'));
  const session = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Proof registration timed out')), 15000);
    control.onopen = () =>
      control.send(
        JSON.stringify({
          type: 'register',
          maxRecvData: 65536,
          maxSentData,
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
    control.onclose = control.onerror = () => {
      clearTimeout(timer);
      reject(Error('Verifier connection failed'));
    };
  });
  let io: Awaited<ReturnType<typeof socket>> | undefined;
  let prover: any;
  let proofTimer: ReturnType<typeof setTimeout> | undefined;
  let update: ReturnType<typeof setInterval> | undefined;
  try {
    const id = await session;
    const result = new Promise<void>((resolve, reject) => {
      function fail(reason: 'connection' | 'timeout' | 'expired' | 'rejected') {
        if (settled) return;
        settled = true;
        clearTimeout(proofTimer);
        progress({ role, phase: 'failed', reason });
        reject(Error('Verification interrupted'));
      }
      // The verifier bounds an active proof to thirty minutes and the ticket's
      // expiry. Allow time for its response after a full-length proof.
      const remaining = expiresAt - Date.now();
      proofTimer = setTimeout(() => fail(remaining <= 1_830_000 ? 'expired' : 'timeout'),
        Math.max(0, Math.min(1_830_000, remaining)));
      control.onmessage = (e) => {
        if (settled) return;
        try {
          const m = JSON.parse(e.data);
          if (m.type === 'error') fail(/timed out/i.test(m.message) ? 'timeout' : 'rejected');
          else if (m.type === 'session_completed') {
            settled = true;
            clearTimeout(proofTimer);
            resolve();
          }
        } catch { fail('connection'); }
      };
      control.onclose = control.onerror = () => fail('connection');
    });
    // Notify the UI immediately on a verifier error, even if WASM setup is pending.
    // The UI terminates this worker on failure instead of freeing an in-use prover.
    result.catch(() => {});
    report("setup");
    prover = new wasm.Prover({
      server_name: parsed.host,
      mode: 'Mpc',
      max_sent_data: maxSentData,
      max_recv_data: 65536,
      network: 'Latency',
    });
    io = await socket(websocketUrl(origin, `/verifier?sessionId=${id}`));
    const channel = io;
    let last = 0;
    update = setInterval(() => {
      const sentBytes = channel.sentBytes;
      if (sentBytes > last && !settled) {
        last = sentBytes;
        progress({ role, phase: 'setup', sentBytes });
      }
    }, 2_000);
    await prover.setup(io);
    clearInterval(update);
    report("request");
    let server: Awaited<ReturnType<typeof relay>>;
    try { server = await relay(parsed.host); } catch (error) { throw relayFailure(error); }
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
    report("prepare");
    const transcript = prover.transcript();
    const sent = Uint8Array.from(transcript.sent),
      recv = Uint8Array.from(transcript.recv);
    // Proof responses have headers/status only; inspect received HTML privately.
    // No additional transcript bytes are revealed for this availability check.
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = (response.headers as [string, number[]][]).find(([name]) => name.toLowerCase() === 'location')?.[1];
      if (location) {
        const target = new URL(new TextDecoder().decode(Uint8Array.from(location)), url).href;
        requireAvailable({ url: target, status: 200, html: '' });
        const where = redirectClass(target);
        if (where === 'ERROR') throw displacedError(`P-${role.toUpperCase()}-REDIRECT-ERROR`);
        throw Object.assign(Error(`Game login expired. Sign in again. (code P-${role.toUpperCase()}-REDIRECT-${where})`), { displaced: true });
      }
      throw Object.assign(Error(`Game login expired. Sign in again. (code P-${role.toUpperCase()}-REDIRECT-NONE)`), { displaced: true });
    }
    if (response.status !== 200)
      requireAvailable({ url, status: response.status, html: new TextDecoder().decode(recv) });
    const page = proofResponse(recv);
    requireAvailable({ url, status: response.status, html: page.html });
    const plan = bindingPlan(sent, page);
    plan.reveal.recv.push(...proofFields(page, game, role));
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
    report("reveal");
    await prover.reveal_with_blinder(plan.reveal, plan.commit, blinder);
    report("checking");
    await result;
    report("complete");
  } catch (error) {
    reportFailure('proof', error);
    if (isUnavailable(error)) progress({ role, phase: "failed", reason: "unavailable", code: codeOf(error) });
    throw error;
  } finally {
    settled = true;
    clearTimeout(proofTimer);
    clearInterval(update);
    control.close();
    await io?.close();
    prover?.free();
  }
}
async function prove(url: string, progress: (value: ProofProgress) => void) {
  const cfg = GAMES[game];
  const u = allowedUrl(url, game);
  if (u.host !== cfg.host || !/\/record\/playlogDetail\/$/.test(u.pathname))
    throw Error('Select a game play first');
  if (selectedError) throw selectedError;
  for (let attempt = 0; ; attempt++) {
    // Re-establish a displaced session before all three proofs share its cookies.
    // Skip the extra request when SEGA served a game page in the last minute.
    if (Date.now() - lastGamePage > 60_000) await request(`https://${cfg.host}${cfg.home}home/`);
    await privateSession.close();
    privateHeader = canonicalCookies(await jar.getCookieString(url), game);
    try {
      await proveOne(`https://${cfg.host}${cfg.account}`, 'account', progress);
      await proveOne(`https://${cfg.host}${cfg.home}home/`, 'rating', progress);
      await proveOne(url, 'record', progress);
      return;
    } catch (error) {
      // All three proofs must share one session. After a sign-out, sign back
      // in, reopen the selected play and start again from the account proof.
      progress({ role: 'account', phase: 'connecting' });
      if (attempt >= MAX_PROOF_RESTARTS || !isDisplaced(error)) throw error;
      await reauthenticate();
      if (lastSelection) {
        const fields = { ...lastSelection.fields };
        if ('token' in fields) {
          const fresh = (await jar.getCookies(lastSelection.url)).find(cookie => cookie.key === '_t')?.value;
          if (!fresh) throw error;
          fields.token = fresh;
        }
        await select(lastSelection.url, lastSelection.method, fields);
        if (selectedError) throw selectedError;
      }
    } finally {
      privateHeader = '';
    }
  }
}
async function eligibility() {
  // Consume a current rating already returned by the login redirect once.
  // Every rescan and the authenticated rating proof still fetch their own page.
  if (playerRating) {
    const fresh = playerRating;
    playerRating = '';
    requireTier(fresh, game, tier, expertContinuation);
    return fresh;
  }
  const page = await request(`https://${GAMES[game].host}${GAMES[game].home}home/`);
  if (page.status !== 200) throw Error('Could not read your current rating. Try again.');
  let rating: string;
  try { rating = readRating(page.html, game); }
  catch (error) {
    reportFailure('preflight', error);
    throw error;
  }
  requireTier(rating, game, tier, expertContinuation);
  return rating;
}
async function clear() {
  await privateSession.close();
  social = undefined;
  reportDiagnostic = undefined;
  selectedError = undefined;
  lastSelection = null;
  segaError = '';
  lastGamePage = 0;
  jar = new CookieJar();
  ticket = '';
  expiresAt = 0;
  privateHeader = '';
  playerRating = '';
  blinder.fill(0);
}
// The checkpoint includes only game-site cookies and the play selector. The
// SEGA ID login host, login form, proof secrets and game pages are excluded.
async function snapshot(summary: string) {
  if (!lastSelection || selectedError || !summary) return;
  const saved = jar.serializeSync();
  if (!saved) return;
  saved.cookies = saved.cookies.filter(cookie => cookie.domain === GAMES[game].host);
  if (!saved.cookies.length) return;
  const fields = { ...lastSelection.fields };
  if ('token' in fields) fields.token = ''; // Re-read the current value after the home check.
  return seal(ticket, expiresAt, { game, jar: saved, selection: { ...lastSelection, fields }, summary });
}
async function resetSession() {
  await privateSession.close();
  social = undefined;
  jar = new CookieJar();
  current = '';
  lastSelection = null;
  selectedError = undefined;
  playerRating = '';
  lastGamePage = 0;
  segaError = '';
}
async function resume(ciphertext: string) {
  const saved = await unseal(ticket, expiresAt, ciphertext);
  if (!saved || saved.game !== game || !saved.selection || typeof saved.summary !== 'string') return;
  await resetSession();
  let restored = false;
  try {
    const cfg = GAMES[game];
    jar = CookieJar.deserializeSync(saved.jar);
    const url = 'https://' + cfg.host + cfg.home + 'home/';
    // Only a stale sign-in should lead to another login. Propagate maintenance,
    // 429, network and eligibility errors without making additional requests.
    const home = await requestOnce(url);
    if (new URL(home.url).hostname !== cfg.host || displaced(home.url)) return;
    if (/id="sidForm"/.test(home.html)) return;
    try { playerRating = readRating(home.html, game); }
    catch (error) { reportFailure('preflight', error); throw error; }
    requireTier(playerRating, game, tier, expertContinuation);
    const rating = playerRating;
    playerRating = '';
    const selection = saved.selection;
    const fields = { ...selection.fields };
    if ('token' in fields) {
      const fresh = (await jar.getCookies(selection.url)).find(cookie => cookie.key === '_t')?.value;
      if (!fresh) return;
      fields.token = fresh;
    }
    const page = await select(selection.url, selection.method, fields);
    if (new URL(page.url).hostname !== cfg.host || /id="sidForm"/.test(page.html)) return;
    restored = true;
    return { rating, page, summary: saved.summary };
  } finally {
    if (!restored) await resetSession();
  }
}
// Comlink can dispatch a second call while an async method is still running.
// Serialize whole operations so a redirect chain owns the jar and the TLS handle.
let pending = Promise.resolve();
function serial<A extends unknown[], T>(operation: (...args: A) => Promise<T>) {
  return (...args: A) => {
    const result = pending.then(() => operation(...args)).catch(async error => {
      await privateSession.close();
      throw error;
    });
    pending = result.then(() => {}, () => {});
    return result;
  };
}
Comlink.expose({
  init: serial(init), openLogin: serial(openLogin), submit: serial(submit),
  startSocial: serial(startSocial), finishSocial: serial(finishSocial), records: serial(records),
  snapshot: serial(snapshot), resume: serial(resume),
  select: serial(select), eligibility: serial(eligibility), prove: serial(prove), clear: serial(clear),
});
