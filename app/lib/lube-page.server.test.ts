import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  kv: new Map<string, unknown>(),
  dbImported: false,
  neonCalls: 0,
}))

vi.mock('~/lib/kv.server', () => ({
  kvGet: async (k: string) => (h.kv.has(k) ? JSON.parse(JSON.stringify(h.kv.get(k))) : null),
  kvGetMemo: async (k: string) => (h.kv.has(k) ? JSON.parse(JSON.stringify(h.kv.get(k))) : null),
  kvSet: async () => {
    throw new Error('the render path never writes KV in these tests')
  },
  primeKvMemo: () => {},
  // The config cache: always a miss that runs the fetcher (no Sanity project in tests).
  cached: async (_k: string, _t: number, fn: () => Promise<unknown>) => fn(),
}))

// The render path must never load the database client (acceptance test 1).
vi.mock('~/lib/db.server', () => {
  h.dbImported = true
  return { db: new Proxy({}, { get: () => { h.neonCalls++; throw new Error('db used') } }) }
})
vi.mock('@neondatabase/serverless', () => ({
  neon: () => () => {
    h.neonCalls++
    throw new Error('neon used')
  },
}))
vi.mock('~/lib/shopify.server', () => ({
  adminGraphQL: async () => { throw new Error('no Shopify in tests') },
  getProductByHandle: async (handle: string) => (handle === 'velvet-rabbit' ? { title: 'Velvet Rabbit' } : null),
}))
vi.mock('~/lib/mfg-specs/sync.server', () => ({ isFirstPartyMaterialDoc: () => false }))

import { LUBE_INDEX_KEY, LUBE_LAST_GOOD_KEY, LUBE_TOYS_KEY, resetLubeIndexMemo } from './lube-index.server'
import { loadLubePage, openStep, questionSteps, resolveBuy, type LubePageDeps } from './lube-page.server'
import { config, index, product, shelf, variant } from '~/components/lube/lube-test-fixtures'
import { meta } from '~/routes/_layout.lube'
import type { LubeIndex, LubeIndexProduct } from './lube-types'
import { LUBE_LIST_PAGE } from './lube-types'
import { LUBE_COPY_DEFAULTS, RULE_LINES } from './lube-lines'

const BASE = 'https://xdipx.com'

// One index for the whole file, so variant ids are stable across calls.
const IX = index()

function deps(over: Partial<LubePageDeps> = {}): LubePageDeps {
  return {
    getIndex: async () => IX,
    getLastGood: async () => null,
    getConfig: async () => config(),
    getToyTitle: async (h) => (h === 'velvet-rabbit' ? 'Velvet Rabbit' : null),
    ...over,
  }
}

function storeIndexInKv(ix: LubeIndex) {
  const { toyMaterials, ...main } = ix
  h.kv.set(LUBE_INDEX_KEY, main)
  h.kv.set(LUBE_TOYS_KEY, { builtAt: ix.builtAt, toyMaterials })
}

beforeEach(() => {
  h.kv.clear()
  h.neonCalls = 0
  resetLubeIndexMemo()
  delete process.env['LUBE_FACTS_FILE']
  delete process.env['SANITY_PROJECT_ID']
})

describe('acceptance 1: zero Neon on render', () => {
  it('no module on the render path imports db.server', () => {
    const files = [
      'lube-page.server.ts',
      'lube-config.server.ts',
      'lube-index.server.ts',
      'lube-engine.ts',
      'lube-lines.ts',
      'lube-params.ts',
      '../routes/_layout.lube.tsx',
      '../routes/lube[.md].tsx',
    ]
    const importsDb = /(?:from\s+|import\s*\(\s*)['"][^'"]*db\.server['"]/
    for (const f of files) {
      const src = readFileSync(join(__dirname, f), 'utf8')
      expect(src, f).not.toMatch(importsDb)
    }
  })

  it('a full render with the real index and config modules makes no database call', async () => {
    storeIndexInKv(index())
    const live = await loadLubePage(new URL(`${BASE}/lube?for=anal&with=condoms`))
    expect(live.state).toBe('live')
    expect(live.result?.pick).toBeTruthy()

    resetLubeIndexMemo()
    h.kv.clear()
    const cold = await loadLubePage(new URL(`${BASE}/lube`))
    expect(cold.state).toBe('fallback')

    expect(h.dbImported).toBe(false)
    expect(h.neonCalls).toBe(0)
  })
})

describe('acceptance 2: an empty KV never renders an empty page', () => {
  it('with nothing in KV the page is the fallback state with the collection link', async () => {
    const d = await loadLubePage(new URL(`${BASE}/lube`))
    expect(d.state).toBe('fallback')
    expect(d.result).toBeNull()
    expect(d.noindex).toBe(true)
    expect(d.copy.h1).toBe(LUBE_COPY_DEFAULTS.h1)
  })

  it('with only the last-good copy in KV the default pick still renders', async () => {
    const lastGood = [product('aqua-glide'), product('silk-water', undefined, { brand: 'Silk Co' })]
    h.kv.set(LUBE_LAST_GOOD_KEY, { builtAt: '2026-12-20T00:00:00Z', products: lastGood })
    const d = await loadLubePage(new URL(`${BASE}/lube`))
    expect(d.state).toBe('last-good')
    expect(d.result?.pick?.product.handle).toBe('aqua-glide')
    expect(d.buy?.item.product.handle).toBe('aqua-glide')
  })

  it('a last-good pick that fails the answers is not shown; the fallback is', async () => {
    const d = await loadLubePage(
      new URL(`${BASE}/lube?for=oral`),
      deps({ getIndex: async () => null, getLastGood: async () => [product('aqua-glide')] }),
    )
    expect(d.state).toBe('fallback')
    expect(d.result).toBeNull()
  })

  it('an index or config that throws still renders', async () => {
    const d = await loadLubePage(
      new URL(`${BASE}/lube`),
      deps({
        getIndex: async () => { throw new Error('kv down') },
        getConfig: async () => { throw new Error('sanity down') },
      }),
    )
    expect(d.state).toBe('fallback')
    expect(d.copy.title).toBe(LUBE_COPY_DEFAULTS.title)
  })
})

describe('acceptance 13: answered URLs are noindex, follow with the /lube canonical', () => {
  it('the cold page is indexable and self-canonical', async () => {
    const d = await loadLubePage(new URL(`${BASE}/lube`), deps())
    expect(d.noindex).toBe(false)
    expect(d.canonical).toBe('https://xdipx.com/lube')
    const tags = meta({ data: d } as Parameters<typeof meta>[0]) ?? []
    expect(tags.some((t) => 'name' in t && t.name === 'robots')).toBe(false)
    expect(tags).toContainEqual({ tagName: 'link', rel: 'canonical', href: 'https://xdipx.com/lube' })
  })

  it('an answered page carries noindex, follow and still canonicalizes to /lube', async () => {
    for (const q of ['for=anal', 'with=condoms', 'toy=velvet-rabbit', 'feel=thick', 'step=with']) {
      const d = await loadLubePage(new URL(`${BASE}/lube?${q}`), deps())
      expect(d.noindex, q).toBe(true)
      const tags = meta({ data: d } as Parameters<typeof meta>[0]) ?? []
      expect(tags, q).toContainEqual({ name: 'robots', content: 'noindex, follow' })
      expect(tags, q).toContainEqual({ tagName: 'link', rel: 'canonical', href: 'https://xdipx.com/lube' })
    }
  })

  it('entry alone is not an answer', async () => {
    const d = await loadLubePage(new URL(`${BASE}/lube?entry=footer`), deps())
    expect(d.noindex).toBe(false)
  })
})

describe('acceptance 14: unknown parameters and entry never change the result', () => {
  it('same result and key with junk parameters and a different entry', async () => {
    const a = await loadLubePage(new URL(`${BASE}/lube?for=anal&with=condoms`), deps())
    const b = await loadLubePage(
      new URL(`${BASE}/lube?utm_source=ig&with=condoms&entry=pdp&for=anal&foo=bar&for=oral&gclid=1`),
      deps(),
    )
    expect(b.answersKey).toBe(a.answersKey)
    expect(JSON.stringify(b.result)).toBe(JSON.stringify(a.result))
    expect(b.noindex).toBe(a.noindex)
    expect(b.answers.entry).toBe('pdp')
  })
})

describe('the page model', () => {
  it('question one offers only the gate branches', async () => {
    const d = await loadLubePage(new URL(`${BASE}/lube`), deps())
    expect(d.branches).toEqual(['vaginal', 'anal', 'solo', 'shower'])
    expect(d.currentStep).toBe('for')
    expect(d.resultFirst).toBe(false)
  })

  it('cold arrival still has the default pick below the question', async () => {
    const d = await loadLubePage(new URL(`${BASE}/lube`), deps())
    // The fullest maker-labeled water-based lube with no sensation.
    expect(d.result?.pick?.product.handle).toBe('silk-water')
    expect(d.result?.pick?.product.facts.base?.value).toBe('water')
  })

  it('skip on question one puts the pick first, with question two open', async () => {
    const d = await loadLubePage(new URL(`${BASE}/lube?step=with`), deps())
    expect(d.currentStep).toBe('with')
    expect(d.answersKey).toBe('')
    expect(d.resultFirst).toBe(true)
  })

  it('massage with condoms: no pick, no alternates, an empty list, and the cause', async () => {
    const d = await loadLubePage(new URL(`${BASE}/lube?for=massage&with=condoms`), deps())
    expect(d.answers.with).toBe('condoms')
    expect(d.result?.pick).toBeNull()
    expect(d.result?.alternates).toEqual([])
    expect(d.fullList.total).toBe(0)
    expect(d.fullList.silentItems).toEqual([])
    expect(d.result?.emptyCause).toBe('with')
    expect(d.result?.rules).toEqual(['massage-external-only'])
    expect(d.nothingLabeled).toBe(false)
    expect(d.buy).toBeNull()
  })

  it('a carried toy puts the result first and names the toy', async () => {
    const d = await loadLubePage(new URL(`${BASE}/lube?toy=velvet-rabbit&entry=pdp`), deps())
    expect(d.resultFirst).toBe(true)
    expect(d.carried?.toys).toEqual([{ handle: 'velvet-rabbit', title: 'Velvet Rabbit' }])
    expect(d.carried?.material).toBe('silicone')
    // Silicone toy: no silicone lube is the pick or in the list.
    expect(d.fullList.total).toBeGreaterThan(0)
    for (const p of [...d.fullList.items, ...d.fullList.silentItems]) expect(p.base).not.toBe('silicone')
  })

  it('a handle that is not a toy is not carried', async () => {
    const d = await loadLubePage(new URL(`${BASE}/lube?toy=not-a-toy`), deps())
    expect(d.carried).toBeNull()
  })

  it('a pin from the config is used when it passes the rules, and ignored when it does not', async () => {
    const pinned = await loadLubePage(
      new URL(`${BASE}/lube?for=vaginal`),
      deps({ getConfig: async () => config({ pins: { vaginal: 'silk-water' } }) }),
    )
    expect(pinned.result?.pick?.product.handle).toBe('silk-water')

    const bad = await loadLubePage(
      new URL(`${BASE}/lube?for=vaginal&with=condoms`),
      deps({ getConfig: async () => config({ pins: { vaginal: 'coco-oil' } }) }),
    )
    expect(bad.result?.pick?.product.handle).not.toBe('coco-oil')
  })

  it('an empty result names its cause', async () => {
    const d = await loadLubePage(new URL(`${BASE}/lube?for=oral`), deps())
    expect(d.result?.pick).toBeNull()
    expect(d.result?.emptyCause).toBe('for')
    expect(d.buy).toBeNull()
  })

  it('the redirect target is the normalized URL', async () => {
    const d = await loadLubePage(new URL(`${BASE}/lube?with=condoms&for=anal&zzz=1&entry=cart`), deps())
    expect(d.url).toBe('/lube?for=anal&with=condoms&entry=cart')
  })
})

describe('sold out since the build', () => {
  function soldOutPickIndex(): LubeIndex {
    const products: LubeIndexProduct[] = shelf().map((p) =>
      p.handle === 'silk-water' ? { ...p, variants: p.variants.map((v) => ({ ...v, available: false })) } : p,
    )
    return index(products)
  }

  it('offers the first alternate when the preselected size cannot be bought', async () => {
    // The product still reads in stock (one build old) but its variants do not.
    const d = await loadLubePage(new URL(`${BASE}/lube`), deps({ getIndex: async () => soldOutPickIndex() }))
    expect(d.result?.pick?.product.handle).toBe('silk-water')
    expect(d.buy?.pickSoldOut).toBe(true)
    expect(d.buy?.item.product.handle).toBe(d.result?.alternates[0]?.product.handle)
  })

  it('resolveBuy keeps the pick when it can be bought', () => {
    expect(resolveBuy(null)).toBeNull()
    const item = { product: product('a', undefined, { variants: [variant()] }), factRows: [], makerLabeled: true, defaultVariantIndex: 0 }
    expect(resolveBuy({ pick: item, alternates: [] } as never)?.pickSoldOut).toBe(false)
  })
})

describe('steps', () => {
  const a = { toys: [], claims: [], entry: 'direct' as const }
  it('massage skips question two', () => {
    expect(questionSteps({ ...a, for: 'massage' }, ['massage'])).toEqual(['for'])
  })
  it('a toy answer with no carried toy adds the material question', () => {
    expect(questionSteps({ ...a, with: 'toy' }, ['vaginal'])).toEqual(['for', 'with', 'material'])
    expect(questionSteps({ ...a, with: 'toy', toys: ['x'] }, ['vaginal'])).toEqual(['for', 'with'])
  })
  it('no branches means question one is not asked', () => {
    expect(questionSteps(a, [])).toEqual(['with'])
    expect(openStep(a, ['with'], false)).toBe('with')
  })
})

describe('the markdown twin', () => {
  it('describes the questions and rules, names the default pick, and makes no safe claim', async () => {
    storeIndexInKv(index())
    const { loader } = await import('~/routes/lube[.md]')
    const res = await loader()
    const body = await res.text()
    expect(res.headers.get('Content-Type')).toContain('text/markdown')
    expect(body).toContain(`# ${LUBE_COPY_DEFAULTS.h1}`)
    expect(body).toContain(LUBE_COPY_DEFAULTS.questions.for.text)
    for (const line of Object.values(RULE_LINES)) expect(body).toContain(line)
    expect(body).toContain('/products/silk-water')
    expect(body).not.toMatch(/\bsafe\b|[\u2013\u2014]/i)
  })
})

describe('the capped full list', () => {
  const many = () => {
    const extra = Array.from({ length: 60 }, (_, i) =>
      product(`water-${String(i).padStart(2, '0')}`, undefined, { brand: `Brand ${i}` }),
    )
    return index([...shelf(), ...extra])
  }
  const MANY = many()

  it('the loader never returns more than the page size, and keeps the real total', async () => {
    const d = await loadLubePage(new URL(`${BASE}/lube`), deps({ getIndex: async () => MANY }))
    expect(d.fullList.total).toBeGreaterThan(LUBE_LIST_PAGE)
    expect(d.fullList.items.length + d.fullList.silentItems.length).toBeLessThanOrEqual(LUBE_LIST_PAGE)
    expect(d.fullList.shown).toBe(LUBE_LIST_PAGE)
    // The engine's full arrays never leave the loader.
    expect(d.result?.list).toEqual([])
    expect(d.result?.listMakerSilent).toEqual([])
    expect(d.fullList.moreHref).toBe(`/lube?more=${LUBE_LIST_PAGE}#lube-all`)
    expect(d.fullList.nextCount).toBe(LUBE_LIST_PAGE)
  })

  it('more adds a page, capped at the total, and is noindex but not an answer', async () => {
    const d = await loadLubePage(new URL(`${BASE}/lube?more=24`), deps({ getIndex: async () => MANY }))
    expect(d.fullList.shown).toBe(Math.min(48, d.fullList.total))
    expect(d.fullList.items.length + d.fullList.silentItems.length).toBeLessThanOrEqual(LUBE_LIST_PAGE + 24)
    expect(d.fullList.open).toBe(true)
    expect(d.noindex).toBe(true)
    expect(d.answersKey).toBe('')
    // Links on the page start from answers without more.
    expect(d.url).toBe('/lube')
    expect(d.answers.more).toBeUndefined()

    const all = await loadLubePage(new URL(`${BASE}/lube?more=960`), deps({ getIndex: async () => MANY }))
    expect(all.fullList.shown).toBe(all.fullList.total)
    expect(all.fullList.moreHref).toBeNull()
  })

  it('a list row carries only what it renders', async () => {
    const d = await loadLubePage(new URL(`${BASE}/lube`), deps())
    const row = d.fullList.items[0]!
    expect(Object.keys(row).sort()).toEqual(
      ['base', 'brand', 'factLine', 'handle', 'id', 'imageUrl', 'kind', 'price', 'priceFrom', 'title'].sort(),
    )
  })

  it('a row with several sizes at different prices reads as a from price', async () => {
    const d = await loadLubePage(new URL(`${BASE}/lube`), deps())
    const aqua = d.fullList.items.find((i) => i.handle === 'aqua-glide')
    expect(aqua?.priceFrom).toBe(true)
    expect(aqua?.price).toBe('14.95')
  })

  it('the markdown twin lists at most a page and says how many more', async () => {
    storeIndexInKv(MANY)
    const { loader } = await import('~/routes/lube[.md]')
    const body = await (await loader()).text()
    const rows = body.split('\n').filter((l) => l.startsWith('- [') && l.includes('/products/'))
    // The default pick line plus at most one page of list rows.
    expect(rows.length).toBeLessThanOrEqual(LUBE_LIST_PAGE + 1)
    expect(body).toMatch(/Plus \d+ more/)
  })
})
