import { describe, expect, it } from 'vitest'
import { FLOWS, FLOW_IDS, SAMPLE_FLOW_EVENT, flowValveKey, inhouseUtm, nextStepAt } from './email-flows'
import { hasUnrenderedTags, renderTemplate } from './email-template'

const ctx = {
  properties: { interest: 'for-two' },
  address: '1 Main St, Phoenix AZ',
  unsubscribeUrl: 'https://xdipx.com/email/unsubscribe?t=abc',
  preferencesUrl: 'https://xdipx.com/email/unsubscribe?t=abc',
  event: SAMPLE_FLOW_EVENT,
  firstName: 'Sam',
}

describe('flow definitions', () => {
  it('every step of every flow renders with no tags left, an unsubscribe link and our own utm_source', () => {
    for (const id of FLOW_IDS) {
      for (const step of FLOWS[id].steps) {
        const c = step.content()
        for (const part of [c.subject, c.preview]) {
          const out = renderTemplate(part, ctx, { mode: 'text' })
          expect(out.trim(), `${id}/${step.key}`).not.toBe('')
          expect(hasUnrenderedTags(out), `${id}/${step.key}`).toBe(false)
        }
        const html = renderTemplate(c.html, ctx, { mode: 'html' })
        const text = renderTemplate(c.text, ctx, { mode: 'text' })
        expect(hasUnrenderedTags(html), `${id}/${step.key} html`).toBe(false)
        expect(hasUnrenderedTags(text), `${id}/${step.key} text`).toBe(false)
        expect(html, `${id}/${step.key}`).toContain('https://xdipx.com/email/unsubscribe?t=abc')
        expect(html, `${id}/${step.key}`).toContain('1 Main St, Phoenix AZ')
        expect(html + text, `${id}/${step.key}`).not.toContain('utm_source=klaviyo')
        expect(html + c.subject + c.preview, `${id}/${step.key}`).not.toContain('—')
      }
    }
  })

  it('keeps the Klaviyo timing: cumulative delays from the trigger', () => {
    const t0 = new Date('2026-12-12T00:00:00Z')
    const cart = FLOWS['cart-abandonment']
    expect(cart.steps.map((s) => s.delayHours)).toEqual([1, 24])
    expect(nextStepAt(cart, 0, t0)?.toISOString()).toBe('2026-12-13T00:00:00.000Z')
    expect(nextStepAt(cart, 1, t0)).toBeNull()
    expect(FLOWS['paid-leads-welcome'].steps.map((s) => [s.delayHours, s.smartSending])).toEqual([[0, false], [72, true]])
    expect(FLOWS['post-purchase'].steps.map((s) => s.delayHours)).toEqual([72, 336])
  })

  it('treats review emails as transactional and everything else as marketing', () => {
    expect(FLOW_IDS.filter((id) => FLOWS[id].kind === 'transactional')).toEqual(['review-invite', 'review-reminder'])
  })

  it('points review buttons at the invite link, without the act paragraph', () => {
    const c = FLOWS['review-invite'].steps[0]!.content()
    const html = renderTemplate(c.html, { ...ctx, event: { ...SAMPLE_FLOW_EVENT, ReviewURL: 'https://xdipx.com/api/reviews/invite/tok' } })
    expect(html).toContain('href="https://xdipx.com/api/reviews/invite/tok"')
    expect(html).not.toContain('A wand is the sure thing')
  })

  it('ports the live free-lube exit offer, not the old GAWK10 copy', () => {
    const c = FLOWS['exit-offer'].steps[0]!.content()
    expect(c.subject).toBe('Your free lube, as promised')
    expect(c.html).toContain('FREE LUBE')
    expect(c.html).not.toContain('GAWK10')
  })

  it('names valves and rewrites utm_source', () => {
    expect(flowValveKey('cart-abandonment')).toBe('email_flow_cart_abandonment_enabled')
    expect(inhouseUtm('a?utm_source=klaviyo&amp;utm_medium=email')).toBe('a?utm_source=xdipx&amp;utm_medium=email')
  })
})
