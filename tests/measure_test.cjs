// Tap-to-measure: perimeter edge, nearest active heat, nearest heat outside the line, and text.
const assert = require('node:assert/strict');
const path = require('node:path');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const outfile = path.join(root, 'build', 'tests', 'measure.cjs');
buildSync({ entryPoints: [path.join(root, 'src/ts/measure/measure.ts')], bundle: true, platform: 'node', format: 'cjs', outfile });
const measure = require(outfile);

const near = (actual, expected, tolerance, message) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message}: ${actual} vs ${expected}`);
const kmLat = 1 / 111.32;
const square = [[-120.1, 40.0], [-120.0, 40.0], [-120.0, 40.1], [-120.1, 40.1], [-120.1, 40.0]];
const operational = {
  type: 'FeatureCollection',
  features: [
    { type: 'Feature', properties: { contextType: 'incident-perimeter' }, geometry: { type: 'Polygon', coordinates: [square] } },
    { type: 'Feature', properties: { contextType: 'heat-outside-perimeter', ageHours: 3, frpMw: 41 }, geometry: { type: 'Point', coordinates: [-120.05, 40.1 + 3 * kmLat] } },
    { type: 'Feature', properties: { contextType: 'roads' }, geometry: { type: 'LineString', coordinates: [[-121, 40], [-119, 40]] } }
  ]
};
const firms = {
  type: 'FeatureCollection',
  features: [
    { type: 'Feature', properties: { ageHours: 2, frpMw: 12.4 }, geometry: { type: 'Point', coordinates: [-120.05, 40.05] } },
    { type: 'Feature', properties: { ageHours: 60, frpMw: 300 }, geometry: { type: 'Point', coordinates: [-120.05, 40.1 + 1.2 * kmLat] } }
  ]
};

// A point 1 km north of the perimeter's north edge.
const point = [-120.05, 40.1 + kmLat];
const result = measure.measureFrom(point, operational, firms);
assert.equal(result.perimeter.inside, false);
near(result.perimeter.distanceKm, 1, 0.01, 'distance to edge');
assert.equal(result.perimeter.compass, 'S');
near(result.perimeter.bearing, 180, 1, 'bearing to edge');
near(result.perimeter.position[1], 40.1, 1e-6, 'nearest edge point lies on the edge');
near(result.nearestHeat.distanceKm, 6.56, 0.05, 'stale heat is skipped for nearest active heat');
assert.equal(result.nearestHeat.ageHours, 2);
near(result.nearestOutsideHeat.distanceKm, 2, 0.02, 'nearest outside-the-line heat');
assert.equal(result.nearestOutsideHeat.compass, 'N');

const inside = measure.measureFrom([-120.05, 40.05 + kmLat], operational, firms);
assert.equal(inside.perimeter.inside, true);

const bare = measure.measureFrom(point, { type: 'FeatureCollection', features: [] }, { type: 'FeatureCollection', features: [] });
assert.equal(bare.perimeter, null);
assert.equal(bare.nearestHeat, null);
assert.deepEqual(measure.measureLinesText(bare), [
  'No current perimeter to measure against.',
  'No heat in the last 24 h on this frame.'
]);

const lines = measure.measureLinesText(result);
assert.equal(lines.length, 3);
assert.equal(lines[0], 'Outside the perimeter. Nearest edge 1.0 km (0.6 mi) S, 180° true.');
assert.match(lines[1], /^Nearest heat in the last 24 h: 6\.\d km \(4\.\d mi\) S, 180° true, 2 h old, 12 MW\.$/);
assert.match(lines[2], /^Nearest heat outside the line: 2\.0 km \(1\.2 mi\) N, 000° true, 3 h old, 41 MW\.$/);
assert.equal(measure.distanceText(0.25), '250 m (0.2 mi)');
assert.equal(measure.distanceText(0.1), '100 m (328 ft)');

const overlay = measure.measureOverlay(result);
assert.deepEqual(overlay.features.map((feature) => feature.properties.kind),
  ['perimeter', 'nearestHeat', 'nearestOutsideHeat', 'origin']);
assert.deepEqual(measure.measureOverlay(null).features, []);

console.log('Tap-to-measure distances, bearings, and text passed.');
