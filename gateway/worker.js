import { connect } from 'cloudflare:sockets';

const hosts = new Set(['maimaidx-eng.com', 'chunithm-net-eng.com', 'lng-tgk-aime-gw.am-all.net']);
const maxTraffic = 4 * 1024 * 1024;
// Local overload protection only. Supabase enforces the durable per-ticket budget.
let registering = 0;
let active = 0;

const versioned = /^\/browser\/(?:assets\/[\w.-]+\.(?:js|css)|tlsn-wasm\/[a-f0-9]{16}\/(?:tlsn_wasm\.js|\d+\.wasm))$/;

function preferredEncoding(request) {
  const accept = request.cf?.clientAcceptEncoding ?? request.headers.get('Accept-Encoding') ?? '';
  const weights = new Map();
  for (const entry of accept.split(',')) {
    const match = /^(br|gzip|identity|\*)(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/.exec(entry.trim().toLowerCase());
    if (match) weights.set(match[1], Number(match[2] ?? 1));
  }
  const priority = name => weights.get(name) ?? weights.get('*') ?? 0;
  const encoding = priority('br') >= priority('gzip') ? 'br' : 'gzip';
  return priority(encoding) > 0 && priority(encoding) >= (weights.get('identity') ?? 0) ? encoding : null;
}

function secure(response, url) {
  const headers = new Headers(response.headers);
  headers.delete('Access-Control-Allow-Origin');
  headers.delete('Set-Cookie');
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  const reusable = response.status === 200 && versioned.test(url.pathname);
  // Keep both sign-in pages free of scripts injected by the CDN.
  const html = /^text\/html(?:;|$)/i.test(headers.get('Content-Type') ?? '');
  headers.set('Cache-Control', reusable ? 'public, max-age=31536000, immutable' :
    html ? 'no-store, no-transform' : 'no-store');
  if (reusable) headers.set('Vary', 'Accept-Encoding');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Content-Type-Options', 'nosniff');
  const socket = (url.protocol === 'https:' ? 'wss://' : 'ws://') + url.host;
  headers.set('Content-Security-Policy', "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self' " + socket + "; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  return new Response(response.body, {
    status: response.status, headers,
    encodeBody: headers.has('Content-Encoding') ? 'manual' : 'automatic',
  });
}

const reject = (status) => new Response(null, { status });
const validTicket = (ticket) => typeof ticket === 'string' && ticket.length > 0 && ticket.length <= 8192;

async function boundedJson(message, maxBytes) {
  if (!message.body || Number(message.headers.get('Content-Length')) > maxBytes) throw Error('Invalid size');
  const reader = message.body.getReader();
  const bytes = new Uint8Array(maxBytes);
  let used = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (used + value.byteLength > maxBytes) throw Error('Too large');
      bytes.set(value, used);
      used += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used)));
}

function endpoint(base, path) {
  const url = new URL(base);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw Error('Invalid endpoint');
  return base.replace(/\/$/, '') + path;
}

function policy(env, path, body) {
  return fetch(endpoint(env.EDGE_URL, path), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(10000),
  });
}

async function ready(env, timeoutMs) {
  try {
    const response = await fetch(endpoint(env.COMPUTE_URL, '/health'), {
      headers: { Accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
      cache: 'no-store',
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      return false;
    }
    const data = await boundedJson(response, 1024);
    return data?.ok === true && data.mode === 'managed-compute';
  } catch {
    // Cold hosts can return an HTML waiting page or refuse connections temporarily.
    return false;
  }
}

const diagnosticFields = new Set([
  'song_title', 'difficulty', 'chart_type', 'chart_metadata', 'achievement',
  'play_time', 'dx_score', 'score', 'record', 'rating', 'friend_code',
]);
const diagnosticShapes = new Set(['none', 'plain', 'nested', 'badge', 'extra_image', 'multiple_blocks', 'other']);

// The Edge function authenticates the ticket and derives the game and chart.
// Only bounded categories may accompany it. Never proxy arbitrary client data.
async function diagnostic(env, body) {
  const { ticket, seq, stage, field, issue, shape } = body;
  if (!/^[A-Za-z0-9_-]+\.[a-f0-9]{64}$/.test(ticket)) return reject(403);
  if (Object.keys(body).length !== 6 || !Number.isSafeInteger(seq) || seq < 1 ||
      !['scan', 'preflight', 'proof'].includes(stage) || !diagnosticFields.has(field) ||
      !['missing', 'multiple', 'invalid'].includes(issue) || !diagnosticShapes.has(shape) ||
      (['rating', 'friend_code'].includes(field) && (stage === 'scan' || shape !== 'none'))) return reject(400);
  if (seq > 192) return reject(429);
  const response = await policy(env, '/diagnostic', { ticket, seq, stage, field, issue, shape });
  await response.body?.cancel();
  const status = [200, 400, 401, 403, 409, 413, 429].includes(response.status) ? response.status : 503;
  return new Response(null, { status });
}

// Failure reports carry short codes only: never page text, cookies or the
// SEGA login. The ticket authorizes one bounded report stream per session.
const failureSteps = new Set(['load', 'signin', 'scan', 'select', 'proof', 'save', 'other']);
const failureFields = {
  seq: v => Number.isSafeInteger(v) && v >= 1 && v <= 20,
  code: v => typeof v === 'string' && /^[A-Z0-9][A-Z0-9-]{1,47}$/.test(v),
  step: v => failureSteps.has(v),
  role: v => v === '' || ['account', 'rating', 'record'].includes(v),
  phase: v => typeof v === 'string' && /^[a-z]{0,16}$/.test(v),
  elapsedMs: v => Number.isSafeInteger(v) && v >= 0 && v <= 7200000,
  relays: v => Number.isSafeInteger(v) && v >= 0 && v <= 4096,
  online: v => typeof v === 'boolean',
  net: v => ['', 'slow-2g', '2g', '3g', '4g'].includes(v),
  browser: v => typeof v === 'string' && /^[\w .()/:;,+-]{0,96}$/.test(v),
  build: v => typeof v === 'string' && /^[\w-]{0,32}$/.test(v),
};
async function failure(env, body) {
  const { ticket, ...report } = body;
  if (!/^[A-Za-z0-9_-]+\.[a-f0-9]{64}$/.test(ticket)) return reject(403);
  const keys = Object.keys(failureFields);
  if (Object.keys(report).length !== keys.length || !keys.every(k => failureFields[k](report[k]))) return reject(400);
  const response = await policy(env, '/failure', { ticket, ...report });
  await response.body?.cancel();
  const status = [200, 400, 401, 403, 409, 413, 429].includes(response.status) ? response.status : 503;
  return new Response(null, { status });
}

async function challenge(request, env, ctx, path) {
  let body;
  try { body = await boundedJson(request, 10000); } catch { return reject(400); }
  if (!validTicket(body?.ticket)) return reject(403);
  if (path === '/diagnostic') return diagnostic(env, body);
  if (path === '/failure') return failure(env, body);
  const query = { ticket: body.ticket };
  if (path === '/status' && body.resumeV1 === true) {
    query.resumeV1 = true;
    if (body.binding !== undefined) {
      if (typeof body.binding !== 'string' || !/^[a-f0-9]{64}$/.test(body.binding)) return reject(400);
      query.binding = body.binding;
    }
  }
  const response = await policy(env, path === '/status' ? '/status' : '/ticket', query);
  if (response.status !== 200) {
    await response.body?.cancel();
    return reject([400, 401, 403, 409, 429].includes(response.status) ? response.status : 503);
  }
  const data = await boundedJson(response, 16384);
  if (path === '/status') return Response.json(data);
  if (data?.managedCompute !== true || data.browserAvailable !== true || !data.challenge) return reject(503);
  if (path === '/ticket') {
    // Proof ciphertext travels in /verifier. Only private browsing and MPC
    // use /browser-relay. Never expose an arbitrary TCP proxy route.
    data.proxyTlsV1 = data.proxyTlsV1 === true && env.PROXY_TLS === 'true';
    ctx.waitUntil(ready(env, 25000));
    return Response.json(data);
  }
  // This wait happens only after approval. No launch or proof attempt is consumed.
  const deadline = Date.now() + 90000;
  while (!request.signal.aborted && Date.now() < deadline) {
    if (await ready(env, Math.max(1, Math.min(12000, deadline - Date.now())))) return Response.json({ ready: true });
    await new Promise((resolve) => setTimeout(resolve, 4000));
  }
  return reject(503);
}

function relay(env) {
  if (registering >= 32) return reject(429);
  const { 0: client, 1: ws } = new WebSocketPair();
  ws.binaryType = 'arraybuffer';
  ws.accept();
  registering++;
  let started = false, admitted = false, closed = false;
  let socket, writer;
  let sent = 0, received = 0;
  let timer = setTimeout(close, 3000);

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    if (admitted) active--;
    else registering--;
    if (socket) void socket.close().catch(() => {});
    try { ws.close(1000); } catch { /* client already disconnected */ }
  }
  // A short reason lets the page say what actually failed. It carries no
  // ticket, host response or page data.
  function denied(code = 'rejected') {
    if (closed) return;
    try { ws.send(JSON.stringify({error: 'Browser connection rejected', code})); } catch { /* disconnected */ }
    close();
  }
  const relayCodes = {401: 'expired', 403: 'expired', 409: 'done', 429: 'limit'};
  // Slow phones can spend minutes inside one proof's TLS session. Close only
  // an idle relay, and never keep one longer than a whole ticket.
  const idleMs = 300000, lifetimeMs = 1800000;
  let opened = 0;
  function activity() {
    clearTimeout(timer);
    timer = setTimeout(close, Math.max(0, Math.min(idleMs, opened + lifetimeMs - Date.now())));
  }
  async function start(data) {
    if (typeof data !== 'string' || data.length > 10000) return denied();
    const {ticket,host} = JSON.parse(data);
    if (!hosts.has(host) || !validTicket(ticket)) return denied('invalid');
    if (active >= 8) return denied('busy');
    clearTimeout(timer);
    timer = setTimeout(() => denied('timeout'), 14000);
    // Edge verifies the ticket, its exact game hostname and the per-ticket limit.
    const response = await policy(env, '/relay', {ticket,host});
    if (response.status !== 200) {
      await response.body?.cancel();
      return denied(relayCodes[response.status] ?? 'policy');
    }
    if ((await boundedJson(response, 1024))?.ready !== true) return denied('policy');
    if (closed) return;
    if (active >= 8) return denied('busy');
    registering--;
    active++;
    admitted = true;
    // The browser owns TLS and validates the certificate. Forward ciphertext unchanged.
    socket = connect({ hostname: host, port: 443 }, { secureTransport: 'off', allowHalfOpen: false });
    void socket.closed.catch(close);
    try { await socket.opened; } catch { return denied('sega'); }
    if (closed) return;
    opened = Date.now();
    activity();
    writer = socket.writable.getWriter();
    ws.send(JSON.stringify({ ready: true }));
    const reader = socket.readable.getReader();
    try {
      while (!closed) {
        const {done, value} = await reader.read();
        if (done || (received += value.byteLength) > maxTraffic) break;
        activity();
        ws.send(value);
      }
    } finally { close(); }
  }
  ws.addEventListener('close', close);
  ws.addEventListener('error', close);
  ws.addEventListener('message', ({ data }) => {
    if (closed) return;
    if (!started) {
      started = true;
      void start(data).catch(() => denied());
    } else if (!writer || !(data instanceof ArrayBuffer) || !data.byteLength || (sent += data.byteLength) > maxTraffic) {
      close();
    } else {
      // The stream serializes writes. Total queued input is bounded by maxTraffic.
      activity();
      void writer.write(new Uint8Array(data)).catch(close);
    }
  });
  return new Response(null, {status: 101, webSocket: client});
}

async function route(request, env, ctx, url) {
  const path = url.pathname;
  const upgrade = request.headers.get('Upgrade')?.toLowerCase() === 'websocket';
  const origin = request.headers.get('Origin');
  if ((upgrade || request.method === 'POST') && origin !== null && origin !== url.origin) return reject(403);
  // Permit the dynamic import's retry counter only on the versioned loader.
  // The asset lookup below always strips the query string.
  const retry = !upgrade && (request.method === 'GET' || request.method === 'HEAD') &&
    /^\/browser\/tlsn-wasm\/[0-9a-f]{16}\/tlsn_wasm\.js$/.test(path) &&
    /^\?retry=[1-9][0-9]{0,8}$/.test(url.search);
  if (path !== '/verifier' && url.search && !retry) return reject(400);
  if (upgrade && request.method === 'GET') {
    if (path === '/browser-relay') return relay(env);
    if (path !== '/session' && path !== '/verifier') return reject(404);
    if (path === '/verifier' && !/^\?sessionId=[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(url.search)) return reject(400);
    // Pass through the upgrade without copying cookies, authorization or client headers.
    const upstream = await fetch(endpoint(env.COMPUTE_URL, path + url.search), {
      headers: { Upgrade: 'websocket' }, redirect: 'manual',
    });
    if (upstream.status === 101 && upstream.webSocket) return upstream;
    await upstream.body?.cancel();
    return reject(503);
  }
  if (request.method === 'POST' && ['/challenge/ticket', '/challenge/ready', '/challenge/status', '/challenge/diagnostic', '/challenge/failure'].includes(path)) {
    return challenge(request, env, ctx, path.slice('/challenge'.length));
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') return reject(404);
  if (path === '/health') return Response.json({ok:true, mode:'managed-gateway'});
  let asset = path;
  if (path === '/challenge') asset = '/challenge.html';
  else if (path === '/browser/' || path === '/browser') asset = '/browser/index.html';
  else if (path !== '/challenge/style.css' && path !== '/challenge/launcher.js' && !/^\/browser\/[\w./-]+$/.test(path)) return reject(404);
  // Compression variants are internal. Serve them at the logical URL with
  // the original media type, letting the browser verify the decoded bytes.
  if (/\.(br|gz)$/.test(asset)) return reject(404);
  const get = suffix => env.ASSETS.fetch(new Request(url.origin + asset + suffix, { method: request.method }));
  const encoding = versioned.test(asset) && preferredEncoding(request);
  if (encoding) {
    const compressed = await get(encoding === 'br' ? '.br' : '.gz');
    if (compressed.status === 200) {
      const headers = new Headers(compressed.headers);
      headers.set('Content-Encoding', encoding);
      headers.set('Content-Type', asset.endsWith('.wasm') ? 'application/wasm' :
        asset.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8');
      return new Response(compressed.body, { headers, encodeBody: 'manual' });
    }
    await compressed.body?.cancel();
  }
  const response = await get('');
  return response.status === 200 ? response : reject(404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      const response = await route(request, env, ctx, url);
      return response.webSocket ? response : secure(response, url);
    } catch {
      return secure(reject(503), url);
    }
  },
};
