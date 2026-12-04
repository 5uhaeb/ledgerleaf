
const shell = 'ledgerleaf-a796671286a4';
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(shell).then(cache => cache.addAll(["/index.html","/assets/index-CKFtPv6y.css","/assets/validation-B8evXIJm.js","/assets/index-Dv06d0GT.js","/assets/pdf-CE_K4jFx.js","/assets/pdf.worker.min-Daeq-ThV.js","/assets/pdf.worker.min-wgc6bjNh.mjs","/assets/parser.worker-D5I0tJDk.js"])).then(() => self.skipWaiting()));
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
});