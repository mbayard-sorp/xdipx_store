/**
 * A chip that is a plain link (design section 11): the picker's answers and
 * refinements change the URL, so the page works with JavaScript off. Unlike
 * the discovery Chip it carries no coral dot, so it never spends the page's
 * one coral element. On state is an ink fill; off state is a hairline.
 */
import type { ReactNode } from 'react'
import { Link } from 'react-router'

interface ChipLinkProps {
  to: string
  on?: boolean
  children: ReactNode
  /** Accessible name when the visible text is not enough (a remove x). */
  ariaLabel?: string
  onClick?: () => void
  rel?: string
}

export function ChipLink({ to, on = false, children, ariaLabel, onClick, rel }: ChipLinkProps) {
  return (
    <Link
      to={to}
      preventScrollReset
      {...(ariaLabel ? { 'aria-label': ariaLabel } : {})}
      {...(on ? { 'aria-current': 'true' as const } : {})}
      {...(rel ? { rel } : {})}
      {...(onClick ? { onClick } : {})}
      className={[
        'inline-flex min-h-[44px] items-center gap-2 rounded-full border px-4 py-2 text-sm font-body transition-colors duration-[var(--duration-fast)]',
        on ? 'border-ink bg-ink text-paper' : 'border-line-2 bg-paper text-ink hover:border-ink/60',
      ].join(' ')}
    >
      {children}
    </Link>
  )
}
