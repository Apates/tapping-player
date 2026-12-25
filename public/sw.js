// Pages come from the network when possible, so updates arrive; everything else has a hashed name and is cached for good.
// The build replaces the version, so each release gets its own cache.
const PREFIX = 'tapping-player-';
const CACHE = `${PREFIX}__VERSION__`;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const fresh = (url) => new Request(url, { cache: 'reload' });
    const files = await (await fetch(fresh('./precache.json'))).json();
    await (await caches.open(CACHE)).addAll(['./', ...files].map(fresh));
  })());
});
// Runs once no page uses the previous release any more, so its files can go.
// Other projects share this origin on GitHub Pages; leave their caches alone.
self.addEventListener('activate', (event) => event.waitUntil((async () => {
  for (const name of await caches.keys()) if (name.startsWith(PREFIX) && name !== CACHE) await caches.delete(name);
  await self.clients.claim();
})()));
// Stem separation uses several threads, which browsers only allow on pages isolated by these headers.
const isolate = (response) => {
  const headers = new Headers(response.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
};
self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || !request.url.startsWith(self.registration.scope)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const page = request.mode === 'navigate';
    const hit = await cache.match(page ? './' : request);
    if (hit && !page) return isolate(hit);
    try {
      const response = await fetch(request);
      if (response.ok) event.waitUntil(cache.put(page ? './' : request, response.clone()));
      return isolate(response);
    } catch (error) {
      if (hit) return isolate(hit);
      throw error;
    }
  })());
});
