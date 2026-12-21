// Stage only public launcher files and the matching, complete browser build.
import { access, cp, readdir, rm, mkdtemp, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const dist = join(import.meta.dirname, 'dist');
const source = process.argv[2] === '--managed' ? resolve(process.argv[3]) : root;
const browser = join(source, 'packages/browser/dist');
const launch = join(root, 'servers/verifier/src');
const wasm = join(browser, 'tlsn-wasm');
const versions = (await readdir(wasm, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory() && /^[a-f0-9]{16}$/.test(entry.name))
  .map((entry) => entry.name);
if (versions.length !== 1) throw Error('Expected exactly one versioned browser Wasm bundle');
const [version] = versions;
const assets = [
  [join(launch, 'challenge.html'), 'challenge.html'],
  [join(launch, 'launcher.js'), 'challenge/launcher.js'],
  [join(source, 'packages/browser/src/style.css'), 'challenge/style.css'],
  ...['index.html', 'THIRD_PARTY_NOTICES.txt', 'assets'].map((file) => [
    join(browser, file), 'browser/' + file,
  ]),
];
const files = await readdir(join(wasm, version));
if (files.includes('tlsn_wasm_bg.wasm')) {
  // A previous build still needs its own API and unversioned aliases. Never
  // pair an old worker with the new, incompatible, prover-only exports.
  for (const file of ['tlsn_wasm_bg.wasm', 'tlsn_wasm.js', 'snippets']) {
    assets.push([join(wasm, version, file), 'browser/tlsn-wasm/' + version + '/' + file]);
    assets.push([join(wasm, version, file), 'browser/tlsn-wasm/' + file]);
  }
} else {
  const count = files.filter(name => /^\d+\.wasm$/.test(name)).length;
  if (!count) throw Error('Missing browser Wasm parts');
  for (const file of ['tlsn_wasm.js', ...Array.from({length: count}, (_, i) => i + '.wasm')]) {
    for (const suffix of ['', '.br', '.gz']) {
      const path = join('tlsn-wasm', version, file + suffix);
      assets.push([join(browser, path), join('browser', path)]);
    }
  }
}
await Promise.all(assets.map(([file]) => access(file)));
// An older tab can still request immutable chunks after a new build ships.
// Carry forward only hashed assets, never unversioned files or aliases.
const stage = await mkdtemp(join(import.meta.dirname, '.dist-'));
try {
  for (const name of ['assets', 'tlsn-wasm']) {
    const prior = join(dist, 'browser', name);
    const entries = await readdir(prior, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries) {
      if (name === 'assets'
        ? entry.isFile() && /^[\w.-]+-[\w-]+\.(?:js|css)(?:\.br|\.gz)?$/.test(entry.name)
        : entry.isDirectory() && /^[a-f0-9]{16}$/.test(entry.name)) {
        await cp(join(prior, entry.name), join(stage, 'browser', name, entry.name), { recursive: true });
      }
    }
  }
  for (const [file, name] of assets) await cp(file, join(stage, name), { recursive: true });
  await rm(dist, { recursive: true, force: true });
  await rename(stage, dist);
} finally {
  await rm(stage, { recursive: true, force: true });
}
