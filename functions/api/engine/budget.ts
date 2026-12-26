/**
 * Per-invocation subrequest accounting.
 *
 * Cloudflare counts every outbound fetch() and every Cache API match/put/delete against one
 * per-invocation quota (50 on the Workers Free plan, 10,000 by default on paid plans). A
 * request that exceeds it fails outright, so each handler takes slots from one budget and
 * sheds optional work (cache prewarming, then the oldest FIRMS history) instead of failing.
 */
export const FREE_PLAN_SUBREQUESTS = 50;
/** Default ceiling: the free-plan quota minus a small margin for platform-internal calls. */
export const DEFAULT_SUBREQUEST_BUDGET = 45;
const MAX_CONFIGURED_BUDGET = 10_000;

export class SubrequestBudget {
  private used = 0;
  private readonly shed = new Map<string, number>();

  constructor(readonly limit: number = DEFAULT_SUBREQUEST_BUDGET) {}

  get remaining(): number {
    return Math.max(0, this.limit - this.used);
  }

  get spent(): number {
    return this.used;
  }

  /** Counts work that must happen regardless (the first lookups of a request). */
  spend(count: number): void {
    this.used += count;
  }

  /** Takes `count` slots, or records `operation` as shed and returns false. */
  tryTake(count: number, operation: string): boolean {
    if (count > this.remaining) {
      this.shed.set(operation, (this.shed.get(operation) ?? 0) + 1);
      return false;
    }
    this.used += count;
    return true;
  }

  /** Returns slots reserved for work that turned out to be unnecessary (e.g. a cache hit). */
  release(count: number): void {
    this.used = Math.max(0, this.used - Math.max(0, count));
  }

  /** Operations that were skipped for lack of budget, with how many times each was skipped. */
  shedOperations(): Record<string, number> {
    return Object.fromEntries(this.shed);
  }
}

export function unlimitedBudget(): SubrequestBudget {
  return new SubrequestBudget(Number.POSITIVE_INFINITY);
}

/**
 * Reads the optional `SUBREQUEST_BUDGET` variable. Paid-plan deployments can raise it; any
 * missing or malformed value falls back to the free-plan-safe default.
 */
export function budgetFromEnv(env: { SUBREQUEST_BUDGET?: string }): SubrequestBudget {
  const configured = Number(env.SUBREQUEST_BUDGET);
  const valid = Number.isInteger(configured) && configured >= 10 && configured <= MAX_CONFIGURED_BUDGET;
  return new SubrequestBudget(valid ? configured : DEFAULT_SUBREQUEST_BUDGET);
}
