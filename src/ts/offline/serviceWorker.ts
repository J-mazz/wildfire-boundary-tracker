import {
  DATA_CACHE,
  DATA_NETWORK_WAIT_MS,
  MAX_DATA_ENTRIES,
  OFFLINE_HEADER,
  PRECACHE_PATHS,
  SHELL_CACHE,
  offlineCacheKey,
  offlineRoute
} from './offlinePolicy';

/* Minimal worker types, so this file type-checks beside the DOM library. */
interface ExtendableEventLike extends Event {
  waitUntil(promise: Promise<unknown>): void;
}
interface FetchEventLike extends ExtendableEventLike {
  request: Request;
  respondWith(response: Promise<Response>): void;
}
interface WorkerScope {
  location: Location;
  addEventListener(type: 'install' | 'activate', listener: (event: ExtendableEventLike) => void): void;
  addEventListener(type: 'fetch', listener: (event: FetchEventLike) => void): void;
  skipWaiting(): Promise<void>;
  clients: { claim(): Promise<void> };
}

const scope = globalThis as unknown as WorkerScope;
const CURRENT = new Set([SHELL_CACHE, DATA_CACHE]);

/** Rebuilds a response so it can be stored and replayed even if it arrived via a redirect. */
async function storable(response: Response): Promise<Response> {
  return new Response(await response.blob(), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  });
}

function offlineCopy(cached: Response): Response {
  const headers = new Headers(cached.headers);
  headers.set(OFFLINE_HEADER, '1');
  return new Response(cached.body, { status: cached.status, statusText: cached.statusText, headers });
}

async function trim(cache: Cache): Promise<void> {
  const keys = await cache.keys();
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_DATA_ENTRIES))) await cache.delete(key);
}

/** `response` must be a copy nobody else reads; the page gets the original. */
async function save(cacheName: string, key: string, response: Response): Promise<void> {
  if (!response.ok) return;
  const cache = await caches.open(cacheName);
  await cache.put(key, await storable(response));
  if (cacheName === DATA_CACHE) await trim(cache);
}

function waitFor(ms: number): Promise<null> {
  return new Promise((resolve) => setTimeout(() => resolve(null), ms));
}

async function networkFirst(event: FetchEventLike, cacheName: string, key: string, waitMs: number | null): Promise<Response> {
  const network = fetch(event.request);
  // Registered first and synchronously, so the copy is taken before the page reads the body.
  event.waitUntil(network.then((response) => save(cacheName, key, response.clone())).catch(() => undefined));
  const cached = caches.open(cacheName).then((cache) => cache.match(key));
  try {
    const first = waitMs === null ? await network : await Promise.race([network, waitFor(waitMs)]);
    if (first) return first;
    const saved = await cached;
    return saved ? offlineCopy(saved) : await network;
  } catch (error) {
    const saved = await cached;
    if (saved) return offlineCopy(saved);
    throw error;
  }
}

scope.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL_CACHE).then((cache) => Promise.all(
    PRECACHE_PATHS.map((path) => cache.add(path).catch(() => undefined))
  )).then(() => scope.skipWaiting()));
});

scope.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((names) => Promise.all(names.filter((name) => name.startsWith('wbt-') && !CURRENT.has(name))
      .map((name) => caches.delete(name))))
    .then(() => scope.clients.claim()));
});

scope.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  const route = offlineRoute(url, scope.location.origin, event.request.method, event.request.mode);
  if (route === 'bypass') return;
  const key = offlineCacheKey(url, event.request.mode);
  event.respondWith(route === 'shell'
    ? networkFirst(event, SHELL_CACHE, key, null)
    : networkFirst(event, DATA_CACHE, key, DATA_NETWORK_WAIT_MS));
});
