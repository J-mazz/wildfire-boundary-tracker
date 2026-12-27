import { observedAtOf } from './calculations';
import type { Detection } from './domain';
import type { FireState } from './fire-state';
import { KM_PER_DEGREE_LATITUDE } from '../../../src/ts/shared/geometry';
import { HEAT_CELL_METERS, heatCellKeyer, outsideHeat, type OutsideHeat, type Situation } from './situation';
import { HEAT_BANDS, buildHeatAreas } from '../../../src/ts/shared/heatAreas';
import { kmzOf } from './kmz';

export const EXPORT_FORMATS = ['kml', 'kmz', 'geojson'] as const;
export const EXPORT_LAYERS = ['all', 'outside'] as const;
export type ExportFormat = typeof EXPORT_FORMATS[number];
export type ExportLayer = typeof EXPORT_LAYERS[number];
export const DEFAULT_EXPORT_HOURS = 24;
export const MAX_EXPORT_HOURS = 168;
export const EXPORT_CACHE_SECONDS = 300;
/** Keeps a 7-day export of a very large fire small enough for phones and TAK devices. */
const MAX_EXPORT_DETECTIONS = 20_000;
const HOUR_MS = 3_600_000;

export interface ExportRequest {
  format: ExportFormat;
  hours: number;
  layer: ExportLayer;
}

interface Feature {
  type: 'Feature';
  properties: Record<string, unknown>;
  geometry: unknown;
}

export interface ExportCollection {
  type: 'FeatureCollection';
  properties: Record<string, unknown>;
  features: Feature[];
}

const AGE_CLASSES = [
  { id: 'heat-0-6h', label: 'Heat 0 to 6 h', maxHours: 6, kmlColor: 'cc0000ff' },
  { id: 'heat-6-12h', label: 'Heat 6 to 12 h', maxHours: 12, kmlColor: 'cc0080ff' },
  { id: 'heat-12-24h', label: 'Heat 12 to 24 h', maxHours: 24, kmlColor: 'cc00d7ff' },
  { id: 'heat-24-72h', label: 'Heat 24 to 72 h', maxHours: 72, kmlColor: '99a0a0a0' },
  { id: 'heat-older', label: 'Heat older than 72 h', maxHours: Infinity, kmlColor: '66606060' }
] as const;

export function parseExportRequest(params: URLSearchParams): ExportRequest | null {
  const format = (params.get('format') ?? 'kml').toLowerCase();
  const layer = (params.get('layer') ?? 'all').toLowerCase();
  const hours = Number(params.get('hours') ?? DEFAULT_EXPORT_HOURS);
  if (!(EXPORT_FORMATS as readonly string[]).includes(format)) return null;
  if (!(EXPORT_LAYERS as readonly string[]).includes(layer)) return null;
  if (!Number.isInteger(hours) || hours < 1 || hours > MAX_EXPORT_HOURS) return null;
  return { format: format as ExportFormat, layer: layer as ExportLayer, hours };
}

export function ageClassOf(ageHours: number): typeof AGE_CLASSES[number] {
  return AGE_CLASSES.find((entry) => ageHours < entry.maxHours) ?? AGE_CLASSES[AGE_CLASSES.length - 1]!;
}

function round(value: number, digits: number): number {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

function perimeterFeatures(state: FireState): Feature[] {
  return (state.perimeter?.collection.features ?? []).flatMap((feature) => {
    const record = feature as { geometry?: unknown; properties?: Record<string, unknown> };
    if (!record.geometry) return [];
    const properties = record.properties ?? {};
    return [{
      type: 'Feature',
      properties: {
        layer: 'perimeter',
        name: `${state.incident.name} perimeter`,
        gisAcres: typeof properties.poly_GISAcres === 'number' ? round(properties.poly_GISAcres, 1) : null,
        mapMethod: typeof properties.poly_MapMethod === 'string' ? properties.poly_MapMethod : null,
        observedAt: state.perimeter?.observedAt ?? null,
        source: 'NIFC WFIGS current interagency perimeter'
      },
      geometry: record.geometry
    }];
  });
}

function windowDetections(detections: readonly Detection[], nowMs: number, hours: number): Detection[] {
  const since = nowMs - hours * HOUR_MS;
  let begin = detections.length;
  while (begin > 0 && detections[begin - 1]!.observedAtMs >= since) --begin;
  return detections.slice(Math.max(begin, detections.length - MAX_EXPORT_DETECTIONS));
}

function heatFeature(detection: Detection, nowMs: number, outside: boolean): Feature {
  const ageHours = round(Math.max(0, nowMs - detection.observedAtMs) / HOUR_MS, 1);
  return {
    type: 'Feature',
    properties: {
      layer: 'heat',
      ageClass: ageClassOf(ageHours).id,
      observedAt: observedAtOf(detection),
      ageHours,
      outsidePerimeter: outside,
      frpMw: detection.frp,
      confidence: detection.confidence,
      satellite: detection.satellite,
      dayNight: detection.dayNight,
      pixelMeters: HEAT_CELL_METERS,
      source: 'NASA FIRMS VIIRS NRT'
    },
    geometry: { type: 'Point', coordinates: [round(detection.lon, 5), round(detection.lat, 5)] }
  };
}

function outsideFeatures(outside: OutsideHeat | null): Feature[] {
  return (outside?.points ?? []).map((point) => ({
    type: 'Feature',
    properties: {
      layer: 'heat-outside-perimeter',
      ageClass: ageClassOf(point.ageHours).id,
      observedAt: point.observedAt,
      ageHours: point.ageHours,
      distanceKm: point.distanceKm,
      direction: point.direction,
      afterPerimeter: point.afterPerimeter,
      frpMw: point.frpMw,
      name: `${point.distanceKm} km ${point.direction} of the line`
    },
    geometry: { type: 'Point', coordinates: [round(point.longitude, 5), round(point.latitude, 5)] }
  }));
}

/** Smooth filled areas of the last 24 h of heat, banded by fire radiative power. */
function heatAreaFeatures(detections: readonly Detection[], nowMs: number): Feature[] {
  const areas = buildHeatAreas(detections.map((detection) => ({
    longitude: detection.lon,
    latitude: detection.lat,
    frpMw: detection.frp,
    confidence: detection.confidence,
    ageHours: Math.max(0, nowMs - detection.observedAtMs) / HOUR_MS
  })));
  return areas.features.map((feature) => ({
    type: 'Feature',
    properties: { ...feature.properties, name: feature.properties.label, windowHours: 24 },
    geometry: feature.geometry
  }));
}

function incidentFeature(state: FireState, situation: Situation | null): Feature {
  return {
    type: 'Feature',
    properties: {
      layer: 'incident',
      name: state.incident.name,
      irwinId: state.irwinId,
      reportedAcres: state.incident.sizeAcres,
      percentContained: state.incident.percentContained,
      discoveredAt: state.incident.discoveredAt,
      redFlagWarning: situation?.weather.redFlag ?? null
    },
    geometry: { type: 'Point', coordinates: state.incident.center }
  };
}

/**
 * The field export: current perimeter, VIIRS heat in the window tagged by age and by whether
 * it lies outside the line, and an incident point. `layer=outside` returns only the
 * outside-the-line cells (the map overlay).
 */
export function buildExport(state: FireState, request: ExportRequest, situation: Situation | null = null): ExportCollection {
  const nowMs = state.now.getTime();
  const detections = state.result.detections ?? [];
  const outside = outsideHeat(detections, state.polygons, state.perimeter?.observedAt ?? null, state.now, Math.min(request.hours, 72));
  const properties = {
    name: state.incident.name,
    generatedAt: state.now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    windowHours: request.hours,
    notes: situation?.notes ?? ['Not an official incident product. VIIRS points are 375 m pixel centres, not mapped edges.']
  };
  if (request.layer === 'outside') return { type: 'FeatureCollection', properties, features: outsideFeatures(outside) };
  const keyOf = heatCellKeyer(outside?.referenceLatitude ?? state.incident.center[1]);
  const outsideKeys = new Set((outside?.points ?? []).map((point) => keyOf(point.longitude, point.latitude)));
  const inWindow = windowDetections(detections, nowMs, request.hours);
  const heat = inWindow.map((detection) => heatFeature(detection, nowMs, outsideKeys.has(keyOf(detection.lon, detection.lat))));
  return {
    type: 'FeatureCollection',
    properties,
    features: [incidentFeature(state, situation), ...perimeterFeatures(state), ...heatAreaFeatures(inWindow, nowMs), ...heat]
  };
}

/* ------------------------------------------------------------------ KML ------------------ */

function xml(value: unknown): string {
  return String(value ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function coordinate(position: unknown): string {
  const [longitude, latitude] = position as [number, number];
  return `${round(longitude, 6)},${round(latitude, 6)},0`;
}

function ringKml(ring: unknown[]): string {
  return `<LinearRing><coordinates>${ring.map(coordinate).join(' ')}</coordinates></LinearRing>`;
}

function polygonKml(rings: unknown[][]): string {
  const [outer, ...holes] = rings;
  const inner = holes.map((ring) => `<innerBoundaryIs>${ringKml(ring)}</innerBoundaryIs>`).join('');
  return `<Polygon><outerBoundaryIs>${ringKml(outer ?? [])}</outerBoundaryIs>${inner}</Polygon>`;
}

function geometryKml(geometry: unknown): string {
  const record = geometry as { type?: string; coordinates?: unknown };
  if (record.type === 'Polygon') return polygonKml(record.coordinates as unknown[][]);
  if (record.type === 'MultiPolygon') {
    return `<MultiGeometry>${(record.coordinates as unknown[][][]).map(polygonKml).join('')}</MultiGeometry>`;
  }
  if (record.type === 'Point') return `<Point><coordinates>${coordinate(record.coordinates)}</coordinates></Point>`;
  return '';
}

/** A 375 m square around a pixel centre, so heat reads as ground area in KML viewers. */
function pixelKml(position: [number, number]): string {
  const halfLatitude = HEAT_CELL_METERS / 2000 / KM_PER_DEGREE_LATITUDE;
  const halfLongitude = halfLatitude / Math.max(0.2, Math.cos(position[1] * Math.PI / 180));
  const [x, y] = position;
  const ring = [[x - halfLongitude, y - halfLatitude], [x + halfLongitude, y - halfLatitude],
    [x + halfLongitude, y + halfLatitude], [x - halfLongitude, y + halfLatitude], [x - halfLongitude, y - halfLatitude]];
  return polygonKml([ring]);
}

function extendedData(properties: Record<string, unknown>): string {
  const entries = Object.entries(properties)
    .filter(([, value]) => value !== null && value !== undefined && typeof value !== 'object')
    .map(([name, value]) => `<Data name="${xml(name)}"><value>${xml(value)}</value></Data>`);
  return `<ExtendedData>${entries.join('')}</ExtendedData>`;
}

function placemark(feature: Feature, style: string, name: string, geometry: string): string {
  return `<Placemark><name>${xml(name)}</name><styleUrl>#${style}</styleUrl>${extendedData(feature.properties)}${geometry}</Placemark>`;
}

/** '#rrggbb' to KML 'aabbggrr'. */
function kmlColor(hex: string, alpha: string): string {
  return `${alpha}${hex.slice(5, 7)}${hex.slice(3, 5)}${hex.slice(1, 3)}`;
}

function heatAreaStyles(): string {
  return HEAT_BANDS.map((band) =>
    `<Style id="heat-area-${band.band}"><LineStyle><color>${kmlColor(band.color, 'ff')}</color><width>1.5</width></LineStyle>`
    + `<PolyStyle><color>${kmlColor(band.color, band.band === 0 ? '40' : '80')}</color></PolyStyle></Style>`).join('');
}

function styles(): string {
  const heat = AGE_CLASSES.map((entry) =>
    `<Style id="${entry.id}"><LineStyle><color>${entry.kmlColor}</color><width>1</width></LineStyle>`
    + `<PolyStyle><color>${entry.kmlColor}</color></PolyStyle></Style>`).join('');
  return '<Style id="perimeter"><LineStyle><color>ff00d7ff</color><width>3</width></LineStyle>'
    + '<PolyStyle><color>3300a5ff</color></PolyStyle></Style>'
    + '<Style id="outside"><LineStyle><color>ffff00ff</color><width>3</width></LineStyle>'
    + '<PolyStyle><color>990000ff</color></PolyStyle></Style>'
    + '<Style id="incident"><IconStyle><scale>1.1</scale></IconStyle></Style>'
    + heatAreaStyles()
    + heat;
}

function heatName(feature: Feature): string {
  const properties = feature.properties;
  const prefix = properties.outsidePerimeter ? 'Outside line: ' : '';
  return `${prefix}${String(properties.observedAt)} (${String(properties.ageHours)} h ago)`;
}

function heatPlacemark(feature: Feature): string {
  const position = (feature.geometry as { coordinates: [number, number] }).coordinates;
  const style = feature.properties.outsidePerimeter || feature.properties.layer === 'heat-outside-perimeter'
    ? 'outside'
    : String(feature.properties.ageClass);
  const name = feature.properties.layer === 'heat-outside-perimeter' ? String(feature.properties.name) : heatName(feature);
  return placemark(feature, style, name, pixelKml(position));
}

function folder(name: string, body: string): string {
  return body ? `<Folder><name>${xml(name)}</name>${body}</Folder>` : '';
}

function heatFolders(heat: Feature[]): string {
  return AGE_CLASSES.map((entry) => folder(
    entry.label,
    heat.filter((feature) => feature.properties.ageClass === entry.id).map(heatPlacemark).join('')
  )).join('');
}

/** KML 2.2 for ATAK/WinTAK, Avenza Maps, Google Earth and ArcGIS. Heat is drawn as 375 m pixels. */
export function toKml(collection: ExportCollection): string {
  const byLayer = (layer: string): Feature[] => collection.features.filter((feature) => feature.properties.layer === layer);
  const incident = byLayer('incident')
    .map((feature) => placemark(feature, 'incident', String(feature.properties.name), geometryKml(feature.geometry)))
    .join('');
  const perimeter = byLayer('perimeter')
    .map((feature) => placemark(feature, 'perimeter', String(feature.properties.name), geometryKml(feature.geometry)))
    .join('');
  const outside = byLayer('heat-outside-perimeter').map(heatPlacemark).join('');
  const areas = byLayer('heat-area')
    .map((feature) => placemark(feature, `heat-area-${String(feature.properties.band)}`, String(feature.properties.name), geometryKml(feature.geometry)))
    .join('');
  const notes = (collection.properties.notes as string[] | undefined ?? []).join(' ');
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<kml xmlns="http://www.opengis.net/kml/2.2"><Document>'
    + `<name>${xml(collection.properties.name)} (${xml(collection.properties.generatedAt)})</name>`
    + `<description>${xml(notes)}</description>${styles()}${incident}`
    + folder('Current perimeter', perimeter)
    + folder('Heat outside the perimeter', outside)
    + folder('Heat areas, last 24 h, by intensity', areas)
    + heatFolders(byLayer('heat'))
    + '</Document></kml>\n';
}

export function exportFilename(name: string, generatedAt: string, request: ExportRequest): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'fire';
  const stamp = generatedAt.slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
  const suffix = request.layer === 'outside' ? '-outside' : '';
  return `${slug}-${stamp}z-${request.hours}h${suffix}.${request.format}`;
}

/** KML and KMZ always download; GeoJSON downloads unless it is the map's outside-heat overlay. */
export async function exportResponse(collection: ExportCollection, request: ExportRequest): Promise<Response> {
  const headers = new Headers({ 'Cache-Control': `public, max-age=${EXPORT_CACHE_SECONDS}` });
  const download = request.format !== 'geojson' || request.layer === 'all';
  if (download) {
    const filename = exportFilename(String(collection.properties.name), String(collection.properties.generatedAt), request);
    headers.set('Content-Disposition', `attachment; filename="${filename}"`);
  }
  if (request.format === 'kml') {
    headers.set('Content-Type', 'application/vnd.google-earth.kml+xml; charset=utf-8');
    return new Response(toKml(collection), { headers });
  }
  if (request.format === 'kmz') {
    headers.set('Content-Type', 'application/vnd.google-earth.kmz');
    const generated = new Date(String(collection.properties.generatedAt));
    return new Response(await kmzOf(toKml(collection), Number.isFinite(generated.getTime()) ? generated : new Date()), { headers });
  }
  headers.set('Content-Type', 'application/geo+json; charset=utf-8');
  return new Response(JSON.stringify(collection), { headers });
}
