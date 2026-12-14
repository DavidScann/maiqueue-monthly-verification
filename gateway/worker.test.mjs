// Run with node --test gateway/worker.test.mjs after building gateway/dist.
// Miniflare is a local dev dependency of Wrangler. NODE_PATH can point to its node_modules.
import { createRequire } from 'node:module';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile, readdir } from 'node:fs/promises';
const { Miniflare, Response, WebSocketPair } = createRequire(import.meta.url)('miniflare');
const dir = import.meta.dirname;
const origin = 'https://staging.example';
const compute = 'https://compute.example';
const edge = 'https://edge.example/functions/v1/verify';
const requests = [];
let warming = false;
let relayRefusal;
const registrations = [];
let mf;
const fetchLocal = (path, opts) => mf.dispatchFetch(origin + path, opts);
const post = (path, data, headers = {}) =>
  fetchLocal('/challenge/' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(data),
  });
const upgrade = (path, headers = {}) => fetchLocal(path, { headers: { Upgrade: 'websocket', ...headers } });
// Miniflare dispatchFetch decodes the response and moves the original
// Content-Encoding header. Also compare the decoded body with the raw file.
const contentEncoding = response => response.headers.get('mf-content-encoding') ?? response.headers.get('content-encoding');
const credentials = { Cookie: 'session=private', Authorization: 'Bearer private', 'X-Additional': 'private' };
const ticket = 'synthetic';
const signedTicket = 'synthetic.' + 'a'.repeat(64);
async function upstream(req) {
  const body = req.method === 'POST' ? await req.json() : null;
  requests.push({ url: req.url, headers: req.headers, body });
  if (req.url === compute + '/health') {
    if (warming) {
      warming = false;
      return new Response('<html>loading</html>');
    }
    return Response.json({ mode: 'managed-compute', ok: true });
  }
  // Fake only the registration and binary echo contract. Real ticket, host,
  // and byte limits are enforced by the managed relay and its Edge policy.
  if (req.url === compute + '/browser-relay' && req.headers.get('Upgrade') === 'websocket') {
    if (relayRefusal) return new Response('private', { status: relayRefusal });
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    let registered = false;
    server.addEventListener('message', ({data}) => {
      if (registered) return server.send(data);
      const registration = JSON.parse(data);
      registrations.push(registration);
      if (registration.ticket !== ticket) {
        server.send(JSON.stringify({error: 'Browser connection rejected', code: registration.ticket}));
        server.close();
        return;
      }
      registered = true;
      server.send(JSON.stringify({ ready: true }));
    });
    return new Response(null, { status: 101, webSocket: client,
      headers: {'Set-Cookie': 'private=1', 'X-Private': 'private'} });
  }
  if (req.url.startsWith(compute + '/') && req.headers.get('Upgrade') === 'websocket') {
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    server.addEventListener('message', ({ data }) => server.send(data));
    return new Response(null, { status: 101, webSocket: client });
  }
  if (body?.ticket === 'redirect') return Response.redirect('https://elsewhere.example', 307);
  if (req.url === edge + '/diagnostic') {
    if (body.ticket !== signedTicket) return new Response('denied', {status: 403});
    if (body.seq === 10) return Response.redirect('https://elsewhere.example', 307);
    return new Response('private upstream data', {
      status: body.seq === 11 ? 500 : 200,
      headers: { 'X-Private': 'secret' },
    });
  }
  if (req.url === edge + '/failure')
    return new Response('private upstream data', { status: body.ticket === signedTicket ? 200 : 403 });
  if (body?.ticket !== ticket) return new Response(null, { status: 403 });
  if (req.url === edge + '/ticket')
    return Response.json({ managedCompute: true, browserAvailable: true, challenge: { game: 'maimai' } });
  if (req.url === edge + '/status') return Response.json({ state: 'pending' });
  return new Response(null, { status: 404 });
}
before(async () => {
  mf = new Miniflare({
    compatibilityDate: '2026-06-01',
    modules: true,
    script: await readFile(join(dir, 'worker.js'), 'utf8'),
    bindings: { EDGE_URL: edge, COMPUTE_URL: compute },
    outboundService: upstream,
    assets: {
      directory: join(dir, 'dist'),
      binding: 'ASSETS',
      routerConfig: { has_user_worker: true, invoke_user_worker_ahead_of_assets: true },
      assetConfig: { html_handling: 'none', not_found_handling: 'none' },
    },
  });
  await mf.ready;
});
after(async () => {
  await mf?.dispose();
});

test('staging origin handles launch, WASM and browser files with isolation headers', async () => {
  for (const [path, type] of [
    ['/challenge', 'text/html'],
    ['/browser', 'text/html'],
    ['/browser/', 'text/html'],
    ['/browser/index.html', 'text/html'],
    ['/challenge/style.css', 'text/css'],
    ['/challenge/launcher.js', 'javascript'],
  ]) {
    const response = await fetchLocal(path);
    assert.equal(response.status, 200, path);
    const h = response.headers;
    assert.ok(h.get('Content-Type').includes(type), path);
    assert.equal(h.get('Cache-Control'), type === 'text/html' ? 'no-store, no-transform' : 'no-store');
    assert.equal(h.get('Cross-Origin-Opener-Policy'), 'same-origin');
    assert.equal(h.get('Cross-Origin-Embedder-Policy'), 'require-corp');
    assert.equal(h.get('Referrer-Policy'), 'no-referrer');
    assert.equal(h.get('Access-Control-Allow-Origin'), null);
    assert.ok(h.get('Content-Security-Policy').includes("connect-src 'self' wss://staging.example;"));
    assert.doesNotMatch(h.get('Content-Security-Policy'), /script-src[^;]*unsafe-inline/);
    await response.arrayBuffer();
  }
  for (const path of [
    '/proxy',
    '/companion',
    '/challenge/qr',
    '/unknown',
    '/browser/missing',
    '/challenge.html',
  ])
    assert.equal((await fetchLocal(path)).status, 404, path);
  assert.equal((await fetchLocal('/challenge?ticket=test')).status, 400);
});
test('versioned browser assets negotiate compression and assemble into a valid module', async () => {
  const wasm = '/browser/tlsn-wasm/';
  const versions = (await readdir(join(dir, 'dist', wasm))).filter((v) => /^[a-f0-9]{16}$/.test(v));
  assert.ok(versions.length > 0);
  for (const version of versions) await checkWasmVersion(wasm, version);
});
async function checkWasmVersion(wasm, version) {
  const base = wasm + version + '/';
  const loader = base + 'tlsn_wasm.js';
  const js = await (await fetchLocal(loader)).text();
  assert.match(js, /web_spawn_start_worker/);
  assert.doesNotMatch(js, /snippets\//);
  const files = await readdir(join(dir, 'dist', base));
  const parts = files.filter(name => /^\d+\.wasm$/.test(name)).sort((a, b) => parseInt(a) - parseInt(b));
  assert.ok(parts.length > 1);
  const module = [];
  for (const [i, name] of parts.entries()) {
    assert.equal(name, i + '.wasm');
    const response = await fetchLocal(base + name, {headers: {'Accept-Encoding':'br, gzip'}, cf: {clientAcceptEncoding:'br, gzip'}});
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/wasm');
    assert.equal(contentEncoding(response), 'br');
    assert.equal(response.headers.get('vary'), 'Accept-Encoding');
    assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(response.headers.get('cross-origin-embedder-policy'), 'require-corp');
    const decoded = Buffer.from(await response.arrayBuffer());
    assert.ok(decoded.equals(await readFile(join(dir, 'dist', base, name))));
    module.push(decoded);
  }
  assert.ok(WebAssembly.validate(Buffer.concat(module)));
  const assets = (await readdir(join(dir,'dist/browser/assets'))).filter(name => /\.(?:js|css)$/.test(name));
  for (const path of [loader, base + '0.wasm', ...assets.map(name => '/browser/assets/' + name)]) {
    for (const [clientAcceptEncoding, expected] of [['gzip, br;q=0', 'gzip'], ['gzip;q=0.1, br', 'br'], ['identity', null]]) {
      const response = await fetchLocal(path, {headers:{'Accept-Encoding':clientAcceptEncoding}, cf:{clientAcceptEncoding}});
      assert.equal(response.status, 200, path);
      assert.equal(contentEncoding(response), expected);
      assert.ok(Buffer.from(await response.arrayBuffer()).equals(await readFile(join(dir, 'dist', path))));
    }
  }
  for (const path of [base + '0.wasm.br', base + '0.wasm.gz', base + '999.wasm', wasm + 'tlsn_wasm.js']) {
    const response = await fetchLocal(path);
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  assert.equal(await (await fetchLocal(loader + '?retry=1')).text(), js);
  for (const path of [
    loader + '?retry=0',
    loader + '?retry=1&ticket=x',
    loader + '?retry=1&retry=2',
    loader + '?retry=no',
    wasm + 'tlsn_wasm.js?retry=1',
    base + '0.wasm?retry=1',
  ]) {
    assert.equal((await fetchLocal(path)).status, 400, path);
  }
  assert.equal((await fetchLocal(loader + '?retry=1', { method: 'POST' })).status, 400);
}
test('ticket authorization precedes warm-up and protects status and readiness', async () => {
  for (const path of ['ticket', 'status', 'ready'])
    assert.equal((await post(path, { ticket: 'bad' })).status, 403);
  assert.equal((await post('ticket', { ticket: 'redirect' })).status, 503);
  assert.ok(requests.every((req) => req.url.startsWith(edge)));
  assert.equal((await post('ticket', { ticket: 'x'.repeat(10100) })).status, 400);
  const valid = await post('ticket', { ticket, unrelated: 'discard' }, credentials);
  assert.equal(valid.status, 200);
  await valid.json();
  for (let n = 0; n < 100 && requests.at(-1)?.url !== compute + '/health'; n++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(requests.at(-2).body, { ticket });
  assert.equal(requests.at(-1).url, compute + '/health');
  assert.equal(requests.filter((r) => r.url.startsWith(compute)).length, 1);
  assert.deepEqual(await (await post('status', { ticket })).json(), { state: 'pending' });
  const beginWakeup = requests.length;
  warming = true;
  const ready = await post('ready', { ticket });
  assert.deepEqual(await ready.json(), { ready: true });
  assert.deepEqual(requests.slice(beginWakeup).map(r => r.url), [edge + '/ticket', compute + '/health', compute + '/health']);
  assert.equal(requests.filter((r) => r.url.startsWith(compute)).length, 3);
  for (const req of requests)
    for (const key of Object.keys(credentials)) assert.equal(req.headers.has(key), false);
});

const diagnostic = {
  ticket: signedTicket, seq: 1, stage: 'preflight', field: 'difficulty',
  issue: 'multiple', shape: 'multiple_blocks',
};
test('diagnostics reject unexpected data and private routes locally', async () => {
  const before = requests.length;
  for (const invalid of [
    { seq: 0 }, { seq: 1.5 }, { seq: '1' }, { field: undefined }, { score: 'raw' },
    { field: 'private' }, { stage: 'native' }, { issue: ['multiple'] }, { shape: '<html>' },
    { field: 'rating', stage: 'scan', shape: 'none' }, { field: 'friend_code', shape: 'plain' },
  ]) assert.equal((await post('diagnostic', { ...diagnostic, ...invalid })).status, 400);
  assert.equal((await post('diagnostic', { ...diagnostic, ticket: 'invalid' })).status, 403);
  assert.equal((await post('diagnostic', { ...diagnostic, seq: 193 })).status, 429);
  assert.equal((await post('diagnostic', { ...diagnostic, shape: 'x'.repeat(10000) })).status, 400);
  assert.equal((await post('diagnostic', diagnostic, { Origin: 'https://other.example' })).status, 403);
  assert.equal((await post('diagnostic?ticket=test', diagnostic)).status, 400);
  assert.equal((await post('diagnostic-native', diagnostic)).status, 404);
  assert.equal((await fetchLocal('/challenge/diagnostic')).status, 404);
  assert.equal(requests.length, before);
});

test('diagnostics forward only categories and the ticket, with empty replies on success and failure', async () => {
  const before = requests.length;
  const headers = { ...credentials, 'X-Compute-Signature': 'secret' };
  const cases = [
    [{}, 200], [{ seq: 192, stage: 'proof', field: 'friend_code', shape: 'none' }, 200],
    [{ seq: 2, stage: 'scan', field: 'score', issue: 'missing', shape: 'badge' }, 200],
    [{ ticket: signedTicket.replace('synthetic', 'expired') }, 403],
    [{ seq: 10 }, 503], [{ seq: 11 }, 503],
  ];
  for (const [properties, status] of cases) {
    const payload = { ...diagnostic, ...properties };
    const result = await post('diagnostic', payload, { Origin: origin, ...headers });
    assert.equal(result.status, status);
    assert.equal(await result.text(), '');
    assert.equal(result.headers.get('Cache-Control'), 'no-store');
    assert.equal(result.headers.get('X-Private'), null);
    const forwarded = requests.at(-1);
    assert.equal(forwarded.url, edge + '/diagnostic');
    assert.deepEqual(forwarded.body, payload);
    for (const key of Object.keys(headers)) assert.equal(forwarded.headers.has(key), false);
  }
  assert.equal(requests.length - before, cases.length);
});

function recv(ws) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('socket timeout')), 3000);
    ws.addEventListener(
      'message',
      ({ data }) => {
        clearTimeout(timer);
        resolve(data);
      },
      { once: true },
    );
  });
}
test('WebSocket upgrades require same origin and route-specific parameters', async () => {
  const before = requests.length;
  assert.equal((await upgrade('/browser-relay-alt')).status, 404);
  assert.equal((await fetchLocal('/browser-relay')).status, 404);
  for (const path of ['/session', '/verifier', '/browser-relay'])
    assert.equal((await upgrade(path, { Origin: 'https://other.example' })).status, 403);
  for (const path of ['/session?x=1', '/verifier', '/verifier?sessionId=bogus', '/browser-relay?ticket=test'])
    assert.equal((await upgrade(path)).status, 400);
  assert.equal(requests.length, before);
  for (const path of ['/session', '/verifier?sessionId=00000000-0000-4000-8000-000000000001']) {
    const { webSocket: ws, status } = await upgrade(path, { Origin: origin, ...credentials });
    assert.equal(status, 101);
    assert.equal(requests.at(-1).url, compute + path);
    for (const key of Object.keys(credentials)) assert.equal(requests.at(-1).headers.has(key), false);
    ws.accept();
    const msg = recv(ws);
    ws.send('test');
    assert.equal(await msg, 'test');
    ws.close();
  }
});
async function openRelay(registration) {
  const headers = { Origin: origin, ...credentials, 'X-Compute-Signature': 'private' };
  const result = await upgrade('/browser-relay', headers);
  assert.equal(result.status, 101);
  assert.equal(result.headers.has('Set-Cookie'), false);
  assert.equal(result.headers.has('X-Private'), false);
  const ws = result.webSocket;
  ws.accept();
  const message = recv(ws);
  ws.send(JSON.stringify(registration));
  return { ws, reply: JSON.parse(await message) };
}

test('concurrent browser relays each register once with compute and forward binary traffic', async () => {
  const before = requests.length;
  const previous = registrations.length;
  const inputs = ['maimaidx-eng.com', 'chunithm-net-eng.com'].map(host => ({ ticket, host }));
  const sockets = await Promise.all(inputs.map(openRelay));
  try {
    assert.equal(registrations.length - previous, inputs.length);
    for (const input of inputs) assert.ok(registrations.slice(previous).some(r => r.ticket === input.ticket && r.host === input.host));
    assert.equal(requests.length - before, inputs.length);
    for (const req of requests.slice(before)) {
      assert.equal(req.url, compute + '/browser-relay');
      for (const key of ['Origin', ...Object.keys(credentials), 'X-Compute-Signature'])
        assert.equal(req.headers.has(key), false, key);
    }
    await Promise.all(sockets.map(async ({ ws, reply }, n) => {
      assert.deepEqual(reply, { ready: true });
      for (const bytes of [[22, 3, n], [23, 3, 0, 255, n]]) {
        const echo = recv(ws);
        ws.send(new Uint8Array(bytes));
        assert.deepEqual([...new Uint8Array(await echo)], bytes);
      }
    }));
  } finally {
    for (const { ws } of sockets) ws.close();
  }
});

test('the gateway preserves managed registration errors without retrying or charging Edge again', async () => {
  for (const code of ['invalid', 'expired', 'limit', 'done', 'busy', 'timeout', 'sega', 'policy']) {
    const before = requests.length;
    const { ws, reply } = await openRelay({host: 'maimaidx-eng.com', ticket: code});
    ws.close();
    assert.deepEqual(reply, {error: 'Browser connection rejected', code});
    assert.deepEqual(requests.slice(before).map(r => r.url), [compute + '/browser-relay']);
  }
});

test('failed relay upgrades stop at compute and discard upstream response data', async () => {
  for (const status of [429, 503, 403, 307, 200]) {
    const before = requests.length;
    relayRefusal = status;
    try {
      const response = await upgrade('/browser-relay');
      assert.equal(response.status, status === 429 ? 429 : 503);
      assert.equal(await response.text(), '');
      assert.deepEqual(requests.slice(before).map(r => r.url), [compute + '/browser-relay']);
    } finally { relayRefusal = undefined; }
  }
});

const failureReport = {
  ticket: signedTicket, seq: 1, code: 'R-LIMIT', step: 'scan', role: '', phase: '',
  elapsedMs: 12345, relays: 192, online: true, net: '4g', browser: 'Safari 16.3 (iOS 16.3)', build: 'pxUqgme8',
};
test('failure reports forward only bounded codes and the ticket', async () => {
  const before = requests.length;
  for (const invalid of [
    { seq: 0 }, { seq: 21 }, { code: 'r-limit' }, { code: '<html>' }, { step: 'private' },
    { role: 'admin' }, { phase: 'Request' }, { elapsedMs: -1 }, { relays: 1.5 }, { online: 'yes' },
    { net: '5g' }, { browser: 'x'.repeat(97) }, { browser: 'Cookie=a"b' }, { build: '../x' },
    { page: '<html>' }, { code: undefined },
  ]) assert.equal((await post('failure', { ...failureReport, ...invalid })).status, 400, JSON.stringify(invalid));
  assert.equal((await post('failure', { ...failureReport, ticket: 'invalid' })).status, 403);
  assert.equal(requests.length, before);
  const result = await post('failure', failureReport, { Origin: origin, ...credentials });
  assert.equal(result.status, 200);
  assert.equal(await result.text(), '');
  const forwarded = requests.at(-1);
  assert.equal(forwarded.url, edge + '/failure');
  assert.deepEqual(forwarded.body, failureReport);
  for (const key of Object.keys(credentials)) assert.equal(forwarded.headers.has(key), false);
  assert.equal((await post('failure', { ...failureReport, ticket: signedTicket.replace('synthetic', 'expired') })).status, 403);
});
