// Offline support. The app's own files are fetched fresh on every launch and the saved copy is
// only used when the network is missing or slow, so a new version shows up straight away.
const CACHE = 'lifetracker-shell';
const ART = 'lifetracker-art';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'];
const SLOW_MS = 3500;

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'no-cache' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== ART).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  if (url.hostname === 'cards.scryfall.io') { // card art backgrounds: keep a copy so they still show offline
    e.respondWith(caches.open(ART).then(async cache => {
      const hit = await cache.match(e.request);
      if (hit) return hit;
      const res = await fetch(e.request);
      cache.put(e.request, res.clone());
      return res;
    }));
    return;
  }
  if (url.origin !== location.origin) return;
  if (url.searchParams.has('check')) return; // the app's own update check must always reach the network
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const key = url.origin + url.pathname;
    const network = fetch(key, { cache: 'no-cache' }).then(res => { if (res.ok) cache.put(key, res.clone()); return res; });
    const cached = await cache.match(key);
    if (!cached) return network;
    const slow = new Promise(resolve => setTimeout(() => resolve(null), SLOW_MS));
    return (await Promise.race([network.catch(() => null), slow])) || cached;
  })());
});
