/**
 * The answers as editable filters (design section 5.3, result state): one chip
 * per answer, each a link that drops it, and "Edit", which jumps to the
 * questions on the same page. Plain links, so it works with JavaScript off.
 */
import { fillLine, LUBE_PAGE_DRAFT_LINES } from '~/lib/lube-lines'
import type { LubeAnswers } from '~/lib/lube-types'
import type { LubeCopy } from '~/lib/lube-config.server'
import { trackPickerAnswer } from '~/lib/analytics.client'
import { ChipLink } from './ChipLink'
import { answerChips, entryOf } from './lube-ui'

export function AnswerStrip({ answers, copy, editAnchor = '#lube-questions' }: { answers: LubeAnswers; copy: LubeCopy; editAnchor?: string }) {
  const chips = answerChips(answers, copy)
  if (chips.length === 0) return null
  const entry = entryOf(answers)
  return (
    <div className="flex flex-wrap items-center gap-2">
      {chips.map((c) => (
        <ChipLink
          key={`${c.key}-${c.claim ?? ''}`}
          to={c.href}
          on
          ariaLabel={fillLine(LUBE_PAGE_DRAFT_LINES.removeAnswer, { answer: c.label })}
          onClick={() => trackPickerAnswer({ entry, question: c.key, answer: 'remove' })}
        >
          <span>{c.label}</span>
          <span aria-hidden="true" className="text-paper/70">×</span>
        </ChipLink>
      ))}
      <a
        href={editAnchor}
        className="inline-flex min-h-[44px] items-center px-2 font-body text-sm font-medium text-ink underline decoration-ink/40 underline-offset-4 hover:decoration-ink"
      >
        {copy.edit}
      </a>
    </div>
  )
}
