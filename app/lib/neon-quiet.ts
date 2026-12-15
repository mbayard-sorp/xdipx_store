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

/** The `skipped` value a handler answers with when it stood down for this reason. */
export const OFF_TICK_SKIP = 'off-tick'

/** True on the first 15-minute tick of each UTC hour (scheduler jitter included). */
export function isTopOfHourTick(now: number = Date.now()): boolean {
  return new Date(now).getUTCMinutes() < 15
}
