/**
 * Lube picker: the rules engine.
 *
 * Design: docs/store-team/lube-picker-design.md, sections 4, 5, 6, 8 and 15.
 *
 * Pure: facts and answers in, a pick, alternates, a filtered list and
 * pairings out. No I/O and no server imports, so the page, the toy page link,
 * the cart drawer and, later, text and phone can all share it. The rule tables
 * of section 6.1 and 6.2 live here as data and nowhere else.
 *
 * The engine never writes a customer-facing sentence. It emits rule ids,
 * line keys and reason keys; the words live in lube-lines.ts.
 *
 * Order of decisions: hard exclusions, then eligibility (maker-labeled ahead
 * of rule-derived), then fit to the answers, then completeness of facts, then
 * stock depth, then a stable tie-break on handle. Margin and price are never
 * inputs.
 */

import {
  isLubeFacts,
  isPickable,
  LUBE_BASES,
  LUBE_CLAIMS,
  SENSATIONS,
  THICKNESSES,
  type CondomStatus,
  type Fact,
  type LubeBase,
  type LubeClaim,
  type LubeFacts,
  type LubeUse,
  type Sensation,
  type Thickness,
} from './lube-facts'
import {
  FOR_ANSWERS,
  type ForAnswer,
  type NeedAnswer,
  type LubeAnswers,
  type LubeFactRow,
  type LubeIndex,
  type LubeIndexProduct,
  type LubeLaunchGate,
  type LubePairing,
  type LubeResult,
  type LubeResultProduct,
  type LubeRuleId,
  type MaterialAnswer,
  type ToyMaterialClass,
} from './lube-types'

// ---------------------------------------------------------------------------
// Rule tables (section 6). The only place these rules exist.
// ---------------------------------------------------------------------------

/**
 * Condoms, section 6.1. "Condoms" means latex.
 *  - pick: eligible to be the pick.
 *  - list: in the maker-silent list only, never the pick or an alternate (D1).
 *  - never: left out.
 * On top of this table: any oil in the ingredient list, and every massage oil
 * or candle, is never shown with condoms [firm].
 */
export const CONDOM_RULES: Record<LubeBase, Record<CondomStatus, 'pick' | 'list' | 'never'>> = {
  water: { labeled_yes: 'pick', derived: 'list', labeled_no: 'never', unknown: 'never' },
  silicone: { labeled_yes: 'pick', derived: 'list', labeled_no: 'never', unknown: 'never' },
  // Hybrid: only when the maker labels it for latex condoms.
  hybrid: { labeled_yes: 'pick', derived: 'never', labeled_no: 'never', unknown: 'never' },
  // Oil-based: never [firm].
  oil: { labeled_yes: 'never', derived: 'never', labeled_no: 'never', unknown: 'never' },
}

/**
 * Toys, section 6.2. Toy material against lube base.
 *  - yes: allowed.
 *  - no: left out.
 *  - labeled: allowed only when the maker labels the lube toy-compatible.
 */
export const TOY_RULES: Record<ToyMaterialClass, Record<LubeBase, 'yes' | 'no' | 'labeled'>> = {
  silicone: {
    water: 'yes', // [firm]
    silicone: 'no', // [cautious default]
    hybrid: 'no', // [cautious default]
    oil: 'labeled', // only if the maker labels it toy-compatible
  },
  soft: {
    // TPE, TPR, jelly, PVC, rubber, skin-like blends
    water: 'yes', // [firm]
    silicone: 'no', // [cautious default]
    hybrid: 'no', // [cautious default]
    oil: 'no', // [firm]
  },
  hard: {
    // ABS plastic, glass, steel
    water: 'yes',
    silicone: 'yes',
    hybrid: 'yes',
    oil: 'yes', // [firm]
  },
  stone: {
    water: 'yes',
    silicone: 'labeled',
    hybrid: 'labeled',
    oil: 'labeled',
  },
  unknown: {
    // not on file, or on file from before the first-party gate
    water: 'yes',
    silicone: 'no',
    hybrid: 'no',
    oil: 'no',
  },
}

/** Strictness of toy material, most restrictive first. */
export const TOY_STRICTNESS: readonly ToyMaterialClass[] = ['unknown', 'soft', 'silicone', 'stone', 'hard']

/** The customer's own material answer, mapped to the table's classes. */
export const MATERIAL_ANSWER_CLASS: Record<MaterialAnswer, ToyMaterialClass> = {
  silicone: 'silicone',
  soft: 'soft',
  hard: 'hard',
  unsure: 'unknown',
}

/**
 * Claims a sensitive or dryness answer accepts. Paraben-free does not qualify
 * (accuracy review, 2026-12-21).
 */
export const PLAIN_FORMULA_CLAIMS: readonly LubeClaim[] = ['glycerin_free', 'fragrance_free']

/**
 * Need answers open in this release. "conceive" is closed: one product
 * qualified, from a loose quote. Its logic stays in place behind this list so
 * it can be opened by adding it here.
 */
export const OPEN_NEED_ANSWERS: readonly NeedAnswer[] = ['sensitive', 'dryness']

function needIsOpen(need: NeedAnswer): boolean {
  return OPEN_NEED_ANSWERS.includes(need)
}

/** Every rule id, in the order the result lists them (most restrictive first). */
export const LUBE_RULE_IDS = [
  'condoms-oil-never',
  'condoms-hybrid-labeled-only',
  'condoms-labeled',
  'condoms-derived',
  'toy-unknown',
  'toy-soft',
  'toy-silicone',
  'toy-stone',
  'toy-hard',
  'oral-labeled-only',
  'massage-external-only',
  'need-labeled-only',
  'anal-no-sensation',
  'shower-silicone-first',
  'sensation-opt-in',
] as const satisfies readonly LubeRuleId[]

// Compile-time check that LUBE_RULE_IDS covers every LubeRuleId.
type MissingRule = Exclude<LubeRuleId, (typeof LUBE_RULE_IDS)[number]>
const _allRulesListed: MissingRule extends never ? true : never = true
void _allRulesListed

/** Every fact row line key the engine can emit. lube-lines.ts has a line for each. */
export const LUBE_FACT_LINE_KEYS = [
  'condoms.labeled-latex',
  'condoms.labeled',
  'condoms.derived',
  'condoms.unknown',
  'toys.labeled',
  'toys.rule',
  'claim.labeled',
  'claim.unknown',
  'flavor.stated',
  'flavor.unknown',
  'use.labeled',
  'use.unknown',
  'use.external',
  'candle.wax',
  'base.stated',
  'base.unknown',
] as const
export type LubeFactLineKey = (typeof LUBE_FACT_LINE_KEYS)[number]

/** Every pairing reason key the engine can emit. */
export const LUBE_PAIRING_REASON_KEYS = ['cleaner-toy', 'condoms-latex'] as const
export type LubePairingReasonKey = (typeof LUBE_PAIRING_REASON_KEYS)[number]

/** Editorial pins: a product handle per situation. "default" is the no-answer pick. */
export type LubePins = Partial<Record<ForAnswer | 'default', string>>

type EmptyCause = NonNullable<LubeResult['emptyCause']>

/** Answers dropped one at a time, least fundamental first, to find what emptied the result. */
const DROP_ORDER: readonly EmptyCause[] = [
  'brand',
  'claims',
  'sensation',
  'flavored',
  'feel',
  'need',
  'material',
  'with',
  'for',
]

/** The minimum count of in-stock eligible products carrying a fact before its chip is offered. */
export const REFINEMENT_MIN = 3

// ---------------------------------------------------------------------------
// Small fact helpers
// ---------------------------------------------------------------------------

/** A fact the label carries: present and not derived by a rule. */
function labeled(f: Fact<unknown> | null | undefined): boolean {
  return !!f && f.source !== 'rule'
}

function isMassageKind(f: LubeFacts): boolean {
  return f.kind === 'massage_oil' || f.kind === 'massage_candle'
}

function hasSensation(f: LubeFacts): boolean {
  return SENSATIONS.some((s) => labeled(f.sensations[s]))
}

function isFlavored(f: LubeFacts): boolean {
  const v = f.flavor?.value?.trim().toLowerCase()
  return !!v && v !== 'unflavored' && v !== 'none'
}

/** True when flavor has an open review item. */
function flavorInDoubt(f: LubeFacts): boolean {
  return Array.isArray(f.review) && f.review.some((r) => r.field === 'flavor')
}

/** Flavored, or flavor in doubt. Used wherever a flavored product is excluded. */
function flavoredOrInDoubt(f: LubeFacts): boolean {
  return isFlavored(f) || flavorInDoubt(f)
}

/** The facts builder adds `namesGlycerin`; read it defensively until it is on the type. */
function namesGlycerin(f: LubeFacts): boolean {
  return (f as LubeFacts & { namesGlycerin?: unknown }).namesGlycerin === true
}

/**
 * Maker-labeled toy compatibility. Only the toy-compatibility fact counts:
 * `uses.toy` is a use phrase (for example "large anal toys"), not a label.
 */
function toyLabeledYes(f: LubeFacts): boolean {
  return f.toyCompat?.value === 'yes' && labeled(f.toyCompat)
}

/** The condom label names latex. A label that says "condoms" alone does not. */
function condomQuoteNamesLatex(f: LubeFacts): boolean {
  return typeof f.condom.quote === 'string' && /\blatex\b/i.test(f.condom.quote)
}

/** The plain-formula claims the label carries, in table order. */
function plainClaims(f: LubeFacts): LubeClaim[] {
  return PLAIN_FORMULA_CLAIMS.filter((c) => labeled(f.claims[c]))
}

/** The labeled use a "for" answer reads. Solo has no use of its own on a label. */
function useOf(forA: ForAnswer | undefined): LubeUse | null {
  if (!forA || forA === 'solo') return null
  return forA
}

function completeness(f: LubeFacts): number {
  let n = 0
  if (f.base) n++
  if (f.containsOil) n++
  if (f.thickness) n++
  if (f.flavor) n++
  if (f.scent) n++
  if (f.toyCompat) n++
  if (f.condom.status !== 'unknown') n++
  n += Object.keys(f.uses).length
  return n
}

function firstAvailableVariant(p: LubeIndexProduct): number {
  const i = p.variants.findIndex((v) => v.available)
  return i < 0 ? 0 : i
}

/** Second smallest available size when sizes are reliable and there is a choice, else the first available. */
export function defaultVariantIndex(p: LubeIndexProduct): number {
  const available = p.variants.map((v, i) => (v.available ? i : -1)).filter((i) => i >= 0)
  const second = available[1]
  if (p.sizesReliable && second !== undefined) return second
  return firstAvailableVariant(p)
}

/**
 * The strictest material among carried toy handles. A handle absent from the
 * map is not a toy and is ignored. Null when none of the handles is a toy.
 */
export function strictestToyMaterial(
  handles: string[],
  toyMaterials: Record<string, ToyMaterialClass>,
): ToyMaterialClass | null {
  let best: ToyMaterialClass | null = null
  for (const h of handles) {
    const m = Object.prototype.hasOwnProperty.call(toyMaterials, h) ? toyMaterials[h] : undefined
    if (!m) continue
    if (best === null || TOY_STRICTNESS.indexOf(m) < TOY_STRICTNESS.indexOf(best)) best = m
  }
  return best
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

interface Ctx {
  answers: LubeAnswers
  forA: ForAnswer | undefined
  massage: boolean
  condoms: boolean
  toyMaterial: ToyMaterialClass | null
  carriedToy: boolean
  sensationAsked: boolean
  noAnswers: boolean
}

function buildCtx(index: LubeIndex, answers: LubeAnswers): Ctx {
  const massage = answers.for === 'massage'
  // The "with" answer is ignored on the massage branch, and so is the toy:
  // massage oils and candles are external only and never go with a toy.
  const withA = massage ? undefined : answers.with
  const carried = strictestToyMaterial(answers.toys ?? [], index.toyMaterials)
  let toyMaterial: ToyMaterialClass | null = null
  if (!massage) {
    if (carried) toyMaterial = carried
    else if (withA === 'toy' || withA === 'both') {
      toyMaterial = answers.material ? MATERIAL_ANSWER_CLASS[answers.material] : 'unknown'
    }
  }
  const noAnswers =
    !answers.for &&
    !answers.with &&
    !answers.material &&
    carried === null &&
    !answers.feel &&
    answers.flavored === undefined &&
    !answers.sensation &&
    (answers.claims ?? []).length === 0 &&
    !answers.need &&
    !answers.brand
  return {
    answers,
    forA: answers.for,
    massage,
    condoms: withA === 'condoms' || withA === 'both',
    toyMaterial,
    carriedToy: !massage && carried !== null,
    sensationAsked: !!answers.sensation,
    noAnswers,
  }
}

// ---------------------------------------------------------------------------
// Assessment: hard exclusions, then answer filters
// ---------------------------------------------------------------------------

type Assessed =
  | { status: 'out' }
  | { status: 'eligible' | 'silent'; condomLabeled: boolean; toyLabeled: boolean }

const OUT: Assessed = { status: 'out' }

interface AssessOpts {
  /** Apply feel, flavored, sensation, claims and brand. Off when counting refinement chips. */
  refinements: boolean
}

function assess(p: LubeIndexProduct, ctx: Ctx, opts: AssessOpts): Assessed {
  const f = p.facts
  // A product with no valid facts never appears (acceptance test 10).
  if (!isLubeFacts(f) || !isPickable(f) || !p.inStock) return OUT

  // Massage branch: massage oils and candles only. Everywhere else they are out.
  const massageKind = isMassageKind(f)
  if (ctx.massage !== massageKind) return OUT

  // A lubricant with no known base is never shown, for any answer.
  if (!massageKind && !f.base) return OUT

  // Condoms, 6.1.
  let silent = false
  let condomLabeled = false
  if (ctx.condoms) {
    if (f.containsOil?.value === true) return OUT
    if (!f.base) return OUT
    const v = CONDOM_RULES[f.base.value][f.condom.status]
    if (v === 'never') return OUT
    if (v === 'list') silent = true
    else condomLabeled = true
  }

  // Toys, 6.2.
  let toyLabeled = false
  if (ctx.toyMaterial) {
    if (f.toyCompat?.value === 'no') return OUT
    if (!f.base) return OUT
    const v = TOY_RULES[ctx.toyMaterial][f.base.value]
    toyLabeled = toyLabeledYes(f)
    if (v === 'no') return OUT
    if (v === 'labeled' && !toyLabeled) return OUT
  }

  // By use, 6.3.
  const forA = ctx.forA
  if (forA === 'oral' && !labeled(f.uses.oral)) return OUT
  if ((forA === 'vaginal' || forA === 'anal') && flavoredOrInDoubt(f) && !labeled(f.uses[forA])) return OUT

  const sens = hasSensation(f)
  const need = ctx.answers.need
  if (need) {
    if (sens) return OUT
    if (need === 'conceive') {
      if (!labeled(f.claims.conception)) return OUT
    } else {
      if (plainClaims(f).length === 0) return OUT
      if (flavoredOrInDoubt(f)) return OUT
      if (f.containsOil?.value === true) return OUT
      if (namesGlycerin(f)) return OUT
    }
  }
  if (opts.refinements && forA === 'anal' && sens && !ctx.sensationAsked) return OUT

  if (opts.refinements) {
    const a = ctx.answers
    if (a.feel && f.thickness?.value !== a.feel) return OUT
    if (a.flavored === true && !isFlavored(f)) return OUT
    if (a.flavored === false && isFlavored(f)) return OUT
    if (a.sensation && !labeled(f.sensations[a.sensation])) return OUT
    for (const c of a.claims ?? []) if (!labeled(f.claims[c])) return OUT
    if (a.brand && p.brand.trim().toLowerCase() !== a.brand.trim().toLowerCase()) return OUT
  }

  return { status: silent ? 'silent' : 'eligible', condomLabeled, toyLabeled }
}

// ---------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------

const BASE_ORDER_DEFAULT: readonly LubeBase[] = ['water', 'silicone', 'hybrid', 'oil']

const BASE_ORDER: Record<string, readonly LubeBase[]> = {
  default: ['water', 'silicone', 'hybrid', 'oil'],
  vaginal: ['water', 'silicone', 'hybrid', 'oil'],
  solo: ['water', 'silicone', 'hybrid', 'oil'],
  oral: ['water', 'silicone', 'hybrid', 'oil'],
  shower: ['silicone', 'hybrid', 'water', 'oil'],
  massage: ['oil', 'hybrid', 'silicone', 'water'],
}

function baseRank(f: LubeFacts, forA: ForAnswer | undefined): number {
  const b = f.base?.value
  if (!b) return 9
  if (forA === 'anal') {
    // Thick silicone or hybrid first, otherwise thick water-based.
    const thick = f.thickness?.value === 'thick' ? 0 : 1
    const tier = b === 'silicone' || b === 'hybrid' ? 0 : b === 'water' ? 1 : 2
    return tier * 2 + thick
  }
  const order = BASE_ORDER[forA ?? 'default'] ?? BASE_ORDER_DEFAULT
  return order.indexOf(b)
}

interface Ranked {
  p: LubeIndexProduct
  key: Array<number | string>
  sens: boolean
}

function rankKey(p: LubeIndexProduct, a: Extract<Assessed, { status: 'eligible' | 'silent' }>, ctx: Ctx): Ranked {
  const f = p.facts
  const sens = hasSensation(f)
  // 1. Eligibility: maker-labeled compatibility ahead of rule-derived.
  const eligibility = (ctx.condoms && !a.condomLabeled ? 1 : 0) + (ctx.toyMaterial && !a.toyLabeled ? 1 : 0)
  // 2. Fit to the answers.
  const sensPenalty = sens && !ctx.sensationAsked ? 1 : 0
  const massageKindRank = ctx.massage ? (f.kind === 'massage_oil' ? 0 : 1) : 0
  const use = ctx.massage ? null : useOf(ctx.forA)
  const useLabeled = use ? (labeled(f.uses[use]) ? 0 : 1) : 0
  // 3. Completeness, 4. stock depth (both descending), 5. handle.
  return {
    p,
    sens,
    key: [
      eligibility,
      sensPenalty,
      massageKindRank,
      baseRank(f, ctx.forA),
      useLabeled,
      -completeness(f),
      -Math.max(0, p.stock),
      p.handle,
    ],
  }
}

function compareKeys(x: Ranked, y: Ranked): number {
  for (let i = 0; i < x.key.length; i++) {
    const a = x.key[i]
    const b = y.key[i]
    if (a === b) continue
    if (typeof a === 'number' && typeof b === 'number') return a - b
    return String(a) < String(b) ? -1 : 1
  }
  return 0
}

// ---------------------------------------------------------------------------
// Fact rows
// ---------------------------------------------------------------------------

function factRows(p: LubeIndexProduct, ctx: Ctx): LubeFactRow[] {
  const f = p.facts
  const rows: LubeFactRow[] = []
  const base = f.base?.value
  const massageKind = isMassageKind(f)

  if (ctx.condoms && !massageKind) {
    if (f.condom.status === 'labeled_yes')
      rows.push({
        label: 'condoms',
        tone: 'stated',
        lineKey: condomQuoteNamesLatex(f) ? 'condoms.labeled-latex' : 'condoms.labeled',
      })
    else if (f.condom.status === 'derived' && base)
      rows.push({ label: 'condoms', tone: 'rule', lineKey: 'condoms.derived', vars: { base } })
    else rows.push({ label: 'condoms', tone: 'unknown', lineKey: 'condoms.unknown' })
  }

  if (ctx.toyMaterial && !massageKind) {
    if (toyLabeledYes(f)) {
      rows.push({ label: 'toys', tone: 'stated', lineKey: 'toys.labeled', vars: { material: ctx.toyMaterial } })
    } else if (base) {
      rows.push({ label: 'toys', tone: 'rule', lineKey: 'toys.rule', vars: { base, material: ctx.toyMaterial } })
    }
  }

  const need = ctx.answers.need
  if (need) {
    // Name every qualifying claim the label carries, comma-separated in `claim`.
    const claims: LubeClaim[] =
      need === 'conceive' ? (labeled(f.claims.conception) ? ['conception'] : []) : plainClaims(f)
    if (claims.length > 0) {
      rows.push({ label: 'claim', tone: 'stated', lineKey: 'claim.labeled', vars: { claim: claims.join(',') } })
    }
  } else if ((ctx.answers.claims ?? []).length > 0) {
    const claim = ctx.answers.claims[0] as LubeClaim
    if (labeled(f.claims[claim])) rows.push({ label: 'claim', tone: 'stated', lineKey: 'claim.labeled', vars: { claim } })
    else rows.push({ label: 'claim', tone: 'unknown', lineKey: 'claim.unknown', vars: { claim } })
  }

  const flavorRow = (): LubeFactRow =>
    f.flavor
      ? { label: 'flavor', tone: 'stated', lineKey: 'flavor.stated', vars: { flavor: f.flavor.value } }
      : { label: 'flavor', tone: 'unknown', lineKey: 'flavor.unknown' }

  const use = useOf(ctx.forA)
  const useRow = (u: LubeUse): LubeFactRow =>
    labeled(f.uses[u])
      ? { label: 'use', tone: 'stated', lineKey: 'use.labeled', vars: { use: u } }
      : { label: 'use', tone: 'unknown', lineKey: 'use.unknown', vars: { use: u } }

  if (massageKind) {
    rows.push({ label: 'use', tone: 'rule', lineKey: 'use.external' })
    // A candle pick carries the wax temperature line.
    if (f.kind === 'massage_candle') rows.push({ label: 'use', tone: 'rule', lineKey: 'candle.wax' })
  } else if (ctx.forA === 'oral' || ctx.answers.flavored !== undefined) {
    rows.push(flavorRow())
    if (use) rows.push(useRow(use))
  } else if (use) {
    rows.push(useRow(use))
  }

  // Fill with base, then flavor.
  if (rows.length < 3) {
    rows.push(
      base
        ? { label: 'base', tone: 'stated', lineKey: 'base.stated', vars: { base } }
        : { label: 'base', tone: 'unknown', lineKey: 'base.unknown' },
    )
  }
  if (rows.length < 3 && !rows.some((r) => r.label === 'flavor') && !massageKind) rows.push(flavorRow())

  return rows.slice(0, 3)
}

function toResultProduct(p: LubeIndexProduct, ctx: Ctx): LubeResultProduct {
  const rows = factRows(p, ctx)
  const compat = rows.filter((r) => r.label === 'condoms' || r.label === 'toys' || r.label === 'use' || r.label === 'claim')
  return {
    product: p,
    factRows: rows,
    makerLabeled: compat.every((r) => r.tone === 'stated'),
    defaultVariantIndex: defaultVariantIndex(p),
  }
}

// ---------------------------------------------------------------------------
// Default pick qualification (section 8, acceptance test 6)
// ---------------------------------------------------------------------------

/**
 * The no-answer default passes every rule under the strictest answers:
 * water-based, maker-labeled for latex condoms, no sensation effect, no oil in
 * the ingredients, not labeled against toys, not flavored.
 */
export function qualifiesAsDefault(p: LubeIndexProduct): boolean {
  const f = p.facts
  if (!isLubeFacts(f) || f.kind !== 'lubricant' || !p.inStock) return false
  return (
    f.base?.value === 'water' &&
    f.condom.status === 'labeled_yes' &&
    f.containsOil?.value !== true &&
    f.toyCompat?.value !== 'no' &&
    !hasSensation(f) &&
    !flavoredOrInDoubt(f)
  )
}

// ---------------------------------------------------------------------------
// Pairings (section 5.4, first release: cleaner and condoms only)
// ---------------------------------------------------------------------------

function bestPairing(index: LubeIndex, test: (f: LubeFacts) => boolean): LubeIndexProduct | null {
  const c = index.products
    .filter((p) => isLubeFacts(p.facts) && test(p.facts) && p.inStock && p.variants.some((v) => v.available))
    .sort((a, b) => b.stock - a.stock || (a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : 0))
  return c[0] ?? null
}

function toPairing(p: LubeIndexProduct, slot: LubePairing['slot'], reasonKey: LubePairingReasonKey): LubePairing {
  const v = p.variants.find((x) => x.available) ?? p.variants[0]
  return {
    slot,
    kind: p.facts.kind,
    handle: p.handle,
    title: p.title,
    brand: p.brand,
    imageUrl: p.imageUrl,
    price: v?.price ?? p.price,
    variantId: v?.id ?? '',
    reasonKey,
  }
}

function pairings(index: LubeIndex, ctx: Ctx, pick: LubeIndexProduct | null): LubePairing[] {
  if (!pick || ctx.massage) return []
  const out: LubePairing[] = []
  if (ctx.toyMaterial) {
    const cleaner = bestPairing(index, (f) => f.kind === 'toy_cleaner')
    if (cleaner) out.push(toPairing(cleaner, 'cleaner', 'cleaner-toy'))
  }
  // The pick already passed 6.1 when condoms are in play; check again so a
  // pairing can never sit beside a pick that fails it.
  const pf = pick.facts
  const pickPassesCondoms =
    !!pf.base && pf.containsOil?.value !== true && CONDOM_RULES[pf.base.value][pf.condom.status] === 'pick'
  if (ctx.condoms && pickPassesCondoms) {
    const condom = bestPairing(index, (f) => f.kind === 'condom' && f.condomMaterial?.value === 'latex')
    if (condom) out.push(toPairing(condom, 'condoms', 'condoms-latex'))
  }
  // The "toy" slot is left unfilled in the first release.
  return out.slice(0, 3)
}

// ---------------------------------------------------------------------------
// Refinement chips
// ---------------------------------------------------------------------------

function refinements(index: LubeIndex, ctx: Ctx): LubeResult['refinements'] {
  const pool = index.products.filter((p) => assess(p, ctx, { refinements: false }).status === 'eligible')
  const count = (pred: (p: LubeIndexProduct) => boolean) => pool.filter(pred).length >= REFINEMENT_MIN
  const brandCounts = new Map<string, number>()
  for (const p of pool) brandCounts.set(p.brand, (brandCounts.get(p.brand) ?? 0) + 1)
  return {
    feel: THICKNESSES.filter((t: Thickness) => count((p) => p.facts.thickness?.value === t)),
    flavored: count((p) => isFlavored(p.facts)),
    sensations: SENSATIONS.filter((s: Sensation) => count((p) => labeled(p.facts.sensations[s]))),
    claims: LUBE_CLAIMS.filter(
      (c: LubeClaim) =>
        (c !== 'conception' || needIsOpen('conceive')) && count((p) => labeled(p.facts.claims[c])),
    ),
    brands: [...brandCounts.entries()]
      .filter(([b, n]) => b.trim() !== '' && n >= REFINEMENT_MIN)
      .map(([b]) => b)
      .sort(),
    bases: LUBE_BASES.filter((b: LubeBase) => count((p) => p.facts.base?.value === b)),
    // A need chip counts the products that stay eligible with that need answered.
    needs: OPEN_NEED_ANSWERS.filter((n) => {
      const withNeed: Ctx = { ...ctx, answers: { ...ctx.answers, need: n } }
      return index.products.filter((p) => assess(p, withNeed, { refinements: false }).status === 'eligible').length >= REFINEMENT_MIN
    }),
  }
}

// ---------------------------------------------------------------------------
// Rules that shaped the result
// ---------------------------------------------------------------------------

function rulesFor(ctx: Ctx, silentCount: number): LubeRuleId[] {
  const set = new Set<LubeRuleId>()
  if (ctx.condoms) {
    set.add('condoms-oil-never')
    set.add('condoms-hybrid-labeled-only')
    set.add('condoms-labeled')
    if (silentCount > 0) set.add('condoms-derived')
  }
  if (ctx.toyMaterial) set.add(`toy-${ctx.toyMaterial}` as LubeRuleId)
  if (ctx.forA === 'oral') set.add('oral-labeled-only')
  if (ctx.massage) set.add('massage-external-only')
  if (ctx.answers.need) set.add('need-labeled-only')
  if (ctx.forA === 'anal' && !ctx.sensationAsked) set.add('anal-no-sensation')
  if (ctx.forA === 'shower') set.add('shower-silicone-first')
  if (!ctx.sensationAsked && !ctx.massage) set.add('sensation-opt-in')
  return LUBE_RULE_IDS.filter((r) => set.has(r))
}

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

interface CoreOpts {
  pins?: LubePins | undefined
  findCause: boolean
}

/** The result for a closed answer that arrived in a URL anyway. */
function closedResult(ctx: Ctx, cause: EmptyCause): LubeResult {
  return {
    pick: null,
    alternates: [],
    list: [],
    listMakerSilent: [],
    emptyCause: cause,
    pairings: [],
    rules: [],
    toyMaterial: ctx.toyMaterial,
    toyMaterialUnknown: ctx.carriedToy && ctx.toyMaterial === 'unknown',
    showClinicianLine: false,
    showShowerNote: false,
    refinements: { feel: [], flavored: false, sensations: [], claims: [], brands: [], bases: [], needs: [] },
  }
}

function core(index: LubeIndex, answers: LubeAnswers, opts: CoreOpts): LubeResult {
  const ctx = buildCtx(index, answers)

  // Closed in this release: trying to conceive, by need or by the claim chip.
  if (answers.need && !needIsOpen(answers.need)) return closedResult(ctx, 'need')
  if ((answers.claims ?? []).includes('conception') && !needIsOpen('conceive')) return closedResult(ctx, 'claims')

  // Massage oils and candles never go with condoms: nothing fits, and the
  // page names the rule with links to drop either answer.
  if (ctx.massage && (answers.with === 'condoms' || answers.with === 'both')) {
    return { ...closedResult(ctx, 'with'), rules: ['massage-external-only'] }
  }

  const eligible: Ranked[] = []
  const silent: Ranked[] = []
  for (const p of index.products) {
    const a = assess(p, ctx, { refinements: true })
    if (a.status === 'out') continue
    const r = rankKey(p, a, ctx)
    if (a.status === 'silent') silent.push(r)
    else eligible.push(r)
  }
  eligible.sort(compareKeys)
  silent.sort(compareKeys)

  const pickOk = (r: Ranked) =>
    (!r.sens || ctx.sensationAsked) && (!ctx.noAnswers || qualifiesAsDefault(r.p))

  const pinHandle = ctx.noAnswers ? opts.pins?.default : ctx.forA ? opts.pins?.[ctx.forA] : undefined
  const pinned = pinHandle ? eligible.find((r) => r.p.handle === pinHandle && pickOk(r)) : undefined
  const pickRanked = pinned ?? eligible.find(pickOk) ?? null

  const alternates: Ranked[] = []
  if (pickRanked) {
    const pf = pickRanked.p
    for (const r of eligible) {
      if (alternates.length >= 2) break
      if (r === pickRanked) continue
      if (r.sens && !ctx.sensationAsked) continue
      // With "for" unanswered, alternates hold the same line as the default:
      // no flavor (unless asked for) and no sensation. The full list keeps them.
      if (!ctx.forA && ctx.answers.flavored !== true && flavoredOrInDoubt(r.p.facts)) continue
      const differs = r.p.facts.base?.value !== pf.facts.base?.value || r.p.brand !== pf.brand
      if (differs) alternates.push(r)
    }
  }

  const ordered = pickRanked ? [pickRanked, ...eligible.filter((r) => r !== pickRanked)] : eligible
  const list = ordered.map((r) => toResultProduct(r.p, ctx))
  const pick = pickRanked ? (list[0] ?? null) : null

  let emptyCause: EmptyCause | undefined
  if (!pick && !ctx.noAnswers && opts.findCause) emptyCause = findEmptyCause(index, answers)

  const result: LubeResult = {
    pick,
    alternates: alternates.map((r) => toResultProduct(r.p, ctx)),
    list,
    listMakerSilent: silent.map((r) => toResultProduct(r.p, ctx)),
    pairings: pairings(index, ctx, pickRanked?.p ?? null),
    rules: rulesFor(ctx, silent.length),
    toyMaterial: ctx.toyMaterial,
    toyMaterialUnknown: ctx.carriedToy && ctx.toyMaterial === 'unknown',
    showClinicianLine: !!answers.need,
    showShowerNote: answers.for === 'shower',
    refinements: refinements(index, ctx),
  }
  if (emptyCause) result.emptyCause = emptyCause
  return result
}

function isGiven(answers: LubeAnswers, key: EmptyCause): boolean {
  switch (key) {
    case 'claims':
      return (answers.claims ?? []).length > 0
    case 'flavored':
      return answers.flavored !== undefined
    default:
      return answers[key] !== undefined && answers[key] !== ''
  }
}

function without(answers: LubeAnswers, key: EmptyCause): LubeAnswers {
  const next: LubeAnswers = { ...answers, toys: [...(answers.toys ?? [])], claims: [...(answers.claims ?? [])] }
  if (key === 'claims') next.claims = []
  else delete next[key]
  return next
}

function findEmptyCause(index: LubeIndex, answers: LubeAnswers): EmptyCause | undefined {
  const given = DROP_ORDER.filter((k) => isGiven(answers, k))
  for (const k of given) {
    if (core(index, without(answers, k), { findCause: false }).pick) return k
  }
  // No single answer frees a pick. Name the most fundamental one given.
  return given[given.length - 1]
}

/**
 * Run the picker. Pure and deterministic: the same index, answers and pins
 * always give the same result.
 */
export function runLubeEngine(index: LubeIndex, answers: LubeAnswers, opts?: { pins?: LubePins }): LubeResult {
  return core(index, answers, { pins: opts?.pins, findCause: true })
}

// ---------------------------------------------------------------------------
// Launch gate (section 15)
// ---------------------------------------------------------------------------

const EMPTY_GATE: LubeLaunchGate = { live: false, branches: [], condomLabeledBranches: [] }

function gateIndex(products: LubeIndexProduct[]): LubeIndex {
  return { v: 1, builtAt: '', products, toyMaterials: {}, analEntryHandles: [], gate: EMPTY_GATE }
}

/**
 * The launch gate.
 *  - live: a qualifying no-answer default exists (pinned or not).
 *  - branches: "for" answers with at least three eligible in-stock products and no other answer.
 *  - condomLabeledBranches: "for" answers where condoms leaves at least one maker-labeled product.
 *    Massage is never in it: question two is skipped on that branch and oils never go with condoms.
 */
export function computeLaunchGate(products: LubeIndexProduct[], pins?: LubePins): LubeLaunchGate {
  const index = gateIndex(products)
  const base: LubeAnswers = { toys: [], claims: [], entry: 'direct' }
  const live = core(index, base, { pins, findCause: false }).pick !== null
  const branches = FOR_ANSWERS.filter(
    (f) => core(index, { ...base, for: f }, { findCause: false }).list.length >= 3,
  )
  const condomLabeledBranches = FOR_ANSWERS.filter(
    (f) => f !== 'massage' && core(index, { ...base, for: f, with: 'condoms' }, { findCause: false }).list.length >= 1,
  )
  return { live, branches, condomLabeledBranches }
}
