import { describe, expect, it } from 'vitest'
import {
  catalogKindHint,
  deriveCondomStatus,
  derivedTagsFor,
  factsHash,
  parseExtraction,
  parseExtractionFile,
  reconcileFacts,
  sweepOilIngredient,
  titleStatesKind,
  verifyQuote,
  type LubeExtraction,
  type ReconcileInput,
} from './lube-facts-derive'
import { isDerivedLubeTag, isLubeFacts, type Fact, type LubeBase, type LubeFacts } from './lube-facts'

const NOW = '2026-12-21T00:00:00.000Z'

function blankExtraction(over: Partial<LubeExtraction> = {}): LubeExtraction {
  return {
    handle: 'h',
    kind: 'lubricant',
    excludedReason: null,
    kindQuote: null,
    base: null,
    containsOil: null,
    uses: {},
    latexCondom: null,
    toyCompat: null,
    flavor: null,
    scent: null,
    sensations: {},
    claims: {},
    thickness: null,
    condomMaterial: null,
    ...over,
  }
}

function input(over: Partial<ReconcileInput> = {}): ReconcileInput {
  return {
    extraction: blankExtraction(),
    makerText: '',
    title: 'Test Lube 4oz',
    attributes: {},
    catTags: [],
    productType: 'Lubricant',
    taxonomyCategoryId: 'gid://shopify/TaxonomyCategory/hb-3-13',
    existing: null,
    now: NOW,
    ...over,
  }
}

/** Every maker_text fact in a facts value, with its quote. */
function makerFacts(f: LubeFacts): Array<{ field: string; quote: string | undefined }> {
  const out: Array<{ field: string; quote: string | undefined }> = []
  const one = (field: string, x: Fact<unknown> | null | undefined) => {
    if (x && x.source === 'maker_text') out.push({ field, quote: x.quote })
  }
  one('base', f.base)
  one('containsOil', f.containsOil)
  one('toyCompat', f.toyCompat)
  one('flavor', f.flavor)
  one('scent', f.scent)
  one('thickness', f.thickness)
  one('condomMaterial', f.condomMaterial)
  for (const [k, x] of Object.entries(f.uses)) one(`uses.${k}`, x)
  for (const [k, x] of Object.entries(f.sensations)) one(`sensations.${k}`, x)
  for (const [k, x] of Object.entries(f.claims)) one(`claims.${k}`, x)
  if (f.condom.source === 'maker_text') out.push({ field: 'condom', quote: f.condom.quote })
  return out
}

describe('verifyQuote', () => {
  const src = 'Silky  water-based formula.\nCompatible with latex condoms and “all toys”. Don’t freeze.'
  it('accepts a verbatim quote with whitespace and curly quotes normalized on both sides', () => {
    expect(verifyQuote('Silky water-based formula.', src)).toBe(true)
    expect(verifyQuote('Compatible with latex condoms and "all toys"', src)).toBe(true)
    expect(verifyQuote("Don't freeze", src)).toBe(true)
    expect(verifyQuote('formula. Compatible', src)).toBe(true)
  })
  it('rejects case changes, paraphrase, empty quotes and missing text', () => {
    expect(verifyQuote('silky water-based formula', src)).toBe(false)
    expect(verifyQuote('Compatible with condoms', src)).toBe(false)
    expect(verifyQuote('   ', src)).toBe(false)
    expect(verifyQuote('water based', src)).toBe(false)
  })
})

describe('parseExtraction', () => {
  it('accepts a complete record', () => {
    const r = parseExtraction({
      ...blankExtraction(),
      base: { value: 'water', quote: 'water-based', confidence: 'high' },
      uses: { anal: { quote: 'for anal', confidence: 'medium' } },
    })
    expect(r.ok).toBe(true)
  })
  it('rejects unknown keys at every level', () => {
    expect(parseExtraction({ ...blankExtraction(), extra: 1 }).ok).toBe(false)
    expect(parseExtraction({ ...blankExtraction(), uses: { feet: { quote: 'x', confidence: 'high' } } }).ok).toBe(false)
    expect(parseExtraction({ ...blankExtraction(), base: { value: 'water', quote: 'x', confidence: 'high', why: 'y' } }).ok).toBe(false)
  })
  it('rejects missing keys, bad enums, empty quotes and stray excluded reasons', () => {
    const { flavor: _f, ...missing } = blankExtraction()
    expect(parseExtraction(missing).ok).toBe(false)
    expect(parseExtraction({ ...blankExtraction(), kind: 'lotion' }).ok).toBe(false)
    expect(parseExtraction({ ...blankExtraction(), base: { value: 'aloe', quote: 'x', confidence: 'high' } }).ok).toBe(false)
    expect(parseExtraction({ ...blankExtraction(), base: { value: 'water', quote: '', confidence: 'high' } }).ok).toBe(false)
    expect(parseExtraction({ ...blankExtraction(), base: { value: 'water', quote: 'x', confidence: 'sure' } }).ok).toBe(false)
    expect(parseExtraction({ ...blankExtraction(), excludedReason: 'arousal_gel' }).ok).toBe(false)
    expect(parseExtraction({ ...blankExtraction(), kind: 'excluded', excludedReason: null }).ok).toBe(false)
    expect(parseExtraction({ ...blankExtraction(), kind: 'excluded', excludedReason: 'arousal_gel' }).ok).toBe(true)
  })
  it('parses a file and keeps good records when one is bad', () => {
    const r = parseExtractionFile({ results: [blankExtraction({ handle: 'a' }), { ...blankExtraction({ handle: 'b' }), kind: 'nope' }] })
    expect(r.records.map(x => x.handle)).toEqual(['a'])
    expect(r.rejected).toHaveLength(1)
    expect(r.rejected[0]?.handle).toBe('b')
  })
})

describe('reconcileFacts: acceptance test 8 (every maker-text fact has a verified quote)', () => {
  const makerText = 'A silky water-based lubricant. Compatible with latex condoms. Great for anal play. Paraben free. Cherry flavored.'
  it('writes facts only with quotes found in the cleaned source', () => {
    const f = reconcileFacts(
      input({
        makerText,
        extraction: blankExtraction({
          base: { value: 'water', quote: 'water-based lubricant', confidence: 'high' },
          latexCondom: { value: 'yes', quote: 'Compatible with latex condoms', confidence: 'high' },
          uses: { anal: { quote: 'Great for anal play', confidence: 'high' } },
          claims: { paraben_free: { quote: 'Paraben free', confidence: 'high' }, vegan: { quote: 'Vegan formula', confidence: 'high' } },
          flavor: { value: 'cherry', quote: 'Cherry flavored', confidence: 'high' },
          thickness: { value: 'thick', quote: 'thick cushion', confidence: 'high' },
        }),
      }),
    )
    for (const m of makerFacts(f)) {
      expect(m.quote, m.field).toBeTruthy()
      expect(verifyQuote(m.quote!, makerText) || verifyQuote(m.quote!, 'Test Lube 4oz'), m.field).toBe(true)
    }
    expect(f.base?.value).toBe('water')
    expect(f.condom.status).toBe('labeled_yes')
    expect(f.claims.vegan).toBeUndefined()
    expect(f.thickness).toBeNull()
    const notFound = f.review.filter(r => r.reason === 'quote_not_found').map(r => r.field).sort()
    expect(notFound).toEqual(['claims.vegan', 'thickness'])
    expect(isLubeFacts(f)).toBe(true)
  })
  it('accepts a quote taken from the title', () => {
    const f = reconcileFacts(
      input({
        makerText: 'Long lasting glide.',
        title: 'Silicone Lubricant 2oz',
        extraction: blankExtraction({ base: { value: 'silicone', quote: 'Silicone Lubricant', confidence: 'high' } }),
      }),
    )
    expect(f.base?.value).toBe('silicone')
  })
  it('sends low-confidence readings to review instead of writing them', () => {
    const f = reconcileFacts(
      input({ makerText: 'feels warm', extraction: blankExtraction({ sensations: { warming: { quote: 'feels warm', confidence: 'low' } } }) }),
    )
    expect(f.sensations.warming).toBeUndefined()
    expect(f.review).toEqual([expect.objectContaining({ field: 'sensations.warming', reason: 'low_confidence' })])
  })
})

describe('reconcileFacts: agreement, conflict and silence', () => {
  it('agreement between maker text and attribute is a high-confidence fact', () => {
    const f = reconcileFacts(
      input({
        makerText: 'water-based',
        attributes: { 'lubricant-composition': ['Water-based'] },
        extraction: blankExtraction({ base: { value: 'water', quote: 'water-based', confidence: 'medium' } }),
      }),
    )
    expect(f.base).toEqual({ value: 'water', source: 'maker_text', quote: 'water-based', confidence: 'high' })
  })
  it('a disagreement goes to review and the fact stays null', () => {
    const f = reconcileFacts(
      input({
        makerText: 'water-based',
        attributes: { 'lubricant-composition': ['Silicone-based'] },
        extraction: blankExtraction({ base: { value: 'water', quote: 'water-based', confidence: 'high' } }),
      }),
    )
    expect(f.base).toBeNull()
    expect(f.review).toEqual([expect.objectContaining({ field: 'base', reason: 'conflict' })])
    expect(f.condom.status).toBe('unknown')
  })
  it('silence is null', () => {
    const f = reconcileFacts(input({ makerText: 'A nice product.' }))
    expect(f.base).toBeNull()
    expect(f.flavor).toBeNull()
    expect(f.uses).toEqual({})
    expect(f.condom.status).toBe('unknown')
    expect(f.review).toEqual([])
  })
  it('an attribute alone creates a base but never a use, sensation or claim', () => {
    const f = reconcileFacts(
      input({
        makerText: 'A nice product.',
        attributes: {
          'lubricant-composition': ['Water-based'],
          'lubricant-application': ['Anal'],
          'sensation-effect': ['Warming'],
          'product-certifications-standards': ['Vegan'],
        },
      }),
    )
    expect(f.base).toEqual({ value: 'water', source: 'shopify_attribute', confidence: 'medium' })
    expect(f.uses).toEqual({})
    expect(f.sensations).toEqual({})
    expect(f.claims).toEqual({})
  })
  it('never reads matters: tags', () => {
    const f = reconcileFacts(input({ makerText: 'A nice product.', catTags: ['matters:water-based', 'matters:warming'] }))
    expect(f.base).toBeNull()
    expect(f.sensations).toEqual({})
  })
  it('a product with no maker text gets base from attributes and tags and null for the rest', () => {
    const f = reconcileFacts(
      input({
        makerText: '',
        catTags: ['cat:silicone-based'],
        attributes: { 'lubricant-composition': ['Silicone-based'], flavor: ['Cherry'] },
        extraction: blankExtraction({ toyCompat: { value: 'yes', quote: 'toy', confidence: 'high' } }),
      }),
    )
    expect(f.base).toEqual({ value: 'silicone', source: 'shopify_attribute', confidence: 'high' })
    expect(f.toyCompat).toBeNull()
    // The title "Test Lube 4oz" states the kind, and titles are maker text.
    expect(f.kindSource).toBe('maker_text')
    expect(f.kind).toBe('lubricant')
  })
})

describe('reconcileFacts: acceptance test 9 (reviewed facts survive)', () => {
  it('keeps reviewed facts through a conflicting re-run, twice', () => {
    const first = reconcileFacts(
      input({
        makerText: 'water-based. Works with latex condoms.',
        attributes: { 'lubricant-composition': ['Silicone-based'] },
        extraction: blankExtraction({
          base: { value: 'water', quote: 'water-based', confidence: 'high' },
          latexCondom: { value: 'yes', quote: 'Works with latex condoms', confidence: 'high' },
        }),
      }),
    )
    expect(first.base).toBeNull()
    const reviewedBase: Fact<LubeBase> = { value: 'hybrid', source: 'reviewed', confidence: 'high' }
    const reviewed: LubeFacts = {
      ...first,
      base: reviewedBase,
      condom: { status: 'labeled_no', source: 'reviewed' },
      uses: { oral: { value: true, source: 'reviewed', confidence: 'high' } },
      review: [],
    }
    const rerunInput = input({
      makerText: 'water-based. Works with latex condoms.',
      attributes: { 'lubricant-composition': ['Silicone-based'] },
      extraction: blankExtraction({
        base: { value: 'water', quote: 'water-based', confidence: 'high' },
        latexCondom: { value: 'yes', quote: 'Works with latex condoms', confidence: 'high' },
      }),
      existing: reviewed,
    })
    const second = reconcileFacts(rerunInput)
    expect(second.base).toEqual(reviewedBase)
    expect(second.condom).toEqual({ status: 'labeled_no', source: 'reviewed' })
    expect(second.uses.oral).toEqual({ value: true, source: 'reviewed', confidence: 'high' })
    expect(second.review.find(r => r.field === 'base' || r.field === 'condom')).toBeUndefined()
    const third = reconcileFacts({ ...rerunInput, existing: second, now: '2027-01-01T00:00:00.000Z' })
    expect(third.base).toEqual(reviewedBase)
    expect(third.hash).toBe(second.hash)
    expect(third.derivedAt).toBe(second.derivedAt)
  })
  it('keeps a reviewed kind', () => {
    const base = reconcileFacts(input({ makerText: 'x' }))
    const reviewed: LubeFacts = { ...base, kind: 'excluded', excludedReason: 'arousal_gel', kindSource: 'reviewed' }
    const f = reconcileFacts(input({ makerText: 'x', existing: reviewed }))
    expect(f.kind).toBe('excluded')
    expect(f.excludedReason).toBe('arousal_gel')
    expect(f.kindSource).toBe('reviewed')
  })
})

describe('deriveCondomStatus: every row of design 6.1', () => {
  const fact = <T,>(value: T, source: Fact<T>['source'] = 'maker_text'): Fact<T> =>
    source === 'maker_text' ? { value, source, quote: 'q', confidence: 'high' } : { value, source, confidence: 'medium' }
  const yes = fact<'yes' | 'no'>('yes')
  const no = fact<'yes' | 'no'>('no')

  it('water or silicone, maker labels latex: labeled_yes', () => {
    expect(deriveCondomStatus({ kind: 'lubricant', label: yes, base: fact<LubeBase>('water'), containsOil: null }).status).toBe('labeled_yes')
    expect(deriveCondomStatus({ kind: 'lubricant', label: yes, base: fact<LubeBase>('silicone'), containsOil: null }).status).toBe('labeled_yes')
  })
  it('water or silicone, maker silent, no oil: derived', () => {
    expect(deriveCondomStatus({ kind: 'lubricant', label: null, base: fact<LubeBase>('water'), containsOil: null })).toEqual({ status: 'derived', source: 'rule' })
    expect(deriveCondomStatus({ kind: 'lubricant', label: null, base: fact<LubeBase>('silicone'), containsOil: fact(false) }).status).toBe('derived')
  })
  it('hybrid: only a maker label counts', () => {
    expect(deriveCondomStatus({ kind: 'lubricant', label: null, base: fact<LubeBase>('hybrid'), containsOil: null }).status).toBe('unknown')
    expect(deriveCondomStatus({ kind: 'lubricant', label: yes, base: fact<LubeBase>('hybrid'), containsOil: null }).status).toBe('labeled_yes')
  })
  it('oil-based or any oil in the ingredients: never derived, never labeled yes', () => {
    expect(deriveCondomStatus({ kind: 'lubricant', label: null, base: fact<LubeBase>('oil'), containsOil: null }).status).toBe('unknown')
    expect(deriveCondomStatus({ kind: 'lubricant', label: yes, base: fact<LubeBase>('oil'), containsOil: null }).status).toBe('unknown')
    expect(deriveCondomStatus({ kind: 'lubricant', label: null, base: fact<LubeBase>('water'), containsOil: fact(true) }).status).toBe('unknown')
    expect(deriveCondomStatus({ kind: 'lubricant', label: yes, base: fact<LubeBase>('water'), containsOil: fact(true) }).status).toBe('unknown')
    expect(deriveCondomStatus({ kind: 'lubricant', label: no, base: fact<LubeBase>('oil'), containsOil: null }).status).toBe('labeled_no')
  })
  it('massage oils and candles: never', () => {
    for (const kind of ['massage_oil', 'massage_candle'] as const) {
      expect(deriveCondomStatus({ kind, label: null, base: fact<LubeBase>('water'), containsOil: null }).status).toBe('unknown')
      expect(deriveCondomStatus({ kind, label: yes, base: fact<LubeBase>('silicone'), containsOil: null }).status).toBe('unknown')
    }
  })
  it('maker says no: labeled_no. Unknown base: unknown', () => {
    expect(deriveCondomStatus({ kind: 'lubricant', label: no, base: fact<LubeBase>('water'), containsOil: null }).status).toBe('labeled_no')
    expect(deriveCondomStatus({ kind: 'lubricant', label: null, base: null, containsOil: null }).status).toBe('unknown')
  })
  it('reconcile flags a maker yes on an oily product for review', () => {
    const f = reconcileFacts(
      input({
        makerText: 'Coconut oil blend. Condom compatible with latex.',
        extraction: blankExtraction({
          containsOil: { value: true, quote: 'Coconut oil blend', confidence: 'high' },
          latexCondom: { value: 'yes', quote: 'Condom compatible with latex', confidence: 'high' },
        }),
      }),
    )
    expect(f.condom.status).toBe('unknown')
    expect(f.review).toEqual([expect.objectContaining({ field: 'condom', reason: 'conflict' })])
  })
  it('reconcile does not derive when the attribute says not condom compatible', () => {
    const f = reconcileFacts(
      input({
        makerText: 'water-based',
        attributes: { 'condom-compatibility': ['Not condom compatible'] },
        extraction: blankExtraction({ base: { value: 'water', quote: 'water-based', confidence: 'high' } }),
      }),
    )
    expect(f.condom.status).toBe('unknown')
    expect(f.review.some(r => r.field === 'condom')).toBe(true)
  })
  it('an oil ingredient attribute blocks derivation', () => {
    const f = reconcileFacts(
      input({
        makerText: 'water-based',
        attributes: { 'constitutive-ingredients': ['Water', 'Coconut oil'] },
        extraction: blankExtraction({ base: { value: 'water', quote: 'water-based', confidence: 'high' } }),
      }),
    )
    expect(f.containsOil?.value).toBe(true)
    expect(f.condom.status).toBe('unknown')
  })
})

describe('kinds from design 7.7', () => {
  it.each([
    ['arousal_gel', 'Arousal Gel'],
    ['numbing_or_delay', 'Desensitizer'],
    ['oral_enhancer', 'Oral Enhancer'],
    ['moisturizer', 'Vaginal Moisturizer'],
  ] as const)('%s is written as excluded with its reason and no kind tag', (reason, productType) => {
    const f = reconcileFacts(
      input({ makerText: 'x', productType, extraction: blankExtraction({ kind: 'excluded', excludedReason: reason }) }),
    )
    expect(f.kind).toBe('excluded')
    expect(f.excludedReason).toBe(reason)
    expect(derivedTagsFor(f)).toEqual([])
    expect(isLubeFacts(f)).toBe(true)
  })
  it('a toy cleaner is a cleaner and gets no lube collection tags', () => {
    const f = reconcileFacts(
      input({
        makerText: 'water-based toy cleaner',
        productType: 'Toy Cleaner',
        extraction: blankExtraction({ kind: 'toy_cleaner', base: { value: 'water', quote: 'water-based', confidence: 'high' } }),
      }),
    )
    expect(f.kind).toBe('toy_cleaner')
    expect(derivedTagsFor(f)).toEqual(['lube-kind:toy-cleaner'])
  })
  it('a condom by taxonomy carries its material from maker text', () => {
    const f = reconcileFacts(
      input({
        makerText: 'Made from natural rubber latex.',
        productType: 'Condom',
        taxonomyCategoryId: 'gid://shopify/TaxonomyCategory/hb-1-5',
        extraction: blankExtraction({ kind: 'condom', condomMaterial: { value: 'latex', quote: 'natural rubber latex', confidence: 'high' } }),
      }),
    )
    expect(f.kind).toBe('condom')
    expect(f.condomMaterial?.value).toBe('latex')
    expect(isLubeFacts(f)).toBe(true)
  })
  it('a kind disagreement with the catalog is excluded as unresolved and sent to review', () => {
    const f = reconcileFacts(input({ makerText: 'x', productType: 'Desensitizer', extraction: blankExtraction({ kind: 'lubricant' }) }))
    expect(f.kind).toBe('excluded')
    expect(f.excludedReason).toBe('kind_unresolved')
    expect(f.review[0]).toMatchObject({ field: 'kind', reason: 'conflict' })
  })
  it('catalogKindHint ignores Discontinued and reads taxonomy first', () => {
    expect(catalogKindHint({ productType: 'Discontinued' })).toBeNull()
    expect(catalogKindHint({ productType: 'Lubricant', taxonomyCategoryId: 'gid://shopify/TaxonomyCategory/hb-1-5' })).toEqual({ kind: 'condom' })
    expect(catalogKindHint({ productType: 'Discontinued', catTags: ['cat:candles'] })).toEqual({ kind: 'massage_candle' })
  })
})

describe('derivedTagsFor', () => {
  const full = (over: Partial<ReconcileInput>) => reconcileFacts(input(over))
  it('emits kind, base, use, flavored and sensation tags from agreed facts', () => {
    const f = full({
      makerText: 'water-based. For anal play. Strawberry flavored. Warming formula.',
      attributes: { 'lubricant-composition': ['Water-based'] },
      extraction: blankExtraction({
        base: { value: 'water', quote: 'water-based', confidence: 'medium' },
        uses: { anal: { quote: 'For anal play', confidence: 'high' } },
        flavor: { value: 'strawberry', quote: 'Strawberry flavored', confidence: 'high' },
        sensations: { warming: { quote: 'Warming formula', confidence: 'high' } },
      }),
    })
    expect(derivedTagsFor(f)).toEqual(['lube-kind:lubricant', 'lube-base:water', 'lube-use:anal', 'lube-flavored', 'lube-sensation:warming'])
    for (const t of derivedTagsFor(f)) expect(isDerivedLubeTag(t)).toBe(true)
  })
  it('skips medium-confidence facts and adds lube-review while items are open', () => {
    const f = full({
      makerText: 'silky. Unflavored.',
      attributes: { 'lubricant-composition': ['Water-based', 'Silicone-based'] },
      extraction: blankExtraction({ flavor: { value: 'unflavored', quote: 'Unflavored', confidence: 'medium' } }),
    })
    expect(derivedTagsFor(f)).toEqual(['lube-kind:lubricant', 'lube-review'])
  })
  it('reviewed facts produce tags at any confidence', () => {
    const f = full({ makerText: 'x' })
    const r: LubeFacts = { ...f, base: { value: 'silicone', source: 'reviewed', confidence: 'medium' } }
    expect(derivedTagsFor(r)).toContain('lube-base:silicone')
  })
  it('massage kinds get the hyphenated kind tag', () => {
    const f = full({ makerText: 'x', productType: 'Massage Candle', extraction: blankExtraction({ kind: 'massage_candle' }) })
    expect(derivedTagsFor(f)).toEqual(['lube-kind:massage-candle'])
  })
})

describe('factsHash', () => {
  it('ignores hash, derivedAt and key order, and changes when a fact changes', () => {
    const f = reconcileFacts(input({ makerText: 'water-based', extraction: blankExtraction({ base: { value: 'water', quote: 'water-based', confidence: 'high' } }) }))
    const reordered = JSON.parse(JSON.stringify({ derivedAt: 'x', hash: 'y', ...Object.fromEntries(Object.entries(f).reverse()) })) as LubeFacts
    expect(factsHash(reordered)).toBe(f.hash)
    expect(factsHash({ ...f, base: null })).not.toBe(f.hash)
  })
})

describe('multi-valued attributes', () => {
  it('several flavors read as flavored and several scents read as silence', () => {
    const f = reconcileFacts(
      input({ makerText: 'x', attributes: { flavor: ['Cherry', 'Strawberry'], fragrance: ['Vanilla', 'Floral'] } }),
    )
    expect(f.flavor).toEqual({ value: 'flavored', source: 'shopify_attribute', confidence: 'medium' })
    expect(f.scent).toBeNull()
    expect(f.review).toEqual([])
  })
})

describe('reviewer state carries forward', () => {
  const conflicted = () =>
    input({
      makerText: 'water-based',
      attributes: { 'lubricant-composition': ['Silicone-based'] },
      extraction: blankExtraction({ base: { value: 'water', quote: 'water-based', confidence: 'high' } }),
    })

  it('keeps kindEvidence, kindReviewedBy and dismissed with a reviewed kind', () => {
    const first = reconcileFacts(conflicted())
    const existing: LubeFacts = {
      ...first,
      kind: 'lubricant',
      kindSource: 'reviewed',
      kindEvidence: 'maker page',
      kindReviewedBy: 'product-team',
      dismissed: [{ field: 'base', reviewedBy: 'product-team', reason: 'label unreadable', at: NOW }],
    }
    const f = reconcileFacts({ ...conflicted(), existing })
    expect(f.kind).toBe('lubricant')
    expect(f.kindSource).toBe('reviewed')
    expect(f.kindEvidence).toBe('maker page')
    expect(f.kindReviewedBy).toBe('product-team')
    expect(f.dismissed).toEqual(existing.dismissed)
  })

  it('does not raise a review item again for a dismissed field, and the fact stays null', () => {
    const first = reconcileFacts(conflicted())
    expect(first.review.some(r => r.field === 'base')).toBe(true)
    const existing: LubeFacts = { ...first, dismissed: [{ field: 'base', reviewedBy: 'a', reason: 'r', at: NOW }] }
    const f = reconcileFacts({ ...conflicted(), existing })
    expect(f.base).toBeNull()
    expect(f.review.some(r => r.field === 'base')).toBe(false)
    expect(derivedTagsFor(f)).not.toContain('lube-review')
  })

  it('keeps a reviewed condom object as is, evidence included', () => {
    const first = reconcileFacts(conflicted())
    const condom: LubeFacts['condom'] = { status: 'labeled_yes', source: 'reviewed', evidence: 'label photo', reviewedBy: 'a' }
    const f = reconcileFacts({ ...conflicted(), existing: { ...first, condom } })
    expect(f.condom).toEqual(condom)
  })

  it('recomputes the derived condom status from a reviewed base on the next run', () => {
    const first = reconcileFacts(conflicted())
    expect(first.condom.status).toBe('unknown')
    const existing: LubeFacts = { ...first, base: { value: 'water', source: 'reviewed', confidence: 'high', reviewedBy: 'a' } }
    const f = reconcileFacts({ ...conflicted(), existing })
    expect(f.base?.source).toBe('reviewed')
    expect(f.condom).toEqual({ status: 'derived', source: 'rule' })
    const oily = reconcileFacts({ ...conflicted(), existing: { ...f, base: { value: 'oil', source: 'reviewed', confidence: 'high' } } })
    expect(oily.condom.status).toBe('unknown')
  })

  it('factsHash ignores reviewer metadata but not facts or dismissed fields', () => {
    const f = reconcileFacts(conflicted())
    const withBase: LubeFacts = { ...f, base: { value: 'water', source: 'reviewed', confidence: 'high' } }
    const meta: LubeFacts = { ...withBase, base: { ...withBase.base!, reviewedBy: 'x', evidence: 'y' }, kindEvidence: 'z', kindReviewedBy: 'w' }
    expect(factsHash(meta)).toBe(factsHash(withBase))
    const d1: LubeFacts = { ...f, dismissed: [{ field: 'base', reviewedBy: 'a', reason: 'r', at: NOW }] }
    const d2: LubeFacts = { ...f, dismissed: [{ field: 'base', reviewedBy: 'b', reason: 's', at: '2027-01-01T00:00:00.000Z' }] }
    expect(factsHash(d1)).toBe(factsHash(d2))
    expect(factsHash(d1)).not.toBe(factsHash(f))
    expect(factsHash(withBase)).not.toBe(factsHash(f))
  })
})

describe('conservative guards from real labels', () => {
  const water = { value: 'water' as const, quote: 'water-based', confidence: 'high' as const }

  it('1. a latex yes without the word condom is not a label; status falls through to the rule', () => {
    const f = reconcileFacts(
      input({
        makerText: 'water-based. Latex safe.',
        extraction: blankExtraction({ base: water, latexCondom: { value: 'yes', quote: 'Latex safe', confidence: 'high' } }),
      }),
    )
    expect(f.condom).toEqual({ status: 'derived', source: 'rule' })
    expect(f.review).toEqual([expect.objectContaining({ field: 'condom', reason: 'low_confidence' })])
    const named = reconcileFacts(
      input({
        makerText: 'water-based. Safe with latex condoms.',
        extraction: blankExtraction({ base: water, latexCondom: { value: 'yes', quote: 'Safe with latex condoms', confidence: 'high' } }),
      }),
    )
    expect(named.condom.status).toBe('labeled_yes')
  })
  it('1. a latex no needs no condom word', () => {
    const f = reconcileFacts(
      input({
        makerText: 'water-based. Not compatible with latex.',
        extraction: blankExtraction({ base: water, latexCondom: { value: 'no', quote: 'Not compatible with latex', confidence: 'high' } }),
      }),
    )
    expect(f.condom.status).toBe('labeled_no')
  })

  it('2. a free-from claim contradicted by the ingredient list is not a fact', () => {
    const f = reconcileFacts(
      input({
        makerText: 'Glycerin free and paraben free formula. Fragrance free. Ingredients: Water, Glycerin, Methylparaben, Parfum.',
        extraction: blankExtraction({
          claims: {
            glycerin_free: { quote: 'Glycerin free', confidence: 'high' },
            paraben_free: { quote: 'paraben free', confidence: 'high' },
            fragrance_free: { quote: 'Fragrance free', confidence: 'high' },
          },
        }),
      }),
    )
    expect(f.claims).toEqual({})
    expect(f.review.filter(r => r.reason === 'conflict').map(r => r.field).sort()).toEqual([
      'claims.fragrance_free',
      'claims.glycerin_free',
      'claims.paraben_free',
    ])
  })
  it('2. a negated mention is not a contradiction', () => {
    const f = reconcileFacts(
      input({
        makerText: 'No Parabens, Glycerin, or Sugar. Glycerin-free.',
        extraction: blankExtraction({ claims: { glycerin_free: { quote: 'Glycerin-free', confidence: 'high' } } }),
      }),
    )
    expect(f.claims.glycerin_free?.value).toBe(true)
    expect(f.review).toEqual([])
  })

  it('3. an open item on base or containsOil blocks derived', () => {
    const f = reconcileFacts(
      input({
        makerText: 'water-based. Emollient blend.',
        extraction: blankExtraction({
          base: water,
          containsOil: { value: true, quote: 'Emollient blend', confidence: 'low' },
        }),
      }),
    )
    expect(f.containsOil).toBeNull()
    expect(f.review).toEqual([expect.objectContaining({ field: 'containsOil', reason: 'low_confidence' })])
    expect(f.condom.status).toBe('unknown')
    const dismissed = reconcileFacts({
      ...input({
        makerText: 'water-based. Emollient blend.',
        extraction: blankExtraction({
          base: water,
          containsOil: { value: true, quote: 'Emollient blend', confidence: 'low' },
        }),
      }),
      existing: { ...f, dismissed: [{ field: 'containsOil', reviewedBy: 'a', reason: 'surfactant', at: NOW }] },
    })
    expect(dismissed.condom.status).toBe('derived')
  })

  it('4. an oil base is never derived or labeled yes, whatever containsOil says', () => {
    const oil = { value: 'oil' as const, quote: 'Oil based', confidence: 'high' as const }
    const a = reconcileFacts(input({ makerText: 'Oil based.', extraction: blankExtraction({ base: oil }) }))
    expect(a.containsOil).toBeNull()
    expect(a.condom.status).toBe('unknown')
    const b = reconcileFacts(
      input({
        makerText: 'Oil based. Contains no oil. Works with condoms.',
        extraction: blankExtraction({
          base: oil,
          containsOil: { value: false, quote: 'Contains no oil', confidence: 'high' },
          latexCondom: { value: 'yes', quote: 'Works with condoms', confidence: 'high' },
        }),
      }),
    )
    expect(b.condom.status).toBe('unknown')
  })
})

describe('third review round', () => {
  const water = { value: 'water' as const, quote: 'water-based', confidence: 'high' as const }
  const condomYes = (quote: string) => ({ value: 'yes' as const, quote, confidence: 'high' as const })

  it('1. the sweep finds butters, triglycerides and plant oils with a verbatim quote', () => {
    expect(sweepOilIngredient('Ingredients: DI Water, glycerin, tricaprylin, shea butter, aloe vera extract.')).toBe('tricaprylin')
    expect(sweepOilIngredient('Dimethicone, Propanediol, Theobroma Cacao Seed Butter, Maca Root Extract')).toBe('Theobroma Cacao Seed Butter')
    expect(sweepOilIngredient('Water, Carbomer, ... , Tocopherol, Sunflower Seed Oil')).toBe('Sunflower Seed Oil')
    expect(sweepOilIngredient('Contains Hydrogenated Castor Oil.')).toBe('Castor Oil')
    expect(sweepOilIngredient('Mineral oil and lanolin.')).toBe('Mineral oil')
  })
  it('1. the sweep skips negations, base phrases, brand words and the PEG solubilizer', () => {
    expect(sweepOilIngredient('Contains no mineral oil. Oil-free and silicone-free.')).toBeNull()
    expect(sweepOilIngredient('All the benefits of an oil-based lube. Boy Butter, butter-like cream.')).toBeNull()
    expect(sweepOilIngredient('Water, PEG-40 Hydrogenated Castor Oil, Polysorbate 20')).toBeNull()
    expect(sweepOilIngredient('A luxurious massage oil for the body oil lover.')).toBeNull()
  })
  it('1. reconcile writes containsOil from the sweep, so the label becomes a conflict', () => {
    const text = 'water based. Latex condom compatible. Ingredients: DI Water, glycerin, tricaprylin, shea butter.'
    const f = reconcileFacts(input({ makerText: text, extraction: blankExtraction({ base: water, latexCondom: condomYes('Latex condom compatible') }) }))
    expect(f.containsOil).toEqual({ value: true, source: 'maker_text', quote: 'tricaprylin', confidence: 'high' })
    expect(verifyQuote(f.containsOil!.quote!, text)).toBe(true)
    expect(f.condom.status).toBe('unknown')
    const item = f.review.find(r => r.field === 'condom')!
    expect(item.reason).toBe('conflict')
    expect(item.readings.map(r => r.quote)).toEqual(['Latex condom compatible', 'tricaprylin'])
  })
  it('1. an extractor "oil-free" against a named oil is a conflict', () => {
    const f = reconcileFacts(
      input({
        makerText: 'water-based. Oil-free. Ingredients: water, coconut oil.',
        extraction: blankExtraction({ base: water, containsOil: { value: false, quote: 'Oil-free', confidence: 'high' } }),
      }),
    )
    expect(f.containsOil).toBeNull()
    expect(f.review.some(r => r.field === 'containsOil' && r.reason === 'conflict')).toBe(true)
    expect(f.condom.status).toBe('unknown')
  })
  it('2. the PEG allowlist does not block a label', () => {
    const f = reconcileFacts(
      input({
        makerText: 'water-based. Works with latex condoms. Ingredients: Water, PEG-40 Hydrogenated Castor Oil.',
        extraction: blankExtraction({
          base: water,
          latexCondom: condomYes('Works with latex condoms'),
          containsOil: { value: true, quote: 'PEG-40 Hydrogenated Castor Oil', confidence: 'low' },
        }),
      }),
    )
    expect(f.containsOil).toBeNull()
    expect(f.condom.status).toBe('labeled_yes')
    expect(f.review).toEqual([])
  })
  it('2. an open containsOil item with a condom label is a conflict and unknown', () => {
    const f = reconcileFacts(
      input({
        makerText: 'water-based. Works with latex condoms. Emollient blend.',
        extraction: blankExtraction({
          base: water,
          latexCondom: condomYes('Works with latex condoms'),
          containsOil: { value: true, quote: 'Emollient blend', confidence: 'low' },
        }),
      }),
    )
    expect(f.condom.status).toBe('unknown')
    expect(f.review.find(r => r.field === 'condom')?.readings.map(r => r.quote)).toEqual(['Works with latex condoms', 'Emollient blend'])
  })

  it('3. namesGlycerin is set from a non-negated mention only', () => {
    expect(reconcileFacts(input({ makerText: 'Ingredients: water, glycerine.' })).namesGlycerin).toBe(true)
    expect(reconcileFacts(input({ makerText: 'No glycerin, no parabens.' })).namesGlycerin).toBeUndefined()
    expect(reconcileFacts(input({ makerText: 'Glycerin-free formula.' })).namesGlycerin).toBeUndefined()
    const f = reconcileFacts(input({ makerText: 'glycerin' }))
    expect(isLubeFacts(f)).toBe(true)
  })

  it('4. a pickable kind from a catalog rule alone is unresolved unless the title states it', () => {
    const delay = reconcileFacts(input({ makerText: '', title: 'Power Delay Cream 2 oz', extraction: null }))
    expect(delay.kind).toBe('excluded')
    expect(delay.excludedReason).toBe('kind_unresolved')
    expect(delay.review[0]).toMatchObject({ field: 'kind', reason: 'conflict' })
    const balm = reconcileFacts(input({ makerText: '', title: 'Vulva Balm Soothing Moisturizer Lubricant', extraction: null }))
    expect(balm.excludedReason).toBe('kind_unresolved')
    const lube = reconcileFacts(input({ makerText: '', title: 'Aloe Water-Based Lubricant 4oz', extraction: null }))
    expect(lube.kind).toBe('lubricant')
    const cleaner = reconcileFacts(input({ makerText: '', title: 'Toy Wash', productType: 'Toy Cleaner', extraction: null }))
    expect(cleaner.kind).toBe('toy_cleaner')
    expect(titleStatesKind('Warming Massage Oil', 'massage_oil')).toBe(true)
    expect(titleStatesKind('Arousal Glide', 'lubricant')).toBe(false)
  })

  it('5. odorless sets scent only, never fragrance_free', () => {
    const f = reconcileFacts(
      input({
        makerText: 'water-based and odorless.',
        extraction: blankExtraction({
          scent: { value: 'unscented', quote: 'odorless', confidence: 'high' },
          claims: { fragrance_free: { quote: 'odorless', confidence: 'high' } },
        }),
      }),
    )
    expect(f.scent?.value).toBe('unscented')
    expect(f.claims.fragrance_free).toBeUndefined()
  })
  it('5. unscented or fragrance_free against a scent ingredient is a conflict', () => {
    const f = reconcileFacts(
      input({
        makerText: 'Odorless. Fragrance free. Blends water, shea butter and a hint of vanilla extract.',
        extraction: blankExtraction({
          scent: { value: 'unscented', quote: 'Odorless', confidence: 'high' },
          claims: { fragrance_free: { quote: 'Fragrance free', confidence: 'high' } },
        }),
      }),
    )
    expect(f.scent).toBeNull()
    expect(f.claims.fragrance_free).toBeUndefined()
    expect(f.review.filter(r => r.reason === 'conflict').map(r => r.field).sort()).toEqual(['claims.fragrance_free', 'scent'])
  })

  it('6. a cat:flavored tag with no agreed flavor raises a flavor review item', () => {
    const f = reconcileFacts(input({ makerText: 'Oral pleasure glide.', catTags: ['cat:flavored'], attributes: { flavor: ['Cherry'] } }))
    expect(f.flavor).toMatchObject({ value: 'cherry', confidence: 'medium' })
    expect(f.review).toEqual([expect.objectContaining({ field: 'flavor', reason: 'low_confidence' })])
    const agreed = reconcileFacts(
      input({
        makerText: 'Wild cherry flavor.',
        catTags: ['cat:flavored'],
        attributes: { flavor: ['Cherry'] },
        extraction: blankExtraction({ flavor: { value: 'cherry', quote: 'Wild cherry flavor', confidence: 'high' } }),
      }),
    )
    expect(agreed.review).toEqual([])
  })
})
