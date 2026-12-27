import { fetchUpstream, logDegraded } from '../_http';
import { unlimitedBudget, type SubrequestBudget } from './budget';
import { firmsBatchCacheRequest } from './cache';
import { quantizeBounds } from './calculations';
import { MAX_HISTORY_DAYS, type Bounds, type Defer, type DetectionResult } from './domain';
import {
  RECENT_EDGE_HOURS,
  SECONDARY_FETCH_DAYS,
  expandTowards,
  touchedEdges,
  type EdgeSide
} from './search-area';
import { createEngine, finalizeEngine, ingestResponse, recentExtent, type FirmsExports } from './wasm';

const FIRMS_AREA = 'https://firms.modaps.eosdis.nasa.gov/api/area/csv';
const FIRMS_SOURCES = ['VIIRS_SNPP_NRT', 'VIIRS_NOAA20_NRT', 'VIIRS_NOAA21_NRT'] as const;
const BATCH_DAYS = 4;
/** Worst-case subrequests per lane: cache match, upstream fetch, cache put (or evict). */
export const LANE_COST = 3;
const CACHE_HIT_REFUND = 2;
const FETCH_FAILURE_REFUND = 1;

type FirmsSource = typeof FIRMS_SOURCES[number];

export interface Batch {
  start: string;
  length: number;
  ttl: number;
}

export interface Lane {
  source: FirmsSource;
  area: string;
  batch: Batch;
}

interface BatchFetch {
  lane: Lane;
  cacheKey: Request;
  response: Response | null;
  fromCache: boolean;
  failure: string | null;
}

export interface DetectionOptions {
  budget?: SubrequestBudget;
  /** Run the detection-driven secondary fetch when recent heat reaches the search box edge. */
  secondaryFetch?: boolean;
}

interface IngestOutcome {
  failures: string[];
  successfulBatches: number;
  attempted: number;
}

export function makeBatches(dayRange: number, now: Date): Batch[] {
  const days = Math.min(MAX_HISTORY_DAYS, Math.max(1, Math.trunc(dayRange)));
  const batches: Batch[] = [];
  for (let remaining = days; remaining > 0;) {
    const length = Math.min(BATCH_DAYS, remaining);
    const start = new Date(now.getTime() - remaining * 86_400_000).toISOString().slice(0, 10);
    batches.push({ start, length, ttl: remaining <= BATCH_DAYS ? 1200 : 21_600 });
    remaining -= length;
  }
  return batches;
}

/** Newest batches first, so a short budget trims the oldest history rather than today. */
export function prioritizedLanes(area: string, batches: readonly Batch[]): Lane[] {
  return [...batches]
    .sort((left, right) => right.start.localeCompare(left.start))
    .flatMap((batch) => FIRMS_SOURCES.map((source) => ({ source, area, batch })));
}

/** Reserves worst-case slots per lane in priority order; lanes that do not fit are skipped. */
export function reserveLanes(
  lanes: readonly Lane[],
  budget: SubrequestBudget,
  operation: string
): { planned: Lane[]; skipped: number } {
  const planned = lanes.filter((lane) => budget.tryTake(LANE_COST, operation));
  return { planned, skipped: lanes.length - planned.length };
}

async function fetchLane(env: Env, lane: Lane, cache: Cache | null, budget: SubrequestBudget): Promise<BatchFetch> {
  const { source, area, batch } = lane;
  const cacheKey = firmsBatchCacheRequest(source, area, batch.length, batch.start);
  try {
    const cached = cache ? await cache.match(cacheKey) : undefined;
    if (cached) {
      budget.release(CACHE_HIT_REFUND);
      return { lane, cacheKey, response: cached, fromCache: true, failure: null };
    }
    const upstreamUrl = `${FIRMS_AREA}/${env.FIRMS_MAP_KEY}/${source}/${area}/${batch.length}/${batch.start}`;
    const response = await fetchUpstream(`NASA FIRMS ${source}`, upstreamUrl, {
      headers: { Accept: 'text/csv' }
    });
    return { lane, cacheKey, response, fromCache: false, failure: null };
  } catch (error) {
    budget.release(FETCH_FAILURE_REFUND);
    return { lane, cacheKey, response: null, fromCache: false, failure: errorText(error) };
  }
}

async function processBatch(
  item: BatchFetch,
  engine: FirmsExports,
  cache: Cache | null,
  defer: Defer
): Promise<string | null> {
  if (!item.response) return item.failure ?? 'request failed';
  const cacheCopy = item.fromCache || !cache ? null : item.response.clone();
  try {
    await ingestResponse(item.response, engine);
    cacheAcceptedBatch(item, cacheCopy, cache, defer);
    return null;
  } catch (error) {
    if (cache && item.fromCache) defer(cache.delete(item.cacheKey), 'firms_batch_cache_delete');
    return errorText(error);
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function cacheAcceptedBatch(
  item: BatchFetch,
  cacheCopy: Response | null,
  cache: Cache | null,
  defer: Defer
): void {
  if (!cache || !cacheCopy) return;
  const cached = new Response(cacheCopy.body, {
    headers: { 'Content-Type': 'text/csv', 'Cache-Control': `public, max-age=${item.lane.batch.ttl}` }
  });
  defer(cache.put(item.cacheKey, cached), 'firms_batch_cache_put');
}

async function runLanes(
  env: Env,
  lanes: readonly Lane[],
  engine: FirmsExports,
  cache: Cache | null,
  defer: Defer,
  budget: SubrequestBudget
): Promise<IngestOutcome> {
  const fetched = await Promise.all(lanes.map((lane) => fetchLane(env, lane, cache, budget)));
  const failures: string[] = [];
  let successfulBatches = 0;
  // Ingestion stays serial: one request-local WASM instance owns the input buffer.
  for (const item of fetched) {
    const failure = await processBatch(item, engine, cache, defer);
    if (failure) failures.push(failure);
    else ++successfulBatches;
  }
  return { failures, successfulBatches, attempted: lanes.length };
}

function mergeOutcomes(left: IngestOutcome, right: IngestOutcome): IngestOutcome {
  return {
    failures: [...left.failures, ...right.failures],
    successfulBatches: left.successfulBatches + right.successfulBatches,
    attempted: left.attempted + right.attempted
  };
}

export function detectionReason(outcome: IngestOutcome, skippedLanes: number, totalLanes: number): string | null {
  const notes: string[] = [];
  if (outcome.failures.length > 0) {
    notes.push(`${outcome.failures.length} of ${outcome.attempted} FIRMS batches failed; available detections may be incomplete.`);
  }
  if (skippedLanes > 0) {
    notes.push(`${skippedLanes} of ${totalLanes} older FIRMS batches were skipped to stay within the request budget; early history may be incomplete.`);
  }
  return notes.length > 0 ? notes.join(' ') : null;
}

interface SecondaryFetch {
  bounds: Bounds;
  expandedToward: EdgeSide[];
  outcome: IngestOutcome;
}

/**
 * Detection-driven secondary fetch. WFIGS acreage, and with it the seed circle, often lags a
 * night of growth. When heat from the last day and a half reaches the edge of the search box,
 * the box is widened toward those sides and only the most recent days are fetched again, so
 * the newest growth is not clipped exactly where crews most need to see it. Overlapping
 * detections are removed by the engine's sort-and-dedupe at finalize.
 */
async function secondaryFetch(
  env: Env,
  seed: Bounds,
  engine: FirmsExports,
  cache: Cache | null,
  defer: Defer,
  budget: SubrequestBudget,
  now: Date
): Promise<SecondaryFetch | null> {
  const sides = touchedEdges(seed, recentExtent(engine, now.getTime() - RECENT_EDGE_HOURS * 3_600_000));
  if (sides.length === 0) return null;
  const bounds = expandTowards(seed, sides);
  const area = quantizeBounds(bounds).join(',');
  if (area === quantizeBounds(seed).join(',')) return null;
  const lanes = prioritizedLanes(area, makeBatches(SECONDARY_FETCH_DAYS, now));
  const { planned } = reserveLanes(lanes, budget, 'firms_secondary_lane');
  if (planned.length === 0) return null;
  const outcome = await runLanes(env, planned, engine, cache, defer, budget);
  return { bounds, expandedToward: sides, outcome };
}

function unavailable(bounds: Bounds, reason: string): DetectionResult {
  return { detections: null, timeline: null, bounds, reason, searchBounds: bounds, expandedToward: [] };
}

export async function fetchDetections(
  env: Env,
  bounds: Bounds,
  dayRange: number,
  cache: Cache | null,
  defer: Defer,
  now = new Date(),
  options: DetectionOptions = {}
): Promise<DetectionResult> {
  if (!env.FIRMS_MAP_KEY) return unavailable(bounds, 'FIRMS_MAP_KEY is not configured');

  const budget = options.budget ?? unlimitedBudget();
  const engine = createEngine();
  engine.firms_reset();
  const lanes = prioritizedLanes(quantizeBounds(bounds).join(','), makeBatches(dayRange, now));
  const { planned, skipped } = reserveLanes(lanes, budget, 'firms_history_lane');
  let outcome = await runLanes(env, planned, engine, cache, defer, budget);

  const secondary = options.secondaryFetch && outcome.successfulBatches > 0
    ? await secondaryFetch(env, bounds, engine, cache, defer, budget, now)
    : null;
  if (secondary) outcome = mergeOutcomes(outcome, secondary.outcome);
  const searchBounds = secondary?.bounds ?? bounds;

  if (outcome.successfulBatches === 0 && engine.firms_count() === 0) {
    if (outcome.failures.length > 0) {
      logDegraded('firms_fetch_failed', outcome.failures[0], { failureCount: outcome.failures.length });
    }
    return unavailable(searchBounds, planned.length === 0
      ? 'The request budget was exhausted before NASA FIRMS could be queried.'
      : 'NASA FIRMS is temporarily unavailable.');
  }
  if (outcome.failures.length > 0) {
    logDegraded('firms_fetch_degraded', outcome.failures[0], {
      failureCount: outcome.failures.length,
      batchCount: outcome.attempted
    });
  }
  return {
    ...finalizeEngine(engine, searchBounds),
    reason: detectionReason(outcome, skipped, lanes.length),
    searchBounds,
    expandedToward: secondary?.expandedToward ?? []
  };
}
