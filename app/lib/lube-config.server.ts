/**
 * Lube picker content config: the additive Sanity singleton `lubePickerConfig`.
 *
 * Design: docs/store-team/lube-picker-design.md, sections 8 (Content, Editorial
 * pins) and 10. Holds wording only (questions, answers, chips, intro, title,
 * meta description, pairing reason lines) and the editorial pins. Rules and
 * exclusions are never content: they live in lube-engine.ts.
 *
 * Follows the askEmmaVocabulary pattern: a hardcoded fallback
 * (LUBE_COPY_DEFAULTS, no pins), each field used only when the document has
 * it, cached for five minutes. A missing project, an unpublished document or a
 * failed fetch all read as the fallback. Never touches Neon.
 */

import { createClient } from '@sanity/client'
import { cached } from '~/lib/kv.server'
import { FOR_ANSWERS, type ForAnswer } from './lube-types'
import type { LubePins } from './lube-engine'
import { LUBE_COPY_DEFAULTS, PAIRING_REASONS } from './lube-lines'

export const LUBE_CONFIG_DOC_ID = 'singleton.lubePickerConfig'
const CACHE_KEY = 'sanity:lube-picker-config:v1'
const CACHE_TTL_SECONDS = 300

/** Widen the `as const` literal defaults so Sanity strings fit the same shape. */
type Widen<T> = T extends string ? string : { -readonly [K in keyof T]: Widen<T[K]> }

export type LubeCopy = Widen<typeof LUBE_COPY_DEFAULTS> & {
  /** Pairing reason lines by key, defaults from lube-lines.ts. */
  pairingReasons: Record<string, string>
}

export interface LubePickerConfig {
  copy: LubeCopy
  pins: LubePins
}

/** The raw document as GROQ returns it. Every field is optional. */
export interface LubePickerConfigDoc {
  title?: unknown
  metaDescription?: unknown
  h1?: unknown
  h1Emphasis?: unknown
  kicker?: unknown
  intro?: unknown
  questionFor?: unknown
  answersFor?: unknown
  questionWith?: unknown
  answersWith?: unknown
  questionMaterial?: unknown
  answersMaterial?: unknown
  chipsFeel?: unknown
  chipFlavored?: unknown
  chipsSensation?: unknown
  chipsClaims?: unknown
  chipsNeed?: unknown
  pairingReasons?: unknown
  pins?: unknown
}

const GROQ = `*[_id == $id][0]{
  title, metaDescription, h1, h1Emphasis, kicker, intro,
  questionFor, answersFor, questionWith, answersWith, questionMaterial, answersMaterial,
  chipsFeel, chipFlavored, chipsSensation, chipsClaims, chipsNeed,
  pairingReasons[]{key, line},
  pins
}`

const MAX_LINE = 400
const DASHES = /[\u2013\u2014]/
const HANDLE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/**
 * A content string is used only when it is a non-empty string within length
 * and carries no em or en dash (the charter bans them, and a blank or bad
 * field must never blank the page).
 */
function str(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const t = v.trim()
  if (!t || t.length > MAX_LINE || DASHES.test(t)) return null
  return t
}

function pick(v: unknown, fallback: string): string {
  return str(v) ?? fallback
}

/** Overlay a record of strings onto its defaults, key by key. Unknown keys are ignored. */
function overlay<T extends Record<string, string>>(defaults: T, v: unknown): T {
  const out = { ...defaults }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out
  for (const k of Object.keys(defaults) as Array<keyof T>) {
    const s = str((v as Record<string, unknown>)[k as string])
    if (s) out[k] = s as T[keyof T]
  }
  return out
}

function defaultCopy(): LubeCopy {
  // Structured clone of the literal defaults so callers can never mutate them.
  return { ...(JSON.parse(JSON.stringify(LUBE_COPY_DEFAULTS)) as Widen<typeof LUBE_COPY_DEFAULTS>), pairingReasons: { ...PAIRING_REASONS } }
}

export function parsePins(v: unknown): LubePins {
  const pins: LubePins = {}
  if (!v || typeof v !== 'object' || Array.isArray(v)) return pins
  const keys: Array<ForAnswer | 'default'> = ['default', ...FOR_ANSWERS]
  for (const k of keys) {
    const raw = (v as Record<string, unknown>)[k]
    const h = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
    if (h && h.length <= 120 && HANDLE_RE.test(h)) pins[k] = h
  }
  return pins
}

/** Pure: the raw document (or null) merged over the fallback. Exported for tests. */
export function mergeLubeConfig(doc: LubePickerConfigDoc | null | undefined): LubePickerConfig {
  const copy = defaultCopy()
  if (!doc || typeof doc !== 'object') return { copy, pins: {} }
  const d = LUBE_COPY_DEFAULTS

  copy.title = pick(doc.title, d.title)
  copy.metaDescription = pick(doc.metaDescription, d.metaDescription)
  copy.intro = pick(doc.intro, d.intro)
  copy.kicker = pick(doc.kicker, d.kicker)
  // The H1 and its emphasized word travel together: an emphasis word that is
  // not in the heading would leave the heading without its plum word.
  const h1 = str(doc.h1)
  const em = str(doc.h1Emphasis)
  if (h1 && em && h1.split(/\s+/).includes(em)) {
    copy.h1 = h1
    copy.h1Emphasis = em
  } else if (h1 && h1.split(/\s+/).includes(d.h1Emphasis)) {
    copy.h1 = h1
  }

  copy.questions.for.text = pick(doc.questionFor, d.questions.for.text)
  copy.questions.for.answers = overlay(copy.questions.for.answers, doc.answersFor)
  copy.questions.with.text = pick(doc.questionWith, d.questions.with.text)
  copy.questions.with.answers = overlay(copy.questions.with.answers, doc.answersWith)
  copy.questions.material.text = pick(doc.questionMaterial, d.questions.material.text)
  copy.questions.material.answers = overlay(copy.questions.material.answers, doc.answersMaterial)

  copy.chips.feel = overlay(copy.chips.feel, doc.chipsFeel)
  copy.chips.flavored = pick(doc.chipFlavored, d.chips.flavored)
  copy.chips.sensations = overlay(copy.chips.sensations, doc.chipsSensation)
  copy.chips.claims = overlay(copy.chips.claims, doc.chipsClaims)
  copy.chips.need = overlay(copy.chips.need, doc.chipsNeed)

  if (Array.isArray(doc.pairingReasons)) {
    for (const row of doc.pairingReasons as Array<{ key?: unknown; line?: unknown }>) {
      const key = typeof row?.key === 'string' ? row.key.trim() : ''
      const line = str(row?.line)
      // Only keys the engine can emit; a new key is a code change, not content.
      if (key && line && key in PAIRING_REASONS) copy.pairingReasons[key] = line
    }
  }

  return { copy, pins: parsePins(doc.pins) }
}

function client() {
  const projectId = process.env['SANITY_PROJECT_ID']
  if (!projectId) return null
  const token = process.env['SANITY_API_TOKEN']
  return createClient({
    projectId,
    dataset: process.env['SANITY_DATASET'] ?? 'production',
    apiVersion: '2024-10-01',
    useCdn: !token,
    ...(token ? { token } : {}),
    perspective: 'published',
  })
}

async function fetchDoc(): Promise<LubePickerConfigDoc | null> {
  const c = client()
  if (!c) return null
  try {
    return (await c.fetch<LubePickerConfigDoc | null>(GROQ, { id: LUBE_CONFIG_DOC_ID })) ?? null
  } catch (err) {
    console.error('[lube-config] fetch failed, using fallback:', err instanceof Error ? err.message : err)
    return null
  }
}

/** The page's copy and pins. Never throws; the fallback is always a full config. */
export async function getLubePickerConfig(): Promise<LubePickerConfig> {
  try {
    const doc = await cached<LubePickerConfigDoc | null>(CACHE_KEY, CACHE_TTL_SECONDS, fetchDoc, 60)
    return mergeLubeConfig(doc)
  } catch (err) {
    console.error('[lube-config] read failed, using fallback:', err instanceof Error ? err.message : err)
    return mergeLubeConfig(null)
  }
}

/** Editorial pins only. The index build and the page both read pins through here. */
export async function getLubePins(): Promise<LubePins> {
  return (await getLubePickerConfig()).pins
}
