/**
 * Sitemap assembly — segment builder + XML renderers.
 *
 * `/sitemap.xml` is a sitemap *index*; the segments it points at live at
 * `/sitemaps/{name}.xml`. Splitting buys three things a single flat 4,500-URL
 * urlset could not: per-segment coverage reporting in Search Console, a
 * per-segment `lastmod` on the index so Google can skip untouched segments,
 * and headroom before the 50,000-URL / 50MB per-file protocol limits.
 *
 * Products are additionally narrowed to a bounded, rotating submission set
 * (sitemap-selection.ts): at 5,483 submitted URLs against ~340 Google
 * crawls a month, submitting the whole catalog was not a submission but a
 * queue nobody worked through. Non-product segments are submitted in full.
 *
 * Two corrections are applied to the raw URL set here, both driven by the
 * gsc_url_inspections table the index monitor maintains:
 *
 *  1. Stale-verdict lastmod floor. Between roughly 2026-05-09 and 2026-05-25
 *     transient render errors made pages emit `noindex` plus a canonical
 *     pointing at the homepage; Google crawled ~1,500 URLs during that window
 *     and cached the verdict. The bug was fixed 2026-06-13 (#173), but these
 *     URLs carry a Shopify/Sanity `_updatedAt` from May, so the sitemap kept
 *     telling Google nothing had changed since the bad crawl and no recrawl
 *     was ever triggered. Any URL still sitting in one of those cached
 *     verdicts gets its lastmod floored at the fix date — an honest signal,
 *     since that is genuinely when the page's indexability changed. The floor
 *     is per-verdict (STALE_VERDICT_EPOCHS): canonical-loss URLs were fixed by
 *     #374 on 2026-07-29, six weeks after the noindex fix, so flooring them at
 *     2026-06-13 would advertise a date earlier than their own repair.
 *
 *  2. Dead-URL suppression. URLs Google last saw as 404 / soft 404 / 5xx are
 *     dropped from the sitemap; submitting known-dead URLs costs crawl budget
 *     and erodes sitemap trust. Suppression stays self-healing because the
 *     sweep keeps re-inspecting suppressed URLs (see gsc-index.server.ts), so
 *     a URL that comes back to life re-enters the sitemap on its own.
 *
 * Priority and changefreq come from the shared constants in sitemap-xml.ts.
 * They encode a hierarchy (homepage > nav > /new > PLPs > products) rather
 * than the flat "everything is 0.9, daily" the file used to emit, which told
 * a crawler nothing and was demonstrably false for 4,400 PDPs.
 */
import { UNLISTED_COLLECTION_HANDLES } from '~/lib/collection-taxonomy'
import { neon } from '@neondatabase/serverless'
import { getBlogPostsForSitemap, getBlogCategories, getAllBlogSeries, getPageList, getProductHandlesForSitemap, getComparisonsForSitemap, getEditoriallyLinkedHandles } from '~/lib/sanity.server'
import { getPseoCombosForSitemap } from '~/lib/pseo-combos.server'
import { getProductImagesForSitemap, getCollectionsForSitemap, getMainMenu, getIndexableProductHandles, type SitemapProductImages, type SitemapCollection } from '~/lib/shopify.server'
import { db } from '~/lib/db.server'
import { HOURLY_REFRESHED_TTL_SECONDS } from '~/lib/neon-quiet'
import { DEAD_VERDICT_STATES } from '~/lib/gsc-index.server'
import {
  BASE, applyHealth, chunkSegments, epochForCoverageState, isTrustworthyDeadVerdict, keepIndexable, newestLastmod,
  HOMEPAGE_PRIORITY, NAV_PRIORITY, NEW_ARRIVALS_PRIORITY,
  PRODUCT_PRIORITY, PRODUCT_CHANGEFREQ,
  type SitemapImage, type SitemapSegment, type SitemapUrl, type UrlHealth,
} from '~/lib/sitemap-xml'
import {
  isoWeekIndex, quotaFromEnv, selectProductHandles, type SitemapCandidate,
} from '~/lib/sitemap-selection'
import { INDEX_VERSION } from '~/lib/discovery.server'
import { CANONICAL_ALIASED_HANDLES } from '~/lib/collection-canonical-aliases'
import { CANONICAL_ALIASED_COMPARE_SLUGS } from '~/lib/compare-canonical-aliases'
import { getDropPageUpdatedAt } from '~/lib/category-page.server'
import { isLubePickerLive } from '~/lib/lube-index.server'
import { dealHistory } from '../../db/schema'
import { eq } from 'drizzle-orm'

const sql = neon(process.env['DATABASE_URL']!)

/**
 * Every coverage state that means "Google's cached verdict is bad news".
 * Whether a given row is *dead* or merely *stale* depends on when Google last
 * crawled it — see isTrustworthyDeadVerdict.
 *
 * Ticket #9316 re-examined the 'Excluded by 'noindex' tag' cohort (1,208
 * URLs, 2026-09-14) and reaffirmed this file's existing decision rather than
 * changing it: these rows stay in the sitemap (never added to `dead` —
 * `isTrustworthyDeadVerdict` only ever trusts a 'Not found (404)' verdict)
 * with their lastmod floored to the fix date below, and are additionally
 * pushed via IndexNow (indexnow-bulk.server.ts, `scope: 'stale'`), which the
 * `indexnow_pings` ledger confirms is live (a 1,561-URL batch on 2026-09-09
 * covering this exact cohort, HTTP 200).
 *
 * NOTE (2026-09-17, owner direction): #9316 also argued that dropping live
 * sellable products from the sitemap would make the stale verdict permanent,
 * since the sitemap is Google's main path back to a URL to reconsider it.
 * That half no longer holds, because the sitemap now submits a bounded,
 * rotating slice of the catalog — see sitemap-selection.ts for the reasoning
 * and for the two mechanisms (weekly rotation, and a protected set that
 * exempts anything indexed or earning impressions) that keep deselection
 * temporary. This block's own behaviour is unchanged: the lastmod floor and
 * the refusal to trust a pre-fix dead verdict both still apply, to whichever
 * URLs the selection submits.
 */
const BAD_VERDICT_STATES = [
  'Excluded by ‘noindex’ tag',
  'Duplicate without user-selected canonical',
  ...DEAD_VERDICT_STATES,
]

/** Products per segment file. Well under the 50,000-URL protocol cap; sized
 *  so each segment stays a few hundred KB with image entries attached. */
const PRODUCTS_PER_SEGMENT = 1000

/**
 * Read the index monitor's per-URL verdicts. Guarded: if the table is missing
 * or the query fails, we return empty sets and emit the uncorrected sitemap
 * rather than 500 at a crawler.
 */
export async function getUrlHealth(): Promise<UrlHealth> {
  try {
    return await readUrlHealth()
  } catch (err) {
    console.error('[sitemap] getUrlHealth failed:', err)
    return { dead: new Set(), stale: new Map() }
  }
}

async function readUrlHealth(): Promise<UrlHealth> {
  const rows = await sql`
    SELECT url, coverage_state, last_crawl_time FROM gsc_url_inspections
    WHERE coverage_state = ANY(${BAD_VERDICT_STATES}::text[])
  ` as unknown as Array<{ url: string; coverage_state: string; last_crawl_time: Date | string | null }>
  const dead  = new Set<string>()
  const stale = new Map<string, string>()
  for (const row of rows) {
    if (isTrustworthyDeadVerdict(row.coverage_state, row.last_crawl_time)) dead.add(row.url)
    // The floor is per-verdict: a canonical-loss URL earns the canonical fix
    // date, not the May-outage fix date that predates its own defect.
    else stale.set(row.url, epochForCoverageState(row.coverage_state))
  }
  return { dead, stale }
}

/**
 * Candidates for the product sitemap: every product in the live discovery
 * index, with the dial and stock state selection needs.
 *
 * Reads the precomputed discovery payload rather than re-querying Shopify:
 * it is already assembled for the storefront, it is one Postgres row, and it
 * carries `productTypeDial` and `totalInventory` in the same shape the
 * Compass serves. INDEX_VERSION is imported, never hardcoded — seo-daily
 * froze on a five-week-old payload that way (see discovery.server.ts).
 *
 * Returns [] on any failure, which selectProductHandles reads as a failed
 * read and falls open on.
 */
export async function getSitemapProductCandidates(): Promise<SitemapCandidate[]> {
  try {
    return await readSitemapProductCandidates()
  } catch (err) {
    console.error('[sitemap] getSitemapProductCandidates failed:', err)
    return []
  }
}

async function readSitemapProductCandidates(): Promise<SitemapCandidate[]> {
  const rows = await sql`
    SELECT e->>'handle' AS handle,
           e->>'productTypeDial' AS dial,
           COALESCE((e->>'totalInventory')::int, 0) AS inventory
    FROM discovery_index_payload p,
         LATERAL jsonb_array_elements(p.index_json::jsonb) e
    WHERE p.version = ${INDEX_VERSION}
  ` as unknown as Array<{ handle: string | null; dial: string | null; inventory: number | null }>
  const out: SitemapCandidate[] = []
  for (const r of rows) {
    if (!r.handle) continue
    out.push({ handle: r.handle, dial: r.dial, inStock: (r.inventory ?? 0) > 0 })
  }
  return out
}

/** `/products/<handle>` → `<handle>`; null for anything else. */
function productHandleFromUrl(url: string): string | null {
  const m = /\/products\/([^/?#]+)/.exec(url)
  return m?.[1] ?? null
}

/**
 * Handles exempt from the per-dial quota.
 *
 * The union of "Google already values this" and "a human already touched
 * this". Pulling an indexed URL out of the sitemap is the one move that could
 * turn a crawl-budget fix into a deindexing event, so those are protected
 * unconditionally — out of stock included, since an out-of-stock page that
 * ranks is still a page worth keeping submitted.
 *
 * Every source is independently guarded: a protected set that comes back
 * short costs a product one week in the rotation, which is survivable, while
 * a throw here would cost the whole sitemap.
 */
export async function getProtectedProductHandles(): Promise<Set<string>> {
  const out = new Set<string>()
  const add = (h: string | null | undefined) => { if (h) out.add(h) }

  const guarded = async (name: string, fn: () => Promise<void>) => {
    try { await fn() } catch (err) { console.error(`[sitemap] protected/${name} failed:`, err) }
  }

  await Promise.all([
    // Indexed by Google, or earning impressions. Both keyed off the URL.
    guarded('gsc', async () => {
      const rows = await sql`
        SELECT url FROM gsc_url_inspections
        WHERE coverage_state = 'Submitted and indexed' AND url LIKE '%/products/%'
      ` as unknown as Array<{ url: string }>
      for (const r of rows) add(productHandleFromUrl(r.url))
    }),
    guarded('gsc-impressions', async () => {
      const rows = await sql`
        SELECT DISTINCT e->>'page' AS page
        FROM gsc_snapshots s, LATERAL jsonb_array_elements(s.top_pages) e
        WHERE e->>'page' LIKE '%/products/%'
      ` as unknown as Array<{ page: string | null }>
      for (const r of rows) if (r.page) add(productHandleFromUrl(r.page))
    }),
    // Customer signal. Handles are stored directly on these two.
    guarded('wishlist', async () => {
      const rows = await sql`
        SELECT DISTINCT handle FROM wishlist_items WHERE handle IS NOT NULL
      ` as unknown as Array<{ handle: string | null }>
      for (const r of rows) add(r.handle)
    }),
    guarded('orders', async () => {
      const rows = await sql`
        SELECT DISTINCT handle FROM order_line_items WHERE handle IS NOT NULL
      ` as unknown as Array<{ handle: string | null }>
      for (const r of rows) add(r.handle)
    }),
    // Reviewed products key off the Shopify product id, so they resolve
    // through the discovery index's id → handle mapping.
    guarded('reviews', async () => {
      const rows = await sql`
        SELECT DISTINCT e->>'handle' AS handle
        FROM discovery_index_payload p,
             LATERAL jsonb_array_elements(p.index_json::jsonb) e
        WHERE p.version = ${INDEX_VERSION}
          AND e->>'id' IN (SELECT DISTINCT shopify_product_id FROM reviews WHERE status = 'approved')
      ` as unknown as Array<{ handle: string | null }>
      for (const r of rows) add(r.handle)
    }),
    // Editorially linked: an Emma pick, a curated rail slot, or a product
    // embedded in a Notebook post. These are the products the site itself
    // points at, so they are the ones whose PDP has real internal link equity.
    guarded('editorial', async () => {
      for (const h of await getEditoriallyLinkedHandles()) add(h)
    }),
  ])

  return out
}

/**
 * Everything the sitemap reads from Neon, in a KV-safe shape.
 *
 * The finished sitemap (~1.5MB) stays out of KV, but its Neon inputs are a
 * fraction of that and change slowly. Crawlers fetch the segment files from
 * many edge regions, the CDN copy lasts an hour, and each cold instance that
 * rebuilt the set ran about ten Neon queries: roughly two off-schedule Neon
 * wakes an hour on an otherwise idle store (measured 2026-12-18). Caching the
 * inputs lets a rebuild run from KV, Shopify and Sanity alone.
 */
type SitemapNeonInputs = {
  liveDealDate: string | null
  dead: string[]
  stale: Array<[string, string]>
  candidates: SitemapCandidate[]
  protectedHandles: string[]
}

const NEON_INPUTS_KEY = 'sitemap:neon-inputs:v1'

async function readSitemapNeonInputs(): Promise<{ inputs: SitemapNeonInputs; complete: boolean }> {
  let complete = true
  const [liveDealRows, health, candidates, protectedHandles] = await Promise.all([
    db.select().from(dealHistory).where(eq(dealHistory.status, 'live')).limit(1).catch(err => {
      console.error('[sitemap] liveDeal query failed:', err); complete = false; return []
    }),
    readUrlHealth().catch(err => {
      console.error('[sitemap] getUrlHealth failed:', err); complete = false
      return { dead: new Set<string>(), stale: new Map<string, string>() } as UrlHealth
    }),
    readSitemapProductCandidates().catch(err => {
      console.error('[sitemap] getSitemapProductCandidates failed:', err); complete = false
      return [] as SitemapCandidate[]
    }),
    getProtectedProductHandles(),
  ])
  const dealDate = liveDealRows[0]?.dealDate
  return {
    complete: complete && candidates.length > 0,
    inputs: {
      liveDealDate: dealDate ? new Date(dealDate).toISOString() : null,
      dead: [...health.dead],
      stale: [...health.stale.entries()],
      candidates,
      protectedHandles: [...protectedHandles],
    },
  }
}

/** KV first; Neon only when KV is cold. A degraded read is used but never cached. */
export async function getSitemapNeonInputs(): Promise<SitemapNeonInputs> {
  const { kvGet, kvSet } = await import('~/lib/kv.server')
  const hit = await kvGet<SitemapNeonInputs>(NEON_INPUTS_KEY).catch(() => null)
  if (hit && Array.isArray(hit.candidates) && hit.candidates.length > 0
      && Array.isArray(hit.dead) && Array.isArray(hit.stale) && Array.isArray(hit.protectedHandles)) {
    return hit
  }
  const { inputs, complete } = await readSitemapNeonInputs()
  if (complete) await kvSet(NEON_INPUTS_KEY, inputs, HOURLY_REFRESHED_TTL_SECONDS).catch(() => {})
  return inputs
}

/** Re-reads the inputs into KV on the hour. Throws on a degraded read, leaving the old copy in place. */
export async function refreshSitemapNeonInputs(): Promise<void> {
  const { inputs, complete } = await readSitemapNeonInputs()
  if (!complete) throw new Error('degraded read, not cached')
  const { kvSet } = await import('~/lib/kv.server')
  await kvSet(NEON_INPUTS_KEY, inputs, HOURLY_REFRESHED_TTL_SECONDS)
}

/** Relativize Shopify admin URLs (https://xdipx.com/collections/x → /collections/x). */
function relativize(rawUrl: string): string {
  try {
    const u = new URL(rawUrl)
    return u.host === 'xdipx.com' ? u.pathname : rawUrl
  } catch { return rawUrl }
}

// Slugs that have a cleaner canonical URL (e.g. /about instead of /pages/about).
// We include the clean URL above and exclude the /pages/* duplicate here so
// Google never sees two URLs serving the same content.
const PAGE_SLUG_DENYLIST = new Set([
  'about',
  'faq',
  'our-mission',     // duplicates /about messaging
  'checkout-extras', // canonical is /checkout-extras
  'components',      // internal style guide, should not be indexed
])

// Collections that duplicate clean-URL routes, are Shopify defaults, back a
// retired gendered route, or are utility lists (discount eligibility, the Shop
// price floor). One list for the hub, sitemap and llms.txt: collection-taxonomy.ts.
const COLLECTION_DENYLIST = UNLISTED_COLLECTION_HANDLES

/**
 * Build every sitemap segment.
 *
 * Memoized in-process (not through KV — the assembled set is ~1.5MB and would
 * be a poor KV citizen; the underlying Shopify reads have their own caches).
 * One build serves the index and all 8 segment routes.
 *
 * The memo holds the *promise*, not the resolved value, so concurrent
 * requests share one assembly. That matters because splitting the sitemap
 * turned one crawler fetch into eight: without single-flight, Googlebot
 * pulling all 8 segments at once made a cold instance start 8 full catalog
 * assemblies in parallel (each one an uncached ~4,300-document Sanity query),
 * which is what made 6 of 8 segments fail to fetch on first submission.
 *
 * A rejected build is not cached — the next request retries rather than
 * serving an error for the rest of the TTL window.
 */
let memo: { segments: Promise<SitemapSegment[]>; ts: number } | null = null
const MEMO_TTL_MS = 3_600_000 // 1h; the CDN is the front line, this is the backstop

export function buildSitemapSegments(): Promise<SitemapSegment[]> {
  if (memo && Date.now() - memo.ts < MEMO_TTL_MS) return memo.segments
  const entry = { segments: assembleSegments(), ts: Date.now() }
  memo = entry
  entry.segments.catch(() => { if (memo === entry) memo = null })
  return entry.segments
}

/** Test seam: drop the in-process memo. */
export function clearSitemapMemo(): void {
  memo = null
}

async function assembleSegments(): Promise<SitemapSegment[]> {
  // Every source is individually guarded: a sitemap that degrades to fewer
  // entries is always better for crawlers than a 500. Each failure logs with
  // a [sitemap] prefix so the broken source is identifiable in runtime logs.
  const guard = <T,>(p: Promise<T>, fallback: T, name: string): Promise<T> =>
    p.catch(err => {
      console.error(`[sitemap] ${name} failed:`, err)
      return fallback
    })

  const [blogPosts, categories, blogSeries, pages, products, productImages, collections, neonInputs, mainMenu, indexableHandles, newDropLastmod, comparisons, pseoCombos, lubePickerLive] = await Promise.all([
    guard(getBlogPostsForSitemap(), [], 'getBlogPostsForSitemap'),
    guard(getBlogCategories(), [], 'getBlogCategories'),
    guard(getAllBlogSeries(), [], 'getAllBlogSeries'),
    guard(getPageList(), [], 'getPageList'),
    guard(getProductHandlesForSitemap(), [], 'getProductHandlesForSitemap'),
    guard(getProductImagesForSitemap(), new Map<string, SitemapProductImages>(), 'getProductImagesForSitemap'),
    guard(getCollectionsForSitemap(), [] as SitemapCollection[], 'getCollectionsForSitemap'),
    getSitemapNeonInputs(),
    guard(getMainMenu(), [], 'getMainMenu'),
    guard(getIndexableProductHandles(), null, 'getIndexableProductHandles'),
    guard(getDropPageUpdatedAt('new'), undefined, 'getDropPageUpdatedAt(new)'),
    guard(getComparisonsForSitemap(), [], 'getComparisonsForSitemap'),
    guard(getPseoCombosForSitemap(), [], 'getPseoCombosForSitemap'),
    guard(isLubePickerLive(), false, 'isLubePickerLive'),
  ])

  const health: UrlHealth = { dead: new Set(neonInputs.dead), stale: new Map(neonInputs.stale) }
  const candidates = neonInputs.candidates
  const protectedHandles = new Set(neonInputs.protectedHandles)
  const liveDealDate = neonInputs.liveDealDate ? new Date(neonInputs.liveDealDate) : null
  const homepageLastmod = liveDealDate && !Number.isNaN(liveDealDate.getTime())
    ? liveDealDate.toISOString().split('T')[0]
    : undefined
  const today = new Date().toISOString().split('T')[0]!

  // /collections hub lastmod — pick the most recent collection updatedAt so
  // Google sees the hub as fresh whenever any underlying collection changes.
  const collectionsHubLastmod = collections.length > 0
    ? collections
        .map(c => c.updatedAt)
        .filter((d): d is string => !!d)
        .sort()
        .pop()
        ?.split('T')[0]
    : undefined

  // Top-level nav destinations (skip the homepage `/` — it's listed separately).
  const navItems = mainMenu
    .map(item => (typeof item.url === 'string' ? relativize(item.url) : ''))
    .filter(path => path.startsWith('/') && path !== '/')

  // Track which collection handles are nav-promoted so the general collections
  // loop below doesn't double-list them.
  const navCollectionHandles = new Set(
    navItems
      .filter(p => p.startsWith('/collections/'))
      .map(p => p.replace(/^\/collections\//, '').split(/[/?#]/)[0]!)
  )

  // ── pages: homepage, nav, evergreen routes, generic pages ────────────────
  const pageUrls: SitemapUrl[] = [
    // Homepage — always first, highest priority
    { loc: `${BASE}/`, lastmod: homepageLastmod ?? today, changefreq: 'daily', priority: HOMEPAGE_PRIORITY },
    // Top-level nav destinations — Google's sitelink candidates.
    // Priority 0.9, just below the homepage and above generic PLPs.
    ...navItems.map(path => {
      const handle = path.startsWith('/collections/')
        ? path.replace(/^\/collections\//, '').split(/[/?#]/)[0]
        : null
      const c = handle ? collections.find(x => x.handle === handle) : null
      return {
        loc: `${BASE}${path}`,
        lastmod: c?.updatedAt?.split('T')[0] ?? today,
        changefreq: 'daily',
        priority: NAV_PRIORITY,
      }
    }),
    // /new: the catalog's only freshness surface, and one of the few pages
    // whose changefreq=daily claim is true. It self-noindexes ONLY when it has
    // zero products (thin content); the rest of the time it is a fully
    // indexable page, so omitting it left it with no submission path and
    // almost no inbound links. Listed above generic PLPs, below the nav.
    // lastmod is the merchandised dropPage doc's real edit date (the
    // tiered-rotation refreshes), not a per-build "today" floor that told Google
    // the page changed every crawl; undefined when no live doc exists.
    { loc: `${BASE}/new`,         lastmod: newDropLastmod, changefreq: 'daily',  priority: NEW_ARRIVALS_PRIORITY },
    { loc: `${BASE}/discover`,    lastmod: today, changefreq: 'weekly', priority: '0.7' },
    // The lube picker, listed only once its launch gate passes. Answered states are noindex.
    ...(lubePickerLive ? [{ loc: `${BASE}/lube`, lastmod: today, changefreq: 'weekly', priority: '0.6' }] : []),
    { loc: `${BASE}/collections`, lastmod: collectionsHubLastmod ?? today, changefreq: 'weekly', priority: '0.7' },
    { loc: `${BASE}/notebook`,    lastmod: today, changefreq: 'weekly', priority: '0.5' },
    { loc: `${BASE}/notebook/glossary`, lastmod: today, changefreq: 'weekly', priority: '0.5' },
    // /compare hub — listed only when at least one comparison is published, so
    // the sitemap never advertises a thin, empty hub.
    ...(comparisons.length > 0
      ? [{ loc: `${BASE}/compare`, lastmod: today, changefreq: 'weekly', priority: '0.6' }]
      : []),
    { loc: `${BASE}/faq`,         lastmod: today, changefreq: 'monthly', priority: '0.5' },
    { loc: `${BASE}/about`,       lastmod: today, changefreq: 'monthly', priority: '0.5' },
    { loc: `${BASE}/contributors/emma`, lastmod: today, changefreq: 'monthly', priority: '0.4' },
    // Social bio-link landing, arrival surface for IG/TikTok/YT traffic.
    { loc: `${BASE}/social`,      lastmod: today, changefreq: 'monthly', priority: '0.4' },
    // /vault, /for-him, /for-her are retired (301 → /collections or a
    // product-type collection) — intentionally not listed as sitemap entries.

    // Generic pages — drop slugs that already have a cleaner canonical URL
    // (e.g. /about lives at /about, not /pages/about) to prevent duplicate
    // canonical entries in the sitemap.
    ...pages
      .filter(p => !PAGE_SLUG_DENYLIST.has(p.slug))
      .map(p => ({
        loc: `${BASE}/pages/${p.slug}`,
        lastmod: undefined,
        changefreq: 'monthly',
        priority: '0.4',
      })),
  ]

  // ── notebook: posts, categories, series ──────────────────────────────────
  const notebookUrls: SitemapUrl[] = [
    ...blogPosts.map(p => ({
      loc: `${BASE}/notebook/${p.slug}`,
      lastmod: (p._updatedAt ?? p.publishedAt)?.split('T')[0],
      changefreq: 'weekly',
      priority: '0.7',
    })),
    ...categories.map(c => ({
      loc: `${BASE}/notebook/category/${c.slug}`,
      lastmod: undefined,
      changefreq: 'weekly',
      priority: '0.5',
    })),
    // Only series with published posts are returned.
    ...blogSeries.map(s => ({
      loc: `${BASE}/notebook/series/${s.slug}`,
      lastmod: undefined,
      changefreq: 'weekly',
      priority: '0.5',
    })),
  ]

  // ── compare: /compare/$slug (BOFU answer pages) ──────────────────────────
  // High-intent "X vs Y" surfaces, priority just below product pages. The .md
  // twins are intentionally not listed (advertised via rel="alternate" only),
  // matching the notebook/collection precedent. A slug in
  // CANONICAL_ALIASED_COMPARE_SLUGS canonicalizes to its Notebook twin
  // (ticket #20824) and is dropped here too — same rule as
  // CANONICAL_ALIASED_HANDLES just above: a URL that canonicalizes elsewhere
  // should never be submitted for indexing on its own.
  const compareUrls: SitemapUrl[] = comparisons
    .filter(c => !CANONICAL_ALIASED_COMPARE_SLUGS.has(c.slug))
    .map(c => ({
      loc: `${BASE}/compare/${c.slug}`,
      lastmod: (c._updatedAt ?? c.publishedAt)?.split('T')[0],
      changefreq: 'weekly',
      priority: '0.7',
    }))

  // ── shop (pSEO pilot): /shop/$tag/$type ───────────────────────────────────
  // Capped at PSEO_SITEMAP_LIMIT (app/lib/pseo-combos.server.ts) combinations,
  // ranked by live product count, until the GSC canonical-mismatch count
  // stops rising (tracker p2-1-pseo, ticket #18009). The .md twins are not
  // listed, matching the compare/notebook precedent above.
  const shopUrls: SitemapUrl[] = pseoCombos.map(c => ({
    loc: `${BASE}/shop/${c.tagSlug}/${c.typeSlug}`,
    lastmod: today,
    changefreq: 'weekly',
    priority: '0.5',
  }))

  // ── collections: /collections/$handle ────────────────────────────────────
  // Helps xdipx rank for category queries (e.g. "wand vibrators"). Skip the
  // Shopify `frontpage` default, any handle that duplicates a clean URL, any
  // handle that canonicalizes elsewhere (e.g. just-dropped → /new; submitting a
  // URL that rel=canonicals to another page wastes crawl budget), and any handle
  // already promoted at priority 0.9 via the nav block.
  const collectionUrls: SitemapUrl[] = collections
    .filter(c => !COLLECTION_DENYLIST.has(c.handle)
      && !CANONICAL_ALIASED_HANDLES.has(c.handle)
      && !navCollectionHandles.has(c.handle))
    .map(c => {
      const images: SitemapImage[] = c.image?.url
        ? [{ loc: c.image.url, title: c.image.altText?.trim() || c.handle.replace(/-/g, ' ') }]
        : []
      return {
        loc: `${BASE}/collections/${c.handle}`,
        lastmod: c.updatedAt?.split('T')[0],
        changefreq: 'weekly',
        priority: '0.7',
        ...(images.length > 0 ? { images } : {}),
      }
    })

  // ── products ─────────────────────────────────────────────────────────────
  // Sanity says which products have a page; Shopify decides whether that page
  // resolves. Only list handles the PDP route will serve, per
  // getIndexableProductHandles. Fail open on a missing or implausible set.
  const listable = keepIndexable(products, indexableHandles)

  // Bounded, rotating submission set. See sitemap-selection.ts for why the
  // sitemap stopped submitting the whole catalog; `handles: null` means the
  // selection declined (failed or implausibly small read) and we publish the
  // full list exactly as before.
  const selection = selectProductHandles({
    candidates,
    protectedHandles,
    quotaPerDial: quotaFromEnv(process.env['SITEMAP_PRODUCT_QUOTA_PER_DIAL']),
    weekIndex: isoWeekIndex(),
  })
  const submittable = selection.handles
  if (!submittable) {
    console.warn(`[sitemap] product selection declined (${selection.reason ?? 'unknown'}); publishing every product`)
  }
  const selected = submittable ? listable.filter(p => submittable.has(p.handle)) : listable
  if (submittable) {
    const { candidates: pool, inStock, quotaPicked, protectedPicked } = selection.stats
    console.log(
      `[sitemap] products ${listable.length} → ${selected.length} `
      + `(pool ${pool}, in stock ${inStock}, quota ${quotaPicked}, protected ${protectedPicked})`,
    )
  }

  const productUrls: SitemapUrl[] = selected.map(p => {
    const imageData = productImages.get(p.handle)
    const images: SitemapImage[] = imageData
      ? imageData.images.map(img => ({
          loc:   img.url,
          // <image:title> is the contextual caption Google indexes alongside
          // the image. Prefer the variant-specific altText; fall back to the
          // product title so every image has a meaningful title.
          title: img.altText?.trim() || imageData.title,
        }))
      : []
    return {
      loc: `${BASE}/products/${p.handle}`,
      lastmod: p._updatedAt?.split('T')[0],
      changefreq: PRODUCT_CHANGEFREQ,
      priority: PRODUCT_PRIORITY,
      ...(images.length > 0 ? { images } : {}),
    }
  })

  // Dedupe across every segment, first occurrence wins. A URL can be reached
  // from more than one source (e.g. /notebook is both a nav destination and a
  // hardcoded entry), and listing one URL twice is a defect in a single file
  // and a worse one split across two.
  const seen = new Set<string>()
  const clean = (urls: SitemapUrl[]): SitemapUrl[] => {
    const out: SitemapUrl[] = []
    for (const u of applyHealth(urls, health)) {
      if (seen.has(u.loc)) continue
      seen.add(u.loc)
      out.push(u)
    }
    return out
  }

  const segments: SitemapSegment[] = []
  const push = (name: string, urls: SitemapUrl[]) => {
    const corrected = clean(urls)
    // A segment with no surviving URLs is omitted from the index rather than
    // published empty — an empty urlset reads to Google as "these are gone".
    if (corrected.length === 0) return
    segments.push({ name, urls: corrected, lastmod: newestLastmod(corrected) })
  }

  push('pages', pageUrls)
  push('collections', collectionUrls)
  push('notebook', notebookUrls)
  push('compare', compareUrls)
  push('shop', shopUrls)

  segments.push(...chunkSegments('products', clean(productUrls), PRODUCTS_PER_SEGMENT))

  return segments
}
