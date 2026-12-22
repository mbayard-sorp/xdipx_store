/**
 * The pick's compatibility facts (design sections 6.4 and 11): a plain
 * definition list with hairline rules, at most three rows, and a source line
 * beneath. No checkmarks, shields, hearts or badges. An unknown fact renders
 * "Not on the label" in secondary ink and is never hidden.
 */
import { FIXED_LINES, renderFactRow } from '~/lib/lube-lines'
import type { LubeFactRow } from '~/lib/lube-types'

export const MAX_FACT_ROWS = 3

export function LubeFactsList({ rows }: { rows: LubeFactRow[] }) {
  const shown = rows.slice(0, MAX_FACT_ROWS)
  if (shown.length === 0) return null
  const anyStated = shown.some((r) => r.tone === 'stated')
  const anyRule = shown.some((r) => r.tone === 'rule')
  return (
    <div>
      <dl className="border-b border-line font-body text-[13px] leading-snug md:text-[14px]">
        {shown.map((row, i) => {
          const { label, value } = renderFactRow(row)
          return (
            <div key={`${row.lineKey}-${i}`} className="flex items-baseline justify-between gap-4 border-t border-line py-1 md:py-1.5">
              <dt className="shrink-0 text-ink-3">{label}</dt>
              <dd className={`text-right ${row.tone === 'unknown' ? 'text-ink-3' : 'text-ink'}`}>{value}</dd>
            </div>
          )
        })}
      </dl>
      <p className="mt-1 font-body text-[12px] leading-snug text-ink-4">
        {anyStated || !anyRule ? FIXED_LINES.sourceLabel : null}
        {anyStated && anyRule ? ' ' : null}
        {anyRule ? FIXED_LINES.sourceRule : null}
      </p>
    </div>
  )
}
