/**
 * The pick's add-to-cart: the only coral element on the picker (design
 * section 11). Same pattern as FitCard: a fetcher form posting intent
 * add-item to /api/cart, then the `xdipx:cart-added` event and the analytics
 * call on success. It also posts `redirectTo` (the normalized picker URL), so
 * the same form works as a plain post with JavaScript off.
 *
 * Size choice: radio inputs named `variantId` inside the form, preselected
 * with `defaultVariantIndex`, shown only when sizes are reliable; otherwise
 * the single size is text and the variant rides in a hidden input. The price
 * of the chosen size sits on the same row.
 *
 * With JavaScript the fetcher posts in the background (no reload) and the
 * cart drawer opens on `xdipx:cart-added`; without it the browser posts the
 * form and /api/cart answers 303 back to `redirectTo`.
 */
import { useEffect, useRef, useState } from 'react'
import { useFetcher } from 'react-router'
import { FIXED_LINES } from '~/lib/lube-lines'
import type { LubeResultProduct } from '~/lib/lube-types'
import type { LubeCopy } from '~/lib/lube-config.server'
import { trackAddToCart, trackPickerPickAdd, type PickerEntry } from '~/lib/analytics.client'
import { formatPrice } from './lube-ui'

interface LubeAddToCartProps {
  item: LubeResultProduct
  copy: LubeCopy
  redirectTo: string
  entry: PickerEntry
  answersKey: string
  /** Called when the cart refuses the add (the variant sold out since the build). */
  onRefused?: () => void
  /** Called with the chosen size's index. */
  onSizeChange?: (index: number) => void
  /** Show the sold-out line here when the cart refuses and no one else handles it. */
  refusedNote?: boolean
}

export function LubeAddToCart({ item, copy, redirectTo, entry, answersKey, onRefused, onSizeChange, refusedNote = false }: LubeAddToCartProps) {
  const { product } = item
  const variants = product.variants
  const initial = Math.min(Math.max(0, item.defaultVariantIndex), Math.max(0, variants.length - 1))
  const [selected, setSelected] = useState(initial)
  const variant = variants[selected] ?? variants[0]
  const fetcher = useFetcher<{ ok?: boolean; addToCartEventId?: string }>()
  const isPending = fetcher.state !== 'idle'
  const wasSubmitting = useRef(false)
  const showSizes = product.sizesReliable && variants.length > 1

  useEffect(() => {
    if (fetcher.state === 'submitting') {
      wasSubmitting.current = true
    } else if (fetcher.state === 'idle' && wasSubmitting.current) {
      wasSubmitting.current = false
      if (fetcher.data?.ok) {
        window.dispatchEvent(new CustomEvent('xdipx:cart-added'))
        const price = Number(variant?.price ?? product.price)
        trackAddToCart({ item_id: product.id, item_name: product.title, item_brand: product.brand, price }, price)
        trackPickerPickAdd({ entry, handle: product.handle, variantId: variant?.id ?? '', price, answersKey })
      } else if (fetcher.data && fetcher.data.ok === false) {
        onRefused?.()
      }
    }
  }, [fetcher.state, fetcher.data, product, variant, entry, answersKey, onRefused])

  if (!variant || !variant.id) return null
  const price = variant.price ?? product.price
  const sizeLabelId = `lube-size-${product.handle}`

  return (
    <fetcher.Form method="post" action="/api/cart" className="flex flex-col gap-2">
      <input type="hidden" name="intent" value="add-item" />
      <input type="hidden" name="productId" value={product.id} />
      <input type="hidden" name="price" value={String(price)} />
      <input type="hidden" name="redirectTo" value={redirectTo} />

      {/* Size and price share one row, so the button stays in the first screen. */}
      <div className="flex items-center justify-between gap-3 font-body">
        {showSizes ? (
          <fieldset aria-labelledby={sizeLabelId} className="flex min-w-0 flex-wrap items-center gap-2">
            <span id={sizeLabelId} className="mr-0.5 text-[14px] text-ink-3">{copy.size}</span>
            {variants.map((v, i) => (
              <label key={v.id} className={`relative ${v.available ? 'cursor-pointer' : 'cursor-not-allowed opacity-50'}`}>
                <input
                  type="radio"
                  name="variantId"
                  value={v.id}
                  defaultChecked={i === initial}
                  disabled={!v.available}
                  onChange={() => {
                    setSelected(i)
                    onSizeChange?.(i)
                  }}
                  className="peer sr-only"
                />
                <span className="inline-flex min-h-[44px] items-center rounded-full border border-line-2 px-3.5 text-[14px] text-ink transition-colors peer-checked:border-ink peer-checked:bg-ink peer-checked:text-paper peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-ink">
                  {v.sizeLabel}
                </span>
              </label>
            ))}
          </fieldset>
        ) : (
          <>
            <input type="hidden" name="variantId" value={variant.id} />
            <p className="text-[14px] text-ink-3">
              {copy.size} <span className="text-ink">{variant.sizeLabel ?? FIXED_LINES.singleSize}</span>
            </p>
          </>
        )}
        <p className="shrink-0 text-[17px] font-semibold text-ink">{formatPrice(price)}</p>
      </div>

      {refusedNote && fetcher.data?.ok === false && (
        <p role="status" className="font-body text-[14px] text-ink">{FIXED_LINES.staleSoldOut}</p>
      )}

      <button
        type="submit"
        disabled={isPending}
        aria-busy={isPending || undefined}
        className="inline-flex min-h-[52px] w-full items-center justify-center rounded-full bg-coral px-6 font-display text-[17px] font-semibold text-paper transition-opacity duration-[var(--duration-fast)] hover:opacity-90 disabled:cursor-wait disabled:opacity-60"
      >
        {copy.ctas.pick}
      </button>
    </fetcher.Form>
  )
}
