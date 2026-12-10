import { defineConfig } from 'vite';
export default defineConfig({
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
