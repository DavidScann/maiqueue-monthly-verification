import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { build } from 'esbuild';
import { patchWasmSpawn } from './patch-wasm-spawn.mjs';

const root = resolve(import.meta.dirname, '../..');
const source = join(root, 'vendor/tlsn/crates/wasm/pkg');
const publicRoot = join(import.meta.dirname, 'public');
const dest = join(publicRoot, 'tlsn-wasm');
const sha = (input) => createHash('sha256').update(input);
mkdirSync(publicRoot, { recursive: true });
const stage = mkdtempSync(join(import.meta.dirname, '.wasm-'));
try {
  // Optimize in the Node stage so Docker, CI and local builds use the same
  // lockfile-pinned Binaryen. Leave wasm-pack output untouched between builds.
  const optimized = join(stage, 'optimized.wasm');
  execFileSync(process.execPath, [join(root, 'node_modules/binaryen/bin/wasm-opt'),
    '-O2', '--reorder-functions-by-name', '--strip-debug', join(source, 'tlsn_wasm_bg.wasm'), '-o', optimized]);
  const bytes = readFileSync(optimized);
  rmSync(optimized);
  const module = new WebAssembly.Module(bytes);
  const exports = WebAssembly.Module.exports(module).map(({ name }) => name);
  if (exports.includes('verifier_new') || exports.includes('compute_reveal') ||
      !exports.includes('prover_reveal_with_blinder') || !exports.includes('private_https_request'))
    throw Error('Rebuild the browser-only prover with npm run build:browser');

  // The same standalone module handles the main import and all spawned threads.
  // A failed nested import otherwise stays failed in the browser module map.
  const result = await build({
    entryPoints: [join(source, 'tlsn_wasm.js')], bundle: true, minify: true,
    format: 'esm', target: 'es2022', write: false, metafile: true,
    plugins: [{ name: 'web-spawn', setup(build) {
      build.onLoad({ filter: /[/\\]spawn\.js$/ }, ({ path }) => {
        const text = patchWasmSpawn(readFileSync(path, 'utf8'));
        if (text.match(/'\.\/spawn\.js'/g)?.length !== 2) throw Error('Review web-spawn worker URLs');
        // Spawn from the exact module URL that succeeded on this attempt.
        return { contents: text.replaceAll("'./spawn.js'", "import.meta.url"), resolveDir: resolve(path, '..') };
      });
    } }],
  });
  if (result.outputFiles.length !== 1 || Object.values(result.metafile.outputs).some(o => o.imports.length))
    throw Error('The WASM loader must be self-contained');
  const glue = result.outputFiles[0].contents;
  const script = join(stage, 'tlsn_wasm.js');
  writeFileSync(script, glue);
  precompress(script, glue);
  // Validation alone missed an optimizer that capped wasm-bindgen's externref
  // table. Exercise the actual generated initializer before publishing anything.
  globalThis.self = new EventTarget();
  const pkg = await import(pathToFileURL(script).href);
  const instance = await pkg.default({ module_or_path: module });
  if (!(instance.memory.buffer instanceof SharedArrayBuffer)) throw Error('Expected shared Wasm memory');
  const config = {server_name: 'maimaidx-eng.com', mode: 'Mpc',
    max_sent_data: 1024, max_recv_data: 65536, network: 'Latency'};
  const prover = new pkg.Prover(config);
  prover.free();
  assert.equal(pkg.supports_compact_mpc_v2(), true);
  const compact = network => new pkg.Prover({ ...config, max_sent_data: 384, network, max_recv_data_online: 0,
    max_sent_records: 4, max_recv_records_online: 3, defer_decryption_from_start: true });
  compact('CompactV2').free();
  assert.throws(() => new pkg.Prover({ ...config, mode: 'Proxy' }), /require MPC/);
  // Exercise the built URI parser without connecting to any external hosts.
  const empty = { read: async () => null, write() {}, close: async () => {} };
  const request = url => pkg.private_https_request(empty, { url, method: 'GET', headers: {} });
  for (const host of ['maimaidx-eng.com', 'chunithm-net-eng.com', 'lng-tgk-aime-gw.am-all.net'])
    await assert.rejects(request('https://' + host + '/path?q=1'), /Could not establish private TLS/);
  for (const url of ['http://maimaidx-eng.com/', 'https://maimaidx-eng.com:444/',
    'https://user@maimaidx-eng.com/', 'https://maimaidx-eng.com.example.org/', '//maimaidx-eng.com/'])
    await assert.rejects(request(url), /not permitted|private origin/);
  // Verify the actual optimized binary, including when reusing wasm-pack output.
  if (process.env.EXPERIMENTAL_MPC_V3 === '1') compact('CompactV3').free();
  else assert.throws(() => compact('CompactV3'), /unknown variant.*CompactV3/);
  delete globalThis.self;

  // Cache complete HTTP responses so a retry never needs an uncompressed Range
  // request. The worker knows each decoded length and verifies each SHA-256.
  const parts = [];
  // Keep retry costs predictable on a slow link. Code compresses well, but
  // dense circuit data near the end can be almost incompressible.
  const partSize = 296 * 1024;
  const maxRetry = 128 * 1024;
  let transfer = 0;
  for (let at = 0; at < bytes.length;) {
    // Group similar code to help both encodings. Reduce dense parts until
    // either negotiated transfer can be retried within the same byte cap.
    let size = partSize, part, gz, br;
    for (;;) {
      part = bytes.subarray(at, at + size);
      gz = gzipSync(part, { level: 9 });
      if (gz.length <= maxRetry) {
        br = brotliCompressSync(part, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } });
        if (br.length <= maxRetry) break;
      }
      assert(size > 112 * 1024, 'Cannot fit a Wasm part into the retry budget');
      size = Math.max(112 * 1024, size - 16 * 1024);
    }
    const name = join(stage, parts.length + '.wasm');
    writeFileSync(name, part);
    writeFileSync(name + '.gz', gz);
    writeFileSync(name + '.br', br);
    transfer += br.length;
    parts.push({ size: part.length, integrity: 'sha256-' + sha(part).digest('base64') });
    at += part.length;
  }
  const version = sha(glue).update(JSON.stringify(parts)).digest('hex').slice(0, 16);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest);
  renameSync(stage, join(dest, version));
  writeFileSync(join(import.meta.dirname, '.wasm-manifest.json'), JSON.stringify({ version, parts }));
  console.log('Wasm package', version, bytes.length, 'bytes,', transfer, 'Brotli bytes in', parts.length, 'parts');
} finally {
  rmSync(stage, { recursive: true, force: true });
}

function precompress(name, data) {
  const br = brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } });
  writeFileSync(name + '.br', br);
  writeFileSync(name + '.gz', gzipSync(data, { level: 9 }));
  return br.length;
}

// Keep attribution with every distributable browser build.
const notices = [readFileSync(join(root, 'NOTICE.md'), 'utf8'), readFileSync(join(root, 'LICENSE'), 'utf8'), readFileSync(join(root, 'LICENSES/Apache-2.0.txt'), 'utf8')];
for (const [name, filename] of [['comlink', 'LICENSE'], ['tough-cookie', 'LICENSE']])
  notices.push(name + '\n' + readFileSync(join(root, 'node_modules', name, filename), 'utf8'));
writeFileSync(join(publicRoot, 'THIRD_PARTY_NOTICES.txt'), notices.join('\n\n'));
