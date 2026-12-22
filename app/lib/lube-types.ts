/**
 * Lube picker: shared types for the index, the answers and the engine result.
 *
 * Design: docs/store-team/lube-picker-design.md, sections 5, 6 and 8.
 *
 * Types only. The index build (lube-index.server.ts) produces LubeIndex. The
 * engine (lube-engine.ts) takes a LubeIndex and LubeAnswers and returns a
 * LubeResult. The page, the toy page link, the cart drawer and, later, text
 * and phone all go through the engine. Safe to import from client code.
 */

import type { LubeBase, LubeClaim, LubeFacts, LubeKind, Sensation, Thickness } from './lube-facts'

// ---------------------------------------------------------------------------
// Index
// ---------------------------------------------------------------------------

export const LUBE_INDEX_VERSION = 1 as const

/**
 * Toy material, reduced to the classes the rules table uses (section 6.2).
 *  - silicone
 *  - soft: TPE, TPR, jelly, PVC, rubber, skin-like blends
 *  - hard: ABS plastic, glass, steel
 *  - stone
 *  - unknown: not on file, or on file from before the first-party gate
 */
export type ToyMaterialClass = 'silicone' | 'soft' | 'hard' | 'stone' | 'unknown'

export interface LubeVariant {
  /** Storefront variant GID, the value the cart needs. */
  id: string
  /** Size as the customer reads it, for example "4 oz". Null when it cannot be read reliably. */
  sizeLabel: string | null
  /** Price as a decimal string in shop currency, for example "14.95". */
  price: string
  available: boolean
  /** Handle of the product this variant belongs to. Differs from the entry's handle for size-split families. */
  productHandle: string
}

export interface LubeIndexProduct {
  handle: string
  /** Product GID. */
  id: string
  title: string
  brand: string
  /** Packshot URL, or null when there is no usable image. */
  imageUrl: string | null
  /** Lowest variant price, decimal string. */
  price: string
  inStock: boolean
  /** Units on hand across variants. Used for stock depth only, never shown. */
  stock: number
  /** Variants to offer as sizes, smallest first. One entry when sizes are not reliable. */
  variants: LubeVariant[]
  /** True when `variants` is a trustworthy size choice (section 7.5). */
  sizesReliable: boolean
  facts: LubeFacts
  /**
   * The fact line shown under the title, assembled by template when the index
   * is built. Carries no claim that the facts do not carry.
   */
  factLine: string
}

/** Which "what it is for" branches passed the launch gate (section 15). */
export interface LubeLaunchGate {
  /** True when a no-answer default pick exists that passes the strictest rules. */
  live: boolean
  /** Branches open on question one. A branch that misses the gate is left off. */
  branches: ForAnswer[]
  /** Branches where "condoms" has at least one maker-labeled product. */
  condomLabeledBranches: ForAnswer[]
}

export interface LubeIndex {
  v: typeof LUBE_INDEX_VERSION
  builtAt: string
  /** Every product whose facts have a kind other than "excluded", in stock or not. */
  products: LubeIndexProduct[]
  /**
   * Every active toy (taxonomy branch ma-1-4) by handle. The value is the
   * material class when the material came from first-party text, and
   * "unknown" otherwise. A handle absent from the map is not a toy.
   */
  toyMaterials: Record<string, ToyMaterialClass>
  /** Handles of douche and enema products, for the anal-answered entry link. */
  analEntryHandles: string[]
  gate: LubeLaunchGate
}

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

export const FOR_ANSWERS = ['vaginal', 'anal', 'oral', 'solo', 'massage', 'shower'] as const
export type ForAnswer = (typeof FOR_ANSWERS)[number]

export const WITH_ANSWERS = ['toy', 'condoms', 'both', 'neither'] as const
export type WithAnswer = (typeof WITH_ANSWERS)[number]

/** The customer's own answer to "what is the toy made of". "unsure" is unknown. */
export const MATERIAL_ANSWERS = ['silicone', 'soft', 'hard', 'unsure'] as const
export type MaterialAnswer = (typeof MATERIAL_ANSWERS)[number]

/** Label-only need states. Each one shows the clinician line (section 6.3). */
export const NEED_ANSWERS = ['sensitive', 'dryness', 'conceive'] as const
export type NeedAnswer = (typeof NEED_ANSWERS)[number]

export const ENTRY_POINTS = ['direct', 'pdp', 'cart', 'anal-pdp', 'collection', 'footer', 'compass'] as const
export type EntryPoint = (typeof ENTRY_POINTS)[number]

/**
 * Page-only steps. `with` shows question two first after "Skip" on question
 * one. Presentation only: never an input to the pick, never in the answers key.
 */
export const LUBE_STEPS = ['with'] as const
export type LubeStepParam = (typeof LUBE_STEPS)[number]

/** "See all that fit" pages: the list shows this many at a time. */
export const LUBE_LIST_PAGE = 24
/** Highest `more` value accepted, so a URL can never ask for an unbounded page. */
export const LUBE_MORE_MAX = LUBE_LIST_PAGE * 40

export interface LubeAnswers {
  for?: ForAnswer
  with?: WithAnswer
  /** Only meaningful when `with` is toy or both and no toy was carried in. */
  material?: MaterialAnswer
  /** Toy handles carried in from a toy page or the cart. The strictest rule among them applies. */
  toys: string[]
  // Refinements. None of them is a gate.
  feel?: Thickness
  /** True means "flavored". */
  flavored?: boolean
  sensation?: Sensation
  claims: LubeClaim[]
  need?: NeedAnswer
  brand?: string
  /** Where the visit came from. Carried for measurement, never an input to the pick. */
  entry: EntryPoint
  /** Which question the page shows first. Kept only when nothing else is answered. */
  step?: LubeStepParam
  /**
   * How many list items beyond the first page to show (a multiple of
   * LUBE_LIST_PAGE). Presentation only: never an input to the pick, never in
   * the answers key.
   */
  more?: number
}

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

/** Named rules. The page shows the one that applies; the wording lives in one gated file. */
export type LubeRuleId =
  | 'condoms-oil-never'
  | 'condoms-labeled'
  | 'condoms-derived'
  | 'condoms-hybrid-labeled-only'
  | 'toy-silicone'
  | 'toy-soft'
  | 'toy-hard'
  | 'toy-stone'
  | 'toy-unknown'
  | 'oral-labeled-only'
  | 'massage-external-only'
  | 'shower-silicone-first'
  | 'anal-no-sensation'
  | 'need-labeled-only'
  | 'sensation-opt-in'

/** One row of the pick's facts list. At most three are shown. */
export interface LubeFactRow {
  label: 'condoms' | 'toys' | 'flavor' | 'base' | 'use' | 'claim'
  /**
   * How the page words it:
   *  - stated: the maker's label says it.
   *  - rule: derived from the base by a named rule.
   *  - unknown: not on the label.
   *  - no: the rules exclude it for this use.
   */
  tone: 'stated' | 'rule' | 'unknown' | 'no'
  /** Key into the fixed lines file. The engine never writes customer-facing sentences. */
  lineKey: string
  /** Values the line template needs, for example { base: "water" }. */
  vars?: Record<string, string>
}

export interface LubeResultProduct {
  product: LubeIndexProduct
  /** Rows for the facts list, already ordered and capped at three. */
  factRows: LubeFactRow[]
  /** True when every compatibility fact shown comes from the maker's label. */
  makerLabeled: boolean
  /** Index into product.variants of the size to preselect (second smallest when there is a choice). */
  defaultVariantIndex: number
}

export type PairingSlot = 'cleaner' | 'condoms' | 'toy'

export interface LubePairing {
  slot: PairingSlot
  kind: LubeKind | 'toy'
  handle: string
  title: string
  brand: string
  imageUrl: string | null
  price: string
  variantId: string
  /** Key into the fixed pairing reason lines. */
  reasonKey: string
}

export interface LubeResult {
  /** Null only when the answers leave nothing. Then `emptyCause` names the answer to drop. */
  pick: LubeResultProduct | null
  /** Up to two, each differing from the pick in base or brand. */
  alternates: LubeResultProduct[]
  /** Everything that fits, the pick included, in rank order. */
  list: LubeResultProduct[]
  /** Fits by rule but the maker is silent on something the customer asked about. Listed apart. */
  listMakerSilent: LubeResultProduct[]
  /** The answer that emptied the result, when there is no pick. */
  emptyCause?: 'for' | 'with' | 'material' | 'feel' | 'flavored' | 'sensation' | 'claims' | 'need' | 'brand'
  /** Up to three, in slot order. Never out of stock, never a second lube. */
  pairings: LubePairing[]
  /** The rules that shaped this result, most restrictive first. */
  rules: LubeRuleId[]
  /** The toy material the rules used, after applying the strictest of the carried toys. */
  toyMaterial: ToyMaterialClass | null
  /** True when the carried toy's material is not on file from a first-party source. */
  toyMaterialUnknown: boolean
  showClinicianLine: boolean
  showShowerNote: boolean
  /** Refinement chips worth showing: enough in-stock products carry the labeled fact. */
  refinements: {
    feel: Thickness[]
    flavored: boolean
    sensations: Sensation[]
    claims: LubeClaim[]
    brands: string[]
    bases: LubeBase[]
    /** Open comfort needs (OPEN_NEED_ANSWERS) with enough in-stock eligible products. */
    needs: NeedAnswer[]
  }
}
