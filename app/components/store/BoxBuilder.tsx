import { useState } from 'react'
import { useFetcher } from 'react-router'
import { shopifyImageUrl } from '~/lib/shopify-image'
import { discountedUnitPrice, quoteBox, type BoxTier } from '~/lib/box-offers'

export interface BoxBuilderFlavor {
  handle: string
  label: string
  shopifyProductId: string
  variantId: string
  price: number
  image: string | null
  available: boolean
}

export interface BoxBuilderData {
  heading: string
  blurb: string
  tiers: BoxTier[]
  maxPerFlavor: number
  flavors: BoxBuilderFlavor[]
}

interface BoxBuilderProps {
  box: BoxBuilderData
  /** Handle of the PDP this renders on; its flavor sorts first. */
  currentHandle: string
}

const money = (n: number) => `$${n.toFixed(2)}`

export function BoxBuilder({ box, currentHandle }: BoxBuilderProps) {
  const fetcher = useFetcher<{ ok?: boolean; error?: string }>()
  const [qty, setQty] = useState<Record<string, number>>({})

  const flavors = [...box.flavors].sort(
    (a, b) => Number(b.handle === currentHandle) - Number(a.handle === currentHandle),
  )
  const unit = flavors[0]?.price ?? 0
  const quote = quoteBox(
    flavors.map(f => ({ quantity: qty[f.handle] ?? 0, unitPrice: f.price })),
    box.tiers,
  )
  const adding = fetcher.state !== 'idle'
  const added = fetcher.state === 'idle' && fetcher.data?.ok === true

  const bump = (handle: string, delta: number) =>
    setQty(q => {
      const n = Math.max(0, Math.min(box.maxPerFlavor, (q[handle] ?? 0) + delta))
      return { ...q, [handle]: n }
    })

  const addBox = () => {
    const fd = new FormData()
    fd.set('intent', 'addMany')
    let i = 0
    for (const f of flavors) {
      const n = qty[f.handle] ?? 0
      if (n <= 0 || !f.available) continue
      fd.set(`variantId_${i}`, f.variantId)
      fd.set(`quantity_${i}`, String(n))
      fd.set(`price_${i}`, String(f.price))
      fd.set(`productId_${i}`, f.shopifyProductId)
      i++
    }
    if (i === 0) return
    fetcher.submit(fd, { method: 'post', action: '/api/cart' })
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('xdipx:cart-added'))
  }

  const progress = quote.next
    ? `Add ${quote.next.minQty - quote.qty} more for ${quote.next.pct}% off every tin.`
    : `You've got the best price: ${quote.tier?.pct ?? 0}% off every tin.`

  return (
    <section id="build-your-box" className="mt-10 mb-6" aria-labelledby="box-builder-heading">
      <p className="kicker mb-1">Mix &amp; match</p>
      <h2
        id="box-builder-heading"
        className="text-2xl md:text-3xl font-bold text-ink"
        style={{ fontFamily: 'var(--font-display)' }}
      >
        {box.heading}
      </h2>
      <p className="text-ink-3 mt-1 text-[15px]">{box.blurb}</p>

      <ul className="mt-4 flex flex-wrap gap-2" aria-label="Box pricing">
        <li className="rounded-full border border-line-2 bg-paper-2 px-3 py-1.5 text-[13px] text-ink">
          1 to {(box.tiers[0]?.minQty ?? 2) - 1}: {money(unit)} each
        </li>
        {box.tiers.map(t => (
          <li
            key={t.minQty}
            className={`rounded-full border px-3 py-1.5 text-[13px] ${
              quote.tier?.minQty === t.minQty
                ? 'border-plum bg-plum-soft text-plum-2 font-semibold'
                : 'border-line-2 bg-paper-2 text-ink'
            }`}
          >
            {t.minQty}+: {money(discountedUnitPrice(unit, t.pct))} each, {t.pct}% off
          </li>
        ))}
      </ul>

      <ul className="mt-5 grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        {flavors.map(f => {
          const n = qty[f.handle] ?? 0
          return (
            <li
              key={f.handle}
              className={`flex items-center gap-3 rounded-[var(--radius)] border p-2.5 ${
                n > 0 ? 'border-coral/40 bg-coral-soft/40' : 'border-line-2 bg-paper'
              }`}
            >
              {f.image ? (
                <img
                  src={shopifyImageUrl(f.image, 120)}
                  alt=""
                  width={48}
                  height={48}
                  loading="lazy"
                  className="h-12 w-12 shrink-0 rounded-[var(--radius-sm)] object-cover bg-paper-3"
                />
              ) : (
                <div className="h-12 w-12 shrink-0 rounded-[var(--radius-sm)] bg-paper-3" />
              )}
              <span className="flex-1 min-w-0 text-[15px] font-medium text-ink truncate">
                {f.label}
                {!f.available && <span className="block text-[12px] font-normal text-ink-4">Out of stock</span>}
              </span>
              <div className="flex items-stretch shrink-0 rounded-full border border-line-2 overflow-hidden bg-paper">
                <button
                  type="button"
                  onClick={() => bump(f.handle, -1)}
                  disabled={n === 0}
                  aria-label={`One less ${f.label}`}
                  className="min-w-[44px] min-h-[44px] text-lg text-ink/70 hover:bg-coral hover:text-white disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-ink/70 transition-colors"
                >−</button>
                <span className="w-7 flex items-center justify-center text-sm font-semibold tabular-nums" aria-live="polite">
                  {n}
                </span>
                <button
                  type="button"
                  onClick={() => bump(f.handle, 1)}
                  disabled={!f.available || n >= box.maxPerFlavor}
                  aria-label={`One more ${f.label}`}
                  className="min-w-[44px] min-h-[44px] text-lg text-ink/70 hover:bg-coral hover:text-white disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-ink/70 transition-colors"
                >+</button>
              </div>
            </li>
          )
        })}
      </ul>

      <div className="mt-4 flex flex-col gap-3 rounded-[var(--radius-lg)] bg-paper-2 px-5 py-4 md:flex-row md:items-center md:justify-between">
        <div aria-live="polite">
          <p className="text-[15px] text-ink">
            <span className="font-semibold">{quote.qty} {quote.qty === 1 ? 'tin' : 'tins'}</span>
            {quote.qty > 0 && (
              <>
                {' · '}
                {quote.tier && <s className="text-ink-4 mr-1">{money(quote.subtotal)}</s>}
                <span className="font-semibold">{money(quote.total)}</span>
              </>
            )}
          </p>
          <p className="text-[13px] text-ink-3 mt-0.5">{progress}</p>
        </div>
        <button
          type="button"
          onClick={addBox}
          disabled={quote.qty === 0 || adding}
          className="rounded-full bg-coral px-6 py-3.5 font-bold text-white shadow-md shadow-coral/20 transition-all hover:opacity-90 disabled:opacity-50"
          style={{ fontFamily: 'var(--font-display)' }}
        >
          {adding ? 'Adding...' : added ? 'In your cart ♥' : "I'll take it ♥"}
        </button>
      </div>
      {fetcher.data?.ok === false && (
        <p role="alert" className="mt-2 text-[13px] text-coral">{fetcher.data.error ?? 'That did not go through. Try again?'}</p>
      )}
    </section>
  )
}

export default BoxBuilder
