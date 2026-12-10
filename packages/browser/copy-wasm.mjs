import { cpSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
const root = resolve(import.meta.dirname, '../..');
const source = join(root, 'vendor/tlsn/crates/wasm/pkg');
const dest = join(import.meta.dirname, 'public/tlsn-wasm');
rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
cpSync(source, dest, { recursive: true });
function visit(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) visit(file);
    else if (entry.name === 'spawn.js') {
      const text = readFileSync(file, 'utf8');
      writeFileSync(
        file,
        text.replace(/import\(['"]\.\.\/\.\.\/\.\.['"]\)/g, "import('../../../tlsn_wasm.js')"),
      );
    }
  }
}
visit(join(dest, 'snippets'));
// Keep attribution with every distributable browser build.
const publicRoot = join(import.meta.dirname, 'public');
const notices = [readFileSync(join(root, 'NOTICE.md'), 'utf8'), readFileSync(join(root, 'LICENSE'), 'utf8'), readFileSync(join(root, 'LICENSES/Apache-2.0.txt'), 'utf8')];
for (const [name, filename] of [['comlink', 'LICENSE'], ['tough-cookie', 'LICENSE']])
  notices.push(name + '\n' + readFileSync(join(root, 'node_modules', name, filename), 'utf8'));
writeFileSync(join(publicRoot, 'THIRD_PARTY_NOTICES.txt'), notices.join('\n\n'));
