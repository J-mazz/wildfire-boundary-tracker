import type { Feature, FeatureCollection, Point } from 'geojson';
import {
  bearingDegrees,
  collectionPolygons,
  compassOf,
  haversineKm,
  nearestOnEdges,
  polygonsContain,
  type Compass
} from '../shared/geometry';

/**
 * Tap-to-measure: distance and direction from a point the user taps to the current
 * perimeter edge, the nearest active heat, and the nearest heat outside the line. It runs on
 * data the map already holds. Nothing leaves the device and no location is read or stored.
 */
export const ACTIVE_HEAT_HOURS = 24;
const KM_PER_MILE = 1.609344;

type Position = [number, number];

export interface Target {
  position: Position;
  distanceKm: number;
  bearing: number;
  compass: Compass;
}

export interface HeatTarget extends Target {
  ageHours: number | null;
  frpMw: number | null;
}

export interface MeasureResult {
  point: Position;
  perimeter: (Target & { inside: boolean }) | null;
  nearestHeat: HeatTarget | null;
  nearestOutsideHeat: HeatTarget | null;
}

function target(from: Position, to: Position, distanceKm = haversineKm(from, to)): Target {
  const bearing = bearingDegrees(from, to);
  return { position: to, distanceKm, bearing, compass: compassOf(bearing) };
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function pointFeatures(collection: FeatureCollection, keep: (feature: Feature) => boolean): Array<Feature<Point>> {
  return collection.features.filter((feature): feature is Feature<Point> =>
    feature.geometry?.type === 'Point' && keep(feature));
}

function nearestHeat(from: Position, features: ReadonlyArray<Feature<Point>>): HeatTarget | null {
  let best: Feature<Point> | null = null;
  let bestKm = Infinity;
  for (const feature of features) {
    const [longitude, latitude] = feature.geometry.coordinates;
    if (typeof longitude !== 'number' || typeof latitude !== 'number') continue;
    const km = haversineKm(from, [longitude, latitude]);
    if (km < bestKm) {
      best = feature;
      bestKm = km;
    }
  }
  if (!best) return null;
  const [longitude, latitude] = best.geometry.coordinates as Position;
  return {
    ...target(from, [longitude, latitude], bestKm),
    ageHours: numberOrNull(best.properties?.ageHours),
    frpMw: numberOrNull(best.properties?.frpMw)
  };
}

function perimeterTarget(from: Position, operational: FeatureCollection): MeasureResult['perimeter'] {
  const polygons = collectionPolygons({
    features: operational.features.filter((feature) => feature.properties?.contextType === 'incident-perimeter')
  });
  const hit = nearestOnEdges(polygons, from[0], from[1]);
  if (!hit) return null;
  return { ...target(from, hit.position, hit.distanceKm), inside: polygonsContain(polygons, from[0], from[1]) };
}

export function measureFrom(point: Position, operational: FeatureCollection, firms: FeatureCollection): MeasureResult {
  const active = pointFeatures(firms, (feature) => {
    const age = numberOrNull(feature.properties?.ageHours);
    return age === null || age <= ACTIVE_HEAT_HOURS;
  });
  const outside = pointFeatures(operational, (feature) => feature.properties?.contextType === 'heat-outside-perimeter');
  return {
    point,
    perimeter: perimeterTarget(point, operational),
    nearestHeat: nearestHeat(point, active),
    nearestOutsideHeat: nearestHeat(point, outside)
  };
}

/** The tapped point plus a line to each target, for the map. */
export function measureOverlay(result: MeasureResult | null): FeatureCollection {
  if (!result) return { type: 'FeatureCollection', features: [] };
  const lines = (['perimeter', 'nearestHeat', 'nearestOutsideHeat'] as const).flatMap((kind) => {
    const found = result[kind];
    return found ? [{
      type: 'Feature' as const,
      properties: { kind },
      geometry: { type: 'LineString' as const, coordinates: [result.point, found.position] }
    }] : [];
  });
  return {
    type: 'FeatureCollection',
    features: [...lines, { type: 'Feature', properties: { kind: 'origin' }, geometry: { type: 'Point', coordinates: result.point } }]
  };
}

export function distanceText(km: number): string {
  const miles = km / KM_PER_MILE;
  const metric = km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(1)} km`;
  return `${metric} (${miles < 0.1 ? `${Math.round(miles * 5280)} ft` : `${miles.toFixed(1)} mi`})`;
}

function direction(found: Target): string {
  return `${found.compass}, ${String(found.bearing).padStart(3, '0')}° true`;
}

function heatDetails(found: HeatTarget): string {
  const parts = [found.ageHours === null ? null : `${Math.round(found.ageHours)} h old`,
    found.frpMw === null ? null : `${Math.round(found.frpMw)} MW`].filter((part): part is string => part !== null);
  return parts.length > 0 ? `, ${parts.join(', ')}` : '';
}

export function measureLinesText(result: MeasureResult): string[] {
  const perimeter = result.perimeter
    ? `${result.perimeter.inside ? 'Inside' : 'Outside'} the perimeter. Nearest edge ${distanceText(result.perimeter.distanceKm)} ${direction(result.perimeter)}.`
    : 'No current perimeter to measure against.';
  const heat = result.nearestHeat
    ? `Nearest heat in the last ${ACTIVE_HEAT_HOURS} h: ${distanceText(result.nearestHeat.distanceKm)} ${direction(result.nearestHeat)}${heatDetails(result.nearestHeat)}.`
    : `No heat in the last ${ACTIVE_HEAT_HOURS} h on this frame.`;
  const outside = result.nearestOutsideHeat
    ? `Nearest heat outside the line: ${distanceText(result.nearestOutsideHeat.distanceKm)} ${direction(result.nearestOutsideHeat)}${heatDetails(result.nearestOutsideHeat)}.`
    : null;
  return [perimeter, heat, ...(outside ? [outside] : [])];
}
