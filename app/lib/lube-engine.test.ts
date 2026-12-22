import { describe, expect, it } from 'vitest'
import {
  CONDOM_RULES,
  computeLaunchGate,
  defaultVariantIndex,
  LUBE_FACT_LINE_KEYS,
  LUBE_PAIRING_REASON_KEYS,
  OPEN_NEED_ANSWERS,
  qualifiesAsDefault,
  runLubeEngine,
  strictestToyMaterial,
  TOY_RULES,
  type LubePins,
} from './lube-engine'
import {
  LUBE_BASES,
  type CondomStatus,
  type Fact,
  type FactSource,
  type LubeBase,
  type LubeFacts,
} from './lube-facts'
import {
  FOR_ANSWERS,
  type LubeAnswers,
  type LubeIndex,
  type LubeIndexProduct,
  type LubeResult,
  type ToyMaterialClass,
} from './lube-types'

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

const labeledCondom = { status: 'labeled_yes' as const, source: 'maker_text' as const, quote: 'latex compatible' }

let seq = 0
function product(handle: string, f: Partial<LubeFacts> = {}, over: Partial<LubeIndexProduct> = {}): LubeIndexProduct {
  seq++
  return {
    handle,
    id: `gid://shopify/Product/${seq}`,
    title: handle,
    brand: over.brand ?? `Brand ${handle}`,
    imageUrl: null,
    price: '10.00',
    inStock: true,
    stock: 10,
    variants: [{ id: `gid://shopify/ProductVariant/${seq}`, sizeLabel: '4 oz', price: '10.00', available: true, productHandle: handle }],
    sizesReliable: false,
    facts: facts(f),
    factLine: '',
    ...over,
  }
}

function index(products: LubeIndexProduct[], toyMaterials: Record<string, ToyMaterialClass> = {}): LubeIndex {
  return {
    v: 1,
    builtAt: '2026-12-21T00:00:00.000Z',
    products,
    toyMaterials,
    analEntryHandles: [],
    gate: { live: true, branches: [...FOR_ANSWERS], condomLabeledBranches: [] },
  }
}

type LooseAnswers = { [K in keyof LubeAnswers]?: LubeAnswers[K] | undefined }

/** Answers with undefined keys dropped, so a loop can pass "not answered" as undefined. */
function answers(over: LooseAnswers = {}): LubeAnswers {
  const out: LubeAnswers = { toys: [], claims: [], entry: 'direct' }
  for (const [k, v] of Object.entries(over)) if (v !== undefined) (out as unknown as Record<string, unknown>)[k] = v
  return out
}

/** Every product handle the result shows anywhere a lube can appear. */
function shown(r: LubeResult): string[] {
  return [
    ...(r.pick ? [r.pick.product.handle] : []),
    ...r.alternates.map((x) => x.product.handle),
    ...r.list.map((x) => x.product.handle),
    ...r.listMakerSilent.map((x) => x.product.handle),
  ]
}

function shownProducts(r: LubeResult): LubeIndexProduct[] {
  return [
    ...(r.pick ? [r.pick.product] : []),
    ...r.alternates.map((x) => x.product),
    ...r.list.map((x) => x.product),
    ...r.listMakerSilent.map((x) => x.product),
  ]
}

/** A mixed catalog that exercises every rule. */
function catalog(): LubeIndexProduct[] {
  return [
    product('water-labeled', { condom: labeledCondom, uses: { vaginal: fact(true), anal: fact(true) } }),
    product('water-labeled-2', { condom: labeledCondom, thickness: fact('thick') }, { brand: 'Other' }),
    product('water-derived', { condom: { status: 'derived', source: 'rule' } }),
    product('silicone-labeled', { base: fact('silicone'), condom: labeledCondom, thickness: fact('thick') }),
    product('silicone-derived', { base: fact('silicone'), condom: { status: 'derived', source: 'rule' } }),
    product('hybrid-labeled', { base: fact('hybrid'), condom: labeledCondom }),
    product('hybrid-silent', { base: fact('hybrid') }),
    product('oil-lube', { base: fact('oil'), containsOil: fact(true) }),
    product('water-with-oil', { containsOil: fact(true), condom: labeledCondom }),
    product('massage-oil', { kind: 'massage_oil', base: fact('oil'), containsOil: fact(true) }),
    product('massage-candle', { kind: 'massage_candle', base: null, containsOil: null }),
    product('warming-water', { condom: labeledCondom, sensations: { warming: fact(true) } }),
    product('flavored-oral', { flavor: fact('cherry'), uses: { oral: fact(true) }, condom: labeledCondom }),
    product('cleaner', { kind: 'toy_cleaner' }),
    product('latex-condoms', { kind: 'condom', condomMaterial: fact('latex') }),
  ]
}

// ---------------------------------------------------------------------------
// Rule table 6.1, every cell
// ---------------------------------------------------------------------------

describe('rule table 6.1: condoms', () => {
  const statuses: CondomStatus[] = ['labeled_yes', 'labeled_no', 'derived', 'unknown']
  const expected: Record<LubeBase, Record<CondomStatus, 'pick' | 'list' | 'never'>> = {
    water: { labeled_yes: 'pick', derived: 'list', labeled_no: 'never', unknown: 'never' },
    silicone: { labeled_yes: 'pick', derived: 'list', labeled_no: 'never', unknown: 'never' },
    hybrid: { labeled_yes: 'pick', derived: 'never', labeled_no: 'never', unknown: 'never' },
    oil: { labeled_yes: 'never', derived: 'never', labeled_no: 'never', unknown: 'never' },
  }

  it('the table in the engine matches the design', () => {
    expect(CONDOM_RULES).toEqual(expected)
  })

  for (const base of LUBE_BASES) {
    for (const status of statuses) {
      for (const withA of ['condoms', 'both'] as const) {
        const verdict = expected[base][status]
        it(`${base} with condom status ${status}, with ${withA}: ${verdict}`, () => {
          const condom =
            status === 'labeled_yes' || status === 'labeled_no'
              ? { status, source: 'maker_text' as const, quote: 'label' }
              : { status, source: 'rule' as const }
          // Hard material keeps the toy rule out of the way for "both".
          const p = product('x', {
            base: fact(base),
            containsOil: fact(base === 'oil'),
            condom,
            toyCompat: fact<'yes' | 'no'>('yes'),
          })
          const r = runLubeEngine(index([p]), answers({ with: withA, material: withA === 'both' ? 'hard' : undefined }))
          if (verdict === 'pick') {
            expect(r.pick?.product.handle).toBe('x')
            expect(r.listMakerSilent).toHaveLength(0)
          } else if (verdict === 'list') {
            expect(r.pick).toBeNull()
            expect(r.alternates).toHaveLength(0)
            expect(r.list).toHaveLength(0)
            expect(r.listMakerSilent.map((x) => x.product.handle)).toEqual(['x'])
            expect(r.rules).toContain('condoms-derived')
          } else {
            expect(shown(r)).toEqual([])
          }
        })
      }
    }
  }

  it('any oil in the ingredients is never shown, even when labeled for condoms', () => {
    const p = product('x', { containsOil: fact(true), condom: labeledCondom })
    expect(shown(runLubeEngine(index([p]), answers({ with: 'condoms' })))).toEqual([])
  })

  it('massage oils and candles are never shown with condoms', () => {
    const r = runLubeEngine(index(catalog()), answers({ with: 'condoms' }))
    expect(shown(r)).not.toContain('massage-oil')
    expect(shown(r)).not.toContain('massage-candle')
  })

  it('a base not on the label is never shown with condoms', () => {
    const p = product('x', { base: null, condom: labeledCondom })
    expect(shown(runLubeEngine(index([p]), answers({ with: 'condoms' })))).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Rule table 6.2, every cell
// ---------------------------------------------------------------------------

describe('rule table 6.2: toys', () => {
  type V = 'yes' | 'no' | 'labeled'
  const expected: Record<ToyMaterialClass, Record<LubeBase, V>> = {
    silicone: { water: 'yes', silicone: 'no', hybrid: 'no', oil: 'labeled' },
    soft: { water: 'yes', silicone: 'no', hybrid: 'no', oil: 'no' },
    hard: { water: 'yes', silicone: 'yes', hybrid: 'yes', oil: 'yes' },
    stone: { water: 'yes', silicone: 'labeled', hybrid: 'labeled', oil: 'labeled' },
    unknown: { water: 'yes', silicone: 'no', hybrid: 'no', oil: 'no' },
  }

  it('the table in the engine matches the design', () => {
    expect(TOY_RULES).toEqual(expected)
  })

  const materials: ToyMaterialClass[] = ['silicone', 'soft', 'hard', 'stone', 'unknown']
  for (const material of materials) {
    for (const base of LUBE_BASES) {
      for (const makerLabelsToy of [false, true]) {
        const v = expected[material][base]
        const allowed = v === 'yes' || (v === 'labeled' && makerLabelsToy)
        it(`${material} toy, ${base} lube, maker ${makerLabelsToy ? 'labels' : 'is silent on'} toys: ${allowed ? 'shown' : 'left out'}`, () => {
          const p = product('x', {
            base: fact(base),
            containsOil: fact(base === 'oil'),
            toyCompat: makerLabelsToy ? fact<'yes' | 'no'>('yes') : null,
          })
          const r = runLubeEngine(index([p], { toy: material }), answers({ toys: ['toy'] }))
          expect(r.toyMaterial).toBe(material)
          expect(r.rules).toContain(`toy-${material}`)
          expect(shown(r).includes('x')).toBe(allowed)
        })
      }
    }
  }

  it('a maker label against toys always leaves the product out', () => {
    const p = product('x', { toyCompat: fact<'yes' | 'no'>('no') })
    expect(shown(runLubeEngine(index([p], { toy: 'hard' }), answers({ toys: ['toy'] })))).toEqual([])
  })

  it('the customer material answer maps silicone, soft, hard and unsure', () => {
    const p = product('x', { base: fact('silicone') })
    const run = (material: LubeAnswers['material']) =>
      runLubeEngine(index([p]), answers({ with: 'toy', material }))
    expect(run('silicone').toyMaterial).toBe('silicone')
    expect(run('soft').toyMaterial).toBe('soft')
    expect(run('hard').toyMaterial).toBe('hard')
    expect(run('hard').pick?.product.handle).toBe('x')
    expect(run('unsure').toyMaterial).toBe('unknown')
    expect(run(undefined).toyMaterial).toBe('unknown')
  })
})

describe('strictestToyMaterial', () => {
  const map: Record<string, ToyMaterialClass> = { a: 'hard', b: 'stone', c: 'silicone', d: 'soft', e: 'unknown' }
  it('ignores handles that are not toys', () => {
    expect(strictestToyMaterial(['nope'], map)).toBeNull()
    expect(strictestToyMaterial([], map)).toBeNull()
    expect(strictestToyMaterial(['nope', 'a'], map)).toBe('hard')
  })
  it('takes the most restrictive material', () => {
    expect(strictestToyMaterial(['a', 'b'], map)).toBe('stone')
    expect(strictestToyMaterial(['a', 'b', 'c'], map)).toBe('silicone')
    expect(strictestToyMaterial(['c', 'd'], map)).toBe('soft')
    expect(strictestToyMaterial(['d', 'e', 'a'], map)).toBe('unknown')
  })
  it('does not read inherited keys', () => {
    expect(strictestToyMaterial(['constructor', 'toString'], map)).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Acceptance tests (design section 20)
// ---------------------------------------------------------------------------

describe('acceptance test 3: no oil, massage oil or candle with condoms', () => {
  for (const forA of [undefined, ...FOR_ANSWERS]) {
    for (const withA of ['condoms', 'both'] as const) {
      it(`for ${forA ?? 'nothing'}, with ${withA}`, () => {
        const r = runLubeEngine(index(catalog(), { toy: 'hard' }), answers({ for: forA, with: withA, material: 'hard' }))
        if (forA === 'massage') {
          expect(r.pick).toBeNull()
          expect(r.alternates).toEqual([])
          expect(r.list).toEqual([])
          expect(r.listMakerSilent).toEqual([])
          expect(r.emptyCause).toBe('with')
          expect(r.rules).toEqual(['massage-external-only'])
        }
        for (const p of shownProducts(r)) {
          expect(p.facts.base?.value).not.toBe('oil')
          expect(p.facts.containsOil?.value).not.toBe(true)
          expect(['massage_oil', 'massage_candle']).not.toContain(p.facts.kind)
        }
      })
    }
  }
})

describe('acceptance test 4: no silicone or hybrid for silicone, soft or unknown toys', () => {
  for (const material of ['silicone', 'soft', 'unknown'] as const) {
    for (const forA of [undefined, ...FOR_ANSWERS.filter((f) => f !== 'massage')]) {
      it(`${material} toy, for ${forA ?? 'nothing'}`, () => {
        const r = runLubeEngine(index(catalog(), { toy: material }), answers({ for: forA, toys: ['toy'] }))
        for (const p of shownProducts(r)) expect(['silicone', 'hybrid']).not.toContain(p.facts.base?.value)
      })
    }
    it(`${material} answered by the customer`, () => {
      const m = material === 'unknown' ? 'unsure' : material
      const r = runLubeEngine(index(catalog()), answers({ with: 'toy', material: m }))
      for (const p of shownProducts(r)) expect(['silicone', 'hybrid']).not.toContain(p.facts.base?.value)
    })
  }
})

describe('acceptance test 5: a toy material from before the first-party gate is unknown', () => {
  it('admits water-based only and says the material is not on file', () => {
    const r = runLubeEngine(index(catalog(), { 'old-dildo': 'unknown' }), answers({ toys: ['old-dildo'] }))
    expect(r.toyMaterial).toBe('unknown')
    expect(r.toyMaterialUnknown).toBe(true)
    expect(r.rules).toContain('toy-unknown')
    expect(shownProducts(r).length).toBeGreaterThan(0)
    for (const p of shownProducts(r)) expect(p.facts.base?.value).toBe('water')
  })

  it('an unknown toy in the bag makes the whole bag unknown', () => {
    const r = runLubeEngine(index(catalog(), { glass: 'hard', old: 'unknown' }), answers({ toys: ['glass', 'old'] }))
    expect(r.toyMaterial).toBe('unknown')
    for (const p of shownProducts(r)) expect(p.facts.base?.value).toBe('water')
  })

  it('a customer who says "not sure" is unknown but not flagged as missing on file', () => {
    const r = runLubeEngine(index(catalog()), answers({ with: 'toy', material: 'unsure' }))
    expect(r.toyMaterial).toBe('unknown')
    expect(r.toyMaterialUnknown).toBe(false)
  })
})

describe('acceptance test 6: the no-answer default passes the strictest rules', () => {
  it('is water-based, labeled for latex condoms, with no sensation effect', () => {
    // Ranked ahead by completeness, but each fails one condition.
    const products = [
      product('warming', { condom: labeledCondom, sensations: { warming: fact(true) }, thickness: fact('thick'), scent: fact('none') }, { stock: 999 }),
      product('silicone', { base: fact('silicone'), condom: labeledCondom, thickness: fact('thick') }, { stock: 999 }),
      product('derived', { condom: { status: 'derived', source: 'rule' }, thickness: fact('thick') }, { stock: 999 }),
      product('good', { condom: labeledCondom }, { stock: 1 }),
    ]
    const r = runLubeEngine(index(products), answers())
    expect(r.pick?.product.handle).toBe('good')
    const pf = r.pick!.product.facts
    expect(pf.base?.value).toBe('water')
    expect(pf.condom.status).toBe('labeled_yes')
    expect(Object.keys(pf.sensations)).toHaveLength(0)
    expect(qualifiesAsDefault(r.pick!.product)).toBe(true)
  })

  it('has no pick when nothing qualifies', () => {
    const r = runLubeEngine(index([product('derived', { condom: { status: 'derived', source: 'rule' } })]), answers())
    expect(r.pick).toBeNull()
    expect(r.emptyCause).toBeUndefined()
  })

  it('skips a default pin that does not qualify and picks the best that does', () => {
    const pins: LubePins = { default: 'silicone-labeled' }
    const r = runLubeEngine(index(catalog()), answers(), { pins })
    expect(r.pick?.product.handle).not.toBe('silicone-labeled')
    expect(qualifiesAsDefault(r.pick!.product)).toBe(true)
  })

  it('uses a default pin that qualifies', () => {
    const r = runLubeEngine(index(catalog()), answers(), { pins: { default: 'water-labeled-2' } })
    expect(r.pick?.product.handle).toBe('water-labeled-2')
  })
})

describe('acceptance test 7: a pinned pick that fails a hard exclusion is not shown', () => {
  it('an oil pin under condoms is not the pick', () => {
    const r = runLubeEngine(index(catalog()), answers({ for: 'vaginal', with: 'condoms' }), {
      pins: { vaginal: 'oil-lube' },
    })
    expect(r.pick?.product.handle).not.toBe('oil-lube')
    expect(shown(r)).not.toContain('oil-lube')
  })

  it('a silicone pin under a silicone toy is not the pick', () => {
    const r = runLubeEngine(index(catalog(), { t: 'silicone' }), answers({ for: 'anal', toys: ['t'] }), {
      pins: { anal: 'silicone-labeled' },
    })
    expect(r.pick?.product.handle).not.toBe('silicone-labeled')
  })

  it('a maker-silent pin under condoms is not the pick', () => {
    const r = runLubeEngine(index(catalog()), answers({ for: 'vaginal', with: 'condoms' }), {
      pins: { vaginal: 'water-derived' },
    })
    expect(r.pick?.product.handle).not.toBe('water-derived')
  })

  it('an out-of-stock pin is not the pick', () => {
    const products = [...catalog(), product('gone', { condom: labeledCondom }, { inStock: false, stock: 0 })]
    const r = runLubeEngine(index(products), answers({ for: 'solo' }), { pins: { solo: 'gone' } })
    expect(r.pick?.product.handle).not.toBe('gone')
  })

  it('a pin that passes is the pick', () => {
    const r = runLubeEngine(index(catalog()), answers({ for: 'shower' }), { pins: { shower: 'water-labeled-2' } })
    expect(r.pick?.product.handle).toBe('water-labeled-2')
  })
})

describe('acceptance test 10: a product with no kind never appears', () => {
  it('invalid, excluded and non-pickable facts stay out', () => {
    const broken = product('broken', { condom: labeledCondom })
    ;(broken as unknown as { facts: unknown }).facts = { v: 1, kind: 'lubricant' } // fails isLubeFacts
    const noKind = product('no-kind', { condom: labeledCondom })
    ;(noKind.facts as unknown as { kind: unknown }).kind = undefined
    const excluded = product('excluded', { kind: 'excluded', excludedReason: 'arousal_gel', condom: labeledCondom })
    const products = [broken, noKind, excluded, ...catalog()]
    for (const forA of [undefined, ...FOR_ANSWERS]) {
      const r = runLubeEngine(index(products), answers({ for: forA }))
      for (const h of shown(r)) expect(['broken', 'no-kind', 'excluded', 'cleaner', 'latex-condoms']).not.toContain(h)
      for (const p of r.pairings) expect(['broken', 'no-kind', 'excluded']).not.toContain(p.handle)
    }
  })

  it('an index of only broken products gives no pick and no gate', () => {
    const p = product('broken')
    ;(p as unknown as { facts: unknown }).facts = null
    expect(runLubeEngine(index([p]), answers()).pick).toBeNull()
    expect(computeLaunchGate([p]).live).toBe(false)
  })
})

describe('acceptance test 15: pairings', () => {
  const extras = () => [
    product('cleaner-gone', { kind: 'toy_cleaner' }, { inStock: false, stock: 0 }),
    product('numbing', { kind: 'excluded', excludedReason: 'numbing_or_delay' }),
    product('poly-condoms', { kind: 'condom', condomMaterial: fact('polyisoprene') }, { stock: 999 }),
  ]

  it('at most three, never a second lube, never out of stock, never an excluded kind', () => {
    const products = [...catalog(), ...extras()]
    for (const forA of [undefined, ...FOR_ANSWERS]) {
      for (const withA of [undefined, 'toy', 'condoms', 'both', 'neither'] as const) {
        const r = runLubeEngine(index(products), answers({ for: forA, with: withA, material: 'hard' }))
        expect(r.pairings.length).toBeLessThanOrEqual(3)
        for (const p of r.pairings) {
          expect(['toy_cleaner', 'condom']).toContain(p.kind)
          expect(p.handle).not.toBe('cleaner-gone')
          expect(p.handle).not.toBe('numbing')
          expect(p.handle).not.toBe('poly-condoms')
          expect(p.variantId).not.toBe('')
        }
        const slots = r.pairings.map((p) => p.slot)
        expect(new Set(slots).size).toBe(slots.length)
      }
    }
  })

  it('a cleaner only when a toy is in play, and never on massage', () => {
    const products = [...catalog(), ...extras()]
    expect(runLubeEngine(index(products), answers({ for: 'vaginal' })).pairings).toEqual([])
    const withToy = runLubeEngine(index(products), answers({ for: 'vaginal', with: 'toy', material: 'silicone' }))
    expect(withToy.pairings.map((p) => [p.slot, p.handle, p.reasonKey])).toEqual([['cleaner', 'cleaner', 'cleaner-toy']])
    const carried = runLubeEngine(index(products, { t: 'hard' }), answers({ toys: ['t'] }))
    expect(carried.pairings.map((p) => p.slot)).toEqual(['cleaner'])
    const massage = runLubeEngine(index(products, { t: 'hard' }), answers({ for: 'massage', with: 'toy', toys: ['t'] }))
    expect(massage.pairings).toEqual([])
  })

  it('latex condoms only when the customer said condoms and the pick passes 6.1', () => {
    const products = [...catalog(), ...extras()]
    const r = runLubeEngine(index(products), answers({ for: 'vaginal', with: 'both', material: 'hard' }))
    expect(r.pairings.map((p) => [p.slot, p.handle, p.reasonKey])).toEqual([
      ['cleaner', 'cleaner', 'cleaner-toy'],
      ['condoms', 'latex-condoms', 'condoms-latex'],
    ])
    expect(runLubeEngine(index(products), answers({ for: 'vaginal', with: 'neither' })).pairings).toEqual([])
  })

  it('no pairings without a pick', () => {
    const r = runLubeEngine(index([product('cleaner', { kind: 'toy_cleaner' })]), answers({ with: 'toy' }))
    expect(r.pick).toBeNull()
    expect(r.pairings).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// By use, 6.3
// ---------------------------------------------------------------------------

describe('by use', () => {
  it('vaginal and solo put water-based first with silicone as an alternate', () => {
    for (const forA of ['vaginal', 'solo'] as const) {
      const r = runLubeEngine(index(catalog()), answers({ for: forA }))
      expect(r.pick?.product.facts.base?.value).toBe('water')
      expect(r.alternates.map((a) => a.product.facts.base?.value)).toContain('water')
      expect(r.list.some((x) => x.product.facts.base?.value === 'silicone')).toBe(true)
    }
  })

  it('anal puts thick silicone or hybrid first and leaves sensation out', () => {
    const r = runLubeEngine(index(catalog()), answers({ for: 'anal' }))
    expect(r.pick?.product.handle).toBe('silicone-labeled')
    expect(shown(r)).not.toContain('warming-water')
    expect(r.rules).toContain('anal-no-sensation')
  })

  it('anal falls back to thick water-based under a silicone toy', () => {
    const r = runLubeEngine(index(catalog(), { t: 'silicone' }), answers({ for: 'anal', toys: ['t'] }))
    expect(r.pick?.product.handle).toBe('water-labeled-2')
  })

  it('anal shows sensation products when asked', () => {
    const r = runLubeEngine(index(catalog()), answers({ for: 'anal', sensation: 'warming' }))
    expect(r.pick?.product.handle).toBe('warming-water')
  })

  it('oral shows only maker-labeled oral products', () => {
    const r = runLubeEngine(index(catalog()), answers({ for: 'oral' }))
    expect(shown(r)).toEqual(['flavored-oral', 'flavored-oral'])
    expect(r.rules).toContain('oral-labeled-only')
  })

  it('a flavored product with no stated use is not offered for vaginal or anal', () => {
    const p = product('flavor-only', { flavor: fact('mint'), condom: labeledCondom })
    expect(shown(runLubeEngine(index([p]), answers({ for: 'vaginal' })))).toEqual([])
    expect(shown(runLubeEngine(index([p]), answers({ for: 'anal' })))).toEqual([])
    expect(runLubeEngine(index([p]), answers({ for: 'solo' })).pick?.product.handle).toBe('flavor-only')
  })

  it('massage shows only oils and candles and ignores a toy', () => {
    const r = runLubeEngine(index(catalog()), answers({ for: 'massage', with: 'toy' }))
    expect(new Set(shown(r))).toEqual(new Set(['massage-oil', 'massage-candle']))
    expect(r.pick?.product.handle).toBe('massage-oil')
    expect(r.rules).toEqual(['massage-external-only'])
    expect(r.pick?.factRows[0]).toMatchObject({ lineKey: 'use.external' })
  })

  it('massage oils never appear off the massage branch', () => {
    for (const forA of [undefined, ...FOR_ANSWERS.filter((f) => f !== 'massage')]) {
      const r = runLubeEngine(index(catalog()), answers({ for: forA }))
      expect(shown(r)).not.toContain('massage-oil')
      expect(shown(r)).not.toContain('massage-candle')
    }
  })

  it('shower puts silicone first and shows the slip note', () => {
    const r = runLubeEngine(index(catalog()), answers({ for: 'shower' }))
    expect(r.pick?.product.facts.base?.value).toBe('silicone')
    expect(r.showShowerNote).toBe(true)
    expect(r.rules).toContain('shower-silicone-first')
  })

  it('sensation products are never the pick unless asked', () => {
    const only = [product('warm', { condom: labeledCondom, sensations: { warming: fact(true) } })]
    for (const forA of ['vaginal', 'solo', 'shower'] as const) {
      const r = runLubeEngine(index(only), answers({ for: forA }))
      expect(r.pick).toBeNull()
      expect(r.list.map((x) => x.product.handle)).toEqual(['warm'])
    }
    expect(runLubeEngine(index(only), answers({ for: 'solo', sensation: 'warming' })).pick?.product.handle).toBe('warm')
  })

  it('a need answer keeps maker-labeled claims only, drops sensation and shows the clinician line', () => {
    const products = [
      product('plain', { claims: { glycerin_free: fact(true) } }),
      product('plain-warm', { claims: { glycerin_free: fact(true) }, sensations: { warming: fact(true) } }),
      product('no-claim'),
      product('conceive', { claims: { conception: fact(true) } }),
    ]
    const sensitive = runLubeEngine(index(products), answers({ for: 'vaginal', need: 'sensitive' }))
    expect(shown(sensitive)).toEqual(['plain', 'plain'])
    expect(sensitive.showClinicianLine).toBe(true)
    expect(sensitive.rules).toContain('need-labeled-only')
    expect(runLubeEngine(index(products), answers({ for: 'vaginal' })).showClinicianLine).toBe(false)
  })

  it('a rule-derived claim does not count as labeled', () => {
    const p = product('x', { claims: { glycerin_free: fact<true>(true, 'rule') } })
    expect(shown(runLubeEngine(index([p]), answers({ need: 'sensitive' })))).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Ranking, alternates, determinism
// ---------------------------------------------------------------------------

describe('ranking', () => {
  it('maker-labeled ranks ahead of rule-derived under a toy', () => {
    const products = [
      product('rule', { thickness: fact('thick'), flavor: fact('unflavored') }, { stock: 999 }),
      product('labeled', { toyCompat: fact<'yes' | 'no'>('yes') }, { stock: 1 }),
    ]
    const r = runLubeEngine(index(products, { t: 'silicone' }), answers({ toys: ['t'] }))
    expect(r.pick?.product.handle).toBe('labeled')
    expect(r.pick?.makerLabeled).toBe(true)
    expect(r.list[1]?.makerLabeled).toBe(false)
  })

  it('completeness, then stock depth, then handle break ties; price never does', () => {
    const products = [
      product('b', {}, { stock: 5, price: '1.00' }),
      product('a', {}, { stock: 5, price: '99.00' }),
      product('c', {}, { stock: 50, price: '99.00' }),
      product('d', { thickness: fact('light') }, { stock: 1 }),
    ]
    const r = runLubeEngine(index(products), answers({ for: 'solo' }))
    expect(r.list.map((x) => x.product.handle)).toEqual(['d', 'c', 'a', 'b'])
  })

  it('is independent of input order', () => {
    const forward = runLubeEngine(index(catalog()), answers({ for: 'vaginal', with: 'condoms' }))
    const reversed = runLubeEngine(index([...catalog()].reverse()), answers({ for: 'vaginal', with: 'condoms' }))
    expect(shown(reversed)).toEqual(shown(forward))
  })

  it('alternates differ from the pick in base or brand, at most two', () => {
    const products = [
      product('p1', {}, { brand: 'Same', stock: 100 }),
      product('p2', {}, { brand: 'Same', stock: 90 }),
      product('p3', { base: fact('silicone') }, { brand: 'Same', stock: 80 }),
      product('p4', {}, { brand: 'Other', stock: 70 }),
      product('p5', {}, { brand: 'Third', stock: 60 }),
    ]
    const r = runLubeEngine(index(products), answers({ for: 'solo' }))
    expect(r.pick?.product.handle).toBe('p1')
    expect(r.alternates.map((a) => a.product.handle)).toEqual(['p4', 'p5'])
    expect(r.list[0]?.product.handle).toBe('p1')
  })

  it('out-of-stock products never appear', () => {
    const p = product('gone', { condom: labeledCondom }, { inStock: false, stock: 0 })
    expect(shown(runLubeEngine(index([p, ...catalog()]), answers()))).not.toContain('gone')
  })
})

// ---------------------------------------------------------------------------
// Empty cause
// ---------------------------------------------------------------------------

describe('emptyCause', () => {
  it('names the least fundamental answer whose removal frees a pick', () => {
    const r = runLubeEngine(index(catalog()), answers({ for: 'vaginal', brand: 'Nobody', feel: 'thick' }))
    expect(r.pick).toBeNull()
    expect(r.emptyCause).toBe('brand')
  })

  it('names "with" when only maker-silent products fit condoms', () => {
    const products = [product('derived', { condom: { status: 'derived', source: 'rule' } })]
    const r = runLubeEngine(index(products), answers({ for: 'solo', with: 'condoms' }))
    expect(r.pick).toBeNull()
    expect(r.listMakerSilent).toHaveLength(1)
    expect(r.emptyCause).toBe('with')
  })

  it('names "need" when no product carries the claim', () => {
    const r = runLubeEngine(index(catalog()), answers({ for: 'vaginal', need: 'conceive' }))
    expect(r.emptyCause).toBe('need')
  })

  it('is absent when there is a pick', () => {
    expect(runLubeEngine(index(catalog()), answers({ for: 'vaginal' })).emptyCause).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// Fact rows, sizes, refinements
// ---------------------------------------------------------------------------

describe('factRows', () => {
  it('caps at three, condoms first, then toys, keys only', () => {
    const r = runLubeEngine(index(catalog()), answers({ for: 'vaginal', with: 'both', material: 'silicone' }))
    const rows = r.pick!.factRows
    expect(rows.length).toBeLessThanOrEqual(3)
    expect(rows.map((x) => x.label)).toEqual(['condoms', 'toys', 'use'])
    expect(rows[0]).toMatchObject({ tone: 'stated', lineKey: 'condoms.labeled-latex' })
    expect(rows[1]).toMatchObject({ tone: 'rule', lineKey: 'toys.rule', vars: { base: 'water', material: 'silicone' } })
    expect(rows[2]).toMatchObject({ tone: 'stated', lineKey: 'use.labeled', vars: { use: 'vaginal' } })
  })

  it('maker-silent condom rows name the base and the rule', () => {
    const r = runLubeEngine(index(catalog()), answers({ with: 'condoms' }))
    const row = r.listMakerSilent.find((x) => x.product.handle === 'water-derived')!.factRows[0]
    expect(row).toEqual({ label: 'condoms', tone: 'rule', lineKey: 'condoms.derived', vars: { base: 'water' } })
  })

  it('oral leads with flavor, and unknown facts are unknown rows', () => {
    const r = runLubeEngine(index(catalog()), answers({ for: 'oral' }))
    expect(r.pick!.factRows[0]).toMatchObject({ label: 'flavor', lineKey: 'flavor.stated', vars: { flavor: 'cherry' } })
    const plain = runLubeEngine(index([product('x')]), answers({ for: 'vaginal' }))
    expect(plain.pick!.factRows.map((x) => x.lineKey)).toEqual(['use.unknown', 'base.stated', 'flavor.unknown'])
  })

  it('emits only known line keys', () => {
    const keys = new Set<string>(LUBE_FACT_LINE_KEYS)
    const products = [...catalog(), product('x', { base: null }), product('c', { claims: { vegan: fact(true) } })]
    for (const forA of [undefined, ...FOR_ANSWERS]) {
      for (const withA of [undefined, 'toy', 'condoms', 'both'] as const) {
        for (const extra of [{}, { need: 'sensitive' as const }, { claims: ['vegan' as const] }, { flavored: true }]) {
          const r = runLubeEngine(index(products), answers({ for: forA, with: withA, material: 'hard', ...extra }))
          for (const x of [...r.list, ...r.listMakerSilent]) for (const row of x.factRows) expect(keys).toContain(row.lineKey)
          for (const p of r.pairings) expect(LUBE_PAIRING_REASON_KEYS as readonly string[]).toContain(p.reasonKey)
        }
      }
    }
  })
})

describe('defaultVariantIndex', () => {
  const v = (available: boolean, i: number) => ({ id: `v${i}`, sizeLabel: `${i} oz`, price: '1', available, productHandle: 'x' })
  it('takes the second smallest available size when sizes are reliable', () => {
    expect(defaultVariantIndex(product('x', {}, { sizesReliable: true, variants: [v(true, 1), v(true, 2), v(true, 3)] }))).toBe(1)
    expect(defaultVariantIndex(product('x', {}, { sizesReliable: true, variants: [v(true, 1), v(false, 2), v(true, 3)] }))).toBe(2)
  })
  it('takes the first available otherwise', () => {
    expect(defaultVariantIndex(product('x', {}, { sizesReliable: false, variants: [v(false, 1), v(true, 2), v(true, 3)] }))).toBe(1)
    expect(defaultVariantIndex(product('x', {}, { sizesReliable: true, variants: [v(false, 1), v(true, 2)] }))).toBe(1)
  })
})

describe('refinements', () => {
  it('offers a chip only when at least three in-stock eligible products carry the fact', () => {
    const products = [
      product('a', { thickness: fact('thick'), claims: { vegan: fact(true) } }, { brand: 'B' }),
      product('b', { thickness: fact('thick'), claims: { vegan: fact(true) } }, { brand: 'B' }),
      product('c', { thickness: fact('thick') }, { brand: 'B' }),
      product('d', { thickness: fact('light'), claims: { vegan: fact(true) } }, { inStock: false }),
      product('e', { sensations: { warming: fact(true) } }),
    ]
    const r = runLubeEngine(index(products), answers({ for: 'solo' }))
    expect(r.refinements.feel).toEqual(['thick'])
    expect(r.refinements.claims).toEqual([])
    expect(r.refinements.brands).toEqual(['B'])
    expect(r.refinements.bases).toEqual(['water'])
    expect(r.refinements.sensations).toEqual([])
    expect(r.refinements.flavored).toBe(false)
  })

  it('chips do not vanish once the refinement is applied', () => {
    const products = ['a', 'b', 'c'].map((h) => product(h, { thickness: fact('thick') }))
    products.push(product('l', { thickness: fact('light') }))
    const r = runLubeEngine(index(products), answers({ for: 'solo', feel: 'light' }))
    expect(r.refinements.feel).toEqual(['thick'])
    expect(r.list.map((x) => x.product.handle)).toEqual(['l'])
  })
})

describe('no-answer alternates', () => {
  it('leave out flavored and sensation products when for is unanswered; the list keeps them', () => {
    const products = [
      product('plain', { condom: labeledCondom, containsOil: fact(false) }),
      product('cherry', { flavor: fact('cherry') }),
      product('warm', { sensations: { warming: fact(true) } }),
      product('other', {}, { brand: 'Other' }),
    ]
    const r = runLubeEngine(index(products), answers())
    expect(r.pick?.product.handle).toBe('plain')
    expect(r.alternates.map((a) => a.product.handle)).toEqual(['other'])
    expect(r.list.map((x) => x.product.handle)).toEqual(expect.arrayContaining(['cherry', 'warm']))
  })

  it('a flavored alternate is fine once for is answered or flavor is asked for', () => {
    const products = [
      product('plain', { condom: labeledCondom, containsOil: fact(false), uses: { oral: fact(true) } }),
      product('cherry', { flavor: fact('cherry'), uses: { oral: fact(true) } }),
    ]
    const r = runLubeEngine(index(products), answers({ for: 'oral' }))
    const shown = [r.pick, ...r.alternates].map((x) => x?.product.handle).sort()
    expect(shown).toEqual(['cherry', 'plain'])
  })
})

describe('need refinements', () => {
  it('offers an open need chip only when three in-stock products stay eligible with it', () => {
    const plain = { claims: { glycerin_free: fact(true) } } as Partial<LubeFacts>
    const products = [
      product('a', plain),
      product('b', plain),
      product('c', plain),
      product('d', plain, { inStock: false }),
      product('e', { ...plain, sensations: { warming: fact(true) } }),
      product('f', { claims: { conception: fact(true) } }),
      product('g', { claims: { conception: fact(true) } }),
      product('h', { claims: { conception: fact(true) } }),
    ]
    const r = runLubeEngine(index(products), answers({ for: 'solo' }))
    expect(r.refinements.needs).toEqual(['sensitive', 'dryness'])
    // Conceive is closed this release, however many products carry the claim.
    expect(r.refinements.needs).not.toContain('conceive')
  })

  it('offers no need chip below the threshold, and keeps the chips once a need is answered', () => {
    const plain = { claims: { fragrance_free: fact(true) } } as Partial<LubeFacts>
    const two = [product('a', plain), product('b', plain), product('c')]
    expect(runLubeEngine(index(two), answers({ for: 'solo' })).refinements.needs).toEqual([])
    const three = [...two, product('d', plain)]
    expect(runLubeEngine(index(three), answers({ for: 'solo', need: 'dryness' })).refinements.needs).toEqual(['sensitive', 'dryness'])
  })
})

// ---------------------------------------------------------------------------
// Launch gate (section 15)
// ---------------------------------------------------------------------------

describe('computeLaunchGate', () => {
  it('is not live without a qualifying default', () => {
    const g = computeLaunchGate([product('d', { condom: { status: 'derived', source: 'rule' } })])
    expect(g.live).toBe(false)
  })

  it('is live with a qualifying default, and opens branches with three eligible products', () => {
    const products = [
      product('w1', { condom: labeledCondom, uses: { oral: fact(true) } }),
      product('w2', { condom: labeledCondom }),
      product('s1', { base: fact('silicone') }),
      product('m1', { kind: 'massage_oil', base: fact('oil') }),
    ]
    const g = computeLaunchGate(products)
    expect(g.live).toBe(true)
    expect(g.branches).toEqual(['vaginal', 'anal', 'solo', 'shower'])
    expect(g.condomLabeledBranches).toEqual(['vaginal', 'anal', 'oral', 'solo', 'shower'])
  })

  it('counts only in-stock products', () => {
    const products = [
      product('w1', { condom: labeledCondom }),
      product('w2', { condom: labeledCondom }),
      product('w3', { condom: labeledCondom }, { inStock: false }),
    ]
    const g = computeLaunchGate(products)
    expect(g.branches).toEqual([])
  })

  it('leaves a branch out of condomLabeledBranches when only maker-silent products fit', () => {
    const products = [
      product('w1', { condom: { status: 'derived', source: 'rule' } }),
      product('o1', { condom: { status: 'derived', source: 'rule' }, uses: { oral: fact(true) } }),
      product('o2', { condom: labeledCondom, uses: { oral: fact(true) } }),
    ]
    const g = computeLaunchGate(products)
    expect(g.condomLabeledBranches).toEqual(['vaginal', 'anal', 'oral', 'solo', 'shower'])
    const g2 = computeLaunchGate(products.slice(0, 2))
    expect(g2.condomLabeledBranches).toEqual([])
    expect(g2.live).toBe(false)
  })

  it('a qualifying pin makes it live; a failing pin does not block a qualifying product', () => {
    const products = [product('w1', { condom: labeledCondom }), product('s1', { base: fact('silicone'), condom: labeledCondom })]
    expect(computeLaunchGate(products, { default: 's1' }).live).toBe(true)
    expect(computeLaunchGate(products.slice(1), { default: 's1' }).live).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Accuracy review, 2026-12-21
// ---------------------------------------------------------------------------

describe('accuracy review', () => {
  it('item 1: a lubricant with no known base never appears, for any answer', () => {
    const products = [...catalog(), product('no-base', { base: null, condom: labeledCondom, uses: { anal: fact(true), vaginal: fact(true) } })]
    for (const forA of [undefined, ...FOR_ANSWERS]) {
      for (const withA of [undefined, 'toy', 'condoms', 'both', 'neither'] as const) {
        const r = runLubeEngine(index(products), answers({ for: forA, with: withA, material: 'hard' }), {
          pins: { default: 'no-base', ...(forA ? { [forA]: 'no-base' } : {}) },
        })
        expect(shown(r)).not.toContain('no-base')
      }
    }
    // Massage candles with no base are unaffected.
    expect(shown(runLubeEngine(index(products), answers({ for: 'massage' })))).toContain('massage-candle')
  })

  it('item 2: flavor in doubt counts as flavored', () => {
    const doubt = product('doubt', {
      condom: labeledCondom,
      claims: { glycerin_free: fact(true) },
      review: [{ field: 'flavor', readings: [{ source: 'maker_text', value: 'cherry', quote: 'q' }], reason: 'conflict' }],
    })
    expect(shown(runLubeEngine(index([doubt]), answers({ for: 'vaginal' })))).toEqual([])
    expect(shown(runLubeEngine(index([doubt]), answers({ for: 'anal' })))).toEqual([])
    expect(shown(runLubeEngine(index([doubt]), answers({ for: 'solo', need: 'sensitive' })))).toEqual([])
    expect(shown(runLubeEngine(index([doubt]), answers({ for: 'solo', need: 'dryness' })))).toEqual([])
    expect(qualifiesAsDefault(doubt)).toBe(false)
    expect(runLubeEngine(index([doubt]), answers({ for: 'solo' })).pick?.product.handle).toBe('doubt')
  })

  it('item 3: only the toy-compatibility fact opens a "labeled" toy gate', () => {
    const usePhrase = product('use-phrase', { base: fact('oil'), containsOil: fact(true), uses: { toy: fact(true) } })
    const compat = product('compat', { base: fact('oil'), containsOil: fact(true), toyCompat: fact<'yes' | 'no'>('yes') })
    const r = runLubeEngine(index([usePhrase, compat], { t: 'silicone' }), answers({ toys: ['t'] }))
    expect(shown(r)).not.toContain('use-phrase')
    expect(r.pick?.product.handle).toBe('compat')
    expect(r.pick?.factRows.find((x) => x.label === 'toys')?.lineKey).toBe('toys.labeled')
    const water = product('water-use', { uses: { toy: fact(true) } })
    const w = runLubeEngine(index([water], { t: 'hard' }), answers({ toys: ['t'] }))
    expect(w.pick?.factRows.find((x) => x.label === 'toys')?.lineKey).toBe('toys.rule')
  })

  it('item 4: sensitive and dryness keep glycerin-free or fragrance-free only, and drop flavor, oil, sensation and named glycerin', () => {
    const ok = product('ok', { claims: { glycerin_free: fact(true), fragrance_free: fact(true) } })
    const fragrance = product('fragrance', { claims: { fragrance_free: fact(true) } })
    const paraben = product('paraben', { claims: { paraben_free: fact(true) } })
    const flavored = product('flavored', { claims: { glycerin_free: fact(true) }, flavor: fact('mint'), uses: { vaginal: fact(true) } })
    const oily = product('oily', { claims: { glycerin_free: fact(true) }, containsOil: fact(true) })
    const warm = product('warm', { claims: { glycerin_free: fact(true) }, sensations: { warming: fact(true) } })
    const glycerin = product('glycerin', { claims: { fragrance_free: fact(true) } })
    ;(glycerin.facts as LubeFacts & { namesGlycerin?: boolean }).namesGlycerin = true
    const products = [ok, fragrance, paraben, flavored, oily, warm, glycerin]
    for (const need of ['sensitive', 'dryness'] as const) {
      const r = runLubeEngine(index(products), answers({ for: 'vaginal', need }))
      expect(new Set(shown(r))).toEqual(new Set(['ok', 'fragrance']))
      const okRow = r.list.find((x) => x.product.handle === 'ok')!.factRows.find((x) => x.label === 'claim')
      expect(okRow).toMatchObject({ lineKey: 'claim.labeled', vars: { claim: 'glycerin_free,fragrance_free' } })
      expect(r.showClinicianLine).toBe(true)
    }
  })

  it('item 5: trying to conceive is closed', () => {
    expect(OPEN_NEED_ANSWERS).toEqual(['sensitive', 'dryness'])
    const products = [...catalog(), ...['c1', 'c2', 'c3'].map((h) => product(h, { claims: { conception: fact(true) } }))]
    const r = runLubeEngine(index(products), answers({ for: 'vaginal', need: 'conceive' }))
    expect(r.pick).toBeNull()
    expect(shown(r)).toEqual([])
    expect(r.emptyCause).toBe('need')
    expect(r.pairings).toEqual([])
    const open = runLubeEngine(index(products), answers({ for: 'vaginal' }))
    expect(open.refinements.claims).not.toContain('conception')
    const viaClaim = runLubeEngine(index(products), answers({ for: 'vaginal', claims: ['conception'] }))
    expect(viaClaim.pick).toBeNull()
    expect(viaClaim.emptyCause).toBe('claims')
  })

  it('item 6: condom wording follows the quote', () => {
    const latex = product('latex', { condom: { status: 'labeled_yes', source: 'maker_text', quote: 'Compatible with latex condoms' } })
    const most = product('most', { condom: { status: 'labeled_yes', source: 'maker_text', quote: 'Works with most condoms' } })
    const r = runLubeEngine(index([latex, most]), answers({ for: 'solo', with: 'condoms' }))
    const key = (h: string) => r.list.find((x) => x.product.handle === h)?.factRows[0]?.lineKey
    expect(key('latex')).toBe('condoms.labeled-latex')
    expect(key('most')).toBe('condoms.labeled')
    expect(r.listMakerSilent).toEqual([])
  })

  it('item 7: a massage candle pick carries the wax temperature row', () => {
    const r = runLubeEngine(index([product('candle', { kind: 'massage_candle', base: null, containsOil: null })]), answers({ for: 'massage' }))
    expect(r.pick?.factRows.map((x) => x.lineKey)).toContain('candle.wax')
    const oil = runLubeEngine(index([product('oil', { kind: 'massage_oil', base: fact('oil') })]), answers({ for: 'massage' }))
    expect(oil.pick?.factRows.map((x) => x.lineKey)).not.toContain('candle.wax')
  })
})
