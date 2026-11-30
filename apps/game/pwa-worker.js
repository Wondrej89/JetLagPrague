/* global self, caches, URL, Request, Response, fetch */

const build = /* @pwa-config */ null;
const scope = new URL(self.registration.scope);
const prefix = `jetlag-game:${scope.pathname}:`;
const version = prefix + build.version;
const offline = new URL('pwa/offline.html', scope).href;
const assets = new Set(build.assets.map(file => new URL(file, scope).href));

self.addEventListener('install', event => {
  event.waitUntil(caches.open(version).then(cache =>
    cache.addAll([offline, ...assets].map(url => new Request(url, { cache: 'reload', credentials: 'omit' }))),
  ));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys =>
    Promise.all(keys.filter(key => key.startsWith(prefix) && key !== version).map(key => caches.delete(key))),
  ));
});

self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== scope.origin ||
      request.headers.has('Authorization') || request.headers.has('Range')) return;
  if (request.mode === 'navigate' &&
      (url.pathname === scope.pathname || url.pathname === scope.pathname + 'index.html')) {
    event.respondWith(fetch(request, { cache: 'no-cache' }).catch(async () =>
      (await (await caches.open(version)).match(offline)) ?? Response.error(),
    ));
  } else if (assets.has(url.href)) {
    event.respondWith(caches.open(version).then(async cache => (await cache.match(url.href)) ?? fetch(request)));
  }
});
