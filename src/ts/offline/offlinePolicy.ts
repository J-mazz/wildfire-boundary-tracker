/**
 * Which requests the service worker keeps for offline use, and under what key.
 *
 * - `shell`: the map page and its own static assets, network first so deploys apply at once.
 * - `data`: API reads a crew needs on the line (the incident list, frames, perimeter,
 *   situation, the outside-the-line overlay), network first with a short wait, then the
 *   saved copy, marked with the X-Offline-Copy header.
 * - `bypass`: everything else. The catalog is left to CatalogClient, which already keeps
 *   its last good copy and labels it stale; downloads are user files; base imagery tiles
 *   are third-party and are not stored.
 */
export type OfflineRoute = 'shell' | 'data' | 'bypass';

export const OFFLINE_CACHE_VERSION = 'v1';
export const SHELL_CACHE = `wbt-shell-${OFFLINE_CACHE_VERSION}`;
export const DATA_CACHE = `wbt-data-${OFFLINE_CACHE_VERSION}`;
/** Enough for about two fires' timelines; older entries are dropped first. */
export const MAX_DATA_ENTRIES = 240;
export const DATA_NETWORK_WAIT_MS = 6_000;
export const OFFLINE_HEADER = 'X-Offline-Copy';
export const PRECACHE_PATHS = ['./client.js', './client.css', './fires.js', './fires.css', './favicon.svg'] as const;

const SHELL_ASSETS = /^\/(?:client\.js|client\.css|fires\.js|fires\.css|favicon\.svg|wasm\/[\w.-]+)$/;
const DATA_PATHS = new Set(['/api/firms', '/api/perimeter', '/api/situation', '/api/incidents']);

function isMapPage(pathname: string): boolean {
  return pathname === '/map' || pathname === '/map.html';
}

function isLandingPage(pathname: string): boolean {
  return pathname === '/' || pathname === '/index.html' || pathname === '/fires' || pathname === '/fires.html';
}

export function offlineRoute(url: URL, origin: string, method: string, mode: string): OfflineRoute {
  if (method !== 'GET' || url.origin !== origin) return 'bypass';
  if (mode === 'navigate') return isMapPage(url.pathname) || isLandingPage(url.pathname) ? 'shell' : 'bypass';
  if (SHELL_ASSETS.test(url.pathname)) return 'shell';
  if (DATA_PATHS.has(url.pathname)) return 'data';
  if (url.pathname === '/api/export' && url.searchParams.get('layer') === 'outside'
    && url.searchParams.get('format') === 'geojson') return 'data';
  return 'bypass';
}

/** One saved copy of each page whatever fire or pretty-URL form was requested. */
export function offlineCacheKey(url: URL, mode: string): string {
  if (mode === 'navigate' && isMapPage(url.pathname)) return `${url.origin}/map.html`;
  if (mode === 'navigate' && isLandingPage(url.pathname)) return `${url.origin}/index.html`;
  return url.href;
}
