import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LUBE_FACT_LINE_KEYS, LUBE_PAIRING_REASON_KEYS, LUBE_RULE_IDS } from './lube-engine'
import { LUBE_BASES, LUBE_CLAIMS, LUBE_USES, type Fact, type LubeFacts } from './lube-facts'
import {
  emptyStateLine,
  EMPTY_CAUSE_LABELS,
  clinicianLine,
  factLine,
  FACT_ROW_LINES,
  FIXED_LINES,
  LUBE_COPY_DEFAULTS,
  pairingReason,
  PAIRING_REASONS,
  renderFactRow,
  ruleLine,
  RULE_LINES,
} from './lube-lines'
import type { LubeFactRow, ToyMaterialClass } from './lube-types'

const BANNED: RegExp[] = [
  /\bsafe\b/i,
  /\bsafely\b/i,
  /hypoallergenic/i,
  /\bgentle\b/i,
  /\bprevents?\b/i,
  /\brelieves?\b/i,
  /bestseller/i,
  /\bpopular\b/i,
  /known for/i,
  /trust me/i,
  /\bI love\b/i,
  /my go-to/i,
  /free of/i,
  /buy now/i,
]
const DASHES = /[\u2013\u2014]/

function collectStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v)
  else if (Array.isArray(v)) v.forEach((x) => collectStrings(x, out))
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => collectStrings(x, out))
  return out
}

function fact<T>(value: T): Fact<T> {
  return { value, source: 'maker_text', quote: 'q', confidence: 'high' }
}

function facts(over: Partial<LubeFacts> = {}): LubeFacts {
  return {
    v: 1,
    kind: 'lubricant',
    kindSource: 'maker_text',
    base: fact('water'),
    containsOil: null,
    uses: {},
    condom: { status: 'unknown', source: 'rule' },
    toyCompat: null,
    flavor: null,
    scent: null,
    sensations: {},
    claims: {},
    thickness: null,
    review: [],
    hash: 'h',
    derivedAt: 'now',
    ...over,
  }
}

const MATERIALS: ToyMaterialClass[] = ['silicone', 'soft', 'hard', 'stone', 'unknown']

/** Every rendered row for every key and every value its vars can take. */
function allRenderedRows(): Array<{ label: string; value: string }> {
  const out: Array<{ label: string; value: string }> = []
  for (const lineKey of LUBE_FACT_LINE_KEYS) {
    const varSets: Array<Record<string, string>> = [{}]
    for (const base of LUBE_BASES) for (const material of MATERIALS) varSets.push({ base, material })
    for (const use of LUBE_USES) varSets.push({ use })
    for (const claim of LUBE_CLAIMS) varSets.push({ claim })
    varSets.push({ flavor: 'cherry' }, { flavor: 'unflavored' })
    for (const vars of varSets) {
      out.push(renderFactRow({ label: 'base', tone: 'stated', lineKey, vars } as LubeFactRow))
    }
  }
  return out
}

function allFactLines(): string[] {
  const lines: string[] = []
  for (const base of LUBE_BASES) {
    for (const status of ['labeled_yes', 'labeled_no', 'derived', 'unknown'] as const) {
      lines.push(
        factLine(
          facts({
            base: fact(base),
            thickness: fact('thick'),
            condom: { status, source: 'maker_text', quote: 'q' },
            uses: { vaginal: fact(true), anal: fact(true), toy: fact(true) },
            sensations: { warming: fact(true) },
            flavor: fact('cherry'),
          }),
        ),
      )
    }
  }
  lines.push(factLine(facts({ base: null })))
  lines.push(factLine(facts({ kind: 'massage_oil', base: fact('oil') })))
  lines.push(factLine(facts({ kind: 'massage_candle', base: null })))
  return lines
}

function everyString(): string[] {
  return [
    ...collectStrings(FIXED_LINES),
    ...(['sensitive', 'dryness', 'conceive'] as const).map((n) => clinicianLine(n)),
    ...collectStrings(RULE_LINES),
    ...collectStrings(PAIRING_REASONS),
    ...collectStrings(LUBE_COPY_DEFAULTS),
    ...collectStrings(EMPTY_CAUSE_LABELS),
    ...Object.keys(EMPTY_CAUSE_LABELS).map((k) => emptyStateLine(k as keyof typeof EMPTY_CAUSE_LABELS)),
    ...collectStrings(allRenderedRows()),
    ...allFactLines(),
  ]
}

describe('lube lines: words the page may not use', () => {
  it('no string contains an em dash or en dash', () => {
    for (const s of everyString()) expect(s, s).not.toMatch(DASHES)
  })

  it('the source file contains no em dash or en dash anywhere', () => {
    const src = readFileSync(join(__dirname, 'lube-lines.ts'), 'utf8')
    expect(src).not.toMatch(DASHES)
  })

  it('no string uses a banned word as a claim', () => {
    for (const s of everyString()) for (const re of BANNED) expect(s, `${s} matches ${re}`).not.toMatch(re)
  })

  it('no placeholder is left unfilled in rendered rows and fact lines', () => {
    for (const s of [...collectStrings(allRenderedRows()), ...allFactLines()]) expect(s).not.toMatch(/\{\w+\}/)
  })
})

describe('lube lines: coverage', () => {
  it('every LubeRuleId has a line', () => {
    for (const r of LUBE_RULE_IDS) expect(ruleLine(r).length, r).toBeGreaterThan(0)
    expect(Object.keys(RULE_LINES).sort()).toEqual([...LUBE_RULE_IDS].sort())
  })

  it('every lineKey the engine can emit has a row', () => {
    for (const k of LUBE_FACT_LINE_KEYS) expect(FACT_ROW_LINES[k], k).toBeTypeOf('function')
    expect(Object.keys(FACT_ROW_LINES).sort()).toEqual([...LUBE_FACT_LINE_KEYS].sort())
  })

  it('every pairing reason key has a line', () => {
    for (const k of LUBE_PAIRING_REASON_KEYS) expect(pairingReason(k).length, k).toBeGreaterThan(0)
  })
})

describe('lube lines: wording', () => {
  it('the clinician line is exactly the design draft', () => {
    expect(FIXED_LINES.clinician).toBe(
      "Lube is for comfort and doesn't treat anything. If this keeps happening, a clinician can help you work out why.",
    )
  })

  it('maker-stated and rule-derived condom rows read as the design says', () => {
    expect(renderFactRow({ label: 'condoms', tone: 'stated', lineKey: 'condoms.labeled-latex' })).toEqual({
      label: 'Latex condoms',
      value: 'Labeled for latex condoms',
    })
    const plain = renderFactRow({ label: 'condoms', tone: 'stated', lineKey: 'condoms.labeled' })
    expect(plain.value).toMatch(/condoms/i)
    expect(`${plain.label} ${plain.value}`).not.toMatch(/latex/i)
    const derived = renderFactRow({ label: 'condoms', tone: 'rule', lineKey: 'condoms.derived' })
    expect(derived.label).toBe('Latex condoms')
    // A rule-derived row never reads as a maker label.
    expect(derived.value).not.toMatch(/labeled/i)
    expect(derived.value).not.toBe(plain.value)
    expect(derived.value).not.toMatch(/\{\w+\}/)
  })

  it('unknown facts read "Not on the label"', () => {
    for (const k of ['condoms.unknown', 'flavor.unknown', 'base.unknown', 'use.unknown', 'claim.unknown']) {
      expect(renderFactRow({ label: 'base', tone: 'unknown', lineKey: k, vars: { use: 'anal', claim: 'vegan' } }).value).toBe(
        'Not on the label',
      )
    }
    expect(renderFactRow({ label: 'base', tone: 'stated', lineKey: 'no-such-key' }).value).toBe('Not on the label')
  })

  it('the fact line carries base, thickness and labeled uses, and nothing the facts lack', () => {
    expect(factLine(facts({ thickness: fact('thick'), uses: { vaginal: fact(true), anal: fact(true) } }))).toBe(
      'Water-based, thick. Labeled for vaginal and anal use.',
    )
    expect(factLine(facts())).toBe('Water-based.')
    expect(factLine(facts({ base: null }))).toBe('Base not on the label.')
    expect(factLine(facts())).not.toMatch(/condom|free|vegan|organic/i)
    expect(factLine(facts({ uses: { oral: { value: true, source: 'rule', confidence: 'high' } } }))).toBe('Water-based.')
  })

  it('the empty state names the answer to drop', () => {
    expect(emptyStateLine('brand')).toContain('"brand"')
  })

  it('CTAs come from the whitelist and the H1 is "Find your lube"', () => {
    const whitelist = ["I'll take it ♥", 'Take a peek →', 'Show me', 'Find your fit →']
    for (const c of Object.values(LUBE_COPY_DEFAULTS.ctas)) expect(whitelist).toContain(c)
    expect(LUBE_COPY_DEFAULTS.h1).toBe('Find your lube')
  })
})

describe('lube lines: accuracy review', () => {
  it('the shower note says silicone makes the floor slippery and needs soap', () => {
    expect(FIXED_LINES.showerNote).toMatch(/slippery/)
    expect(FIXED_LINES.showerNote).toMatch(/soap/)
    expect(FIXED_LINES.showerNote).not.toMatch(/Rinse the floor after/)
  })

  it('the need rule line names the label claims and makes no suitability claim', () => {
    const line = RULE_LINES['need-labeled-only']
    expect(line).toMatch(/labeled glycerin-free or fragrance-free/)
    expect(line).not.toMatch(/sensitive|suits|for you/i)
  })

  it('clinician lines per need', () => {
    expect(clinicianLine('dryness')).toBe(FIXED_LINES.clinician)
    expect(clinicianLine('sensitive')).toMatch(/irritation/)
    expect(clinicianLine('sensitive')).toMatch(/stop/i)
    expect(clinicianLine('conceive')).not.toMatch(/keeps happening/)
  })

  it('toy rows describe a toy-compatibility label only', () => {
    const r = renderFactRow({ label: 'toys', tone: 'stated', lineKey: 'toys.labeled', vars: { material: 'silicone' } })
    expect(r.value).toMatch(/toy-compatible/)
  })

  it('the candle row tells the reader to check the wax on the wrist', () => {
    const r = renderFactRow({ label: 'use', tone: 'rule', lineKey: 'candle.wax' })
    expect(r.value).toMatch(/wrist/)
    expect(r.value).not.toMatch(/\bsafe\b/i)
  })

  it('a claim row names every claim it carries', () => {
    const r = renderFactRow({ label: 'claim', tone: 'stated', lineKey: 'claim.labeled', vars: { claim: 'glycerin_free,fragrance_free' } })
    expect(r.value).toBe('Labeled glycerin-free and fragrance-free')
  })
})
