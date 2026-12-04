import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const root = fileURLToPath(new URL('.', import.meta.url));
const target = process.env.VITE_PROXY_TARGET ?? 'http://127.0.0.1:4310';
export default defineConfig({
  worker: { format: 'es' },
  build: { rollupOptions: { output: {
    manualChunks(id) { if (id.includes('/node_modules/') && /\/zod\//.test(id)) return 'validation'; },
  } } },
  root, plugins: [react(), {
    name: 'offline-shell',
    generateBundle(_, assets) {
      const files = Object.keys(assets).filter((file) => !file.endsWith('.map')).map((file) => '/' + file);
      const version = createHash('sha256').update(files.join(',')).digest('hex').slice(0, 12);
      this.emitFile({ type: 'asset', fileName: 'sw.js', source: `
const shell = 'ledgerleaf-${version}';
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(shell).then(cache => cache.addAll(${JSON.stringify(['/index.html', ...files])})).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith('ledgerleaf-') && key !== shell)
    .map(key => caches.delete(key)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/') || url.pathname === '/sw.js') return;
  if (event.request.mode === 'navigate') event.respondWith(fetch(event.request).catch(() => caches.match('/index.html')));
  else event.respondWith(caches.match(event.request).then(response => response || fetch(event.request)));
});` });
    },
  }],
  server: { host: 'localhost', port: 4173, strictPort: true, proxy: { '/api': target, '/healthz': target, '/readyz': target } },
  preview: { host: 'localhost', port: 4173, strictPort: true, proxy: { '/api': target, '/healthz': target, '/readyz': target } },
});
