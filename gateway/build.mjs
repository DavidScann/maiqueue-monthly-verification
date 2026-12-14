// Stage only public launcher files and the matching, complete browser build.
import { access, cp, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const dist = join(import.meta.dirname, 'dist');
const browser = join(root, 'packages/browser/dist');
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
  [join(root, 'packages/browser/src/style.css'), 'challenge/style.css'],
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
// The prior release is a separate, verified input. Carry only immutable
// browser assets, never its HTML, configuration, scripts outside assets, or links.
const prior = process.env.PREVIOUS_GATEWAY_DIST;
const previous = [];
if (prior) {
  const base = resolve(prior);
  if (base === dist) throw Error('Keep the previous release in a separate directory');
  for (const file of await readdir(base, { recursive: true, withFileTypes: true })) {
    if (file.isSymbolicLink()) throw Error('Unexpected prior symlink');
    if (!file.isFile()) continue;
    const path = join(file.parentPath, file.name);
    const name = path.slice(base.length + 1);
    if (/^browser\/(?:assets\/[\w.-]+-[\w-]+\.(?:js|css)|tlsn-wasm\/[a-f0-9]{16}\/(?:tlsn_wasm\.js|\d+\.wasm))(?:\.br|\.gz)?$/.test(name)) {
      previous.push([path, name]);
    }
  }
  if (!previous.length) throw Error('Missing prior immutable assets');
}
await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
for (const [file, name] of assets) await cp(file, join(dist, name), { recursive: true });

for (const [file, name] of previous) {
  const target = join(dist, name);
  await cp(file, target, { force: false });
  if (!(await readFile(file)).equals(await readFile(target))) throw Error('Immutable asset collision ' + name);
}
