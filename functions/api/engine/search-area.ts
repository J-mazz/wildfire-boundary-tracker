import { seedFootprint } from './calculations';
import type { Bounds, EdgeSide, Incident } from './domain';
import { clampSpan, padBoundsKm, polygonsBounds, unionBounds, type Polygon } from '../../../src/ts/shared/geometry';

/** Matches the WASM footprint span cap so the FIRMS request never exceeds what the engine keeps. */
export const MAX_SEARCH_SPAN_DEGREES = 4;
/** Margin around a mapped perimeter, so spots and slop-overs just past the line are fetched. */
export const PERIMETER_PADDING_KM = 5;
/** Only heat this recent can trigger a wider search: it is the growth the acreage has not caught up with. */
export const RECENT_EDGE_HOURS = 36;
/** Days of history fetched over the widened box. Older growth is already inside the reported acreage. */
export const SECONDARY_FETCH_DAYS = 2;
const EDGE_FRACTION = 0.08;
const MIN_EDGE_KM = 2;
const EXPANSION_FRACTION = 0.5;

export type { EdgeSide };

/**
 * The FIRMS search box: the acreage-derived circle around the origin, widened to cover the
 * current WFIGS perimeter plus a margin. Long, wind-driven fires extend well past a circle of
 * equal area, so the perimeter extent is the better seed whenever one exists.
 */
export function seedSearchArea(incident: Incident, perimeter: readonly Polygon[]): Bounds {
  const circle = seedFootprint(incident.center, incident.sizeAcres);
  const extent = polygonsBounds(perimeter);
  if (!extent) return circle;
  return clampSpan(unionBounds(circle, padBoundsKm(extent, PERIMETER_PADDING_KM)), MAX_SEARCH_SPAN_DEGREES);
}

function edgeMargins(seed: Bounds): [longitude: number, latitude: number] {
  const latitude = (seed[1] + seed[3]) / 2;
  const minLatitude = MIN_EDGE_KM / 111.32;
  const minLongitude = minLatitude / Math.max(0.2, Math.cos(latitude * Math.PI / 180));
  return [
    Math.max(minLongitude, (seed[2] - seed[0]) * EDGE_FRACTION),
    Math.max(minLatitude, (seed[3] - seed[1]) * EDGE_FRACTION)
  ];
}

/** Sides of the search box that recent heat reached, meaning the fire may continue past them. */
export function touchedEdges(seed: Bounds, recent: Bounds | null): EdgeSide[] {
  if (!recent) return [];
  const [marginX, marginY] = edgeMargins(seed);
  const sides: EdgeSide[] = [];
  if (recent[3] >= seed[3] - marginY) sides.push('north');
  if (recent[2] >= seed[2] - marginX) sides.push('east');
  if (recent[1] <= seed[1] + marginY) sides.push('south');
  if (recent[0] <= seed[0] + marginX) sides.push('west');
  return sides;
}

function axisGrowth(span: number, sidesOnAxis: number): number {
  if (sidesOnAxis === 0) return 0;
  const room = Math.max(0, MAX_SEARCH_SPAN_DEGREES - span) / sidesOnAxis;
  return Math.min(span * EXPANSION_FRACTION, room);
}

/** Widens only the touched sides, by half the box span each, within the span cap. */
export function expandTowards(seed: Bounds, sides: readonly EdgeSide[]): Bounds {
  const has = (side: EdgeSide): boolean => sides.includes(side);
  const growX = axisGrowth(seed[2] - seed[0], Number(has('east')) + Number(has('west')));
  const growY = axisGrowth(seed[3] - seed[1], Number(has('north')) + Number(has('south')));
  return [
    Math.max(-180, seed[0] - (has('west') ? growX : 0)),
    Math.max(-90, seed[1] - (has('south') ? growY : 0)),
    Math.min(180, seed[2] + (has('east') ? growX : 0)),
    Math.min(90, seed[3] + (has('north') ? growY : 0))
  ];
}
