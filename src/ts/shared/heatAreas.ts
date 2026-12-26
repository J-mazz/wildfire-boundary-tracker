/**
 * Smooth, filled heat-area polygons from VIIRS detections, banded by significance.
 *
 * Each detection deposits a Gaussian footprint (sigma 200 m, about one 375 m pixel) on a
 * fine grid, one grid per significance band. Marching squares traces the half-maximum
 * contour of every band, rings are nested into polygons with holes (so a burned-out
 * interior stays open), and Chaikin corner cutting rounds the edges. Higher bands sit
 * inside lower ones, so fills stack from "some heat" to "most intense".
 *
 * These are derived from satellite pixels, not from imagery segmentation. SAM-2 masks from
 * the native publisher, when present, are drawn as their own layer.
 *
 * Shared by the browser (per timeline frame) and the Pages Functions export. No DOM use.
 */

export interface HeatPoint {
  longitude: number;
  latitude: number;
  frpMw: number | null;
  confidence: string | null;
  ageHours: number;
}

export interface HeatBand {
  band: number;
  label: string;
  minFrpMw: number | null;
  color: string;
}

type Position = [number, number];
export interface HeatAreaFeature {
  type: 'Feature';
  properties: { band: number; label: string; minFrpMw: number | null; color: string; layer: 'heat-area' };
  geometry: { type: 'MultiPolygon'; coordinates: Position[][][] };
}
export interface HeatAreaCollection {
  type: 'FeatureCollection';
  features: HeatAreaFeature[];
}

/** Ordered from least to most significant; colors follow the map's heat ramp. */
export const HEAT_BANDS: readonly HeatBand[] = [
  { band: 0, label: 'Low-confidence heat', minFrpMw: null, color: '#9ca3af' },
  { band: 1, label: 'Heat, under 10 MW', minFrpMw: 0, color: '#b91c1c' },
  { band: 2, label: 'Heat, 10 to 50 MW', minFrpMw: 10, color: '#ea580c' },
  { band: 3, label: 'Heat, 50 to 200 MW', minFrpMw: 50, color: '#f59e0b' },
  { band: 4, label: 'Heat, 200 MW and above', minFrpMw: 200, color: '#fde047' }
];
/** Detections older than this (relative to the frame) are not "active" and get no area. */
export const ACTIVE_WINDOW_HOURS = 24;
const SIGMA_METERS = 200;
const BASE_CELL_METERS = 100;
const MAX_CELLS = 300_000;
const THRESHOLD = 0.5;
const METERS_PER_DEGREE = 111_320;
const SMOOTHING_PASSES = 2;
const MAX_SMOOTHED_POINTS = 40_000;

/** Significance level: low confidence is band 0, then fire radiative power sets 1 to 4. */
export function significanceLevel(point: Pick<HeatPoint, 'frpMw' | 'confidence'>): number {
  const confidence = (point.confidence ?? '').toLowerCase();
  if (confidence === 'l' || confidence === 'low') return 0;
  const frp = point.frpMw ?? 0;
  if (frp >= 200) return 4;
  if (frp >= 50) return 3;
  if (frp >= 10) return 2;
  return 1;
}

interface Grid {
  west: number;
  south: number;
  stepLon: number;
  stepLat: number;
  width: number;
  height: number;
  cellMeters: number;
}

function gridFor(points: readonly HeatPoint[]): Grid {
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  for (const point of points) {
    west = Math.min(west, point.longitude);
    east = Math.max(east, point.longitude);
    south = Math.min(south, point.latitude);
    north = Math.max(north, point.latitude);
  }
  const latitude = (south + north) / 2;
  const metersPerLon = METERS_PER_DEGREE * Math.max(0.2, Math.cos(latitude * Math.PI / 180));
  const marginMeters = SIGMA_METERS * 4;
  const widthMeters = (east - west) * metersPerLon + 2 * marginMeters;
  const heightMeters = (north - south) * METERS_PER_DEGREE + 2 * marginMeters;
  const cellMeters = Math.max(BASE_CELL_METERS, Math.sqrt(widthMeters * heightMeters / MAX_CELLS));
  const stepLon = cellMeters / metersPerLon;
  const stepLat = cellMeters / METERS_PER_DEGREE;
  return {
    west: west - marginMeters / metersPerLon,
    south: south - marginMeters / METERS_PER_DEGREE,
    stepLon,
    stepLat,
    width: Math.ceil(widthMeters / cellMeters) + 1,
    height: Math.ceil(heightMeters / cellMeters) + 1,
    cellMeters
  };
}

/** Max-combined Gaussian footprints for every detection at or above `band`. */
function bandField(points: readonly HeatPoint[], levels: readonly number[], band: number, grid: Grid): Float32Array {
  const field = new Float32Array(grid.width * grid.height);
  const sigmaCells = SIGMA_METERS / grid.cellMeters;
  const radius = Math.ceil(sigmaCells * 3);
  const denominator = 2 * sigmaCells * sigmaCells;
  points.forEach((point, index) => {
    if (levels[index]! < band) return;
    const cx = (point.longitude - grid.west) / grid.stepLon;
    const cy = (point.latitude - grid.south) / grid.stepLat;
    const x0 = Math.max(1, Math.floor(cx - radius));
    const x1 = Math.min(grid.width - 2, Math.ceil(cx + radius));
    const y0 = Math.max(1, Math.floor(cy - radius));
    const y1 = Math.min(grid.height - 2, Math.ceil(cy + radius));
    for (let y = y0; y <= y1; ++y) {
      for (let x = x0; x <= x1; ++x) {
        const value = Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / denominator);
        const cell = y * grid.width + x;
        if (value > field[cell]!) field[cell] = value;
      }
    }
  });
  return field;
}

/* ---------------------------------------------------------------- marching squares */

type EdgeKey = number;

/** Edge identifiers: horizontal edge (x,y)-(x+1,y) and vertical edge (x,y)-(x,y+1). */
function horizontal(grid: Grid, x: number, y: number): EdgeKey {
  return (y * grid.width + x) * 2;
}
function vertical(grid: Grid, x: number, y: number): EdgeKey {
  return (y * grid.width + x) * 2 + 1;
}

/** Segment table: per case, pairs of edges among bottom(0), right(1), top(2), left(3). */
const SEGMENTS: ReadonlyArray<ReadonlyArray<readonly [number, number]>> = [
  [], [[3, 0]], [[0, 1]], [[3, 1]], [[1, 2]], [], [[0, 2]], [[3, 2]],
  [[2, 3]], [[0, 2]], [], [[1, 2]], [[3, 1]], [[0, 1]], [[3, 0]], []
];

function saddleSegments(caseIndex: number, centerInside: boolean): ReadonlyArray<readonly [number, number]> {
  // Case 5 has a and c inside; case 10 has b and d inside.
  const isolatesBD = (caseIndex === 5) === centerInside;
  return isolatesBD ? [[0, 1], [2, 3]] : [[3, 0], [1, 2]];
}

function addLink(links: Map<EdgeKey, EdgeKey[]>, from: EdgeKey, to: EdgeKey): void {
  const list = links.get(from);
  if (list) list.push(to);
  else links.set(from, [to]);
}

function squareCase(field: Float32Array, grid: Grid, x: number, y: number): number {
  const at = (cx: number, cy: number): number => field[cy * grid.width + cx]!;
  return (at(x, y) >= THRESHOLD ? 1 : 0)
    | (at(x + 1, y) >= THRESHOLD ? 2 : 0)
    | (at(x + 1, y + 1) >= THRESHOLD ? 4 : 0)
    | (at(x, y + 1) >= THRESHOLD ? 8 : 0);
}

function squareSegments(field: Float32Array, grid: Grid, x: number, y: number, caseIndex: number) {
  if (caseIndex !== 5 && caseIndex !== 10) return SEGMENTS[caseIndex]!;
  const w = grid.width;
  const center = (field[y * w + x]! + field[y * w + x + 1]! + field[(y + 1) * w + x]! + field[(y + 1) * w + x + 1]!) / 4;
  return saddleSegments(caseIndex, center >= THRESHOLD);
}

function contourLinks(field: Float32Array, grid: Grid): Map<EdgeKey, EdgeKey[]> {
  const links = new Map<EdgeKey, EdgeKey[]>();
  for (let y = 0; y < grid.height - 1; ++y) {
    for (let x = 0; x < grid.width - 1; ++x) {
      const caseIndex = squareCase(field, grid, x, y);
      if (caseIndex === 0 || caseIndex === 15) continue;
      const edges = [horizontal(grid, x, y), vertical(grid, x + 1, y), horizontal(grid, x, y + 1), vertical(grid, x, y)];
      for (const [from, to] of squareSegments(field, grid, x, y, caseIndex)) {
        addLink(links, edges[from]!, edges[to]!);
        addLink(links, edges[to]!, edges[from]!);
      }
    }
  }
  return links;
}

/** Contour crossing on an edge, in fractional grid coordinates. */
function edgePoint(field: Float32Array, grid: Grid, key: EdgeKey): Position {
  const cell = key >> 1;
  const x = cell % grid.width;
  const y = Math.floor(cell / grid.width);
  const nextCell = key & 1 ? cell + grid.width : cell + 1;
  const v0 = field[cell]!;
  const v1 = field[nextCell]!;
  const t = v1 === v0 ? 0.5 : Math.min(1, Math.max(0, (THRESHOLD - v0) / (v1 - v0)));
  return key & 1 ? [x, y + t] : [x + t, y];
}

function traceRings(field: Float32Array, grid: Grid): Position[][] {
  const links = contourLinks(field, grid);
  const visited = new Set<EdgeKey>();
  const rings: Position[][] = [];
  for (const start of links.keys()) {
    if (visited.has(start)) continue;
    const ring: Position[] = [];
    let previous = -1;
    let current = start;
    while (!visited.has(current)) {
      visited.add(current);
      ring.push(edgePoint(field, grid, current));
      const next = (links.get(current) ?? []).find((candidate) => candidate !== previous && !visited.has(candidate));
      if (next === undefined) break;
      previous = current;
      current = next;
    }
    if (ring.length >= 3) rings.push(ring);
  }
  return rings;
}

/* ---------------------------------------------------------------- rings to polygons */

function signedArea(ring: readonly Position[]): number {
  let area = 0;
  for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index++) {
    area += (ring[previous]![0] - ring[index]![0]) * (ring[previous]![1] + ring[index]![1]);
  }
  return area / 2;
}

function ringContains(ring: readonly Position[], [x, y]: Position): boolean {
  let inside = false;
  for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index++) {
    const [x1, y1] = ring[index]!;
    const [x2, y2] = ring[previous]!;
    if ((y1 > y) !== (y2 > y) && x < (x2 - x1) * (y - y1) / (y2 - y1) + x1) inside = !inside;
  }
  return inside;
}

interface PlacedRing {
  ring: Position[];
  box: [number, number, number, number];
  depth: number;
  polygon: number;
}

function ringBox(ring: readonly Position[]): PlacedRing['box'] {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of ring) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  return [minX, minY, maxX, maxY];
}

function boxContains(box: PlacedRing['box'], [x, y]: Position): boolean {
  return x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3];
}

/**
 * Nests rings by containment: even depth is an outer edge, odd depth a hole in its parent.
 * Rings are visited largest first, so the deepest container placed so far is the parent;
 * a bounding-box check keeps this near-linear for fires with thousands of separate spots.
 */
function nestRings(rings: Position[][]): Position[][][] {
  const ordered = rings
    .map((ring) => ({ ring, area: Math.abs(signedArea(ring)) }))
    .sort((left, right) => right.area - left.area);
  const polygons: Array<{ outer: Position[]; holes: Position[][] }> = [];
  const placed: PlacedRing[] = [];
  for (const { ring } of ordered) {
    const probe = ring[0]!;
    let parent: PlacedRing | undefined;
    for (const candidate of placed) {
      if ((!parent || candidate.depth > parent.depth) && boxContains(candidate.box, probe) && ringContains(candidate.ring, probe)) {
        parent = candidate;
      }
    }
    const depth = parent ? parent.depth + 1 : 0;
    const box = ringBox(ring);
    if (depth % 2 === 0) {
      polygons.push({ outer: ring, holes: [] });
      placed.push({ ring, box, depth, polygon: polygons.length - 1 });
    } else {
      polygons[parent!.polygon]!.holes.push(ring);
      placed.push({ ring, box, depth, polygon: parent!.polygon });
    }
  }
  return polygons.map(({ outer, holes }) => [outer, ...holes]);
}

function chaikin(ring: readonly Position[]): Position[] {
  const smoothed: Position[] = [];
  for (let index = 0; index < ring.length; ++index) {
    const [px, py] = ring[index]!;
    const [qx, qy] = ring[(index + 1) % ring.length]!;
    smoothed.push([0.75 * px + 0.25 * qx, 0.75 * py + 0.25 * qy], [0.25 * px + 0.75 * qx, 0.25 * py + 0.75 * qy]);
  }
  return smoothed;
}

function smoothRing(ring: Position[], budget: { points: number }): Position[] {
  let current = ring;
  for (let pass = 0; pass < SMOOTHING_PASSES && budget.points + current.length * 2 <= MAX_SMOOTHED_POINTS; ++pass) {
    current = chaikin(current);
  }
  budget.points += current.length;
  return current;
}

function toLonLat(ring: readonly Position[], grid: Grid): Position[] {
  const round = (value: number): number => Math.round(value * 1e6) / 1e6;
  const positions = ring.map(([x, y]): Position => [round(grid.west + x * grid.stepLon), round(grid.south + y * grid.stepLat)]);
  positions.push([positions[0]![0], positions[0]![1]]);
  // GeoJSON (RFC 7946) winding: outer rings counter-clockwise, holes clockwise.
  return positions;
}

function orient(ring: Position[], clockwise: boolean): Position[] {
  return (signedArea(ring) < 0) === clockwise ? ring : ring.reverse();
}

function bandPolygons(field: Float32Array, grid: Grid, budget: { points: number }): Position[][][] {
  return nestRings(traceRings(field, grid)).map((rings) => rings.map((ring, index) =>
    orient(toLonLat(smoothRing(ring, budget), grid), index > 0)));
}

/**
 * Builds banded heat-area polygons from the active detections of one frame or window.
 * Returns an empty collection when nothing qualifies.
 */
export function buildHeatAreas(points: readonly HeatPoint[], activeHours = ACTIVE_WINDOW_HOURS): HeatAreaCollection {
  const active = points.filter((point) =>
    point.ageHours <= activeHours
    && Number.isFinite(point.longitude) && Number.isFinite(point.latitude));
  if (active.length === 0) return { type: 'FeatureCollection', features: [] };
  const levels = active.map(significanceLevel);
  const grid = gridFor(active);
  const budget = { points: 0 };
  const features: HeatAreaFeature[] = [];
  for (const band of HEAT_BANDS) {
    if (!levels.some((level) => level >= band.band)) continue;
    const coordinates = bandPolygons(bandField(active, levels, band.band, grid), grid, budget);
    if (coordinates.length === 0) continue;
    features.push({
      type: 'Feature',
      properties: { band: band.band, label: band.label, minFrpMw: band.minFrpMw, color: band.color, layer: 'heat-area' },
      geometry: { type: 'MultiPolygon', coordinates }
    });
  }
  return { type: 'FeatureCollection', features };
}
