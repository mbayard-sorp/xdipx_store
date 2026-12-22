/**
 * Lube facts: the shape of the `xdipx.lube_facts` product metafield.
 *
 * Design: docs/store-team/lube-picker-design.md, section 7.
 *
 * This file is the contract between the derivation script (which writes the
 * metafield), the review page (which resolves conflicts), the index build and
 * the engine (which read it). It holds types, constants and small pure guards
 * only. No I/O, safe to import from client code.
 *
 * Rules that the shape enforces:
 *  - A product is in the picker or a pairing slot only when `kind` is set.
 *  - Unknown is a value. A fact the maker does not state is `null`, never a
 *    guess, and an open conflict leaves its fact `null` until it is reviewed.
 *  - Every fact carries its source. A fact from maker text carries the
 *    verbatim quote it came from.
 *  - A fact whose source is `reviewed` is never overwritten by a later run.
 */

export const LUBE_FACTS_VERSION = 1 as const
export const LUBE_FACTS_NAMESPACE = 'xdipx'
export const LUBE_FACTS_KEY = 'lube_facts'

/** What the product is. Anything not listed here is not in the picker. */
export const LUBE_KINDS = [
  'lubricant',
  'massage_oil',
  'massage_candle',
  'toy_cleaner',
  'condom',
  'excluded',
] as const
export type LubeKind = (typeof LUBE_KINDS)[number]

/** Kinds that can be a pick. Cleaners and condoms are pairing candidates only. */
export const PICKABLE_KINDS: readonly LubeKind[] = ['lubricant', 'massage_oil', 'massage_candle']

export const EXCLUDED_REASONS = [
  'arousal_gel',
  'numbing_or_delay',
  'oral_enhancer',
  'moisturizer',
  'other_cleaner',
  'not_a_lube',
  'discontinued',
  /** The sources disagree about what the product is. Out of the picker until reviewed. */
  'kind_unresolved',
] as const
export type ExcludedReason = (typeof EXCLUDED_REASONS)[number]

export const LUBE_BASES = ['water', 'silicone', 'hybrid', 'oil'] as const
export type LubeBase = (typeof LUBE_BASES)[number]

export const LUBE_USES = ['vaginal', 'anal', 'oral', 'toy', 'massage', 'shower'] as const
export type LubeUse = (typeof LUBE_USES)[number]

export const SENSATIONS = ['warming', 'cooling', 'tingling'] as const
export type Sensation = (typeof SENSATIONS)[number]

export const LUBE_CLAIMS = [
  'glycerin_free',
  'paraben_free',
  'fragrance_free',
  'vegan',
  'organic',
  'conception',
] as const
export type LubeClaim = (typeof LUBE_CLAIMS)[number]

export const THICKNESSES = ['light', 'thick'] as const
export type Thickness = (typeof THICKNESSES)[number]

export const CONDOM_MATERIALS = [
  'latex',
  'polyisoprene',
  'polyurethane',
  'nitrile',
  'lambskin',
] as const
export type CondomMaterial = (typeof CONDOM_MATERIALS)[number]

/**
 * Where a fact came from.
 *  - maker_text: the maker's own description (custom.original_description
 *    after cleanDescription) or the product title. Requires `quote`.
 *  - shopify_attribute: a shopify.* category attribute metafield.
 *  - category_tag: a `cat:` tag.
 *  - rule: derived by a named rule in the engine's tables (for example condom
 *    status derived from base).
 *  - reviewed: a person resolved it from a first-party source.
 */
export const FACT_SOURCES = [
  'maker_text',
  'shopify_attribute',
  'category_tag',
  'rule',
  'reviewed',
] as const
export type FactSource = (typeof FACT_SOURCES)[number]

export type Confidence = 'high' | 'medium' | 'low'

export interface Fact<T> {
  value: T
  source: FactSource
  /** Verbatim text from the cleaned maker source. Required when source is maker_text. */
  quote?: string
  confidence: Confidence
  /**
   * Where a reviewer found it: a URL on the maker's own site, or "label image"
   * with the image URL. The review module requires it when source is
   * "reviewed"; the type guard does not.
   */
  evidence?: string
  /** Who resolved it, when source is "reviewed" (an agent name or an admin's email). */
  reviewedBy?: string
}

/**
 * Latex condom status (section 6.1).
 *  - labeled_yes: the maker says it works with latex condoms.
 *  - labeled_no: the maker says it does not.
 *  - derived: the maker is silent and the base is water or silicone with no
 *    oil in the ingredient list. List only, never the pick (owner decision D1).
 *  - unknown: anything else. Never shown to a customer who says condoms.
 */
export type CondomStatus = 'labeled_yes' | 'labeled_no' | 'derived' | 'unknown'

/** A conflict between sources, waiting for a person. Its fact stays null meanwhile. */
export interface LubeReviewItem {
  /** The field in LubeFacts the conflict is about, for example "base" or "condom". */
  field: string
  /** Each source's reading, with its quote when there is one. */
  readings: Array<{ source: FactSource; value: string; quote?: string }>
  /** Why it was sent to review: sources disagree, quote not found, low confidence. */
  reason: 'conflict' | 'quote_not_found' | 'low_confidence'
}

export interface LubeFacts {
  v: typeof LUBE_FACTS_VERSION
  kind: LubeKind
  /** Present only when kind is "excluded". */
  excludedReason?: ExcludedReason
  kindSource: FactSource
  /** As on Fact: present when kindSource is "reviewed". */
  kindEvidence?: string
  kindReviewedBy?: string

  /** Null means unknown. */
  base: Fact<LubeBase> | null
  /** True when any oil appears in the ingredient list. Null means no ingredient list on file. */
  containsOil: Fact<boolean> | null

  /**
   * True when the maker's ingredient text names glycerin or glycerine (not
   * negated). Absent or false means it was not found. Used by the engine for
   * the sensitive and dryness answers.
   */
  namesGlycerin?: boolean

  /** Uses the maker labels. An absent key means the maker does not say. */
  uses: Partial<Record<LubeUse, Fact<true>>>

  condom: {
    status: CondomStatus
    source: FactSource
    quote?: string
    /** As on Fact: present when source is "reviewed". */
    evidence?: string
    reviewedBy?: string
  }

  /** Maker-labeled toy compatibility. Null means the maker does not say. */
  toyCompat: Fact<'yes' | 'no'> | null

  /** "unflavored" and "unscented" are real values when the maker states them. */
  flavor: Fact<string> | null
  scent: Fact<string> | null

  /** Sensation effects, from maker text only. Never from a matters: tag. */
  sensations: Partial<Record<Sensation, Fact<true>>>

  /** Claims the label makes. An absent key is "not on the label", never "free of". */
  claims: Partial<Record<LubeClaim, Fact<true>>>

  thickness: Fact<Thickness> | null

  /** Only for kind "condom". */
  condomMaterial?: Fact<CondomMaterial> | null

  /** Open conflicts. Empty when everything agreed or was reviewed. */
  review: LubeReviewItem[]

  /**
   * Review items a reviewer closed because the maker does not say. The fact
   * stays null. Kept so the next run can leave the item closed.
   */
  dismissed?: Array<{ field: string; reviewedBy: string; reason: string; at: string }>

  /** Hash of every field above. Stored lines are invalid when it changes. */
  hash: string
  /** ISO timestamp of the derivation run that wrote this value. */
  derivedAt: string
}

/** Tags derived from agreed or reviewed facts (section 7.4). Collections read these. */
export const LUBE_TAG_PREFIXES = {
  kind: 'lube-kind:',
  base: 'lube-base:',
  use: 'lube-use:',
  flavored: 'lube-flavored',
  sensation: 'lube-sensation:',
  /** On a product with open review items. Lets the review page find its rows. */
  review: 'lube-review',
} as const

/** True when a tag was written by the facts layer, so the script can remove what it wrote. */
export function isDerivedLubeTag(tag: string): boolean {
  const t = tag.toLowerCase()
  return (
    t === LUBE_TAG_PREFIXES.review ||
    t.startsWith(LUBE_TAG_PREFIXES.kind) ||
    t.startsWith(LUBE_TAG_PREFIXES.base) ||
    t.startsWith(LUBE_TAG_PREFIXES.use) ||
    t.startsWith(LUBE_TAG_PREFIXES.sensation) ||
    t === LUBE_TAG_PREFIXES.flavored
  )
}

function isFact(v: unknown): v is Fact<unknown> {
  if (!v || typeof v !== 'object') return false
  const f = v as Record<string, unknown>
  if (!('value' in f)) return false
  if (typeof f.source !== 'string' || !(FACT_SOURCES as readonly string[]).includes(f.source)) return false
  if (f.source === 'maker_text' && (typeof f.quote !== 'string' || f.quote.length === 0)) return false
  return f.confidence === 'high' || f.confidence === 'medium' || f.confidence === 'low'
}

function isFactOrNull(v: unknown): boolean {
  return v === null || isFact(v)
}

function isFactMap(v: unknown, keys: readonly string[]): boolean {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  return Object.entries(v as Record<string, unknown>).every(
    ([k, f]) => keys.includes(k) && isFact(f) && (f as Fact<unknown>).value === true,
  )
}

/**
 * Structural check for a parsed metafield value. A value that fails this is
 * treated as absent: the product has no `kind` and stays out of the picker.
 */
export function isLubeFacts(v: unknown): v is LubeFacts {
  if (!v || typeof v !== 'object') return false
  const f = v as Record<string, unknown>
  if (f.v !== LUBE_FACTS_VERSION) return false
  if (typeof f.kind !== 'string' || !(LUBE_KINDS as readonly string[]).includes(f.kind)) return false
  if (f.kind === 'excluded') {
    if (typeof f.excludedReason !== 'string') return false
    if (!(EXCLUDED_REASONS as readonly string[]).includes(f.excludedReason)) return false
  }
  if (typeof f.kindSource !== 'string') return false
  if (!isFactOrNull(f.base) || !isFactOrNull(f.containsOil)) return false
  if (f.base && !(LUBE_BASES as readonly string[]).includes((f.base as Fact<string>).value)) return false
  if (!isFactMap(f.uses, LUBE_USES)) return false
  const condom = f.condom as Record<string, unknown> | undefined
  if (!condom || typeof condom !== 'object') return false
  if (!['labeled_yes', 'labeled_no', 'derived', 'unknown'].includes(condom.status as string)) return false
  if ((condom.status === 'labeled_yes' || condom.status === 'labeled_no') && condom.source === 'maker_text') {
    if (typeof condom.quote !== 'string' || condom.quote.length === 0) return false
  }
  if (!isFactOrNull(f.toyCompat) || !isFactOrNull(f.flavor) || !isFactOrNull(f.scent)) return false
  if (!isFactMap(f.sensations, SENSATIONS) || !isFactMap(f.claims, LUBE_CLAIMS)) return false
  if (!isFactOrNull(f.thickness)) return false
  if (f.condomMaterial !== undefined && !isFactOrNull(f.condomMaterial)) return false
  if (!Array.isArray(f.review)) return false
  return typeof f.hash === 'string' && typeof f.derivedAt === 'string'
}

/** Parse a metafield string. Returns null for anything that is not valid facts. */
export function parseLubeFacts(raw: string | null | undefined): LubeFacts | null {
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    return isLubeFacts(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** True when the product may be a pick (not a pairing candidate, not excluded). */
export function isPickable(facts: LubeFacts | null | undefined): facts is LubeFacts {
  return !!facts && PICKABLE_KINDS.includes(facts.kind)
}
