/**
 * Lube picker page: small pure helpers shared by the components. No I/O, no
 * customer-facing sentences of its own (every word comes from lube-lines.ts
 * or the copy config).
 */

import type { LubeBase, LubeKind } from '~/lib/lube-facts'
import { lubeUrl } from '~/lib/lube-params'
import type { EntryPoint, LubeAnswers, LubeIndexProduct, LubeResultProduct } from '~/lib/lube-types'
import type { LubeCopy } from '~/lib/lube-config.server'
import type { PickerEntry } from '~/lib/analytics.client'

export const LUBE_CANONICAL = 'https://xdipx.com/lube'
export const LUBE_COLLECTION_PATH = '/collections/lubricants'

/** "$14.95" from a decimal string. */
export function formatPrice(price: string | number): string {
  const n = typeof price === 'number' ? price : Number(price)
  return Number.isFinite(n) ? `$${n.toFixed(2)}` : ''
}

export function entryOf(answers: LubeAnswers): PickerEntry {
  return answers.entry as EntryPoint as PickerEntry
}

/** Keys of answers that can be removed from the strip one at a time. */
export type StripKey = 'for' | 'with' | 'material' | 'feel' | 'flavored' | 'sensation' | 'claims' | 'need' | 'brand'

/** The answers with one key dropped. A claim value drops only that claim. */
export function withoutAnswer(answers: LubeAnswers, key: StripKey, claim?: string): LubeAnswers {
  const next: LubeAnswers = { ...answers, toys: [...answers.toys], claims: [...answers.claims] }
  if (key === 'claims') {
    next.claims = claim ? next.claims.filter((c) => c !== claim) : []
  } else {
    delete next[key]
    if (key === 'with') delete next.material
  }
  return next
}

/** The URL with one answer dropped. */
export function dropHref(answers: LubeAnswers, key: StripKey, claim?: string): string {
  return lubeUrl(withoutAnswer(answers, key, claim))
}

/** Words for every answer currently given, in strip order, each with the URL that drops it. */
export function answerChips(
  answers: LubeAnswers,
  copy: LubeCopy,
): Array<{ key: StripKey; label: string; href: string; claim?: string }> {
  const out: Array<{ key: StripKey; label: string; href: string; claim?: string }> = []
  const add = (key: StripKey, label: string | undefined, claim?: string) => {
    if (label) out.push({ key, label, href: dropHref(answers, key, claim), ...(claim ? { claim } : {}) })
  }
  if (answers.for) add('for', copy.questions.for.answers[answers.for])
  if (answers.with) add('with', copy.questions.with.answers[answers.with])
  if (answers.material) add('material', copy.questions.material.answers[answers.material])
  if (answers.feel) add('feel', copy.chips.feel[answers.feel])
  if (answers.flavored) add('flavored', copy.chips.flavored)
  if (answers.sensation) add('sensation', copy.chips.sensations[answers.sensation])
  for (const c of answers.claims) add('claims', copy.chips.claims[c], c)
  if (answers.need) add('need', copy.chips.need[answers.need])
  if (answers.brand) add('brand', answers.brand)
  return out
}

/** Tile ground by kind and base (design section 11). */
export function tileGround(kind: LubeKind | 'toy' | null | undefined, base: LubeBase | null | undefined): string {
  if (kind === 'massage_oil' || kind === 'massage_candle') return 'bg-coral-soft'
  if (base === 'oil') return 'bg-coral-soft'
  if (base === 'silicone' || base === 'hybrid') return 'bg-plum-soft'
  if (base === 'water') return 'bg-paper'
  return 'bg-paper-2'
}

/** Split an H1 so the one emphasized word can be set in plum italic. */
export function splitEmphasis(h1: string, word: string): { before: string; em: string; after: string } | null {
  const words = h1.split(' ')
  const i = words.indexOf(word)
  if (i < 0) return null
  return {
    before: words.slice(0, i).join(' '),
    em: word,
    after: words.slice(i + 1).join(' '),
  }
}

/** One row of "See all that fit" or "Also fits": only what the row renders. */
export interface LubeListItem {
  id: string
  handle: string
  title: string
  brand: string
  imageUrl: string | null
  /** The lowest variant price. */
  price: string
  /** True when other sizes cost more, so the row reads "From $x". */
  priceFrom: boolean
  factLine: string
  base: LubeBase | null
  kind: LubeKind
}

const SIZE_IN_TITLE = /[\s,(-]*\b\d+(?:\.\d+)?\s*(?:fl\.?\s*oz|oz|ml|g|grams?)\b\.?\)?/gi

/**
 * The title a card shows. When the product offers a size choice, a size
 * written into the title ("Glide 2oz") would contradict the size selected,
 * so it is dropped; the size control says the size instead.
 */
export function displayTitle(p: LubeIndexProduct): string {
  if (!p.sizesReliable || p.variants.length < 2) return p.title
  const t = p.title.replace(SIZE_IN_TITLE, '').replace(/\s{2,}/g, ' ').trim()
  return t || p.title
}

/** Pure: the row a list item renders, and nothing else. */
export function toListItem(r: LubeResultProduct): LubeListItem {
  const p = r.product
  const min = Number(p.price)
  const priceFrom = p.variants.length > 1 && p.variants.some((v) => Number(v.price) > min)
  return {
    id: p.id,
    handle: p.handle,
    title: displayTitle(p),
    brand: p.brand,
    imageUrl: p.imageUrl,
    price: p.price,
    priceFrom,
    factLine: p.factLine,
    base: p.facts.base?.value ?? null,
    kind: p.facts.kind,
  }
}
