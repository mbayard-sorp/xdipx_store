import { inArray } from 'drizzle-orm'
import { db } from './db.server'
import { colorSwatchCache } from '../../db/schema'
import { generateWithSystem } from './claude.server'
import { kvGet, kvSet, KV_KEYS } from './kv.server'

type SwatchMap = Record<string, string>

/**
 * Every known label, resolved or not. `null` means inference already failed
 * for that label, so it is a settled answer and must not be looked up again.
 *
 * This used to hold only resolved hexes, which sent every render showing an
 * unresolvable label (15 of 197 rows, 2026-12-17) back to Neon, and every
 * cold instance read Neon for the rest. Product pages and the homepage call
 * this on every render, so crawler traffic alone kept the Neon compute from
 * ever suspending. The whole table now lives in one KV blob; Neon is read only
 * when KV is cold or a label has never been seen.
 */
const hot = new Map<string, string | null>()
let loaded = false

const KV_TTL_SECONDS = 7 * 24 * 60 * 60

type StoredMap = Record<string, string | null>

/** Fill `hot` from KV, or from Neon (seeding KV) when KV is cold. Once per instance. */
async function loadAll(): Promise<void> {
  if (loaded) return
  let all = await kvGet<StoredMap>(KV_KEYS.swatchMap).catch(() => null)
  if (!all || typeof all !== 'object' || Array.isArray(all)) {
    const rows = await db
      .select({ colorKey: colorSwatchCache.colorKey, hex: colorSwatchCache.hex })
      .from(colorSwatchCache)
    all = {}
    for (const r of rows) all[r.colorKey] = r.hex && HEX_RE.test(r.hex) ? r.hex : null
    await kvSet(KV_KEYS.swatchMap, all, KV_TTL_SECONDS).catch(() => {})
  }
  for (const [key, hex] of Object.entries(all)) {
    hot.set(key, typeof hex === 'string' && HEX_RE.test(hex) ? hex : null)
  }
  loaded = true
}

/** Test hook: forget the per-instance cache. */
export function __resetSwatchCacheForTests(): void {
  hot.clear()
  loaded = false
}

const HEX_RE = /^#[0-9a-f]{6}$/i

function normalize(label: string): string {
  return label.trim().toLowerCase()
}

function stripFences(raw: string): string {
  return raw.replace(/^```(?:json)?\n?/i, '').replace(/\n?```$/i, '').trim()
}

async function inferWithClaude(labels: string[]): Promise<SwatchMap> {
  const system = `You map fabric / garment / product color names to a single 6-digit hex color that visually approximates the label. Return ONLY valid JSON: an object mapping each input label (exactly as given, verbatim) to a "#RRGGBB" string. No commentary, no markdown. If a label is patterned (camo, tie-dye, print), pick the dominant hue.`
  const user = `Map each of these color labels to a hex code:\n${JSON.stringify(labels)}\n\nReturn only JSON like {"Sage":"#7C8F78","Heather Dusk":"#8A8390"}.`

  const raw = await generateWithSystem({
    system,
    user,
    maxTokens: Math.min(256, 32 + labels.length * 24),
    timeoutMs: 1500,
    caller: 'swatches',
  })
  const parsed = JSON.parse(stripFences(raw)) as Record<string, unknown>
  const out: SwatchMap = {}
  for (const label of labels) {
    const hex = parsed[label]
    if (typeof hex === 'string' && HEX_RE.test(hex)) {
      out[normalize(label)] = hex.toLowerCase()
    }
  }
  return out
}

/**
 * Returns a `{ [normalizedLabel]: "#rrggbb" }` map for the given labels.
 * Hot cache → DB → Claude inference (single batched call, 1500ms timeout).
 * Unresolvable labels are simply omitted so callers fall through to
 * their own defaults (COLOR_MAP, cream-2).
 */
export async function getSwatchMap(labels: string[]): Promise<SwatchMap> {
  if (labels.length === 0) return {}

  const uniqueLabels = Array.from(
    new Map(labels.map(l => [normalize(l), l])).entries(),
  )

  const result: SwatchMap = {}
  try {
    await loadAll()
  } catch (err) {
    console.warn('[swatches] cache load failed:', (err as Error).message)
    return result
  }

  const stillMissing: { key: string; label: string }[] = []
  for (const [key, label] of uniqueLabels) {
    if (hot.has(key)) {
      const hex = hot.get(key)
      if (hex) result[key] = hex
    } else {
      stillMissing.push({ key, label })
    }
  }
  if (stillMissing.length === 0) return result

  try {
    // Unknown to KV is not proof the label is new (a lost KV write, another
    // instance's insert), so ask Neon before paying for inference.
    const rows = await db
      .select({ colorKey: colorSwatchCache.colorKey, hex: colorSwatchCache.hex })
      .from(colorSwatchCache)
      .where(inArray(colorSwatchCache.colorKey, stillMissing.map(m => m.key)))
    const known = new Map(rows.map(r => [r.colorKey, r.hex && HEX_RE.test(r.hex) ? r.hex : null]))
    for (const m of stillMissing) {
      if (!known.has(m.key)) continue
      const hex = known.get(m.key) ?? null
      hot.set(m.key, hex)
      if (hex) result[m.key] = hex
    }
    const toInfer = stillMissing.filter(m => !known.has(m.key))
    if (toInfer.length === 0) {
      await kvSet(KV_KEYS.swatchMap, Object.fromEntries(hot), KV_TTL_SECONDS).catch(() => {})
      return result
    }

    let inferred: SwatchMap = {}
    try {
      inferred = await inferWithClaude(toInfer.map(m => m.label))
    } catch (err) {
      console.warn('[swatches] inference failed:', (err as Error).message)
    }

    const rowsToInsert = toInfer.map(m => ({
      colorKey: m.key,
      label: m.label,
      hex: inferred[m.key] ?? null,
      source: 'ai',
    }))
    try {
      await db.insert(colorSwatchCache).values(rowsToInsert).onConflictDoNothing()
    } catch (err) {
      console.warn('[swatches] cache insert failed:', (err as Error).message)
    }
    for (const m of toInfer) {
      const hex = inferred[m.key] ?? null
      hot.set(m.key, hex)
      if (hex) result[m.key] = hex
    }
    // Republish the whole known set. A concurrent writer can drop a label here;
    // the cost is one later Neon read for it, never a wrong color.
    await kvSet(KV_KEYS.swatchMap, Object.fromEntries(hot), KV_TTL_SECONDS).catch(() => {})
    return result
  } catch (err) {
    console.warn('[swatches] lookup failed:', (err as Error).message)
    return result
  }
}
