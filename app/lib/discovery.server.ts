/**
 * Server-side discovery infra for the home page "Find you in a product" surface.
 *
 * Builds a lean product index (mood/audience/matters/category) over the
 * Shopify catalog via Admin GraphQL, caches it in KV, and exposes scoring
 * + ranking helpers for the home loader and `/api/discovery`.
 *
 * Stays small (one record per product, no descriptions or HTML) so the full
 * 3K-SKU index fits comfortably in KV and is fast to ship to the client.
 */

import { eq } from 'drizzle-orm'
import { db } from '~/lib/db.server'
import { discoveryIndexPayload, nalpacPriceHistory } from '../../db/schema'
import { adminGraphQL } from '~/lib/shopify.server'
import { kvDel, kvGet, kvSet, isKvConfigured } from '~/lib/kv.server'
import type { ProductTypeDial } from '~/types'
import type {
  Category,
  DiscoveryProduct,
  DiscoveryState,
  Rail,
} from '~/types/discovery'
import { availableToArrays, computeAvailable, rankRails, rankSingleRail } from '~/lib/discovery-emma'
import type { ChipAvailabilityArrays } from '~/lib/discovery-emma'
import type { ScoredProduct } from '~/types/discovery'
import { normalizeTag } from '~/lib/discovery-tags'
import { gateCardArtFrame } from '~/lib/card-art-gate'
import {
  getActiveDiscoveryRules,
  getInventoryMin,
  applyRules,
  fillFallbacks,
  autoLoosen,
  resolveCollectionPins,
} from '~/lib/discovery-rules.server'

/**
 * Bump when the index shape changes so old cached entries are ignored.
 * KV writes and reads are namespaced by version; old entries expire on TTL.
 */
// v7: DiscoveryProduct gained defaultVariantId (first variant GID) so the
//     discover-page FitCard can add to cart directly; v6 entries lack it and
//     the card would fall back to PDP-link-only for every product.
// v6: DiscoveryProduct gained priceMax + compareAtPrice + colorValues +
//     sizeValues for the home-page card savings line and color/size indicators.
//     v5 entries lack these; the card would render no savings/indicators.
// v5: DiscoveryProduct gained totalInventory + productType fields.
//     v4 cached entries lack these; without a bump the rules engine would
//     see undefined for both and the inventory-floor filter would be a no-op.
// v3: category source switched from xdipx.product_type_dial mapping to
//     direct membership in the four top-level Shopify collections
//     (Pleasure / Play / Body / Wear). v2 cached entries reference the
//     old categorization. Bumping invalidates them.
// v2: tag values normalized (Title-Case canonical form) before indexing.
// v8: added `brand` (Shopify product `vendor`) to the DiscoveryProduct shape.
// Bumping the version namespaces the KV/Neon payload so a deploy with the new
// shape never reads stale v7 entries that lack `brand`.
// v9: added `mapPrice` (xdipx.map_price) so the storefront cards can gate the
//     struck price + badge on the MAP rule (ticket #3675). v8 entries lack it;
//     the gate reads a missing value as "no MAP", i.e. the pre-fix behavior, so
//     the bump forces a rebuild that populates the field for MAP-locked SKUs.
// v10: added `discontinuedAt` (xdipx.discontinued_at) so the curiosity shelf
//     can test the owner's canonical lifecycle STATE instead of the editorial
//     `productType` string (#14925). v9 entries lack the field, and a missing
//     value reads as `null`, i.e. "not discontinued", which is the OPPOSITE of
//     safe here, because it would let the shelf treat a genuinely discontinued
//     product as live until the rebuild lands. Hence the bump rather than a
//     tolerant read: the shelf must never run this test against a payload that
//     structurally cannot answer it.
// v11: added `sku` (default variant SKU) + `feedQty` (nalpac_price_history.qty
//     joined by that sku) so the curiosity shelf and the discovery rails can
//     run the feed-aware eligibility gate (ticket #20826, `feed-eligibility.ts`).
//     v10 entries lack both, which read as `null` — "no signal" — on either
//     field, i.e. the gate never fires until the rebuild lands. Bumped rather
//     than left tolerant for the same reason v10 was: a stale cached entry
//     must never silently skip a gate the new code assumes is live.
/**
 * Exported so the SEO coverage gauge (seo-daily.server.ts) measures the SAME
 * payload the storefront serves. It previously hardcoded `version = 'v7'`, so
 * when v8 shipped on 2026-08-16 the gauge silently froze on a five-week-old
 * payload and kept reporting 4,380 products while the live index held 4,982.
 * A stale number that looks live is worse than no number, so the version now
 * has exactly one definition and a bump moves every reader at once.
 */
export const INDEX_VERSION = 'v11'
export const INDEX_KEY = `discovery:index:${INDEX_VERSION}`
export const INDEX_TTL_SECONDS = 60 * 60 * 24 // 24h — matches vocab TTL; bust explicitly via invalidateDiscoveryIndex() on tag/catalog changes

/**
 * "The catalog changed since the last crawl."
 *
 * Set by the products/create and products/update webhooks, cleared by a
 * successful rebuild. `/cron/warm` reads it to decide whether a full crawl is
 * warranted, which turned 96 unconditional rebuilds a day into one per actual
 * catalog change plus a floor.
 *
 * Not versioned with INDEX_VERSION on purpose: a deploy that bumps the version
 * should not silently inherit "clean" from the previous shape, and an
 * unversioned key that survives is harmless — the worst case is one extra
 * rebuild.
 */
export const INDEX_DIRTY_KEY = 'discovery:index-dirty'

/**
 * Mirror of the durable row's `built_at` in KV, so /cron/warm can read the
 * index age every 15 minutes without waking Neon. Written after every durable
 * upsert and re-seeded from Neon on a miss; Neon stays the source of truth.
 */
const INDEX_BUILT_AT_KEY = 'discovery:index-built-at'
const INDEX_BUILT_AT_TTL_SECONDS = 24 * 60 * 60
/** Long enough that the flag outlives any plausible gap between cron ticks. */
const INDEX_DIRTY_TTL_SECONDS = 60 * 60 * 24

/**
 * Mark the discovery index stale. Best-effort by design: a webhook must never
 * fail because the flag write did, and a missed flag costs at most one stale
 * cron window, which the staleness floor in `/cron/warm` then covers.
 */
export async function markDiscoveryIndexDirty(reason: string): Promise<void> {
  try {
    await kvSet(INDEX_DIRTY_KEY, { at: Date.now(), reason }, INDEX_DIRTY_TTL_SECONDS)
  } catch (err) {
    console.error('[discovery] could not mark index dirty:', err)
  }
}

export async function isDiscoveryIndexDirty(): Promise<boolean> {
  try {
    return (await kvGet<{ at: number }>(INDEX_DIRTY_KEY)) != null
  } catch (err) {
    // Unknown means rebuild. A KV read failure must not freeze the index.
    console.error('[discovery] dirty-flag read failed, assuming dirty:', err)
    return true
  }
}

async function clearDiscoveryIndexDirty(): Promise<void> {
  try {
    await kvDel(INDEX_DIRTY_KEY)
  } catch (err) {
    console.error('[discovery] could not clear index dirty flag:', err)
  }
}

/**
 * Rebuild anyway once the index is this old, however quiet the catalog has been.
 *
 * The dirty flag only covers changes that arrive as a products/* webhook. A
 * collection edit, a missed delivery, or a KV eviction of the flag itself would
 * otherwise leave a stale index indefinitely, so the floor is what makes "skip
 * the rebuild" safe rather than a way to freeze the catalog. Six hours is four
 * crawls a day instead of ninety-six, and well inside the index's own 24h TTL.
 */
export const INDEX_STALE_FLOOR_MS = 6 * 60 * 60 * 1000

/**
 * Should `/cron/warm` spend a full catalog crawl this tick?
 *
 * Pure so the decision is testable on its own: the cost of getting it wrong is
 * either a starved rate-limit bucket (rebuild too often) or a frozen catalog
 * (rebuild too rarely), and neither is something to discover in production.
 *
 * `ageMs === null` means no durable index row at all — never built, or the
 * version was just bumped. That always rebuilds, on any tick. A dirty or stale
 * index rebuilds only when `topOfHour` is not false (see the Neon note below).
 */
export function shouldRebuildDiscoveryIndex(
  input: { dirty: boolean; ageMs: number | null; topOfHour?: boolean },
): { rebuild: boolean; reason: string } {
  if (input.ageMs == null) return { rebuild: true, reason: 'no durable index row' }
  const stale = input.ageMs >= INDEX_STALE_FLOOR_MS
  if (!input.dirty && !stale) {
    return { rebuild: false, reason: `index clean and ${Math.round(input.ageMs / 60_000)}min old` }
  }
  // A rebuild writes the index to Neon, and any write between the :00 ticks
  // wakes a compute that would otherwise be asleep, for at least five billed
  // minutes. Product-update webhooks arrive all day, so rebuilding on the next
  // 15-minute tick woke Neon about 14 times in 18 hours (measured 2026-12-22).
  // Holding the rebuild for the :00 tick, when the hourly crons already have
  // Neon awake, costs at most 45 minutes of discovery freshness.
  if (input.topOfHour === false) {
    return { rebuild: false, reason: `${input.dirty ? 'catalog changed' : 'index past the staleness floor'}, deferred to the :00 tick` }
  }
  if (input.dirty) return { rebuild: true, reason: 'catalog changed since last crawl' }
  return { rebuild: true, reason: `index ${Math.round(input.ageMs / 3600_000)}h old, past the staleness floor` }
}

/**
 * Age of the durable index row, or null when there is no row (never built, or
 * the version was just bumped). Null reads as "stale" at every call site: a
 * missing index is the one case that must always rebuild.
 */
export async function getDiscoveryIndexAgeMs(): Promise<number | null> {
  const mirrored = await kvGet<{ version: string; at: number }>(INDEX_BUILT_AT_KEY).catch(() => null)
  if (mirrored && mirrored.version === INDEX_VERSION && typeof mirrored.at === 'number') {
    return Date.now() - mirrored.at
  }
  try {
    const [row] = await db
      .select({ builtAt: discoveryIndexPayload.builtAt })
      .from(discoveryIndexPayload)
      .where(eq(discoveryIndexPayload.version, INDEX_VERSION))
      .limit(1)
    if (!row?.builtAt) return null
    const at = new Date(row.builtAt).getTime()
    await rememberIndexBuiltAt(at)
    return Date.now() - at
  } catch (err) {
    // Unknown age reads as stale, same as a failed dirty read: the failure mode
    // we refuse is a frozen index, not an extra crawl.
    console.error('[discovery] index age read failed, treating as stale:', err)
    return null
  }
}

async function rememberIndexBuiltAt(at: number): Promise<void> {
  await kvSet(INDEX_BUILT_AT_KEY, { version: INDEX_VERSION, at }, INDEX_BUILT_AT_TTL_SECONDS).catch(() => {})
}

/**
 * Vocabulary cache: distinct mood/audience/matters tag values actually
 * present on active products. Derived from the index, cached 24h so the
 * UI picks up new tags Merchandisers add in Shopify within a day without
 * a deploy. Refreshed as a side effect of any index rebuild.
 */
export const VOCAB_KEY = `discovery:vocab:${INDEX_VERSION}`
export const VOCAB_TTL_SECONDS = 60 * 60 * 24 // 24h

/**
 * Top-level category source of truth: membership in these four Shopify
 * collections. The home page's nav uses these same four buckets, so
 * rail assignment matches what a merchandiser sees in Shopify Admin.
 *
 * If a product is in more than one of these collections, the priority
 * below decides which rail it lands in (Pleasure first, Wear last).
 */
const CATEGORY_COLLECTION_IDS: Record<Category, string> = {
  Pleasure: 'gid://shopify/Collection/330228727979',
  Play:     'gid://shopify/Collection/330228695211',
  Body:     'gid://shopify/Collection/330227581099',
  Wear:     'gid://shopify/Collection/330229514411',
}
/** Tie-breaker order for products that live in multiple top-level collections. */
const CATEGORY_PRIORITY: Category[] = ['Pleasure', 'Play', 'Body', 'Wear']

/**
 * Best-effort subcategory label for the product card caption, derived
 * from `xdipx.product_type_dial`. Falls back to the category name when
 * the dial is unset or doesn't have a mapping. Subcategory is display-
 * only — it does NOT decide which rail a product appears in.
 */
function dialToSubcategory(dial: ProductTypeDial | '' | undefined): string | null {
  switch (dial) {
    case 'vibrator':    return 'Vibrators'
    case 'dildo':       return 'Dildos'
    case 'anal':        return 'Anal'
    case 'cock-ring':
    case 'stroker':
    case 'extender':
    case 'pump':
    case 'sex-machine': return 'For Him'
    case 'bondage':     return 'Bondage & Kink'
    case 'couples':     return 'Couples'
    case 'lube':        return 'Lubricants'
    case 'massage':     return 'Massage'
    case 'enhancer':
    case 'wellness':    return 'Wellness'
    case 'wear':        return 'Lingerie'
    case 'harness':     return 'Accessories'
    default:            return null
  }
}

/**
 * Trim, normalize to canonical Title-Case storage form, and dedupe
 * within a single product's tag list. Merchandisers sometimes tag the
 * same product with `Sensual` AND `sensual`; this collapses them.
 * Display-formatting (hyphen→space, small-word lowercasing) happens
 * downstream in the Chip component via `displayLabel`.
 */
function cleanTagList(arr: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of arr) {
    const v = normalizeTag(raw)
    if (!v || seen.has(v)) continue
    seen.add(v)
    out.push(v)
  }
  return out
}

/* ─── Index builder (Admin GraphQL, paginated) ────────────────────────── */

interface AdminProductNode {
  id:           string
  handle:       string
  title:        string
  status:       string
  productType:  string | null   // Shopify's native "Product organization → Type"
  vendor: string | null
  featuredImage: { url: string; altText: string | null } | null
  variants: { nodes: Array<{ id: string; sku?: string | null }> } | null
  priceRangeV2: {
    minVariantPrice: { amount: string }
    maxVariantPrice: { amount: string } | null
  }
  compareAtPriceRange: {
    minVariantCompareAtPrice: { amount: string } | null
  } | null
  options: Array<{ name: string; optionValues: Array<{ name: string }> }>
  totalInventory:   number | null
  originalPriceRaw: { value: string | null } | null
  mapPriceRaw:      { value: string | null } | null
  productTypeDial:  { value: string | null } | null
  discontinuedAtRaw:{ value: string | null } | null
  cardArtBlockedRaw: { value: string | null } | null
  moodImageUrlRaw:  { value: string | null } | null
  moodTagsRaw:      { value: string | null } | null
  audienceTagsRaw:  { value: string | null } | null
  mattersTagsRaw:   { value: string | null } | null
}

/**
 * Derive Color and Size/Length indicator values from a product's own Shopify
 * options. Per-product only (the discovery index is flat — it does NOT run the
 * vault's cross-product master-collapse). Shopify's default single-variant
 * "Title / Default Title" option is ignored because it matches neither axis.
 */
function classifyOptionValues(
  options: Array<{ name: string; optionValues: Array<{ name: string }> }>,
): { colorValues: string[]; sizeValues: string[] } {
  let colorValues: string[] = []
  let sizeValues: string[] = []
  for (const o of options) {
    const name = o.name.toLowerCase()
    const values = o.optionValues.map(v => v.name.trim()).filter(Boolean)
    if (/colou?r/.test(name)) colorValues = values
    else if (/size|length/.test(name)) sizeValues = values
  }
  return { colorValues, sizeValues }
}

/**
 * Derive the card's pricing + variant-indicator fields from an Admin node.
 * `priceMax` is null when it equals (or is below) the min, so the card knows
 * to show a single price rather than a "$min–$max" range. `compareAtPrice` is
 * null unless it sits strictly above the min price (i.e. there's real savings).
 */
function derivePricingAndOptions(n: AdminProductNode, price: number): {
  priceMax: number | null
  compareAtPrice: number | null
  mapPrice: number | null
  colorValues: string[]
  sizeValues: string[]
} {
  const maxRaw = Number(n.priceRangeV2.maxVariantPrice?.amount)
  const priceMax = Number.isFinite(maxRaw) && maxRaw > price ? maxRaw : null

  // MSRP source mirrors the PLP/VaultCard: prefer the curated
  // `xdipx.original_price` metafield, fall back to Shopify's native
  // compare-at. Only counts as savings when it sits above the live price.
  const originalRaw = Number(n.originalPriceRaw?.value)
  const compareRaw = Number(n.compareAtPriceRange?.minVariantCompareAtPrice?.amount)
  const msrp = Number.isFinite(originalRaw) && originalRaw > 0
    ? originalRaw
    : Number.isFinite(compareRaw) ? compareRaw : NaN
  const compareAtPrice = Number.isFinite(msrp) && msrp > price ? msrp : null

  // MAP floor for the discount-display gate (ticket #3675). Null when absent or
  // zero, which the gate reads as "no MAP, discount framing allowed".
  const mapRaw = Number(n.mapPriceRaw?.value)
  const mapPrice = Number.isFinite(mapRaw) && mapRaw > 0 ? mapRaw : null

  const { colorValues, sizeValues } = classifyOptionValues(n.options ?? [])
  return { priceMax, compareAtPrice, mapPrice, colorValues, sizeValues }
}

interface AdminProductsPage {
  products: {
    pageInfo: { hasNextPage: boolean; endCursor: string | null }
    nodes:    AdminProductNode[]
  }
}

const PRODUCTS_PAGE_QUERY = /* GraphQL */ `
  query DiscoveryIndexPage($cursor: String) {
    products(first: 100, after: $cursor, query: "status:active") {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        handle
        title
        status
        productType
        vendor
        featuredImage { url altText }
        variants(first: 1) { nodes { id sku } }
        priceRangeV2 { minVariantPrice { amount } maxVariantPrice { amount } }
        compareAtPriceRange { minVariantCompareAtPrice { amount } }
        options(first: 3) { name optionValues { name } }
        totalInventory
        originalPriceRaw: metafield(namespace: "xdipx", key: "original_price")     { value }
        mapPriceRaw:      metafield(namespace: "xdipx", key: "map_price")          { value }
        productTypeDial:  metafield(namespace: "xdipx", key: "product_type_dial") { value }
        discontinuedAtRaw: metafield(namespace: "xdipx", key: "discontinued_at")   { value }
        cardArtBlockedRaw: metafield(namespace: "xdipx", key: "card_art_blocked")  { value }
        moodImageUrlRaw:  metafield(namespace: "xdipx", key: "mood_image_url")     { value }
        moodTagsRaw:      metafield(namespace: "xdipx", key: "mood_tags")          { value }
        audienceTagsRaw:  metafield(namespace: "xdipx", key: "audience_tags")      { value }
        mattersTagsRaw:   metafield(namespace: "xdipx", key: "matters_tags")       { value }
      }
    }
  }
`

function parseListMetafield(value: string | null | undefined): string[] {
  if (!value) return []
  // Shopify list.text metafields serialize as JSON arrays.
  if (value.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(value)
      return Array.isArray(parsed) ? parsed.map(String) : []
    } catch { return [] }
  }
  // Tolerate legacy single-value or comma-separated payloads.
  return value.split(',').map(s => s.trim()).filter(Boolean)
}

function nodeToDiscoveryProduct(
  n: AdminProductNode,
  categoryMap: Map<string, Category>,
): DiscoveryProduct | null {
  // Source of truth: top-level collection membership. Products that aren't
  // in any of the four nav collections are dropped from the discovery
  // surface entirely (matches the merchandiser's mental model).
  const category = categoryMap.get(n.id)
  if (!category) return null

  const price = Number(n.priceRangeV2.minVariantPrice.amount)
  if (!Number.isFinite(price) || price <= 0) return null

  // Subcategory is display-only (product card caption). Best-effort from
  // the dial; falls back to the category name when the dial is unset.
  const dial = (n.productTypeDial?.value as ProductTypeDial | null) ?? ''
  const subcategory = dialToSubcategory(dial) ?? category

  const mood = cleanTagList(parseListMetafield(n.moodTagsRaw?.value))
  const audience = cleanTagList(parseListMetafield(n.audienceTagsRaw?.value))
  const matters = cleanTagList(parseListMetafield(n.mattersTagsRaw?.value))

  // productType: Shopify's native "Product organization → Type" — the field
  // curators actually edit per product in Shopify admin. Powers exclusion
  // rules ("hide everything with type Discontinued"). Separate from the dial.
  const productType = (n.productType ?? '').trim() || null
  const productTypeDial = dial || null
  // The owner's canonical lifecycle signal (2026-09-25). Carried alongside
  // productType, never derived from it: the type string is editorial taxonomy
  // and is wrong on hundreds of sellable products (#14925).
  const discontinuedAt = (n.discontinuedAtRaw?.value ?? '').trim() || null

  const { priceMax, compareAtPrice, mapPrice, colorValues, sizeValues } = derivePricingAndOptions(n, price)

  // The card-art doctrine gate (#9675) on this data path. `gateCardImages()` in
  // shopify.server.ts guards every caller that goes through `nodeToProduct()`;
  // this index is a second path to the same pixels (the homepage hero's
  // `featured[0]`, every homepage rail, and `/discover`), so it has to ask the
  // same question itself. See app/lib/card-art-gate.ts.
  const cardArt = gateCardArtFrame(
    { url: n.featuredImage?.url ?? null, altText: n.featuredImage?.altText ?? null },
    { cardArtBlocked: n.cardArtBlockedRaw?.value, moodImageUrl: n.moodImageUrlRaw?.value },
  )

  return {
    id:          n.id,
    handle:      n.handle,
    title:       n.title,
    defaultVariantId: n.variants?.nodes?.[0]?.id ?? null,
    price,
    priceMax,
    compareAtPrice,
    mapPrice,
    colorValues,
    sizeValues,
    imageUrl:    cardArt.url,
    imageAlt:    cardArt.altText,
    category,
    subcategory,
    brand:       (n.vendor ?? '').trim() || null,
    mood,
    audience,
    matters,
    totalInventory: n.totalInventory ?? null,
    productType,
    productTypeDial,
    discontinuedAt,
    sku: n.variants?.nodes?.[0]?.sku ?? null,
    // Populated in a single bulk pass over the whole page in
    // `buildDiscoveryIndex`, once every product's `sku` is known — not here,
    // where joining per product would mean one query per product.
    feedQty: null,
  }
}

/* ─── Collection-membership lookup ────────────────────────────────────── */

const COLLECTION_PRODUCTS_QUERY = /* GraphQL */ `
  query DiscoveryCollectionProducts($id: ID!, $cursor: String) {
    collection(id: $id) {
      products(first: 250, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { id }
      }
    }
  }
`

interface CollectionProductsPage {
  collection: {
    products: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null }
      nodes:    { id: string }[]
    } | null
  } | null
}

/**
 * Pacing for the full-catalog crawl, derived rather than guessed.
 *
 * Shopify's Admin GraphQL bucket is 2,000 points refilling at 100/s. One
 * PRODUCTS_PAGE_QUERY page costs 128 points, so a page cycle that consumes
 * without draining must take at least 128/100 = 1.28s. Anything faster spends
 * the bucket down no matter how many pages there are; the delay is not a
 * politeness knob, it is the break-even.
 *
 * The first version of this used a flat 400ms, which felt reasonable and was
 * arithmetically useless: measured in production, a page took ~332ms of network
 * plus 400ms of delay = a 732ms cycle, so the crawl drew 175 points/s against a
 * 100/s refill and bottomed the bucket at 54/2000 — worse than the 128 it was
 * meant to fix. Slowing a drain is not the same as stopping it.
 *
 * Sized off the real numbers with headroom: a ~1.83s cycle draws ~70 points/s,
 * leaving ~30/s of refill for everyone else, and a full 46-page crawl takes
 * ~84s. That cost is affordable precisely because the rebuild is now gated on
 * an actual catalog change (see shouldRebuildDiscoveryIndex) instead of firing
 * every 15 minutes.
 */
const BUCKET_RESTORE_RATE_PER_SEC = 100
const CRAWL_PAGE_COST_POINTS = 128
/** Slowest observed page round-trip; subtracted so the delay tops up the cycle. */
const CRAWL_PAGE_NETWORK_MS = 350
/** Break-even cycle, below which the crawl drains the bucket no matter what. */
export const CRAWL_BREAKEVEN_CYCLE_MS =
  (CRAWL_PAGE_COST_POINTS / BUCKET_RESTORE_RATE_PER_SEC) * 1000
/** 1.43x break-even: enough margin that a slow page cannot tip it negative. */
const CRAWL_TARGET_CYCLE_MS = Math.round(CRAWL_BREAKEVEN_CYCLE_MS * 1.43)
export const CRAWL_PAGE_DELAY_MS = Math.max(0, CRAWL_TARGET_CYCLE_MS - CRAWL_PAGE_NETWORK_MS)

const pause = (ms: number) => new Promise(r => setTimeout(r, ms))

async function fetchCollectionProductIds(collectionGid: string): Promise<Set<string>> {
  const ids = new Set<string>()
  let cursor: string | null = null
  let first = true
  while (true) {
    if (!first) await pause(CRAWL_PAGE_DELAY_MS)
    first = false
    const data: CollectionProductsPage = await adminGraphQL<CollectionProductsPage>(
      COLLECTION_PRODUCTS_QUERY,
      { id: collectionGid, cursor },
    )
    const page = data.collection?.products
    if (!page) break
    for (const n of page.nodes) ids.add(n.id)
    if (!page.pageInfo.hasNextPage) break
    cursor = page.pageInfo.endCursor
    if (!cursor) break
  }
  return ids
}

/* ─── Collection-by-handle lookup (for curator fallback pins) ─────────── */

const COLLECTION_BY_HANDLE_QUERY = /* GraphQL */ `
  query DiscoveryCollectionByHandle($handle: String!) {
    collectionByHandle(handle: $handle) { id }
  }
`

interface CollectionByHandleResponse {
  collectionByHandle: { id: string } | null
}

const COLLECTION_HANDLE_CACHE_TTL = 30 * 60 // 30 min
const collectionHandleKey = (h: string) => `discovery:collection-pin:${INDEX_VERSION}:${h}`

/**
 * Resolve a Shopify collection handle to an ordered array of product IDs in
 * that collection. KV-cached for 30 minutes per handle so a busy admin page
 * isn't hammering the Admin API.
 *
 * Returns an empty array (and caches it) when the handle resolves to no
 * collection — the curator likely typed it wrong, but we don't want the
 * miss to keep round-tripping to Shopify every request.
 */
export async function getProductIdsByCollectionHandle(handle: string): Promise<string[]> {
  const key = handle.trim().toLowerCase()
  if (!key) return []
  const cacheKey = collectionHandleKey(key)
  const cached = await kvGet<string[]>(cacheKey)
  if (cached && Array.isArray(cached)) return cached

  let ids: string[] = []
  try {
    const data: CollectionByHandleResponse = await adminGraphQL<CollectionByHandleResponse>(
      COLLECTION_BY_HANDLE_QUERY,
      { handle: key },
    )
    const gid = data.collectionByHandle?.id
    if (gid) {
      const set = await fetchCollectionProductIds(gid)
      ids = Array.from(set)
    }
  } catch (err) {
    console.error('[discovery] getProductIdsByCollectionHandle error for', key, err)
    return [] // don't cache an error
  }

  await kvSet(cacheKey, ids, COLLECTION_HANDLE_CACHE_TTL)
  return ids
}

/* ─── Honorary-membership fetcher (for collection-pin fallbacks) ────────── */

const NODES_BY_IDS_QUERY = /* GraphQL */ `
  query DiscoveryHonoraryNodes($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Product {
        id
        handle
        title
        status
        productType
        vendor
        featuredImage { url altText }
        variants(first: 1) { nodes { id } }
        priceRangeV2 { minVariantPrice { amount } maxVariantPrice { amount } }
        compareAtPriceRange { minVariantCompareAtPrice { amount } }
        options(first: 3) { name optionValues { name } }
        totalInventory
        originalPriceRaw: metafield(namespace: "xdipx", key: "original_price")     { value }
        mapPriceRaw:      metafield(namespace: "xdipx", key: "map_price")          { value }
        productTypeDial:  metafield(namespace: "xdipx", key: "product_type_dial") { value }
        discontinuedAtRaw: metafield(namespace: "xdipx", key: "discontinued_at")   { value }
        cardArtBlockedRaw: metafield(namespace: "xdipx", key: "card_art_blocked")  { value }
        moodImageUrlRaw:  metafield(namespace: "xdipx", key: "mood_image_url")     { value }
        moodTagsRaw:      metafield(namespace: "xdipx", key: "mood_tags")          { value }
        audienceTagsRaw:  metafield(namespace: "xdipx", key: "audience_tags")      { value }
        mattersTagsRaw:   metafield(namespace: "xdipx", key: "matters_tags")       { value }
      }
    }
  }
`

interface NodesByIdsResponse {
  nodes: Array<AdminProductNode | null>
}

/**
 * Fetch products by Shopify GID for use as collection-pin "honorary members"
 * of a category — pinned products surface in the rail even when they aren't
 * in the corresponding top-level nav collection. The `category` arg is
 * forced onto each returned product so they slot into the right rail.
 *
 * Batches in groups of 100 (the practical Admin GraphQL node-list limit).
 * Returns active products only; inactive ones are dropped silently.
 */
export async function fetchHonoraryProducts(
  ids: string[],
  category: Category,
): Promise<DiscoveryProduct[]> {
  if (ids.length === 0) return []
  const out: DiscoveryProduct[] = []
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100)
    let resp: NodesByIdsResponse
    try {
      resp = await adminGraphQL<NodesByIdsResponse>(NODES_BY_IDS_QUERY, { ids: batch })
    } catch (err) {
      console.error('[discovery] fetchHonoraryProducts batch failed:', err)
      continue
    }
    for (const node of resp.nodes) {
      if (!node || node.status !== 'ACTIVE') continue
      const price = Number(node.priceRangeV2.minVariantPrice.amount)
      if (!Number.isFinite(price) || price <= 0) continue
      const dial = (node.productTypeDial?.value as ProductTypeDial | null) ?? ''
      const subcategory = dialToSubcategory(dial) ?? category
      const productType = (node.productType ?? '').trim() || null
      const { priceMax, compareAtPrice, mapPrice, colorValues, sizeValues } = derivePricingAndOptions(node, price)
      // Same gate as the crawl path above. A collection pin is an explicit
      // curator decision about WHICH product, never a waiver on which frame of
      // it may render as card art.
      const honoraryCardArt = gateCardArtFrame(
        { url: node.featuredImage?.url ?? null, altText: node.featuredImage?.altText ?? null },
        { cardArtBlocked: node.cardArtBlockedRaw?.value, moodImageUrl: node.moodImageUrlRaw?.value },
      )
      out.push({
        id:             node.id,
        handle:         node.handle,
        title:          node.title,
        defaultVariantId: node.variants?.nodes?.[0]?.id ?? null,
        price,
        priceMax,
        compareAtPrice,
        mapPrice,
        colorValues,
        sizeValues,
        imageUrl:       honoraryCardArt.url,
        imageAlt:       honoraryCardArt.altText,
        category, // honorary — forced to the pinned rail's category
        subcategory,
        brand:          (node.vendor ?? '').trim() || null,
        mood:           cleanTagList(parseListMetafield(node.moodTagsRaw?.value)),
        audience:       cleanTagList(parseListMetafield(node.audienceTagsRaw?.value)),
        matters:        cleanTagList(parseListMetafield(node.mattersTagsRaw?.value)),
        totalInventory: node.totalInventory ?? null,
        productType,
        productTypeDial: dial || null,
        discontinuedAt: (node.discontinuedAtRaw?.value ?? '').trim() || null,
        // This path (collection-pin honorary fallbacks) does not query sku or
        // join the feed; null always passes `isFeedAwareIneligible`'s feed
        // check, so an honorary pin is still caught by the totalInventory
        // clause above but not the feed-zero one. A pin is already an
        // explicit curator decision, unlike the algorithmic rail pool.
        sku: null,
        feedQty: null,
      })
    }
  }
  return out
}

/**
 * Cached wrapper for `fetchHonoraryProducts`. Keyed per (handle, category)
 * with a 30-minute TTL to match the IDs cache. Critical for back-navigation
 * to the home page: without this, every page load hits Shopify Admin to
 * hydrate honorary products from scratch and the loader stalls 1–3s.
 *
 * Curator mutations bust the rules cache (via createDiscoveryRule etc.),
 * which forces the next request to re-resolve pins; the per-handle honorary
 * cache will still serve until its TTL but the *set* of pinned handles is
 * recomputed from fresh rules, so a removed pin stops surfacing immediately.
 */
const HONORARY_CACHE_TTL = 30 * 60 // 30 min
const honoraryCacheKey = (cat: Category, handle: string) =>
  `discovery:honorary:${INDEX_VERSION}:${cat}:${handle}`

export async function getHonoraryProductsForPin(
  handle: string,
  category: Category,
): Promise<DiscoveryProduct[]> {
  const cleaned = handle.trim().toLowerCase()
  if (!cleaned) return []
  const cacheKey = honoraryCacheKey(category, cleaned)
  const cached = await kvGet<DiscoveryProduct[]>(cacheKey)
  if (cached && Array.isArray(cached)) return cached

  const ids = await getProductIdsByCollectionHandle(cleaned)
  if (ids.length === 0) {
    await kvSet(cacheKey, [], HONORARY_CACHE_TTL)
    return []
  }
  const products = await fetchHonoraryProducts(ids, category)
  await kvSet(cacheKey, products, HONORARY_CACHE_TTL)
  return products
}

/**
 * Resolve every product's top-level Category from collection membership.
 * Returns a Map<productId, Category>. Products not in any of the four
 * nav collections are absent from the map (i.e. dropped downstream).
 *
 * Multi-membership: tie-broken by CATEGORY_PRIORITY (Pleasure first).
 */
async function buildCategoryMap(): Promise<Map<string, Category>> {
  // Sequential, not Promise.all. Four concurrent paginated crawls defeat the
  // per-page pacing: they interleave four requests where the delay allows one,
  // which is the burst the pacing exists to prevent.
  const sets: { cat: Category; ids: Set<string> }[] = []
  for (const cat of CATEGORY_PRIORITY) {
    if (sets.length > 0) await pause(CRAWL_PAGE_DELAY_MS)
    sets.push({ cat, ids: await fetchCollectionProductIds(CATEGORY_COLLECTION_IDS[cat]) })
  }
  const map = new Map<string, Category>()
  for (const { cat, ids } of sets) {
    for (const id of ids) {
      // First-write wins → priority order honored
      if (!map.has(id)) map.set(id, cat)
    }
  }
  return map
}

/**
 * Fetches every active product, projects to the discovery shape, and drops
 * anything that isn't in one of the four top-level nav collections. Heavy
 * call — only invoked on cache miss.
 */
export async function buildDiscoveryIndex(): Promise<DiscoveryProduct[]> {
  const categoryMap = await buildCategoryMap()
  const out: DiscoveryProduct[] = []
  let cursor: string | null = null
  let first = true

  while (true) {
    if (!first) await pause(CRAWL_PAGE_DELAY_MS)
    first = false
    const data: AdminProductsPage = await adminGraphQL<AdminProductsPage>(
      PRODUCTS_PAGE_QUERY,
      { cursor },
    )
    for (const node of data.products.nodes) {
      const dp = nodeToDiscoveryProduct(node, categoryMap)
      if (dp) out.push(dp)
    }
    if (!data.products.pageInfo.hasNextPage) break
    cursor = data.products.pageInfo.endCursor
    if (!cursor) break
  }

  await attachFeedQty(out)
  return out
}

/**
 * Join each product's `sku` against `nalpac_price_history.qty` (ticket
 * #20826, the feed-aware eligibility gate in `~/lib/feed-eligibility.ts`).
 * One bulk read of the whole table rather than a per-product query — the
 * table is keyed one row per currently-carried SKU, the same order of
 * magnitude as the catalog this function already crawls page by page.
 * Mutates `products` in place; best-effort, since a failed read here must
 * not fail the whole rebuild (every product simply keeps `feedQty: null`,
 * which the gate reads as "no signal", same as never syncing at all).
 */
async function attachFeedQty(products: DiscoveryProduct[]): Promise<void> {
  try {
    const rows = await db
      .select({ sku: nalpacPriceHistory.sku, qty: nalpacPriceHistory.qty })
      .from(nalpacPriceHistory)
    const bySku = new Map(rows.map(r => [r.sku, r.qty]))
    for (const p of products) {
      if (p.sku) p.feedQty = bySku.get(p.sku) ?? null
    }
  } catch (err) {
    console.error('[discovery] feed qty join failed, every product keeps feedQty:null:', err)
  }
}

/**
 * Fire-and-forget: kick off a background rebuild of the discovery index by
 * posting to the dedicated cron endpoint. Returns immediately (void) so it
 * never blocks the calling SSR request. The cron endpoint runs in its own
 * serverless invocation and writes the result back to KV when done.
 *
 * Called by getDiscoveryIndex() on a cold KV miss so the index recovers
 * within one cron tick (~15 min max) without blocking the current request.
 */
export function triggerDiscoveryRebuild(): void {
  const baseUrl = process.env['BASE_URL']
  const cronSecret = process.env['CRON_SECRET']
  if (!baseUrl || !cronSecret) return
  void fetch(`${baseUrl}/cron/warm-discovery-index`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${cronSecret}` },
  }).catch(() => {})
}

/* ─── L1 memory tier + Neon durable backstop ────────────────────────────
 * Mirrors readHomepagePayloadA()/writeHomepagePayloadA() in
 * homepage-payload.server.ts: L1 (module memo) -> KV (L2) -> Neon durable
 * row -> [] with a background rebuild trigger. Keyed by INDEX_VERSION so a
 * shape-changing deploy treats any old row/memo as a miss.
 */

interface IndexMemoEntry {
  index:   DiscoveryProduct[]
  vocab:   DiscoveryVocab
  ts:      number
}

// L1 TTL. This cuts redundant round-trips of the ~4K-SKU / ~2.7 MB blob within
// a warm instance; KV (24h) and Neon remain the source of truth.
//
// Was 120s, which was far shorter than an instance's actual lifetime: every two
// minutes a live instance re-paid a multi-megabyte KV read (or, on a KV miss,
// a multi-megabyte Neon read) for an index that only ever changes when the
// 15-minute rebuild cron runs. 10 minutes keeps worst-case staleness inside a
// single rebuild cycle while removing ~80% of those re-reads.
const L1_TTL_MS = 600_000 // 10 minutes — under the 15-min rebuild cadence

// Stored on globalThis so it survives Vite HMR module re-evaluation in dev,
// matching the pattern used by the in-memory KV fallback in kv.server.ts.
const _g = globalThis as unknown as { __discoveryIndexMemo?: IndexMemoEntry | null }
if (_g.__discoveryIndexMemo === undefined) _g.__discoveryIndexMemo = null

function readL1Memo(): IndexMemoEntry | null {
  const entry = _g.__discoveryIndexMemo
  if (!entry) return null
  if (Date.now() - entry.ts > L1_TTL_MS) return null
  return entry
}

function writeL1Memo(index: DiscoveryProduct[], vocab: DiscoveryVocab): void {
  _g.__discoveryIndexMemo = { index, vocab, ts: Date.now() }
}

/**
 * Read the Neon durable row for the current INDEX_VERSION. Returns null on
 * any failure or version mismatch — callers fall back to [] + background
 * rebuild. On hit, opportunistically re-seeds KV (fire-and-forget) so the
 * next request is L2-hot.
 */
async function readDiscoveryIndexDurable(): Promise<{ index: DiscoveryProduct[]; vocab: DiscoveryVocab } | null> {
  try {
    const [row] = await db
      .select()
      .from(discoveryIndexPayload)
      .where(eq(discoveryIndexPayload.version, INDEX_VERSION))
      .limit(1)
    if (!row) return null
    const index = row.indexJson as DiscoveryProduct[]
    const vocab = row.vocabJson as DiscoveryVocab
    if (!Array.isArray(index) || index.length === 0) return null

    // Re-seed KV so subsequent reads are L2-hot. Fire-and-forget.
    void kvSet(INDEX_KEY, index, INDEX_TTL_SECONDS).catch(() => {})
    void kvSet(VOCAB_KEY, vocab, VOCAB_TTL_SECONDS).catch(() => {})

    return { index, vocab }
  } catch (err) {
    console.warn('[discovery] Neon durable read failed:', err)
    return null
  }
}

/**
 * Write path used by the rebuild cron: writes the fresh index + derived
 * vocab to KV (L1/L2, same as today) AND upserts the Neon durable row so a
 * later KV eviction/cold-start can self-heal without re-crawling Shopify.
 * A Neon write failure is non-fatal — KV already holds the fresh blob.
 */
export async function writeDiscoveryIndexDurable(
  index: DiscoveryProduct[],
  vocab: DiscoveryVocab,
): Promise<void> {
  if (index.length === 0) return

  await kvSet(INDEX_KEY, index, INDEX_TTL_SECONDS)
  await kvSet(VOCAB_KEY, vocab, VOCAB_TTL_SECONDS)
  writeL1Memo(index, vocab)
  // The crawl that produced this index has just read the catalog, so whatever
  // change marked it dirty is now reflected. Clear before the Neon write: a
  // durable-write failure is explicitly non-fatal, and leaving the flag set
  // would force a full re-crawl on the next tick for an index that is fine.
  await clearDiscoveryIndexDirty()

  try {
    await db
      .insert(discoveryIndexPayload)
      .values({
        version:   INDEX_VERSION,
        indexJson: index,
        vocabJson: vocab,
        count:     index.length,
      })
      .onConflictDoUpdate({
        target: [discoveryIndexPayload.version],
        set: {
          indexJson: index,
          vocabJson: vocab,
          count:     index.length,
          builtAt:   new Date(),
        },
      })
    await rememberIndexBuiltAt(Date.now())
  } catch (err) {
    console.error('[discovery] Neon durable upsert failed (KV still written):', err)
  }
}

/**
 * Cached read. Precedence: L1 memory memo -> KV (L2) -> Neon durable row
 * (re-seeds KV on hit) -> [] with a background rebuild trigger.
 *
 * On a KV hit returns the cached index immediately. On a full miss returns
 * [] (so the loader renders the empty/fallback state) and fires a background
 * rebuild via the /cron/warm-discovery-index endpoint. The rebuilt index is
 * written to KV + Neon by that endpoint; subsequent requests within the same
 * 15-min window will hit the fresh cache.
 *
 * The inline rebuild path has been removed to keep cold-start SSR fast.
 * The build lock is no longer needed because we no longer build inline.
 */
export async function getDiscoveryIndex(opts: { force?: boolean } = {}): Promise<DiscoveryProduct[]> {
  if (!opts.force) {
    // L1 — cuts a full Upstash round-trip of the ~3K-SKU blob on every
    // request from a warm instance.
    const memo = readL1Memo()
    if (memo) return memo.index

    // L2 (KV).
    const cached = await kvGet<DiscoveryProduct[]>(INDEX_KEY)
    if (cached && Array.isArray(cached) && cached.length > 0) {
      // Best-effort vocab alongside for the L1 memo; a miss here just means
      // the memo caches an empty vocab until the next KV/Neon hit refreshes it.
      const vocab = (await kvGet<DiscoveryVocab>(VOCAB_KEY)) ?? computeVocab(cached)
      writeL1Memo(cached, vocab)
      return cached
    }
  }

  // Local dev (in-memory KV fallback, e.g. KV_DISABLE=1): the fire-and-forget
  // rebuild trigger no-ops because there's no BASE_URL to reach, so the index
  // would never populate and every chip filter would render empty. Build inline
  // and seed the in-memory cache so pills show without a live cron endpoint.
  if (!isKvConfigured()) {
    const fresh = await buildDiscoveryIndex()
    if (fresh.length > 0) {
      await writeDiscoveryIndexDurable(fresh, computeVocab(fresh))
    }
    return fresh
  }

  // KV miss (or force refresh): try the Neon durable backstop before giving
  // up. This is the cold-start / KV-eviction self-heal path — it avoids
  // rendering (and edge-caching) an empty storefront while the background
  // rebuild is in flight.
  if (!opts.force) {
    const durable = await readDiscoveryIndexDurable()
    if (durable) {
      writeL1Memo(durable.index, durable.vocab)
      return durable.index
    }
  }

  // Full miss: trigger a background rebuild and return [] so this SSR
  // request is not blocked by the full Shopify catalog crawl.
  triggerDiscoveryRebuild()
  return []
}

/** Manual bust — call from a Shopify product webhook or admin tool. */
export async function invalidateDiscoveryIndex(): Promise<void> {
  await kvSet(INDEX_KEY, null, 1)
  await kvSet(VOCAB_KEY, null, 1)
  _g.__discoveryIndexMemo = null
}

/* ─── Vocabulary (mood / audience / matters chip lists) ────────────────── */

export interface DiscoveryVocab {
  moods:     string[]
  audiences: string[]
  matters:   string[]
}

/**
 * Frequency-sorted distinct values for each chip group. Most-used tag
 * first so the chips a new visitor sees are the ones most likely to
 * land. Stable secondary sort by alpha for tied counts.
 */
export function computeVocab(index: DiscoveryProduct[]): DiscoveryVocab {
  const tally = (key: 'mood' | 'audience' | 'matters') => {
    const counts = new Map<string, number>()
    for (const p of index) {
      for (const v of p[key]) counts.set(v, (counts.get(v) ?? 0) + 1)
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([v]) => v)
  }
  return {
    moods:     tally('mood'),
    audiences: tally('audience'),
    matters:   tally('matters'),
  }
}

export interface VocabTagCount {
  group: 'mood' | 'audience' | 'matters'
  tag: string
  productCount: number
}

/**
 * Per-tag product counts across the three Ask Emma vocab dimensions (ticket
 * #5631). A cloud routine with no Shopify Admin credentials cannot run
 * `buildDiscoveryIndex()` itself (it needs `adminGraphQL`), so
 * `app/routes/api.team.discovery-vocab.tsx` calls this over the already-built,
 * credential-free cached index (`getDiscoveryIndex()`) instead. Frequency-sorted
 * within each group, matching `computeVocab`'s ordering, so a caller reading
 * only the first few rows per group still sees the most-supported tags first.
 */
export function computeVocabCounts(index: DiscoveryProduct[]): VocabTagCount[] {
  const tally = (group: VocabTagCount['group'], key: 'mood' | 'audience' | 'matters'): VocabTagCount[] => {
    const counts = new Map<string, number>()
    for (const p of index) {
      for (const v of p[key]) counts.set(v, (counts.get(v) ?? 0) + 1)
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([tag, productCount]) => ({ group, tag, productCount }))
  }
  return [
    ...tally('mood', 'mood'),
    ...tally('audience', 'audience'),
    ...tally('matters', 'matters'),
  ]
}

/**
 * Cached read of the chip vocabularies. 24h TTL — a tag a merchandiser
 * adds in Shopify appears as a chip within a day. KV miss falls through
 * to a fresh derivation from the live index (which itself may rebuild
 * from Shopify). Returns empty lists on total failure so the loader can
 * render an empty-chip state instead of crashing.
 */
export async function getDiscoveryVocab(): Promise<DiscoveryVocab> {
  const cached = await kvGet<DiscoveryVocab>(VOCAB_KEY)
  // Treat an empty cached vocab as a miss: a transient cold-start where
  // getDiscoveryIndex() briefly returned [] could otherwise poison the cache
  // with empty arrays for the full 24h TTL, hiding every chip filter even
  // after the index recovers.
  if (cached && Array.isArray(cached.moods) && cached.moods.length > 0) return cached

  const idx = await getDiscoveryIndex()
  if (idx.length === 0) return { moods: [], audiences: [], matters: [] }

  const vocab = computeVocab(idx)
  // Never cache an empty vocab — leave the key unset so the next request
  // rebuilds from a (hopefully populated) index instead of serving emptiness.
  if (vocab.moods.length > 0 || vocab.audiences.length > 0 || vocab.matters.length > 0) {
    await kvSet(VOCAB_KEY, vocab, VOCAB_TTL_SECONDS)
  }
  return vocab
}

/* ─── Public loader-facing API ────────────────────────────────────────── */

export interface GetRailsOptions {
  perRail?:   number
  dropEmpty?: boolean
  /** Inject products instead of pulling from the live index — used by tests. */
  index?:     DiscoveryProduct[]
  /**
   * Per-visitor shuffle seed forwarded to rankRails. Only takes effect in the
   * empty (no-selection) state, where it reshuffles each rail so the home page
   * doesn't always lead with the same products. See rankRails for semantics.
   */
  seed?:      number
}

export async function getDiscoveryRails(
  state: DiscoveryState,
  opts: GetRailsOptions = {},
): Promise<{ rails: Rail[]; total: number; available: ChipAvailabilityArrays }> {
  const products = opts.index ?? (await getDiscoveryIndex())
  const perRail = opts.perRail ?? 4

  // Fetch curator rules and inventory threshold in parallel.
  const [rules, inventoryMin] = await Promise.all([
    getActiveDiscoveryRules(),
    getInventoryMin(),
  ])

  // Apply exclusion rules; the ranking functions only see surviving products.
  const filtered = applyRules(products, rules, inventoryMin)

  // Resolve every pin_collection_fallback rule into per-category product IDs.
  // Each unique collection handle is fetched at most once (KV-cached 30 min).
  const collectionPinIds = await resolveCollectionPins(
    rules,
    getProductIdsByCollectionHandle,
  )

  const rankOpts: { perRail?: number; dropEmpty?: boolean; seed?: number } = { perRail }
  if (opts.dropEmpty !== undefined) rankOpts.dropEmpty = opts.dropEmpty
  if (opts.seed !== undefined) rankOpts.seed = opts.seed

  const rails = rankRails(filtered, state, rankOpts)

  const hasAnySelections =
    state.mood.length > 0 || state.audience.length > 0 || state.matters.length > 0

  // Honorary members: for each pin_collection_fallback rule, hydrate the
  // collection's products with the rule's category forced. The per-(handle,
  // category) fetch is KV-cached 30 min so back-navigation doesn't restart
  // the Shopify roundtrip on every page view. Exclusion rules still apply.
  const indexedIds = new Set(filtered.map(p => p.id))
  const honoraryByCategory: Partial<Record<Category, DiscoveryProduct[]>> = {}
  const collectionPinRules = rules
    .filter(r => r.ruleType === 'pin_collection_fallback' && r.category)
    .sort((a, b) => a.sortOrder - b.sortOrder)
  await Promise.all(
    collectionPinRules.map(async pin => {
      const cat = pin.category as Category
      const products = await getHonoraryProductsForPin(pin.ruleValue, cat)
      // Skip products already in the indexed filtered set — those will be
      // picked up by their indexed copy via collectionPinIds + fillFallbacks.
      const novel = products.filter(p => !indexedIds.has(p.id))
      if (novel.length === 0) return
      const allowed = applyRules(novel, rules, inventoryMin)
      if (allowed.length === 0) return
      const existing = honoraryByCategory[cat] ?? []
      const seen = new Set(existing.map(p => p.id))
      for (const p of allowed) {
        if (!seen.has(p.id)) {
          existing.push(p)
          seen.add(p.id)
        }
      }
      honoraryByCategory[cat] = existing
    }),
  )

  // Post-process rails: fill sparse rails with curator pins, then auto-loosen.
  const includedIds = new Set(
    rails.flatMap(r => r.items.map(sp => sp.product.id)),
  )

  for (const rail of rails) {
    if (rail.items.length < perRail) {
      const filled = fillFallbacks(
        rail,
        rules,
        filtered,
        perRail,
        includedIds,
        collectionPinIds,
        honoraryByCategory,
      )
      for (const sp of filled.items) {
        if (!includedIds.has(sp.product.id)) includedIds.add(sp.product.id)
      }
      rail.items = filled.items
      rail.total = filled.total
    }
  }

  for (const rail of rails) {
    if (rail.items.length === 0 && hasAnySelections) {
      const loosened = autoLoosen(rail.category, state, filtered, perRail)
      if (loosened) {
        rail.items = loosened.items
        rail.total = loosened.items.length
        rail.relaxed = true
        rail.relaxedReason = loosened.reason
      }
    }
  }

  // Compute chip availability against the filtered catalog (not the raw index)
  // so the chip-availability hint reflects active exclusion rules.
  const available = availableToArrays(computeAvailable(filtered, state))
  return { rails, total: filtered.length, available }
}

/**
 * Single-rail paginator. Used by "View more" — returns the next slice for
 * one category without recomputing the other rails.
 *
 * Applies exclusion rules but does NOT run fallback or loosening.
 * Pagination is a continuation of the same brief; if a category has fewer
 * than `limit` matching products on page 2, the caller hides the button.
 */
export async function getDiscoveryRailPage(
  state: DiscoveryState,
  category: Category,
  offset: number,
  limit: number,
  opts: { index?: DiscoveryProduct[] } = {},
): Promise<{ items: ScoredProduct[]; total: number }> {
  const products = opts.index ?? (await getDiscoveryIndex())
  const [rules, inventoryMin] = await Promise.all([
    getActiveDiscoveryRules(),
    getInventoryMin(),
  ])
  const filtered = applyRules(products, rules, inventoryMin)
  return rankSingleRail(filtered, state, category, offset, limit)
}

/* ─── Tag coverage report ─────────────────────────────────────────────── */

export interface CoverageReport {
  total:               number
  withMood:            number
  withAudience:        number
  withMatters:         number
  withAllThree:        number
  withCategoryMapping: number
  byCategory:          Record<Category, number>
}

/**
 * Diagnostic — how many SKUs in the live catalog have the metafields the
 * discovery surface needs. Print before launch to know whether rails will
 * look populated or skeletal.
 */
export async function reportTagCoverage(): Promise<CoverageReport> {
  const idx = await getDiscoveryIndex({ force: true })
  const report: CoverageReport = {
    total:               idx.length,
    withMood:            0,
    withAudience:        0,
    withMatters:         0,
    withAllThree:        0,
    withCategoryMapping: idx.length, // index already requires a category mapping
    byCategory:          { Pleasure: 0, Play: 0, Body: 0, Wear: 0 },
  }
  for (const p of idx) {
    if (p.mood.length     > 0) report.withMood     += 1
    if (p.audience.length > 0) report.withAudience += 1
    if (p.matters.length  > 0) report.withMatters  += 1
    if (p.mood.length > 0 && p.audience.length > 0 && p.matters.length > 0) {
      report.withAllThree += 1
    }
    report.byCategory[p.category] += 1
  }
  return report
}
