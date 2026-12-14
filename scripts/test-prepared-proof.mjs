// Local, synthetic cost experiment. No production tickets, accounts or application servers.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { constants, createZstdCompress, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { WebSocketServer } from 'ws';
import { setupStreamSizes } from './setup-stream-sizes.mjs';

const slow = process.argv.includes('--slow');
const serial = process.argv.includes('--serial');
const sizes = process.argv.includes('--sizes');
const zstd = process.argv.includes('--zstd');
const singleCore = process.argv.includes('--single-core');
const original = process.argv.includes('--original');
const v3 = process.argv.includes('--v3');
if (original && v3) throw Error('--original and --v3 are mutually exclusive');
const profile = original ? 'Latency' : v3 ? 'CompactV3' : 'CompactV2';
const game = process.argv.includes('--chunithm') ? 'chunithm' : 'maimai';
const roles = ['account', 'rating', 'record'];
const root = resolve(import.meta.dirname, '..');
const read = (path) => readFileSync(resolve(root, path));
const { version, parts } = JSON.parse(read('packages/browser/.wasm-manifest.json'));
const wasm = 'packages/browser/public/tlsn-wasm/' + version + '/';
const worker = await build({
  entryPoints: [resolve(import.meta.dirname, 'prepared-proof.worker.mjs')],
  bundle: true,
  define: {
    __FIXTURE_PROFILE__: JSON.stringify(profile),
    __FIXTURE_SERIAL__: JSON.stringify(serial),
    __FIXTURE_SINGLE_CORE__: JSON.stringify(singleCore),
  },
  external: ['/tlsn_wasm.js'],
  format: 'esm',
  write: false,
});
const assets = new Map([
  ['/', ['text/html', '<!doctype html><link rel="icon" href="data:,">']],
  ['/worker.js', ['text/javascript', worker.outputFiles[0].contents]],
  ['/tlsn_wasm.js', ['text/javascript', read(wasm + 'tlsn_wasm.js')]],
  [
    '/module.wasm',
    [
      'application/wasm',
      Buffer.concat(
        parts.map(({ integrity }, i) => {
          const data = read(wasm + i + '.wasm');
          assert.equal('sha256-' + createHash('sha256').update(data).digest('base64'), integrity);
          return data;
        }),
      ),
    ],
  ],
  [
    '/ca.der',
    [
      'application/octet-stream',
      read('vendor/tlsn/crates/server-fixture/certs/src/tls/root_ca_cert.der'),
    ],
  ],
]);
const buildLog = execFileSync(
  'cargo',
  [
    'test',
    '--locked',
    '--offline',
    '--no-run',
    '--manifest-path',
    'servers/Cargo.toml',
    '--bin',
    'tlsn-verifier-server',
    '--message-format=json',
  ],
  {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 8 << 20,
    env: { ...process.env, CARGO_PROFILE_TEST_OPT_LEVEL: '2', CARGO_PROFILE_TEST_DEBUG: '0' },
  },
);
const binary = buildLog
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line))
  .find((a) => a.executable && a.profile.test).executable;
const children = [],
  peers = {},
  results = {},
  routes = new Map();
const report = (data) => console.log(JSON.stringify({ ...data, profile, serial, singleCore }));

const streams = new Map();
// Compare compression on already verified synthetic payloads. The one-shot
// size is optimistic because a real TLS exchange requires multiple turns.
// Never use this capture in the application or with real accounts.
const samples = new Map();
async function compressionStats(parts) {
  const params = { [constants.ZSTD_c_compressionLevel]: 3 };
  const source = Buffer.concat(parts);
  const whole = zstdCompressSync(source, { params });
  assert.ok(zstdDecompressSync(whole).equals(source));
  const stream = createZstdCompress({ params, flush: constants.ZSTD_e_flush });
  const chunks = [];
  stream.on('data', (chunk) => chunks.push(chunk));
  const finished = once(stream, 'end');
  for (const part of parts) {
    if (!stream.write(part)) await once(stream, 'drain');
  }
  stream.end();
  await finished;
  const compressed = Buffer.concat(chunks);
  assert.ok(zstdDecompressSync(compressed).equals(source));
  return { raw: source.length, writes: parts.length, whole: whole.length, flushed: compressed.length };
}
async function startPeer(role, i) {
  const child = spawn(
    binary,
    ['tests::mpc_upload::browser::browser_peer', '--ignored', '--exact', '--nocapture'],
    {
      cwd: root,
      env: {
        ...process.env,
        TLSN_FIXTURE_ROLE: String(i),
        TLSN_FIXTURE_GAME: game,
        TLSN_FIXTURE_PROFILE: profile,
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );
  children.push(child);
  const ready = Promise.withResolvers();
  results[role] = new Promise((resolve) => {
    let output;
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (!line.startsWith('{')) return;
      const data = JSON.parse(line);
      if (data.peer) ready.resolve(data);
      if (data.verified) output = data;
    });
    child.on('error', ready.reject);
    child.on('close', (code) => {
      ready.reject(Error('Peer exited before startup'));
      resolve(code === 0 ? output : null);
    });
  });
  peers[role] = await ready.promise;
  for (const side of ['peer', 'origin']) routes.set('/' + side + '/' + role, peers[role][side]);
}

// A shared rate per direction plus propagation latency. Gaps block both
// directions, including queued traffic. This models stalls on an open socket.
const available = { up: 0, down: 0 };
const bytes = { setup: { up: 0, down: 0 }, online: { up: 0, down: 0 } };
let started,
  session,
  previous,
  binding,
  checked = 0;
const gaps = [
  [45, 53],
  [150, 162],
  [265, 275],
];
const rate = 50_000;
const proofLimit = 600_000;
const ticketLimit = 1_800_000;
const deadline = Promise.withResolvers();
let proofTimer, timedUpload = 0;
function startProof() {
  clearTimeout(proofTimer);
  timedUpload = 0;
  if (checked === roles.length) return;
  proofTimer = setTimeout(() => deadline.reject(Error('Fixture proof deadline exceeded')),
    Math.min(proofLimit, ticketLimit - (performance.now() - started)));
}
function forward(setupBytes, direction, data, before, deliver) {
  const active = started !== undefined;
  bytes.setup[direction] += setupBytes;
  bytes.online[direction] += data.length - setupBytes;
  if (!active || !slow) {
    deliver();
    return Promise.resolve();
  }
  // The bridge buffers writes. Fail as soon as the queued payload alone
  // makes the budget impossible. This is a bound, not an elapsed time.
  if (direction === 'up' && (timedUpload += data.length) > (proofLimit * rate) / 8000) {
    deadline.reject(Error('Queued upload exceeds 3.75 MB per proof at 50 kbps'));
    return before;
  }
  const at = Math.max(performance.now(), available[direction]);
  let end = at + (8000 * data.length) / rate;
  for (const [a, b] of gaps) {
    const left = started + a * 1000,
      right = started + b * 1000;
    if (end > left && at < right) end += right - Math.max(left, at);
  }
  available[direction] = end;
  // Preserve FIFO order even if adjacent timers expire on the same tick.
  const wait = delay(Math.ceil(end + 400 - performance.now()), undefined, { ref: false });
  return Promise.all([before, wait]).then(deliver);
}
const http = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.headers.host !== '127.0.0.1:' + http.address().port) {
    res.writeHead(403).end();
    return;
  }
  if (req.method === 'POST' && req.headers.origin === origin) {
    if (!session && req.url === '/begin') {
      session = randomUUID();
      started = previous = performance.now();
      startProof();
      report({ event: 'begin', game, slow, version, setup: bytes.setup });
      res.end(
        JSON.stringify({
          session,
          cookie: peers.account.cookie,
          paths: Object.fromEntries(roles.map((r) => [r, peers[r].path])),
        }),
      );
      return;
    }
    const role = roles[checked];
    if (session && role && req.url === '/check/' + role) {
      let expected = '';
      for await (const block of req) expected += block.toString();
      const out = await results[role];
      if (
        !out?.verified ||
        out.session !== session ||
        out.binding !== expected ||
        (binding && binding !== expected)
      ) {
        res.writeHead(400).end();
        return;
      }
      binding = expected;
      const now = performance.now();
      if (now - previous > proofLimit || now - started > ticketLimit) {
        res.writeHead(408).end();
        return;
      }
      const proofMs = Math.round(now - previous);
      report({
        event: 'accepted',
        role,
        proofMs,
        elapsedMs: Math.round(now - started),
        online: bytes.online,
      });
      previous = now;
      checked++;
      startProof();
      res.writeHead(204).end();
      return;
    }
  }
  const asset = assets.get(req.url);
  if (!asset) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, {
    'Content-Type': asset[0],
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
  });
  res.end(asset[1]);
});
const sockets = new WebSocketServer({ server: http, perMessageDeflate: false });
const online = new Set();
let origin, browser;
sockets.on('connection', (ws, req) => {
  const port = routes.get(req.url);
  if (!port || req.headers.origin !== origin || (req.url.startsWith('/origin/') && !session))
    return ws.close();
  routes.delete(req.url);
  const [, side, role] = req.url.split('/');
  if (serial) {
    assert.ok(session);
    assert.equal(role, roles[checked]);
  }
  if (side === 'origin') online.add(role);
  // For advance preparation keep the historical /begin cutoff. In serial
  // mode each origin opens immediately after the corresponding setup.
  const inSetup = () => serial ? !online.has(role) : !session;
  const counter = side === 'peer' && setupStreamSizes();
  const sample = zstd && side === 'peer' && [];
  if (sample) samples.set(role, sample);
  if (counter) streams.set(role, counter);
  const tcp = connect(port, '127.0.0.1');
  tcp.setNoDelay(true);
  let upload = Promise.resolve(),
    download = Promise.resolve();
  ws.on('message', (data) => {
    const setupBytes = counter ? counter.add(data, inSetup()) : 0;
    if (sample) sample.push(data);
    upload = forward(setupBytes, 'up', data, upload, () => tcp.write(data));
  });
  tcp.on('data', (data) => {
    download = forward(inSetup() ? data.length : 0, 'down', data, download, () => ws.send(data));
  });
  tcp.on('error', () => ws.close());
  ws.on('error', () => tcp.destroy());
  tcp.on('close', () => download.then(() => ws.close()));
  ws.on('close', () => upload.then(() => tcp.end()));
});
try {
  await Promise.all(roles.map(startPeer));
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  origin = 'http://127.0.0.1:' + http.address().port;
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    headless: true,
    timeout: 120000,
    args: ['--disable-background-networking', '--disable-component-update', '--no-first-run'],
  });
  const page = await browser.newPage();
  page.on('console', (m) => console.log(m.text()));
  await page.goto(origin + '/');
  const run = page.evaluate(
    (game) =>
      new Promise((resolve, reject) => {
        const worker = new Worker('/worker.js', { type: 'module', name: game });
        const timeout = setTimeout(() => reject(Error('Fixture stalled')), 2400000);
        worker.onerror = (e) => reject(Error(e.message));
        worker.onmessage = ({ data }) => {
          console.log(JSON.stringify(data));
          if (data.event === 'done') {
            clearTimeout(timeout);
            resolve();
          }
          if (data.event === 'error') reject(Error(data.message));
        };
      }),
    game,
  );
  await Promise.race([run, deadline.promise]);
  assert.equal(checked, 3);
  const elapsedMs = Math.round(performance.now() - started);
  if (sizes) {
    assert.equal(streams.size, roles.length);
    let total = 0;
    for (const [role, counter] of streams) {
      const stats = counter.summary();
      assert.equal(stats.partial, false, 'incomplete setup frame for ' + role);
      report({ event: 'setupStreams', role, ...stats });
      total += stats.total;
    }
    assert.equal(total, bytes.setup.up);
  }
  if (zstd) {
    assert.equal(samples.size, roles.length);
    for (const [role, parts] of samples) {
      report({ event: 'zstd', role, ...(await compressionStats(parts)) });
    }
    samples.clear();
  }
  report({
    event: 'passed',
    game,
    slow,
    version,
    bytes,
    elapsedMs,
  });
} finally {
  clearTimeout(proofTimer);
  for (const child of children) child.kill();
  await browser?.close();
  for (const ws of sockets.clients) ws.terminate();
  sockets.close();
  http.close();
}
