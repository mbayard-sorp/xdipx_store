/**
 * The pick (design sections 5.3 and 11). Never wrapped in Reveal: its image
 * is the LCP and renders with priority. Price, kicker and links are ink; the
 * add-to-cart is the only coral element. The facts list sits between the
 * product and the button; pairings are rendered elsewhere, below the button.
 *
 * Mobile budget (acceptance test 12): at 375 by 667 the button's bottom edge
 * must sit at or above y 600 on the result state, so the tile is narrow, the
 * title is two lines at most, the fact line shows from md up only, the facts
 * rows are compact, size and price share one row, and the rule line, the
 * ships-plain line and the notes all sit below the button.
 *
 * A pick that sold out since the build (or that the cart refuses) shows the
 * fixed sold-out line and offers the first alternate's add-to-cart instead.
 */
import { useCallback, useState } from 'react'
import { Link } from 'react-router'
import { FIXED_LINES, ruleLine } from '~/lib/lube-lines'
import type { LubeResultProduct, LubeRuleId } from '~/lib/lube-types'
import type { LubeCopy } from '~/lib/lube-config.server'
import { trackSelectItem, type PickerEntry } from '~/lib/analytics.client'
import { BaseTintTile } from './BaseTintTile'
import { LubeAddToCart } from './LubeAddToCart'
import { LubeFactsList } from './LubeFactsList'
import { displayTitle, formatPrice } from './lube-ui'

interface LubePickCardProps {
  pick: LubeResultProduct
  /** The product the add-to-cart buys: the pick, or the first alternate when the pick sold out. */
  buyItem: LubeResultProduct
  pickSoldOut: boolean
  /** The first buyable alternate, used if the cart refuses the pick on the client. */
  fallbackItem: LubeResultProduct | null
  copy: LubeCopy
  redirectTo: string
  entry: PickerEntry
  answersKey: string
  ruleId: LubeRuleId | null
  /** The clinician line for the customer's need, when the result says to show it. */
  clinicianText: string | null
  showShowerNote: boolean
}

export function trackPeek(item: LubeResultProduct, index = 0) {
  trackSelectItem('lube_picker', 'Lube picker', {
    item_id: item.product.id,
    item_name: item.product.title,
    item_brand: item.product.brand,
    price: Number(item.product.price),
  }, index)
}

export function LubePickCard({
  pick,
  buyItem,
  pickSoldOut,
  fallbackItem,
  copy,
  redirectTo,
  entry,
  answersKey,
  ruleId,
  clinicianText,
  showShowerNote,
}: LubePickCardProps) {
  const p = pick.product
  const [refused, setRefused] = useState(false)
  const onRefused = useCallback(() => setRefused(true), [])

  const soldOut = pickSoldOut || (refused && !!fallbackItem)
  const target = pickSoldOut ? buyItem : refused && fallbackItem ? fallbackItem : pick

  return (
    <article aria-labelledby="lube-pick-title" className="flex flex-col gap-3">
      <div className="flex gap-4">
        <BaseTintTile
          imageUrl={p.imageUrl}
          title={p.title}
          base={p.facts.base?.value ?? null}
          kind={p.facts.kind}
          priority
          sizes="(min-width: 768px) 176px, 96px"
          widths={[160, 240, 320, 480]}
          className="w-[96px] shrink-0 md:w-[176px]"
        />
        <div className="min-w-0 flex-1">
          <p className="kicker">{copy.yourPick}</p>
          {p.brand && (
            <p className="mt-1 font-mono text-[11px] uppercase tracking-[0.12em] text-ink-4">{p.brand}</p>
          )}
          <h2
            id="lube-pick-title"
            className="mt-0.5 line-clamp-2 font-display text-[1.15rem] leading-[1.2] text-ink md:line-clamp-3 md:text-[1.6rem]"
          >
            {displayTitle(p)}
          </h2>
          <p className="mt-1 hidden font-body text-[14px] leading-snug text-ink-3 md:line-clamp-3">{p.factLine}</p>
          {soldOut && <p className="mt-1 font-body text-[15px] font-semibold text-ink">{formatPrice(p.price)}</p>}
        </div>
      </div>

      <LubeFactsList rows={pick.factRows} />

      {soldOut ? (
        <div className="flex flex-col gap-2">
          <p className="font-body text-[14px] text-ink">{FIXED_LINES.staleSoldOut}</p>
          {target !== pick && (
            <>
              <p className="font-body text-[14px] font-medium text-ink">{displayTitle(target.product)}</p>
              <LubeAddToCart
                key={target.product.handle}
                item={target}
                copy={copy}
                redirectTo={redirectTo}
                entry={entry}
                answersKey={answersKey}
                refusedNote
              />
            </>
          )}
        </div>
      ) : (
        <LubeAddToCart
          item={pick}
          copy={copy}
          redirectTo={redirectTo}
          entry={entry}
          answersKey={answersKey}
          onRefused={onRefused}
          refusedNote={!fallbackItem}
        />
      )}

      {/* Everything optional sits below the button (acceptance test 12). */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 font-body text-[13px]">
        <span className="text-ink-3">{FIXED_LINES.shipsPlain}</span>
        <Link
          to={`/products/${p.handle}`}
          onClick={() => trackPeek(pick)}
          className="inline-flex min-h-[44px] items-center font-medium text-ink underline decoration-ink/40 underline-offset-4 hover:decoration-ink"
        >
          {copy.ctas.pdp}
        </Link>
      </div>

      {ruleId && <p className="font-body text-[13px] leading-snug text-ink-3">{ruleLine(ruleId)}</p>}
      {showShowerNote && <p className="font-body text-[14px] leading-relaxed text-ink">{FIXED_LINES.showerNote}</p>}
      {clinicianText && <p className="font-body text-[14px] leading-relaxed text-ink-3">{clinicianText}</p>}
    </article>
  )
}
