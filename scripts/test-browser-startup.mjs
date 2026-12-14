// Local production build test. Exercise real module workers, HTTP cache and
// fetch integrity, without a SEGA account or an outgoing game connection.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const root = resolve(import.meta.dirname, '../packages/browser');
const { version, parts } = JSON.parse(await readFile(join(root, '.wasm-manifest.json')));
const base = '/browser/tlsn-wasm/' + version + '/';
const rate = Number(process.env.BROWSER_TEST_BPS || 0);
const latency = Number(process.env.BROWSER_TEST_LATENCY_MS || 0);
const counts = new Map();
const errors = [];
let sent = 0, next = 0, ticketChecks = 0, relays = 0, phase = 'cold';
const start = performance.now();
const record = (event, data = {}) => console.log(JSON.stringify({ event, phase, ms: Math.round(performance.now() - start), sent, ...data }));
const headers = {
  'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self' ws://127.0.0.1:*; img-src 'self' data:; style-src 'self' 'unsafe-inline'",
  'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
};

// A shared byte budget keeps concurrent fetches from multiplying the rate.
async function send(res, bytes, cut) {
  const size = cut ? Math.floor(bytes.length / 2) : bytes.length;
  for (let pos = 0; pos < size; pos += 2048) {
    const block = bytes.subarray(pos, Math.min(size, pos + 2048));
    if (rate) {
      next = Math.max(performance.now(), next) + 8000 * block.length / rate;
      await delay(Math.max(0, next - performance.now()));
    }
    if (res.destroyed) return;
    sent += block.length;
    res.write(block);
  }
  if (cut) { await delay(50); res.destroy(); } else res.end();
}
async function serve(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (latency) await delay(latency);
  if (req.method === 'POST' && req.url === '/challenge/failure') {
    req.resume();
    res.writeHead(200, headers);
    return res.end();
  }
  if (req.method === 'POST' && req.url === '/challenge/ticket') {
    ticketChecks++;
    req.resume();
    res.writeHead(200, { ...headers, 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({challenge: {game:'maimai',song:'Synthetic test',tier:'MASTER'}, expiresAt: Date.now() + 1800000}));
  }
  assert.equal(req.method, 'GET');
  assert.match(req.url, /^\/browser\/(?:assets\/[\w.-]+|tlsn-wasm\/[a-f0-9]{16}\/(?:tlsn_wasm\.js(?:\?retry=\d+)?|\d+\.wasm))?$/);
  assert.equal(req.headers.cookie, undefined);
  const n = 1 + (counts.get(req.url) ?? 0);
  counts.set(req.url, n);
  const path = url.pathname;
  const type = path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : path.endsWith('.wasm') ? 'application/wasm' : 'text/html';
  if ((phase === 'cold' && req.url === base + 'tlsn_wasm.js' && n === 1) ||
      (phase === 'manual' && req.url === base + '3.wasm' && n <= 4)) {
    res.writeHead(503, headers); return res.end();
  }
  const file = join(root, 'dist', path.slice('/browser/'.length) || 'index.html');
  const immutable = path !== '/browser/';
  const compressed = immutable && /\bbr\b/.test(req.headers['accept-encoding'] || '');
  const corrupt = phase === 'cold' && path === base + '1.wasm' && n === 1;
  const cut = phase === 'cold' && path === base + '5.wasm' && n === 1;
  const data = await readFile(file + (compressed ? '.br' : ''));
  const body = corrupt ? (await import('node:zlib')).brotliCompressSync(Buffer.alloc(parts[1].size)) : data;
  const responseHeaders = { ...headers, 'Content-Type': type, 'Content-Length': body.length };
  if (compressed) responseHeaders['Content-Encoding'] = 'br';
  if (immutable) { responseHeaders['Cache-Control'] = 'public, max-age=31536000, immutable'; responseHeaders.Vary = 'Accept-Encoding'; }
  res.writeHead(200, responseHeaders);
  await send(res, body, cut);
  record('asset', {file: req.url, compressed, corrupt, cut});
}
const server = createServer((req, res) => serve(req, res).catch(err => { errors.push(err); res.destroy(); }));
server.on('upgrade', (req, socket) => {
  // This request is only made once the real verifier has finished starting.
  if (req.url === '/browser-relay') { relays++; record('ready'); }
  else errors.push(Error('Unexpected upgrade'));
  socket.destroy();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
  const timeout = rate ? 600000 : 60000;
  browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH, headless:true, timeout,
    args:['--disable-background-networking', '--disable-component-update', '--no-first-run']});
  const open = async (context) => {
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error));
    page.on('worker', worker => record('worker', {file:new URL(worker.url()).pathname}));
    await page.goto('http://127.0.0.1:' + server.address().port + '/browser/#ticket=synthetic', {timeout});
    assert.equal(await page.evaluate(() => window.crossOriginIsolated), true);
    return page;
  };
  const waitForResult = async (page, expected) => {
    const deadline = performance.now() + timeout;
    while (relays < expected && performance.now() < deadline && !errors.length) {
      if (await page.locator('#retry-load').isVisible()) break;
      await delay(100);
    }
    assert.deepEqual(errors, []);
    assert.equal(relays, expected, await page.locator('#error').textContent());
    assert.equal(await page.locator('#title').textContent(), 'Synthetic test');
  };
  const context = await browser.newContext();
  const page = await open(context);
  await waitForResult(page, 1);
  assert.equal(counts.get(base + 'tlsn_wasm.js'), 2, 'one failed loader and one successful retry');
  for (const [i] of parts.entries()) assert.equal(counts.get(base + i + '.wasm'), (i === 1 || i === 5) ? 2 : 1, 'part ' + i);
  const total = sent;
  await page.close();
  phase = 'warm';
  await waitForResult(await open(context), 2);
  assert.equal(sent - total, (await readFile(join(root, 'dist/index.html'))).length, 'only the uncached HTML should transfer');
  await context.close();
  if (!rate) {
    phase = 'manual'; counts.clear();
    const retry = await open(await browser.newContext());
    await retry.locator('#retry-load').waitFor({state:'visible',timeout});
    assert.equal(counts.get(base + '3.wasm'), 4);
    assert.equal(relays, 2);
    await retry.locator('#retry-load').click();
    await waitForResult(retry, 3);
    assert.equal(counts.get(base + '3.wasm'), 5);
    for (const i of [0,1,2]) assert.equal(counts.get(base + i + '.wasm'), 1);
  }
  assert.equal(ticketChecks, rate ? 2 : 4);
  assert.deepEqual(errors, []);
  record('passed', { version, rate, latency, relays, ticketChecks });
} finally {
  await browser?.close(); server.closeAllConnections(); server.close();
}
