// App-shell cache for offline use. Holiday-data requests (jsDelivr CDN) are
// left untouched here — holidays.js already handles its own localStorage
// cache + TTL + stale fallback.
//
// Network-first, cache-fallback: always try the network so a deployed update
// is visible on the very next load, and only fall back to the cached shell
// when offline. (A stale-while-revalidate strategy was tried first but meant
// every update needed two page loads to show up — network-first avoids that.)
const CACHE_NAME = 'cal-shell-v62';
const SHELL_FILES = [
  './',
  './index.html',
  './guide.html',
  './guide.js',
  './cli.html',
  './cli-approval.js',
  './cli.css',
  './admin.html',
  './admin.js',
  './admin.css',
  './analytics.js',
  './analytics.html',
  './analytics-report.js',
  './analytics-report.css',
  './market.html',
  './market.js',
  './market-discovery.js',
  './watchlist.js',
  './account-password.js',
  './market-data.js',
  './market.css',
  './styles.css',
  './app.js',
  './currency.js',
  './i18n.js',
  './region-clock.js',
  './calendar.js',
  './workday.js',
  './holidays.js',
  './data/holidays-us.json',
  './data/holidays-sg.json',
  './data/holidays-jp.json',
  './data/holidays-gb.json',
  './data/holidays-fr.json',
  './data/holidays-za.json',
  './data/holidays-in.json',
  './data/holidays-br.json',
  './data/holidays-au.json',
  './data/holidays-sa.json',
  './bridge-plan.js',
  './lunar-adapter.js',
  './almanac-info.js',
  './data/yiji-overrides.js',
  './vendor/lunar.js',
  './manifest.json',
  './icon.svg',
  './icon-192.png',
  './icon-512.png',
  './sw-register.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_FILES))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin || /\/api(?:\/|$)/.test(url.pathname) || url.pathname.endsWith('/account-config.json')) return;

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok && !/private|no-store/i.test(res.headers.get('Cache-Control') || '')) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});
