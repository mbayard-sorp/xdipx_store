/**
 * Lube picker index: build, store and read.
 *
 * Design: docs/store-team/lube-picker-design.md, sections 6.2, 7.5, 7.7, 8 and 20.
 *
 * Build (hourly, /cron/lube-index): paged Admin reads of active products that
 * carry a `lube-kind:<kind>` tag, plus the toy branch of the taxonomy (ma-1-4)
 * for the toy material map, plus the douche and enema handles. Stored in KV
 * only. A build that throws or finds zero products writes nothing, so a good
 * index is never replaced by a bad one.
 *
 * Read (every /lube render, the PDP and the cart): in-process memo, then KV,
 * then null. The read path never queries Neon, never imports db.server.ts and
 * never triggers a rebuild (acceptance tests 1 and 2). The only static imports
 * of this module are KV and pure picker modules; everything the build needs
 * (Shopify, Sanity, the mfg-specs gate) is imported lazily inside the build.
 *
 * KV keys (no expiry; freshness is `builtAt`):
 *  - lube:index:v1         products, anal entry handles, gate (the large value)
 *  - lube:index:v1:toys    toy handle to material class, joined on read
 *  - lube:index:v1:head    builtAt and gate only, so a cheap read can answer
 *                          "is the picker live" and "has the index changed"
 *  - lube:last-good:v1     the no-answer pick and its two alternates, rewritten
 *                          only by a build whose gate is live
 *
 * Development preview: when NODE_ENV is not "production" and LUBE_FACTS_FILE
 * points at the facts script's dry-run output (handle to LubeFacts), the build
 * takes facts from that file, fetches those handles directly, keeps the result
 * in memory and writes nothing to KV. getLubeIndex builds once on first read.
 */

import { kvGet, kvGetMemo, kvSet, primeKvMemo } from '~/lib/kv.server'
import { LUBE_KINDS, LUBE_TAG_PREFIXES, isLubeFacts, parseLubeFacts, type LubeFacts } from './lube-facts'
import {
  LUBE_INDEX_VERSION,
  type LubeIndex,
  type LubeIndexProduct,
  type LubeLaunchGate,
  type LubeVariant,
  type ToyMaterialClass,
} from './lube-types'
import { TOY_STRICTNESS, computeLaunchGate, runLubeEngine, type LubePins } from './lube-engine'
import { factLine } from './lube-lines'

// ---------------------------------------------------------------------------
// Keys and timings
// ---------------------------------------------------------------------------

export const LUBE_INDEX_KEY = 'lube:index:v1'
export const LUBE_TOYS_KEY = 'lube:index:v1:toys'
export const LUBE_HEAD_KEY = 'lube:index:v1:head'
export const LUBE_LAST_GOOD_KEY = 'lube:last-good:v1'

/** How long a warm instance serves its memo before asking KV whether the index changed. */
const MEMO_TTL_MS = 5 * 60_000
/** How long a KV miss is remembered, so a cold store does not cost a KV read per request. */
const NEGATIVE_MEMO_TTL_MS = 60_000
/** L1 memo for the small head and last-good reads used by the PDP and the cart. */
const SMALL_READ_MEMO_SECONDS = 300

/** Products per Admin page. Measured 2026-12-21: 50 products with 30 variants requests ~130 points. */
const LUBE_PAGE_SIZE = 50
const VARIANTS_PER_PRODUCT = 30
/** Toy pages select the handle only. Measured: 250 handles request 13 points. */
const TOY_PAGE_SIZE = 250
/**
 * Pause between lube pages. ~130 points against a 100/s refill needs a 1.3s
 * cycle to break even; this keeps the cycle near 1.9s, the margin
 * discovery.server.ts settled on.
 */
const LUBE_PAGE_PAUSE_MS = 1_500
const TOY_PAGE_PAUSE_MS = 250
const HANDLE_CHUNK = 50

// ---------------------------------------------------------------------------
// Admin shapes
// ---------------------------------------------------------------------------

export interface AdminVariantNode {
  id: string
  title: string
  selectedOptions: Array<{ name: string; value: string }>
  price: string
  availableForSale: boolean
  inventoryQuantity: number | null
}

export interface AdminLubeNode {
  id: string
  handle: string
  title: string
  vendor: string
  featuredImage: { url: string } | null
  options: Array<{ name: string }>
  variants: { nodes: AdminVariantNode[] }
  lubeFacts: { value: string } | null
  catalogGroup: { value: string } | null
  catalogOption: { value: string } | null
}

interface Page<T> {
  products: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: T[] }
}

const LUBE_NODE_FIELDS = /* GraphQL */ `
  id
  handle
  title
  vendor
  featuredImage { url }
  options { name }
  variants(first: ${VARIANTS_PER_PRODUCT}) {
    nodes { id title selectedOptions { name value } price availableForSale inventoryQuantity }
  }
  lubeFacts: metafield(namespace: "xdipx", key: "lube_facts") { value }
  catalogGroup: metafield(namespace: "xdipx", key: "catalog_group") { value }
  catalogOption: metafield(namespace: "xdipx", key: "catalog_option") { value }
`

const LUBE_PAGE_QUERY = /* GraphQL */ `
  query LubeIndexPage($cursor: String, $q: String!) {
    products(first: ${LUBE_PAGE_SIZE}, after: $cursor, query: $q) {
      pageInfo { hasNextPage endCursor }
      nodes { ${LUBE_NODE_FIELDS} }
    }
  }
`

const HANDLE_PAGE_QUERY = /* GraphQL */ `
  query LubeIndexHandles($cursor: String, $q: String!) {
    products(first: ${TOY_PAGE_SIZE}, after: $cursor, query: $q) {
      pageInfo { hasNextPage endCursor }
      nodes { handle }
    }
  }
`

/**
 * One tag query finds the whole set: the facts script tags every kind except
 * excluded. Verified 2026-12-21 that a quoted colon tag inside OR works
 * (`tag:'shelf:penis-pump' OR tag:'shelf:vibrator'` counts both).
 */
export function lubeTagQuery(): string {
  const tags = LUBE_KINDS.filter((k) => k !== 'excluded').map((k) => `tag:'${LUBE_TAG_PREFIXES.kind}${k.replace(/_/g, '-')}'`)
  return `status:active AND (${tags.join(' OR ')})`
}

/**
 * `category_id` matches the exact taxonomy node, not its descendants
 * (verified 2026-12-21: `category_id:ma-1` counts 0, `category_id:ma-1-4`
 * counts 4,108 active). ma-1-4 is the leaf the September sweep wrote on toys.
 */
export const TOY_QUERY = 'status:active AND category_id:ma-1-4'

/** Product type and the subtype metafield are both searchable (verified: 36 active). */
export const ANAL_ENTRY_QUERY =
  "status:active AND (product_type:'Douche / Enema' OR metafields.custom.product_subtype_dial:douche-enema)"

const MATERIAL_DOCS_GROQ =
  '*[_type == "mfgProductSpecs" && sourceVersion == "nalpac-csv-v1" && defined(material)]{productHandle, sourceVersion, material}'

// ---------------------------------------------------------------------------
// Injectable dependencies (tests pass fakes so nothing reaches the network)
// ---------------------------------------------------------------------------

export interface MaterialDoc {
  productHandle?: string
  sourceVersion?: string
  material?: string
}

export interface LubeIndexDeps {
  adminGraphQL: <T>(query: string, variables?: Record<string, unknown>) => Promise<T>
  fetchMaterialDocs: () => Promise<MaterialDoc[]>
  isFirstPartyMaterialDoc: (doc: MaterialDoc | null) => boolean
  sleep: (ms: number) => Promise<void>
  now: () => Date
  /** Editorial pins from the picker config (lube-config.server.ts). */
  loadPins: () => Promise<LubePins | undefined>
  /** Dev preview only: handle to facts from the dry-run file. */
  readFactsFile?: (path: string) => Promise<Record<string, unknown>>
}

async function defaultDeps(): Promise<LubeIndexDeps> {
  const [{ adminGraphQL }, { isFirstPartyMaterialDoc }] = await Promise.all([
    import('~/lib/shopify.server'),
    import('~/lib/mfg-specs/sync.server'),
  ])
  return {
    adminGraphQL,
    isFirstPartyMaterialDoc,
    fetchMaterialDocs: fetchMaterialDocsFromSanity,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => new Date(),
    // Same pins the page passes to the engine, so the gate and the page agree.
    loadPins: async () => (await import('~/lib/lube-config.server')).getLubePins(),
    readFactsFile: async (path) => {
      const { readFile } = await import('node:fs/promises')
      return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    },
  }
}

/** All first-party material docs in one GROQ query, never one per product. */
async function fetchMaterialDocsFromSanity(): Promise<MaterialDoc[]> {
  const projectId = process.env['SANITY_PROJECT_ID']
  if (!projectId) throw new Error('SANITY_PROJECT_ID is not set')
  const { createClient } = await import('@sanity/client')
  const token = process.env['SANITY_API_TOKEN']
  const client = createClient({
    projectId,
    dataset: process.env['SANITY_DATASET'] ?? 'production',
    apiVersion: '2024-10-01',
    ...(token ? { token } : {}),
    useCdn: !token,
    perspective: 'published',
  })
  const docs = await client.fetch<MaterialDoc[] | null>(MATERIAL_DOCS_GROQ)
  return Array.isArray(docs) ? docs : []
}

// ---------------------------------------------------------------------------
// Paging
// ---------------------------------------------------------------------------

async function pageAll<T>(
  deps: LubeIndexDeps,
  query: string,
  q: string,
  pauseMs: number,
): Promise<T[]> {
  const out: T[] = []
  let cursor: string | null = null
  let first = true
  while (true) {
    if (!first) await deps.sleep(pauseMs)
    first = false
    const data: Page<T> = await deps.adminGraphQL<Page<T>>(query, { cursor, q })
    const page = data?.products
    if (!page) throw new Error('lube index: Admin products page missing')
    out.push(...page.nodes)
    if (!page.pageInfo.hasNextPage || !page.pageInfo.endCursor) break
    cursor = page.pageInfo.endCursor
  }
  return out
}

async function fetchNodesByHandle(deps: LubeIndexDeps, handles: string[]): Promise<AdminLubeNode[]> {
  const out: AdminLubeNode[] = []
  for (let i = 0; i < handles.length; i += HANDLE_CHUNK) {
    if (i > 0) await deps.sleep(LUBE_PAGE_PAUSE_MS)
    const chunk = handles.slice(i, i + HANDLE_CHUNK)
    const q = `status:active AND (${chunk.map((h) => `handle:'${h.replace(/'/g, '')}'`).join(' OR ')})`
    out.push(...(await pageAll<AdminLubeNode>(deps, LUBE_PAGE_QUERY, q, LUBE_PAGE_PAUSE_MS)))
  }
  return out
}

// ---------------------------------------------------------------------------
// Sizes (design 7.5)
// ---------------------------------------------------------------------------

const SIZE_OPTION_NAMES = new Set(['volume', 'size'])
const isColorOption = (name: string) => /^colou?r$/i.test(name.trim())

const UNIT_ML: Record<string, number> = {
  'fl oz': 29.5735,
  oz: 29.5735,
  ml: 1,
  l: 1000,
  g: 1,
  gram: 1,
  grams: 1,
  lb: 453.6,
  ct: 0,
  count: 0,
  pack: 0,
  pk: 0,
}

const SIZE_RE = /(\d+(?:\.\d+)?)\s*(fl\.?\s*oz|oz|ml|l|grams?|g|lb|ct|count|pack|pk)\b\.?/i

export interface ParsedSize {
  label: string
  /** Sort key: millilitres or grams for volume and weight, the count for packs. */
  order: number
}

/** "4 oz", "4oz", "4 fl. oz", "120ml" parse; anything else returns null. */
export function parseSize(raw: string | null | undefined): ParsedSize | null {
  if (!raw) return null
  const m = raw.match(SIZE_RE)
  if (!m) return null
  const n = Number(m[1])
  if (!Number.isFinite(n) || n <= 0) return null
  let unit = m[2]!.toLowerCase().replace(/\./g, '').replace(/\s+/g, ' ')
  if (/^fl\s*oz$/.test(unit)) unit = 'fl oz'
  const factor = UNIT_ML[unit] ?? UNIT_ML[unit.replace(/s$/, '')]
  if (factor === undefined) return null
  const label = unit === 'fl oz' ? `${m[1]} fl oz` : unit === 'grams' || unit === 'gram' ? `${m[1]} g` : `${m[1]} ${unit}`
  return { label, order: factor > 0 ? n * factor : n }
}

const SIZE_WORD_ORDER: Record<string, number> = {
  sample: 1, trial: 1, travel: 2, mini: 2, small: 3, regular: 4, medium: 4, large: 5, 'x-large': 6, xl: 6, jumbo: 7,
}

function sizeOrder(label: string): number {
  const p = parseSize(label)
  if (p) return p.order
  return SIZE_WORD_ORDER[label.trim().toLowerCase()] ?? Number.POSITIVE_INFINITY
}

function toVariant(v: AdminVariantNode, sizeLabel: string | null, productHandle: string): LubeVariant {
  return { id: v.id, sizeLabel, price: v.price, available: !!v.availableForSale, productHandle }
}

function sortSmallestFirst(variants: LubeVariant[]): LubeVariant[] {
  return variants
    .map((v, i) => ({ v, i, o: v.sizeLabel ? sizeOrder(v.sizeLabel) : Number.POSITIVE_INFINITY }))
    .sort((a, b) => a.o - b.o || a.i - b.i)
    .map((x) => x.v)
}

/** Non-size, non-trivial options that vary across the variants (a Color, a Flavor). */
function otherOptionsVary(variants: AdminVariantNode[], sizeOption: string | null): boolean {
  const seen = new Map<string, Set<string>>()
  for (const v of variants) {
    for (const o of v.selectedOptions) {
      if (sizeOption && o.name === sizeOption) continue
      if (!seen.has(o.name)) seen.set(o.name, new Set())
      seen.get(o.name)!.add(o.value)
    }
  }
  return [...seen.values()].some((s) => s.size > 1)
}

export interface ResolvedSizes {
  variants: LubeVariant[]
  sizesReliable: boolean
}

/**
 * Size choice for one product (design 7.5). A size selector is offered when the
 * option is named Volume or Size, or when sizes parse cleanly from the variant
 * values, and only when no other option (a Color, a Flavor) varies alongside,
 * because a "4 oz" that silently changes flavor is not a size choice. A Color
 * option is never read as size. Otherwise one variant is offered: the first
 * available one.
 */
export function resolveSizes(node: AdminLubeNode): ResolvedSizes {
  const all = node.variants?.nodes ?? []
  if (all.length === 0) return { variants: [], sizesReliable: false }

  const optionNames = node.options.map((o) => o.name)
  const namedSizeOption =
    optionNames.find((n) => SIZE_OPTION_NAMES.has(n.trim().toLowerCase()) && !isColorOption(n)) ?? null
  // Without a Volume or Size option, a non-color option whose every value parses as a size.
  const parsedSizeOption = namedSizeOption
    ? null
    : optionNames.find(
        (n) =>
          !isColorOption(n) &&
          all.every((v) => !!parseSize(v.selectedOptions.find((o) => o.name === n)?.value)),
      ) ?? null
  const sizeOption = namedSizeOption ?? parsedSizeOption

  const labelFromOptions = (v: AdminVariantNode): string | null => {
    if (!sizeOption) return null
    const val = v.selectedOptions.find((o) => o.name === sizeOption)?.value?.trim()
    if (!val) return null
    // A named Volume/Size option is trusted as written; a parsed one is normalized.
    return parseSize(val)?.label ?? (namedSizeOption ? val : null)
  }

  if (sizeOption && all.length >= 2 && !otherOptionsVary(all, sizeOption)) {
    const labels = all.map(labelFromOptions)
    if (labels.every((l): l is string => !!l) && new Set(labels).size === labels.length) {
      return {
        variants: sortSmallestFirst(all.map((v, i) => toVariant(v, labels[i]!, node.handle))),
        sizesReliable: true,
      }
    }
  }

  const chosen = all.find((v) => v.availableForSale) ?? all[0]!
  const label =
    labelFromOptions(chosen) ?? (all.length === 1 ? parseSize(node.title)?.label ?? null : null)
  return { variants: [toVariant(chosen, label, node.handle)], sizesReliable: false }
}

// ---------------------------------------------------------------------------
// Products
// ---------------------------------------------------------------------------

interface Candidate {
  node: AdminLubeNode
  facts: LubeFacts
  sizes: ResolvedSizes
  stock: number
}

function stockOf(variants: AdminVariantNode[]): number {
  return variants.reduce((n, v) => n + Math.max(0, v.inventoryQuantity ?? 0), 0)
}

function minPrice(variants: LubeVariant[]): string {
  let best: LubeVariant | null = null
  for (const v of variants) if (!best || Number(v.price) < Number(best.price)) best = v
  return best?.price ?? '0.00'
}

function toProduct(
  rep: AdminLubeNode,
  facts: LubeFacts,
  variants: LubeVariant[],
  sizesReliable: boolean,
  stock: number,
): LubeIndexProduct {
  return {
    handle: rep.handle,
    id: rep.id,
    title: rep.title,
    brand: rep.vendor ?? '',
    imageUrl: rep.featuredImage?.url ?? null,
    price: minPrice(variants),
    inStock: variants.some((v) => v.available),
    stock,
    variants,
    sizesReliable,
    facts,
    factLine: factLine(facts),
  }
}

function sameFamilyFacts(a: LubeFacts, b: LubeFacts): boolean {
  return a.kind === b.kind && (a.base?.value ?? null) === (b.base?.value ?? null) && a.condom.status === b.condom.status
}

/**
 * Merge a catalog_group family into one entry when it is a size split: every
 * member is a single-variant product, every catalog_option parses as a size,
 * the sizes are distinct, and the members agree on kind, base and condom
 * status. A flavor or color family is left as separate products.
 */
function mergeFamily(members: Candidate[]): LubeIndexProduct | null {
  if (members.length < 2) return null
  const sizes = members.map((m) => parseSize(m.node.catalogOption?.value))
  if (sizes.some((s) => !s)) return null
  if (new Set(sizes.map((s) => s!.label)).size !== sizes.length) return null
  if (members.some((m) => (m.node.variants?.nodes?.length ?? 0) !== 1)) return null
  if (members.some((m) => !sameFamilyFacts(m.facts, members[0]!.facts))) return null

  const rep = [...members].sort((a, b) => b.stock - a.stock || a.node.handle.localeCompare(b.node.handle))[0]!
  const variants = sortSmallestFirst(
    members.map((m, i) => toVariant(m.node.variants.nodes[0]!, sizes[i]!.label, m.node.handle)),
  )
  const stock = members.reduce((n, m) => n + m.stock, 0)
  return toProduct(rep.node, rep.facts, variants, true, stock)
}

/** Facts for a node: the metafield, or the dev preview file when one is given. */
function factsFor(node: AdminLubeNode, override?: Map<string, LubeFacts>): LubeFacts | null {
  if (override) return override.get(node.handle) ?? null
  return parseLubeFacts(node.lubeFacts?.value)
}

/** Pure: Admin nodes in, index products out. Excluded kinds and unparseable facts are left out. */
export function buildLubeProducts(nodes: AdminLubeNode[], factsOverride?: Map<string, LubeFacts>): LubeIndexProduct[] {
  const seen = new Set<string>()
  const candidates: Candidate[] = []
  for (const node of nodes) {
    if (seen.has(node.handle)) continue
    seen.add(node.handle)
    const facts = factsFor(node, factsOverride)
    if (!facts || facts.kind === 'excluded') continue
    const sizes = resolveSizes(node)
    if (sizes.variants.length === 0) continue
    candidates.push({ node, facts, sizes, stock: stockOf(node.variants.nodes) })
  }

  const families = new Map<string, Candidate[]>()
  for (const c of candidates) {
    const g = c.node.catalogGroup?.value?.trim()
    if (!g) continue
    if (!families.has(g)) families.set(g, [])
    families.get(g)!.push(c)
  }

  const merged = new Set<string>()
  const out: LubeIndexProduct[] = []
  for (const members of families.values()) {
    const entry = mergeFamily(members)
    if (!entry) continue
    for (const m of members) merged.add(m.node.handle)
    out.push(entry)
  }
  for (const c of candidates) {
    if (merged.has(c.node.handle)) continue
    out.push(toProduct(c.node, c.facts, c.sizes.variants, c.sizes.sizesReliable, c.stock))
  }
  return out.sort((a, b) => a.handle.localeCompare(b.handle))
}

// ---------------------------------------------------------------------------
// Toy materials (design 6.2)
// ---------------------------------------------------------------------------

const MATERIAL_KEYWORDS: ReadonlyArray<[RegExp, ToyMaterialClass]> = [
  [/\bsilicone\b/, 'silicone'],
  [
    /\b(tpe|tpr|jelly|pvc|vinyl|rubber|latex|elastomer|thermoplastic|cyber ?skin|ultra ?skyn|pure ?skin|real ?skin|super ?skin|skin-?like|sensa ?firm|fanta ?flesh|flesh)\b/,
    'soft',
  ],
  [/\b(abs|glass|borosilicate|steel|stainless|aluminum|aluminium|metal|acrylic|polycarbonate|ceramic)\b/, 'hard'],
  [/\b(stone|jade|quartz|obsidian|marble|crystal|amethyst|granite)\b/, 'stone'],
]

/** Qualifiers that carry no material on their own. A token made only of these is ignored. */
const MATERIAL_FILLER = new Set([
  'body', 'safe', 'body-safe', 'medical', 'grade', 'premium', 'platinum', 'cured', 'phthalate', 'phthalates',
  'free', 'pure', 'soft', 'touch', 'hard', 'coated', 'core', 'material', 'materials', 'made', 'of', 'percent',
  'plastic', 'non-porous', 'nonporous', 'smooth', 'liquid', 'food', 'velvet-touch',
])

/**
 * Map a first-party material string onto a rules class. Every named material
 * must be recognized; anything unrecognized makes the whole toy unknown, and a
 * mix takes the strictest class present (soft beats silicone beats stone
 * beats hard), so "Silicone, ABS Plastic" is silicone and "TPE / Silicone" is soft.
 */
export function classifyToyMaterial(raw: string | null | undefined): ToyMaterialClass {
  const text = (raw ?? '').toLowerCase().trim()
  if (!text) return 'unknown'
  const tokens = text
    .split(/[,/&+;()]|\band\b|\bwith\b|\bover\b|\bplus\b/)
    .map((t) => t.trim())
    .filter(Boolean)
  const found: ToyMaterialClass[] = []
  for (const token of tokens) {
    const hits = MATERIAL_KEYWORDS.filter(([re]) => re.test(token)).map(([, c]) => c)
    if (hits.length) {
      found.push(...hits)
      continue
    }
    const words = token.replace(/\d+\s*%?/g, ' ').split(/\s+/).filter(Boolean)
    if (words.every((w) => MATERIAL_FILLER.has(w))) continue
    return 'unknown'
  }
  if (found.length === 0) return 'unknown'
  return strictest(found)
}

function strictest(classes: ToyMaterialClass[]): ToyMaterialClass {
  let best: ToyMaterialClass = classes[0]!
  for (const c of classes) if (TOY_STRICTNESS.indexOf(c) < TOY_STRICTNESS.indexOf(best)) best = c
  return best
}

/**
 * Every toy by handle. A material counts only when the Sanity mfgProductSpecs
 * doc for that handle passes isFirstPartyMaterialDoc (Nalpac CSV, material
 * present). Everything else, including materials written before the gate,
 * is "unknown" (acceptance test 5).
 */
export function buildToyMaterials(
  toyHandles: string[],
  docs: MaterialDoc[],
  isFirstParty: (doc: MaterialDoc | null) => boolean,
): Record<string, ToyMaterialClass> {
  const byHandle = new Map<string, MaterialDoc>()
  for (const d of docs) if (d?.productHandle) byHandle.set(d.productHandle, d)
  const out: Record<string, ToyMaterialClass> = {}
  for (const handle of toyHandles) {
    const doc = byHandle.get(handle) ?? null
    out[handle] = doc && isFirstParty(doc) ? classifyToyMaterial(doc.material) : 'unknown'
  }
  return out
}

// ---------------------------------------------------------------------------
// Build and store
// ---------------------------------------------------------------------------

interface StoredIndex {
  v: typeof LUBE_INDEX_VERSION
  builtAt: string
  products: LubeIndexProduct[]
  analEntryHandles: string[]
  gate: LubeLaunchGate
}

interface StoredToys {
  builtAt: string
  toyMaterials: Record<string, ToyMaterialClass>
}

export interface LubeIndexHead {
  builtAt: string
  gate: LubeLaunchGate
  products: number
}

export interface LastGoodDefault {
  builtAt: string
  products: LubeIndexProduct[]
}

export interface RebuildResult {
  products: number
  toys: number
  gate: LubeLaunchGate
  /** False when nothing was written: zero products, or the dev preview. */
  written: boolean
  /** Why nothing was written, when it was not. */
  skipped?: string
  /** True when the last-good default copy was rewritten. */
  lastGoodWritten: boolean
}

function devPreviewPath(): string | null {
  if (process.env['NODE_ENV'] === 'production') return null
  const p = process.env['LUBE_FACTS_FILE']
  return p && p.trim() ? p.trim() : null
}

function defaultPicks(index: LubeIndex, pins: LubePins | undefined): LubeIndexProduct[] {
  if (!index.gate.live) return []
  const r = runLubeEngine(index, { toys: [], claims: [], entry: 'direct' }, pins ? { pins } : undefined)
  if (!r.pick) return []
  return [r.pick.product, ...r.alternates.slice(0, 2).map((a) => a.product)]
}

async function buildIndex(deps: LubeIndexDeps, factsFile: string | null): Promise<{ index: LubeIndex; pins: LubePins | undefined }> {
  let nodes: AdminLubeNode[]
  let override: Map<string, LubeFacts> | undefined
  if (factsFile) {
    if (!deps.readFactsFile) throw new Error('lube index: no facts file reader')
    const raw = await deps.readFactsFile(factsFile)
    override = new Map()
    for (const [handle, f] of Object.entries(raw ?? {})) if (isLubeFacts(f)) override.set(handle, f)
    nodes = await fetchNodesByHandle(deps, [...override.keys()])
  } else {
    nodes = await pageAll<AdminLubeNode>(deps, LUBE_PAGE_QUERY, lubeTagQuery(), LUBE_PAGE_PAUSE_MS)
  }
  const products = buildLubeProducts(nodes, override)

  const toyHandles = (await pageAll<{ handle: string }>(deps, HANDLE_PAGE_QUERY, TOY_QUERY, TOY_PAGE_PAUSE_MS)).map(
    (n) => n.handle,
  )
  const analEntryHandles = [
    ...new Set(
      (await pageAll<{ handle: string }>(deps, HANDLE_PAGE_QUERY, ANAL_ENTRY_QUERY, TOY_PAGE_PAUSE_MS)).map((n) => n.handle),
    ),
  ].sort()
  const docs = await deps.fetchMaterialDocs()
  const toyMaterials = buildToyMaterials(toyHandles, docs, deps.isFirstPartyMaterialDoc)

  const pins = await deps.loadPins()
  const gate = computeLaunchGate(products, pins)
  return {
    index: { v: LUBE_INDEX_VERSION, builtAt: deps.now().toISOString(), products, toyMaterials, analEntryHandles, gate },
    pins,
  }
}

/**
 * Build the index and store it. Throws when a read fails, before anything is
 * written. Zero products writes nothing and answers `skipped`. The last-good
 * default copy is rewritten only when the new gate is live.
 */
export async function rebuildLubeIndex(overrides?: Partial<LubeIndexDeps>): Promise<RebuildResult> {
  const deps: LubeIndexDeps = { ...(await defaultDeps()), ...overrides }
  const factsFile = devPreviewPath()
  const { index, pins } = await buildIndex(deps, factsFile)
  const toys = Object.keys(index.toyMaterials).length
  const base = { products: index.products.length, toys, gate: index.gate }

  if (factsFile) {
    // Dev preview: memory only, never KV.
    memo = { index, at: Date.now(), devPreview: true }
    return { ...base, written: false, skipped: 'dev-preview', lastGoodWritten: false }
  }
  if (index.products.length === 0) {
    return { ...base, written: false, skipped: 'no-products', lastGoodWritten: false }
  }

  const { toyMaterials, ...main } = index
  const storedToys: StoredToys = { builtAt: index.builtAt, toyMaterials }
  const storedMain: StoredIndex = main
  const head: LubeIndexHead = { builtAt: index.builtAt, gate: index.gate, products: index.products.length }

  // Toys first, then the main value, then the head that announces it.
  await kvSet(LUBE_TOYS_KEY, storedToys)
  await kvSet(LUBE_INDEX_KEY, storedMain)
  await kvSet(LUBE_HEAD_KEY, head)
  primeKvMemo(LUBE_HEAD_KEY, head)

  let lastGoodWritten = false
  const picks = defaultPicks(index, pins)
  if (index.gate.live && picks.length > 0) {
    const lastGood: LastGoodDefault = { builtAt: index.builtAt, products: picks }
    await kvSet(LUBE_LAST_GOOD_KEY, lastGood)
    primeKvMemo(LUBE_LAST_GOOD_KEY, lastGood)
    lastGoodWritten = true
  }

  memo = { index, at: Date.now(), devPreview: false }
  return { ...base, written: true, lastGoodWritten }
}

// ---------------------------------------------------------------------------
// Read path: memo, then KV, then null. No Neon, no rebuild.
// ---------------------------------------------------------------------------

let memo: { index: LubeIndex | null; at: number; devPreview: boolean } | null = null
let devPreviewBuild: Promise<LubeIndex | null> | null = null

/** Test hook: forget the in-process memo. */
export function resetLubeIndexMemo(): void {
  memo = null
  devPreviewBuild = null
}

async function readFromKv(): Promise<LubeIndex | null> {
  const [main, toys] = await Promise.all([kvGet<StoredIndex>(LUBE_INDEX_KEY), kvGet<StoredToys>(LUBE_TOYS_KEY)])
  if (!main || main.v !== LUBE_INDEX_VERSION || !Array.isArray(main.products)) return null
  // Fail closed: without the toy map every carried toy would read as "not a toy".
  if (!toys || !toys.toyMaterials || typeof toys.toyMaterials !== 'object') return null
  return { ...main, toyMaterials: toys.toyMaterials }
}

export async function getLubeIndex(): Promise<LubeIndex | null> {
  const now = Date.now()

  if (devPreviewPath()) {
    if (memo?.devPreview && memo.index) return memo.index
    devPreviewBuild ??= rebuildLubeIndex()
      .then(() => memo?.index ?? null)
      .catch((err) => {
        console.warn('[lube-index] dev preview build failed:', err instanceof Error ? err.message : err)
        devPreviewBuild = null
        return null
      })
    return devPreviewBuild
  }

  if (memo) {
    const ttl = memo.index ? MEMO_TTL_MS : NEGATIVE_MEMO_TTL_MS
    if (now - memo.at < ttl) return memo.index
  }

  // A warm instance asks the small head first and keeps its copy when nothing changed.
  if (memo?.index) {
    const head = await kvGet<LubeIndexHead>(LUBE_HEAD_KEY)
    if (head && head.builtAt === memo.index.builtAt) {
      memo = { ...memo, at: now }
      return memo.index
    }
  }

  const fresh = await readFromKv()
  // A KV miss keeps serving an older copy this instance already holds.
  const index = fresh ?? memo?.index ?? null
  memo = { index, at: now, devPreview: false }
  return index
}

/**
 * The no-answer pick and its two alternates from the last build whose gate was
 * live. No expiry, so a cold or emptied index still has a pick to show.
 */
export async function getLastGoodDefault(): Promise<LubeIndexProduct[] | null> {
  const v = await kvGetMemo<LastGoodDefault>(LUBE_LAST_GOOD_KEY, SMALL_READ_MEMO_SECONDS)
  return v && Array.isArray(v.products) && v.products.length > 0 ? v.products : null
}

/**
 * Cheap enough for every PDP and cart render: the in-process memo when warm,
 * otherwise the small head key behind a five-minute L1 memo.
 */
export async function isLubePickerLive(): Promise<boolean> {
  if (devPreviewPath()) return !!(await getLubeIndex())?.gate.live
  if (memo?.index && Date.now() - memo.at < MEMO_TTL_MS) return memo.index.gate.live
  const head = await kvGetMemo<LubeIndexHead>(LUBE_HEAD_KEY, SMALL_READ_MEMO_SECONDS)
  return !!head?.gate?.live
}
