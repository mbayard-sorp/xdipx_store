/**
 * Mix-and-match box offers on the PDP ("build your box").
 *
 * The discount itself lives in Shopify as automatic discounts; this file only
 * describes it so the page can show the right price before checkout. If a
 * tier changes in Shopify, change it here too, or the page and the cart will
 * disagree.
 *
 * Flintts (owner decision 2026-12-15): all 8 flavors at $9.99, held in
 * `pricing_hold_skus`. Shopify discounts, scoped to these 8 products, mixed
 * flavors counting together:
 *   - "Flintts box of 4+: 10% off"  gid://shopify/DiscountAutomaticNode/1394146377899
 *   - "Flintts box of 6+: 20% off"  gid://shopify/DiscountAutomaticNode/1394146443435
 * They don't stack; Shopify applies the better one.
 *
 * Client-safe: no server imports.
 */

export interface BoxTier {
  /** Minimum boxes in the cart for this tier, all flavors counted together. */
  minQty: number
  /** Percent off each box, as a whole number (10 = 10%). */
  pct: number
}

export interface BoxOfferFlavor {
  handle: string
  /** Short flavor name shown on the chip ("Lemon", "Sour Tangerine"). */
  label: string
}

export interface BoxOffer {
  id: string
  /** Section heading on the PDP. */
  heading: string
  /** One line under the heading. */
  blurb: string
  tiers: BoxTier[]
  flavors: BoxOfferFlavor[]
  /** Most boxes the builder lets one flavor reach. */
  maxPerFlavor: number
}

export const BOX_OFFERS: readonly BoxOffer[] = [
  {
    id: 'flintts',
    heading: 'Build your box',
    blurb: 'Mix any flavors. Every tin counts toward the discount.',
    tiers: [
      { minQty: 4, pct: 10 },
      { minQty: 6, pct: 20 },
    ],
    maxPerFlavor: 12,
    flavors: [
      { handle: 'flintts-mints-lemon-f-strength-250',            label: 'Lemon' },
      { handle: 'flintts-mints-mint-f-strength-200',             label: 'Spearmint' },
      { handle: 'flintts-mints-cherry-f-strength-150',           label: 'Cherry' },
      { handle: 'flintts-mints-strawberry-magic-f-strength-225', label: 'Strawberry Magic' },
      { handle: 'flintts-mints-cool-watermelon-f-strength-100',  label: 'Cool Watermelon' },
      { handle: 'flintts-mints-sour-tangerine-f-strength-175',   label: 'Sour Tangerine' },
      { handle: 'flintts-mints-luxury-grape-f-strength-125',     label: 'Luxury Grape' },
      { handle: 'flintts-mints-cinnamon-ginger-f-strength-300',  label: 'Cinnamon Ginger' },
    ],
  },
]

/** The box offer this product belongs to, or null. */
export function boxOfferForHandle(handle: string): BoxOffer | null {
  return BOX_OFFERS.find(o => o.flavors.some(f => f.handle === handle)) ?? null
}

/** The best tier a cart of `qty` boxes reaches, or null below the first. */
export function activeTier(tiers: readonly BoxTier[], qty: number): BoxTier | null {
  let best: BoxTier | null = null
  for (const t of tiers) {
    if (qty >= t.minQty && (!best || t.pct > best.pct)) best = t
  }
  return best
}

/** The next tier above `qty`, or null when the top tier is reached. */
export function nextTier(tiers: readonly BoxTier[], qty: number): BoxTier | null {
  const above = tiers.filter(t => t.minQty > qty).sort((a, b) => a.minQty - b.minQty)
  return above[0] ?? null
}

/**
 * Per-box price after a percent discount, matching Shopify: the discount per
 * unit is rounded down to the cent, so 10% off $9.99 is $9.00 and 20% off is
 * $8.00 (verified in a Storefront cart 2026-12-15).
 */
export function discountedUnitPrice(unitPrice: number, pct: number): number {
  const unitCents = Math.round(unitPrice * 100)
  const offCents = Math.floor((unitCents * pct) / 100)
  return (unitCents - offCents) / 100
}

export interface BoxQuote {
  qty: number
  /** Sum of list prices. */
  subtotal: number
  /** What the cart will charge. */
  total: number
  tier: BoxTier | null
  next: BoxTier | null
}

/** Price a box from per-flavor quantities and unit prices. */
export function quoteBox(
  lines: readonly { quantity: number; unitPrice: number }[],
  tiers: readonly BoxTier[],
): BoxQuote {
  const qty = lines.reduce((n, l) => n + l.quantity, 0)
  const tier = activeTier(tiers, qty)
  let subtotalCents = 0
  let totalCents = 0
  for (const l of lines) {
    subtotalCents += Math.round(l.unitPrice * 100) * l.quantity
    const unit = tier ? discountedUnitPrice(l.unitPrice, tier.pct) : l.unitPrice
    totalCents += Math.round(unit * 100) * l.quantity
  }
  return { qty, subtotal: subtotalCents / 100, total: totalCents / 100, tier, next: nextTier(tiers, qty) }
}
