/**
 * Refinement chips (design section 5.1): feel, flavor, sensation, label claims,
 * comfort needs and brand. Never a gate, and a chip appears only when the engine says enough
 * in-stock products carry that labeled fact (`result.refinements`). Each chip
 * is a link that toggles its answer.
 */
import { LUBE_PAGE_DRAFT_LINES } from '~/lib/lube-lines'
import { lubeUrl } from '~/lib/lube-params'
import type { LubeAnswers, LubeResult } from '~/lib/lube-types'
import type { LubeCopy } from '~/lib/lube-config.server'
import { trackPickerAnswer } from '~/lib/analytics.client'
import { ChipLink } from './ChipLink'
import { entryOf, withoutAnswer } from './lube-ui'

interface Chip {
  key: string
  label: string
  href: string
  on: boolean
  question: string
  answer: string
}

export function refineChips(answers: LubeAnswers, refinements: LubeResult['refinements'], copy: LubeCopy): Chip[] {
  const out: Chip[] = []
  for (const f of refinements.feel) {
    const on = answers.feel === f
    out.push({
      key: `feel-${f}`,
      label: copy.chips.feel[f],
      href: on ? lubeUrl(withoutAnswer(answers, 'feel')) : lubeUrl({ ...answers, feel: f }),
      on,
      question: 'feel',
      answer: f,
    })
  }
  if (refinements.flavored) {
    const on = answers.flavored === true
    out.push({
      key: 'flavored',
      label: copy.chips.flavored,
      href: on ? lubeUrl(withoutAnswer(answers, 'flavored')) : lubeUrl({ ...answers, flavored: true }),
      on,
      question: 'flavored',
      answer: '1',
    })
  }
  for (const s of refinements.sensations) {
    const on = answers.sensation === s
    out.push({
      key: `sensation-${s}`,
      label: copy.chips.sensations[s],
      href: on ? lubeUrl(withoutAnswer(answers, 'sensation')) : lubeUrl({ ...answers, sensation: s }),
      on,
      question: 'sensation',
      answer: s,
    })
  }
  for (const c of refinements.claims) {
    const on = answers.claims.includes(c)
    out.push({
      key: `claim-${c}`,
      label: copy.chips.claims[c],
      href: on ? lubeUrl(withoutAnswer(answers, 'claims', c)) : lubeUrl({ ...answers, claims: [...answers.claims, c] }),
      on,
      question: 'claim',
      answer: c,
    })
  }
  // Comfort needs: label-only, and each one brings its clinician line.
  for (const n of refinements.needs ?? []) {
    const on = answers.need === n
    out.push({
      key: `need-${n}`,
      label: copy.chips.need[n],
      href: on ? lubeUrl(withoutAnswer(answers, 'need')) : lubeUrl({ ...answers, need: n }),
      on,
      question: 'need',
      answer: n,
    })
  }
  for (const b of refinements.brands) {
    const on = answers.brand === b
    out.push({
      key: `brand-${b}`,
      label: b,
      href: on ? lubeUrl(withoutAnswer(answers, 'brand')) : lubeUrl({ ...answers, brand: b }),
      on,
      question: 'brand',
      answer: b,
    })
  }
  return out
}

export function RefineChips({ answers, refinements, copy }: { answers: LubeAnswers; refinements: LubeResult['refinements']; copy: LubeCopy }) {
  const chips = refineChips(answers, refinements, copy)
  if (chips.length === 0) return null
  const entry = entryOf(answers)
  return (
    <nav aria-label={LUBE_PAGE_DRAFT_LINES.refineHeading}>
      <p className="kicker mb-3">{LUBE_PAGE_DRAFT_LINES.refineHeading}</p>
      <div className="flex flex-wrap gap-2">
        {chips.map((c) => (
          <ChipLink
            key={c.key}
            to={c.href}
            on={c.on}
            rel="nofollow"
            onClick={() => trackPickerAnswer({ entry, question: c.question, answer: c.on ? 'remove' : c.answer })}
          >
            {c.label}
          </ChipLink>
        ))}
      </div>
    </nav>
  )
}
