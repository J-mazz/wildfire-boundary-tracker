import { situationCacheRequest } from './engine/cache';
import { loadFireState, logBudget, requestBudget } from './engine/fire-state';
import { buildSituation, situationResponse } from './engine/situation';
import { parseFireParam } from './engine/validation';
import { waitUntil, withApiErrors } from './_http';

/**
 * GET /api/situation?fire=irwin:<id>
 * One-glance status for planners: heat outside the current perimeter, pass and perimeter age,
 * daily new heat cells, and active NWS fire-weather alerts. The catalog handler prewarms it.
 */
export const onRequestGet = withApiErrors<Env>(async (context) => {
  const irwinId = parseFireParam(new URL(context.request.url).searchParams.get('fire'));
  if (!irwinId) return Response.json({ error: 'Pass ?fire=irwin:<IrwinID>.' }, { status: 400 });

  const cache = caches.default;
  const budget = requestBudget(context.env);
  const defer = (promise: Promise<unknown>, operation: string): void => waitUntil(context, operation, promise);
  const cacheKey = situationCacheRequest(irwinId);
  budget.spend(1);
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  budget.spend(1);
  const state = await loadFireState(irwinId, { env: context.env, cache, budget, defer }, { alerts: true });
  if (!state) return Response.json({ error: 'No current NIFC incident with that IrwinID.' }, { status: 404 });

  const response = situationResponse(buildSituation(state));
  defer(cache.put(cacheKey, response.clone()), 'situation_cache_put');
  logBudget('situation', budget);
  return response;
});
