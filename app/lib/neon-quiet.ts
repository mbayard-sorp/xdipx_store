/**
 * Shared rule for keeping Neon compute asleep on a quiet store.
 *
 * Neon suspends after five minutes with no queries, so the bill is set by how
 * often something touches Postgres (docs/store-team/neon-burn-runbook.md). Jobs
 * that must stay on a 15-minute schedule for latency reasons (a deploy waiting
 * on smoke, a live order) do their Neon work every tick only while that reason
 * exists, and otherwise once an hour, on the first tick of the hour. All such
 * jobs share that one tick, so a quiet hour costs one Neon wake instead of four.
 */

/**
 * TTL for a KV copy that hourly-neon-work.server.ts refreshes at :00 every six
 * hours. Longer than the refresh interval on purpose: a TTL that merely matched
 * it would lapse at a random minute and wake Neon from a page request.
 */
export const HOURLY_REFRESHED_TTL_SECONDS = 8 * 60 * 60

/** The `skipped` value a handler answers with when it stood down for this reason. */
export const OFF_TICK_SKIP = 'off-tick'

/** True on the first 15-minute tick of each UTC hour (scheduler jitter included). */
export function isTopOfHourTick(now: number = Date.now()): boolean {
  return new Date(now).getUTCMinutes() < 15
}

/**
 * TTL for an "idle, skip Neon" flag so it lapses at the next top of the UTC
 * hour instead of a fixed window after the last check. A fixed 30-minute TTL
 * set at a random minute re-woke Neon at random minutes twice an hour per
 * poller, each wake billing at least five minutes. Expiring on :00 folds the
 * re-check into the wake the hourly cron batch already pays for. Enqueue paths
 * delete the flag, so this only bounds a lost delete, to one hour at most.
 */
export function secondsUntilNextHour(now: number = Date.now()): number {
  const d = new Date(now)
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours() + 1)
  return Math.max(60, Math.ceil((next - now) / 1000))
}
