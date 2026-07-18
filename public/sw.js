// Kairo PWA shell. Bump CACHE_VERSION whenever a shipped static asset changes.
const CACHE_PREFIX = 'kairo-pwa-';
const CACHE_VERSION = 'shell-v6';
const CACHE_NAME = `${CACHE_PREFIX}${CACHE_VERSION}`;
const INDEX_URL = new URL('./index.html', self.registration.scope).href;
const CORE_ASSETS = [
  './',
  './index.html',
  './app.js',
  './web-auth.js',
  './web-config.json',
  './vendor/supabase.js',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
  './assets/kairo-avatar-masculine.png',
  './assets/kairo-avatar-masculine-body.png',
  './assets/kairo-avatar-masculine-head.png',
  './assets/kairo-avatar-feminine.png',
  './assets/kairo-avatar-feminine-body.png',
  './assets/kairo-avatar-feminine-head.png',
  './assets/kairo-tutor-david.png',
  './assets/kairo-tutor-eva.png',
];

function isOAuthNavigation(url) {
  return ['code', 'error', 'error_description'].some(key => url.searchParams.has(key));
}

function canCache(response) {
  return response?.ok && response.type === 'basic';
}

async function networkFirstNavigation(request, url) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    // Cache under the page's own URL. Aliasing every navigation to INDEX_URL
    // would let one HTML page (e.g. landing.html) shadow the app shell offline.
    if (!isOAuthNavigation(url) && canCache(response)) {
      await cache.put(request, response.clone());
    }
    return response;
  } catch {
    return (await cache.match(request))
      || (await cache.match(INDEX_URL))
      || Response.error();
  }
}

async function staleWhileRevalidate(event, request, url) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  const refresh = fetch(request).then(async response => {
    if (!isOAuthNavigation(url) && canCache(response)) {
      await cache.put(request, response.clone());
    }
    return response;
  });
  if (cached) {
    event.waitUntil(refresh.catch(() => {}));
    return cached;
  }
  try {
    return await refresh;
  } catch {
    return Response.error();
  }
}

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(CORE_ASSETS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys
          .filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map(key => caches.delete(key)),
      ))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === 'navigate') {
    event.respondWith(networkFirstNavigation(request, url));
    return;
  }
  event.respondWith(staleWhileRevalidate(event, request, url));
});
