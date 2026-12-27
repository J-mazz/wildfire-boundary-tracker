// Situation panel: untrusted /api/situation validation, field text, and DOM rendering.
const assert = require('node:assert/strict');
const path = require('node:path');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const outfile = path.join(root, 'build', 'tests', 'situation-panel.cjs');
buildSync({
  entryPoints: [path.join(root, 'src/ts/situation/SituationPanel.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile
});
const modelOutfile = path.join(root, 'build', 'tests', 'situation-model.cjs');
buildSync({
  entryPoints: [path.join(root, 'src/ts/situation/situationModel.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: modelOutfile
});
const { SituationPanel } = require(outfile);
const model = require(modelOutfile);

const body = (overrides = {}) => ({
  version: '1',
  generatedAt: '2026-07-25T12:00:00Z',
  incident: { reportedAcres: 2400, percentContained: 15 },
  perimeter: { observedAt: '2026-07-24T06:00:00.000Z', ageHours: 30, gisAcres: 2471.1 },
  heat: {
    status: 'ok',
    newestObservedAt: '2026-07-25T10:00:00Z',
    newestAgeHours: 2,
    last24h: 1234,
    outsidePerimeter: {
      cellCount: 3,
      cellsSincePerimeter: 2,
      maxDistanceKm: 3.04,
      directions: [{ direction: 'NE', cells: 2 }, { direction: 'N', cells: 1 }, { nope: true }]
    }
  },
  growth: { cellAcres: 34.7, days: [1, 2, 3, 4, 5, 6].map((day) => ({ date: `2026-07-2${day}`, newCells: day * 10 })) },
  weather: {
    status: 'ok',
    redFlag: true,
    alerts: [
      { event: 'Red Flag Warning', ends: '2026-07-26T03:00:00.000Z', fireWeather: true },
      { event: 'Air Quality Alert', fireWeather: false },
      { headline: 'missing event' }
    ]
  },
  notes: ['Not an official incident product.', 42],
  ...overrides
});

// ------------------------------------------------------------- validation and text
const view = model.parseSituation(body());
assert.equal(view.weather.alerts.length, 2, 'alerts without an event are dropped');
assert.deepEqual(view.heat.outside.directions, ['NE', 'N']);
assert.deepEqual(view.notes, ['Not an official incident product.']);
assert.throws(() => model.parseSituation({ version: '2' }), /Situation response is invalid/);
assert.throws(() => model.parseSituation(null), /Situation response is invalid/);

assert.equal(model.sizeText(view), '2,400 ac · 15% contained');
assert.equal(model.perimeterText(view), '2,471 ac mapped, 30 h ago');
assert.equal(model.passText(view), '2 h ago');
assert.equal(model.heatText(view), '1,234 detections');
assert.equal(model.outsideText(view), '3 heat cells toward NE, N, up to 3.0 km out (2 since it was mapped)');
assert.equal(model.growthText(view), '07-22: 20 · 07-23: 30 · 07-24: 40 · 07-25: 50 · 07-26: 60');
assert.equal(model.alertText(view.weather.alerts[0], 'America/Los_Angeles'), 'Red Flag Warning until Sat, 8:00 PM PDT');
assert.equal(model.alertText(view.weather.alerts[1]), 'Air Quality Alert');
assert.equal(model.formatAge(0.4), 'under 1 h ago');
assert.equal(model.formatAge(72), '3 d ago');

const quiet = model.parseSituation(body({
  perimeter: null,
  heat: { status: 'unavailable', last24h: 0, outsidePerimeter: null },
  weather: { status: 'unavailable', alerts: [] }
}));
assert.equal(model.perimeterText(quiet), 'No public perimeter');
assert.equal(model.outsideText(quiet), 'Needs a perimeter to measure');
assert.equal(model.passText(quiet), 'Satellite data unavailable');
const none = model.parseSituation(body({ heat: { ...body().heat, outsidePerimeter: { cellCount: 0, directions: [] } } }));
assert.equal(model.outsideText(none), 'None in the last 24 h');

// ------------------------------------------------------------- DOM
class FakeElement {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.textContent = '';
    this.hidden = true;
    this.dataset = {};
    this.attributes = new Map();
    this.href = '';
  }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attributes.set(name, value); }
}
const ids = [
  'situation', 'fire-weather-banner', 'situation-alerts', 'situation-notes', 'situation-size',
  'situation-perimeter', 'situation-pass', 'situation-heat', 'situation-outside', 'situation-growth',
  'export-kmz-24', 'export-kmz-72', 'export-kml-24', 'export-geojson-24'
];
const elements = new Map(ids.map((id) => [id, new FakeElement(id)]));
const document = {
  getElementById: (id) => elements.get(id) ?? null,
  createElement: (tagName) => new FakeElement(tagName)
};
const fire = 'irwin:01234567-89ab-cdef-0123-456789abcdef';

void (async () => {
  let now = 1_000_000;
  const requests = [];
  const panel = new SituationPanel(fire, document, async (url) => {
    requests.push(url);
    return new Response(JSON.stringify(body()));
  }, () => now);
  assert.equal(elements.get('export-kmz-72').href, `./api/export?fire=${encodeURIComponent(fire)}&format=kmz&hours=72`);
  assert.equal(elements.get('export-kml-24').href, `./api/export?fire=${encodeURIComponent(fire)}&format=kml&hours=24`);
  assert.equal(elements.get('export-kmz-24').attributes.get('download'), '');

  await panel.refresh();
  assert.deepEqual(requests, [`./api/situation?fire=${encodeURIComponent(fire)}`]);
  assert.equal(elements.get('situation').hidden, false);
  assert.match(elements.get('situation-outside').textContent, /^3 heat cells toward NE/);
  assert.equal(elements.get('situation-outside').dataset.alert, 'true');
  assert.equal(elements.get('fire-weather-banner').hidden, false);
  assert.equal(elements.get('fire-weather-banner').dataset.level, 'red-flag');
  assert.match(elements.get('fire-weather-banner').textContent, /^Red Flag Warning until /);
  assert.equal(elements.get('situation-alerts').children.length, 2);
  assert.equal(elements.get('situation-notes').children[0].textContent, 'Not an official incident product.');

  await panel.refresh();
  assert.equal(requests.length, 1, 'refreshes are throttled between catalog polls');
  now += 121_000;
  await panel.refresh();
  assert.equal(requests.length, 2);

  const failing = new SituationPanel(fire, document, async () => new Response('', { status: 503 }), () => now);
  const originalWarn = console.warn;
  console.warn = () => {};
  await failing.refresh(true);
  console.warn = originalWarn;
  assert.equal(elements.get('situation-outside').textContent, 'Situation summary unavailable right now');

  const calm = new SituationPanel(fire, document, async () => new Response(JSON.stringify(body({
    weather: { status: 'ok', redFlag: false, alerts: [] }
  }))), () => now);
  await calm.refresh(true);
  assert.equal(elements.get('fire-weather-banner').hidden, true);
  assert.equal(elements.get('situation-alerts').children[0].textContent, 'No active NWS alerts at the origin');

  const offline = new SituationPanel(fire, document, async () => new Response(JSON.stringify(body()), {
    headers: { 'X-Offline-Copy': '1' }
  }), () => now);
  await offline.refresh(true);
  assert.equal(
    elements.get('situation-notes').children[0].textContent,
    'Offline copy from 2026-07-25 12:00 UTC. Reconnect for current data.'
  );

  console.log('Situation panel validation, text, and rendering passed.');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
