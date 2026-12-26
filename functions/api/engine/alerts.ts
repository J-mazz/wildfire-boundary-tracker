import { upstreamJson, logDegraded } from '../_http';
import type { SubrequestBudget } from './budget';
import type { Defer } from './domain';
import { nonEmptyString } from './validation';

const NWS_ALERTS = 'https://api.weather.gov/alerts/active';
/** NWS asks every client to identify itself. This names the public project, not a person. */
export const NWS_USER_AGENT = 'wildfire-boundary-tracker (https://github.com/J-mazz/wildfire-boundary-tracker)';
export const ALERT_CACHE_SECONDS = 600;
const MAX_ALERTS = 8;
const MAX_TEXT = 240;
/** NWS products that bear directly on fire behavior, listed first and flagged for crews. */
const FIRE_WEATHER_EVENTS = new Set([
  'Red Flag Warning',
  'Fire Weather Watch',
  'Extreme Fire Danger',
  'Fire Warning',
  'High Wind Warning',
  'Wind Advisory',
  'Excessive Heat Warning',
  'Extreme Heat Warning',
  'Dust Storm Warning'
]);
const PRIORITY = ['Red Flag Warning', 'Fire Warning', 'Extreme Fire Danger', 'Fire Weather Watch'];

export interface WeatherAlert {
  event: string;
  headline: string | null;
  severity: string | null;
  onset: string | null;
  ends: string | null;
  sender: string | null;
  fireWeather: boolean;
}

export interface AlertsResult {
  /** `not-requested` when the caller (e.g. an export) skipped the NWS lookup on purpose. */
  status: 'ok' | 'unavailable' | 'not-requested';
  alerts: WeatherAlert[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown): string | null {
  const text = nonEmptyString(value);
  return text === null ? null : text.slice(0, MAX_TEXT);
}

function isoTime(value: unknown): string | null {
  const text = nonEmptyString(value);
  return text !== null && Number.isFinite(Date.parse(text)) ? new Date(text).toISOString() : null;
}

function alertOf(feature: unknown): WeatherAlert | null {
  const properties = isRecord(feature) && isRecord(feature.properties) ? feature.properties : null;
  const event = boundedText(properties?.event);
  if (!properties || !event) return null;
  return {
    event,
    headline: boundedText(properties.headline),
    severity: boundedText(properties.severity),
    onset: isoTime(properties.onset) ?? isoTime(properties.effective),
    ends: isoTime(properties.ends) ?? isoTime(properties.expires),
    sender: boundedText(properties.senderName),
    fireWeather: FIRE_WEATHER_EVENTS.has(event)
  };
}

function rank(alert: WeatherAlert): number {
  const priority = PRIORITY.indexOf(alert.event);
  if (priority >= 0) return priority;
  return alert.fireWeather ? PRIORITY.length : PRIORITY.length + 1;
}

/** Validates an untrusted NWS GeoJSON alert collection; fire-weather products sort first. */
export function parseAlerts(value: unknown): WeatherAlert[] {
  if (!isRecord(value) || !Array.isArray(value.features)) throw new Error('NWS alerts returned an unexpected shape');
  return value.features
    .flatMap((feature) => {
      const alert = alertOf(feature);
      return alert ? [alert] : [];
    })
    .sort((left, right) => rank(left) - rank(right))
    .slice(0, MAX_ALERTS);
}

function alertPoint([longitude, latitude]: readonly [number, number]): string {
  return `${latitude.toFixed(3)},${longitude.toFixed(3)}`;
}

export function alertsCacheRequest(center: readonly [number, number]): Request {
  return new Request(`https://nws-alerts-cache.internal/${alertPoint(center)}`);
}

async function cachedAlerts(cache: Cache, key: Request): Promise<WeatherAlert[] | null> {
  const cached = await cache.match(key);
  if (!cached) return null;
  try {
    return parseAlerts(await cached.json());
  } catch {
    return null;
  }
}

/**
 * Active NWS alerts at the incident origin (api.weather.gov, public, no key). Uses at most
 * three subrequests; a failure degrades to `unavailable` and never fails the caller.
 */
export async function fetchWeatherAlerts(
  center: readonly [number, number],
  cache: Cache | null,
  budget: SubrequestBudget,
  defer: Defer
): Promise<AlertsResult> {
  if (!budget.tryTake(3, 'nws_alerts')) return { status: 'unavailable', alerts: [] };
  const key = alertsCacheRequest(center);
  try {
    const hit = cache ? await cachedAlerts(cache, key) : null;
    if (hit) {
      budget.release(2);
      return { status: 'ok', alerts: hit };
    }
    const value = await upstreamJson('NWS alerts', `${NWS_ALERTS}?point=${alertPoint(center)}`, {
      headers: { Accept: 'application/geo+json', 'User-Agent': NWS_USER_AGENT }
    });
    const alerts = parseAlerts(value);
    if (cache) defer(cache.put(key, alertsCacheResponse(alerts)), 'nws_alerts_cache_put');
    return { status: 'ok', alerts };
  } catch (error) {
    budget.release(1);
    logDegraded('nws_alerts_degraded', error);
    return { status: 'unavailable', alerts: [] };
  }
}

/** Stores the already-validated alerts as a minimal collection so re-parsing stays strict. */
export function alertsCacheResponse(alerts: readonly WeatherAlert[]): Response {
  const features = alerts.map((alert) => ({
    type: 'Feature',
    properties: {
      event: alert.event,
      headline: alert.headline,
      severity: alert.severity,
      onset: alert.onset,
      ends: alert.ends,
      senderName: alert.sender
    }
  }));
  return Response.json({ type: 'FeatureCollection', features }, {
    headers: { 'Cache-Control': `public, max-age=${ALERT_CACHE_SECONDS}` }
  });
}
