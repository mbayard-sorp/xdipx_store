/**
 * The carried toy (design section 5.2): "For your [toy], silicone. Change".
 * With several toys it reads "For the toys in your bag" and the strictest
 * material applies. When the material is not on file the row says so with the
 * fixed line. "Change" drops the carried toys, so the material question asks.
 */
import { Link } from 'react-router'
import { FIXED_LINES, LUBE_PAGE_DRAFT_LINES, fillLine } from '~/lib/lube-lines'
import { lubeUrl } from '~/lib/lube-params'
import type { LubeAnswers } from '~/lib/lube-types'
import type { LubeCopy } from '~/lib/lube-config.server'
import type { LubeCarried } from '~/lib/lube-page.server'

export function CarriedToyRow({ carried, answers, copy }: { carried: LubeCarried; answers: LubeAnswers; copy: LubeCopy }) {
  if (carried.toys.length === 0) return null
  const lead =
    carried.toys.length === 1
      ? fillLine(FIXED_LINES.carriedToy, { toy: carried.toys[0]!.title ?? carried.toys[0]!.handle })
      : FIXED_LINES.carriedToys
  const material = carried.material ? LUBE_PAGE_DRAFT_LINES.toyMaterialShort[carried.material] : null
  return (
    <div className="font-body text-[14px] text-ink">
      <p className="flex flex-wrap items-center gap-x-2">
        <span>
          {lead}
          {material ? `, ${material}.` : '.'}
        </span>
        <Link
          to={lubeUrl({ ...answers, toys: [] })}
          preventScrollReset
          className="inline-flex min-h-[44px] items-center font-medium text-ink underline decoration-ink/40 underline-offset-4 hover:decoration-ink"
        >
          {copy.change}
        </Link>
      </p>
      {carried.materialUnknown && <p className="text-ink-3">{FIXED_LINES.toyMaterialUnknown}</p>}
    </div>
  )
}
