import type { FeatureCollection } from 'geojson';
import { buildHeatAreas, type HeatPoint } from '../shared/heatAreas';

function numberOr(value: unknown, fallback: number | null): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Reads the frame's VIIRS points (already validated GeoJSON) into heat-area inputs. */
export function heatPointsOf(collection: FeatureCollection): HeatPoint[] {
  return collection.features.flatMap((feature) => {
    if (feature.geometry?.type !== 'Point') return [];
    const [longitude, latitude] = feature.geometry.coordinates;
    const properties = feature.properties ?? {};
    if (typeof longitude !== 'number' || typeof latitude !== 'number') return [];
    return [{
      longitude,
      latitude,
      frpMw: numberOr(properties.frpMw, null),
      confidence: typeof properties.confidence === 'string' ? properties.confidence : null,
      ageHours: numberOr(properties.ageHours, 0)!
    }];
  });
}

/** Smooth, significance-banded heat polygons for the frame currently on screen. */
export function heatAreasFromCollection(collection: FeatureCollection): FeatureCollection {
  return buildHeatAreas(heatPointsOf(collection)) as unknown as FeatureCollection;
}
