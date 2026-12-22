import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { LubeFacts } from './lube-facts'
import type { LubeIndexProduct, LubeLaunchGate } from './lube-types'

const h = vi.hoisted(() => ({
  kv: new Map<string, unknown>(),
  kvWrites: [] as string[],
  dbImported: false,
  neonCalls: 0,
  gate: { live: true, branches: ['vaginal'], condomLabeledBranches: [] } as LubeLaunchGate,
}))

vi.mock('~/lib/kv.server', () => ({
  kvGet: async (k: string) => (h.kv.has(k) ? JSON.parse(JSON.stringify(h.kv.get(k))) : null),
  kvGetMemo: async (k: string) => (h.kv.has(k) ? JSON.parse(JSON.stringify(h.kv.get(k))) : null),
  kvSet: async (k: string, v: unknown) => {
    h.kvWrites.push(k)
    h.kv.set(k, JSON.parse(JSON.stringify(v)))
  },
  primeKvMemo: () => {},
}))

// The read path must never load the database client. If anything imports it,
// the flag flips and the Neon-free assertions fail.
vi.mock('~/lib/db.server', () => {
  h.dbImported = true
  return { db: new Proxy({}, { get: () => { h.neonCalls++; throw new Error('db used') } }) }
})
vi.mock('@neondatabase/serverless', () => ({
  neon: () => () => { h.neonCalls++; throw new Error('neon used') },
}))
vi.mock('~/lib/shopify.server', () => ({
  adminGraphQL: async () => { throw new Error('network: adminGraphQL must be injected in tests') },
}))
vi.mock('~/lib/mfg-specs/sync.server', () => ({
  isFirstPartyMaterialDoc: (doc: { sourceVersion?: string; material?: string } | null) =>
    doc?.sourceVersion === 'nalpac-csv-v1' && typeof doc.material === 'string' && doc.material.trim().length > 0,
}))
vi.mock('./lube-lines', () => ({ factLine: (f: LubeFacts) => `line:${f.base?.value ?? 'unknown'}` }))
vi.mock('./lube-engine', () => ({
  TOY_STRICTNESS: ['unknown', 'soft', 'silicone', 'stone', 'hard'],
  computeLaunchGate: () => h.gate,
  runLubeEngine: (index: { products: LubeIndexProduct[] }) => {
    const [pick, ...rest] = index.products
    return {
      pick: pick ? { product: pick } : null,
      alternates: rest.slice(0, 2).map((product) => ({ product })),
    }
  },
}))

import {
  LUBE_HEAD_KEY,
  LUBE_INDEX_KEY,
  LUBE_LAST_GOOD_KEY,
  LUBE_TOYS_KEY,
  buildLubeProducts,
  buildToyMaterials,
  classifyToyMaterial,
  getLastGoodDefault,
  getLubeIndex,
  isLubePickerLive,
  rebuildLubeIndex,
  resetLubeIndexMemo,
  resolveSizes,
  type AdminLubeNode,
  type AdminVariantNode,
  type LubeIndexDeps,
  type MaterialDoc,
} from './lube-index.server'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function facts(over: Partial<LubeFacts> = {}): LubeFacts {
  return {
    v: 1,
    kind: 'lubricant',
    kindSource: 'category_tag',
    base: { value: 'water', source: 'shopify_attribute', confidence: 'high' },
    containsOil: null,
    uses: {},
    condom: { status: 'derived', source: 'rule' },
    toyCompat: null,
    flavor: null,
    scent: null,
    sensations: {},
    claims: {},
    thickness: null,
    review: [],
    hash: 'h',
    derivedAt: '2026-12-21T00:00:00Z',
    ...over,
  }
}

let vid = 0
function variant(title: string, opts: Array<[string, string]>, over: Partial<AdminVariantNode> = {}): AdminVariantNode {
  vid++
  return {
    id: `gid://shopify/ProductVariant/${vid}`,
    title,
    selectedOptions: opts.map(([name, value]) => ({ name, value })),
    price: '10.00',
    availableForSale: true,
    inventoryQuantity: 5,
    ...over,
  }
}

function node(handle: string, over: Partial<AdminLubeNode> = {}, f: LubeFacts | string | null = facts()): AdminLubeNode {
  return {
    id: `gid://shopify/Product/${handle}`,
    handle,
    title: handle,
    vendor: 'Maker',
    featuredImage: { url: `https://cdn/${handle}.png` },
    options: [{ name: 'Title' }],
    variants: { nodes: [variant('Default Title', [['Title', 'Default Title']])] },
    lubeFacts: f === null ? null : { value: typeof f === 'string' ? f : JSON.stringify(f) },
    catalogGroup: null,
    catalogOption: null,
    ...over,
  }
}

interface FakeStore {
  lubes: AdminLubeNode[]
  toys: string[]
  anal: string[]
  docs: MaterialDoc[]
  failOn?: 'lubes' | 'toys' | 'sanity'
}

function deps(store: FakeStore): Partial<LubeIndexDeps> {
  return {
    sleep: async () => {},
    now: () => new Date('2026-12-21T12:00:00Z'),
    loadPins: async () => undefined,
    isFirstPartyMaterialDoc: (doc) =>
      doc?.sourceVersion === 'nalpac-csv-v1' && typeof doc.material === 'string' && doc.material.trim().length > 0,
    fetchMaterialDocs: async () => {
      if (store.failOn === 'sanity') throw new Error('sanity down')
      return store.docs
    },
    adminGraphQL: (async (query: string, vars?: Record<string, unknown>) => {
      const q = String(vars?.['q'] ?? '')
      const cursor = (vars?.['cursor'] as string | null) ?? null
      let all: unknown[]
      if (q.includes('category_id:ma-1-4')) {
        if (store.failOn === 'toys') throw new Error('Throttled')
        all = store.toys.map((handle) => ({ handle }))
      } else if (q.includes('Douche')) {
        all = store.anal.map((handle) => ({ handle }))
      } else {
        if (store.failOn === 'lubes') throw new Error('Shopify Admin GraphQL error: 502')
        expect(query).toContain('lube_facts')
        all = store.lubes
      }
      // Two pages, to exercise the cursor loop.
      const half = Math.ceil(all.length / 2)
      const nodes = cursor === 'p2' ? all.slice(half) : all.slice(0, half)
      const hasNextPage = cursor !== 'p2' && all.length > half
      return { products: { pageInfo: { hasNextPage, endCursor: hasNextPage ? 'p2' : null }, nodes } }
    }) as LubeIndexDeps['adminGraphQL'],
  }
}

function goodStore(): FakeStore {
  return {
    lubes: [node('aqua-a'), node('aqua-b'), node('aqua-c')],
    toys: ['wand-glass', 'rabbit-old'],
    anal: ['douche-one'],
    docs: [
      { productHandle: 'wand-glass', sourceVersion: 'nalpac-csv-v1', material: 'Glass' },
      { productHandle: 'rabbit-old', sourceVersion: 'description-parse-v1', material: 'Glass' },
    ],
  }
}

beforeEach(() => {
  h.kv.clear()
  h.kvWrites.length = 0
  h.gate = { live: true, branches: ['vaginal'], condomLabeledBranches: [] }
  resetLubeIndexMemo()
  delete process.env['LUBE_FACTS_FILE']
})

// ---------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------

describe('facts parsing and exclusion', () => {
  it('leaves out excluded kinds, unparseable facts and products with no facts', () => {
    const out = buildLubeProducts([
      node('keeps'),
      node('cleaner', {}, facts({ kind: 'toy_cleaner' })),
      node('numbing', {}, facts({ kind: 'excluded', excludedReason: 'numbing_or_delay' })),
      node('garbage', {}, '{"v":1,"kind":"lubricant"'),
      node('wrong-shape', {}, JSON.stringify({ v: 1, kind: 'lubricant' })),
      node('none', {}, null),
    ])
    expect(out.map((p) => p.handle)).toEqual(['cleaner', 'keeps'])
  })

  it('computes the fact line at build time from lube-lines', () => {
    const [p] = buildLubeProducts([node('sil', {}, facts({ base: { value: 'silicone', source: 'reviewed', confidence: 'high' } }))])
    expect(p!.factLine).toBe('line:silicone')
  })
})

// ---------------------------------------------------------------------------
// Sizes
// ---------------------------------------------------------------------------

describe('sizes (design 7.5)', () => {
  it('trusts a Volume option and orders smallest first', () => {
    const r = resolveSizes(
      node('vol', {
        options: [{ name: 'Volume' }],
        variants: { nodes: ['8 oz', '1 oz', '4 oz'].map((s) => variant(s, [['Volume', s]])) },
      }),
    )
    expect(r.sizesReliable).toBe(true)
    expect(r.variants.map((v) => v.sizeLabel)).toEqual(['1 oz', '4 oz', '8 oz'])
    expect(r.variants.every((v) => v.productHandle === 'vol')).toBe(true)
  })

  it('parses sizes from variant values when the option has another name', () => {
    const r = resolveSizes(
      node('t', {
        options: [{ name: 'Title' }],
        variants: { nodes: ['120 ml', '30ml'].map((s) => variant(s, [['Title', s]])) },
      }),
    )
    expect(r.sizesReliable).toBe(true)
    expect(r.variants.map((v) => v.sizeLabel)).toEqual(['30 ml', '120 ml'])
  })

  it('never reads a Color option as size', () => {
    const r = resolveSizes(
      node('c', {
        options: [{ name: 'Color' }],
        variants: { nodes: ['4 oz', '8 oz'].map((s) => variant(s, [['Color', s]])) },
      }),
    )
    expect(r.sizesReliable).toBe(false)
    expect(r.variants).toHaveLength(1)
    expect(r.variants[0]!.sizeLabel).toBeNull()
  })

  it('offers no size choice when a Color varies alongside Volume', () => {
    const r = resolveSizes(
      node('cv', {
        options: [{ name: 'Color' }, { name: 'Volume' }],
        variants: {
          nodes: [
            variant('Clear / 4 oz', [['Color', 'Clear'], ['Volume', '4 oz']], { availableForSale: false }),
            variant('Clear / 8 oz', [['Color', 'Clear'], ['Volume', '8 oz']]),
            variant('White / 2 oz', [['Color', 'White'], ['Volume', '2 oz']]),
          ],
        },
      }),
    )
    expect(r.sizesReliable).toBe(false)
    expect(r.variants).toHaveLength(1)
    // First available variant, labeled from its Volume option only.
    expect(r.variants[0]!.sizeLabel).toBe('8 oz')
  })

  it('merges a size-split catalog_group family into one entry spanning products', () => {
    const fam = (handle: string, opt: string, stock: number) =>
      node(handle, {
        catalogGroup: { value: 'maker-aqua' },
        catalogOption: { value: opt },
        variants: { nodes: [variant('Default Title', [['Title', 'Default Title']], { inventoryQuantity: stock, price: opt === '2 oz' ? '8.00' : '14.00' })] },
      })
    const out = buildLubeProducts([fam('aqua-8oz', '8 oz', 3), fam('aqua-2oz', '2 oz', 9)])
    expect(out).toHaveLength(1)
    const p = out[0]!
    expect(p.handle).toBe('aqua-2oz') // most stock represents the family
    expect(p.sizesReliable).toBe(true)
    expect(p.variants.map((v) => [v.sizeLabel, v.productHandle])).toEqual([
      ['2 oz', 'aqua-2oz'],
      ['8 oz', 'aqua-8oz'],
    ])
    expect(p.price).toBe('8.00')
    expect(p.stock).toBe(12)
  })

  it('keeps a flavor family as separate products', () => {
    const fam = (handle: string, opt: string) =>
      node(handle, { catalogGroup: { value: 'maker-flavors' }, catalogOption: { value: opt } })
    const out = buildLubeProducts([fam('lube-cherry', 'Cherry'), fam('lube-mint', 'Mint')])
    expect(out.map((p) => p.handle)).toEqual(['lube-cherry', 'lube-mint'])
    expect(out.every((p) => !p.sizesReliable)).toBe(true)
  })

  it('does not merge a family whose members disagree on base', () => {
    const fam = (handle: string, opt: string, base: 'water' | 'silicone') =>
      node(
        handle,
        { catalogGroup: { value: 'g' }, catalogOption: { value: opt } },
        facts({ base: { value: base, source: 'reviewed', confidence: 'high' } }),
      )
    expect(buildLubeProducts([fam('a', '2 oz', 'water'), fam('b', '4 oz', 'silicone')])).toHaveLength(2)
  })
})

// ---------------------------------------------------------------------------
// Toy materials
// ---------------------------------------------------------------------------

describe('toy materials (design 6.2, acceptance test 5)', () => {
  const isFirstParty = (doc: MaterialDoc | null) =>
    doc?.sourceVersion === 'nalpac-csv-v1' && typeof doc.material === 'string' && doc.material.trim().length > 0

  it('uses a material only when the doc is first party, otherwise unknown', () => {
    const map = buildToyMaterials(
      ['first-party', 'pre-gate', 'no-material', 'no-doc'],
      [
        { productHandle: 'first-party', sourceVersion: 'nalpac-csv-v1', material: 'Glass' },
        { productHandle: 'pre-gate', sourceVersion: 'description-parse-v1', material: 'Glass' },
        { productHandle: 'no-material', sourceVersion: 'nalpac-csv-v1', material: '  ' },
      ],
      isFirstParty,
    )
    expect(map).toEqual({ 'first-party': 'hard', 'pre-gate': 'unknown', 'no-material': 'unknown', 'no-doc': 'unknown' })
  })

  it('maps the vocabulary onto classes', () => {
    expect(classifyToyMaterial('Silicone')).toBe('silicone')
    expect(classifyToyMaterial('100% Medical Grade Silicone')).toBe('silicone')
    for (const m of ['TPE', 'TPR', 'Jelly', 'PVC', 'Rubber', 'CyberSkin', 'Vinyl']) expect(classifyToyMaterial(m)).toBe('soft')
    for (const m of ['ABS Plastic', 'Glass', 'Stainless Steel', 'Steel']) expect(classifyToyMaterial(m)).toBe('hard')
    expect(classifyToyMaterial('Stone')).toBe('stone')
    expect(classifyToyMaterial('')).toBe('unknown')
    expect(classifyToyMaterial('Unobtainium')).toBe('unknown')
  })

  it('takes the stricter class for a mix, and unknown for anything unrecognized', () => {
    expect(classifyToyMaterial('Silicone, ABS Plastic')).toBe('silicone')
    expect(classifyToyMaterial('TPE / Silicone')).toBe('soft')
    expect(classifyToyMaterial('Glass and Stone')).toBe('stone')
    expect(classifyToyMaterial('Silicone with Metal')).toBe('silicone')
    expect(classifyToyMaterial('Silicone, Wood')).toBe('unknown')
  })
})

// ---------------------------------------------------------------------------
// Build and store
// ---------------------------------------------------------------------------

describe('rebuildLubeIndex', () => {
  it('pages every source, stores the index, toys, head and last-good copy', async () => {
    const r = await rebuildLubeIndex(deps(goodStore()))
    expect(r).toMatchObject({ products: 3, toys: 2, written: true, lastGoodWritten: true })

    const main = h.kv.get(LUBE_INDEX_KEY) as { products: LubeIndexProduct[]; analEntryHandles: string[]; toyMaterials?: unknown }
    expect(main.products.map((p) => p.handle)).toEqual(['aqua-a', 'aqua-b', 'aqua-c'])
    expect(main.analEntryHandles).toEqual(['douche-one'])
    expect(main.toyMaterials).toBeUndefined() // the toy map lives under its own key
    expect(h.kv.get(LUBE_TOYS_KEY)).toMatchObject({ toyMaterials: { 'wand-glass': 'hard', 'rabbit-old': 'unknown' } })
    expect((h.kv.get(LUBE_LAST_GOOD_KEY) as { products: LubeIndexProduct[] }).products.map((p) => p.handle)).toEqual([
      'aqua-a',
      'aqua-b',
      'aqua-c',
    ])
    expect(h.kv.get(LUBE_HEAD_KEY)).toMatchObject({ products: 3, gate: { live: true } })
  })

  it.each(['lubes', 'toys', 'sanity'] as const)('does not overwrite a good index when the %s read fails', async (failOn) => {
    await rebuildLubeIndex(deps(goodStore()))
    const before = JSON.stringify([...h.kv.entries()])
    h.kvWrites.length = 0
    await expect(rebuildLubeIndex(deps({ ...goodStore(), lubes: [node('other')], failOn }))).rejects.toThrow()
    expect(h.kvWrites).toEqual([])
    expect(JSON.stringify([...h.kv.entries()])).toBe(before)
  })

  it('writes nothing when the build finds zero products', async () => {
    await rebuildLubeIndex(deps(goodStore()))
    h.kvWrites.length = 0
    const r = await rebuildLubeIndex(deps({ ...goodStore(), lubes: [node('x', {}, facts({ kind: 'excluded', excludedReason: 'not_a_lube' }))] }))
    expect(r).toMatchObject({ products: 0, written: false, skipped: 'no-products' })
    expect(h.kvWrites).toEqual([])
    resetLubeIndexMemo()
    expect((await getLubeIndex())!.products).toHaveLength(3)
  })

  it('keeps the last-good copy when the new gate is not live', async () => {
    await rebuildLubeIndex(deps(goodStore()))
    h.kvWrites.length = 0
    h.gate = { live: false, branches: [], condomLabeledBranches: [] }
    const r = await rebuildLubeIndex(deps({ ...goodStore(), lubes: [node('only-one')] }))
    expect(r).toMatchObject({ written: true, lastGoodWritten: false })
    expect(h.kvWrites).not.toContain(LUBE_LAST_GOOD_KEY)
    resetLubeIndexMemo()
    expect((await getLastGoodDefault())!.map((p) => p.handle)).toEqual(['aqua-a', 'aqua-b', 'aqua-c'])
    expect(await isLubePickerLive()).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Read path
// ---------------------------------------------------------------------------

describe('read path (acceptance tests 1 and 2)', () => {
  it('returns null on an empty KV and never rebuilds, imports the database or queries Neon', async () => {
    const adminGraphQL = vi.fn()
    expect(await getLubeIndex()).toBeNull()
    expect(await getLastGoodDefault()).toBeNull()
    expect(await isLubePickerLive()).toBe(false)
    expect(adminGraphQL).not.toHaveBeenCalled()
    expect(h.kvWrites).toEqual([])
    expect(h.dbImported).toBe(false)
    expect(h.neonCalls).toBe(0)
  })

  it('joins the toy map on read and serves from the memo afterwards', async () => {
    await rebuildLubeIndex(deps(goodStore()))
    resetLubeIndexMemo()
    const idx = await getLubeIndex()
    expect(idx!.toyMaterials).toEqual({ 'wand-glass': 'hard', 'rabbit-old': 'unknown' })
    h.kv.clear()
    expect(await getLubeIndex()).toBe(idx)
    expect(await isLubePickerLive()).toBe(true)
  })

  it('fails closed when the toy map is missing', async () => {
    await rebuildLubeIndex(deps(goodStore()))
    h.kv.delete(LUBE_TOYS_KEY)
    resetLubeIndexMemo()
    expect(await getLubeIndex()).toBeNull()
  })

  it('has no static import that could reach Neon', () => {
    const src = readFileSync(join(import.meta.dirname, 'lube-index.server.ts'), 'utf8')
    const staticImports = [...src.matchAll(/^import[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1])
    expect(staticImports.sort()).toEqual(['./lube-engine', './lube-facts', './lube-lines', './lube-types', '~/lib/kv.server'])
  })

  it('never takes the dev preview path in production', async () => {
    const prev = process.env['NODE_ENV']
    process.env['NODE_ENV'] = 'production'
    process.env['LUBE_FACTS_FILE'] = '/nonexistent/facts.json'
    try {
      expect(await getLubeIndex()).toBeNull()
      const r = await rebuildLubeIndex(deps(goodStore()))
      expect(r.written).toBe(true)
      expect(r.skipped).toBeUndefined()
    } finally {
      process.env['NODE_ENV'] = prev
      delete process.env['LUBE_FACTS_FILE']
    }
  })

  it('builds once from the facts file in development and writes nothing to KV', async () => {
    process.env['LUBE_FACTS_FILE'] = '/tmp/facts.json'
    const store = goodStore()
    store.lubes = [node('from-file', {}, null)]
    const d = deps(store)
    const r = await rebuildLubeIndex({ ...d, readFactsFile: async () => ({ 'from-file': facts(), junk: { v: 2 } }) })
    expect(r).toMatchObject({ products: 1, written: false, skipped: 'dev-preview' })
    expect(h.kvWrites).toEqual([])
    expect((await getLubeIndex())!.products.map((p) => p.handle)).toEqual(['from-file'])
  })
})
