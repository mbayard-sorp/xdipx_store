/**
 * Lube picker: every customer-facing string, as data, in one file.
 *
 * Design: docs/store-team/lube-picker-design.md, sections 6.4 and 10.
 *
 * One file so a copywriter and two reviewers (voice and accuracy) can gate
 * the whole set in one pass. These are honest working drafts: the facts are
 * right, the polish is the copywriter's. The engine emits keys and vars only;
 * the words are here.
 *
 * Rules for every string in this file:
 *  - No em dashes or en dashes.
 *  - Never "safe", "hypoallergenic", "gentle" as a claim, "prevents",
 *    "relieves", "bestseller", "popular", "known for", "trust me".
 *  - An absent fact reads "Not on the label". Absence is never "free of".
 *  - Emma has no lived experience. No first person experience.
 *  - CTAs from the whitelist only.
 *
 * Pure and client-safe. No I/O.
 */

import type { LubeBase, LubeClaim, LubeFacts, LubeUse, Sensation, Thickness } from './lube-facts'
import type {
  ForAnswer,
  LubeFactRow,
  LubeResult,
  LubeRuleId,
  MaterialAnswer,
  NeedAnswer,
  ToyMaterialClass,
  WithAnswer,
} from './lube-types'

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

/** "Water-based", as the base reads at the start of a line. */
export const BASE_WORDS: Record<LubeBase, string> = {
  water: 'Water-based',
  silicone: 'Silicone-based',
  hybrid: 'Hybrid, water and silicone',
  oil: 'Oil-based',
}

/** The base as a single word, for an image tile with no packshot. */
export const BASE_TILE_WORDS: Record<LubeBase, string> = {
  water: 'Water',
  silicone: 'Silicone',
  hybrid: 'Hybrid',
  oil: 'Oil',
}

export const THICKNESS_WORDS: Record<Thickness, string> = {
  light: 'light',
  thick: 'thick',
}

/** Uses as they read inside "Labeled for ... use". */
export const USE_WORDS: Record<LubeUse, string> = {
  vaginal: 'vaginal',
  anal: 'anal',
  oral: 'oral',
  toy: 'toy',
  massage: 'massage',
  shower: 'shower',
}

/** Row labels for a use. */
export const USE_ROW_LABELS: Record<LubeUse, string> = {
  vaginal: 'Vaginal sex',
  anal: 'Anal',
  oral: 'Oral',
  toy: 'Toys',
  massage: 'Massage',
  shower: 'In the shower',
}

/** Claims as the label states them. */
export const CLAIM_WORDS: Record<LubeClaim, string> = {
  glycerin_free: 'glycerin-free',
  paraben_free: 'paraben-free',
  fragrance_free: 'fragrance-free',
  vegan: 'vegan',
  organic: 'organic',
  conception: 'for use when trying to conceive',
}

/** Toy material as a row label. */
export const MATERIAL_ROW_LABELS: Record<ToyMaterialClass, string> = {
  silicone: 'Silicone toys',
  soft: 'Soft toys',
  hard: 'Hard toys',
  stone: 'Stone toys',
  unknown: 'Your toy',
}

/** Toy material inside a sentence. */
export const MATERIAL_WORDS: Record<ToyMaterialClass, string> = {
  silicone: 'silicone toys',
  soft: 'soft toys like TPE and jelly',
  hard: 'glass, metal and hard plastic toys',
  stone: 'stone toys',
  unknown: 'any toy material',
}

export const SENSATION_WORDS: Record<Sensation, string> = {
  warming: 'Warming',
  cooling: 'Cooling',
  tingling: 'Tingling',
}

// ---------------------------------------------------------------------------
// Fixed lines (section 10). Each one is gated once.
// ---------------------------------------------------------------------------

export const FIXED_LINES = {
  /** An unknown fact. Rendered in secondary ink, never hidden. */
  unknownFact: 'Not on the label',
  /** The same, as a sentence. */
  makerDoesntSay: "The maker doesn't say.",
  /** Shown where the rules have left products out for these answers. */
  exclusion: 'A few lubes sit this one out. The rule below says why.',
  /** The shower slip note. */
  showerNote:
    'Silicone lube on the shower floor makes it slippery, and water alone will not remove it. It takes soap. Water-based lube rinses away.',
  /** The clinician line for dryness, exactly as drafted in design section 10. See clinicianLine(need) for the others. */
  clinician:
    "Lube is for comfort and doesn't treat anything. If this keeps happening, a clinician can help you work out why.",
  /** The empty state. {answer} is the answer that emptied the result. */
  emptyState: 'Nothing fits once "{answer}" is in the mix. Drop it and see what does.',
  /** The button that drops the answer named in the empty state. */
  emptyStateAction: 'Drop "{answer}"',
  /** No product is maker-labeled for latex condoms on this branch. */
  nothingLabeled:
    'No maker labels one of these for latex condoms yet. The ones below fit by base, water-based or silicone-based, and their makers do not say either way.',
  /** Heading for the maker-silent group in the full list. */
  makerSilentHeading: "Fits by base. The maker doesn't say",
  /** The stale pick has sold out since the index was built. */
  staleSoldOut: 'This one just sold out. The next fit is right below.',
  /** Source line under the facts list. */
  sourceLabel: "From the maker's label",
  /** Source line when a row is derived by a rule. */
  sourceRule: 'Rows without a label quote follow from the base, by the rule named here.',
  /** The carried toy's material is not on file from a first-party source. */
  toyMaterialUnknown:
    "Your toy's material isn't on file, so these are water-based. Water-based works with every toy material.",
  /** Carried toy row, one toy. {toy} is the toy's title. */
  carriedToy: 'For your {toy}',
  /** Carried toy row, several toys. */
  carriedToys: 'For the toys in your bag',
  /** Fallback when there is no pick to show at all. */
  collectionFallback: 'Browse all the lubricants',
  /** Shipping and statement note under the add-to-cart. */
  shipsPlain: 'Ships plain. Statement reads XDIPX.',
  /** Single size shown as text when sizes are not reliable. */
  singleSize: 'One size',
  /** Massage products, stated as external only. */
  externalOnly: 'For outside the body only.',
  /** Massage candles: check the wax before it touches skin. */
  candleWax: 'Test the wax on the inside of your wrist before you pour. Warm is right, hot is not.',
} as const

/**
 * Clinician line per need answer. Dryness is the approved draft from design
 * section 10. Sensitive adds stopping use on irritation. Conceive drops "if
 * this keeps happening", which does not fit it.
 */
export const CLINICIAN_LINES: Record<NeedAnswer, string> = {
  dryness: FIXED_LINES.clinician,
  sensitive:
    "Lube is for comfort and doesn't treat anything. If one causes irritation, stop using it. If irritation keeps happening, a clinician can help you work out why.",
  conceive:
    "Lube is for comfort and doesn't treat anything. A clinician can talk you through what helps when you're trying to conceive.",
}

export function clinicianLine(need: NeedAnswer): string {
  return CLINICIAN_LINES[need]
}

export type FixedLineKey = keyof typeof FIXED_LINES

/** Fill {name} placeholders. An unknown placeholder is left as written so a test can catch it. */
export function fillLine(template: string, vars: Record<string, string> = {}): string {
  return template.replace(/\{(\w+)\}/g, (m: string, k: string) => vars[k] ?? m)
}

/** How each emptyCause reads inside the empty state. */
export const EMPTY_CAUSE_LABELS: Record<NonNullable<LubeResult['emptyCause']>, string> = {
  for: 'what it is for',
  with: 'what it goes with',
  material: 'toy material',
  feel: 'feel',
  flavored: 'flavored',
  sensation: 'sensation',
  claims: 'label claims',
  need: 'comfort need',
  brand: 'brand',
}

export function emptyStateLine(cause: NonNullable<LubeResult['emptyCause']>): string {
  return fillLine(FIXED_LINES.emptyState, { answer: EMPTY_CAUSE_LABELS[cause] })
}

// ---------------------------------------------------------------------------
// Rule lines: one per LubeRuleId (register 3 to 4)
// ---------------------------------------------------------------------------

export const RULE_LINES: Record<LubeRuleId, string> = {
  'condoms-oil-never':
    'Oil weakens latex, so oil-based lubes, anything with oil in the ingredients, and massage oils are left out when condoms are in play.',
  'condoms-labeled': "The pick's maker labels it for use with condoms.",
  'condoms-derived':
    "Some water-based and silicone-based lubes fit by base, since latex condoms tolerate both. Their makers don't say, so they sit in their own list.",
  'condoms-hybrid-labeled-only': 'Hybrids show up with condoms only when the maker labels them for latex.',
  'toy-silicone':
    'Silicone lube can wear at a silicone toy over time, so these are water-based, plus any oil the maker labels for toys.',
  'toy-soft': 'Soft toys like TPE and jelly take water-based lube. Silicone, hybrid and oil are left out.',
  'toy-hard': 'Glass, metal and hard plastic work with every base.',
  'toy-stone': 'Stone takes water-based lube. Other bases show up only when the maker labels them for toys.',
  'toy-unknown': 'With the toy material unknown, these are water-based, which works with every material.',
  'oral-labeled-only': 'Only lubes the maker labels for oral use.',
  'massage-external-only': 'Massage oils and candles are for outside the body, and never go with condoms.',
  'shower-silicone-first': 'Silicone holds its glide under running water, so it comes first.',
  'anal-no-sensation': 'Warming, cooling and tingling formulas are left out for anal unless you ask for one.',
  'need-labeled-only':
    'These are labeled glycerin-free or fragrance-free by their makers, with no flavor, oil or warming effect on the label. That is all the label says. Nothing here is a treatment.',
  'sensation-opt-in': 'Warming, cooling and tingling formulas show up only when you ask for them.',
}

export function ruleLine(rule: LubeRuleId): string {
  return RULE_LINES[rule]
}

// ---------------------------------------------------------------------------
// Fact rows (section 6.4)
// ---------------------------------------------------------------------------

function baseWord(base: string | undefined): string {
  return base && base in BASE_WORDS ? BASE_WORDS[base as LubeBase] : 'This base'
}

function materialKey(m: string | undefined): ToyMaterialClass {
  return m && m in MATERIAL_WORDS ? (m as ToyMaterialClass) : 'unknown'
}

function useKey(u: string | undefined): LubeUse | null {
  return u && u in USE_WORDS ? (u as LubeUse) : null
}

function claimKey(c: string | undefined): LubeClaim | null {
  return c && c in CLAIM_WORDS ? (c as LubeClaim) : null
}

/** One claim or a comma-separated list of claims, as words. Unknown entries are dropped. */
function claimWords(c: string | undefined): string | null {
  const words = (c ?? '')
    .split(',')
    .map((x) => claimKey(x.trim()))
    .filter((x): x is LubeClaim => x !== null)
    .map((x) => CLAIM_WORDS[x])
  return words.length > 0 ? joinList(words) : null
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

type RowRenderer = (vars: Record<string, string>) => { label: string; value: string }

/** One entry per lineKey the engine can emit (LUBE_FACT_LINE_KEYS in lube-engine.ts). */
export const FACT_ROW_LINES: Record<string, RowRenderer> = {
  'condoms.labeled-latex': () => ({ label: 'Latex condoms', value: 'Labeled for latex condoms' }),
  // The label says condoms without naming latex.
  'condoms.labeled': () => ({ label: 'Condoms', value: 'The maker labels it for use with condoms' }),
  // Derived by base. Says so, and says the maker does not state it. The base itself sits in its own row.
  'condoms.derived': () => ({ label: 'Latex condoms', value: "Fits by its base. Maker doesn't say" }),
  'condoms.unknown': () => ({ label: 'Latex condoms', value: FIXED_LINES.unknownFact }),
  'toys.labeled': (v) => ({ label: MATERIAL_ROW_LABELS[materialKey(v.material)], value: 'The maker labels it toy-compatible' }),
  'toys.rule': (v) => ({
    label: MATERIAL_ROW_LABELS[materialKey(v.material)],
    value: `${baseWord(v.base)}, which works with ${MATERIAL_WORDS[materialKey(v.material)]}`,
  }),
  'claim.labeled': (v) => {
    const words = claimWords(v.claim)
    return { label: 'On the label', value: words ? `Labeled ${words}` : FIXED_LINES.unknownFact }
  },
  'claim.unknown': (v) => {
    const c = claimKey(v.claim)
    return { label: c ? capitalize(CLAIM_WORDS[c]) : 'On the label', value: FIXED_LINES.unknownFact }
  },
  'flavor.stated': (v) => ({ label: 'Flavor', value: capitalize((v.flavor ?? '').trim()) || FIXED_LINES.unknownFact }),
  'flavor.unknown': () => ({ label: 'Flavor', value: FIXED_LINES.unknownFact }),
  'use.labeled': (v) => {
    const u = useKey(v.use)
    return u
      ? { label: USE_ROW_LABELS[u], value: `Labeled for ${USE_WORDS[u]} use` }
      : { label: 'Use', value: FIXED_LINES.unknownFact }
  },
  'use.unknown': (v) => {
    const u = useKey(v.use)
    return { label: u ? USE_ROW_LABELS[u] : 'Use', value: FIXED_LINES.unknownFact }
  },
  'use.external': () => ({ label: 'Use', value: 'External only' }),
  'candle.wax': () => ({ label: 'Wax', value: FIXED_LINES.candleWax }),
  'base.stated': (v) => ({ label: 'Base', value: baseWord(v.base) }),
  'base.unknown': () => ({ label: 'Base', value: FIXED_LINES.unknownFact }),
}

/** Words for one fact row. An unknown key renders as "Not on the label", never as a claim. */
export function renderFactRow(row: LubeFactRow): { label: string; value: string } {
  const r = FACT_ROW_LINES[row.lineKey]
  if (!r) return { label: capitalize(row.label), value: FIXED_LINES.unknownFact }
  return r(row.vars ?? {})
}

// ---------------------------------------------------------------------------
// Fact line (section 10): assembled by template from facts only
// ---------------------------------------------------------------------------

function joinList(items: string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

// "toy" is left out: a toy use phrase is not a compatibility label (toyCompat is).
const USE_LINE_ORDER: readonly LubeUse[] = ['vaginal', 'anal', 'oral', 'shower', 'massage']

/**
 * The fact line under a product's title: base, thickness when stated, and the
 * uses the maker labels. It carries no claim the facts do not carry.
 */
export function factLine(facts: LubeFacts): string {
  const parts: string[] = []
  if (facts.kind === 'massage_oil' || facts.kind === 'massage_candle') {
    parts.push(facts.kind === 'massage_oil' ? 'Massage oil.' : 'Massage candle.')
    parts.push(FIXED_LINES.externalOnly)
    if (facts.kind === 'massage_candle') parts.push(FIXED_LINES.candleWax)
    return parts.join(' ')
  }

  let head = facts.base ? BASE_WORDS[facts.base.value] : 'Base not on the label'
  if (facts.thickness) head += `, ${THICKNESS_WORDS[facts.thickness.value]}`
  parts.push(`${head}.`)

  const uses = USE_LINE_ORDER.filter((u) => facts.uses[u] && facts.uses[u]?.source !== 'rule')
  if (uses.length > 0) parts.push(`Labeled for ${joinList(uses.map((u) => USE_WORDS[u]))} use.`)

  if (facts.toyCompat?.value === 'yes' && facts.toyCompat.source !== 'rule') parts.push('Labeled toy-compatible.')

  if (facts.condom.status === 'labeled_yes') {
    const latex = typeof facts.condom.quote === 'string' && /\blatex\b/i.test(facts.condom.quote)
    parts.push(latex ? 'Labeled for latex condoms.' : 'Labeled for use with condoms.')
  }
  else if (facts.condom.status === 'labeled_no') parts.push('The label says not for latex condoms.')

  const sensations = (Object.keys(facts.sensations) as Sensation[]).filter((s) => facts.sensations[s])
  if (sensations.length > 0) parts.push(`${joinList(sensations.map((s) => SENSATION_WORDS[s]))}.`)

  const flavor = facts.flavor?.value?.trim()
  if (flavor) parts.push(`${capitalize(flavor)}.`)

  return parts.join(' ')
}

// ---------------------------------------------------------------------------
// Pairing reasons, keyed by rule (section 5.4)
// ---------------------------------------------------------------------------

export const PAIRING_REASONS: Record<string, string> = {
  'cleaner-toy': 'A cleaner made for toys, so yours is ready the next time you want it.',
  'condoms-latex': 'Latex condoms to go with a lube its maker labels for latex.',
}

export function pairingReason(key: string): string {
  return PAIRING_REASONS[key] ?? ''
}

// ---------------------------------------------------------------------------
// Page copy defaults (section 10). Sanity lubePickerConfig overrides wording.
// ---------------------------------------------------------------------------

export const LUBE_COPY_DEFAULTS = {
  title: 'Find your lube | xdipx',
  metaDescription:
    'Two questions and one lube that fits what you have planned, your toy and your condoms. Every fit traces to the maker label or a named rule.',
  h1: 'Find your lube',
  /** The word in the H1 set in plum italic. */
  h1Emphasis: 'your',
  kicker: 'Find your lube',
  intro: 'Say what you have planned. Two questions later, a slick, easy glide is yours to take.',
  stepOf: '{step} of {total}',
  skip: 'Skip',
  showPickNow: 'Show me',
  change: 'Change',
  edit: 'Edit',
  yourPick: 'Your pick',
  alsoFits: 'Also fits',
  seeAllHeading: 'Everything that fits',
  pairingHeading: 'Goes well with',
  size: 'Size',
  questions: {
    for: {
      text: 'What do you have planned?',
      answers: {
        vaginal: 'Vaginal sex',
        anal: 'Anal',
        oral: 'Oral',
        solo: 'Solo',
        massage: 'Massage',
        shower: 'In the shower',
      } satisfies Record<ForAnswer, string>,
    },
    with: {
      text: 'What will it go with?',
      answers: {
        toy: 'A toy',
        condoms: 'Condoms',
        both: 'A toy and condoms',
        neither: 'Neither',
      } satisfies Record<WithAnswer, string>,
    },
    material: {
      text: "What's the toy made of?",
      answers: {
        silicone: 'Silicone',
        soft: 'Soft or jelly-like',
        hard: 'Glass, metal or hard plastic',
        unsure: 'Not sure',
      } satisfies Record<MaterialAnswer, string>,
    },
  },
  chips: {
    feel: { light: 'Light', thick: 'Thick' } satisfies Record<Thickness, string>,
    flavored: 'Flavored',
    sensations: { warming: 'Warming', cooling: 'Cooling', tingling: 'Tingling' } satisfies Record<Sensation, string>,
    claims: {
      glycerin_free: 'Glycerin-free on the label',
      paraben_free: 'Paraben-free on the label',
      fragrance_free: 'Fragrance-free on the label',
      vegan: 'Vegan on the label',
      organic: 'Organic on the label',
      conception: 'Labeled for trying to conceive',
    } satisfies Record<LubeClaim, string>,
    need: {
      sensitive: 'My skin is sensitive',
      dryness: 'Dryness',
      conceive: 'Trying to conceive',
    } satisfies Record<NeedAnswer, string>,
    brand: 'Brand',
    base: BASE_TILE_WORDS,
  },
  ctas: {
    pick: "I'll take it ♥",
    alternate: 'Take a peek →',
    pdp: 'Take a peek →',
    seeAll: 'Show me',
    entry: 'Find your fit →',
  },
} as const

// ---------------------------------------------------------------------------
// Cart drawer (section 9, item 2). DRAFT strings, added by the cart builder on
// 2026-12-21. They still need the copywriter and both reviewers.
// ---------------------------------------------------------------------------

/** DRAFT. Opens the reason line: one toy or several in the cart. */
export const CART_LUBE_LEADS = {
  oneToy: 'Picked for the toy in your bag.',
  severalToys: 'Picked for the toys in your bag.',
} as const

/** DRAFT. The rule behind the cart's lube suggestion, worded for a single pick. */
export const CART_RULE_LINES: Partial<Record<LubeRuleId, string>> = {
  'toy-silicone': 'Silicone lube can wear at a silicone toy over time, so silicone and hybrid lubes are left out.',
  'toy-soft': 'Soft toys like TPE and jelly take water-based lube, so silicone, hybrid and oil are left out.',
  'toy-hard': 'Glass, metal and hard plastic work with every base.',
  'toy-stone': 'Stone takes water-based lube. Other bases only when the maker labels them for toys.',
  'toy-unknown': "The material isn't on file, so this pick is water-based, which works with every material.",
}

/** DRAFT. Link under the suggestion to the picker with the cart's toys carried in. */
export const CART_LUBE_MORE = 'More lubes that fit. Take a peek →'

/** The reason line for the cart's lube suggestion. Falls back to the page's rule line. */
export function cartLubeReason(rule: LubeRuleId, toyCount: number): string {
  const lead = toyCount > 1 ? CART_LUBE_LEADS.severalToys : CART_LUBE_LEADS.oneToy
  return `${lead} ${CART_RULE_LINES[rule] ?? ruleLine(rule)}`
}

// ---------------------------------------------------------------------------
// Page drafts. DRAFT: added by the page builder on 2026-12-21 and not yet
// through the voice and accuracy gates. Same rules as every string above.
// ---------------------------------------------------------------------------

export const LUBE_PAGE_DRAFT_LINES = {
  /** Fallback state: the one sentence above the collection link when there is no pick to show. */
  fallback: "The picker isn't loading right now. Every lube we carry is a tap away.",
  /** Carried toy row: the material after "For your {toy}," */
  toyMaterialShort: {
    silicone: 'silicone',
    soft: 'soft, like TPE or jelly',
    hard: 'glass, metal or hard plastic',
    stone: 'stone',
    unknown: 'material not on file',
  } satisfies Record<ToyMaterialClass, string>,
  /** Accessible name for the x on an answer chip. {answer} is the chip's words. */
  removeAnswer: 'Remove {answer}',
  /** Label over the refinement chips. */
  refineHeading: 'Narrow it down',
  /** First breadcrumb. */
  breadcrumbHome: 'Home',
  /** Markdown twin headings and sentences. */
  mdAsksHeading: 'What it asks',
  mdSkippable: 'Each question can be skipped, and the page shows a pick at every step.',
  mdDecidesHeading: 'How it decides',
  mdDecides:
    'Products the rules exclude for your answers are left out first. Products the maker labels for your answers come before products that fit by base. Price and margin are not inputs.',
  mdUnknown: 'When the maker is silent on a fact, the page reads "Not on the label" and never guesses.',
  mdRulesHeading: 'The rules it applies',
  mdDefaultHeading: 'The pick with no answers',
  mdInteractive: 'Interactive version',
  /** DRAFT (2026-12-21, list cap): a list row's price when other sizes cost more. */
  fromPrice: 'From {price}',
  /** A pairing the cart refused: it sold out since the page was built. */
  pairingSoldOut: 'This one just sold out.',
  /** DRAFT: the plain link under the capped full list. {count} is how many it adds. */
  showMore: 'Show {count} more',
  /** DRAFT: markdown twin, heading over the capped no-answer list. */
  mdListHeading: 'Everything that fits with no answers',
  /** DRAFT: markdown twin, after the capped list. */
  mdListMore: 'Plus {count} more on the page.',
} as const
