// Offline service worker: routing policy, network-first with saved fallback, and the
// offline marker header, run against fake fetch and Cache Storage.
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const policyFile = path.join(root, 'build', 'tests', 'offline-policy.cjs');
buildSync({ entryPoints: [path.join(root, 'src/ts/offline/offlinePolicy.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: policyFile });
const policy = require(policyFile);
const worker = buildSync({
  entryPoints: [path.join(root, 'src/ts/offline/serviceWorker.ts')],
  bundle: true, platform: 'browser', format: 'iife', write: false
}).outputFiles[0].text;

const origin = 'https://fires.example';
const route = (href, mode = 'cors', method = 'GET') => policy.offlineRoute(new URL(href, origin), origin, method, mode);
assert.equal(route('/map.html?fire=irwin:abc', 'navigate'), 'shell');
assert.equal(route('/map?fire=irwin:abc', 'navigate'), 'shell');
assert.equal(route('/', 'navigate'), 'shell');
assert.equal(route('/client.js'), 'shell');
assert.equal(route('/wasm/wildfire.wasm'), 'shell');
assert.equal(route('/api/firms?fire=irwin:abc&frame=2026-07-25T12:00:00Z&days=3'), 'data');
assert.equal(route('/api/situation?fire=irwin:abc'), 'data');
assert.equal(route('/api/incidents'), 'data');
assert.equal(route('/api/export?fire=irwin:abc&format=geojson&hours=24&layer=outside'), 'data');
assert.equal(route('/api/export?fire=irwin:abc&format=kml&hours=24'), 'bypass', 'downloads are not stored');
assert.equal(route('/api/catalog?fire=irwin:abc'), 'bypass', 'CatalogClient owns catalog staleness');
assert.equal(route('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/1/2/3'), 'bypass');
assert.equal(route('/api/situation?fire=irwin:abc', 'cors', 'POST'), 'bypass');
assert.equal(policy.offlineCacheKey(new URL('/map?fire=irwin:abc', origin), 'navigate'), `${origin}/map.html`);
assert.equal(policy.offlineCacheKey(new URL('/fires.html', origin), 'navigate'), `${origin}/index.html`);

// --------------------------------------------------------------- fake worker environment
class FakeCache {
  constructor() { this.entries = new Map(); }
  async match(key) { const hit = this.entries.get(String(key)); return hit ? hit.clone() : undefined; }
  async put(key, response) { this.entries.set(String(key), response); }
  async add(key) { this.entries.set(new URL(key, origin).href, new Response('asset')); }
  async keys() { return [...this.entries.keys()].map((url) => new Request(url)); }
  async delete(key) { return this.entries.delete(String(key instanceof Request ? key.url : key)); }
}
const stores = new Map();
const caches = {
  async open(name) { if (!stores.has(name)) stores.set(name, new FakeCache()); return stores.get(name); },
  async keys() { return [...stores.keys()]; },
  async delete(name) { return stores.delete(name); }
};
const listeners = new Map();
let network = async () => new Response('{}');
const scope = {
  location: { origin },
  addEventListener: (type, listener) => listeners.set(type, listener),
  skipWaiting: async () => {},
  clients: { claim: async () => {} },
  caches,
  fetch: (request) => network(request),
  setTimeout, Response, Request, Headers, URL, Promise, Math
};
scope.globalThis = scope;
vm.runInNewContext(worker, scope);

function dispatch(type, request) {
  const pending = [];
  let responded = null;
  const event = {
    request,
    waitUntil: (promise) => pending.push(promise),
    respondWith: (promise) => { responded = promise; }
  };
  listeners.get(type)(event);
  return { responded, settle: () => Promise.all(pending) };
}

void (async () => {
  stores.set('wbt-shell-old', new FakeCache());
  await dispatch('install').settle();
  assert.ok(stores.get(policy.SHELL_CACHE).entries.has(`${origin}/client.js`), 'install precaches the bundle');
  await dispatch('activate').settle();
  assert.equal(stores.has('wbt-shell-old'), false, 'old cache versions are removed');

  const situationUrl = `${origin}/api/situation?fire=irwin:abc`;
  const navigate = (url) => ({ url, method: 'GET', mode: 'navigate' });
  const get = (url) => ({ url, method: 'GET', mode: 'cors' });

  network = async () => Response.json({ version: '1', generatedAt: '2026-07-25T12:00:00Z' });
  let event = dispatch('fetch', get(situationUrl));
  let response = await event.responded;
  assert.equal(response.headers.get(policy.OFFLINE_HEADER), null, 'live responses are not marked');
  assert.equal((await response.json()).version, '1', 'the page still reads the original body');
  await event.settle();
  assert.ok(stores.get(policy.DATA_CACHE).entries.has(situationUrl), 'successful reads are saved');

  network = async () => { throw new TypeError('offline'); };
  response = await dispatch('fetch', get(situationUrl)).responded;
  assert.equal(response.headers.get(policy.OFFLINE_HEADER), '1');
  assert.equal((await response.json()).generatedAt, '2026-07-25T12:00:00Z');
  await assert.rejects(dispatch('fetch', get(`${origin}/api/situation?fire=irwin:other`)).responded, /offline/,
    'with no saved copy the network error surfaces');

  network = async () => new Response('<html>map</html>', { headers: { 'Content-Type': 'text/html' } });
  event = dispatch('fetch', navigate(`${origin}/map?fire=irwin:abc`));
  await event.responded;
  await event.settle();
  network = async () => { throw new TypeError('offline'); };
  response = await dispatch('fetch', navigate(`${origin}/map.html?fire=irwin:other`)).responded;
  assert.equal(await response.text(), '<html>map</html>', 'any fire opens from the saved map page');

  network = async () => new Response('busy', { status: 503 });
  event = dispatch('fetch', get(`${origin}/api/perimeter?fire=irwin:abc`));
  assert.equal((await event.responded).status, 503);
  await event.settle();
  assert.equal(stores.get(policy.DATA_CACHE).entries.has(`${origin}/api/perimeter?fire=irwin:abc`), false, 'errors are not saved');

  network = async () => new Response('{}');
  for (let index = 0; index < policy.MAX_DATA_ENTRIES + 5; ++index) {
    const fetched = dispatch('fetch', get(`${origin}/api/firms?fire=irwin:abc&frame=${index}`));
    await fetched.responded;
    await fetched.settle();
  }
  const data = stores.get(policy.DATA_CACHE).entries;
  assert.equal(data.size, policy.MAX_DATA_ENTRIES, 'the data cache stays bounded');
  assert.equal(data.has(situationUrl), false, 'oldest entries go first');

  assert.equal(dispatch('fetch', get(`${origin}/api/catalog?fire=irwin:abc`)).responded, null, 'bypassed requests are untouched');

  console.log('Offline worker routing, fallback, marking, and bounds passed.');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
