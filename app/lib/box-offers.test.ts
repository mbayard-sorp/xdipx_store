import { describe, expect, it } from 'vitest'
import { BOX_OFFERS, boxOfferForHandle, discountedUnitPrice, quoteBox } from './box-offers'

const flintts = BOX_OFFERS.find(o => o.id === 'flintts')!

describe('box offers', () => {
  it('finds the Flintts offer from any flavor handle', () => {
    expect(boxOfferForHandle('flintts-mints-lemon-f-strength-250')?.id).toBe('flintts')
    expect(boxOfferForHandle('gawk-gawk-3000')).toBeNull()
  })

  it('rounds the per-unit discount down like Shopify', () => {
    expect(discountedUnitPrice(9.99, 10)).toBe(9)
    expect(discountedUnitPrice(9.99, 20)).toBe(8)
  })

  // Totals match a Storefront cart on 2026-12-15: 3 = 29.97, 4 = 36.00,
  // 6 = 48.00, 10 = 80.00.
  it.each([
    [3, 29.97, null, 4],
    [4, 36, 10, 6],
    [6, 48, 20, null],
    [10, 80, 20, null],
  ])('%i boxes total %d', (n, total, pct, next) => {
    const lines = Array.from({ length: n }, () => ({ quantity: 1, unitPrice: 9.99 }))
    const q = quoteBox(lines, flintts.tiers)
    expect(q.qty).toBe(n)
    expect(q.total).toBe(total)
    expect(q.tier?.pct ?? null).toBe(pct)
    expect(q.next?.minQty ?? null).toBe(next)
  })

  it('counts mixed flavors together', () => {
    const q = quoteBox([{ quantity: 3, unitPrice: 9.99 }, { quantity: 1, unitPrice: 9.99 }], flintts.tiers)
    expect(q.tier?.pct).toBe(10)
    expect(q.subtotal).toBe(39.96)
    expect(q.total).toBe(36)
  })
})
