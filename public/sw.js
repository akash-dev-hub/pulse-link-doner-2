const CACHE_NAME = 'pulseline-offline-v1';
const OFFLINE_URL = '/offline.html';
const PRECACHE_ASSETS = [
  OFFLINE_URL,
  '/manifest.json',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/pwa-maskable-512x512.png',
  '/apple-touch-icon.png',
  '/favicon.ico',
];

const PUBLIC_ASSET_SET = new Set(PRECACHE_ASSETS);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_ASSETS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((oldKey) => caches.delete(oldKey)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

function offlinePageFallbackResponse() {
  return caches.match(OFFLINE_URL).then(
    (cached) =>
      cached ||
      new Response(
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline — PulseLine</title></head><body style="font-family:sans-serif;padding:24px;text-align:center"><h1>You are offline</h1><p>Reconnect to the internet and reload PulseLine.</p></body></html>',
        {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        },
      ),
  );
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Never intercept or cache cross-origin traffic (Firestore, Firebase Auth, Google APIs, map tiles, etc.)
  if (url.origin !== self.location.origin) {
    return;
  }

  // Never cache API endpoints, Firebase auth handlers, or the service worker script itself
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/__/') ||
    url.pathname === '/sw.js'
  ) {
    return;
  }

  // Never cache URLs carrying auth/session query parameters
  if (
    url.searchParams.has('token') ||
    url.searchParams.has('code') ||
    url.searchParams.has('oobCode') ||
    url.searchParams.has('apiKey')
  ) {
    return;
  }

  // Navigation requests: always hit network (never cache potentially authenticated HTML), show /offline.html when offline
  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).catch(() => offlinePageFallbackResponse()));
    return;
  }

  // Only serve/cache the non-sensitive public PWA manifest, icons, and offline shell page
  if (PUBLIC_ASSET_SET.has(url.pathname)) {
    if (url.pathname === '/manifest.json') {
      event.respondWith(
        fetch(request)
          .then((response) => {
            if (response && response.ok && response.type === 'basic') {
              const copy = response.clone();
              void caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
            }
            return response;
          })
          .catch(() => caches.match(request)),
      );
      return;
    }

    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((response) => {
          if (response && response.ok && response.type === 'basic') {
            const copy = response.clone();
            void caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        });
      }),
    );
  }
});
