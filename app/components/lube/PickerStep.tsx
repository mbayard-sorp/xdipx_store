/**
 * One picker question (design section 5.1 and the mobile wireframe in 5.3).
 * Every answer is a plain link built with lubeUrl, so the page works with
 * JavaScript off. Option rows are at least 56px tall. The chosen answer is an
 * ink fill, never coral.
 */
import { Link } from 'react-router'
import { fillLine } from '~/lib/lube-lines'
import { lubeUrl } from '~/lib/lube-params'
import {
  MATERIAL_ANSWERS,
  WITH_ANSWERS,
  type ForAnswer,
  type LubeAnswers,
} from '~/lib/lube-types'
import type { LubeCopy } from '~/lib/lube-config.server'
import type { LubeStep } from '~/lib/lube-page.server'
import { trackPickerAnswer } from '~/lib/analytics.client'
import { ChipLink } from './ChipLink'
import { entryOf } from './lube-ui'

interface PickerStepProps {
  step: LubeStep
  steps: LubeStep[]
  answers: LubeAnswers
  branches: ForAnswer[]
  copy: LubeCopy
  /** First-screen treatment: larger question, Skip and the show-pick link below. */
  primary?: boolean
  /** Where "Skip" goes. Omitted when there is no question after this one. */
  skipHref?: string | null
  /** Anchor of the rendered pick, for the show-pick link. */
  pickAnchor?: string
}

export function stepOptions(step: LubeStep, answers: LubeAnswers, branches: ForAnswer[], copy: LubeCopy) {
  if (step === 'for') {
    return branches.map((v) => ({
      value: v,
      label: copy.questions.for.answers[v],
      href: lubeUrl({ ...answers, for: v }),
      selected: answers.for === v,
    }))
  }
  if (step === 'with') {
    return WITH_ANSWERS.map((v) => ({
      value: v,
      label: copy.questions.with.answers[v],
      href: lubeUrl({ ...answers, with: v }),
      selected: answers.with === v,
    }))
  }
  return MATERIAL_ANSWERS.map((v) => ({
    value: v,
    label: copy.questions.material.answers[v],
    href: lubeUrl({ ...answers, material: v }),
    selected: answers.material === v,
  }))
}

/** Text links that are tap targets: at least 44px tall. */
const TAP_LINK =
  'inline-flex min-h-[44px] items-center font-medium text-ink underline decoration-ink/40 underline-offset-4 hover:decoration-ink'

function questionText(step: LubeStep, copy: LubeCopy): string {
  return copy.questions[step].text
}

export function PickerStep({ step, steps, answers, branches, copy, primary = false, skipHref, pickAnchor = '#lube-pick' }: PickerStepProps) {
  const opts = stepOptions(step, answers, branches, copy)
  if (opts.length === 0) return null
  const n = steps.indexOf(step) + 1
  const headingId = `lube-q-${step}`
  const entry = entryOf(answers)

  return (
    <section aria-labelledby={headingId} className="w-full">
      <div className="flex items-baseline justify-between gap-4">
        <h2
          id={headingId}
          className={`font-display text-ink leading-[1.1] tracking-[-0.01em] ${primary ? 'text-[1.9rem] md:text-[2.4rem]' : 'text-[1.4rem]'}`}
        >
          {questionText(step, copy)}
        </h2>
        {steps.length > 1 && n > 0 && (
          <span className="kicker shrink-0">{fillLine(copy.stepOf, { step: String(n), total: String(steps.length) })}</span>
        )}
      </div>

      <ul className={`${primary ? 'mt-6' : 'mt-4'} flex flex-col gap-2`}>
        {opts.map((o) => (
          <li key={o.value}>
            <Link
              to={o.href}
              preventScrollReset
              {...(o.selected ? { 'aria-current': 'true' as const } : {})}
              onClick={() => trackPickerAnswer({ entry, question: step, answer: o.value })}
              className={[
                'flex min-h-[56px] w-full items-center justify-between gap-3 rounded-[var(--radius)] border px-5 font-body text-[16px] transition-colors duration-[var(--duration-fast)]',
                o.selected ? 'border-ink bg-ink text-paper' : 'border-line-2 bg-paper text-ink hover:border-ink/60',
              ].join(' ')}
            >
              <span>{o.label}</span>
              <svg aria-hidden="true" width="8" height="14" viewBox="0 0 8 14" fill="none" className="shrink-0">
                <path d="M1 1l6 6-6 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </Link>
          </li>
        ))}
      </ul>

      {primary && (
        <p className="mt-3 flex flex-wrap items-center gap-x-3 font-body text-[15px] text-ink-3">
          {skipHref && (
            <>
              <Link to={skipHref} preventScrollReset className={TAP_LINK}>
                {copy.skip}
              </Link>
              <span aria-hidden="true">·</span>
            </>
          )}
          <a href={pickAnchor} className={TAP_LINK}>
            {copy.showPickNow}
          </a>
        </p>
      )}
    </section>
  )
}

/** Where "Skip" goes from a first-screen question: the next question, or nowhere when this is the last. */
export function skipTarget(step: LubeStep, steps: LubeStep[], answers: LubeAnswers): string | null {
  const i = steps.indexOf(step)
  if (i < 0 || i >= steps.length - 1) return null
  if (step === 'for') return lubeUrl({ ...answers, step: 'with' })
  return null
}

/**
 * The open question as one compact row of chips, right under the pick on the
 * result state at mobile widths (acceptance test 12). The full questions
 * still follow further down as the "Edit" target.
 */
export function NextQuestionChips({ step, answers, branches, copy }: {
  step: LubeStep
  answers: LubeAnswers
  branches: ForAnswer[]
  copy: LubeCopy
}) {
  const opts = stepOptions(step, answers, branches, copy)
  if (opts.length === 0) return null
  const entry = entryOf(answers)
  const headingId = `lube-next-${step}`
  return (
    <nav aria-labelledby={headingId} className="md:hidden">
      <p id={headingId} className="font-display text-[1.1rem] leading-tight text-ink">{questionText(step, copy)}</p>
      <div className="-mx-6 mt-2 overflow-x-auto px-6 [scrollbar-width:none]">
        <div className="flex w-max gap-2">
          {opts.map((o) => (
            <ChipLink
              key={o.value}
              to={o.href}
              on={o.selected}
              onClick={() => trackPickerAnswer({ entry, question: step, answer: o.value })}
            >
              {o.label}
            </ChipLink>
          ))}
        </div>
      </div>
    </nav>
  )
}
