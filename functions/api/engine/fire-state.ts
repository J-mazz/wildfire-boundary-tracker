import { logDegraded } from '../_http';
import { fetchWeatherAlerts, type AlertsResult } from './alerts';
import { budgetFromEnv, type SubrequestBudget } from './budget';
import { perimeterCacheRequest } from './cache';
import { createCatalogPlan, type CatalogPlan } from './catalog-builder';
import type { Defer, DetectionResult, Incident, PerimeterResult } from './domain';
import { fetchDetections } from './firms';
import { collectionPolygons, type Polygon } from '../../../src/ts/shared/geometry';
import { fetchCurrentPerimeter, fetchIncident, perimeterFromValue } from './nifc';
import { perimeterResponse } from './responses';
import { seedSearchArea } from './search-area';

export interface FireState {
  irwinId: string;
  incident: Incident;
  perimeter: PerimeterResult | null;
  polygons: Polygon[];
  plan: CatalogPlan;
  result: DetectionResult;
  alerts: AlertsResult;
  now: Date;
}

export interface FireStateContext {
  env: Env;
  cache: Cache;
  budget: SubrequestBudget;
  defer: Defer;
  now?: Date;
}

const UNCHECKED_ALERTS: AlertsResult = { status: 'not-requested', alerts: [] };

export function requestBudget(env: Env): SubrequestBudget {
  return budgetFromEnv(env as { SUBREQUEST_BUDGET?: string });
}

async function cachedPerimeter(cache: Cache, key: Request): Promise<PerimeterResult | null | undefined> {
  const cached = await cache.match(key);
  if (!cached) return undefined;
  try {
    return perimeterFromValue(await cached.json());
  } catch {
    return undefined;
  }
}

/** Current WFIGS perimeter through the shared perimeter cache; failures degrade to null. */
export async function loadPerimeter(irwinId: string, context: FireStateContext): Promise<PerimeterResult | null> {
  if (!context.budget.tryTake(3, 'perimeter')) return null;
  const key = perimeterCacheRequest(irwinId);
  try {
    const hit = await cachedPerimeter(context.cache, key);
    if (hit !== undefined) {
      context.budget.release(2);
      return hit;
    }
    const fresh = await fetchCurrentPerimeter(irwinId);
    if (fresh) context.defer(context.cache.put(key, perimeterResponse(fresh)), 'perimeter_cache_put');
    else context.budget.release(1);
    return fresh;
  } catch (error) {
    context.budget.release(1);
    logDegraded('perimeter_fetch_degraded', error, { irwinId });
    return null;
  }
}

/**
 * Loads everything a fire view needs, in priority order for the subrequest budget: NIFC
 * incident and perimeter, then NWS alerts, then FIRMS history newest-first, then the
 * detection-driven secondary fetch. Catalog, frame, situation and export handlers all share
 * this, so they request identical FIRMS lanes and hit the same edge cache entries.
 */
export async function loadFireState(
  irwinId: string,
  context: FireStateContext,
  options: { alerts?: boolean } = {}
): Promise<FireState | null> {
  const now = context.now ?? new Date();
  context.budget.spend(1);
  const [incident, perimeter] = await Promise.all([fetchIncident(irwinId), loadPerimeter(irwinId, context)]);
  if (!incident) return null;
  const polygons = perimeter ? collectionPolygons(perimeter.collection) : [];
  const plan = createCatalogPlan(incident, now);
  const alertsPromise = options.alerts
    ? fetchWeatherAlerts(incident.center, context.cache, context.budget, context.defer)
    : Promise.resolve(UNCHECKED_ALERTS);
  const [alerts, result] = await Promise.all([
    alertsPromise,
    fetchDetections(
      context.env,
      seedSearchArea(incident, polygons),
      plan.dayRange,
      context.cache,
      context.defer,
      now,
      { budget: context.budget, secondaryFetch: true }
    )
  ]);
  return { irwinId, incident, perimeter, polygons, plan, result, alerts, now };
}

export function logBudget(operation: string, budget: SubrequestBudget): void {
  const shed = budget.shedOperations();
  console.log(JSON.stringify({
    level: Object.keys(shed).length > 0 ? 'warn' : 'info',
    event: 'subrequest_budget',
    operation,
    limit: budget.limit,
    spent: budget.spent,
    shed
  }));
}
