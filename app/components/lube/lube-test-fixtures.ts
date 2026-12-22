/**
 * Test fixtures for the lube picker page tests. Not imported by app code.
 */
import type { Fact, LubeFacts } from '~/lib/lube-facts'
import type { LubeIndex, LubeIndexProduct, LubeVariant } from '~/lib/lube-types'
import { factLine } from '~/lib/lube-lines'
import type { LubePickerConfig } from '~/lib/lube-config.server'
import { mergeLubeConfig } from '~/lib/lube-config.server'

export function mf<T>(value: T): Fact<T> {
  return { value, source: 'maker_text', quote: 'from the label', confidence: 'high' }
}

export function facts(over: Partial<LubeFacts> = {}): LubeFacts {
  return {
    v: 1,
    kind: 'lubricant',
    kindSource: 'maker_text',
    base: mf('water'),
    containsOil: mf(false),
    uses: {},
    condom: { status: 'labeled_yes', source: 'maker_text', quote: 'latex condom compatible' },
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

let n = 0
export function variant(over: Partial<LubeVariant> = {}): LubeVariant {
  n++
  return {
    id: `gid://shopify/ProductVariant/${n}`,
    sizeLabel: null,
    price: '14.95',
    available: true,
    productHandle: 'x',
    ...over,
  }
}

export function product(handle: string, f: LubeFacts = facts(), over: Partial<LubeIndexProduct> = {}): LubeIndexProduct {
  const variants = over.variants ?? [variant({ productHandle: handle })]
  return {
    handle,
    id: `gid://shopify/Product/${handle}`,
    title: handle
      .split('-')
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' '),
    brand: 'Maker',
    imageUrl: `https://cdn.shopify.com/s/files/${handle}.png`,
    price: '14.95',
    inStock: true,
    stock: 10,
    variants,
    sizesReliable: false,
    facts: f,
    factLine: factLine(f),
    ...over,
  }
}

/** A small, realistic shelf: water labeled for condoms, silicone, a thick anal lube, an oil, a cleaner, a condom. */
export function shelf(): LubeIndexProduct[] {
  return [
    product('aqua-glide', facts({ uses: { vaginal: mf(true) } }), {
      sizesReliable: true,
      variants: [
        variant({ sizeLabel: '2 oz', price: '9.95', productHandle: 'aqua-glide' }),
        variant({ sizeLabel: '4 oz', price: '14.95', productHandle: 'aqua-glide' }),
        variant({ sizeLabel: '8 oz', price: '22.95', productHandle: 'aqua-glide' }),
      ],
      stock: 40,
    }),
    product('silk-water', facts({ uses: { vaginal: mf(true) }, thickness: mf('light') }), { brand: 'Silk Co', stock: 12 }),
    product('plain-water', facts({ condom: { status: 'derived', source: 'rule' } }), { brand: 'Plain', stock: 8 }),
    product('velvet-silicone', facts({ base: mf('silicone'), uses: { anal: mf(true) }, thickness: mf('thick') }), { brand: 'Velvet' }),
    product('slick-silicone', facts({ base: mf('silicone') }), { brand: 'Slick' }),
    product('thick-water', facts({ thickness: mf('thick'), uses: { anal: mf(true) } }), { brand: 'Dense' }),
    product('coco-oil', facts({ base: mf('oil'), containsOil: mf(true), condom: { status: 'labeled_no', source: 'maker_text', quote: 'not for latex' } }), {
      brand: 'Coco',
    }),
    product('toy-wash', facts({ kind: 'toy_cleaner', base: null, condom: { status: 'unknown', source: 'rule' } }), { brand: 'Clean' }),
    product('latex-condoms', facts({ kind: 'condom', base: null, condom: { status: 'unknown', source: 'rule' }, condomMaterial: mf('latex') }), {
      brand: 'Rubber',
    }),
  ]
}

export function index(products: LubeIndexProduct[] = shelf(), over: Partial<LubeIndex> = {}): LubeIndex {
  return {
    v: 1,
    builtAt: '2026-12-21T10:00:00Z',
    products,
    toyMaterials: { 'velvet-rabbit': 'silicone', 'mystery-toy': 'unknown' },
    analEntryHandles: [],
    gate: {
      live: true,
      branches: ['vaginal', 'anal', 'solo', 'shower'],
      condomLabeledBranches: ['vaginal', 'anal', 'solo', 'shower'],
    },
    ...over,
  }
}

export function config(over?: Parameters<typeof mergeLubeConfig>[0]): LubePickerConfig {
  return mergeLubeConfig(over ?? null)
}
