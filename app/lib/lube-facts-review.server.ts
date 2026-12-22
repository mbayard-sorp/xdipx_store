/**
 * Lube facts review: list, resolve and dismiss the open review items on the
 * `xdipx.lube_facts` metafield (docs/store-team/lube-picker-design.md 7.3, 7.4).
 *
 * Two surfaces sit on this module: the team-token route
 * /api/team/lube-facts-review (the product team's agents) and the admin page
 * /admin/lube-facts. The owner is not the reviewer.
 *
 * Rules:
 *  - A resolve writes the fact with source "reviewed", confidence "high", the
 *    evidence (a URL on the maker's own site, or "label image" with the image
 *    URL) and the reviewer's name, then removes that review item.
 *  - A dismiss means the maker does not say. The item is removed and the fact
 *    stays null, which is the conservative outcome.
 *  - Every write re-reads the metafield from Shopify first and applies the
 *    change to that fresh value, so two reviewers do not overwrite each other.
 *  - After the metafield write, the product's derived tags are brought in line
 *    with derivedTagsFor. Only tags for which isDerivedLubeTag is true are
 *    ever added or removed.
 */
import {
  CONDOM_MATERIALS,
  EXCLUDED_REASONS,
  LUBE_BASES,
  LUBE_CLAIMS,
  LUBE_FACTS_KEY,
  LUBE_FACTS_NAMESPACE,
  LUBE_KINDS,
  LUBE_TAG_PREFIXES,
  LUBE_USES,
  SENSATIONS,
  THICKNESSES,
  isDerivedLubeTag,
  parseLubeFacts,
  type ExcludedReason,
  type Fact,
  type LubeFacts,
  type LubeReviewItem,
} from '~/lib/lube-facts'
import { derivedTagsFor, factsHash } from '~/lib/lube-facts-derive'

// ---------------------------------------------------------------------------
// Dependencies (injectable for tests)
// ---------------------------------------------------------------------------

export interface LubeReviewProductSnapshot {
  id: string
  title: string
  handle: string
  vendor: string
  tags: string[]
  /** Raw metafield value, or null when the product has none. */
  factsRaw: string | null
  /** The maker text after cleanDescription, the same aggregation the derivation uses. */
  makerText: string
}

export interface LubeReviewDeps {
  listTagged(args: { tag: string; limit: number; cursor: string | null }): Promise<{
    products: LubeReviewProductSnapshot[]
    nextCursor: string | null
  }>
  getProduct(productId: string): Promise<LubeReviewProductSnapshot | null>
  setFacts(productId: string, json: string): Promise<void>
  addTag(productId: string, tag: string): Promise<void>
  removeTag(productId: string, tag: string): Promise<void>
  now(): string
}

const PRODUCT_FIELDS = `
  id title handle vendor tags
  facts: metafield(namespace: "${LUBE_FACTS_NAMESPACE}", key: "${LUBE_FACTS_KEY}") { value }
  pod: metafield(namespace: "custom", key: "original_description") { value }
  variants(first: 50) {
    nodes { title vod: metafield(namespace: "custom", key: "original_description") { value } }
  }
`

interface ProductNode {
  id: string
  title: string
  handle: string
  vendor: string | null
  tags: string[]
  facts: { value: string } | null
  pod: { value: string } | null
  variants: { nodes: Array<{ title: string; vod: { value: string } | null }> }
}

/** Same aggregation as scripts/lube-facts.ts: variant texts deduped, else the product text. */
function makerTextFor(n: ProductNode, clean: (s: string) => string): string {
  const seen = new Set<string>()
  const pieces: string[] = []
  for (const v of n.variants?.nodes ?? []) {
    const value = v.vod?.value?.trim()
    if (!value) continue
    const key = value.toLowerCase().replace(/\s+/g, ' ').slice(0, 200)
    if (seen.has(key)) continue
    seen.add(key)
    pieces.push(v.title && v.title !== 'Default Title' ? `[${v.title}] ${value}` : value)
  }
  if (pieces.length > 0) return clean(pieces.join('\n\n'))
  const pod = n.pod?.value?.trim()
  return pod ? clean(pod) : ''
}

function toSnapshot(n: ProductNode, clean: (s: string) => string): LubeReviewProductSnapshot {
  return {
    id: n.id,
    title: n.title,
    handle: n.handle,
    vendor: n.vendor ?? '',
    tags: n.tags ?? [],
    factsRaw: n.facts?.value ?? null,
    makerText: makerTextFor(n, clean),
  }
}

/** The production dependencies. Imported lazily so tests never load the Shopify client. */
export async function shopifyLubeReviewDeps(): Promise<LubeReviewDeps> {
  const shopify = await import('~/lib/shopify.server')
  const { cleanDescription } = await import('~/lib/feed-processor.server')
  return {
    async listTagged({ tag, limit, cursor }) {
      const res = await shopify.adminGraphQL<{
        products: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: ProductNode[] }
      }>(
        `query LubeReviewList($q: String!, $first: Int!, $after: String) {
          products(first: $first, after: $after, query: $q, sortKey: TITLE) {
            pageInfo { hasNextPage endCursor }
            nodes { ${PRODUCT_FIELDS} }
          }
        }`,
        { q: `tag:'${tag}'`, first: limit, after: cursor },
      )
      return {
        products: res.products.nodes.map(n => toSnapshot(n, cleanDescription)),
        nextCursor: res.products.pageInfo.hasNextPage ? res.products.pageInfo.endCursor : null,
      }
    },
    async getProduct(productId) {
      const res = await shopify.adminGraphQL<{ product: ProductNode | null }>(
        `query LubeReviewOne($id: ID!) { product(id: $id) { ${PRODUCT_FIELDS} } }`,
        { id: productId },
      )
      return res.product ? toSnapshot(res.product, cleanDescription) : null
    },
    setFacts: (productId, json) =>
      shopify.setMetafield(productId, LUBE_FACTS_NAMESPACE, LUBE_FACTS_KEY, 'json', json),
    addTag: shopify.addShopifyProductTag,
    removeTag: shopify.removeShopifyProductTag,
    now: () => new Date().toISOString(),
  }
}

// ---------------------------------------------------------------------------
// Field rules
// ---------------------------------------------------------------------------

const MAX_TEXT = 60
const MAX_EVIDENCE = 500
const MAX_REVIEWER = 120
const MAX_REASON = 500

/**
 * How a review field maps onto the facts shape, and the values a reviewer may
 * choose for it. `options` is null for the short-text fields (flavor, scent).
 */
export interface LubeReviewFieldSpec {
  field: string
  options: readonly string[] | null
}

/** Presence fields (uses, sensations, claims) hold `Fact<true>`; the only value is "yes". */
const PRESENCE = ['yes'] as const

/** Allowed values for a field, or null when the field is not one the facts shape has. */
export function reviewFieldSpec(field: string): LubeReviewFieldSpec | null {
  const [head, sub, ...rest] = field.split('.')
  if (rest.length > 0) return null
  if (sub !== undefined) {
    if (head === 'uses' && (LUBE_USES as readonly string[]).includes(sub)) return { field, options: PRESENCE }
    if (head === 'sensations' && (SENSATIONS as readonly string[]).includes(sub)) return { field, options: PRESENCE }
    if (head === 'claims' && (LUBE_CLAIMS as readonly string[]).includes(sub)) return { field, options: PRESENCE }
    return null
  }
  switch (head) {
    case 'kind':
      return {
        field,
        options: [
          ...LUBE_KINDS.filter(k => k !== 'excluded'),
          ...EXCLUDED_REASONS.filter(r => r !== 'kind_unresolved').map(r => `excluded:${r}`),
        ],
      }
    case 'base':
      return { field, options: LUBE_BASES }
    case 'containsOil':
      return { field, options: ['yes', 'no'] }
    case 'condom':
      return { field, options: ['labeled_yes', 'labeled_no'] }
    case 'toyCompat':
      return { field, options: ['yes', 'no'] }
    case 'thickness':
      return { field, options: THICKNESSES }
    case 'condomMaterial':
      return { field, options: CONDOM_MATERIALS }
    case 'flavor':
    case 'scent':
      return { field, options: null }
    default:
      return null
  }
}

/** A short single-line text value, trimmed and lowercased, or null when invalid. */
function shortText(v: string): string | null {
  const t = v.trim().toLowerCase()
  if (t.length === 0 || t.length > MAX_TEXT || /[\r\n]/.test(t)) return null
  return t
}

/** Evidence must point at a first-party source: a page URL, or "label image" with the image URL. */
export function validEvidence(evidence: unknown): string | null {
  if (typeof evidence !== 'string') return null
  const e = evidence.trim()
  if (e.length === 0 || e.length > MAX_EVIDENCE) return null
  if (!/https?:\/\/\S+/i.test(e)) return null
  return e
}

function cleanName(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null
  const t = v.trim()
  return t.length > 0 && t.length <= max ? t : null
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface LubeReviewRow {
  productId: string
  title: string
  handle: string
  vendor: string
  makerText: string
  facts: LubeFacts | null
  /** False when the product carries the tag but its metafield does not parse. */
  factsValid: boolean
  items: Array<LubeReviewItem & { options: readonly string[] | null }>
}

export async function listLubeReviewItems(
  args: { limit?: number; cursor?: string | null },
  deps?: LubeReviewDeps,
): Promise<{ rows: LubeReviewRow[]; nextCursor: string | null }> {
  const d = deps ?? (await shopifyLubeReviewDeps())
  const limit = Math.min(Math.max(1, Math.floor(args.limit ?? 25)), 50)
  const page = await d.listTagged({ tag: LUBE_TAG_PREFIXES.review, limit, cursor: args.cursor ?? null })
  const rows = page.products.map(p => {
    const facts = parseLubeFacts(p.factsRaw)
    return {
      productId: p.id,
      title: p.title,
      handle: p.handle,
      vendor: p.vendor,
      makerText: p.makerText,
      facts,
      factsValid: facts !== null,
      items: (facts?.review ?? []).map(item => ({ ...item, options: reviewFieldSpec(item.field)?.options ?? null })),
    }
  })
  return { rows, nextCursor: page.nextCursor }
}

export type LubeReviewResult =
  | { ok: true; productId: string; field: string; tagsAdded: string[]; tagsRemoved: string[]; openItems: number }
  | { ok: false; status: number; error: string }

const fail = (status: number, error: string): LubeReviewResult => ({ ok: false, status, error })

export interface ResolveInput {
  productId: string
  field: string
  value: string
  evidence: string
  reviewer: string
  /** Optional verbatim text from the first-party source. */
  quote?: string
}

/** Apply a validated value to a fresh facts object. Returns an error string on a bad value. */
function applyValue(
  facts: LubeFacts,
  spec: LubeReviewFieldSpec,
  rawValue: string,
  meta: { evidence: string; reviewer: string; quote?: string },
): string | null {
  const value = rawValue.trim()
  const fact = <T>(v: T): Fact<T> => ({
    value: v,
    source: 'reviewed',
    confidence: 'high',
    evidence: meta.evidence,
    reviewedBy: meta.reviewer,
    ...(meta.quote ? { quote: meta.quote } : {}),
  })

  if (spec.options === null) {
    const text = shortText(value)
    if (!text) return `value for ${spec.field} must be short single-line text (1 to ${MAX_TEXT} characters)`
    if (spec.field === 'flavor') facts.flavor = fact(text)
    else facts.scent = fact(text)
    return null
  }
  if (!spec.options.includes(value)) {
    return `value "${value}" is not allowed for ${spec.field}; allowed: ${spec.options.join(', ')}`
  }

  const [head, sub] = spec.field.split('.')
  switch (head) {
    case 'uses':
      facts.uses = { ...facts.uses, [sub!]: fact<true>(true) }
      return null
    case 'sensations':
      facts.sensations = { ...facts.sensations, [sub!]: fact<true>(true) }
      return null
    case 'claims':
      facts.claims = { ...facts.claims, [sub!]: fact<true>(true) }
      return null
    case 'kind': {
      if (value.startsWith('excluded:')) {
        facts.kind = 'excluded'
        facts.excludedReason = value.slice('excluded:'.length) as ExcludedReason
      } else {
        facts.kind = value as LubeFacts['kind']
        delete facts.excludedReason
      }
      facts.kindSource = 'reviewed'
      facts.kindEvidence = meta.evidence
      facts.kindReviewedBy = meta.reviewer
      if (facts.kind === 'condom' && facts.condomMaterial === undefined) facts.condomMaterial = null
      return null
    }
    case 'base':
      facts.base = fact(value as (typeof LUBE_BASES)[number])
      return null
    case 'containsOil':
      facts.containsOil = fact(value === 'yes')
      return null
    case 'condom':
      // The condom field is { status, source, quote? }, not a Fact.
      facts.condom = {
        status: value as 'labeled_yes' | 'labeled_no',
        source: 'reviewed',
        evidence: meta.evidence,
        reviewedBy: meta.reviewer,
        ...(meta.quote ? { quote: meta.quote } : {}),
      }
      return null
    case 'toyCompat':
      facts.toyCompat = fact(value as 'yes' | 'no')
      return null
    case 'thickness':
      facts.thickness = fact(value as (typeof THICKNESSES)[number])
      return null
    case 'condomMaterial':
      facts.condomMaterial = fact(value as (typeof CONDOM_MATERIALS)[number])
      return null
    default:
      return `field ${spec.field} cannot be resolved`
  }
}

/**
 * Load the fresh value, check the item is still open, apply `mutate`, write
 * the metafield, then reconcile derived tags.
 */
async function writeReview(
  d: LubeReviewDeps,
  productId: string,
  field: string,
  mutate: (facts: LubeFacts) => string | null,
): Promise<LubeReviewResult> {
  // Re-read immediately before the write so a concurrent reviewer's change is kept.
  const product = await d.getProduct(productId)
  if (!product) return fail(404, `product ${productId} not found`)
  const fresh = parseLubeFacts(product.factsRaw)
  if (!fresh) return fail(409, `product ${productId} has no valid lube facts`)
  if (!fresh.review.some(r => r.field === field)) {
    return fail(409, `no open review item for ${field} on ${productId}; it may already be resolved`)
  }

  const next: LubeFacts = structuredClone(fresh)
  const err = mutate(next)
  if (err) return fail(400, err)
  next.review = next.review.filter(r => r.field !== field)
  next.hash = factsHash(next)

  await d.setFacts(productId, JSON.stringify(next))

  const want = new Set(derivedTagsFor(next).map(t => t.toLowerCase()))
  const have = product.tags
  const haveLower = new Set(have.map(t => t.toLowerCase()))
  const tagsAdded: string[] = []
  const tagsRemoved: string[] = []
  for (const t of want) {
    if (!haveLower.has(t)) {
      await d.addTag(productId, t)
      tagsAdded.push(t)
    }
  }
  for (const t of have) {
    if (isDerivedLubeTag(t) && !want.has(t.toLowerCase())) {
      await d.removeTag(productId, t)
      tagsRemoved.push(t)
    }
  }
  return { ok: true, productId, field, tagsAdded, tagsRemoved, openItems: next.review.length }
}

function checkCommon(productId: unknown, field: unknown): { productId: string; field: string } | string {
  if (typeof productId !== 'string' || !productId.startsWith('gid://shopify/Product/')) {
    return 'productId must be a Shopify product GID'
  }
  if (typeof field !== 'string' || !reviewFieldSpec(field)) return `unknown field ${String(field)}`
  return { productId, field }
}

export async function resolveLubeReviewItem(input: ResolveInput, deps?: LubeReviewDeps): Promise<LubeReviewResult> {
  const common = checkCommon(input.productId, input.field)
  if (typeof common === 'string') return fail(400, common)
  const spec = reviewFieldSpec(common.field)!
  if (typeof input.value !== 'string' || input.value.trim().length === 0) return fail(400, 'value is required')
  const evidence = validEvidence(input.evidence)
  if (!evidence) {
    return fail(400, 'evidence is required: a URL on the maker\'s own site, or "label image" with the image URL')
  }
  const reviewer = cleanName(input.reviewer, MAX_REVIEWER)
  if (!reviewer) return fail(400, 'reviewer is required')
  const quote = typeof input.quote === 'string' && input.quote.trim() ? input.quote.trim().slice(0, MAX_REASON) : undefined

  // Validate the value before touching Shopify, so a bad request reads nothing and writes nothing.
  const probe = applyValue(structuredClone(EMPTY_FACTS), spec, input.value, { evidence, reviewer })
  if (probe) return fail(400, probe)

  const d = deps ?? (await shopifyLubeReviewDeps())
  return writeReview(d, common.productId, common.field, facts =>
    applyValue(facts, spec, input.value, { evidence, reviewer, ...(quote ? { quote } : {}) }),
  )
}

export interface DismissInput {
  productId: string
  field: string
  reviewer: string
  reason: string
}

export async function dismissLubeReviewItem(input: DismissInput, deps?: LubeReviewDeps): Promise<LubeReviewResult> {
  const common = checkCommon(input.productId, input.field)
  if (typeof common === 'string') return fail(400, common)
  const reviewer = cleanName(input.reviewer, MAX_REVIEWER)
  if (!reviewer) return fail(400, 'reviewer is required')
  const reason = cleanName(input.reason, MAX_REASON)
  if (!reason) return fail(400, 'reason is required')

  const d = deps ?? (await shopifyLubeReviewDeps())
  const at = d.now()
  return writeReview(d, common.productId, common.field, facts => {
    setUnknown(facts, common.field)
    facts.dismissed = [
      ...(facts.dismissed ?? []).filter(x => x.field !== common.field),
      { field: common.field, reviewedBy: reviewer, reason, at },
    ]
    return null
  })
}

/**
 * Put a field in its unknown state. An open item normally means it already
 * is; this makes the dismiss outcome certain rather than assumed.
 */
function setUnknown(facts: LubeFacts, field: string): void {
  const [head, sub] = field.split('.')
  switch (head) {
    case 'uses':
      delete facts.uses[sub as keyof LubeFacts['uses']]
      return
    case 'sensations':
      delete facts.sensations[sub as keyof LubeFacts['sensations']]
      return
    case 'claims':
      delete facts.claims[sub as keyof LubeFacts['claims']]
      return
    case 'kind':
      facts.kind = 'excluded'
      facts.excludedReason = 'kind_unresolved'
      facts.kindSource = 'rule'
      delete facts.kindEvidence
      delete facts.kindReviewedBy
      return
    case 'condom':
      facts.condom = { status: 'unknown', source: 'rule' }
      return
    case 'condomMaterial':
      if (facts.kind === 'condom' || facts.condomMaterial !== undefined) facts.condomMaterial = null
      return
    case 'base':
    case 'containsOil':
    case 'toyCompat':
    case 'flavor':
    case 'scent':
    case 'thickness':
      facts[head] = null
      return
  }
}

/** A throwaway value for validating a resolve before any read. */
const EMPTY_FACTS: LubeFacts = {
  v: 1,
  kind: 'lubricant',
  kindSource: 'rule',
  base: null,
  containsOil: null,
  uses: {},
  condom: { status: 'unknown', source: 'rule' },
  toyCompat: null,
  flavor: null,
  scent: null,
  sensations: {},
  claims: {},
  thickness: null,
  review: [],
  hash: '',
  derivedAt: '',
}
