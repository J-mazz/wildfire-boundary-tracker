/** Client view of GET /api/situation. Only the fields the panel reads are validated. */
export interface SituationAlert {
  event: string;
  headline: string | null;
  ends: string | null;
  fireWeather: boolean;
}

export interface SituationView {
  generatedAt: string;
  reportedAcres: number | null;
  percentContained: number | null;
  perimeter: { observedAt: string | null; ageHours: number | null; gisAcres: number | null } | null;
  heat: {
    available: boolean;
    newestObservedAt: string | null;
    newestAgeHours: number | null;
    last24h: number;
    outside: { cellCount: number; cellsSincePerimeter: number; maxDistanceKm: number | null; directions: string[] } | null;
  };
  growth: { cellAcres: number; days: Array<{ date: string; newCells: number }> };
  weather: { checked: boolean; redFlag: boolean; alerts: SituationAlert[] };
  notes: string[];
}

type UnknownRecord = Record<string, unknown>;

function record(value: unknown): UnknownRecord | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as UnknownRecord : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function parsePerimeter(value: unknown): SituationView['perimeter'] {
  const perimeter = record(value);
  if (!perimeter) return null;
  return {
    observedAt: stringOrNull(perimeter.observedAt),
    ageHours: numberOrNull(perimeter.ageHours),
    gisAcres: numberOrNull(perimeter.gisAcres)
  };
}

function parseOutside(value: unknown): SituationView['heat']['outside'] {
  const outside = record(value);
  const cellCount = numberOrNull(outside?.cellCount);
  if (!outside || cellCount === null) return null;
  return {
    cellCount,
    cellsSincePerimeter: numberOrNull(outside.cellsSincePerimeter) ?? 0,
    maxDistanceKm: numberOrNull(outside.maxDistanceKm),
    directions: list(outside.directions).flatMap((entry) => {
      const direction = stringOrNull(record(entry)?.direction);
      return direction ? [direction] : [];
    })
  };
}

function parseHeat(value: unknown): SituationView['heat'] {
  const heat = record(value) ?? {};
  return {
    available: heat.status === 'ok',
    newestObservedAt: stringOrNull(heat.newestObservedAt),
    newestAgeHours: numberOrNull(heat.newestAgeHours),
    last24h: numberOrNull(heat.last24h) ?? 0,
    outside: parseOutside(heat.outsidePerimeter)
  };
}

function parseAlert(value: unknown): SituationAlert[] {
  const alert = record(value);
  const event = stringOrNull(alert?.event);
  if (!alert || !event) return [];
  return [{ event, headline: stringOrNull(alert.headline), ends: stringOrNull(alert.ends), fireWeather: alert.fireWeather === true }];
}

function parseGrowth(value: unknown): SituationView['growth'] {
  const growth = record(value) ?? {};
  return {
    cellAcres: numberOrNull(growth.cellAcres) ?? 34.7,
    days: list(growth.days).flatMap((entry) => {
      const day = record(entry);
      const date = stringOrNull(day?.date);
      const newCells = numberOrNull(day?.newCells);
      return date && newCells !== null ? [{ date, newCells }] : [];
    })
  };
}

/** Validates an untrusted /api/situation body; throws only when it is not a situation at all. */
export function parseSituation(value: unknown): SituationView {
  const body = record(value);
  if (!body || body.version !== '1' || typeof body.generatedAt !== 'string') {
    throw new Error('Situation response is invalid.');
  }
  const incident = record(body.incident) ?? {};
  const weather = record(body.weather) ?? {};
  return {
    generatedAt: body.generatedAt,
    reportedAcres: numberOrNull(incident.reportedAcres),
    percentContained: numberOrNull(incident.percentContained),
    perimeter: parsePerimeter(body.perimeter),
    heat: parseHeat(body.heat),
    growth: parseGrowth(body.growth),
    weather: {
      checked: weather.status === 'ok',
      redFlag: weather.redFlag === true,
      alerts: list(weather.alerts).flatMap(parseAlert)
    },
    notes: list(body.notes).flatMap((note) => typeof note === 'string' ? [note] : [])
  };
}

/* ------------------------------------------------------------- text the panel shows */

export function formatAge(hours: number | null): string {
  if (hours === null) return 'unknown age';
  if (hours < 1) return 'under 1 h ago';
  return hours < 48 ? `${Math.round(hours)} h ago` : `${Math.round(hours / 24)} d ago`;
}

function acres(value: number): string {
  return `${Math.round(value).toLocaleString('en-US')} ac`;
}

export function sizeText(view: SituationView): string {
  const reported = view.reportedAcres === null ? 'Size not reported' : acres(view.reportedAcres);
  return view.percentContained === null ? reported : `${reported} · ${Math.round(view.percentContained)}% contained`;
}

export function perimeterText(view: SituationView): string {
  if (!view.perimeter) return 'No public perimeter';
  const size = view.perimeter.gisAcres === null ? 'Mapped' : `${acres(view.perimeter.gisAcres)} mapped`;
  return `${size}, ${formatAge(view.perimeter.ageHours)}`;
}

export function passText(view: SituationView): string {
  if (!view.heat.available) return 'Satellite data unavailable';
  if (!view.heat.newestObservedAt) return 'No detections yet';
  return formatAge(view.heat.newestAgeHours);
}

export function heatText(view: SituationView): string {
  if (!view.heat.available) return '—';
  return `${view.heat.last24h.toLocaleString('en-US')} detections`;
}

export function outsideText(view: SituationView): string {
  const outside = view.heat.outside;
  if (!view.perimeter) return 'Needs a perimeter to measure';
  if (!view.heat.available || !outside) return '—';
  if (outside.cellCount === 0) return 'None in the last 24 h';
  const cells = `${outside.cellCount} heat cell${outside.cellCount === 1 ? '' : 's'}`;
  const toward = outside.directions.length > 0 ? ` toward ${outside.directions.slice(0, 2).join(', ')}` : '';
  const furthest = outside.maxDistanceKm === null ? '' : `, up to ${outside.maxDistanceKm.toFixed(1)} km out`;
  const fresh = outside.cellsSincePerimeter > 0 ? ` (${outside.cellsSincePerimeter} since it was mapped)` : '';
  return `${cells}${toward}${furthest}${fresh}`;
}

export function growthText(view: SituationView, days = 5): string {
  const recent = view.growth.days.slice(-days);
  if (recent.length === 0) return '—';
  return recent.map((day) => `${day.date.slice(5)}: ${day.newCells}`).join(' · ');
}

export function alertText(alert: SituationAlert, timeZone?: string): string {
  if (!alert.ends) return alert.event;
  const until = new Intl.DateTimeFormat('en-US', {
    weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short', ...(timeZone ? { timeZone } : {})
  }).format(new Date(alert.ends));
  return `${alert.event} until ${until}`;
}
