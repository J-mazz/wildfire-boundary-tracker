// Smooth heat-area polygons: significance bands, holes for burned-out interiors, winding,
// active-window filtering, and the map adapter that reads frame GeoJSON.
const assert = require('node:assert/strict');
const path = require('node:path');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const bundle = (entry, name) => {
  const outfile = path.join(root, 'build', 'tests', name);
  buildSync({ entryPoints: [path.join(root, entry)], bundle: true, platform: 'node', format: 'cjs', outfile });
  return require(outfile);
};
const heat = bundle('src/ts/shared/heatAreas.ts', 'heat-areas.cjs');
const adapter = bundle('src/ts/core/HeatAreaData.ts', 'heat-area-data.cjs');

const point = (longitude, latitude, frpMw, confidence = 'n', ageHours = 1) =>
  ({ longitude, latitude, frpMw, confidence, ageHours });
const pixelLat = 375 / 111_320;
const pixelLon = pixelLat / Math.cos(40 * Math.PI / 180);
const signedArea = (ring) => {
  let sum = 0;
  for (let index = 0; index < ring.length - 1; ++index) {
    sum += ring[index][0] * ring[index + 1][1] - ring[index + 1][0] * ring[index][1];
  }
  return sum / 2;
};

assert.equal(heat.significanceLevel({ frpMw: 500, confidence: 'l' }), 0, 'low confidence is never promoted');
assert.equal(heat.significanceLevel({ frpMw: null, confidence: 'n' }), 1);
assert.equal(heat.significanceLevel({ frpMw: 10, confidence: 'h' }), 2);
assert.equal(heat.significanceLevel({ frpMw: 50, confidence: 'nominal' }), 3);
assert.equal(heat.significanceLevel({ frpMw: 200, confidence: null }), 4);

assert.deepEqual(heat.buildHeatAreas([]).features, []);
assert.deepEqual(heat.buildHeatAreas([point(-120, 40, 30, 'n', 30)]).features, [], 'stale heat has no active area');

// A ring of moderate heat around a cold, burned-out centre, plus one intense pixel.
const points = [];
for (let step = 0; step < 36; ++step) {
  const angle = step / 36 * 2 * Math.PI;
  points.push(point(-120 + 6 * pixelLon * Math.cos(angle), 40 + 6 * pixelLat * Math.sin(angle), 15));
}
points.push(point(-119.95, 40, 300));
points.push(point(-119.9, 40.05, 80, 'l'));
const areas = heat.buildHeatAreas(points);
const bands = areas.features.map((feature) => feature.properties.band);
assert.deepEqual(bands, [0, 1, 2, 3, 4]);
const moderate = areas.features.find((feature) => feature.properties.band === 2);
const ringPolygon = moderate.geometry.coordinates.find((polygon) => polygon.length === 2);
assert.ok(ringPolygon, 'the cold interior is a hole, not filled');
assert.ok(signedArea(ringPolygon[0]) > 0, 'outer rings wind counter-clockwise');
assert.ok(signedArea(ringPolygon[1]) < 0, 'holes wind clockwise');
for (const feature of areas.features) {
  assert.equal(feature.properties.layer, 'heat-area');
  assert.match(feature.properties.color, /^#[0-9a-f]{6}$/);
  for (const polygon of feature.geometry.coordinates) {
    for (const ring of polygon) {
      assert.ok(ring.length >= 4);
      assert.deepEqual(ring[0], ring[ring.length - 1], 'rings are closed');
    }
  }
}
const top = areas.features.find((feature) => feature.properties.band === 4);
assert.equal(top.geometry.coordinates.length, 1, 'only the 300 MW pixel reaches the top band');
const [west, , east] = top.geometry.coordinates[0][0].reduce(
  ([minX, minY, maxX, maxY], [x, y]) => [Math.min(minX, x), Math.min(minY, y), Math.max(maxX, x), Math.max(maxY, y)],
  [Infinity, Infinity, -Infinity, -Infinity]
);
const widthMeters = (east - west) * 111_320 * Math.cos(40 * Math.PI / 180);
assert.ok(widthMeters > 300 && widthMeters < 650, `a single pixel draws about one pixel wide (${widthMeters} m)`);
assert.equal(
  areas.features.find((feature) => feature.properties.band === 3).geometry.coordinates.length,
  1,
  'the low-confidence 80 MW pixel stays out of the high bands'
);

// Adjacent pixels merge into one smooth area rather than a cluster of squares.
const strip = [0, 1, 2, 3].map((step) => point(-120 + step * pixelLon, 40, 20));
assert.equal(heat.buildHeatAreas(strip).features.find((feature) => feature.properties.band === 2).geometry.coordinates.length, 1);

// Map adapter reads the frame GeoJSON the renderer already holds.
const frame = {
  type: 'FeatureCollection',
  features: [
    { type: 'Feature', properties: { frpMw: 60, confidence: 'h', ageHours: 2 }, geometry: { type: 'Point', coordinates: [-120, 40] } },
    { type: 'Feature', properties: { ageHours: 100 }, geometry: { type: 'Point', coordinates: [-120.2, 40] } },
    { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [] } }
  ]
};
assert.equal(adapter.heatPointsOf(frame).length, 2);
assert.deepEqual(adapter.heatAreasFromCollection(frame).features.map((feature) => feature.properties.band), [0, 1, 2, 3]);

// Large fires stay within the grid budget.
const many = [];
for (let index = 0; index < 4000; ++index) many.push(point(-121 + (index % 200) * 0.01, 39 + Math.floor(index / 200) * 0.05, index % 250));
const started = Date.now();
const large = heat.buildHeatAreas(many);
assert.ok(large.features.length > 0);
assert.ok(Date.now() - started < 4000, 'a 4,000-point, 2 degree fire builds in a few seconds at most');

console.log('Heat-area banding, holes, winding, and frame adapter passed.');
