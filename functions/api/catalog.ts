import {
  catalogCacheRequest,
  exportCacheRequest,
  frameCacheRequest,
  situationCacheRequest
} from './engine/cache';
import { buildCatalog } from './engine/catalog-builder';
import { CATALOG_CACHE_SECONDS } from './engine/domain';
import { buildExport, exportResponse } from './engine/export';
import { loadFireState, logBudget, requestBudget } from './engine/fire-state';
import { frameResponse } from './engine/responses';
import { buildSituation, situationResponse } from './engine/situation';
import { parseFireParam } from './engine/validation';
import { waitUntil, withApiErrors } from './_http';

/** Slots kept back for the catalog, situation, and outside-heat cache writes. */
const FINAL_WRITES = 3;
const OUTSIDE_LAYER = { format: 'geojson', layer: 'outside', hours: 24 } as const;

export const onRequestGet = withApiErrors<Env>(async (context) => {
  const url = new URL(context.request.url);
  const irwinId = parseFireParam(url.searchParams.get('fire'));
  if (!irwinId) return Response.json({ error: 'Pass ?fire=irwin:<IrwinID>.' }, { status: 400 });

  const cache = caches.default;
  const budget = requestBudget(context.env);
  const defer = (promise: Promise<unknown>, operation: string): void => waitUntil(context, operation, promise);
  const cacheKey = catalogCacheRequest(irwinId);
  budget.spend(1);
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  budget.spend(FINAL_WRITES);
  const state = await loadFireState(irwinId, { env: context.env, cache, budget, defer }, { alerts: true });
  if (!state) return Response.json({ error: 'No current NIFC incident with that IrwinID.' }, { status: 404 });

  const situation = buildSituation(state);
  const outside = situation.heat.outsidePerimeter;
  const built = buildCatalog({
    irwinId,
    incident: state.incident,
    result: state.result,
    perimeter: state.perimeter,
    plan: state.plan,
    now: state.now,
    outsideHeat: outside
      ? { cellCount: outside.cellCount, windowHours: outside.windowHours, newestObservedAt: situation.heat.newestObservedAt }
      : null
  });

  defer(cache.put(situationCacheRequest(irwinId), situationResponse(situation)), 'situation_cache_put');
  if (outside && outside.cellCount > 0) {
    defer(
      exportResponse(buildExport(state, OUTSIDE_LAYER, situation), OUTSIDE_LAYER).then((response) => cache.put(
        exportCacheRequest(irwinId, OUTSIDE_LAYER.format, OUTSIDE_LAYER.hours, OUTSIDE_LAYER.layer),
        response
      )),
      'outside_heat_cache_put'
    );
  }
  // Prewarm frame caches newest-first with whatever budget remains; older frames rebuild on demand.
  const frameWrites = state.result.detections
    ? [...built.cacheableFrames].reverse()
        .filter(() => budget.tryTake(1, 'frame_prewarm'))
        .map((frameIso) => cache.put(
          frameCacheRequest(irwinId, frameIso, state.plan.dayRange),
          frameResponse(state.result, frameIso)
        ))
    : [];
  if (frameWrites.length > 0) defer(Promise.all(frameWrites), 'catalog_frame_cache_put');

  const response = Response.json(built.catalog, {
    headers: { 'Cache-Control': `public, max-age=${CATALOG_CACHE_SECONDS}` }
  });
  defer(cache.put(cacheKey, response.clone()), 'catalog_cache_put');
  logBudget('catalog', budget);
  return response;
});
