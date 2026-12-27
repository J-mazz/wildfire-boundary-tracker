import { exportCacheRequest } from './engine/cache';
import { buildExport, exportResponse, parseExportRequest } from './engine/export';
import { loadFireState, logBudget, requestBudget } from './engine/fire-state';
import { buildSituation } from './engine/situation';
import { parseFireParam } from './engine/validation';
import { waitUntil, withApiErrors } from './_http';

/**
 * GET /api/export?fire=irwin:<id>&format=kml|kmz|geojson&hours=1-168&layer=all|outside
 * Field download: the current WFIGS perimeter plus VIIRS heat colored by age and flagged when
 * outside the line. KML and KMZ open in ATAK/WinTAK, Avenza Maps, Google Earth and ArcGIS.
 */
export const onRequestGet = withApiErrors<Env>(async (context) => {
  const params = new URL(context.request.url).searchParams;
  const irwinId = parseFireParam(params.get('fire'));
  const request = parseExportRequest(params);
  if (!irwinId || !request) {
    return Response.json(
      { error: 'Pass ?fire=irwin:<IrwinID>&format=kml|kmz|geojson&hours=<1-168>&layer=all|outside.' },
      { status: 400 }
    );
  }

  const cache = caches.default;
  const budget = requestBudget(context.env);
  const defer = (promise: Promise<unknown>, operation: string): void => waitUntil(context, operation, promise);
  const cacheKey = exportCacheRequest(irwinId, request.format, request.hours, request.layer);
  budget.spend(1);
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  budget.spend(1);
  const state = await loadFireState(irwinId, { env: context.env, cache, budget, defer });
  if (!state) return Response.json({ error: 'No current NIFC incident with that IrwinID.' }, { status: 404 });
  if (!state.result.detections && !state.perimeter) {
    return Response.json(
      { error: state.result.reason ?? 'No perimeter or satellite detections are available yet.' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const response = await exportResponse(buildExport(state, request, buildSituation(state)), request);
  defer(cache.put(cacheKey, response.clone()), 'export_cache_put');
  logBudget('export', budget);
  return response;
});
