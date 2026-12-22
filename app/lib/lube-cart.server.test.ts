import { describe, expect, it, vi } from 'vitest'

// The default deps read KV; every test injects its own, so stub the module.
vi.mock('./lube-index.server', () => ({
  getLubeIndex: vi.fn(async () => {
    throw new Error('default deps must not be used in tests')
  }),
  isLubePickerLive: vi.fn(async () => {
    throw new Error('default deps must not be used in tests')
  }),
}))

import type { Cart } from '~/types'
import type { Fact, FactSource, LubeBase, LubeFacts } from './lube-facts'
import { TOY_RULES } from './lube-engine'
import { lubeCartFromIndex, lubeCartSuggestion, type LubeCartDeps } from './lube-cart.server'
import { CART_LUBE_MORE, cartLubeReason } from './lube-lines'
import type { LubeIndex, LubeIndexProduct, ToyMaterialClass } from './lube-types'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function fact<T>(value: T, source: FactSource = 'maker_text'): Fact<T> {
  return source === 'maker_text'
    ? { value, source, quote: `quote for ${String(value)}`, confidence: 'high' }
    : { value, source, confidence: 'high' }
}

function facts(over: Partial<LubeFacts> = {}): LubeFacts {
  return {
    v: 1,
    kind: 'lubricant',
    kindSource: 'maker_text',
    base: fact<LubeBase>('water'),
    containsOil: fact(false),
    uses: {},
    condom: { status: 'unknown', source: 'rule' },
    toyCompat: null,
    flavor: null,
    scent: null,
    sensations: {},
    claims: {},
    thickness: null,
    review: [],
    hash: 'h',
    derivedAt: '2026-12-21T00:00:00.000Z',
    ...over,
  }
}

let seq = 0
function product(handle: string, f: Partial<LubeFacts> = {}, over: Partial<LubeIndexProduct> = {}): LubeIndexProduct {
  seq++
  return {
    handle,
    id: `gid://shopify/Product/${seq}`,
    title: `Title ${handle}`,
    brand: `Brand ${handle}`,
    imageUrl: `https://cdn.example/${handle}.jpg`,
    price: '12.00',
    inStock: true,
    stock: 10,
    variants: [
      { id: `gid://shopify/ProductVariant/${seq}`, sizeLabel: '4 oz', price: '12.00', available: true, productHandle: handle },
    ],
    sizesReliable: false,
    facts: facts(f),
    factLine: '',
    ...over,
  }
}

// Silicone lube with the deepest stock, so it would rank first wherever the rules allow it.
const SILICONE = product('silky-silicone', { base: fact<LubeBase>('silicone') }, { stock: 500 })
const HYBRID = product('half-and-half', { base: fact<LubeBase>('hybrid') }, { stock: 400 })
const WATER = product('plain-water', { base: fact<LubeBase>('water') }, { stock: 50 })
const CLEANER = product('toy-wash', { kind: 'toy_cleaner', base: null })

function index(products: LubeIndexProduct[], toyMaterials: Record<string, ToyMaterialClass>, live = true): LubeIndex {
  return {
    v: 1,
    builtAt: '2026-12-21T00:00:00.000Z',
    products,
    toyMaterials,
    analEntryHandles: [],
    gate: { live, branches: [], condomLabeledBranches: [] },
  }
}

const TOYS: Record<string, ToyMaterialClass> = {
  'silicone-wand': 'silicone',
  'jelly-dildo': 'soft',
  'glass-wand': 'hard',
  'mystery-toy': 'unknown',
  'stone-egg': 'stone',
}

const IDX = index([SILICONE, HYBRID, WATER, CLEANER], TOYS)

function cart(handles: string[]): Cart {
  return {
    id: 'gid://shopify/Cart/1',
    checkoutUrl: 'https://checkout.example/1',
    totalQuantity: handles.length,
    lines: handles.map((h, i) => ({
      id: `line-${i}`,
      quantity: 1,
      merchandise: {
        id: `gid://shopify/ProductVariant/cart-${i}`,
        title: 'Default Title',
        product: { id: `gid://shopify/Product/cart-${i}`, title: h, handle: h, images: [] },
        price: { amount: '30.00', currencyCode: 'USD' },
      },
    })),
    cost: {
      subtotalAmount: { amount: '30.00', currencyCode: 'USD' },
      totalAmount: { amount: '30.00', currencyCode: 'USD' },
    },
  }
}

function deps(idx: LubeIndex | null, live = true): LubeCartDeps & { getIndex: ReturnType<typeof vi.fn> } {
  return { isLive: vi.fn(async () => live), getIndex: vi.fn(async () => idx) }
}

const pinned = (...handles: string[]) => handles.map((handle) => ({ handle }))

const lubeBase = (handle: string): LubeBase | undefined =>
  [SILICONE, HYBRID, WATER].find((p) => p.handle === handle)?.facts.base?.value

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('lubeCartFromIndex', () => {
  it('a toy and no lube gives a pick that passes the rules for that toy', () => {
    const out = lubeCartFromIndex(IDX, ['glass-wand'], [])
    expect(out.pick).not.toBeNull()
    const base = lubeBase(out.pick!.handle)!
    expect(TOY_RULES.hard[base]).toBe('yes')
    expect(out.pick!.reason).toBe(cartLubeReason('toy-hard', 1))
    expect(out.pick!.more).toEqual({ href: '/lube?toy=glass-wand&entry=cart', label: CART_LUBE_MORE })
    expect(out.pick!.variantAvailableForSale).toBe(true)
    expect(out.pick!.hasMultipleVariants).toBe(false)
    expect(out.pick!.variantId).toMatch(/^gid:\/\/shopify\/ProductVariant\//)
  })

  it.each(['silicone-wand', 'mystery-toy', 'jelly-dildo'])('a %s never gets a silicone or hybrid lube', (toy) => {
    const out = lubeCartFromIndex(IDX, [toy], pinned('silky-silicone', 'half-and-half', 'plain-water'))
    expect(out.pick?.handle).toBe('plain-water')
    expect(out.upsells.map((u) => u.handle)).not.toContain('silky-silicone')
    expect(out.upsells.map((u) => u.handle)).not.toContain('half-and-half')
  })

  it('the unknown-material reason names the rule that applied', () => {
    const out = lubeCartFromIndex(IDX, ['mystery-toy'], [])
    expect(out.pick!.reason).toBe(cartLubeReason('toy-unknown', 1))
  })

  it('several toys apply the strictest material and carry every toy to the picker', () => {
    const out = lubeCartFromIndex(IDX, ['glass-wand', 'silicone-wand'], [])
    expect(out.pick?.handle).toBe('plain-water')
    expect(out.pick!.reason).toBe(cartLubeReason('toy-silicone', 2))
    expect(out.pick!.more.href).toBe('/lube?toy=glass-wand&toy=silicone-wand&entry=cart')
  })

  it('a cart that already holds a lube gets no lube suggestion', () => {
    const out = lubeCartFromIndex(IDX, ['glass-wand', 'plain-water'], pinned('toy-wash'))
    expect(out.pick).toBeNull()
    expect(out.upsells).toEqual(pinned('toy-wash'))
  })

  it('a lube in a size-split variant handle counts as a lube in the cart', () => {
    const family = product('family-lube', {}, {
      variants: [
        { id: 'gid://shopify/ProductVariant/f1', sizeLabel: '2 oz', price: '8.00', available: true, productHandle: 'family-lube' },
        { id: 'gid://shopify/ProductVariant/f2', sizeLabel: '8 oz', price: '18.00', available: true, productHandle: 'family-lube-8oz' },
      ],
    })
    const out = lubeCartFromIndex(index([WATER, family], TOYS), ['glass-wand', 'family-lube-8oz'], [])
    expect(out.pick).toBeNull()
  })

  it('a cart with no toy changes nothing', () => {
    const ups = pinned('silky-silicone', 'toy-wash')
    const out = lubeCartFromIndex(IDX, ['some-candle'], ups)
    expect(out).toEqual({ pick: null, upsells: ups })
  })

  it('non-lube pinned accessories are kept and a pinned copy of the pick is not repeated', () => {
    const out = lubeCartFromIndex(IDX, ['jelly-dildo'], pinned('toy-wash', 'plain-water', 'random-thing'))
    expect(out.pick?.handle).toBe('plain-water')
    expect(out.upsells.map((u) => u.handle)).toEqual(['toy-wash', 'random-thing'])
  })

  it('no pick when nothing passes the rules, and failing pinned lubes are still dropped', () => {
    const out = lubeCartFromIndex(index([SILICONE, HYBRID], TOYS), ['silicone-wand'], pinned('silky-silicone', 'toy-wash'))
    expect(out.pick).toBeNull()
    expect(out.upsells.map((u) => u.handle)).toEqual(['toy-wash'])
  })
})

describe('lubeCartSuggestion', () => {
  it('picker not live means no change and no index read', async () => {
    const d = deps(IDX, false)
    const ups = pinned('silky-silicone')
    const out = await lubeCartSuggestion(cart(['silicone-wand']), ups, d)
    expect(out).toEqual({ pick: null, upsells: ups })
    expect(d.getIndex).not.toHaveBeenCalled()
  })

  it('index unavailable means no change and no error', async () => {
    const ups = pinned('silky-silicone')
    await expect(lubeCartSuggestion(cart(['silicone-wand']), ups, deps(null))).resolves.toEqual({ pick: null, upsells: ups })
  })

  it('a throwing dependency means no change and no error', async () => {
    const ups = pinned('silky-silicone')
    const d: LubeCartDeps = {
      isLive: async () => true,
      getIndex: async () => {
        throw new Error('kv down')
      },
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(lubeCartSuggestion(cart(['silicone-wand']), ups, d)).resolves.toEqual({ pick: null, upsells: ups })
    warn.mockRestore()
  })

  it('an index whose own gate is closed changes nothing', async () => {
    const ups = pinned('silky-silicone')
    const out = await lubeCartSuggestion(cart(['silicone-wand']), ups, deps(index([WATER, SILICONE], TOYS, false)))
    expect(out).toEqual({ pick: null, upsells: ups })
  })

  it('an empty cart reads nothing', async () => {
    const d = deps(IDX)
    const out = await lubeCartSuggestion(null, [], d)
    expect(out).toEqual({ pick: null, upsells: [] })
    expect(d.isLive).not.toHaveBeenCalled()
  })

  it('live picker and a toy in the cart gives the engine pick', async () => {
    const out = await lubeCartSuggestion(cart(['mystery-toy']), pinned('half-and-half'), deps(IDX))
    expect(out.pick?.handle).toBe('plain-water')
    expect(out.upsells).toEqual([])
  })
})
