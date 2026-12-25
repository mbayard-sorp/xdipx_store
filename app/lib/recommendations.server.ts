import { db } from '~/lib/db.server'
import { productCopurchase } from '../../db/schema'
import { invalidateCache, kvDel, kvGetMemo, kvSet, primeKvMemo, KV_KEYS } from '~/lib/kv.server'
import { HOURLY_REFRESHED_TTL_SECONDS } from '~/lib/neon-quiet'
import { getProductByHandle, getProductsByTag } from '~/lib/shopify.server'

/**
 * Neon burn fix (owner direction 2026-11-27). The rail used to cache one KV
 * entry per handle, so the first render of each of ~5,000 products in every
 * cache window queried Neon. Crawlers walk the catalog continuously, which
 * kept the compute awake. product_copurchase is tiny (tens of rows), so the
 * whole table now lives in one KV index for the entire
 * catalog, refreshed on the hour every six hours (hourly-neon-work.server.ts).
 * The order webhook busts it when it writes a pair.
 */
const INDEX_MEMO_SECONDS = 300

/** handle -> co-purchased handles, most frequent first. */
export type CopurchaseIndex = Record<string, string[]>

export function buildCopurchaseIndex(
  rows: ReadonlyArray<{ handleA: string; handleB: string; count: number }>,
): CopurchaseIndex {
  const pairs: Record<string, Array<[string, number]>> = {}
  for (const r of rows) {
    if (!r.handleA || !r.handleB || r.handleA === r.handleB) continue
    ;(pairs[r.handleA] ??= []).push([r.handleB, r.count])
    ;(pairs[r.handleB] ??= []).push([r.handleA, r.count])
  }
  const out: CopurchaseIndex = {}
  for (const [h, list] of Object.entries(pairs)) {
    out[h] = list.sort((x, y) => y[1] - x[1]).map(([other]) => other)
  }
  return out
}

async function getCopurchaseIndex(): Promise<CopurchaseIndex | null> {
  const hit = await kvGetMemo<CopurchaseIndex>(KV_KEYS.fbtIndex, INDEX_MEMO_SECONDS)
  if (hit && typeof hit === 'object') return hit
  try {
    return await refreshCopurchaseIndex()
  } catch (err) {
    // Never cache a failure: the next request should retry the query.
    console.error('[recommendations] copurchase index query failed:', err)
    return null
  }
}

/** Re-reads the table into KV. Throws when the query fails, leaving the old copy in place. */
export async function refreshCopurchaseIndex(): Promise<CopurchaseIndex> {
  const rows = await db
    .select({
      handleA: productCopurchase.handleA,
      handleB: productCopurchase.handleB,
      count:   productCopurchase.count,
    })
    .from(productCopurchase)
  const index = buildCopurchaseIndex(rows)
  await kvSet(KV_KEYS.fbtIndex, index, HOURLY_REFRESHED_TTL_SECONDS).catch(() => {})
  primeKvMemo(KV_KEYS.fbtIndex, index)
  return index
}

/** Call after writing product_copurchase so the next PDP render sees the new pair. */
export async function invalidateCopurchaseIndex(): Promise<void> {
  invalidateCache(KV_KEYS.fbtIndex)
  await kvDel(KV_KEYS.fbtIndex).catch(() => {})
}

/**
 * Real cross-sell signal for the PDP "Complete the set" rail — complements,
 * never substitutes.
 *
 * Ticket #3447: this used to fall back to a same-tag lookup whenever
 * `product_copurchase` had no rows for a handle. `tags[0]` is the
 * alphabetically-first tag, almost always the `brand:<vendor>` tag, so the
 * fallback recommended cheaper ALTERNATIVES from the same vendor directly
 * under the buy button. That lookup now lives in `getSimilarByTag()` below,
 * for the Ask Emma "similar products" tool, where a same-category suggestion
 * is the right answer.
 *
 * This function returns real order co-purchase data only, and `[]` for a
 * handle with none: an empty rail is strictly better than one that argues
 * against the sale. The PDP fills the rest from real pairing data
 * (`xdipx.accessory_product_ids` / `xdipx.pairing_why`).
 */
export async function getFrequentlyBoughtWith(handle: string, limit = 4): Promise<string[]> {
  const index = await getCopurchaseIndex()
  return (index?.[handle] ?? []).filter(h => h !== handle).slice(0, limit)
}

/**
 * Tag-based "similar" lookup (same category, usually same vendor) for the
 * Ask Emma / IVR `recommendSimilar` tool, where a substitute IS the right
 * answer to "show me something similar to this". Do not use this for any
 * PDP cross-sell surface — see `getFrequentlyBoughtWith` above.
 */
export async function getSimilarByTag(handle: string, limit = 2): Promise<string[]> {
  try {
    const product = await getProductByHandle(handle)
    if (!product) return []

    const tag = product.tags?.[0]
    if (!tag) return []

    const products = await getProductsByTag(tag, limit + 5)
    return products
      .map(p => p.handle)
      .filter(h => h !== handle)
      .slice(0, limit)
  } catch {
    return []
  }
}
