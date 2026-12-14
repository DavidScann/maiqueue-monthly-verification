import { defineConfig } from 'vite';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';

// Vitest runs on clean checkouts before the first Rust build.
const manifest = process.env.VITEST ? null : JSON.parse(
  readFileSync(resolve(import.meta.dirname, '.wasm-manifest.json'), 'utf8'),
);
export default defineConfig({
  plugins: [{
    name: 'keep-verifier-module-native',
    transformIndexHtml: {
      order: 'post',
      handler: html => html.replace('<script type="module"', '<script data-cfasync="false" type="module"'),
    },
  }, {
    name: 'precompress-browser-assets',
    apply: 'build',
    writeBundle(options, bundle) {
      for (const name of Object.keys(bundle)) {
        if (!/^assets\/[^/]+\.(?:js|css)$/.test(name)) continue;
        const path = resolve(options.dir!, name);
        const data = readFileSync(path);
        writeFileSync(path + '.br', brotliCompressSync(data));
        writeFileSync(path + '.gz', gzipSync(data, { level: 9 }));
      }
    },
  }],
  define: { __TLSN_WASM__: JSON.stringify(manifest) },
  // Only the production proof worker needs this lookup. Keep the full PSL
  // for tests as an independent reference, and for all other applications.
  resolve: process.env.VITEST ? {} : {
    alias: [{find: /^tldts$/, replacement: resolve(import.meta.dirname, 'src/cookie-domain.ts')}],
  },
  base: '/browser/',
  worker: { format: 'es' },
  build: { assetsInlineLimit: 0 },
  server: {
    port: 5187,
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
    proxy: {
      '/challenge': 'http://127.0.0.1:7048',
      '/session': { target: 'ws://127.0.0.1:7048', ws: true },
      '/verifier': { target: 'ws://127.0.0.1:7048', ws: true },
      '/browser-relay': { target: 'ws://127.0.0.1:7048', ws: true },
    },
  },
});
