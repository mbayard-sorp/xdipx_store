/**
 * Restock -> social digest, held in KV until the top-of-hour tick.
 *
 * Nalpac's inventory sync lands in bursts every two hours at about :16, and
 * every sold-out -> in-stock crossing in a burst read pricing_audit_log and
 * wrote the day's restock digest row. Those writes were the only Neon work in
 * the hour, so each burst woke a suspended compute for at least five billed
 * minutes, about twelve times a day (measured 2026-12-22).
 *
 * Off the :00 tick the webhook now parks the crossing in KV and returns; the
 * first /cron/warm tick of the next hour, when the hourly crons already have
 * Neon awake, files them. The Klaviyo back-in-stock email is not affected: it
 * still fires from the webhook immediately. The digest is a planning input for
 * the social team, read once a day, so an hour's delay costs nothing.
 *
 * KV has no list type in our facade, so the queue is a sequence counter
 * (kvIncr is atomic, so a burst of concurrent deliveries cannot collide) plus
 * one key per entry, and a cursor recording how far the drain has got.
 */
import { and, eq, gte } from 'drizzle-orm'
import { kvDel, kvGet, kvIncr, kvSet, kvSetNX, isKvConfigured } from '~/lib/kv.server'
import { isTopOfHourTick } from '~/lib/neon-quiet'

export interface RestockSocialEntry {
  sku: string | null
  handle: string
  title: string
  dealScore: number | null
  /** ISO time of the crossing, so a drain after midnight files it on the right day. */
  at: string
}

const SEQ_KEY = 'restock-social:seq'
const CURSOR_KEY = 'restock-social:cursor'
const LOCK_KEY = 'restock-social:drain-lock'
const entryKey = (n: number) => `restock-social:q:${n}`
/** An entry outlives a missed drain or two, then lapses rather than piling up. */
const ENTRY_TTL_SECONDS = 3 * 24 * 60 * 60
/** Same lookback the webhook used for the pricing-rationale exclusion. */
const PRICING_RATIONALE_LOOKBACK_MS = 90 * 24 * 60 * 60 * 1000

/** Read pricing rationales, apply the exclusion rule, and file the digest line. */
export async function recordRestockSocial(entry: RestockSocialEntry): Promise<void> {
  let pricingRationales: (string | null)[] = []
  if (entry.sku) {
    const { db } = await import('~/lib/db.server')
    const { pricingAuditLog } = await import('../../db/schema')
    const rows = await db
      .select({ rationale: pricingAuditLog.rationale })
      .from(pricingAuditLog)
      .where(and(
        eq(pricingAuditLog.sku, entry.sku),
        gte(pricingAuditLog.occurredAt, new Date(Date.parse(entry.at) - PRICING_RATIONALE_LOOKBACK_MS)),
      ))
      .limit(50)
    pricingRationales = rows.map(r => r.rationale)
  }

  const { restockPostExcludeReason } = await import('~/lib/new-product-social-filter')
  const excludeReason = restockPostExcludeReason({ pricingRationales })
  if (excludeReason) {
    console.log(`[restock-social] suggestion skipped for ${entry.handle}: ${excludeReason}`)
    return
  }

  const { fileRestockDigestEntry } = await import('~/lib/restock-digest.server')
  const { id, created } = await fileRestockDigestEntry(
    { handle: entry.handle, title: entry.title, dealScore: entry.dealScore },
    { now: new Date(entry.at) },
  )
  console.log(
    `[restock-social] restock crossing for ${entry.handle} ` +
    (id === 0
      ? 'could not be recorded in a digest row (see warning above)'
      : `${created ? 'opened' : 'appended to'} the digest row #${id}`),
  )
}

/**
 * Record now on the :00 tick (or with no KV to park in), otherwise park it.
 * Returns whether it was queued.
 */
export async function recordOrQueueRestockSocial(
  entry: RestockSocialEntry,
  now: number = Date.now(),
): Promise<boolean> {
  if (isTopOfHourTick(now) || !isKvConfigured()) {
    await recordRestockSocial(entry)
    return false
  }
  const n = await kvIncr(SEQ_KEY)
  await kvSet(entryKey(n), entry, ENTRY_TTL_SECONDS)
  return true
}

/**
 * File every parked crossing. Called from /cron/warm on the top-of-hour tick.
 * A per-entry failure is logged and the entry dropped, so one bad row cannot
 * stall the queue behind it.
 */
export async function drainRestockSocialQueue(
  record: (e: RestockSocialEntry) => Promise<void> = recordRestockSocial,
): Promise<{ filed: number; failed: number; skipped?: string }> {
  if (!(await kvSetNX(LOCK_KEY, '1', 10 * 60))) return { filed: 0, failed: 0, skipped: 'drain already running' }
  let filed = 0
  let failed = 0
  try {
    const hi = (await kvGet<number>(SEQ_KEY)) ?? 0
    const lo = (await kvGet<number>(CURSOR_KEY)) ?? 0
    for (let n = lo + 1; n <= hi; n++) {
      const entry = await kvGet<RestockSocialEntry>(entryKey(n))
      if (entry) {
        try {
          await record(entry)
          filed++
        } catch (err) {
          failed++
          console.warn(`[restock-social] drain could not file ${entry.handle}:`, err)
        }
        await kvDel(entryKey(n))
      }
      await kvSet(CURSOR_KEY, n)
    }
  } finally {
    await kvDel(LOCK_KEY)
  }
  return { filed, failed }
}
