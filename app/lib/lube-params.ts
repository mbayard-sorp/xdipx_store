/**
 * Lube picker: URL parameters.
 *
 * Design: docs/store-team/lube-picker-design.md, sections 5.1, 5.2, 8 (Page)
 * and 12. Answers live in whitelisted, normalized query parameters. Unknown
 * parameters are dropped before anything else sees them, so they never change
 * the response or the cache key (acceptance test 14).
 *
 * Pure and client-safe. No I/O.
 */

import {
  LUBE_CLAIMS,
  SENSATIONS,
  THICKNESSES,
  type LubeClaim,
  type Sensation,
  type Thickness,
} from './lube-facts'
import {
  ENTRY_POINTS,
  FOR_ANSWERS,
  LUBE_LIST_PAGE,
  LUBE_MORE_MAX,
  LUBE_STEPS,
  MATERIAL_ANSWERS,
  NEED_ANSWERS,
  WITH_ANSWERS,
  type EntryPoint,
  type ForAnswer,
  type LubeStepParam,
  type LubeAnswers,
  type MaterialAnswer,
  type NeedAnswer,
  type WithAnswer,
} from './lube-types'

export const LUBE_PATH = '/lube'

/** Parameter names, in the fixed order lubeUrl writes them. */
export const LUBE_PARAM_ORDER = [
  'for',
  'with',
  'material',
  'toy',
  'feel',
  'flavored',
  'sensation',
  'claim',
  'need',
  'brand',
  'step',
  'more',
  'entry',
] as const

export const MAX_TOYS = 10
export const MAX_TOY_HANDLE_LENGTH = 120
export const MAX_BRAND_LENGTH = 60

const TOY_HANDLE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
/** Brand names as makers write them: letters, digits, spaces and a few marks. */
const BRAND_RE = /^[\p{L}\p{N}][\p{L}\p{N} &'.+-]*$/u

/** Read at most this many values of any one key, so a flood of repeats costs nothing. */
const MAX_VALUES_PER_KEY = 50

function values(search: URLSearchParams, key: string): string[] {
  return search.getAll(key).slice(0, MAX_VALUES_PER_KEY)
}

function normalizeToken(raw: string): string {
  return raw.length > 40 ? '' : raw.trim().toLowerCase()
}

/** First value of `key` that is in `allowed`, or undefined. */
function firstOf<T extends string>(search: URLSearchParams, key: string, allowed: readonly T[]): T | undefined {
  for (const raw of values(search, key)) {
    const v = normalizeToken(raw)
    if ((allowed as readonly string[]).includes(v)) return v as T
  }
  return undefined
}

function normalizeToy(raw: string): string | null {
  if (raw.length > MAX_TOY_HANDLE_LENGTH + 8) return null
  const v = raw.trim().toLowerCase()
  if (v.length === 0 || v.length > MAX_TOY_HANDLE_LENGTH) return null
  return TOY_HANDLE_RE.test(v) ? v : null
}

function normalizeBrand(raw: string): string | null {
  if (raw.length > MAX_BRAND_LENGTH * 2) return null
  const v = raw.trim().replace(/\s+/g, ' ')
  if (v.length === 0 || v.length > MAX_BRAND_LENGTH) return null
  return BRAND_RE.test(v) ? v : null
}

function sortedUnique<T extends string>(list: T[]): T[] {
  return [...new Set(list)].sort()
}

function parseToys(search: URLSearchParams): string[] {
  const seen = new Set<string>()
  for (const raw of values(search, 'toy')) {
    const v = normalizeToy(raw)
    if (v) seen.add(v)
    if (seen.size >= MAX_TOYS) break
  }
  return [...seen].sort()
}

function parseClaims(search: URLSearchParams): LubeClaim[] {
  const out: LubeClaim[] = []
  for (const raw of values(search, 'claim')) {
    const v = normalizeToken(raw)
    if ((LUBE_CLAIMS as readonly string[]).includes(v)) out.push(v as LubeClaim)
  }
  return sortedUnique(out)
}

/**
 * Read the answers from a query string. Only whitelisted parameters are read;
 * every value is checked against the contract constants and an invalid value
 * is dropped. For a key that takes one value, the first valid value wins.
 */
export function parseLubeAnswers(search: URLSearchParams): LubeAnswers {
  const answers: LubeAnswers = {
    toys: parseToys(search),
    claims: parseClaims(search),
    entry: firstOf<EntryPoint>(search, 'entry', ENTRY_POINTS) ?? 'direct',
  }

  const forAnswer = firstOf<ForAnswer>(search, 'for', FOR_ANSWERS)
  if (forAnswer) answers.for = forAnswer

  // "What it is used with" is not asked on the massage branch. A condoms
  // answer that arrives anyway is kept, so the page can say massage oils
  // never go with condoms instead of quietly showing them.
  const rawWith = firstOf<WithAnswer>(search, 'with', WITH_ANSWERS)
  const withAnswer =
    forAnswer === 'massage' ? (rawWith === 'condoms' || rawWith === 'both' ? rawWith : undefined) : rawWith
  if (withAnswer) answers.with = withAnswer

  // The material follow-up exists only for "a toy" with no toy carried in.
  if (forAnswer !== 'massage' && (withAnswer === 'toy' || withAnswer === 'both') && answers.toys.length === 0) {
    const material = firstOf<MaterialAnswer>(search, 'material', MATERIAL_ANSWERS)
    if (material) answers.material = material
  }

  const feel = firstOf<Thickness>(search, 'feel', THICKNESSES)
  if (feel) answers.feel = feel

  if (values(search, 'flavored').some((v) => v.trim() === '1')) answers.flavored = true

  const sensation = firstOf<Sensation>(search, 'sensation', SENSATIONS)
  if (sensation) answers.sensation = sensation

  const need = firstOf<NeedAnswer>(search, 'need', NEED_ANSWERS)
  if (need) answers.need = need

  for (const raw of values(search, 'brand')) {
    const brand = normalizeBrand(raw)
    if (brand) {
      answers.brand = brand
      break
    }
  }

  // The page-only step survives only on an otherwise unanswered page, where
  // "Skip" on question one is the one thing that needs it.
  const step = firstOf<LubeStepParam>(search, 'step', LUBE_STEPS)
  const nothingAnswered =
    !answers.for &&
    !answers.with &&
    !answers.material &&
    answers.toys.length === 0 &&
    !answers.feel &&
    !answers.flavored &&
    !answers.sensation &&
    answers.claims.length === 0 &&
    !answers.need &&
    !answers.brand
  if (step && nothingAnswered) answers.step = step

  // "Show more" on the full list: a positive multiple of the page size, capped.
  for (const raw of values(search, 'more')) {
    const v = raw.trim()
    if (!/^\d{1,5}$/.test(v)) continue
    const n = Number(v)
    if (n > 0 && n % LUBE_LIST_PAGE === 0 && n <= LUBE_MORE_MAX) {
      answers.more = n
      break
    }
  }

  return answers
}

/** Write answers as raw parameters, in the fixed order, without validating them. */
function toSearchParams(answers: Partial<LubeAnswers>, includePresentation: boolean): URLSearchParams {
  const p = new URLSearchParams()
  if (answers.for) p.append('for', answers.for)
  if (answers.with) p.append('with', answers.with)
  if (answers.material) p.append('material', answers.material)
  for (const t of answers.toys ?? []) p.append('toy', t)
  if (answers.feel) p.append('feel', answers.feel)
  if (answers.flavored) p.append('flavored', '1')
  if (answers.sensation) p.append('sensation', answers.sensation)
  for (const c of answers.claims ?? []) p.append('claim', c)
  if (answers.need) p.append('need', answers.need)
  if (answers.brand) p.append('brand', answers.brand)
  if (includePresentation && answers.step) p.append('step', answers.step)
  if (includePresentation && answers.more) p.append('more', String(answers.more))
  if (includePresentation && answers.entry && answers.entry !== 'direct') p.append('entry', answers.entry)
  return p
}

/** Normalize, then serialize in the fixed order. */
function serialize(answers: Partial<LubeAnswers>, includePresentation: boolean): string {
  const normalized = parseLubeAnswers(toSearchParams(answers, true))
  return toSearchParams(normalized, includePresentation).toString()
}

/**
 * The normalized picker URL: `/lube` plus parameters in one fixed order,
 * repeatable values sorted and deduplicated, defaults omitted, invalid values
 * dropped. Parsing the result and rebuilding it gives the same string.
 */
export function lubeUrl(answers: Partial<LubeAnswers> = {}): string {
  const qs = serialize(answers, true)
  return qs ? `${LUBE_PATH}?${qs}` : LUBE_PATH
}

/**
 * A stable key of the answers that affect the result. Leaves out `entry` and
 * `step` and `more`, so two URLs that differ only in those or in unknown parameters
 * share a key.
 */
export function lubeAnswersKey(answers: Partial<LubeAnswers>): string {
  return serialize(answers, false)
}

/**
 * True when any answer, refinement or carried toy is present. An answered
 * state is `noindex, follow` and canonical to `/lube`. `entry` alone does not
 * count: it is measurement, never an input to the pick.
 */
export function isAnswered(answers: Partial<LubeAnswers>): boolean {
  return lubeAnswersKey(answers) !== ''
}

/**
 * True when the page for these answers is `noindex, follow`: any answer, or the
 * page-only step, or a "show more" page. All stay canonical to `/lube`.
 */
export function isLubeNoindex(answers: Partial<LubeAnswers>): boolean {
  return isAnswered(answers) || !!answers.step || !!answers.more
}
