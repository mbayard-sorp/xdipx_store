/**
 * Lube facts: collect, extract, reconcile, apply and remove the
 * `xdipx.lube_facts` product metafield and its derived tags.
 *
 * Design: docs/store-team/lube-picker-design.md, sections 7 and 15. The pure
 * logic lives in app/lib/lube-facts-derive.ts; this file is the Shopify I/O.
 *
 * Working files go to scripts/.tmp/lube-facts/ (gitignored).
 *
 * Usage:
 *   npx tsx scripts/lube-facts.ts collect
 *       Read-only. Pages the Admin API for the liquids-and-topicals set plus
 *       condoms, writes sources.json, catalog.json and extraction batches
 *       batches/in-NNN.json (about 40 products each).
 *
 *   (extraction, default path) a subagent reads batches/in-NNN.json and
 *       writes batches/out-NNN.json following scripts/lube-facts-extraction-prompt.md.
 *
 *   npx tsx scripts/lube-facts.ts extract --via=batch [--max-usd=10] [--apply]
 *       Optional API path. Without --apply it only prints the cost estimate.
 *       With --apply it submits one Anthropic batch, refusing when the
 *       estimate is over --max-usd, and logs tokens per request.
 *
 *   npx tsx scripts/lube-facts.ts reconcile
 *       Reads sources.json and every out-NNN.json, writes facts.json,
 *       review.json and report.md. Writes nothing to Shopify.
 *
 *   npx tsx scripts/lube-facts.ts apply [--apply] [--limit=N] [--only-handle=a,b]
 *       Dry run by default. With --apply: ensures the metafield definition,
 *       writes facts with metafieldsSet in batches of 25, then adds and
 *       removes derived tags so each product's tags match derivedTagsFor.
 *       Only tags for which isDerivedLubeTag is true are touched.
 *
 *   npx tsx scripts/lube-facts.ts remove [--apply] [--include-reviewed] [--limit=N] [--only-handle=a,b]
 *       Undo. Deletes the metafield and every derived tag from every product
 *       that has them. Dry run by default. Products whose facts hold a
 *       reviewed value are skipped unless --include-reviewed is passed.
 */
import './_load-env'
import fs from 'node:fs'
import path from 'node:path'
import { adminGraphQL } from '~/lib/shopify.server'
import { cleanDescription } from '~/lib/feed-processor.server'
import {
  LUBE_FACTS_KEY,
  LUBE_FACTS_NAMESPACE,
  PICKABLE_KINDS,
  isDerivedLubeTag,
  parseLubeFacts,
  type LubeFacts,
  type LubeReviewItem,
} from '~/lib/lube-facts'
import {
  catTagsOnly,
  derivedTagsFor,
  parseExtractionFile,
  reconcileFacts,
  verifyQuote,
  type LubeExtraction,
} from '~/lib/lube-facts-derive'

// ── Args ─────────────────────────────────────────────────────────────────────

const SUB = process.argv[2] ?? ''
const argOf = (flag: string): string | undefined => {
  const found = process.argv.find(a => a.startsWith(`${flag}=`))
  return found ? found.split('=').slice(1).join('=') : undefined
}
const APPLY = process.argv.includes('--apply')
const LIMIT = (() => {
  const raw = argOf('--limit')
  if (raw === undefined) return Infinity
  if (!/^[1-9]\d*$/.test(raw.trim())) {
    console.error(`--limit must be a positive integer, got "${raw}"`)
    process.exit(1)
  }
  return Number(raw)
})()
const INCLUDE_REVIEWED = process.argv.includes('--include-reviewed')
const ONLY = new Set((argOf('--only-handle') ?? '').split(',').map(s => s.trim()).filter(Boolean))
const DIR = path.resolve(process.cwd(), argOf('--dir') ?? 'scripts/.tmp/lube-facts')
const BATCH_DIR = path.join(DIR, 'batches')
const BATCH_SIZE = 40
const METAFIELDS_PER_BATCH = 25
const PACE_MS = 300

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/** adminGraphQL with a longer rest when its own short throttle retries run out. */
async function gql<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await adminGraphQL<T>(query, variables)
    } catch (err) {
      const e = err as Error & { retryAfterMs?: number }
      const throttled = e?.name === 'ShopifyThrottleError' || /throttl|429/i.test(e?.message ?? '')
      if (!throttled || attempt >= 6) throw err
      await sleep(Math.max(e.retryAfterMs ?? 0, 3000))
    }
  }
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T
}

function writeJson(file: string, v: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(v, null, 2))
}

// ── Shapes on disk ───────────────────────────────────────────────────────────

export interface SourceRecord {
  id: string
  handle: string
  title: string
  vendor: string
  productType: string
  status: string
  /** Only cat: tags. Nothing else about tags is kept. */
  catTags: string[]
  taxonomyCategoryId: string | null
  taxonomyName: string | null
  /** shopify.* category attributes, key to readable labels. */
  attributes: Record<string, string[]>
  /** custom.original_description after cleanDescription. Empty when none. */
  makerText: string
  makerTextSource: 'variants' | 'product' | 'none'
  /** Raw xdipx.lube_facts value already on the product, if any. */
  existingFacts: string | null
  optionNames: string[]
  inStock: boolean
  /** How the catalog profile (design section 2) classified it. For report comparison only. */
  profile: { inLiquidsSet: boolean; isLubricant: boolean; group: string; isCondom: boolean }
}

interface CatalogSummary {
  collectedAt: string
  activeProducts: number
  liquidsSet: number
  lubricantsByProfile: number
  massageByProfile: number
  cleanersByProfile: number
  condoms: number
  profileGroups: Record<string, number>
  noMakerText: number
  toys: number
  toysWithFirstPartyMaterial: number
  sanityMaterialDocs: number | null
  doucheEnemaHandles: string[]
  batches: number
}

// ── collect ──────────────────────────────────────────────────────────────────

const STAGE1 = `
  query LubeFactsStage1($cursor: String) {
    products(first: 150, after: $cursor, query: "status:active") {
      pageInfo { hasNextPage endCursor }
      nodes {
        id handle title status productType vendor tags
        category { id name }
        dial: metafield(namespace: "xdipx", key: "product_type_dial") { value }
        sub: metafield(namespace: "custom", key: "product_subtype_dial") { value }
        origTitle: metafield(namespace: "xdipx", key: "original_title") { value }
      }
    }
  }
`

interface Stage1Node {
  id: string
  handle: string
  title: string
  status: string
  productType: string
  vendor: string
  tags: string[]
  category: { id: string; name: string } | null
  dial: { value: string } | null
  sub: { value: string } | null
  origTitle: { value: string } | null
}

const STAGE2 = `
  query LubeFactsStage2($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Product {
        id
        options(first: 5) { name }
        variants(first: 50) {
          nodes {
            title availableForSale
            vod: metafield(namespace: "custom", key: "original_description") { value }
          }
        }
        pod: metafield(namespace: "custom", key: "original_description") { value }
        facts: metafield(namespace: "xdipx", key: "lube_facts") { value }
        shop: metafields(first: 50, namespace: "shopify") { nodes { key value } }
      }
    }
  }
`

interface Stage2Node {
  id: string
  options: Array<{ name: string }>
  variants: { nodes: Array<{ title: string; availableForSale: boolean; vod: { value: string } | null }> }
  pod: { value: string } | null
  facts: { value: string } | null
  shop: { nodes: Array<{ key: string; value: string }> }
}

// The catalog profile's set definition (scratch set.mjs, design section 2), kept
// here so the counts can be compared with the design's numbers.
const CORE_TYPES = new Set(['Lubricant', 'Massage Oil', 'Massage Candle', 'Arousal Gel', 'Desensitizer', 'Toy Cleaner', 'Oral Enhancer', 'Enhancer', 'Vaginal Moisturizer'])
const TAX_CORE = new Set(['Personal Lubricants', 'Massage Oil', 'Massage Creams, Lotions & Balms', 'Feminine Moisturizers & Oils'])

function profile(p: Stage1Node): { inLiquidsSet: boolean; isLubricant: boolean; group: string } {
  const dial = p.dial?.value ?? ''
  const sub = p.sub?.value ?? ''
  const type = p.productType ?? ''
  const leaf = p.category?.name ?? ''
  const untrusted = !type || type === 'Discontinued'
  const A = CORE_TYPES.has(type)
  const B = TAX_CORE.has(leaf) && ['lube', 'massage', 'enhancer', 'wellness'].includes(dial)
  const C = dial === 'lube' && /\b(lubricant|lube|glide|cleaner|cream|gel)\b/i.test(p.title)
  const D = untrusted && dial === 'enhancer' && ['oral', 'desensitizer-relaxer', 'arousal-gel', 'female-arousal', 'male-arousal'].includes(sub)
  const hard =
    ['stroker', 'pump', 'condom', 'bondage', 'wear'].includes(dial) ||
    /\b(toppers|lube shooter|lubricant applicator|drip candles?|wax play|condoms?|stroker set|massage gun|pump kit)\b/i.test(p.title)
  if (!(A || B || C || D) || hard) return { inLiquidsSet: false, isLubricant: false, group: 'none' }
  const t = `${p.title} ${p.origTitle?.value ?? ''}`.toLowerCase()
  const tags = p.tags
  const isAnal = /\banal\b|anal-?ese|\bbutt\b|booty|backdoor|back door|backyard|\bfist/i.test(t) || sub === 'anal' || tags.includes('cat:anal-lubes')
  const isNumb =
    type === 'Desensitizer' ||
    sub === 'desensitizer-relaxer' ||
    /desensiti|numb|delay|prolong|stamina|last longer|climax control|deep throat/i.test(t) ||
    (/relax/i.test(t) && /anal|throat|butt|booty/i.test(t))
  let group: string
  if (type === 'Toy Cleaner' || sub === 'toy-cleaner' || /cleaner|cleene|toy foam|toy wash|soak solution|toy wipes/i.test(t)) group = 'cleaner'
  else if (isAnal) group = 'anal'
  else if (isNumb) group = 'desensitizer'
  else if (['Massage Oil', 'Massage Candle'].includes(type) || (/massage|body oil|candle/i.test(t) && !/lubricant|lube\b/i.test(t)) || (leaf === 'Massage Oil' && type !== 'Lubricant')) group = 'massage'
  else if (['Arousal Gel', 'Enhancer'].includes(type) || ['arousal-gel', 'female-arousal', 'male-arousal'].includes(sub) || /arousal|stimulat|clitor|orgasm|tighten|libido|enhancement|nipple|girth|erection/i.test(t)) group = 'arousal'
  else if (/lubricant|\blube\b|glide|personal moisturizer|masturbation cream|stroking cream/i.test(t) || type === 'Lubricant' || dial === 'lube') group = 'lubricant'
  else if (type === 'Oral Enhancer' || sub === 'oral') group = 'other:oral'
  else group = 'other'
  return { inLiquidsSet: true, isLubricant: group === 'lubricant' || (group === 'anal' && !isNumb), group }
}

const taxLeaf = (id: string | null | undefined) => (id ?? '').split('/').pop() ?? ''
const isCondomCategory = (id: string | null | undefined) => {
  const t = taxLeaf(id)
  return t === 'hb-1-5' || t.startsWith('hb-1-5-')
}
const isToyCategory = (id: string | null | undefined) => {
  const t = taxLeaf(id)
  return t === 'ma-1-4' || t.startsWith('ma-1-4-')
}

/** Same aggregation as enricher-brief.server.ts: variant texts deduped, else the product text. */
function makerTextFor(n: Stage2Node): { text: string; source: SourceRecord['makerTextSource'] } {
  const seen = new Set<string>()
  const pieces: string[] = []
  for (const v of n.variants.nodes) {
    const value = v.vod?.value?.trim()
    if (!value) continue
    const key = value.toLowerCase().replace(/\s+/g, ' ').slice(0, 200)
    if (seen.has(key)) continue
    seen.add(key)
    pieces.push(v.title && v.title !== 'Default Title' ? `[${v.title}] ${value}` : value)
  }
  if (pieces.length > 0) return { text: cleanDescription(pieces.join('\n\n')), source: 'variants' }
  const pod = n.pod?.value?.trim()
  if (pod) return { text: cleanDescription(pod), source: 'product' }
  return { text: '', source: 'none' }
}

async function fetchStage1(): Promise<Stage1Node[]> {
  const out: Stage1Node[] = []
  let cursor: string | null = null
  for (let page = 1; ; page++) {
    const res: { products: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Stage1Node[] } } = await gql(
      STAGE1,
      { cursor },
    )
    out.push(...res.products.nodes)
    if (page % 10 === 0) console.log(`  page ${page}, ${out.length} products`)
    if (!res.products.pageInfo.hasNextPage) break
    cursor = res.products.pageInfo.endCursor
    await sleep(PACE_MS)
  }
  return out
}

async function fetchStage2(ids: string[]): Promise<Map<string, Stage2Node>> {
  const out = new Map<string, Stage2Node>()
  for (const [i, group] of chunk(ids, 6).entries()) {
    const res = await gql<{ nodes: Array<Stage2Node | null> }>(STAGE2, { ids: group })
    for (const n of res.nodes) if (n) out.set(n.id, n)
    if (i % 25 === 0) console.log(`  details ${out.size}/${ids.length}`)
    await sleep(PACE_MS)
  }
  return out
}

async function resolveMetaobjects(gids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (const group of chunk(gids, 100)) {
    const res = await gql<{ nodes: Array<{ id: string; handle: string; displayName: string } | null> }>(
      `query LubeFactsMetaobjects($ids: [ID!]!) { nodes(ids: $ids) { ... on Metaobject { id handle displayName } } }`,
      { ids: group },
    )
    for (const n of res.nodes) if (n) out.set(n.id, n.displayName || n.handle)
    await sleep(PACE_MS)
  }
  return out
}

async function firstPartyMaterialHandles(): Promise<Set<string> | null> {
  const projectId = process.env['SANITY_PROJECT_ID']
  const token = process.env['SANITY_API_TOKEN']
  if (!projectId) return null
  const { createClient } = await import('@sanity/client')
  const { isFirstPartyMaterialDoc } = await import('~/lib/mfg-specs/sync.server')
  const client = createClient({
    projectId,
    dataset: process.env['SANITY_DATASET'] ?? 'production',
    apiVersion: '2024-10-01',
    ...(token ? { token } : {}),
    useCdn: false,
  })
  const docs = await client.fetch<Array<{ productHandle?: string; sourceVersion?: string; material?: string }>>(
    `*[_type == "mfgProductSpecs" && sourceVersion == "nalpac-csv-v1" && defined(material)]{productHandle, sourceVersion, material}`,
  )
  return new Set(docs.filter(d => isFirstPartyMaterialDoc(d) && d.productHandle).map(d => d.productHandle!))
}

async function collect(): Promise<void> {
  console.log('=== COLLECT (read-only) ===')
  const all = await fetchStage1()
  console.log(`Active products: ${all.length}`)

  const toys = all.filter(p => isToyCategory(p.category?.id))
  const douche = all
    .filter(p => p.productType === 'Douche / Enema' || p.sub?.value === 'douche-enema')
    .map(p => p.handle)
    .sort()

  const candidates = all
    .map(p => ({ p, prof: profile(p), isCondom: isCondomCategory(p.category?.id) }))
    .filter(x => x.prof.inLiquidsSet || x.isCondom)
  console.log(`Candidates: ${candidates.length} (${candidates.filter(x => x.prof.inLiquidsSet).length} liquids, ${candidates.filter(x => x.isCondom).length} condoms)`)

  const details = await fetchStage2(candidates.map(x => x.p.id))

  const gids = new Set<string>()
  for (const d of details.values()) {
    for (const m of d.shop.nodes) {
      try {
        const v = JSON.parse(m.value) as unknown
        if (Array.isArray(v)) v.forEach(g => typeof g === 'string' && gids.add(g))
      } catch {
        /* not a reference list */
      }
    }
  }
  const labels = await resolveMetaobjects([...gids])

  const sources: SourceRecord[] = []
  for (const { p, prof, isCondom } of candidates) {
    const d = details.get(p.id)
    if (!d) {
      console.warn(`  no details for ${p.handle}, skipped`)
      continue
    }
    const attributes: Record<string, string[]> = {}
    for (const m of d.shop.nodes) {
      try {
        const v = JSON.parse(m.value) as unknown
        if (Array.isArray(v)) attributes[m.key] = v.map(g => labels.get(String(g)) ?? String(g))
      } catch {
        /* skip */
      }
    }
    const mt = makerTextFor(d)
    sources.push({
      id: p.id,
      handle: p.handle,
      title: p.title,
      vendor: p.vendor,
      productType: p.productType,
      status: p.status,
      catTags: catTagsOnly(p.tags),
      taxonomyCategoryId: p.category?.id ?? null,
      taxonomyName: p.category?.name ?? null,
      attributes,
      makerText: mt.text,
      makerTextSource: mt.source,
      existingFacts: d.facts?.value ?? null,
      optionNames: d.options.map(o => o.name),
      inStock: d.variants.nodes.some(v => v.availableForSale),
      profile: { ...prof, isCondom },
    })
  }
  sources.sort((a, b) => a.handle.localeCompare(b.handle))

  let firstParty: Set<string> | null = null
  try {
    firstParty = await firstPartyMaterialHandles()
  } catch (err) {
    console.warn(`  Sanity read failed: ${err instanceof Error ? err.message : String(err)}`)
  }
  const toysFirstParty = firstParty ? toys.filter(t => firstParty!.has(t.handle)).length : 0

  // Extraction batches: products with maker text only. The rest get base from
  // attributes and tags at reconcile time.
  fs.rmSync(BATCH_DIR, { recursive: true, force: true })
  const withText = sources.filter(s => s.makerText.length > 0)
  const batches = chunk(withText, BATCH_SIZE)
  batches.forEach((b, i) => {
    const name = `in-${String(i + 1).padStart(3, '0')}`
    writeJson(path.join(BATCH_DIR, `${name}.json`), {
      batch: name,
      products: b.map(s => ({ handle: s.handle, title: s.title, vendor: s.vendor, text: s.makerText })),
    })
  })

  const liquids = sources.filter(s => s.profile.inLiquidsSet)
  const groups: Record<string, number> = {}
  for (const s of liquids) groups[s.profile.group] = (groups[s.profile.group] ?? 0) + 1
  const summary: CatalogSummary = {
    collectedAt: new Date().toISOString(),
    activeProducts: all.length,
    liquidsSet: liquids.length,
    lubricantsByProfile: liquids.filter(s => s.profile.isLubricant).length,
    massageByProfile: groups['massage'] ?? 0,
    cleanersByProfile: groups['cleaner'] ?? 0,
    condoms: sources.filter(s => s.profile.isCondom).length,
    profileGroups: groups,
    noMakerText: sources.length - withText.length,
    toys: toys.length,
    toysWithFirstPartyMaterial: toysFirstParty,
    sanityMaterialDocs: firstParty ? firstParty.size : null,
    doucheEnemaHandles: douche,
    batches: batches.length,
  }
  writeJson(path.join(DIR, 'sources.json'), sources)
  writeJson(path.join(DIR, 'catalog.json'), summary)

  console.log('')
  console.log(`Liquids set: ${summary.liquidsSet} (design: 843)`)
  console.log(`  lubricants: ${summary.lubricantsByProfile} (design: 411)`)
  console.log(`  massage: ${summary.massageByProfile} (design: 117)`)
  console.log(`  cleaners: ${summary.cleanersByProfile} (design: 36)`)
  console.log(`  groups: ${JSON.stringify(groups)}`)
  console.log(`Condoms (hb-1-5): ${summary.condoms}`)
  console.log(`No maker text: ${summary.noMakerText}`)
  console.log(`Toys (ma-1-4): ${summary.toys}, first-party material: ${toysFirstParty}${firstParty ? '' : ' (Sanity not read)'}`)
  console.log(`Douche and enema handles: ${douche.length}`)
  console.log(`Batches written: ${batches.length} in ${path.relative(process.cwd(), BATCH_DIR)}`)
}

// ── extract (optional API path) ──────────────────────────────────────────────

const PROMPT_FILE = path.resolve(process.cwd(), 'scripts/lube-facts-extraction-prompt.md')
const EXTRACT_MAX_TOKENS = 1500
const EST_OUTPUT_TOKENS = 700

async function extract(): Promise<void> {
  if (argOf('--via') !== 'batch') {
    console.log('The default extraction path is file based: a subagent reads batches/in-NNN.json and writes')
    console.log('batches/out-NNN.json following scripts/lube-facts-extraction-prompt.md.')
    console.log('Pass --via=batch to use the Anthropic batch API instead.')
    return
  }
  const maxUsd = Number(argOf('--max-usd') ?? '10')
  if (!Number.isFinite(maxUsd) || maxUsd <= 0) throw new Error('--max-usd must be a positive number')
  const system = fs.readFileSync(PROMPT_FILE, 'utf8')
  const files = fs.readdirSync(BATCH_DIR).filter(f => /^in-\d{3}\.json$/.test(f)).sort()
  const items: Array<{ customId: string; batch: string; product: { handle: string; title: string; vendor: string; text: string } }> = []
  for (const f of files) {
    const b = readJson<{ batch: string; products: Array<{ handle: string; title: string; vendor: string; text: string }> }>(path.join(BATCH_DIR, f))
    for (const product of b.products) {
      if (ONLY.size > 0 && !ONLY.has(product.handle)) continue
      if (items.length >= LIMIT) break
      items.push({ customId: `p${items.length}`, batch: b.batch, product })
    }
  }
  if (items.length === 0) {
    console.log('No products to extract. Run collect first.')
    return
  }

  const { SONNET } = await import('~/lib/models.server')
  const { estimateCostUsd } = await import('~/lib/model-pricing.server')
  const userText = (p: (typeof items)[number]['product']) =>
    'This request holds one product. Return only the single JSON record for it, with no array, no wrapper and no prose.\n\n' +
    JSON.stringify(p)
  // About 4 characters per token. Rough on purpose; the cap is what matters.
  const inputTokens = items.reduce((n, it) => n + Math.ceil((system.length + userText(it.product).length) / 4), 0)
  const estUsd = estimateCostUsd({
    model: SONNET,
    source: 'batch',
    inputTokens,
    outputTokens: items.length * EST_OUTPUT_TOKENS,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
  })
  console.log(`Extraction: ${items.length} products, about ${inputTokens} input tokens, estimated $${estUsd.toFixed(2)} on ${SONNET} (batch). Cap $${maxUsd.toFixed(2)}.`)
  if (estUsd > maxUsd) {
    console.error(`Refusing: the estimate is over --max-usd=${maxUsd}. Raise the cap or narrow with --limit / --only-handle.`)
    process.exit(1)
  }
  if (!APPLY) {
    console.log('Dry run: nothing submitted. Pass --apply to submit the batch.')
    return
  }

  const { submitAndPollBatch } = await import('~/lib/batch-enrichment.server')
  const { logApiTokens } = await import('~/lib/token-log.server')
  type Requests = Parameters<typeof submitAndPollBatch>[0]
  const requests = items.map(it => ({
    custom_id: it.customId,
    params: {
      model: SONNET,
      max_tokens: EXTRACT_MAX_TOKENS,
      system,
      messages: [{ role: 'user' as const, content: userText(it.product) }],
    },
  })) as Requests
  const { batchId, responses } = await submitAndPollBatch(requests, {
    onProgress: (status, done, total) => console.log(`  ${status} ${done}/${total}`),
  })

  const byBatch = new Map<string, unknown[]>()
  let failed = 0
  for (const it of items) {
    const r = responses.get(it.customId)
    const result = r?.result as
      | { type: 'succeeded'; message: { content: Array<{ type: string; text?: string }>; usage: { input_tokens: number; output_tokens: number; cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null } } }
      | { type: string }
      | undefined
    if (!result || result.type !== 'succeeded' || !('message' in result)) {
      failed++
      console.warn(`  ${it.product.handle}: ${result?.type ?? 'missing'}`)
      continue
    }
    const msg = result.message
    await logApiTokens({
      feature: 'lube-facts',
      model: SONNET,
      source: 'batch',
      inputTokens: msg.usage.input_tokens,
      outputTokens: msg.usage.output_tokens,
      cacheCreationTokens: msg.usage.cache_creation_input_tokens ?? 0,
      cacheReadTokens: msg.usage.cache_read_input_tokens ?? 0,
      batchId,
      caller: 'scripts/lube-facts.ts extract',
      refId: it.product.handle,
    })
    const text = msg.content.map(c => c.text ?? '').join('')
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    try {
      const rec = JSON.parse(text.slice(start, end + 1)) as unknown
      const list = byBatch.get(it.batch) ?? []
      list.push(rec)
      byBatch.set(it.batch, list)
    } catch {
      failed++
      console.warn(`  ${it.product.handle}: response was not JSON`)
    }
  }
  for (const [batch, results] of byBatch) {
    writeJson(path.join(BATCH_DIR, `${batch.replace(/^in-/, 'out-')}.json`), { batch, results })
  }
  console.log(`Batch ${batchId}: wrote ${byBatch.size} out files, ${failed} products failed.`)
}

// ── reconcile ────────────────────────────────────────────────────────────────

interface ReviewRow {
  handle: string
  title: string
  kind: string
  items: LubeReviewItem[]
}

function loadExtractions(): { byHandle: Map<string, LubeExtraction>; rejected: Array<{ file: string; handle: string | null; errors: string[] }>; files: number } {
  const byHandle = new Map<string, LubeExtraction>()
  const rejected: Array<{ file: string; handle: string | null; errors: string[] }> = []
  const files = fs.existsSync(BATCH_DIR) ? fs.readdirSync(BATCH_DIR).filter(f => /^out-\d{3}\.json$/.test(f)).sort() : []
  for (const f of files) {
    let raw: unknown
    try {
      raw = readJson(path.join(BATCH_DIR, f))
    } catch (err) {
      rejected.push({ file: f, handle: null, errors: [`not JSON: ${err instanceof Error ? err.message : String(err)}`] })
      continue
    }
    const { records, rejected: bad } = parseExtractionFile(raw)
    for (const b of bad) rejected.push({ file: f, handle: b.handle, errors: b.errors })
    for (const r of records) {
      if (byHandle.has(r.handle)) rejected.push({ file: f, handle: r.handle, errors: ['duplicate handle, first record kept'] })
      else byHandle.set(r.handle, r)
    }
  }
  return { byHandle, rejected, files: files.length }
}

function reconcileAll(): void {
  const sources = readJson<SourceRecord[]>(path.join(DIR, 'sources.json'))
  const catalog = fs.existsSync(path.join(DIR, 'catalog.json')) ? readJson<CatalogSummary>(path.join(DIR, 'catalog.json')) : null
  const { byHandle, rejected, files } = loadExtractions()
  const now = new Date().toISOString()

  const facts: Record<string, LubeFacts> = {}
  const review: ReviewRow[] = []
  const missingExtraction: string[] = []
  for (const s of sources) {
    const extraction = byHandle.get(s.handle) ?? null
    if (s.makerText && !extraction) missingExtraction.push(s.handle)
    const f = reconcileFacts({
      extraction,
      makerText: s.makerText,
      title: s.title,
      attributes: s.attributes,
      catTags: s.catTags,
      productType: s.productType,
      taxonomyCategoryId: s.taxonomyCategoryId,
      existing: parseLubeFacts(s.existingFacts),
      now,
    })
    facts[s.handle] = f
    if (f.review.length > 0) review.push({ handle: s.handle, title: s.title, kind: f.kind, items: f.review })
  }
  const unknownHandles = [...byHandle.keys()].filter(h => !sources.some(s => s.handle === h))

  writeJson(path.join(DIR, 'facts.json'), facts)
  writeJson(path.join(DIR, 'review.json'), review)
  const report = buildReport({ sources, facts, review, catalog, rejected, missingExtraction, unknownHandles, outFiles: files })
  fs.writeFileSync(path.join(DIR, 'report.md'), report)
  console.log(`Reconciled ${sources.length} products from ${files} out files. Review rows: ${review.length}.`)
  console.log(`Wrote facts.json, review.json and report.md in ${path.relative(process.cwd(), DIR)}`)
}

function countBy<T>(items: readonly T[], key: (x: T) => string | string[]): Array<[string, number]> {
  const m = new Map<string, number>()
  for (const x of items) {
    const k = key(x)
    for (const v of Array.isArray(k) ? k : [k]) m.set(v, (m.get(v) ?? 0) + 1)
  }
  return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
}

function table(rows: Array<[string, number]>, head: [string, string]): string {
  if (rows.length === 0) return '_none_\n'
  return [`| ${head[0]} | ${head[1]} |`, '|---|---|', ...rows.map(([k, n]) => `| ${k} | ${n} |`)].join('\n') + '\n'
}

/** Deterministic pseudo-random sample so two runs over the same data pick the same products. */
function sample<T>(items: readonly T[], n: number, seed = 20261221): T[] {
  const arr = [...items]
  let s = seed
  for (let i = arr.length - 1; i > 0; i--) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0
    const j = s % (i + 1)
    const tmp = arr[i]!
    arr[i] = arr[j]!
    arr[j] = tmp
  }
  return arr.slice(0, n)
}

function factSources(f: LubeFacts): string[] {
  const out: string[] = []
  const add = (x: { source: string } | null | undefined) => x && out.push(x.source)
  add(f.base)
  add(f.containsOil)
  add(f.toyCompat)
  add(f.flavor)
  add(f.scent)
  add(f.thickness)
  add(f.condomMaterial)
  Object.values(f.uses).forEach(add)
  Object.values(f.sensations).forEach(add)
  Object.values(f.claims).forEach(add)
  if (f.condom.status !== 'unknown') out.push(f.condom.source)
  return out
}

function describe(handle: string, title: string, f: LubeFacts): string {
  const lines: string[] = [`### ${title}`, `\`${handle}\`, kind ${f.kind}${f.excludedReason ? ` (${f.excludedReason})` : ''}, from ${f.kindSource}`, '']
  const fact = (label: string, x: { value: unknown; source: string; quote?: string; confidence: string } | null | undefined) => {
    if (!x) return lines.push(`- ${label}: not on the label`)
    lines.push(`- ${label}: ${String(x.value)} (${x.source}, ${x.confidence})${x.quote ? ` "${x.quote}"` : ''}`)
  }
  fact('base', f.base)
  fact('contains oil', f.containsOil)
  lines.push(`- condom: ${f.condom.status} (${f.condom.source})${f.condom.quote ? ` "${f.condom.quote}"` : ''}`)
  for (const [k, x] of Object.entries(f.uses)) fact(`use ${k}`, x)
  fact('toy compatibility', f.toyCompat)
  fact('flavor', f.flavor)
  fact('scent', f.scent)
  for (const [k, x] of Object.entries(f.sensations)) fact(`sensation ${k}`, x)
  for (const [k, x] of Object.entries(f.claims)) fact(`claim ${k}`, x)
  fact('thickness', f.thickness)
  if (f.kind === 'condom') fact('condom material', f.condomMaterial)
  if (f.review.length > 0) lines.push(`- open review: ${f.review.map(r => `${r.field} (${r.reason})`).join(', ')}`)
  lines.push(`- tags: ${derivedTagsFor(f).join(', ') || 'none'}`)
  return lines.join('\n')
}

function buildReport(a: {
  sources: SourceRecord[]
  facts: Record<string, LubeFacts>
  review: ReviewRow[]
  catalog: CatalogSummary | null
  rejected: Array<{ file: string; handle: string | null; errors: string[] }>
  missingExtraction: string[]
  unknownHandles: string[]
  outFiles: number
}): string {
  const { sources, facts, review, catalog } = a
  const all = sources.map(s => ({ s, f: facts[s.handle]! }))
  const lubes = all.filter(x => x.f.kind === 'lubricant')
  const pickable = all.filter(x => PICKABLE_KINDS.includes(x.f.kind))
  const out: string[] = []
  out.push('# Lube facts dry run')
  out.push('')
  out.push(`Generated ${new Date().toISOString()}. Nothing in this report has been written to Shopify.`)
  out.push('')
  out.push('## Inputs')
  out.push('')
  out.push(`- Products: ${sources.length}. Extraction out files: ${a.outFiles}. Records with maker text but no extraction: ${a.missingExtraction.length}.`)
  out.push(`- Rejected extraction records (off-schema): ${a.rejected.length}. Extraction records for handles not in sources.json: ${a.unknownHandles.length}.`)
  if (catalog) {
    out.push(
      `- Catalog read ${catalog.collectedAt}: ${catalog.activeProducts} active products; liquids set ${catalog.liquidsSet} (design 843), lubricants by profile ${catalog.lubricantsByProfile} (design 411), massage ${catalog.massageByProfile} (design 117), cleaners ${catalog.cleanersByProfile} (design 36), condoms ${catalog.condoms}.`,
    )
  }
  out.push('')
  out.push('## Kinds')
  out.push('')
  out.push(table(countBy(all, x => (x.f.kind === 'excluded' ? `excluded: ${x.f.excludedReason}` : x.f.kind)), ['kind', 'products']))
  out.push('## Lubricants')
  out.push('')
  out.push(`${lubes.length} products have kind lubricant, ${lubes.filter(x => x.s.inStock).length} in stock.`)
  out.push('')
  out.push('Base:')
  out.push('')
  out.push(table(countBy(lubes, x => x.f.base?.value ?? 'unknown'), ['base', 'lubricants']))
  out.push('Latex condom status:')
  out.push('')
  out.push(table(countBy(lubes, x => x.f.condom.status), ['status', 'lubricants']))
  out.push('Maker-labeled uses (all pickable kinds):')
  out.push('')
  out.push(table(countBy(pickable, x => Object.keys(x.f.uses).length ? Object.keys(x.f.uses) : ['none stated']), ['use', 'products']))
  out.push('## Where facts came from')
  out.push('')
  out.push(table(countBy(all, x => factSources(x.f)), ['source', 'facts']))
  out.push(table(countBy(all, x => x.f.kindSource), ['kind source', 'products']))
  out.push('## Review list')
  out.push('')
  out.push(`${review.length} products have open review items.`)
  out.push('')
  const items = review.flatMap(r => r.items)
  out.push(table(countBy(items, i => i.reason), ['reason', 'items']))
  out.push(table(countBy(items, i => i.field), ['field', 'items']))
  out.push('## Quote check failures')
  out.push('')
  const qnf = review.flatMap(r => r.items.filter(i => i.reason === 'quote_not_found').map(i => ({ r, i })))
  out.push(`${qnf.length} maker-text readings were rejected because the quote is not in the cleaned source text.`)
  out.push('')
  for (const { r, i } of qnf.slice(0, 40)) out.push(`- \`${r.handle}\` ${i.field}: "${i.readings[0]?.quote ?? ''}"`)
  if (qnf.length > 40) out.push(`- and ${qnf.length - 40} more in review.json`)
  out.push('')
  // Acceptance test 8 over the whole output.
  let unverified = 0
  for (const { s, f } of all) {
    const check = (x: { source: string; quote?: string } | null | undefined) => {
      if (x && x.source === 'maker_text' && !(x.quote && (verifyQuote(x.quote, s.makerText) || verifyQuote(x.quote, s.title)))) unverified++
    }
    ;[f.base, f.containsOil, f.toyCompat, f.flavor, f.scent, f.thickness, f.condomMaterial].forEach(check)
    ;[...Object.values(f.uses), ...Object.values(f.sensations), ...Object.values(f.claims)].forEach(check)
    if (f.condom.source === 'maker_text') check(f.condom)
  }
  out.push(`Acceptance test 8 over this output: ${unverified} maker-text facts without a verified quote (must be 0).`)
  out.push('')

  out.push('## Launch gate inputs (design section 15)')
  out.push('')
  out.push(
    'Approximate counts for the lead to compare with the engine. The engine\'s computeLaunchGate is authoritative. "Qualifies" is in-stock, pickable, and not excluded by the obvious section 6.3 rule for that answer; "labeled" adds a maker label for latex condoms (labeled_yes, not oil).',
  )
  out.push('')
  const inStock = pickable.filter(x => x.s.inStock)
  const isSensation = (f: LubeFacts) => Object.keys(f.sensations).length > 0
  const flavoredNoUse = (f: LubeFacts) => !!f.flavor && !/unflavored/i.test(f.flavor.value) && Object.keys(f.uses).length === 0
  const branches: Array<[string, (f: LubeFacts) => boolean]> = [
    ['vaginal', f => f.kind === 'lubricant' && !isSensation(f) && !flavoredNoUse(f)],
    ['anal', f => f.kind === 'lubricant' && !isSensation(f) && !flavoredNoUse(f)],
    ['oral', f => f.kind === 'lubricant' && !!f.uses.oral],
    ['solo', f => f.kind === 'lubricant' && !isSensation(f) && !flavoredNoUse(f)],
    ['massage', f => f.kind === 'massage_oil' || f.kind === 'massage_candle' || !!f.uses.massage],
    ['shower', f => f.kind === 'lubricant' && (f.base?.value === 'silicone' || !!f.uses.shower)],
  ]
  const labeled = (f: LubeFacts) => f.condom.status === 'labeled_yes' && f.base?.value !== 'oil' && f.kind === 'lubricant'
  out.push('| answer | qualifies | of which maker-labeled for latex condoms | labeled for that use |')
  out.push('|---|---|---|---|')
  for (const [name, ok] of branches) {
    const q = inStock.filter(x => ok(x.f))
    const useKey = name === 'solo' ? null : (name as keyof LubeFacts['uses'])
    const labeledUse = useKey ? q.filter(x => x.f.uses[useKey]).length : 'n/a'
    out.push(`| ${name} | ${q.length} | ${name === 'massage' ? 'n/a' : q.filter(x => labeled(x.f)).length} | ${labeledUse} |`)
  }
  out.push('')
  const defaults = inStock.filter(x => x.f.kind === 'lubricant' && x.f.base?.value === 'water' && labeled(x.f) && !isSensation(x.f) && !flavoredNoUse(x.f))
  out.push(`Default pick candidates (in stock, water-based, maker-labeled for latex condoms, no sensation): ${defaults.length}.`)
  out.push('')
  for (const d of defaults.slice(0, 15)) out.push(`- \`${d.s.handle}\` ${d.s.title}`)
  out.push('')

  out.push('## Toys and the anal entry')
  out.push('')
  if (catalog) {
    out.push(`- Active toys (taxonomy ma-1-4): ${catalog.toys}. With a first-party material (Sanity mfgProductSpecs, nalpac-csv-v1, material set): ${catalog.toysWithFirstPartyMaterial}.`)
    out.push(`- Douche and enema products: ${catalog.doucheEnemaHandles.length}. Handle list, for review:`)
    out.push('')
    for (const h of catalog.doucheEnemaHandles) out.push(`  - \`${h}\``)
  } else {
    out.push('catalog.json missing; run collect.')
  }
  out.push('')

  if (a.rejected.length > 0) {
    out.push('## Rejected extraction records')
    out.push('')
    for (const r of a.rejected.slice(0, 40)) out.push(`- ${r.file} \`${r.handle ?? '?'}\`: ${r.errors.slice(0, 3).join('; ')}`)
    out.push('')
  }

  out.push('## Spot check: 25 random products')
  out.push('')
  for (const x of sample(all, 25)) {
    out.push(describe(x.s.handle, x.s.title, x.f))
    out.push('')
  }
  return out.join('\n')
}

// ── apply ────────────────────────────────────────────────────────────────────

const LIVE_STATE = `
  query LubeFactsLive($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Product { id handle tags facts: metafield(namespace: "xdipx", key: "lube_facts") { value } }
    }
  }
`

const DEF_QUERY = `
  query LubeFactsDef {
    metafieldDefinitions(ownerType: PRODUCT, namespace: "xdipx", key: "lube_facts", first: 1) {
      nodes { id type { name } access { storefront } }
    }
  }
`

const DEF_CREATE = `
  mutation LubeFactsDefCreate($definition: MetafieldDefinitionInput!) {
    metafieldDefinitionCreate(definition: $definition) {
      createdDefinition { id }
      userErrors { field message }
    }
  }
`

const METAFIELDS_SET = `
  mutation LubeFactsSet($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) { userErrors { field message } }
  }
`

const METAFIELDS_DELETE = `
  mutation LubeFactsDelete($metafields: [MetafieldIdentifierInput!]!) {
    metafieldsDelete(metafields: $metafields) { userErrors { field message } }
  }
`

const TAGS_ADD = `
  mutation LubeTagsAdd($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { field message } } }
`
const TAGS_REMOVE = `
  mutation LubeTagsRemove($id: ID!, $tags: [String!]!) { tagsRemove(id: $id, tags: $tags) { userErrors { field message } } }
`

type UserErrors = Array<{ field: string[] | null; message: string }>
const fmtErrors = (e: UserErrors) => e.map(x => `${(x.field ?? []).join('.')}: ${x.message}`).join('; ')

async function ensureDefinition(write: boolean): Promise<boolean> {
  const res = await gql<{ metafieldDefinitions: { nodes: Array<{ id: string; type: { name: string } }> } }>(DEF_QUERY)
  const def = res.metafieldDefinitions.nodes[0]
  if (def) {
    console.log(`Definition xdipx.lube_facts exists (${def.type.name}).`)
    return true
  }
  if (!write) {
    console.log('Definition xdipx.lube_facts is missing; --apply would create it (json, storefront readable).')
    return false
  }
  const created = await gql<{ metafieldDefinitionCreate: { createdDefinition: { id: string } | null; userErrors: UserErrors } }>(DEF_CREATE, {
    definition: {
      name: 'Lube facts',
      namespace: LUBE_FACTS_NAMESPACE,
      key: LUBE_FACTS_KEY,
      description: 'Versioned JSON facts for the lube picker (docs/store-team/lube-picker-design.md section 7). Written by scripts/lube-facts.ts.',
      type: 'json',
      ownerType: 'PRODUCT',
      access: { storefront: 'PUBLIC_READ' },
    },
  })
  if (created.metafieldDefinitionCreate.userErrors.length > 0) {
    throw new Error(`metafieldDefinitionCreate: ${fmtErrors(created.metafieldDefinitionCreate.userErrors)}`)
  }
  console.log('Created definition xdipx.lube_facts.')
  return true
}

function hasReviewed(f: LubeFacts): boolean {
  if (f.kindSource === 'reviewed' || f.condom.source === 'reviewed') return true
  const facts = [f.base, f.containsOil, f.toyCompat, f.flavor, f.scent, f.thickness, f.condomMaterial, ...Object.values(f.uses), ...Object.values(f.sensations), ...Object.values(f.claims)]
  return facts.some(x => x?.source === 'reviewed')
}

async function apply(): Promise<void> {
  console.log(APPLY ? '=== APPLY (writing xdipx.lube_facts and derived tags) ===' : '=== DRY RUN (no writes; pass --apply to write) ===')
  const sources = readJson<SourceRecord[]>(path.join(DIR, 'sources.json'))
  const facts = readJson<Record<string, LubeFacts>>(path.join(DIR, 'facts.json'))
  const idByHandle = new Map(sources.map(s => [s.handle, s.id]))
  let handles = Object.keys(facts).filter(h => idByHandle.has(h))
  if (ONLY.size > 0) handles = handles.filter(h => ONLY.has(h))
  handles = handles.slice(0, LIMIT)

  await ensureDefinition(APPLY)

  const live = new Map<string, { tags: string[]; facts: string | null }>()
  for (const group of chunk(handles.map(h => idByHandle.get(h)!), 50)) {
    const res = await gql<{ nodes: Array<{ id: string; handle: string; tags: string[]; facts: { value: string } | null } | null> }>(LIVE_STATE, { ids: group })
    for (const n of res.nodes) if (n) live.set(n.handle, { tags: n.tags, facts: n.facts?.value ?? null })
    await sleep(PACE_MS)
  }

  const writes: Array<{ handle: string; ownerId: string; value: string }> = []
  const tagPlans: Array<{ handle: string; id: string; add: string[]; remove: string[] }> = []
  const skipped: string[] = []
  for (const h of handles) {
    const f = facts[h]!
    const l = live.get(h)
    if (!l) {
      skipped.push(`${h}: not found live`)
      continue
    }
    const liveFacts = parseLubeFacts(l.facts)
    // A reviewed fact written after this run's collect must not be overwritten
    // by stale facts. Re-run collect and reconcile to fold it in (test 9).
    if (liveFacts && liveFacts.hash !== f.hash && hasReviewed(liveFacts)) {
      skipped.push(`${h}: live facts carry reviewed values newer than facts.json; re-run collect and reconcile`)
      continue
    }
    if (!liveFacts || liveFacts.hash !== f.hash) writes.push({ handle: h, ownerId: idByHandle.get(h)!, value: JSON.stringify(f) })
    const want = new Set(derivedTagsFor(f))
    const have = l.tags.filter(isDerivedLubeTag)
    const add = [...want].filter(t => !have.includes(t))
    const remove = have.filter(t => !want.has(t))
    if (add.length || remove.length) tagPlans.push({ handle: h, id: idByHandle.get(h)!, add, remove })
  }

  console.log(`Products in scope: ${handles.length}. Metafield writes: ${writes.length}. Tag changes: ${tagPlans.length}. Skipped: ${skipped.length}.`)
  for (const s of skipped) console.log(`  skip ${s}`)
  for (const t of tagPlans.slice(0, 60)) {
    console.log(`  ${t.handle}: ${t.add.length ? `+${t.add.join(' +')}` : ''}${t.remove.length ? ` -${t.remove.join(' -')}` : ''}`)
  }
  if (tagPlans.length > 60) console.log(`  and ${tagPlans.length - 60} more`)
  if (!APPLY) {
    console.log('Dry run: nothing written.')
    return
  }

  let written = 0
  let failed = 0
  for (const batch of chunk(writes, METAFIELDS_PER_BATCH)) {
    try {
      const res = await gql<{ metafieldsSet: { userErrors: UserErrors } }>(METAFIELDS_SET, {
        metafields: batch.map(w => ({ ownerId: w.ownerId, namespace: LUBE_FACTS_NAMESPACE, key: LUBE_FACTS_KEY, type: 'json', value: w.value })),
      })
      if (res.metafieldsSet.userErrors.length > 0) {
        console.error(`  batch FAILED (${batch.map(b => b.handle).join(', ')}): ${fmtErrors(res.metafieldsSet.userErrors)}`)
        failed += batch.length
      } else written += batch.length
    } catch (err) {
      console.error(`  batch threw: ${err instanceof Error ? err.message : String(err)}`)
      failed += batch.length
    }
    await sleep(PACE_MS)
  }
  console.log(`Metafields written: ${written}, failed: ${failed}.`)

  let tagOk = 0
  let tagFailed = 0
  for (const t of tagPlans) {
    try {
      if (t.add.length) {
        const r = await gql<{ tagsAdd: { userErrors: UserErrors } }>(TAGS_ADD, { id: t.id, tags: t.add })
        if (r.tagsAdd.userErrors.length) throw new Error(fmtErrors(r.tagsAdd.userErrors))
        await sleep(PACE_MS)
      }
      if (t.remove.length) {
        const r = await gql<{ tagsRemove: { userErrors: UserErrors } }>(TAGS_REMOVE, { id: t.id, tags: t.remove })
        if (r.tagsRemove.userErrors.length) throw new Error(fmtErrors(r.tagsRemove.userErrors))
        await sleep(PACE_MS)
      }
      tagOk++
    } catch (err) {
      tagFailed++
      console.error(`  tags FAILED ${t.handle}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  console.log(`Tag changes applied: ${tagOk}, failed: ${tagFailed}.`)
}

// ── remove ───────────────────────────────────────────────────────────────────

const ALL_PRODUCTS = `
  query LubeFactsAll($cursor: String) {
    products(first: 150, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes { id handle tags facts: metafield(namespace: "xdipx", key: "lube_facts") { id value } }
    }
  }
`

async function remove(): Promise<void> {
  console.log(APPLY ? '=== REMOVE (deleting xdipx.lube_facts and derived tags) ===' : '=== DRY RUN (no writes; pass --apply to remove) ===')
  const targets: Array<{ id: string; handle: string; hasFacts: boolean; reviewed: boolean; tags: string[] }> = []
  let cursor: string | null = null
  for (;;) {
    const res: {
      products: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Array<{ id: string; handle: string; tags: string[]; facts: { id: string; value: string } | null }> }
    } = await gql(ALL_PRODUCTS, { cursor })
    for (const n of res.products.nodes) {
      const tags = n.tags.filter(isDerivedLubeTag)
      const parsed = parseLubeFacts(n.facts?.value)
      if (n.facts || tags.length) targets.push({ id: n.id, handle: n.handle, hasFacts: !!n.facts, reviewed: !!parsed && hasReviewed(parsed), tags })
    }
    if (!res.products.pageInfo.hasNextPage) break
    cursor = res.products.pageInfo.endCursor
    await sleep(PACE_MS)
  }
  let scoped = ONLY.size > 0 ? targets.filter(t => ONLY.has(t.handle)) : targets
  // A person's review work is not undone by default.
  const reviewedSkipped = INCLUDE_REVIEWED ? 0 : scoped.filter(t => t.reviewed).length
  if (!INCLUDE_REVIEWED) scoped = scoped.filter(t => !t.reviewed)
  scoped = scoped.slice(0, LIMIT)
  console.log(`Products with lube facts or derived tags: ${targets.length}. In scope: ${scoped.length}.`)
  console.log(`  skipped because their facts hold a reviewed value: ${reviewedSkipped}${INCLUDE_REVIEWED ? ' (--include-reviewed passed)' : ' (pass --include-reviewed to remove them too)'}`)
  console.log(`  metafields to delete: ${scoped.filter(t => t.hasFacts).length}; products with tags to remove: ${scoped.filter(t => t.tags.length).length}`)
  if (!APPLY) {
    for (const t of scoped.slice(0, 40)) console.log(`  ${t.handle}${t.hasFacts ? ' [facts]' : ''} ${t.tags.join(' ')}`)
    console.log('Dry run: nothing removed.')
    return
  }
  let deleted = 0
  for (const batch of chunk(scoped.filter(t => t.hasFacts), METAFIELDS_PER_BATCH)) {
    const res = await gql<{ metafieldsDelete: { userErrors: UserErrors } }>(METAFIELDS_DELETE, {
      metafields: batch.map(t => ({ ownerId: t.id, namespace: LUBE_FACTS_NAMESPACE, key: LUBE_FACTS_KEY })),
    })
    if (res.metafieldsDelete.userErrors.length) console.error(`  delete batch FAILED: ${fmtErrors(res.metafieldsDelete.userErrors)}`)
    else deleted += batch.length
    await sleep(PACE_MS)
  }
  let untagged = 0
  for (const t of scoped.filter(x => x.tags.length)) {
    const r = await gql<{ tagsRemove: { userErrors: UserErrors } }>(TAGS_REMOVE, { id: t.id, tags: t.tags })
    if (r.tagsRemove.userErrors.length) console.error(`  tags FAILED ${t.handle}: ${fmtErrors(r.tagsRemove.userErrors)}`)
    else untagged++
    await sleep(PACE_MS)
  }
  console.log(`Metafields deleted: ${deleted}. Products untagged: ${untagged}.`)
}

// ── main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  switch (SUB) {
    case 'collect':
      return collect()
    case 'extract':
      return extract()
    case 'reconcile':
      return reconcileAll()
    case 'apply':
      return apply()
    case 'remove':
      return remove()
    default:
      console.log('Usage: npx tsx scripts/lube-facts.ts <collect|extract|reconcile|apply|remove> [--apply] [--limit=N] [--only-handle=a,b]')
      process.exit(1)
  }
}

main().catch(err => {
  console.error('lube-facts failed:', err)
  process.exit(1)
})
