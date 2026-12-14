import { acceptedParts, commitment, confirmPart, restore, seal, selectionUrl } from './resume';
import { requiredRoles } from './proof-progress';
import { requireSimd } from './device';
import { ProofFieldError, type ReportDiagnostic } from '../../plugins/src/diagnostics';
import { proofResponse } from '../../plugins/src/proof-response';
import { preflightRecord, proofFields } from './proof-fields';
import { MOBILE_AGENT, proofRequestBudget, proofRequestPlan } from './proof-size';
import { requireAvailable, unavailable, isUnavailable } from '../../plugins/src/game-availability';
import type { ProofProgress, ProofRole, ProofPhase } from "./proof-progress";
import { readRating, requireTier } from './rating';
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
import { proofTlsRelay, socket, websocketUrl } from './transport';
import { loadWasm, type WasmAssets, type LoadProgress } from './wasm-loader';
declare const __TLSN_WASM__: WasmAssets;
// Only an encrypted checkpoint crosses the storage bridge. Never include
// credentials, form fields, ticket, transcript or raw HTML in a checkpoint.
let resumeEnabled = false;
let useProxy = false;
let combined = false;
let save: ((sealed: string, end: number) => Promise<boolean>) | undefined;
let recovery: string | undefined;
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
const AUTH_ORIGIN = 'https://lng-tgk-aime-gw.am-all.net';
const DISPLACED = 'SEGA signed this verification out because your account signed in somewhere else. Close other verification tabs and maimai DX NET or CHUNITHM-NET, then try again.';
let reauths = 0;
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
  if (reauths >= 2) throw Error(DISPLACED);
  reauths++;
  // Keep only the SEGA ID cookies. Stale game-site cookies lead back to /error/.
  const fresh = new CookieJar();
  for (const cookie of await jar.getCookies(AUTH_ORIGIN + '/common_auth/'))
    await fresh.setCookie(cookie, AUTH_ORIGIN + '/common_auth/');
  jar = fresh;
  current = '';
  const page = await requestOnce(`https://${GAMES[game].host}${GAMES[game].home}`);
  if (displaced(page.url) || new URL(page.url).hostname !== GAMES[game].host || /id="sidForm"/.test(page.html))
    throw Error(DISPLACED);
}
async function request(url: string, method = 'GET', body?: string) {
  let page = await requestOnce(url, method, body);
  if (displaced(page.url) && !displaced(url)) {
    await reauthenticate();
    // CHUNITHM play forms carry the session's _t cookie as a CSRF token. A
    // stale token after re-sign-in silently redirects to /mobile/home/.
    if (body && method === 'POST') {
      const fields = new URLSearchParams(body);
      if (fields.has('token')) {
        const fresh = (await jar.getCookies(url)).find(cookie => cookie.key === '_t')?.value;
        if (!fresh) throw Error(DISPLACED);
        fields.set('token', fresh);
        body = fields.toString();
      }
    }
    page = await requestOnce(url, method, body);
    if (displaced(page.url)) throw Error(DISPLACED);
  }
  return page;
}
async function requestOnce(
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
    let response: any;
    // Retry a failed GET hop only. Never replay the form that led to it.
    for (let attempt = 0; ; attempt++) {
      if (Date.now() >= expiresAt) throw Error(expired);
      try {
        const io = await relay(parsed.hostname);
        try {
          response = await wasm.private_https_request(io, { url: parsed.href, method, headers, body });
        } finally {
          await Promise.resolve(io.close()).catch(() => {});
        }
        break;
      } catch (error) {
        const failure = relayFailure(error);
        if (method !== 'GET' || attempt || ![undefined, 'net', 'timeout', 'sega'].includes((error as {code?: string})?.code)) throw failure;
        await new Promise(resolve => setTimeout(resolve, 750));
      }
    }
    for (const [name, value] of response.headers as [string, string][])
      if (name === 'set-cookie') await jar.setCookie(value, url);
    const location = (response.headers as [string, string][]).find(([k]) => k === 'location')?.[1];
    if ([301, 302, 303, 307, 308].includes(response.status) && location) {
      const next = allowedUrl(new URL(location, url).href, game);
      if (body && [307, 308].includes(response.status) && parsed.origin === AUTH_ORIGIN)
        throw Error('Please open the sign-in form again. Credentials cannot be replayed.');
      if (body && [307, 308].includes(response.status) && next.origin !== parsed.origin)
        throw Error('Cross-origin form redirect rejected');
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
async function init(token: string, verifier: string, progress: LoadProgress, diagnostics?: ReportDiagnostic,
  sealed?: string, store?: typeof save) {
  requireSimd();
  if (!self.crossOriginIsolated)
    throw Error(
      'Browser isolation is unavailable. Open the verification link in a current browser.',
    );
  recovery = undefined;
  useProxy = false;
  current = '';
  save = store;
  ticket = token;
  origin = verifier;
  selectedError = undefined;
  jar = new CookieJar();
  reauths = 0;
  blinder = crypto.getRandomValues(new Uint8Array(16));
  const response = await fetch(new URL('/challenge/ticket', origin), {
    method: 'POST',
    credentials: 'omit', redirect: 'error',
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
  resumeEnabled = data.managedCompute === true && data.resumeV1 === true;
  combined = data.managedCompute === true && game === 'maimai' && data.recordRatingV1 === true;
  if (resumeEnabled) {
    const saved = await restore(ticket, expiresAt, game, sealed);
    if (saved) {
      ({ jar, blinder, reauths, selection: recovery } = saved);
    }
    const binding = recovery ? await commitment(canonicalCookies(await jar.getCookieString(recovery), game), blinder) : undefined;
    const state = await acceptedParts(origin, ticket, binding);
    if (state.state !== 'pending' || state.delivering) return { ...data, delivery: state };
    if (state.exhausted?.length) throw Error('Proof attempt limit reached. Start a new challenge link after this one expires.');
    data.completed = state.completed;
    data.restored = !!saved;
  }
  if (!wasm) wasm = await loadWasm(__TLSN_WASM__, progress);
  useProxy = data.managedCompute === true && data.proxyTlsV1 === true && wasm.supports_proxy_tls_v1?.() === true;
  if (Date.now() >= data.expiresAt) throw Error('Challenge link expired. Return to maiqueue and try again.');
  return { ...data, proxyTlsV1: useProxy };
}
async function reopen() {
  if (!recovery) return;
  const url = recovery;
  recovery = undefined;
  // Re-read the selection privately. A displaced login or a different play
  // requires a fresh scan and approval, even with previously accepted parts.
  const before = reauths;
  const page = await select(url, 'GET', {});
  if (before === reauths && page.url === url && !selectedError) return page;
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
  // Never replay credentials. A displaced session is handled after sign-in.
  return requestOnce(url, 'POST', new URLSearchParams(fields).toString());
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
  const page = await (method === 'POST'
    ? request(url, 'POST', new URLSearchParams(fields).toString())
    : request(new URL(url).href));
  // The last selection restores the winning play. A parsing error on an earlier
  // candidate must not cause a lower-scoring play to win or start an upload.
  selectedError = undefined;
  try {
    preflightRecord(page.html, game);
    if (combined) requireTier(readRating(page.html, game), game, tier, expertContinuation);
  } catch (error) {
    selectedError = error instanceof Error ? error : Error('Could not read the selected play.');
    if (error instanceof ProofFieldError) return { ...page, preflight: error.detail };
  }
  return page;
}
const expired = 'Challenge link expired. Return to maiqueue and try again.';
const busyMessage = 'Verifier busy; retry shortly';

// Only an explicit busy reply confirms that the server did not admit the proof.
// A missed acknowledgement may already have consumed an attempt.
async function registerProof(role: ProofRole, maxSentData: number, report: (phase: ProofPhase) => void) {
  for (let attempt = 0; ; attempt++) {
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) throw Error(expired);
    const control = new WebSocket(websocketUrl(origin, '/session'));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const registration = await new Promise<{ id: string; compact: boolean; compactV2: boolean; statusAck: boolean } | null>((resolve, reject) => {
        const failed = () => reject(Error('Verifier connection failed'));
        timer = setTimeout(() => reject(Error(remaining <= 15_000 ? expired : 'Proof registration timed out')),
          Math.min(remaining, 15_000));
        control.onopen = () => {
          if (Date.now() >= expiresAt) return reject(Error(expired));
          control.send(JSON.stringify({
            type: 'register', maxRecvData: 65536, maxSentData,
            sessionData: { challengeTicket: ticket, role, ...(resumeEnabled ? { statusAckV1: 'true' } : {}), ...(useProxy ? { protocol: 'proxy-tls-v1' } : {}) },
          }));
        };
        control.onmessage = e => {
          try {
            const m = JSON.parse(e.data);
            const id = m.sessionId ?? m.session_id;
            if (m.type === 'session_registered' && typeof id === 'string' && id) {
              if (useProxy !== (m.proxyTlsV1 === true)) {
                reject(Error('The verifier could not confirm the requested protocol. Please retry.'));
                return;
              }
              const compact = !useProxy && (maxSentData === 512 || maxSentData === 768) && m.compactMpcV1 === true;
              resolve({ id, compact, compactV2: compact && m.compactMpcV2 === true,
                statusAck: resumeEnabled && m.statusAckV1 === true });
            } else if (m.type === 'error' && m.message === busyMessage) resolve(null);
            else if (m.type === 'error') reject(Error(m.message));
            else failed();
          } catch { failed(); }
        };
        control.onclose = control.onerror = failed;
      });
      if (Date.now() >= expiresAt) throw Error(expired);
      if (registration) return { control, ...registration };
    } catch (error) {
      control.close();
      throw error;
    } finally {
      clearTimeout(timer);
    }
    control.close();
    if (attempt === 4) throw Error('The verifier is still busy. Return to maiqueue and try again later.');
    if (!attempt) report('waiting');
    await new Promise(resolve => setTimeout(resolve, Math.min(2_000 * 2 ** attempt, expiresAt - Date.now())));
  }
}

async function proveOne(
  url: string,
  role: ProofRole,
  progress: (value: ProofProgress) => void,
) {
  if (expiresAt <= Date.now()) throw Error(expired);
  const report = (phase: ProofPhase) => progress({ role, phase });
  // The UI shows the first connection immediately on approval.
  if (role !== 'account') report('connecting');
  const parsed = allowedUrl(url, game);
  const cookie = privateHeader;
  const payload = JSON.parse(
    new TextDecoder().decode(
      Uint8Array.from(atob(ticket.split('.')[0].replace(/-/g, '+').replace(/_/g, '/')), (c) =>
        c.charCodeAt(0),
      ),
    ),
  );
  const initialHeaders = {
    Host: parsed.host,
    Cookie: cookie,
    ...(game === 'chunithm'
      ? { 'User-Agent': MOBILE_AGENT }
      : { 'User-Agent': UA, Accept: 'text/html' }),
    'Accept-Encoding': 'identity',
    Connection: 'close',
    'X-Saltqueue-Session': payload.sessionId,
  };
  const limit = proofRequestBudget(url, initialHeaders, game);
  let settled = false;
  const { control, id, compact, compactV2, statusAck } = await registerProof(role, limit, report);
  let io: Awaited<ReturnType<typeof socket>> | undefined;
  let prover: any;
  let proofTimer: ReturnType<typeof setTimeout> | undefined;
  let disclosureClose: ReturnType<typeof setTimeout> | undefined;
  let update: ReturnType<typeof setInterval> | undefined;
  try {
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
      if (statusAck) {
        // A managed peer can finish with just the proof socket. It authenticates
        // the disclosure inside TLSN and publishes acceptance at /status.
        control.close();
        return;
      }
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
    const { headers, maxSentData } = proofRequestPlan(url, initialHeaders, game, limit, compact || useProxy);
    const useCompact = compact && (maxSentData === 384 || maxSentData === 512);
    prover = new wasm.Prover({
      server_name: parsed.host,
      mode: useProxy ? 'Proxy' : 'Mpc',
      max_sent_data: maxSentData,
      max_recv_data: 65536,
      // Page data is decrypted locally after the close. TLSN allocates its
      // protocol allowance separately, even with no online application data.
      defer_decryption_from_start: true,
      max_recv_data_online: 0,
      // Includes TLS protocol records. Older verifiers reject explicit counts.
      ...(useCompact ? { max_sent_records: 4, max_recv_records_online: 3 } : {}),
      // Older Wasm or servers must keep the original preprocessing layout.
      network: useCompact && compactV2 && wasm.supports_compact_mpc_v2?.() === true ? 'CompactV2' : 'Latency',
    });
    // A failed mux can leave a pending Wasm operation waiting for input.
    // A clean close during disclosure can race acceptance, so let the status
    // check settle that case without prematurely tearing down the worker.
    let disclosing = false, checking = false;
    io = await socket(websocketUrl(origin, `/verifier?sessionId=${id}`), undefined, () => {
      if (settled || checking) return;
      const interrupted = () => progress({ role, phase: 'failed', reason: 'connection' });
      if (disclosing) disclosureClose = setTimeout(interrupted, 5000);
      else interrupted();
    });
    const channel = io;
    let last = 0, received = 0, settingUp = true;
    update = setInterval(() => {
      if (settled) return;
      const sentBytes = channel.sentBytes;
      if (settingUp && sentBytes > last) {
        progress({ role, phase: 'setup', sentBytes });
      } else if (sentBytes > last || channel.receivedBytes > received) {
        // Only genuine proof traffic resets the UI stall clock. No game
        // response sizes or contents leave the worker.
        progress({ role, phase: 'traffic' });
      }
      last = sentBytes;
      received = channel.receivedBytes;
    }, 2_000);
    await prover.setup(io);
    settingUp = false;
    last = channel.sentBytes;
    received = channel.receivedBytes;
    report("request");
    const server = useProxy ? undefined : proofTlsRelay(await relay(parsed.host).catch(error => { throw relayFailure(error); }));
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
      await server?.close();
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
        if (displaced(target)) throw Error(DISPLACED);
      }
      throw Error('Game login expired. Sign in again.');
    }
    if (response.status !== 200)
      requireAvailable({ url, status: response.status, html: new TextDecoder().decode(recv) });
    const page = proofResponse(recv);
    requireAvailable({ url, status: response.status, html: page.html });
    const plan = bindingPlan(sent, page);
    plan.reveal.recv.push(...proofFields(page, game, role, combined));
    const descriptor = (start: number, end: number, type: string, action: unknown) => ({
      start,
      end,
      handler: { type, part: 'ALL', action },
    });
    if (!statusAck) control.send(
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
    disclosing = true;
    await prover.reveal_with_blinder(plan.reveal, plan.commit, blinder);
    checking = true;
    clearTimeout(disclosureClose);
    clearInterval(update);
    report("checking");
    if (statusAck) {
      await Promise.race([confirmPart(origin, ticket, await commitment(cookie, blinder), role, expiresAt), result]);
    } else await result;
    report("complete");
  } catch (error) {
    reportFailure('proof', error);
    if (isUnavailable(error)) progress({ role, phase: "failed", reason: "unavailable", code: codeOf(error) });
    throw error;
  } finally {
    settled = true;
    clearTimeout(disclosureClose);
    clearTimeout(proofTimer);
    clearInterval(update);
    control.close();
    await io?.close();
    prover?.free();
  }
}
async function prove(url: string, progress: (value: ProofProgress) => void) {
  const cfg = GAMES[game];
  url = selectionUrl(url, game);
  if (selectedError) throw selectedError;
  const before = reauths;
  await request('https://' + cfg.host + cfg.home + 'home/');
  if (game === 'chunithm' && before !== reauths)
    throw Error('SEGA renewed your login. Check recent plays again before verifying.');
  privateHeader = canonicalCookies(await jar.getCookieString(url), game);
  try {
    let completed: ProofRole[] = [];
    if (resumeEnabled) {
      const binding = await commitment(privateHeader, blinder);
      const state = await acceptedParts(origin, ticket, binding);
      if (state.state !== 'pending' || state.delivering) return;
      if (state.exhausted?.length) throw Error('Proof attempt limit reached. Start a new challenge link after this one expires.');
      completed = state.completed ?? [];
      let persisted = false;
      try {
        const snapshot = await seal(ticket, expiresAt, { selection: url, jar, blinder, reauths });
        persisted = await save?.(snapshot, expiresAt) === true;
      } catch { /* A full or disabled store must not block verification. */ }
      if (!persisted) progress({ role: 'account', phase: 'memoryOnly' });
    }
    const base = 'https://' + cfg.host;
    const urls = { account: base + cfg.account, rating: base + cfg.home + 'home/', record: url };
    for (const role of requiredRoles(combined)) {
      if (completed.includes(role)) progress({role, phase: 'complete'});
      else await proveOne(urls[role], role, progress);
    }
  } finally {
    privateHeader = '';
  }
}
async function eligibility() {
  const page = await request(`https://${GAMES[game].host}${GAMES[game].home}home/`);
  if (page.status !== 200) throw Error('Could not read your current rating. Try again.');
  try { playerRating = readRating(page.html, game); }
  catch (error) {
    reportFailure('preflight', error);
    throw error;
  }
  requireTier(playerRating, game, tier, expertContinuation);
  return playerRating;
}
function clear() {
  recovery = undefined;
  save = undefined;
  current = '';
  reauths = 0;
  reportDiagnostic = undefined;
  selectedError = undefined;
  jar = new CookieJar();
  ticket = '';
  expiresAt = 0;
  privateHeader = '';
  playerRating = '';
  blinder.fill(0);
}
Comlink.expose({ init, reopen, openLogin, submit, records, select, eligibility, prove, clear });
