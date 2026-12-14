// Verify the module, loader, part boundaries and both compressed variants.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';

const root = process.argv[2];
assert(root, 'Pass the generated packages/browser directory');
const { version, parts } = JSON.parse(readFileSync(join(root, '.wasm-manifest.json'), 'utf8'));
assert.equal(version, 'cb7b69087a5bce56');
assert.equal(parts.length, 16);
function read(name) {
  const path = join(root, 'public/tlsn-wasm', version, name);
  const raw = readFileSync(path);
  assert(brotliDecompressSync(readFileSync(path + '.br')).equals(raw), name + '.br');
  assert(gunzipSync(readFileSync(path + '.gz')).equals(raw), name + '.gz');
  return raw;
}
const sha = bytes => createHash('sha256').update(bytes);
const bytes = Buffer.concat(parts.map(({ size, integrity }, i) => {
  const part = read(i + '.wasm');
  assert.equal(part.length, size);
  assert.equal('sha256-' + sha(part).digest('base64'), integrity);
  return part;
}));
const hash = sha(bytes).digest('hex');
assert.equal(hash, '6e6bd0cd9e96f62ba80a2c0ca8aec2c6ce5a75fd4a0ff1aa50d14d5155650d95');
assert.equal(sha(read('tlsn_wasm.js')).update(JSON.stringify(parts)).digest('hex').slice(0, 16), version);
console.log('Verified', version, parts.length, 'parts, SHA-256', hash);
