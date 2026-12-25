import { and, eq, sql } from 'drizzle-orm'
import { db } from '~/lib/db.server'
import { pdpDialVotes, pdpProductVotes } from '../../db/schema'
import { cached, invalidateCache, kvDel, kvGetMemo, kvSet, primeKvMemo, KV_KEYS } from '~/lib/kv.server'
import { HOURLY_REFRESHED_TTL_SECONDS } from '~/lib/neon-quiet'

export interface DialAggregate {
  agreePct: number
  votes:    number
}

/**
 * Aggregates per-dimension 👍/👎 counts for a product into {agreePct, votes}.
 * Cached in KV for 5 min (the dial rarely moves minute-to-minute).
 */
export async function getDialAggregates(
  shopifyProductId: string,
): Promise<Record<string, DialAggregate>> {
  return cached(KV_KEYS.dialAggregate(shopifyProductId), 300, async () => {
    const rows = await db
      .select({
        dimension: pdpDialVotes.dimension,
        agree:     sql<number>`sum(case when ${pdpDialVotes.vote} > 0 then 1 else 0 end)`.mapWith(Number),
        total:     sql<number>`count(*)`.mapWith(Number),
      })
      .from(pdpDialVotes)
      .where(eq(pdpDialVotes.shopifyProductId, shopifyProductId))
      .groupBy(pdpDialVotes.dimension)

    const out: Record<string, DialAggregate> = {}
    for (const r of rows) {
      if (r.total > 0) {
        out[r.dimension] = {
          votes:    r.total,
          agreePct: Math.round((r.agree / r.total) * 100),
        }
      }
    }
    return out
  })
}

/**
 * Upserts a single customer's vote for (product, dimension).
 * Returns `{ ok: true }` on success or `{ ok: false, reason }` on conflict.
 * One vote per (shopifyProductId, dimension, customerGid) — unique index enforces it.
 */
export async function castDialVote(params: {
  shopifyProductId: string
  dimension:        string
  customerGid:      string
  vote:             1 | -1
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { shopifyProductId, dimension, customerGid, vote } = params

  // Upsert — change vote direction if the user flips their mind
  await db
    .insert(pdpDialVotes)
    .values({ shopifyProductId, dimension, customerGid, vote })
    .onConflictDoUpdate({
      target: [pdpDialVotes.shopifyProductId, pdpDialVotes.dimension, pdpDialVotes.customerGid],
      set:    { vote },
    })

  invalidateCache(KV_KEYS.dialAggregate(shopifyProductId))
  return { ok: true }
}

/** Returns this customer's existing votes for a product keyed by dimension. */
export async function getCustomerVotes(
  shopifyProductId: string,
  customerGid:      string,
): Promise<Record<string, 1 | -1>> {
  const rows = await db
    .select({ dimension: pdpDialVotes.dimension, vote: pdpDialVotes.vote })
    .from(pdpDialVotes)
    .where(and(eq(pdpDialVotes.shopifyProductId, shopifyProductId), eq(pdpDialVotes.customerGid, customerGid)))

  const out: Record<string, 1 | -1> = {}
  for (const r of rows) {
    out[r.dimension] = (r.vote >= 1 ? 1 : -1)
  }
  return out
}

// ─── Product-level aggregate votes (v2 PDP redesign) ─────────────────────

export interface ProductVoteAggregate {
  agrees:    number
  disagrees: number
  agreePct:  number
}

/**
 * Neon burn fix (owner direction 2026-11-27). This used to cache one KV entry
 * per product for 5 minutes, so crawlers walking ~5,000 PDPs queried Neon on
 * almost every render and kept the compute awake. pdp_product_votes is tiny,
 * so the whole table is now one KV index, refreshed on the hour every six hours
 * (hourly-neon-work.server.ts); castProductVote busts it.
 */
const PRODUCT_VOTE_INDEX_MEMO = 300

type ProductVoteIndex = Record<string, { agrees: number; disagrees: number }>

async function getProductVoteIndex(): Promise<ProductVoteIndex | null> {
  const hit = await kvGetMemo<ProductVoteIndex>(KV_KEYS.productVoteIndex, PRODUCT_VOTE_INDEX_MEMO)
  if (hit && typeof hit === 'object') return hit
  try {
    return await refreshProductVoteIndex()
  } catch (err) {
    console.error('[dial-votes] product vote index query failed:', err)
    return null
  }
}

/** Re-reads the table into KV. Throws when the query fails, leaving the old copy in place. */
export async function refreshProductVoteIndex(): Promise<ProductVoteIndex> {
  const rows = await db
    .select({
      id:        pdpProductVotes.shopifyProductId,
      agrees:    sql<number>`sum(case when ${pdpProductVotes.vote} > 0 then 1 else 0 end)`.mapWith(Number),
      disagrees: sql<number>`sum(case when ${pdpProductVotes.vote} < 0 then 1 else 0 end)`.mapWith(Number),
    })
    .from(pdpProductVotes)
    .groupBy(pdpProductVotes.shopifyProductId)
  const index: ProductVoteIndex = {}
  for (const r of rows) index[r.id] = { agrees: r.agrees ?? 0, disagrees: r.disagrees ?? 0 }
  await kvSet(KV_KEYS.productVoteIndex, index, HOURLY_REFRESHED_TTL_SECONDS).catch(() => {})
  primeKvMemo(KV_KEYS.productVoteIndex, index)
  return index
}

/** Returns {agrees, disagrees, agreePct} for the product's aggregate vote. */
export async function getProductVoteAggregate(
  shopifyProductId: string,
): Promise<ProductVoteAggregate> {
  const row = (await getProductVoteIndex())?.[shopifyProductId]
  const agrees    = row?.agrees    ?? 0
  const disagrees = row?.disagrees ?? 0
  const total     = agrees + disagrees
  const agreePct  = total > 0 ? Math.round((agrees / total) * 100) : 0
  return { agrees, disagrees, agreePct }
}

/**
 * Upserts a customer's aggregate vote for a product. Flipping is allowed —
 * the unique index on (product, customer) guarantees one vote per user.
 */
export async function castProductVote(params: {
  shopifyProductId: string
  customerGid:      string
  vote:             1 | -1
}): Promise<{ ok: true }> {
  const { shopifyProductId, customerGid, vote } = params

  await db
    .insert(pdpProductVotes)
    .values({ shopifyProductId, customerGid, vote })
    .onConflictDoUpdate({
      target: [pdpProductVotes.shopifyProductId, pdpProductVotes.customerGid],
      set:    { vote },
    })

  invalidateCache(KV_KEYS.productVoteIndex)
  await kvDel(KV_KEYS.productVoteIndex).catch(() => {})
  return { ok: true }
}

/** Returns this customer's existing product-level vote, or null if none. */
export async function getCustomerProductVote(
  shopifyProductId: string,
  customerGid:      string,
): Promise<1 | -1 | null> {
  const [row] = await db
    .select({ vote: pdpProductVotes.vote })
    .from(pdpProductVotes)
    .where(and(
      eq(pdpProductVotes.shopifyProductId, shopifyProductId),
      eq(pdpProductVotes.customerGid, customerGid),
    ))
    .limit(1)

  if (!row) return null
  return row.vote >= 1 ? 1 : -1
}
