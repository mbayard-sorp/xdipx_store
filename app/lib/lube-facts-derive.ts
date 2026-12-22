/**
 * Lube facts derivation: turns an extraction over the maker's text, the
 * Shopify category attributes and the `cat:` tags into one LubeFacts value.
 *
 * Design: docs/store-team/lube-picker-design.md, sections 6.1 and 7.
 *
 * Pure. No I/O and no node APIs, so the review page and the tests can import
 * it. The CLI that feeds it lives in scripts/lube-facts.ts.
 *
 * Rules this module enforces:
 *  - Agreement between sources becomes a fact. Disagreement becomes a review
 *    item and the fact stays null. Silence is null.
 *  - A maker-text fact whose quote is not found verbatim in the cleaned maker
 *    text (or the title) is sent to review as quote_not_found and stays null.
 *  - A fact whose stored source is "reviewed" is kept exactly as it was.
 *  - Never reads descriptionHtml and never reads matters: tags. Only `cat:`
 *    tags are looked at, whatever else is passed in.
 *
 * Confidence on a written fact:
 *  - high: two or more sources agree, or the maker's text states it with a
 *    verified verbatim quote and the extractor was confident. The quote check
 *    is the deterministic second reading the design asks for. Only high or
 *    reviewed facts produce collection tags.
 *  - medium: one source only, without that combination.
 *  - An extractor reading marked low never becomes a fact. It goes to review.
 */
import {
  CONDOM_MATERIALS,
  EXCLUDED_REASONS,
  LUBE_BASES,
  LUBE_CLAIMS,
  LUBE_FACTS_VERSION,
  LUBE_KINDS,
  LUBE_TAG_PREFIXES,
  LUBE_USES,
  PICKABLE_KINDS,
  SENSATIONS,
  THICKNESSES,
  type CondomMaterial,
  type CondomStatus,
  type Confidence,
  type ExcludedReason,
  type Fact,
  type FactSource,
  type LubeBase,
  type LubeClaim,
  type LubeFacts,
  type LubeKind,
  type LubeReviewItem,
  type LubeUse,
  type Sensation,
  type Thickness,
} from './lube-facts'

// ---------------------------------------------------------------------------
// Quote verification
// ---------------------------------------------------------------------------

const SINGLE_QUOTES = /[\u2018\u2019\u201A\u201B\u2032]/g
const DOUBLE_QUOTES = /[\u201C\u201D\u201E\u201F\u2033]/g

/** Collapse whitespace and straighten curly quotes. Nothing else is normalized. */
export function normalizeQuoteText(s: string): string {
  return s.replace(SINGLE_QUOTES, "'").replace(DOUBLE_QUOTES, '"').replace(/\s+/g, ' ').trim()
}

/**
 * True only when the quote appears verbatim in the source text, after both
 * sides have whitespace collapsed and curly quotes straightened. Case, words
 * and punctuation must match exactly.
 */
export function verifyQuote(quote: string, sourceText: string): boolean {
  if (typeof quote !== 'string' || typeof sourceText !== 'string') return false
  const q = normalizeQuoteText(quote)
  if (q.length === 0) return false
  return normalizeQuoteText(sourceText).includes(q)
}

// ---------------------------------------------------------------------------
// Extraction schema (what an extractor returns per product)
// ---------------------------------------------------------------------------

const CONFIDENCES = ['high', 'medium', 'low'] as const

export interface ExtractedFact<T> {
  value: T
  /** Copied character for character from the product text. */
  quote: string
  confidence: Confidence
}

export interface ExtractedPresence {
  quote: string
  confidence: Confidence
}

export interface LubeExtraction {
  handle: string
  kind: LubeKind
  /** Required when kind is "excluded", null otherwise. */
  excludedReason: ExcludedReason | null
  /** A quote supporting the kind, when the text has one. */
  kindQuote: string | null
  base: ExtractedFact<LubeBase> | null
  containsOil: ExtractedFact<boolean> | null
  uses: Partial<Record<LubeUse, ExtractedPresence>>
  latexCondom: ExtractedFact<'yes' | 'no'> | null
  toyCompat: ExtractedFact<'yes' | 'no'> | null
  flavor: ExtractedFact<string> | null
  scent: ExtractedFact<string> | null
  sensations: Partial<Record<Sensation, ExtractedPresence>>
  claims: Partial<Record<LubeClaim, ExtractedPresence>>
  thickness: ExtractedFact<Thickness> | null
  condomMaterial: ExtractedFact<CondomMaterial> | null
}

export const EXTRACTION_KEYS = [
  'handle',
  'kind',
  'excludedReason',
  'kindQuote',
  'base',
  'containsOil',
  'uses',
  'latexCondom',
  'toyCompat',
  'flavor',
  'scent',
  'sensations',
  'claims',
  'thickness',
  'condomMaterial',
] as const

export type ParseResult<T> = { ok: true; value: T } | { ok: false; errors: string[] }

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function checkKeys(obj: Record<string, unknown>, allowed: readonly string[], path: string, errors: string[]): void {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) errors.push(`${path}: unexpected key "${k}"`)
  }
}

function parseConfidence(v: unknown, path: string, errors: string[]): Confidence | null {
  if (typeof v === 'string' && (CONFIDENCES as readonly string[]).includes(v)) return v as Confidence
  errors.push(`${path}.confidence: must be high, medium or low`)
  return null
}

function parseQuote(v: unknown, path: string, errors: string[]): string | null {
  if (typeof v === 'string' && v.trim().length > 0) return v
  errors.push(`${path}.quote: must be a non-empty string`)
  return null
}

function parseFactField<T>(
  v: unknown,
  path: string,
  errors: string[],
  checkValue: (x: unknown) => x is T,
  valueHint: string,
): ExtractedFact<T> | null {
  if (v === null) return null
  if (!isPlainObject(v)) {
    errors.push(`${path}: must be null or an object`)
    return null
  }
  checkKeys(v, ['value', 'quote', 'confidence'], path, errors)
  const before = errors.length
  if (!checkValue(v.value)) errors.push(`${path}.value: must be ${valueHint}`)
  const quote = parseQuote(v.quote, path, errors)
  const confidence = parseConfidence(v.confidence, path, errors)
  if (errors.length > before || quote === null || confidence === null) return null
  return { value: v.value as T, quote, confidence }
}

function parsePresenceMap<K extends string>(
  v: unknown,
  keys: readonly K[],
  path: string,
  errors: string[],
): Partial<Record<K, ExtractedPresence>> {
  const out: Partial<Record<K, ExtractedPresence>> = {}
  if (!isPlainObject(v)) {
    errors.push(`${path}: must be an object (use {} when the text says nothing)`)
    return out
  }
  for (const [k, entry] of Object.entries(v)) {
    if (!(keys as readonly string[]).includes(k)) {
      errors.push(`${path}: unexpected key "${k}"`)
      continue
    }
    const p = `${path}.${k}`
    if (!isPlainObject(entry)) {
      errors.push(`${p}: must be an object`)
      continue
    }
    checkKeys(entry, ['quote', 'confidence'], p, errors)
    const quote = parseQuote(entry.quote, p, errors)
    const confidence = parseConfidence(entry.confidence, p, errors)
    if (quote !== null && confidence !== null) out[k as K] = { quote, confidence }
  }
  return out
}

const oneOf =
  <T extends string>(list: readonly T[]) =>
  (x: unknown): x is T =>
    typeof x === 'string' && (list as readonly string[]).includes(x)
const isBool = (x: unknown): x is boolean => typeof x === 'boolean'
const isNonEmptyString = (x: unknown): x is string => typeof x === 'string' && x.trim().length > 0

/**
 * Strict parser for one extraction record. Every key must be present (null
 * or {} for silence), no other key is allowed, and every value must be on the
 * schema. Anything off-schema is rejected with the full list of problems.
 */
export function parseExtraction(raw: unknown): ParseResult<LubeExtraction> {
  const errors: string[] = []
  if (!isPlainObject(raw)) return { ok: false, errors: ['record: must be an object'] }
  checkKeys(raw, EXTRACTION_KEYS, 'record', errors)
  for (const k of EXTRACTION_KEYS) if (!(k in raw)) errors.push(`record: missing key "${k}"`)

  if (!isNonEmptyString(raw.handle)) errors.push('handle: must be a non-empty string')
  if (!oneOf(LUBE_KINDS)(raw.kind)) errors.push(`kind: must be one of ${LUBE_KINDS.join(', ')}`)
  if (raw.kind === 'excluded') {
    if (!oneOf(EXCLUDED_REASONS)(raw.excludedReason)) {
      errors.push(`excludedReason: required for excluded, one of ${EXCLUDED_REASONS.join(', ')}`)
    }
  } else if (raw.excludedReason !== null && raw.excludedReason !== undefined) {
    errors.push('excludedReason: must be null unless kind is excluded')
  }
  if (raw.kindQuote !== null && raw.kindQuote !== undefined && !isNonEmptyString(raw.kindQuote)) {
    errors.push('kindQuote: must be null or a non-empty string')
  }

  const base = parseFactField(raw.base ?? null, 'base', errors, oneOf(LUBE_BASES), LUBE_BASES.join(' | '))
  const containsOil = parseFactField(raw.containsOil ?? null, 'containsOil', errors, isBool, 'true or false')
  const uses = parsePresenceMap(raw.uses, LUBE_USES, 'uses', errors)
  const yesNo = oneOf(['yes', 'no'] as const)
  const latexCondom = parseFactField(raw.latexCondom ?? null, 'latexCondom', errors, yesNo, 'yes | no')
  const toyCompat = parseFactField(raw.toyCompat ?? null, 'toyCompat', errors, yesNo, 'yes | no')
  const flavor = parseFactField(raw.flavor ?? null, 'flavor', errors, isNonEmptyString, 'a non-empty string')
  const scent = parseFactField(raw.scent ?? null, 'scent', errors, isNonEmptyString, 'a non-empty string')
  const sensations = parsePresenceMap(raw.sensations, SENSATIONS, 'sensations', errors)
  const claims = parsePresenceMap(raw.claims, LUBE_CLAIMS, 'claims', errors)
  const thickness = parseFactField(raw.thickness ?? null, 'thickness', errors, oneOf(THICKNESSES), THICKNESSES.join(' | '))
  const condomMaterial = parseFactField(
    raw.condomMaterial ?? null,
    'condomMaterial',
    errors,
    oneOf(CONDOM_MATERIALS),
    CONDOM_MATERIALS.join(' | '),
  )

  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    value: {
      handle: raw.handle as string,
      kind: raw.kind as LubeKind,
      excludedReason: raw.kind === 'excluded' ? (raw.excludedReason as ExcludedReason) : null,
      kindQuote: (raw.kindQuote as string | null | undefined) ?? null,
      base,
      containsOil,
      uses,
      latexCondom,
      toyCompat,
      flavor,
      scent,
      sensations,
      claims,
      thickness,
      condomMaterial,
    },
  }
}

/**
 * Parse an out-NNN.json file. Accepts a bare array of records or an object
 * with a `results` array. Bad records are reported, good ones returned.
 */
export function parseExtractionFile(raw: unknown): {
  records: LubeExtraction[]
  rejected: Array<{ index: number; handle: string | null; errors: string[] }>
} {
  const list = Array.isArray(raw) ? raw : isPlainObject(raw) && Array.isArray(raw.results) ? raw.results : null
  if (!list) return { records: [], rejected: [{ index: -1, handle: null, errors: ['file: expected an array or { results: [] }'] }] }
  const records: LubeExtraction[] = []
  const rejected: Array<{ index: number; handle: string | null; errors: string[] }> = []
  list.forEach((item: unknown, index: number) => {
    const r = parseExtraction(item)
    if (r.ok) records.push(r.value)
    else {
      const handle = isPlainObject(item) && typeof item.handle === 'string' ? item.handle : null
      rejected.push({ index, handle, errors: r.errors })
    }
  })
  return { records, rejected }
}

// ---------------------------------------------------------------------------
// Catalog readings: Shopify category attributes and cat: tags
// ---------------------------------------------------------------------------

/** Lowercase and hyphenate an attribute label or handle ("Water-based" and "water-based" match). */
function norm(s: string): string {
  return s.trim().toLowerCase().replace(/[\s_]+/g, '-')
}

function attr(attributes: Record<string, string[]> | undefined, key: string): string[] {
  return (attributes?.[key] ?? []).map(norm)
}

const ATTR_BASE: Record<string, LubeBase> = {
  'water-based': 'water',
  'silicone-based': 'silicone',
  hybrid: 'hybrid',
  'oil-based': 'oil',
}
const TAG_BASE: Record<string, LubeBase> = {
  'cat:water-based': 'water',
  'cat:silicone-based': 'silicone',
  'cat:hybrid': 'hybrid',
  'cat:oil-based': 'oil',
}
const ATTR_USE: Record<string, LubeUse> = { anal: 'anal', vaginal: 'vaginal', massage: 'massage', oral: 'oral' }
const TAG_USE: Record<string, LubeUse> = { 'cat:anal-lubes': 'anal' }

/** Only `cat:` tags are ever read. matters: and every other tag are dropped here. */
export function catTagsOnly(tags: readonly string[]): string[] {
  return tags.map(t => t.trim().toLowerCase()).filter(t => t.startsWith('cat:'))
}

/**
 * What the catalog (product type, taxonomy, cat: tags) says the product is.
 * Conservative: returns null when nothing trustworthy says. "Discontinued"
 * and empty product types are ignored, per section 2 of the design.
 */
export function catalogKindHint(input: {
  productType?: string | null | undefined
  taxonomyCategoryId?: string | null | undefined
  catTags?: readonly string[] | undefined
}): { kind: LubeKind; excludedReason?: ExcludedReason } | null {
  const tax = (input.taxonomyCategoryId ?? '').split('/').pop() ?? ''
  if (tax === 'hb-1-5' || tax.startsWith('hb-1-5-')) return { kind: 'condom' }
  switch ((input.productType ?? '').trim()) {
    case 'Lubricant':
      return { kind: 'lubricant' }
    case 'Massage Oil':
      return { kind: 'massage_oil' }
    case 'Massage Candle':
      return { kind: 'massage_candle' }
    case 'Toy Cleaner':
      return { kind: 'toy_cleaner' }
    case 'Condom':
      return { kind: 'condom' }
    case 'Desensitizer':
      return { kind: 'excluded', excludedReason: 'numbing_or_delay' }
    case 'Arousal Gel':
    case 'Enhancer':
      return { kind: 'excluded', excludedReason: 'arousal_gel' }
    case 'Oral Enhancer':
      return { kind: 'excluded', excludedReason: 'oral_enhancer' }
    case 'Vaginal Moisturizer':
      return { kind: 'excluded', excludedReason: 'moisturizer' }
  }
  const tags = new Set(catTagsOnly(input.catTags ?? []))
  if (tags.has('cat:toy-cleaners')) return { kind: 'toy_cleaner' }
  if (tags.has('cat:candles')) return { kind: 'massage_candle' }
  if (tags.has('cat:desensitizers-and-relaxers')) return { kind: 'excluded', excludedReason: 'numbing_or_delay' }
  if (tags.has('cat:arousal-gels-creams-and-balms') || tags.has('cat:female-arousal') || tags.has('cat:male-arousal')) {
    return { kind: 'excluded', excludedReason: 'arousal_gel' }
  }
  if (tags.has('cat:massage')) return { kind: 'massage_oil' }
  if (['cat:anal-lubes', 'cat:water-based', 'cat:silicone-based', 'cat:hybrid', 'cat:oil-based'].some(t => tags.has(t))) {
    return { kind: 'lubricant' }
  }
  return null
}

// ---------------------------------------------------------------------------
// Condom status (design 6.1)
// ---------------------------------------------------------------------------

/**
 * Latex condom status for one product.
 *  - Any oil (oil base, or oil in the ingredient list), and massage oils and
 *    candles, are never derived. A maker "no" is still recorded as labeled_no.
 *  - A maker label decides otherwise: labeled_yes or labeled_no.
 *  - Maker silent, kind lubricant, base water or silicone, oil not on the
 *    ingredient list: derived (list only, never the pick).
 *  - Hybrid with no label, unknown base, and everything else: unknown.
 */
export function deriveCondomStatus(input: {
  kind: LubeKind
  label: Fact<'yes' | 'no'> | null
  base: Fact<LubeBase> | null
  containsOil: Fact<boolean> | null
}): LubeFacts['condom'] {
  const { kind, label, base, containsOil } = input
  const hasOil = base?.value === 'oil' || containsOil?.value === true
  const massage = kind === 'massage_oil' || kind === 'massage_candle'
  const labeled = (status: CondomStatus): LubeFacts['condom'] =>
    label?.quote ? { status, source: label.source, quote: label.quote } : { status, source: label!.source }
  if (hasOil || massage) {
    if (label?.value === 'no') return labeled('labeled_no')
    return { status: 'unknown', source: 'rule' }
  }
  if (label?.value === 'yes') return labeled('labeled_yes')
  if (label?.value === 'no') return labeled('labeled_no')
  if (kind === 'lubricant' && (base?.value === 'water' || base?.value === 'silicone')) {
    return { status: 'derived', source: 'rule' }
  }
  return { status: 'unknown', source: 'rule' }
}

// ---------------------------------------------------------------------------
// Reconciliation
// ---------------------------------------------------------------------------

export interface ReconcileInput {
  /** The extractor's record for this product, or null when there is none. */
  extraction: LubeExtraction | null
  /** custom.original_description after cleanDescription(). Empty when the product has none. */
  makerText: string
  title: string
  /** shopify.* category attributes, keyed by attribute (for example "lubricant-composition"), values as readable labels. */
  attributes: Record<string, string[]>
  /** The product's tags. Only `cat:` tags are read. */
  catTags: readonly string[]
  productType?: string | null
  taxonomyCategoryId?: string | null
  /** The metafield value already on the product, if any. Reviewed facts in it are kept. */
  existing?: LubeFacts | null
  /** ISO timestamp for derivedAt. Defaults to now. */
  now?: string
}

interface Reading<T> {
  source: FactSource
  value: T
  quote?: string
  confidence: Confidence
}

const SOURCE_ORDER: FactSource[] = ['reviewed', 'maker_text', 'shopify_attribute', 'category_tag', 'rule']

function show(v: unknown): string {
  return typeof v === 'string' ? v : JSON.stringify(v)
}

class Collector {
  review: LubeReviewItem[] = []
  constructor(
    private makerText: string,
    private title: string,
  ) {}

  /** A maker-text reading that passed the quote check and is not low confidence, or null. */
  maker<T>(field: string, ef: { value: T; quote: string; confidence: Confidence } | null): Reading<T> | null {
    if (!ef) return null
    if (!verifyQuote(ef.quote, this.makerText) && !verifyQuote(ef.quote, this.title)) {
      this.review.push({
        field,
        reason: 'quote_not_found',
        readings: [{ source: 'maker_text', value: show(ef.value), quote: ef.quote }],
      })
      return null
    }
    if (ef.confidence === 'low') {
      this.review.push({
        field,
        reason: 'low_confidence',
        readings: [{ source: 'maker_text', value: show(ef.value), quote: ef.quote }],
      })
      return null
    }
    return { source: 'maker_text', value: ef.value, quote: ef.quote, confidence: ef.confidence }
  }

  /**
   * Resolve readings into one fact. Any disagreement sends the field to
   * review and returns null. `creators` lists the sources allowed to create a
   * fact on their own; the rest only corroborate or contradict.
   */
  resolve<T>(
    field: string,
    readings: Array<Reading<T> | null>,
    creators: readonly FactSource[],
    same: (a: T, b: T) => boolean = (a, b) => a === b,
  ): Fact<T> | null {
    const rs = readings.filter((r): r is Reading<T> => r !== null)
    if (rs.length === 0) return null
    const distinct: T[] = []
    for (const r of rs) if (!distinct.some(d => same(d, r.value))) distinct.push(r.value)
    if (distinct.length > 1) {
      this.review.push({
        field,
        reason: 'conflict',
        readings: rs.map(r => ({ source: r.source, value: show(r.value), ...(r.quote ? { quote: r.quote } : {}) })),
      })
      return null
    }
    const primary = [...rs]
      .filter(r => creators.includes(r.source))
      .sort((a, b) => SOURCE_ORDER.indexOf(a.source) - SOURCE_ORDER.indexOf(b.source))[0]
    if (!primary) return null
    const agreed = new Set(rs.map(r => r.source)).size >= 2
    const confident = primary.source === 'maker_text' && primary.confidence === 'high'
    const fact: Fact<T> = { value: primary.value, source: primary.source, confidence: agreed || confident ? 'high' : 'medium' }
    if (primary.quote) fact.quote = primary.quote
    return fact
  }
}

const ALL_SOURCES: readonly FactSource[] = ['maker_text', 'shopify_attribute', 'category_tag']
const MAKER_ONLY: readonly FactSource[] = ['maker_text']
const MAKER_OR_ATTR: readonly FactSource[] = ['maker_text', 'shopify_attribute']

const UNFLAVORED = new Set(['unflavored', 'flavorless', 'none', 'no flavor', 'unscented', 'fragrance-free', 'fragrance free', 'no scent'])
function sameText(a: string, b: string): boolean {
  const x = a.trim().toLowerCase()
  const y = b.trim().toLowerCase()
  if (UNFLAVORED.has(x) || UNFLAVORED.has(y)) return UNFLAVORED.has(x) === UNFLAVORED.has(y)
  return x === y || x.includes(y) || y.includes(x)
}

function attrReadings<T>(values: T[], source: FactSource): Array<Reading<T>> {
  return [...new Set(values)].map(value => ({ source, value, confidence: 'medium' as Confidence }))
}

function isReviewed(f: { source: FactSource } | null | undefined): boolean {
  return !!f && f.source === 'reviewed'
}

/** Build the LubeFacts value for one product from every source. See the file header for the rules. */
export function reconcileFacts(input: ReconcileInput): LubeFacts {
  const makerText = (input.makerText ?? '').trim()
  const hasMakerText = makerText.length > 0
  const ex = hasMakerText ? input.extraction : null
  const c = new Collector(makerText, input.title ?? '')
  const tags = new Set(catTagsOnly(input.catTags ?? []))
  const attrs = input.attributes ?? {}
  const existing = input.existing ?? null

  const dismissedFields = new Set((existing?.dismissed ?? []).map(d => d.field))

  // Kind
  let kind: LubeKind
  let excludedReason: ExcludedReason | undefined
  let kindSource: FactSource
  const hint = catalogKindHint({ productType: input.productType, taxonomyCategoryId: input.taxonomyCategoryId, catTags: input.catTags })
  if (existing && existing.kindSource === 'reviewed') {
    kind = existing.kind
    excludedReason = existing.excludedReason
    kindSource = 'reviewed'
  } else if (ex) {
    if (hint && hint.kind !== ex.kind) {
      c.review.push({
        field: 'kind',
        reason: 'conflict',
        readings: [
          { source: 'maker_text', value: ex.kind === 'excluded' ? `excluded:${ex.excludedReason}` : ex.kind, ...(ex.kindQuote ? { quote: ex.kindQuote } : {}) },
          { source: 'rule', value: hint.kind === 'excluded' ? `excluded:${hint.excludedReason}` : hint.kind },
        ],
      })
      kind = 'excluded'
      excludedReason = 'kind_unresolved'
      kindSource = 'rule'
    } else {
      kind = ex.kind
      excludedReason = ex.kind === 'excluded' ? (ex.excludedReason ?? undefined) : undefined
      kindSource = 'maker_text'
    }
  } else if (hint && PICKABLE_KINDS.includes(hint.kind) && !titleStatesKind(input.title ?? '', hint.kind)) {
    // A pickable kind needs more than a catalog rule. Without an extraction
    // agreeing, or a title that says what it is, it waits for a person.
    c.review.push({ field: 'kind', reason: 'conflict', readings: [{ source: 'rule', value: hint.kind }] })
    kind = 'excluded'
    excludedReason = 'kind_unresolved'
    kindSource = 'rule'
  } else if (hint) {
    kind = hint.kind
    excludedReason = hint.excludedReason
    kindSource = PICKABLE_KINDS.includes(hint.kind) ? 'maker_text' : 'rule'
  } else {
    kind = 'excluded'
    excludedReason = 'kind_unresolved'
    kindSource = 'rule'
  }

  // Base: maker text, attribute and cat: tag can each create it.
  const base = isReviewed(existing?.base)
    ? existing!.base
    : c.resolve<LubeBase>(
        'base',
        [
          c.maker('base', ex?.base ?? null),
          ...attrReadings(attr(attrs, 'lubricant-composition').map(v => ATTR_BASE[v]).filter((v): v is LubeBase => !!v), 'shopify_attribute'),
          ...attrReadings([...tags].map(t => TAG_BASE[t]).filter((v): v is LubeBase => !!v), 'category_tag'),
        ],
        ALL_SOURCES,
      )

  // Oil in the ingredient list: maker text, or an oil among the listed ingredients.
  const oilIngredients = [...attr(attrs, 'constitutive-ingredients'), ...attr(attrs, 'detailed-ingredients')].filter(v =>
    /(^|-)oil$/.test(v),
  )
  const attrOil = oilIngredients.length > 0 || attr(attrs, 'base-oil').length > 0
  // Deterministic sweep of the maker's text for oil ingredients. A PEG-n
  // hydrogenated castor oil reading alone is the allowlisted solubilizer and
  // is dropped. A low-confidence extractor reading yields to the sweep.
  const sweptOil = sweepOilIngredient(makerText)
  let exOil = ex?.containsOil ?? null
  if (exOil && exOil.value === true && isPegCastorOnly(exOil.quote)) exOil = null
  if (exOil && exOil.value === true && exOil.confidence === 'low' && sweptOil) exOil = null
  const containsOil = isReviewed(existing?.containsOil)
    ? existing!.containsOil
    : c.resolve<boolean>(
        'containsOil',
        [
          c.maker('containsOil', exOil),
          sweptOil ? { source: 'maker_text', value: true, quote: sweptOil, confidence: 'high' } : null,
          ...(attrOil ? attrReadings([true], 'shopify_attribute') : []),
        ],
        MAKER_OR_ATTR,
      )

  // Uses: maker-labeled only. Attributes and tags corroborate.
  const uses: LubeFacts['uses'] = {}
  const attrUses = new Set(attr(attrs, 'lubricant-application').map(v => ATTR_USE[v]).filter(Boolean))
  const tagUses = new Set([...tags].map(t => TAG_USE[t]).filter(Boolean))
  for (const u of LUBE_USES) {
    const prior = existing?.uses?.[u]
    if (prior && prior.source === 'reviewed') {
      uses[u] = prior
      continue
    }
    const m = ex?.uses[u] ? c.maker<true>(`uses.${u}`, { value: true, ...ex.uses[u]! }) : null
    const f = c.resolve<true>(
      `uses.${u}`,
      [m, ...(attrUses.has(u) ? attrReadings<true>([true], 'shopify_attribute') : []), ...(tagUses.has(u) ? attrReadings<true>([true], 'category_tag') : [])],
      MAKER_ONLY,
    )
    if (f) uses[u] = f
  }

  // Maker label for latex condoms. Attributes only corroborate or contradict.
  const attrCondom = attr(attrs, 'condom-compatibility')
  const attrCondomYes = attrCondom.some(v => v === 'all-condom-types' || v === 'latex')
  const attrCondomNo = attrCondom.includes('not-condom-compatible')
  // A "yes" counts as a condom label only when its quote names condoms.
  // "latex safe" or "compatible with natural rubber latex" is not a condom
  // label: it goes to review and the status falls through to the rule.
  // A "no" needs no such word, since that direction is the conservative one.
  let condomMaker = c.maker('condom', ex?.latexCondom ?? null)
  let wordless: LubeReviewItem | null = null
  if (condomMaker && condomMaker.value === 'yes' && !/condom/i.test(condomMaker.quote ?? '')) {
    wordless = {
      field: 'condom',
      reason: 'low_confidence',
      readings: [{ source: 'maker_text', value: 'yes', ...(condomMaker.quote ? { quote: condomMaker.quote } : {}) }],
    }
    c.review.push(wordless)
    condomMaker = null
  }
  const condomLabelReadings: Array<Reading<'yes' | 'no'> | null> = [condomMaker]
  if (attrCondomYes) condomLabelReadings.push({ source: 'shopify_attribute', value: 'yes', confidence: 'medium' })
  if (attrCondomNo) condomLabelReadings.push({ source: 'shopify_attribute', value: 'no', confidence: 'medium' })
  let condom: LubeFacts['condom']
  if (existing && existing.condom.source === 'reviewed') {
    condom = existing.condom
  } else {
    const label = c.resolve<'yes' | 'no'>('condom', condomLabelReadings, MAKER_ONLY)
    const conflicted = c.review.some(r => r.field === 'condom' && r !== wordless)
    condom = conflicted ? { status: 'unknown', source: 'rule' } : deriveCondomStatus({ kind, label, base, containsOil })
    const hasOil = base?.value === 'oil' || containsOil?.value === true
    const oilItem = c.review.find(r => r.field === 'containsOil' && !dismissedFields.has('containsOil'))
    if (!conflicted && label?.value === 'yes' && (hasOil || oilItem)) {
      const oilQuote = containsOil?.value === true ? containsOil.quote : base?.value === 'oil' ? base.quote : oilItem?.readings[0]?.quote
      c.review.push({
        field: 'condom',
        reason: 'conflict',
        readings: [
          { source: label.source, value: 'yes', ...(label.quote ? { quote: label.quote } : {}) },
          { source: 'maker_text', value: oilItem && !hasOil ? 'oil in question' : 'contains oil', ...(oilQuote ? { quote: oilQuote } : {}) },
        ],
      })
      condom = { status: 'unknown', source: 'rule' }
    }
    if (!conflicted && !label && attrCondomNo && condom.status === 'derived') {
      c.review.push({
        field: 'condom',
        reason: 'conflict',
        readings: [
          { source: 'shopify_attribute', value: 'no' },
          { source: 'rule', value: 'derived' },
        ],
      })
      condom = { status: 'unknown', source: 'rule' }
    }
  }

  const toyCompat = isReviewed(existing?.toyCompat)
    ? existing!.toyCompat
    : c.resolve<'yes' | 'no'>('toyCompat', [c.maker('toyCompat', ex?.toyCompat ?? null)], MAKER_ONLY)

  // Several flavors on one product (a variety pack, or one flavor per variant)
  // are one reading, "flavored", not a disagreement between sources.
  const attrFlavorAll = attr(attrs, 'flavor').filter(v => v !== 'other').map(v => v.replace(/-/g, ' '))
  const attrFlavor = attrFlavorAll.length > 1 && hasFlavorValue(attrFlavorAll) ? ['flavored'] : attrFlavorAll
  const flavorFromTag = tags.has('cat:flavored') && !hasFlavorValue(attrFlavor)
  const flavor = isReviewed(existing?.flavor)
    ? existing!.flavor
    : c.resolve<string>(
        'flavor',
        [
          c.maker('flavor', ex?.flavor ?? null),
          ...attrReadings(attrFlavor, 'shopify_attribute'),
          ...(flavorFromTag ? attrReadings(['flavored'], 'category_tag') : []),
        ],
        MAKER_OR_ATTR,
        sameFlavor,
      )

  // Several scents on one product say nothing about which one this is.
  const attrScentAll = attr(attrs, 'fragrance').map(v => v.replace(/-/g, ' '))
  const attrScent = attrScentAll.length === 1 ? attrScentAll : []
  let scent = isReviewed(existing?.scent)
    ? existing!.scent
    : c.resolve<string>('scent', [c.maker('scent', ex?.scent ?? null), ...attrReadings(attrScent, 'shopify_attribute')], MAKER_OR_ATTR, sameText)
  // "Unscented" is contradicted by a scent ingredient in the product's own text.
  const scentIngredient = scentIngredientMention(makerText)
  if (scent && scent.source !== 'reviewed' && UNFLAVORED.has(scent.value.trim().toLowerCase()) && scentIngredient) {
    c.review.push({
      field: 'scent',
      reason: 'conflict',
      readings: [
        { source: scent.source, value: scent.value, ...(scent.quote ? { quote: scent.quote } : {}) },
        { source: 'maker_text', value: 'scent ingredient named', quote: scentIngredient },
      ],
    })
    scent = null
  }

  // Sensations: maker text only. Attributes and cat: tags corroborate.
  const sensations: LubeFacts['sensations'] = {}
  const attrSens = new Set([...attr(attrs, 'sensation-effect'), ...attr(attrs, 'sensory-effect')])
  for (const s of SENSATIONS) {
    const prior = existing?.sensations?.[s]
    if (prior && prior.source === 'reviewed') {
      sensations[s] = prior
      continue
    }
    const m = ex?.sensations[s] ? c.maker<true>(`sensations.${s}`, { value: true, ...ex.sensations[s]! }) : null
    const f = c.resolve<true>(`sensations.${s}`, [m, ...(attrSens.has(s) ? attrReadings<true>([true], 'shopify_attribute') : [])], MAKER_ONLY)
    if (f) sensations[s] = f
  }

  // Claims: maker text only. Certification attributes corroborate.
  const claims: LubeFacts['claims'] = {}
  const certs = new Set(attr(attrs, 'product-certifications-standards'))
  const certFor: Partial<Record<LubeClaim, string>> = { paraben_free: 'paraben-free', vegan: 'vegan' }
  for (const k of LUBE_CLAIMS) {
    const prior = existing?.claims?.[k]
    if (prior && prior.source === 'reviewed') {
      claims[k] = prior
      continue
    }
    let m = ex?.claims[k] ? c.maker<true>(`claims.${k}`, { value: true, ...ex.claims[k]! }) : null
    // "Odorless" is a scent reading only, never the fragrance_free claim.
    if (m && k === 'fragrance_free' && !/fragrance|parfum|perfume|scent/i.test(m.quote ?? '')) m = null
    const contradiction = m
      ? (contradictingMention(k, makerText, m.quote ?? '') ?? (k === 'fragrance_free' ? scentIngredient : null))
      : null
    if (m && contradiction) {
      c.review.push({
        field: `claims.${k}`,
        reason: 'conflict',
        readings: [
          { source: 'maker_text', value: 'true', ...(m.quote ? { quote: m.quote } : {}) },
          { source: 'maker_text', value: 'ingredient named', quote: contradiction },
        ],
      })
      m = null
    }
    const cert = certFor[k]
    const f = c.resolve<true>(`claims.${k}`, [m, ...(cert && certs.has(cert) ? attrReadings<true>([true], 'shopify_attribute') : [])], MAKER_ONLY)
    if (f) claims[k] = f
  }

  const thickness = isReviewed(existing?.thickness)
    ? existing!.thickness
    : c.resolve<Thickness>('thickness', [c.maker('thickness', ex?.thickness ?? null)], MAKER_ONLY)

  let condomMaterial: Fact<CondomMaterial> | null | undefined
  if (kind === 'condom') {
    condomMaterial = isReviewed(existing?.condomMaterial ?? null)
      ? existing!.condomMaterial
      : c.resolve<CondomMaterial>('condomMaterial', [c.maker('condomMaterial', ex?.condomMaterial ?? null)], MAKER_ONLY)
  }

  // A reviewed field never carries an open review item.
  const reviewedFields = new Set<string>()
  if (existing) {
    if (existing.kindSource === 'reviewed') reviewedFields.add('kind')
    if (existing.condom.source === 'reviewed') reviewedFields.add('condom')
    for (const f of ['base', 'containsOil', 'toyCompat', 'flavor', 'scent', 'thickness', 'condomMaterial'] as const) {
      if (isReviewed(existing[f] as Fact<unknown> | null | undefined)) reviewedFields.add(f)
    }
    for (const [k, f] of Object.entries(existing.uses ?? {})) if (isReviewed(f)) reviewedFields.add(`uses.${k}`)
    for (const [k, f] of Object.entries(existing.sensations ?? {})) if (isReviewed(f)) reviewedFields.add(`sensations.${k}`)
    for (const [k, f] of Object.entries(existing.claims ?? {})) if (isReviewed(f)) reviewedFields.add(`claims.${k}`)
  }

  // A cat: tag that says flavored, with no agreed flavor fact, is a question.
  if (
    tags.has('cat:flavored') &&
    !(flavor && (flavor.confidence === 'high' || flavor.source === 'reviewed')) &&
    !c.review.some(r => r.field === 'flavor')
  ) {
    c.review.push({
      field: 'flavor',
      reason: 'low_confidence',
      readings: [
        { source: 'category_tag', value: 'flavored' },
        ...(flavor ? [{ source: flavor.source, value: flavor.value, ...(flavor.quote ? { quote: flavor.quote } : {}) }] : []),
      ],
    })
  }

  const facts: LubeFacts = {
    v: LUBE_FACTS_VERSION,
    kind,
    ...(kind === 'excluded' ? { excludedReason: excludedReason ?? 'kind_unresolved' } : {}),
    kindSource,
    base,
    containsOil,
    ...(namesGlycerin(makerText) ? { namesGlycerin: true } : {}),
    uses,
    condom,
    toyCompat,
    flavor,
    scent,
    sensations,
    claims,
    thickness,
    ...(kind === 'condom' ? { condomMaterial: condomMaterial ?? null } : {}),
    // A field a reviewer dismissed is not raised again; its fact stays null.
    review: c.review.filter(r => !reviewedFields.has(r.field) && !dismissedFields.has(r.field)),
    ...(kindSource === 'reviewed' && existing?.kindEvidence !== undefined ? { kindEvidence: existing.kindEvidence } : {}),
    ...(kindSource === 'reviewed' && existing?.kindReviewedBy !== undefined ? { kindReviewedBy: existing.kindReviewedBy } : {}),
    ...(existing?.dismissed && existing.dismissed.length > 0 ? { dismissed: existing.dismissed } : {}),
    hash: '',
    derivedAt: '',
  }
  // An open question on base or oil blocks the derived tier until it is
  // resolved or dismissed.
  if (facts.condom.source !== 'reviewed' && facts.condom.status === 'derived' && facts.review.some(r => r.field === 'base' || r.field === 'containsOil')) {
    facts.condom = { status: 'unknown', source: 'rule' }
  }
  facts.hash = factsHash(facts)
  facts.derivedAt = existing && existing.hash === facts.hash ? existing.derivedAt : (input.now ?? new Date().toISOString())
  return facts
}

const CLAIM_INGREDIENT: Partial<Record<LubeClaim, RegExp>> = {
  glycerin_free: /glycerin(e)?|glycerol/gi,
  paraben_free: /[a-z]*parabens?/gi,
  fragrance_free: /fragrance|parfum/gi,
}
const NEGATION_BEFORE = /\b(no|non|free|without|zero|0%)\b[^.;:]*$/i
const NEGATION_AFTER = /^[\s-]*(free|0%)/i

/**
 * For a free-from claim, the first mention of the ingredient in the maker's
 * text that is not inside the claim's own quote and not negated nearby
 * ("No Parabens, Glycerin, or Sugar" is a negation). Returns a short excerpt,
 * or null when the text does not contradict the claim.
 */
function contradictingMention(claim: LubeClaim, text: string, quote: string): string | null {
  const re = CLAIM_INGREDIENT[claim]
  if (!re || !text) return null
  const norm = normalizeQuoteText(text)
  const q = normalizeQuoteText(quote)
  const quoteSpans: Array<[number, number]> = []
  if (q) for (let i = norm.indexOf(q); i >= 0; i = norm.indexOf(q, i + 1)) quoteSpans.push([i, i + q.length])
  re.lastIndex = 0
  for (let m = re.exec(norm); m; m = re.exec(norm)) {
    const start = m.index
    const end = start + m[0].length
    if (quoteSpans.some(([a, b]) => start >= a && end <= b)) continue
    const before = norm.slice(Math.max(0, start - 30), start)
    const after = norm.slice(end, end + 6)
    if (NEGATION_BEFORE.test(before) || NEGATION_AFTER.test(after)) continue
    return norm.slice(Math.max(0, start - 20), Math.min(norm.length, end + 20)).trim()
  }
  return null
}

// ---------------------------------------------------------------------------
// Ingredient sweeps over the cleaned maker text
// ---------------------------------------------------------------------------

/** True when a mention at [start, end) of `text` is negated nearby ("no mineral oil", "oil-free"). */
function negatedAt(text: string, start: number, end: number): boolean {
  const before = text.slice(Math.max(0, start - 30), start)
  const after = text.slice(end, end + 8)
  return /\b(no|non|free of|without|zero|0%)\s+(?:[\w-]+\s+){0,2}$/i.test(before) || /^[\s-]*(free|0%)/i.test(after)
}

const PEG_CASTOR = /\bPEG-?\s?\d+\s+hydrogenated\s+castor\s+oil\b/gi

// Words that can sit before "oil" without naming an oil ingredient.
const NOT_AN_OIL = new Set([
  'no', 'non', 'an', 'a', 'the', 'any', 'of', 'other', 'our', 'your', 'and', 'or', 'with', 'like', 'than', 'from', 'in',
  'as', 'is', 'than', 'this', 'that', 'its', 'massage', 'body', 'silicone', 'hair', 'motor', 'best', 'all', 'warming',
  'sensual', 'luxurious', 'pure', 'natural', 'premium', 'edible', 'kissable', 'flavored', 'scented', 'unscented', 'bath',
  'dry', 'skin', 'an', 'new', 'nourishing', 'light', 'lightweight', 'rich', 'aromatic', 'aromatherapy', 'stimulating',
  'arousal', 'pleasure', 'intimate', 'personal', 'cooling', 'tingling', 'organic', 'vegan',
])

const OIL_PATTERNS: RegExp[] = [
  /\b(?:shea|cocoa|cacao|theobroma cacao seed|mango(?: seed)?|murumuru(?: seed)?|kokum(?: seed)?|illipe|avocado|almond|coconut|cupuacu|babassu|hemp(?: seed)?|butyrospermum parkii)(?: seed| kernel| nut| fruit)? butter\b/gi,
  /\b(?:caprylic\/capric triglycerides?|triglycerides?|tricaprylin)\b/gi,
  /\b(?:mineral oil|petrolatum|petroleum jelly|lanolin)\b/gi,
  /\b([a-z]+)(?:[ -](?:seed|kernel|nut|fruit|leaf|flower|peel|berry|bud|root))? oil\b/gi,
]

/**
 * The first oil ingredient named in the maker's text, as the verbatim
 * phrase, or null. Butters, triglycerides, tricaprylin, mineral oil,
 * petrolatum, lanolin and any seed, kernel or plant oil count. Negated
 * mentions and base phrases ("oil-based") do not. PEG-n hydrogenated castor
 * oil is a water-soluble solubilizer and is exempt by exact name; plain
 * hydrogenated castor oil counts.
 */
export function sweepOilIngredient(text: string): string | null {
  if (!text) return null
  const exempt: Array<[number, number]> = []
  PEG_CASTOR.lastIndex = 0
  for (let m = PEG_CASTOR.exec(text); m; m = PEG_CASTOR.exec(text)) exempt.push([m.index, m.index + m[0].length])
  let best: { at: number; phrase: string } | null = null
  for (const re of OIL_PATTERNS) {
    re.lastIndex = 0
    for (let m = re.exec(text); m; m = re.exec(text)) {
      const start = m.index
      const end = start + m[0].length
      if (exempt.some(([a, b]) => start >= a && end <= b)) continue
      if (negatedAt(text, start, end)) continue
      if (/^[\s-]*based\b/i.test(text.slice(end, end + 8))) continue
      if (m[1] !== undefined && NOT_AN_OIL.has(m[1].toLowerCase())) continue
      if (!best || start < best.at) best = { at: start, phrase: m[0] }
      break
    }
  }
  return best ? best.phrase : null
}

/** True when the quote's only oil is the allowlisted PEG-n hydrogenated castor oil. */
function isPegCastorOnly(quote: string): boolean {
  PEG_CASTOR.lastIndex = 0
  if (!PEG_CASTOR.test(quote)) return false
  PEG_CASTOR.lastIndex = 0
  return sweepOilIngredient(quote) === null
}

/** True when the text names glycerin or glycerine, not negated. */
function namesGlycerin(text: string): boolean {
  const re = /\bglycerine?\b/gi
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (!negatedAt(text, m.index, m.index + m[0].length)) return true
  }
  return false
}

const SCENT_INGREDIENT =
  /\b(?:fragrance|parfum|perfume|essential oils?|(?:vanilla|lavender|rose|peppermint|spearmint|mint|orange|lemon|lime|citrus|bergamot|jasmine|ylang[ -]ylang|sandalwood|strawberry|cherry|raspberry|cinnamon|eucalyptus)(?: bean| leaf| flower| peel)? (?:extract|oil))\b/gi

/** The first scent ingredient named in the text (not negated), or null. */
function scentIngredientMention(text: string): string | null {
  SCENT_INGREDIENT.lastIndex = 0
  for (let m = SCENT_INGREDIENT.exec(text); m; m = SCENT_INGREDIENT.exec(text)) {
    if (!negatedAt(text, m.index, m.index + m[0].length)) return m[0]
  }
  return null
}

const EXCLUDED_KIND_WORDS = /delay|numbing|desensitiz|moisturiz|balm|arousal|stimulat|enhanc|tighten|relax|serum/i

/** True when the title itself says what the product is, with no word of an excluded kind. */
export function titleStatesKind(title: string, kind: LubeKind): boolean {
  if (EXCLUDED_KIND_WORDS.test(title)) return false
  if (kind === 'lubricant') return /\b(lube|lubes|lubricant|lubricants|glide)\b/i.test(title)
  if (kind === 'massage_oil') return /\bmassage\b/i.test(title) && /\b(oil|oils|lotion|cream)\b/i.test(title)
  if (kind === 'massage_candle') return /\bcandles?\b/i.test(title)
  return false
}

function hasFlavorValue(values: string[]): boolean {
  return values.some(v => !UNFLAVORED.has(v))
}

/** Flavor agreement. The tag reading "flavored" agrees with any real flavor. */
function sameFlavor(a: string, b: string): boolean {
  if (a === 'flavored' || b === 'flavored') {
    const other = a === 'flavored' ? b : a
    return !UNFLAVORED.has(other.trim().toLowerCase())
  }
  return sameText(a, b)
}

// ---------------------------------------------------------------------------
// Hash
// ---------------------------------------------------------------------------

function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null'
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`
  const obj = v as Record<string, unknown>
  return `{${Object.keys(obj)
    .filter(k => obj[k] !== undefined)
    .sort()
    .map(k => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`
}

/** 64-bit FNV-1a as two 32-bit lanes. Not cryptographic; it only detects change. */
function fnv64(s: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0xcbf29ce4
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ ch, 0x01000193 ^ 0x5bd1e995) >>> 0
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}

const REVIEWER_METADATA = new Set(['reviewedBy', 'evidence', 'kindEvidence', 'kindReviewedBy'])

/** Drop reviewer metadata at every depth. */
function withoutReviewerMetadata(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v
  if (Array.isArray(v)) return v.map(withoutReviewerMetadata)
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (!REVIEWER_METADATA.has(k)) out[k] = withoutReviewerMetadata(x)
  }
  return out
}

/**
 * Stable hash over the facts. Key order does not matter. Deliberately left
 * out: `hash`, `derivedAt` and reviewer metadata (reviewedBy, evidence,
 * kindEvidence, kindReviewedBy, and who dismissed what and when). Stored lines
 * are invalidated by fact changes, not by who reviewed them. Which fields are
 * dismissed is kept, because it changes what is open for review.
 */
export function factsHash(facts: LubeFacts): string {
  const { hash: _h, derivedAt: _d, dismissed, ...rest } = facts
  const dismissedFields = (dismissed ?? []).map(d => d.field).sort()
  return fnv64(stableStringify({ ...(withoutReviewerMetadata(rest) as object), dismissedFields }))
}

// ---------------------------------------------------------------------------
// Derived tags (design 7.4)
// ---------------------------------------------------------------------------

function tagWorthy(f: { source: FactSource; confidence: Confidence } | null | undefined): boolean {
  return !!f && (f.confidence === 'high' || f.source === 'reviewed')
}

const tagValue = (s: string) => s.replace(/_/g, '-')

/**
 * Tags a product should carry, from its facts. `lube-kind:` for every kind
 * except excluded. Base, use, flavored and sensation tags only for kinds that
 * can be a pick, and only from agreed (high) or reviewed facts, so a cleaner
 * or condom never lands in a lube collection. `lube-review` while items are open.
 */
export function derivedTagsFor(facts: LubeFacts): string[] {
  const P = LUBE_TAG_PREFIXES
  const out: string[] = []
  if (facts.kind !== 'excluded') out.push(P.kind + tagValue(facts.kind))
  if (PICKABLE_KINDS.includes(facts.kind)) {
    if (tagWorthy(facts.base)) out.push(P.base + facts.base!.value)
    for (const u of LUBE_USES) if (tagWorthy(facts.uses[u])) out.push(P.use + u)
    if (tagWorthy(facts.flavor) && !UNFLAVORED.has(facts.flavor!.value.trim().toLowerCase())) out.push(P.flavored)
    for (const s of SENSATIONS) if (tagWorthy(facts.sensations[s])) out.push(P.sensation + s)
  }
  if (facts.review.length > 0) out.push(P.review)
  return out
}
