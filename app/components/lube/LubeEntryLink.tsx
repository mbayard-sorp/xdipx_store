/**
 * Lube picker entry link: one small, plain ink link with a hairline underline.
 *
 * Design: docs/store-team/lube-picker-design.md, section 9. Never coral, so it
 * never competes with a page's add-to-cart. Renders nothing until the picker's
 * launch gate passes (`lubePickerLive` from the store layout loader).
 */
import { Link, useRouteLoaderData } from 'react-router'
import { LUBE_ENTRY_COPY, type LubeEntryLine } from '~/lib/lube-entry-copy'
import { lubeUrl } from '~/lib/lube-params'

/** True when the store layout loader says the picker is live. False anywhere else. */
export function useLubePickerLive(): boolean {
  const layout = useRouteLoaderData('routes/_layout') as { lubePickerLive?: boolean } | undefined
  return layout?.lubePickerLive === true
}

interface LubeEntryLinkProps {
  to: string
  copy: LubeEntryLine
  /** Set on product pages, where the link carries a handle. */
  nofollow?: boolean
  className?: string
}

export function LubeEntryLink({ to, copy, nofollow = false, className = '' }: LubeEntryLinkProps) {
  const live = useLubePickerLive()
  if (!live) return null
  return (
    <p className={`font-body text-sm text-ink-3 ${className}`}>
      {copy.lead && <span className="mr-2">{copy.lead}</span>}
      <Link
        to={to}
        {...(nofollow ? { rel: 'nofollow' } : {})}
        className="whitespace-nowrap font-medium text-ink underline decoration-ink/40 underline-offset-4 hover:decoration-ink transition-colors"
      >
        {copy.cta}
      </Link>
    </p>
  )
}

/** Product types that count as a toy for the product page link (section 9). */
export const LUBE_LINK_TOY_TYPES: readonly string[] = [
  'vibrator', 'dildo', 'anal', 'cock-ring', 'stroker', 'couples', 'harness', 'extender', 'pump',
]

/** Which picker link a product page gets: the anal answer, the carried toy, or none. */
export function lubePdpLinkKind(
  productTypeDial: string | null | undefined,
  productSubtypeDial: string | null | undefined,
): 'anal' | 'toy' | null {
  if (productSubtypeDial === 'douche-enema') return 'anal'
  if (productTypeDial && LUBE_LINK_TOY_TYPES.includes(productTypeDial)) return 'toy'
  return null
}

/** The product page entry, in the pairing zone. Renders whether or not Pairs-with has items. */
export function LubePdpEntry({ handle, productTypeDial, productSubtypeDial }: {
  handle: string
  productTypeDial?: string | null | undefined
  productSubtypeDial?: string | null | undefined
}) {
  const kind = lubePdpLinkKind(productTypeDial, productSubtypeDial)
  if (kind === 'anal') {
    return <LubeEntryLink to={lubeUrl({ for: 'anal', entry: 'anal-pdp' })} copy={LUBE_ENTRY_COPY.analPdp} nofollow className="mt-8" />
  }
  if (kind === 'toy') {
    return <LubeEntryLink to={lubeUrl({ toys: [handle], entry: 'pdp' })} copy={LUBE_ENTRY_COPY.pdp} nofollow className="mt-8" />
  }
  return null
}

/** The slim strip above the Lubricants collection grid. */
export function LubeCollectionStrip() {
  return (
    <LubeEntryLink
      to={lubeUrl({ entry: 'collection' })}
      copy={LUBE_ENTRY_COPY.collection}
      className="mb-4 border-y border-line py-3"
    />
  )
}

/** The Compass link out, below the fit card. */
export function LubeCompassLink({ className = '' }: { className?: string }) {
  return <LubeEntryLink to={lubeUrl({ entry: 'compass' })} copy={LUBE_ENTRY_COPY.compass} className={className} />
}
