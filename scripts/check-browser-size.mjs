// Count each cold-load asset once at its negotiated encoding. HTML is uncached.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';

const root = resolve(import.meta.dirname, '../packages/browser');
const read = name => readFileSync(join(root, 'dist', name));
const { version, parts } = JSON.parse(readFileSync(join(root, '.wasm-manifest.json')));
const base = 'tlsn-wasm/' + version + '/';
const html = read('index.html').length;
const totals = { raw: html, brotli: html, gzip: html };
const assets = readdirSync(join(root, 'dist/assets')).filter(name => /\.(js|css)$/.test(name));
assert(assets.some(name => name.startsWith('prover.worker-') && name.endsWith('.js')));
assert(parts.length > 1);
let largestRetry = 0;
function account(path) {
  const raw = read(path), br = read(path + '.br'), gz = read(path + '.gz');
  assert(brotliDecompressSync(br).equals(raw), path + ' Brotli mismatch');
  assert(gunzipSync(gz).equals(raw), path + ' gzip mismatch');
  totals.raw += raw.length;
  totals.brotli += br.length;
  totals.gzip += gz.length;
  if (path.endsWith('.wasm')) largestRetry = Math.max(largestRetry, br.length, gz.length);
  return raw;
}
for (const name of assets) account('assets/' + name);
account(base + 'tlsn_wasm.js');
const moduleBytes = parts.map(({ size, integrity }, index) => {
  const bytes = account(base + index + '.wasm');
  assert.equal(bytes.length, size);
  assert.equal('sha256-' + createHash('sha256').update(bytes).digest('base64'), integrity);
  return bytes;
});
assert(WebAssembly.validate(Buffer.concat(moduleBytes)));
console.log(JSON.stringify({ version, parts: parts.length, largestRetry, ...totals }));
assert(largestRetry <= 128 * 1024, 'Compressed Wasm retry exceeds 128 KiB');
assert(totals.brotli <= 1_500_000, 'Brotli cold load exceeds 1.5 MB');
assert(totals.gzip <= 1_700_000, 'gzip cold load exceeds 1.7 MB');
