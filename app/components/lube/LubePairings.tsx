/**
 * What goes with the pick (design section 5.4). Rendered below the
 * add-to-cart, never between the pick and its button. At most three, each
 * with its reason line, nothing preselected or auto-added. Each add is its own
 * small ink-outline form, so coral stays on the pick's button alone. A
 * horizontal scroller on mobile keeps at most two hearts in view.
 */
import { useEffect, useRef, useState } from 'react'
import { Link, useFetcher } from 'react-router'
import { LUBE_PAGE_DRAFT_LINES, pairingReason } from '~/lib/lube-lines'
import type { LubePairing } from '~/lib/lube-types'
import type { LubeCopy } from '~/lib/lube-config.server'
import { trackAddToCart, trackPickerPairingAdd, type PickerEntry } from '~/lib/analytics.client'
import { Reveal } from '~/components/motion/Reveal'
import { BaseTintTile } from './BaseTintTile'
import { formatPrice } from './lube-ui'

export const MAX_PAIRINGS = 3

function PairingAdd({ pairing, copy, redirectTo, entry, pickHandle }: {
  pairing: LubePairing
  copy: LubeCopy
  redirectTo: string
  entry: PickerEntry
  pickHandle: string
}) {
  const fetcher = useFetcher<{ ok?: boolean }>()
  const wasSubmitting = useRef(false)
  const isPending = fetcher.state !== 'idle'
  const [refused, setRefused] = useState(false)

  useEffect(() => {
    if (fetcher.state === 'submitting') {
      wasSubmitting.current = true
    } else if (fetcher.state === 'idle' && wasSubmitting.current) {
      wasSubmitting.current = false
      if (fetcher.data?.ok) {
        window.dispatchEvent(new CustomEvent('xdipx:cart-added'))
        const price = Number(pairing.price)
        trackAddToCart({ item_id: pairing.handle, item_name: pairing.title, item_brand: pairing.brand, price }, price)
        trackPickerPairingAdd({ entry, handle: pairing.handle, slot: pairing.slot, pickHandle })
      } else if (fetcher.data && fetcher.data.ok === false) {
        setRefused(true)
      }
    }
  }, [fetcher.state, fetcher.data, pairing, entry, pickHandle])

  if (!pairing.variantId) return null
  if (refused) return <p role="status" className="font-body text-[14px] text-ink">{LUBE_PAGE_DRAFT_LINES.pairingSoldOut}</p>
  return (
    <fetcher.Form method="post" action="/api/cart">
      <input type="hidden" name="intent" value="add-item" />
      <input type="hidden" name="variantId" value={pairing.variantId} />
      <input type="hidden" name="price" value={pairing.price} />
      <input type="hidden" name="redirectTo" value={redirectTo} />
      <button
        type="submit"
        disabled={isPending}
        className="inline-flex min-h-[44px] items-center justify-center rounded-full border border-ink px-4 font-body text-[14px] font-medium text-ink transition-colors duration-[var(--duration-fast)] hover:bg-ink hover:text-paper disabled:cursor-wait disabled:opacity-60"
      >
        {copy.ctas.pick}
      </button>
    </fetcher.Form>
  )
}

interface LubePairingsProps {
  pairings: LubePairing[]
  copy: LubeCopy
  redirectTo: string
  entry: PickerEntry
  pickHandle: string
}

export function LubePairings({ pairings, copy, redirectTo, entry, pickHandle }: LubePairingsProps) {
  const shown = pairings.slice(0, MAX_PAIRINGS)
  if (shown.length === 0) return null
  return (
    <Reveal variant="fade">
      <section aria-labelledby="lube-pairings">
        <h2 id="lube-pairings" className="kicker mb-3">{copy.pairingHeading}</h2>
        <ul className="-mx-6 flex snap-x gap-4 overflow-x-auto px-6 pb-2 [scrollbar-width:none] md:mx-0 md:grid md:grid-cols-3 md:overflow-visible md:px-0">
          {shown.map((pairing) => {
            const reason = copy.pairingReasons[pairing.reasonKey] ?? pairingReason(pairing.reasonKey)
            return (
              <li key={pairing.handle} className="w-[220px] shrink-0 snap-start md:w-auto">
                <BaseTintTile
                  imageUrl={pairing.imageUrl}
                  title={pairing.title}
                  base={null}
                  kind={pairing.kind}
                  caption={false}
                  sizes="220px"
                  widths={[240, 320, 480]}
                />
                <div className="mt-3 font-body">
                  {pairing.brand && (
                    <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-ink-4">{pairing.brand}</p>
                  )}
                  <p className="mt-0.5 font-display text-[1rem] leading-snug text-ink">
                    <Link to={`/products/${pairing.handle}`} className="inline-flex min-h-[44px] items-center hover:underline">{pairing.title}</Link>
                  </p>
                  {reason && <p className="mt-1 text-[13px] leading-snug text-ink-3">{reason}</p>}
                  <p className="mt-1.5 text-[15px] font-semibold text-ink">{formatPrice(pairing.price)}</p>
                  <div className="mt-2">
                    <PairingAdd pairing={pairing} copy={copy} redirectTo={redirectTo} entry={entry} pickHandle={pickHandle} />
                  </div>
                </div>
              </li>
            )
          })}
        </ul>
      </section>
    </Reveal>
  )
}
