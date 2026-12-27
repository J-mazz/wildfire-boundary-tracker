/**
 * Small WGS84 helpers shared by the Pages Functions (situation, export, search area) and
 * the browser (tap-to-measure). No DOM or Workers APIs.
 */
export type Bounds = [west: number, south: number, east: number, north: number];

/** One polygon as WGS84 rings: the first ring is the outer edge, the rest are holes. */
export type Ring = ReadonlyArray<readonly [number, number]>;
export type Polygon = readonly Ring[];

export const KM_PER_DEGREE_LATITUDE = 111.32;
const MIN_VERTICES_PER_STRIDE = 32;
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;
export type Compass = typeof COMPASS[number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPosition(value: unknown): value is [number, number] {
  return Array.isArray(value)
    && value.length >= 2
    && typeof value[0] === 'number' && Number.isFinite(value[0]) && Math.abs(value[0]) <= 180
    && typeof value[1] === 'number' && Number.isFinite(value[1]) && Math.abs(value[1]) <= 90;
}

function ringOf(value: unknown): Ring | null {
  if (!Array.isArray(value) || value.length < 4) return null;
  const ring: Array<readonly [number, number]> = [];
  for (const position of value) {
    if (!isPosition(position)) return null;
    ring.push([position[0], position[1]]);
  }
  return ring;
}

function polygonOf(value: unknown): Polygon | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const rings: Ring[] = [];
  for (const candidate of value) {
    const ring = ringOf(candidate);
    if (!ring) return null;
    rings.push(ring);
  }
  return rings;
}

function geometryPolygons(geometry: unknown): Polygon[] {
  if (!isRecord(geometry)) return [];
  if (geometry.type === 'Polygon') {
    const polygon = polygonOf(geometry.coordinates);
    return polygon ? [polygon] : [];
  }
  if (geometry.type !== 'MultiPolygon' || !Array.isArray(geometry.coordinates)) return [];
  return geometry.coordinates.flatMap((coordinates) => {
    const polygon = polygonOf(coordinates);
    return polygon ? [polygon] : [];
  });
}

/** Extracts valid polygons from an untrusted GeoJSON FeatureCollection; invalid parts are skipped. */
export function collectionPolygons(collection: { features: unknown[] }): Polygon[] {
  return collection.features.flatMap((feature) => isRecord(feature) ? geometryPolygons(feature.geometry) : []);
}

export function polygonsBounds(polygons: readonly Polygon[]): Bounds | null {
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  for (const polygon of polygons) {
    for (const [longitude, latitude] of polygon[0] ?? []) {
      west = Math.min(west, longitude);
      south = Math.min(south, latitude);
      east = Math.max(east, longitude);
      north = Math.max(north, latitude);
    }
  }
  return Number.isFinite(west) ? [west, south, east, north] : null;
}

export function unionBounds(left: Bounds, right: Bounds): Bounds {
  return [
    Math.min(left[0], right[0]),
    Math.min(left[1], right[1]),
    Math.max(left[2], right[2]),
    Math.max(left[3], right[3])
  ];
}

export function padBoundsKm(bounds: Bounds, km: number): Bounds {
  const latitude = (bounds[1] + bounds[3]) / 2;
  const latitudeDelta = km / KM_PER_DEGREE_LATITUDE;
  const longitudeDelta = km / (KM_PER_DEGREE_LATITUDE * Math.max(0.2, Math.cos(latitude * Math.PI / 180)));
  return [
    Math.max(-180, bounds[0] - longitudeDelta),
    Math.max(-90, bounds[1] - latitudeDelta),
    Math.min(180, bounds[2] + longitudeDelta),
    Math.min(90, bounds[3] + latitudeDelta)
  ];
}

/** Clamps a box to at most `maxSpan` degrees on each axis, keeping its center. */
export function clampSpan(bounds: Bounds, maxSpan: number): Bounds {
  const centerX = (bounds[0] + bounds[2]) / 2;
  const centerY = (bounds[1] + bounds[3]) / 2;
  const half = maxSpan / 2;
  return [
    Math.max(bounds[0], centerX - half),
    Math.max(bounds[1], centerY - half),
    Math.min(bounds[2], centerX + half),
    Math.min(bounds[3], centerY + half)
  ];
}

export function containsPoint(bounds: Bounds, longitude: number, latitude: number): boolean {
  return longitude >= bounds[0] && longitude <= bounds[2] && latitude >= bounds[1] && latitude <= bounds[3];
}

function ringContains(ring: Ring, longitude: number, latitude: number): boolean {
  let inside = false;
  for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index++) {
    const [x1, y1] = ring[index]!;
    const [x2, y2] = ring[previous]!;
    const crosses = (y1 > latitude) !== (y2 > latitude)
      && longitude < (x2 - x1) * (latitude - y1) / (y2 - y1) + x1;
    if (crosses) inside = !inside;
  }
  return inside;
}

function polygonContains(polygon: Polygon, longitude: number, latitude: number): boolean {
  if (!polygon[0] || !ringContains(polygon[0], longitude, latitude)) return false;
  for (let hole = 1; hole < polygon.length; ++hole) {
    if (ringContains(polygon[hole]!, longitude, latitude)) return false;
  }
  return true;
}

export function polygonsContain(polygons: readonly Polygon[], longitude: number, latitude: number): boolean {
  return polygons.some((polygon) => polygonContains(polygon, longitude, latitude));
}

/** Local equirectangular projection, accurate to well under 1% at incident scale. */
function projector(latitude: number): (longitude: number, latitudeValue: number) => [number, number] {
  const kmPerLongitude = KM_PER_DEGREE_LATITUDE * Math.cos(latitude * Math.PI / 180);
  return (longitude, latitudeValue) => [longitude * kmPerLongitude, latitudeValue * KM_PER_DEGREE_LATITUDE];
}

interface SegmentHit {
  distance: number;
  x: number;
  y: number;
}

function segmentNearest(px: number, py: number, ax: number, ay: number, bx: number, by: number): SegmentHit {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSquared));
  const x = ax + t * dx;
  const y = ay + t * dy;
  return { distance: Math.hypot(px - x, py - y), x, y };
}

function ringNearest(
  ring: Ring,
  point: [number, number],
  project: ReturnType<typeof projector>,
  stride: number,
  best: SegmentHit
): SegmentHit {
  let previous = project(ring[0]![0], ring[0]![1]);
  let nearest = best;
  for (let index = stride; index < ring.length + stride; index += stride) {
    const vertex = ring[Math.min(index, ring.length - 1)]!;
    const current = project(vertex[0], vertex[1]);
    const hit = segmentNearest(point[0], point[1], previous[0], previous[1], current[0], current[1]);
    if (hit.distance < nearest.distance) nearest = hit;
    previous = current;
  }
  return nearest;
}

export interface EdgeHit {
  distanceKm: number;
  /** Closest point on any edge, as [longitude, latitude]. */
  position: [number, number];
}

/**
 * Closest point on any polygon edge. `stride` thins dense rings so CPU stays bounded;
 * coarse rings are never thinned, since skipping their corners would cut across them.
 */
export function nearestOnEdges(
  polygons: readonly Polygon[],
  longitude: number,
  latitude: number,
  stride = 1
): EdgeHit | null {
  const project = projector(latitude);
  const point = project(longitude, latitude);
  let best: SegmentHit = { distance: Infinity, x: 0, y: 0 };
  for (const polygon of polygons) {
    for (const ring of polygon) {
      const ringStride = ring.length >= stride * MIN_VERTICES_PER_STRIDE ? stride : 1;
      best = ringNearest(ring, point, project, ringStride, best);
    }
  }
  if (!Number.isFinite(best.distance)) return null;
  const kmPerLongitude = KM_PER_DEGREE_LATITUDE * Math.cos(latitude * Math.PI / 180);
  return { distanceKm: best.distance, position: [best.x / kmPerLongitude, best.y / KM_PER_DEGREE_LATITUDE] };
}

/** Shortest distance from a point to any polygon edge, in kilometres (Infinity with no edges). */
export function distanceToEdgesKm(
  polygons: readonly Polygon[],
  longitude: number,
  latitude: number,
  stride = 1
): number {
  return nearestOnEdges(polygons, longitude, latitude, stride)?.distanceKm ?? Infinity;
}

/** Great-circle distance in kilometres. */
export function haversineKm(from: readonly [number, number], to: readonly [number, number]): number {
  const radians = Math.PI / 180;
  const dLat = (to[1] - from[1]) * radians;
  const dLon = (to[0] - from[0]) * radians;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(from[1] * radians) * Math.cos(to[1] * radians) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Initial true bearing from `from` to `to`, 0 to 359 degrees. */
export function bearingDegrees(from: readonly [number, number], to: readonly [number, number]): number {
  const radians = Math.PI / 180;
  const y = Math.sin((to[0] - from[0]) * radians) * Math.cos(to[1] * radians);
  const x = Math.cos(from[1] * radians) * Math.sin(to[1] * radians)
    - Math.sin(from[1] * radians) * Math.cos(to[1] * radians) * Math.cos((to[0] - from[0]) * radians);
  return Math.round((Math.atan2(y, x) / radians + 360) % 360) % 360;
}

export function compassOf(degrees: number): Compass {
  return COMPASS[Math.round(degrees / 45) % 8]!;
}

export function vertexCount(polygons: readonly Polygon[]): number {
  return polygons.reduce((total, polygon) => total + polygon.reduce((sum, ring) => sum + ring.length, 0), 0);
}

/** Eight-point compass direction from `origin` toward the point. */
export function compassFrom(origin: readonly [number, number], longitude: number, latitude: number): Compass {
  const east = (longitude - origin[0]) * Math.cos(origin[1] * Math.PI / 180);
  const north = latitude - origin[1];
  const degrees = (Math.atan2(east, north) * 180 / Math.PI + 360) % 360;
  return COMPASS[Math.round(degrees / 45) % 8]!;
}

export function boundsCenter(bounds: Bounds): [number, number] {
  return [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2];
}
