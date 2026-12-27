import type { AlertsResult, WeatherAlert } from './alerts';
import { observedAtOf } from './calculations';
import type { Bounds, Detection, DetectionResult, EdgeSide, Incident, PerimeterResult } from './domain';
import {
  KM_PER_DEGREE_LATITUDE,
  boundsCenter,
  compassFrom,
  distanceToEdgesKm,
  polygonsBounds,
  polygonsContain,
  vertexCount,
  type Compass,
  type Polygon
} from '../../../src/ts/shared/geometry';

/** VIIRS I-band pixel size at nadir. Detections are pixel centres, not mapped edges. */
export const HEAT_CELL_METERS = 375;
export const HEAT_CELL_ACRES = Math.round((HEAT_CELL_METERS ** 2 / 4046.86) * 10) / 10;
/** Heat this close to the line is treated as on it: half a pixel diagonal plus geolocation error. */
export const OUTSIDE_TOLERANCE_KM = 0.5;
export const OUTSIDE_WINDOW_HOURS = 24;
export const SITUATION_CACHE_SECONDS = 300;
/** Bounds point-to-edge work (cells x vertices) so CPU stays inside a Workers request. */
const DISTANCE_WORK_LIMIT = 1_500_000;
const MAX_OUTSIDE_POINTS = 500;
const HOUR_MS = 3_600_000;

export interface OutsideHeatPoint {
  longitude: number;
  latitude: number;
  observedAt: string;
  ageHours: number;
  distanceKm: number;
  direction: Compass;
  afterPerimeter: boolean;
  frpMw: number | null;
}

export interface OutsideHeat {
  windowHours: number;
  /** Latitude that fixes the 375 m cell grid; reuse it to key detections against these cells. */
  referenceLatitude: number;
  toleranceKm: number;
  cellCount: number;
  cellsSincePerimeter: number;
  maxDistanceKm: number | null;
  directions: Array<{ direction: Compass; cells: number }>;
  points: OutsideHeatPoint[];
}

export interface GrowthDay {
  date: string;
  newCells: number;
  cumulativeCells: number;
}

export interface Situation {
  version: '1';
  generatedAt: string;
  incident: {
    irwinId: string;
    name: string;
    state: string | null;
    discoveredAt: string | null;
    reportedAcres: number | null;
    percentContained: number | null;
  };
  perimeter: {
    observedAt: string | null;
    ageHours: number | null;
    gisAcres: number | null;
    mapMethod: string | null;
    featureCount: number;
  } | null;
  heat: {
    status: 'ok' | 'unavailable';
    newestObservedAt: string | null;
    newestAgeHours: number | null;
    last6h: number;
    last12h: number;
    last24h: number;
    outsidePerimeter: Omit<OutsideHeat, 'points'> | null;
  };
  growth: {
    cellSizeMeters: number;
    cellAcres: number;
    days: GrowthDay[];
  };
  weather: {
    status: AlertsResult['status'];
    redFlag: boolean;
    alerts: WeatherAlert[];
  };
  searchArea: {
    bounds: Bounds;
    expandedToward: EdgeSide[];
  };
  notes: string[];
}

export interface SituationInput {
  incident: Incident;
  perimeter: PerimeterResult | null;
  polygons: readonly Polygon[];
  result: DetectionResult;
  alerts: AlertsResult;
  now: Date;
}

function round(value: number, digits = 1): number {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

function hoursBetween(newerMs: number, olderIso: string | null): number | null {
  if (olderIso === null) return null;
  const olderMs = Date.parse(olderIso);
  return Number.isFinite(olderMs) ? round(Math.max(0, newerMs - olderMs) / HOUR_MS) : null;
}

/** 375 m grid keyed in a fixed latitude frame so cells line up across passes and days. */
export function heatCellKeyer(referenceLatitude: number): (longitude: number, latitude: number) => string {
  const latitudeStep = HEAT_CELL_METERS / 1000 / KM_PER_DEGREE_LATITUDE;
  const longitudeStep = latitudeStep / Math.max(0.2, Math.cos(referenceLatitude * Math.PI / 180));
  return (longitude, latitude) => `${Math.floor(latitude / latitudeStep)}:${Math.floor(longitude / longitudeStep)}`;
}

function fillDays(firstSeen: Map<string, number>): GrowthDay[] {
  const dates = [...firstSeen.keys()].sort();
  if (dates.length === 0) return [];
  const days: GrowthDay[] = [];
  let cumulative = 0;
  const end = Date.parse(`${dates[dates.length - 1]}T00:00:00Z`);
  for (let day = Date.parse(`${dates[0]}T00:00:00Z`); day <= end; day += 86_400_000) {
    const date = new Date(day).toISOString().slice(0, 10);
    const newCells = firstSeen.get(date) ?? 0;
    cumulative += newCells;
    days.push({ date, newCells, cumulativeCells: cumulative });
  }
  return days;
}

/**
 * New 375 m heat cells per UTC day. A cell counts once, on the day heat first appears in it,
 * so the series shows how much new ground burned each day rather than how often it was seen.
 */
export function dailyHeatGrowth(detections: readonly Detection[], referenceLatitude: number): GrowthDay[] {
  const keyOf = heatCellKeyer(referenceLatitude);
  const seen = new Set<string>();
  const firstSeen = new Map<string, number>();
  for (const detection of detections) {
    const key = keyOf(detection.lon, detection.lat);
    if (seen.has(key)) continue;
    seen.add(key);
    const date = new Date(detection.observedAtMs).toISOString().slice(0, 10);
    firstSeen.set(date, (firstSeen.get(date) ?? 0) + 1);
  }
  return fillDays(firstSeen);
}

/** Newest detection per 375 m cell since `sinceMs`. */
function recentCells(detections: readonly Detection[], sinceMs: number, referenceLatitude: number): Detection[] {
  const keyOf = heatCellKeyer(referenceLatitude);
  const newest = new Map<string, Detection>();
  for (const detection of detections) {
    if (detection.observedAtMs < sinceMs) continue;
    const key = keyOf(detection.lon, detection.lat);
    const current = newest.get(key);
    if (!current || detection.observedAtMs > current.observedAtMs) newest.set(key, detection);
  }
  return [...newest.values()];
}

function directionCounts(points: readonly OutsideHeatPoint[]): OutsideHeat['directions'] {
  const counts = new Map<Compass, number>();
  for (const point of points) counts.set(point.direction, (counts.get(point.direction) ?? 0) + 1);
  return [...counts.entries()]
    .map(([direction, cells]) => ({ direction, cells }))
    .sort((left, right) => right.cells - left.cells);
}

function outsidePoint(
  cell: Detection,
  outer: readonly Polygon[],
  origin: [number, number],
  context: { nowMs: number; perimeterMs: number; stride: number }
): OutsideHeatPoint | null {
  if (polygonsContain(outer, cell.lon, cell.lat)) return null;
  const distanceKm = distanceToEdgesKm(outer, cell.lon, cell.lat, context.stride);
  if (distanceKm < OUTSIDE_TOLERANCE_KM) return null;
  return {
    longitude: cell.lon,
    latitude: cell.lat,
    observedAt: observedAtOf(cell),
    ageHours: round((context.nowMs - cell.observedAtMs) / HOUR_MS),
    distanceKm: round(distanceKm, 2),
    direction: compassFrom(origin, cell.lon, cell.lat),
    afterPerimeter: cell.observedAtMs > context.perimeterMs,
    frpMw: cell.frp
  };
}

/**
 * Heat from the last day that sits outside the current perimeter's outer edge (unburned
 * interior islands are ignored), measured per 375 m cell, with distance and direction from
 * the perimeter. This is the "is it past the line, where, and how far" question.
 */
export function outsideHeat(
  detections: readonly Detection[],
  polygons: readonly Polygon[],
  perimeterObservedAt: string | null,
  now: Date,
  windowHours = OUTSIDE_WINDOW_HOURS
): OutsideHeat | null {
  const outer = polygons.flatMap((polygon) => polygon[0] ? [[polygon[0]] as Polygon] : []);
  const extent = polygonsBounds(outer);
  if (!extent) return null;
  const nowMs = now.getTime();
  const referenceLatitude = (extent[1] + extent[3]) / 2;
  const cells = recentCells(detections, nowMs - windowHours * HOUR_MS, referenceLatitude);
  const stride = Math.max(1, Math.ceil(cells.length * vertexCount(outer) / DISTANCE_WORK_LIMIT));
  const perimeterMs = perimeterObservedAt === null ? Number.NEGATIVE_INFINITY : Date.parse(perimeterObservedAt);
  const context = { nowMs, perimeterMs, stride };
  const origin = boundsCenter(extent);
  const points = cells.flatMap((cell) => {
    const point = outsidePoint(cell, outer, origin, context);
    return point ? [point] : [];
  }).sort((left, right) => right.distanceKm - left.distanceKm);
  return {
    windowHours,
    referenceLatitude,
    toleranceKm: OUTSIDE_TOLERANCE_KM,
    cellCount: points.length,
    cellsSincePerimeter: points.filter((point) => point.afterPerimeter).length,
    maxDistanceKm: points[0]?.distanceKm ?? null,
    directions: directionCounts(points),
    points: points.slice(0, MAX_OUTSIDE_POINTS)
  };
}

function countSince(detections: readonly Detection[], nowMs: number, hours: number): number {
  const since = nowMs - hours * HOUR_MS;
  let count = 0;
  for (let index = detections.length - 1; index >= 0 && detections[index]!.observedAtMs >= since; --index) ++count;
  return count;
}

function propertiesOf(feature: unknown): Record<string, unknown> {
  const properties = (feature as { properties?: unknown } | null)?.properties;
  return typeof properties === 'object' && properties !== null && !Array.isArray(properties)
    ? properties as Record<string, unknown>
    : {};
}

/** Properties of the most recently mapped perimeter feature (by poly_PolygonDateTime). */
function newestPerimeterFeature(perimeter: PerimeterResult): Record<string, unknown> {
  let best = propertiesOf(perimeter.collection.features[0]);
  let bestTime = Number(best.poly_PolygonDateTime);
  for (const feature of perimeter.collection.features) {
    const properties = propertiesOf(feature);
    const time = Number(properties.poly_PolygonDateTime);
    if (Number.isFinite(time) && !(time <= bestTime)) {
      best = properties;
      bestTime = time;
    }
  }
  return best;
}

function perimeterSummary(perimeter: PerimeterResult | null, nowMs: number): Situation['perimeter'] {
  if (!perimeter) return null;
  const properties = newestPerimeterFeature(perimeter);
  const acres = properties.poly_GISAcres;
  const method = properties.poly_MapMethod;
  return {
    observedAt: perimeter.observedAt,
    ageHours: hoursBetween(nowMs, perimeter.observedAt),
    gisAcres: typeof acres === 'number' && Number.isFinite(acres) ? round(acres) : null,
    mapMethod: typeof method === 'string' && method.length > 0 ? method.slice(0, 80) : null,
    featureCount: perimeter.featureCount
  };
}

function heatSummary(input: SituationInput, nowMs: number): Situation['heat'] {
  const detections = input.result.detections;
  if (!detections) {
    return { status: 'unavailable', newestObservedAt: null, newestAgeHours: null, last6h: 0, last12h: 0, last24h: 0, outsidePerimeter: null };
  }
  const newest = detections[detections.length - 1];
  const newestObservedAt = newest ? observedAtOf(newest) : null;
  const outside = outsideHeat(detections, input.polygons, input.perimeter?.observedAt ?? null, input.now);
  const { points: _points, ...outsideSummary } = outside ?? { points: [] };
  return {
    status: 'ok',
    newestObservedAt,
    newestAgeHours: hoursBetween(nowMs, newestObservedAt),
    last6h: countSince(detections, nowMs, 6),
    last12h: countSince(detections, nowMs, 12),
    last24h: countSince(detections, nowMs, 24),
    outsidePerimeter: outside ? outsideSummary as Omit<OutsideHeat, 'points'> : null
  };
}

const STANDING_NOTES = [
  'VIIRS points are 375 m pixel centres, not mapped fire edges. One point can be a small spot or part of a larger front.',
  `Heat within ${OUTSIDE_TOLERANCE_KM} km of the perimeter is treated as on the line, to allow for pixel size and geolocation error.`,
  'Not an official incident product. Confirm with the incident GIS and intel staff before acting on it.'
];

function situationNotes(situation: Pick<Situation, 'perimeter' | 'searchArea' | 'weather'>, reason: string | null): string[] {
  const notes: string[] = [];
  const age = situation.perimeter?.ageHours;
  if (age !== null && age !== undefined && age > 24) {
    notes.push(`The perimeter is ${Math.round(age)} h old. Heat outside it may already be inside a newer line that is not yet published.`);
  }
  if (situation.perimeter === null) notes.push('No current public WFIGS perimeter, so heat outside the line cannot be measured.');
  if (situation.searchArea.expandedToward.length > 0) {
    notes.push(`The search area was widened toward the ${situation.searchArea.expandedToward.join(' and ')} because recent heat reached its edge.`);
  }
  if (situation.weather.status === 'unavailable') notes.push('NWS alerts could not be checked just now.');
  if (reason) notes.push(reason);
  return [...notes, ...STANDING_NOTES];
}

export function buildSituation(input: SituationInput): Situation {
  const nowMs = input.now.getTime();
  const perimeter = perimeterSummary(input.perimeter, nowMs);
  const searchArea = { bounds: input.result.searchBounds, expandedToward: input.result.expandedToward };
  const weather = {
    status: input.alerts.status,
    redFlag: input.alerts.alerts.some((alert) => alert.event === 'Red Flag Warning'),
    alerts: input.alerts.alerts
  };
  return {
    version: '1',
    generatedAt: input.now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    incident: {
      irwinId: input.incident.irwinId,
      name: input.incident.name,
      state: input.incident.state,
      discoveredAt: input.incident.discoveredAt,
      reportedAcres: input.incident.sizeAcres,
      percentContained: input.incident.percentContained
    },
    perimeter,
    heat: heatSummary(input, nowMs),
    growth: {
      cellSizeMeters: HEAT_CELL_METERS,
      cellAcres: HEAT_CELL_ACRES,
      days: input.result.detections ? dailyHeatGrowth(input.result.detections, input.incident.center[1]) : []
    },
    weather,
    searchArea,
    notes: situationNotes({ perimeter, searchArea, weather }, input.result.reason)
  };
}

export function situationResponse(situation: Situation): Response {
  return Response.json(situation, {
    headers: { 'Cache-Control': `public, max-age=${SITUATION_CACHE_SECONDS}` }
  });
}
