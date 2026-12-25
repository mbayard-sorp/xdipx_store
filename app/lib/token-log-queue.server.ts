/**
 * Spend rows for Emma's storefront lines, held in KV until the top of the hour.
 *
 * A shopper touching a filter makes Emma write one short line, and the
 * api_token_log row for that call was often the only Neon work in the hour. It
 * woke a suspended compute for at least five billed minutes, about nine times
 * in the 17 hours to 2026-12-25 12:00 UTC (docs/store-team/neon-burn-runbook.md).
 *
 * Off the :00 tick the row is parked here with its real timestamp, and the
 * first /cron/warm tick of the next hour files it. Nothing gates on these rows:
 * they belong to no team budget, and each surface's daily ceiling is a KV
 * counter. A row that cannot be parked is written straight to Neon, so a KV
 * outage costs a wake and never a spend record.
 */
import type { InferInsertModel } from 'drizzle-orm'
import { kvDel, kvListPush, kvListRead, kvListTrimHead, kvSetNX } from './kv.server'
import { isTopOfHourTick } from './neon-quiet'
import { teamFromFeature } from './team-keys'

type Row = InferInsertModel<typeof import('../../db/schema').apiTokenLog>
/** As stored: JSON has no dates. */
type ParkedRow = Omit<Row, 'ts'> & { ts: string }

/** `caller` values of the storefront lines. Anything else is written at once. */
const PARKED_CALLERS: ReadonlySet<string> = new Set([
  'emma-aside',
  'emma-cart-aside',
  'emma-discovery',
  'emma-encouragement',
  'generateEmmaTaglineBank',
])

const LIST_KEY = 'token-log:parked'
const LOCK_KEY = 'token-log:parked:lock'
/** Refreshed on every push, so rows outlive a week of missed drains. */
const LIST_TTL_SECONDS = 7 * 24 * 60 * 60
const DRAIN_BATCH = 500

/** Parks the row and returns true, or returns false when the caller must write it now. */
export async function parkTokenRow(row: Row, now: number = Date.now()): Promise<boolean> {
  if (!row.caller || !PARKED_CALLERS.has(row.caller)) return false
  if (teamFromFeature(row.feature)) return false
  if (isTopOfHourTick(now)) return false
  const parked: ParkedRow = { ...row, ts: new Date(now).toISOString() }
  return kvListPush(LIST_KEY, parked, LIST_TTL_SECONDS)
}

/**
 * File every parked row. One insert for the lot; if that fails, one at a time,
 * so a single bad row cannot hold the rest back. When every row fails the
 * database is the likelier cause, and they all stay parked for the next hour.
 */
export async function drainParkedTokenRows(
  insert: (rows: Row[]) => Promise<void>,
): Promise<{ filed: number; dropped: number }> {
  if (!(await kvSetNX(LOCK_KEY, '1', 10 * 60))) return { filed: 0, dropped: 0 }
  try {
    const parked = await kvListRead<ParkedRow>(LIST_KEY, DRAIN_BATCH)
    if (!parked.length) return { filed: 0, dropped: 0 }
    const rows: Row[] = parked.map(p => ({ ...p, ts: new Date(p.ts) }))
    let filed = rows.length
    try {
      await insert(rows)
    } catch (batchErr) {
      filed = 0
      for (const row of rows) {
        try { await insert([row]); filed++ } catch { /* counted below */ }
      }
      if (filed === 0) throw batchErr
    }
    await kvListTrimHead(LIST_KEY, rows.length)
    return { filed, dropped: rows.length - filed }
  } finally {
    await kvDel(LOCK_KEY)
  }
}
