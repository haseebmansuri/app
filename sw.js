// Service worker: keeps the app itself available offline.
// Songs are stored separately in IndexedDB, so they play offline too.
const CACHE = 'rockscene-v11';
const SHELL = [
  './', 'index.html', 'styles.css', 'manifest.webmanifest',
  'js/app.js', 'js/db.js', 'js/id3.js', 'js/sources.js', 'js/player.js', 'js/icons.js', 'js/spotify.js', 'js/moods.js', 'js/identify.js', 'js/extras.js',
  'icons/icon-192.png', 'icons/maskable-512.png', 'icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Network-first for the app's own files (so you always get the newest version when online);
// the cached copy is used when offline or when the network is too slow. Everything else goes straight to the network.
self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/') || req.headers.has('range')) return;
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const network = fetch(req, { cache: 'no-cache' })
        .then((res) => { if (res.ok) cache.put(req, res.clone()); return res; })
        .catch(() => null);
      const slow = new Promise((r) => setTimeout(() => r(null), 4000));
      const res = await Promise.race([network, slow]);
      if (res) return res;
      const cached = await cache.match(req, { ignoreSearch: true }) || (req.mode === 'navigate' && await cache.match('index.html'));
      if (cached) { e.waitUntil(network); return cached; }
      return (await network) || Response.error();
    })
  );
});
