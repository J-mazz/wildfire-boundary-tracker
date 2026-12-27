import { frameCacheRequest } from './engine/cache';
import { validFrameParam } from './engine/calculations';
import { loadFireState, logBudget, requestBudget } from './engine/fire-state';
import { frameResponse } from './engine/responses';
import { parseFireParam } from './engine/validation';
import { waitUntil, withApiErrors } from './_http';

export const onRequestGet = withApiErrors<Env>(async (context) => {
  const url = new URL(context.request.url);
  const irwinId = parseFireParam(url.searchParams.get('fire'));
  const frame = url.searchParams.get('frame');
  const days = Number(url.searchParams.get('days') ?? '10');
  if (!irwinId || !frame || !Number.isInteger(days) || days < 1 || days > 10
    || !validFrameParam(frame, days)) {
    return Response.json({ error: 'Pass ?fire=irwin:<id>&frame=<iso frame start>&days=<1-10>.' }, { status: 400 });
  }

  const cache = caches.default;
  const budget = requestBudget(context.env);
  const defer = (promise: Promise<unknown>, operation: string): void => waitUntil(context, operation, promise);
  const cacheKey = frameCacheRequest(irwinId, frame, days);
  budget.spend(1);
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  budget.spend(1);
  // Same search area and lanes as the catalog, so a cold frame matches the prewarmed ones.
  const state = await loadFireState(irwinId, { env: context.env, cache, budget, defer });
  if (!state) return Response.json({ error: 'No current NIFC incident with that IrwinID.' }, { status: 404 });
  const { result } = state;
  if (!result.detections) {
    return Response.json({ error: result.reason }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }

  const response = frameResponse(result, frame);
  const body = await response.clone().json<{ features: unknown[] }>();
  if (body.features.length === 0) {
    return Response.json({ error: 'No detections within the persistence window.' }, { status: 404 });
  }

  defer(cache.put(cacheKey, response.clone()), 'frame_cache_put');
  logBudget('firms_frame', budget);
  return response;
});
