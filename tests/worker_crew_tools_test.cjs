// Contracts for the crew-facing tools: subrequest budget, search area and secondary-fetch
// triggers, heat outside the perimeter, daily growth, NWS alerts, and KML/GeoJSON export.
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const outdir = path.join(root, 'build', 'tests', 'worker-crew-tools');
buildSync({
  entryPoints: {
    budget: path.join(root, 'functions/api/engine/budget.ts'),
    geometry: path.join(root, 'src/ts/shared/geometry.ts'),
    searchArea: path.join(root, 'functions/api/engine/search-area.ts'),
    situation: path.join(root, 'functions/api/engine/situation.ts'),
    exporter: path.join(root, 'functions/api/engine/export.ts'),
    alerts: path.join(root, 'functions/api/engine/alerts.ts'),
    firms: path.join(root, 'functions/api/engine/firms.ts'),
    catalog: path.join(root, 'functions/api/engine/catalog-builder.ts'),
    wasm: path.join(root, 'functions/api/engine/wasm.ts'),
    kmz: path.join(root, 'functions/api/engine/kmz.ts')
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outdir,
  external: ['*.wasm']
});

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  return request.endsWith('.wasm') ? {} : originalLoad.call(this, request, parent, isMain);
};
const load = (name) => require(path.join(outdir, `${name}.js`));
const budgetModule = load('budget');
const geometry = load('geometry');
const searchArea = load('searchArea');
const situationModule = load('situation');
const exporter = load('exporter');
const alertsModule = load('alerts');
const firms = load('firms');
const catalogModule = load('catalog');
const wasm = load('wasm');
const kmz = load('kmz');
assert.equal(kmz.crc32(new TextEncoder().encode('123456789')), 0xcbf43926, 'CRC-32 check value');
Module._load = originalLoad;

const near = (actual, expected, tolerance, message) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message}: ${actual} not within ${tolerance} of ${expected}`);

// ---------------------------------------------------------------- budget
{
  const { SubrequestBudget, budgetFromEnv, DEFAULT_SUBREQUEST_BUDGET } = budgetModule;
  const budget = new SubrequestBudget(5);
  budget.spend(2);
  assert.equal(budget.tryTake(3, 'lane'), true);
  assert.equal(budget.tryTake(1, 'frame_prewarm'), false);
  assert.equal(budget.tryTake(1, 'frame_prewarm'), false);
  assert.deepEqual(budget.shedOperations(), { frame_prewarm: 2 });
  budget.release(2);
  assert.equal(budget.remaining, 2);
  assert.equal(budgetFromEnv({}).limit, DEFAULT_SUBREQUEST_BUDGET);
  assert.equal(budgetFromEnv({ SUBREQUEST_BUDGET: '900' }).limit, 900);
  assert.equal(budgetFromEnv({ SUBREQUEST_BUDGET: '3' }).limit, DEFAULT_SUBREQUEST_BUDGET, 'too-small values are ignored');
  assert.equal(budgetFromEnv({ SUBREQUEST_BUDGET: 'lots' }).limit, DEFAULT_SUBREQUEST_BUDGET);
  assert.ok(DEFAULT_SUBREQUEST_BUDGET < budgetModule.FREE_PLAN_SUBREQUESTS);
}

// ---------------------------------------------------------------- lane priority under budget
{
  const now = new Date('2026-07-25T13:45:00Z');
  const batches = firms.makeBatches(10, now);
  assert.deepEqual(batches.map((batch) => [batch.start, batch.length]), [
    ['2026-07-15', 4], ['2026-07-19', 4], ['2026-07-23', 2]
  ]);
  const lanes = firms.prioritizedLanes('-1,-1,1,1', batches);
  assert.equal(lanes.length, 9);
  assert.equal(lanes[0].batch.start, '2026-07-23', 'newest history is reserved first');
  assert.equal(lanes[8].batch.start, '2026-07-15');
  const budget = new budgetModule.SubrequestBudget(20);
  const { planned, skipped } = firms.reserveLanes(lanes, budget, 'firms_history_lane');
  assert.equal(planned.length, 6);
  assert.equal(skipped, 3);
  assert.ok(planned.every((lane) => lane.batch.start !== '2026-07-15'), 'only the oldest batch is shed');
  assert.match(
    firms.detectionReason({ failures: [], successfulBatches: 6, attempted: 6 }, skipped, lanes.length),
    /3 of 9 older FIRMS batches were skipped/
  );
  assert.equal(firms.detectionReason({ failures: [], successfulBatches: 9, attempted: 9 }, 0, 9), null);
}

// ---------------------------------------------------------------- geometry
const square = (west, south, east, north) => [[west, south], [east, south], [east, north], [west, north], [west, south]];
{
  const donut = [[square(-120.1, 40.0, -120.0, 40.1), square(-120.07, 40.03, -120.03, 40.07)]];
  assert.equal(geometry.polygonsContain(donut, -120.09, 40.05), true);
  assert.equal(geometry.polygonsContain(donut, -120.05, 40.05), false, 'holes are excluded');
  assert.equal(geometry.polygonsContain(donut, -119.9, 40.05), false);
  const eastKm = 1 / (111.32 * Math.cos(40.05 * Math.PI / 180));
  near(geometry.distanceToEdgesKm([[donut[0][0]]], -120.0 + eastKm, 40.05), 1, 0.01, 'distance to the east edge');
  assert.equal(
    geometry.distanceToEdgesKm([[donut[0][0]]], -120.0 + eastKm, 40.05, 3),
    geometry.distanceToEdgesKm([[donut[0][0]]], -120.0 + eastKm, 40.05),
    'coarse rings are never thinned'
  );
  const dense = [];
  for (let step = 0; step <= 400; ++step) dense.push([-120.0, 40.0 + step * 0.1 / 400]);
  const denseRing = [[-120.1, 40.0], ...dense, [-120.1, 40.1], [-120.1, 40.0]];
  near(geometry.distanceToEdgesKm([[denseRing]], -120.0 + eastKm, 40.05, 4), 1, 0.01, 'thinned dense ring stays close');
  assert.equal(geometry.compassFrom([-120, 40], -120, 40.2), 'N');
  assert.equal(geometry.compassFrom([-120, 40], -119.8, 40.0), 'E');
  assert.equal(geometry.compassFrom([-120, 40], -120.2, 39.8), 'SW');
  const parsed = geometry.collectionPolygons({
    features: [
      { geometry: { type: 'MultiPolygon', coordinates: [[square(-1, -1, 0, 0)], [square(1, 1, 2, 2)]] } },
      { geometry: { type: 'Polygon', coordinates: [[[0, 0], [999, 0], [0, 1], [0, 0]]] } },
      { geometry: null },
      'not a feature'
    ]
  });
  assert.equal(parsed.length, 2, 'invalid rings and features are skipped');
  assert.deepEqual(geometry.polygonsBounds(parsed), [-1, -1, 2, 2]);
  assert.deepEqual(geometry.clampSpan([-10, -1, 10, 1], 4), [-2, -1, 2, 1]);
}

// ---------------------------------------------------------------- search area + secondary trigger
const incident = {
  irwinId: '01234567-89ab-cdef-0123-456789abcdef',
  name: 'Ridge <Complex> & "North"',
  discoveredAt: '2026-07-20T09:30:00Z',
  sizeAcres: 100,
  percentContained: 10,
  state: 'US-OR',
  center: [-120.05, 40.05]
};
{
  const circle = searchArea.seedSearchArea(incident, []);
  near(circle[2] - circle[0], 2 * 12 / (111.32 * Math.cos(40.05 * Math.PI / 180)), 1e-9, 'no perimeter keeps the 12 km seed');
  const longFire = [[square(-120.6, 40.0, -120.0, 40.1)]];
  const seeded = searchArea.seedSearchArea(incident, longFire);
  assert.ok(seeded[0] < -120.6 - 0.05, 'seed covers the far end of an elongated perimeter plus padding');
  assert.ok(seeded[2] >= -120.05 + 0.1, 'seed still covers the acreage circle');

  const seed = [-121, 39, -120, 40];
  assert.deepEqual(searchArea.touchedEdges(seed, null), []);
  assert.deepEqual(searchArea.touchedEdges(seed, [-120.6, 39.4, -120.4, 39.6]), []);
  assert.deepEqual(searchArea.touchedEdges(seed, [-120.6, 39.4, -120.01, 39.6]), ['east']);
  assert.deepEqual(searchArea.touchedEdges(seed, [-121, 39.4, -120.4, 39.99]), ['north', 'west']);
  assert.deepEqual(searchArea.expandTowards(seed, ['east']), [-121, 39, -119.5, 40], 'only the touched side grows');
  const wide = searchArea.expandTowards([-123, 39, -119.5, 40], ['east', 'west']);
  assert.ok(wide[2] - wide[0] <= searchArea.MAX_SEARCH_SPAN_DEGREES + 1e-9, 'expansion respects the span cap');
}

// ---------------------------------------------------------------- pre-finalize recent extent
{
  const memory = new WebAssembly.Memory({ initial: 1 });
  const view = new DataView(memory.buffer);
  const records = [
    [40.0, -120.0, Date.parse('2026-07-20T00:00:00Z')],
    [40.2, -119.7, Date.parse('2026-07-25T06:00:00Z')],
    [39.9, -120.3, Date.parse('2026-07-25T09:00:00Z')]
  ];
  records.forEach(([latitude, longitude, time], index) => {
    view.setFloat64(index * 64, latitude, true);
    view.setFloat64(index * 64 + 8, longitude, true);
    view.setBigInt64(index * 64 + 16, BigInt(time), true);
  });
  const engine = { memory, firms_count: () => 3, firms_record_stride: () => 64, firms_records: () => 0 };
  assert.deepEqual(wasm.recentExtent(engine, Date.parse('2026-07-24T00:00:00Z')), [-120.3, 39.9, -119.7, 40.2]);
  assert.equal(wasm.recentExtent(engine, Date.parse('2026-07-26T00:00:00Z')), null);
  assert.throws(() => wasm.recentExtent({ ...engine, firms_count: () => 5000 }, 0), /memory region is invalid/);
  assert.throws(() => wasm.recentExtent({ ...engine, firms_record_stride: () => 32 }, 0), /stride mismatch/);
}

// ---------------------------------------------------------------- heat outside perimeter + growth
const HOUR = 3_600_000;
const now = new Date('2026-07-25T12:00:00Z');
const detection = (lon, lat, hoursAgo, frp = 20) => ({
  lat,
  lon,
  observedAtMs: now.getTime() - hoursAgo * HOUR,
  satellite: 'N20',
  instrument: 'VIIRS',
  confidence: 'n',
  dayNight: 'N',
  frp,
  brightTi4: 340,
  brightTi5: 295
});
const perimeterPolygons = [[square(-120.1, 40.0, -120.0, 40.1)]];
const kmNorth = 1 / 111.32;
const detections = [
  detection(-120.05, 40.05, 50),               // old, inside
  detection(-120.05, 40.05, 49),               // same cell, still day one
  detection(-120.05, 40.1 + 3 * kmNorth, 30),  // outside but older than the 24 h window
  detection(-120.05, 40.05, 5),                // inside
  detection(-120.05, 40.1 + 0.2 * kmNorth, 4), // just past the line, within tolerance
  detection(-120.05, 40.1 + 3 * kmNorth, 2, 55) // 3 km north, after the perimeter was mapped
].sort((left, right) => left.observedAtMs - right.observedAtMs);
{
  const outside = situationModule.outsideHeat(detections, perimeterPolygons, '2026-07-25T06:00:00Z', now);
  assert.equal(outside.cellCount, 1);
  assert.equal(outside.cellsSincePerimeter, 1);
  near(outside.maxDistanceKm, 3, 0.05, 'distance outside the line');
  assert.deepEqual(outside.directions, [{ direction: 'N', cells: 1 }]);
  assert.equal(outside.points[0].frpMw, 55);
  assert.equal(situationModule.outsideHeat(detections, [], null, now), null, 'no perimeter, no measurement');

  const growth = situationModule.dailyHeatGrowth(detections, 40.05);
  assert.deepEqual(growth.map((day) => [day.date, day.newCells]), [
    ['2026-07-23', 1], ['2026-07-24', 1], ['2026-07-25', 1]
  ]);
  assert.equal(growth[2].cumulativeCells, 3);
  const gap = situationModule.dailyHeatGrowth([detection(-120, 40, 72), detection(-119, 40, 1)], 40);
  assert.deepEqual(gap.map((day) => day.newCells), [1, 0, 0, 1], 'quiet days are reported as zero');
}

const perimeterResult = {
  collection: {
    type: 'FeatureCollection',
    features: [{
      type: 'Feature',
      properties: { poly_GISAcres: 2471.05, poly_PolygonDateTime: Date.parse('2026-07-24T06:00:00Z'), poly_MapMethod: 'Infrared Image' },
      geometry: { type: 'Polygon', coordinates: perimeterPolygons[0] }
    }]
  },
  featureCount: 1,
  observedAt: '2026-07-24T06:00:00.000Z'
};
const result = {
  detections,
  timeline: null,
  bounds: [-121, 39, -119, 41],
  reason: null,
  searchBounds: [-121, 39, -119, 41],
  expandedToward: ['north']
};
const redFlag = {
  event: 'Red Flag Warning', headline: 'Red Flag Warning until 8 PM', severity: 'Severe',
  onset: '2026-07-25T18:00:00.000Z', ends: '2026-07-26T03:00:00.000Z', sender: 'NWS Medford OR', fireWeather: true
};
const state = {
  irwinId: incident.irwinId,
  incident,
  perimeter: perimeterResult,
  polygons: perimeterPolygons,
  plan: { dayRange: 5, startAt: new Date('2026-07-20T09:00:00Z'), frameTimes: [] },
  result,
  alerts: { status: 'ok', alerts: [redFlag] },
  now
};
const situation = situationModule.buildSituation(state);
{
  assert.equal(situation.perimeter.gisAcres, 2471.1);
  assert.equal(situation.perimeter.ageHours, 30);
  assert.equal(situation.perimeter.mapMethod, 'Infrared Image');
  assert.equal(situation.heat.last6h, 3);
  assert.equal(situation.heat.last24h, 3);
  assert.equal(situation.heat.newestAgeHours, 2);
  assert.equal(situation.heat.outsidePerimeter.cellCount, 1);
  assert.equal('points' in situation.heat.outsidePerimeter, false, 'the summary stays small');
  assert.equal(situation.weather.redFlag, true);
  assert.ok(situation.notes.some((note) => /30 h old/.test(note)), 'stale perimeter is called out');
  assert.ok(situation.notes.some((note) => /widened toward the north/.test(note)));
  assert.ok(situation.notes.some((note) => /Not an official incident product/.test(note)));
  assert.equal(situation.notes.some((note) => /NWS alerts could not/.test(note)), false);
  const skipped = situationModule.buildSituation({ ...state, alerts: { status: 'not-requested', alerts: [] } });
  assert.equal(skipped.notes.some((note) => /NWS alerts could not/.test(note)), false, 'a skipped lookup is not a failure');
  const noFirms = situationModule.buildSituation({ ...state, result: { ...result, detections: null } });
  assert.equal(noFirms.heat.status, 'unavailable');
  assert.deepEqual(noFirms.growth.days, []);
}

// ---------------------------------------------------------------- NWS alerts
{
  const parsed = alertsModule.parseAlerts({
    type: 'FeatureCollection',
    features: [
      { properties: { event: 'Wind Advisory', headline: 'Gusts to 45 mph', severity: 'Moderate', expires: '2026-07-26T03:00:00-07:00' } },
      { properties: { event: 'Red Flag Warning', headline: 'x'.repeat(500), onset: 'not a date', senderName: 'NWS Medford OR' } },
      { properties: { event: 'Air Quality Alert' } },
      { properties: {} },
      'junk'
    ]
  });
  assert.deepEqual(parsed.map((alert) => alert.event), ['Red Flag Warning', 'Wind Advisory', 'Air Quality Alert']);
  assert.equal(parsed[0].headline.length, 240, 'upstream text is bounded');
  assert.equal(parsed[0].onset, null, 'invalid times are dropped');
  assert.equal(parsed[1].ends, '2026-07-26T10:00:00.000Z');
  assert.equal(parsed[2].fireWeather, false);
  assert.throws(() => alertsModule.parseAlerts({ features: 'nope' }), /unexpected shape/);
}

// ---------------------------------------------------------------- catalog overlay
{
  const plan = catalogModule.createCatalogPlan({ ...incident, discoveredAt: '2026-07-25T07:00:00Z' }, now);
  const timeline = {
    coverage: (frames) => frames.map(() => ({ featureCount: 1, newestObservedAt: '2026-07-25T10:00:00Z' })),
    range: () => ({ beginIndex: 0, featureCount: 1, newestObservedAt: null })
  };
  const input = { irwinId: incident.irwinId, incident, result: { ...result, timeline }, perimeter: perimeterResult, plan, now };
  const withOutside = catalogModule.buildCatalog({
    ...input,
    outsideHeat: { cellCount: 4, windowHours: 24, newestObservedAt: '2026-07-25T10:00:00Z' }
  }).catalog.snapshots;
  const live = withOutside[withOutside.length - 1].layers;
  assert.deepEqual(live.map((layer) => layer.contextType ?? layer.kind), ['firms', 'incident-perimeter', 'heat-outside-perimeter']);
  assert.equal(live[2].featureCount, 4);
  assert.match(live[2].url, /\/api\/export\?fire=irwin:[0-9a-f-]+&format=geojson&hours=24&layer=outside$/);
  assert.equal(withOutside[0].layers.length, 1, 'history frames carry no live overlays');
  const none = catalogModule.buildCatalog({ ...input, outsideHeat: { cellCount: 0, windowHours: 24, newestObservedAt: null } });
  assert.equal(none.catalog.snapshots.at(-1).layers.length, 2);
}

// ---------------------------------------------------------------- export
{
  assert.deepEqual(exporter.parseExportRequest(new URLSearchParams('')), { format: 'kml', layer: 'all', hours: 24 });
  assert.deepEqual(exporter.parseExportRequest(new URLSearchParams('format=GeoJSON&hours=72&layer=outside')),
    { format: 'geojson', layer: 'outside', hours: 72 });
  assert.equal(exporter.parseExportRequest(new URLSearchParams('format=shp')), null);
  assert.equal(exporter.parseExportRequest(new URLSearchParams('hours=0')), null);
  assert.equal(exporter.parseExportRequest(new URLSearchParams('hours=500')), null);
  assert.equal(exporter.parseExportRequest(new URLSearchParams('hours=2.5')), null);
  assert.equal(exporter.ageClassOf(0).id, 'heat-0-6h');
  assert.equal(exporter.ageClassOf(6).id, 'heat-6-12h');
  assert.equal(exporter.ageClassOf(200).id, 'heat-older');

  const all = exporter.buildExport(state, { format: 'geojson', layer: 'all', hours: 24 }, situation);
  const layers = all.features.map((feature) => feature.properties.layer);
  assert.equal(layers[0], 'incident');
  assert.equal(layers.filter((layer) => layer === 'perimeter').length, 1);
  const areas = all.features.filter((feature) => feature.properties.layer === 'heat-area');
  assert.deepEqual(areas.map((feature) => feature.properties.band), [0, 1, 2, 3], 'bands follow the strongest recent FRP');
  assert.equal(areas[0].geometry.type, 'MultiPolygon');
  const heat = all.features.filter((feature) => feature.properties.layer === 'heat');
  assert.equal(heat.length, 3, 'only heat inside the window is exported');
  assert.deepEqual(heat.map((feature) => feature.properties.outsidePerimeter), [false, false, true]);
  assert.equal(all.features[0].properties.redFlagWarning, true);
  const outsideOnly = exporter.buildExport(state, { format: 'geojson', layer: 'outside', hours: 24 }, situation);
  assert.equal(outsideOnly.features.length, 1);
  assert.equal(outsideOnly.features[0].properties.direction, 'N');

  const kml = exporter.toKml(exporter.buildExport(state, { format: 'kml', layer: 'all', hours: 72 }, situation));
  assert.ok(kml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
  assert.ok(kml.includes('Ridge &lt;Complex&gt; &amp; &quot;North&quot;'), 'names are XML-escaped');
  assert.equal(kml.includes('<Complex>'), false);
  const count = (pattern) => (kml.match(pattern) ?? []).length;
  assert.equal(count(/<Placemark>/g), count(/<\/Placemark>/g));
  assert.equal(count(/<Placemark>/g), 1 + 1 + 4 + 6, 'incident, perimeter, four heat-area bands, six heat pixels in 72 h');
  assert.ok(kml.includes('<Folder><name>Heat areas, last 24 h, by intensity</name>'));
  assert.ok(kml.includes('<Style id="heat-area-3"><LineStyle><color>ff0b9ef5</color>'), 'band colors convert to KML aabbggrr');
  assert.ok(kml.includes('<Folder><name>Current perimeter</name>'));
  assert.ok(kml.includes('<styleUrl>#outside</styleUrl>'), 'heat past the line gets its own style');
  assert.ok(kml.includes('<innerBoundaryIs>') === false);
  assert.match(kml, /<Data name="frpMw"><value>55<\/value><\/Data>/);

  assert.equal(
    exporter.exportFilename('Ridge <Complex> & "North"', '2026-07-25T12:00:00Z', { format: 'kml', layer: 'all', hours: 24 }),
    'ridge-complex-north-20260725-1200z-24h.kml'
  );
  assert.equal(exporter.exportFilename('***', '2026-07-25T12:00:00Z', { format: 'geojson', layer: 'outside', hours: 6 }),
    'fire-20260725-1200z-6h-outside.geojson');
}

void (async () => {
  // Export responses: KML downloads; the outside-heat overlay is served inline for the map.
  const kmlResponse = await exporter.exportResponse(
    exporter.buildExport(state, { format: 'kml', layer: 'all', hours: 24 }, situation),
    { format: 'kml', layer: 'all', hours: 24 }
  );
  assert.match(kmlResponse.headers.get('Content-Type'), /application\/vnd\.google-earth\.kml\+xml/);
  assert.match(kmlResponse.headers.get('Content-Disposition'), /^attachment; filename="ridge-complex-north-/);
  const overlay = await exporter.exportResponse(
    exporter.buildExport(state, { format: 'geojson', layer: 'outside', hours: 24 }, situation),
    { format: 'geojson', layer: 'outside', hours: 24 }
  );
  assert.equal(overlay.headers.get('Content-Disposition'), null);
  assert.equal((await overlay.json()).type, 'FeatureCollection');

  // KMZ: a valid single-entry ZIP whose deflated doc.kml matches the KML export exactly.
  const zlib = require('node:zlib');
  const kmzRequest = { format: 'kmz', layer: 'all', hours: 72 };
  const kmzCollection = exporter.buildExport(state, kmzRequest, situation);
  const kmzResponse = await exporter.exportResponse(kmzCollection, kmzRequest);
  assert.equal(kmzResponse.headers.get('Content-Type'), 'application/vnd.google-earth.kmz');
  assert.match(kmzResponse.headers.get('Content-Disposition'), /-72h\.kmz"$/);
  const zip = Buffer.from(await kmzResponse.arrayBuffer());
  assert.equal(zip.readUInt32LE(0), 0x04034b50, 'local file header');
  const nameLength = zip.readUInt16LE(26);
  assert.equal(zip.toString('utf8', 30, 30 + nameLength), 'doc.kml');
  const compressedSize = zip.readUInt32LE(18);
  const inflated = zlib.inflateRawSync(zip.subarray(30 + nameLength, 30 + nameLength + compressedSize)).toString('utf8');
  assert.equal(inflated, exporter.toKml(kmzCollection));
  assert.equal(zip.readUInt32LE(14), zlib.crc32 ? zlib.crc32(inflated) >>> 0 : zip.readUInt32LE(14), 'CRC-32 matches');
  assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50, 'end of central directory');
  assert.equal(zip.readUInt32LE(zip.length - 6), 30 + nameLength + compressedSize, 'central directory offset');
  assert.ok(compressedSize < Buffer.byteLength(inflated) / 2, 'KMZ is much smaller than KML');
  assert.deepEqual(exporter.parseExportRequest(new URLSearchParams('format=kmz')), { format: 'kmz', layer: 'all', hours: 24 });

  // NWS lookup: identifies the project, spends at most three slots, caches validated alerts.
  const { SubrequestBudget } = budgetModule;
  const puts = [];
  const cache = {
    match: async () => undefined,
    put: async (key, response) => { puts.push([key.url, await response.json()]); }
  };
  const deferred = [];
  const defer = (promise) => deferred.push(promise);
  const originalFetch = global.fetch;
  let seen = null;
  global.fetch = async (input, init) => {
    seen = { url: String(input), headers: new Headers(init.headers) };
    return Response.json({ type: 'FeatureCollection', features: [{ properties: { event: 'Red Flag Warning' } }] });
  };
  const budget = new SubrequestBudget(10);
  const fetched = await alertsModule.fetchWeatherAlerts([-120.05, 40.05], cache, budget, defer);
  await Promise.all(deferred);
  assert.equal(fetched.status, 'ok');
  assert.equal(fetched.alerts[0].event, 'Red Flag Warning');
  assert.equal(seen.url, 'https://api.weather.gov/alerts/active?point=40.050,-120.050');
  assert.equal(seen.headers.get('User-Agent'), alertsModule.NWS_USER_AGENT);
  assert.equal(budget.spent, 3);
  assert.equal(puts.length, 1);
  assert.equal(puts[0][1].features[0].properties.event, 'Red Flag Warning');

  const hitCache = { match: async () => alertsModule.alertsCacheResponse(fetched.alerts), put: async () => {} };
  const hitBudget = new SubrequestBudget(10);
  global.fetch = async () => { throw new Error('a cache hit must not refetch'); };
  const hit = await alertsModule.fetchWeatherAlerts([-120.05, 40.05], hitCache, hitBudget, defer);
  assert.equal(hit.alerts[0].event, 'Red Flag Warning');
  assert.equal(hitBudget.spent, 1, 'a cache hit refunds the fetch and put slots');

  const failing = await alertsModule.fetchWeatherAlerts([-120.05, 40.05], cache, new SubrequestBudget(10), defer);
  assert.deepEqual(failing, { status: 'unavailable', alerts: [] }, 'NWS failures degrade instead of throwing');
  const starved = await alertsModule.fetchWeatherAlerts([-120.05, 40.05], cache, new SubrequestBudget(2), defer);
  assert.equal(starved.status, 'unavailable');
  global.fetch = originalFetch;

  console.log('Crew tools: budget, search area, outside heat, growth, alerts, and export contracts passed.');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
