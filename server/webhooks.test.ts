import { describe, it, expect, vi } from 'vitest'
import { isRestockCrossing, parseWebhookBody, runWebhookWork, handleOrderFulfilled, referralCodeFromNoteAttributes, customerEmailFromNoteAttributes, classifyChannelGroup, clickIdsFromNoteAttributes, orderAttributionRow } from './webhooks'

vi.mock('../app/lib/reviews.server.js', () => ({
  getReviewSettings: vi.fn(async () => ({ inviteDelayDays: 3 })),
  createInvite: vi.fn(async () => ({})),
  getInvitedProductIdsForOrder: vi.fn(async () => new Set<string>()),
  recordOrderFulfillmentOutcome: vi.fn(async () => undefined),
}))

// Guards the inventory webhook's back-in-stock branch: a notification must fire
// only on a genuine sold-out -> in-stock transition, never on routine positive
// updates or on the first time an item is ever observed.

describe('isRestockCrossing', () => {
  it('fires when a known sold-out item goes positive', () => {
    expect(isRestockCrossing(0, 5)).toBe(true)
  })

  it('fires from a negative (oversold) prior level to positive', () => {
    expect(isRestockCrossing(-2, 1)).toBe(true)
  })

  it('does not fire on a routine positive decrement (50 -> 49)', () => {
    expect(isRestockCrossing(50, 49)).toBe(false)
  })

  it('does not fire when the item is still sold out', () => {
    expect(isRestockCrossing(0, 0)).toBe(false)
    expect(isRestockCrossing(3, 0)).toBe(false)
    expect(isRestockCrossing(0, -1)).toBe(false)
  })

  it('does not fire on the first observation (unknown prior)', () => {
    expect(isRestockCrossing(null, 5)).toBe(false)
    expect(isRestockCrossing(null, 0)).toBe(false)
  })
})

// The referral loop was broken by a silent key-name mismatch: the cart stamps
// the referral code onto note_attributes as `_ref_code` (matching every other
// attribution key), but the order webhook read a never-written `ref_source`,
// so the referrals table stayed empty for its whole lifetime. This guards the
// exact attribute-name data contract so it cannot drift back.
describe('referralCodeFromNoteAttributes', () => {
  it('reads the referral code from the `_ref_code` note attribute the cart writes', () => {
    expect(referralCodeFromNoteAttributes([{ name: '_ref_code', value: 'TEST' }])).toBe('TEST')
  })

  it('finds `_ref_code` among the sibling attribution keys', () => {
    const attrs = [
      { name: '_fbp', value: 'fb.1.2.3' },
      { name: '_utm_source', value: 'newsletter' },
      { name: '_ref_code', value: 'AFF42' },
    ]
    expect(referralCodeFromNoteAttributes(attrs)).toBe('AFF42')
  })

  it('does NOT read the legacy `ref_source` key that nothing writes', () => {
    expect(referralCodeFromNoteAttributes([{ name: 'ref_source', value: 'TEST' }])).toBeUndefined()
  })

  it('returns undefined when there is no referral code (or no attributes)', () => {
    expect(referralCodeFromNoteAttributes([])).toBeUndefined()
    expect(referralCodeFromNoteAttributes(undefined)).toBeUndefined()
  })
})

// ticket #12669: orders #1005 and #1008 carried _utm_source=chatgpt.com with
// no referring_site, so the classifier must catch an AI assistant from either
// signal alone.
describe('classifyChannelGroup', () => {
  it('classifies ai-assistant from utm_source alone (the #1005/#1008 case)', () => {
    expect(classifyChannelGroup({ utmSource: 'chatgpt.com', referringSite: null })).toBe('ai-assistant')
  })

  it('classifies ai-assistant from the referring_site host alone', () => {
    expect(classifyChannelGroup({ utmSource: null, referringSite: 'https://www.perplexity.ai/search?q=x' })).toBe('ai-assistant')
  })

  it('recognizes every documented AI-assistant host', () => {
    for (const host of ['chatgpt.com', 'openai.com', 'perplexity.ai', 'claude.ai', 'gemini.google.com', 'copilot.microsoft.com']) {
      expect(classifyChannelGroup({ utmSource: host })).toBe('ai-assistant')
    }
  })

  it('classifies organic-search from a search-engine referrer', () => {
    expect(classifyChannelGroup({ referringSite: 'https://www.google.com/search?q=xdipx' })).toBe('organic-search')
  })

  it('classifies social from a known social referrer', () => {
    expect(classifyChannelGroup({ referringSite: 'https://www.instagram.com/' })).toBe('social')
  })

  it('does not read our own domain as x.com', () => {
    expect(classifyChannelGroup({ referringSite: 'https://xdipx.com/' })).toBe('other')
    expect(classifyChannelGroup({ referringSite: 'https://www.xdipx.com/cart' })).toBe('other')
  })

  it('matches social referrers on the domain and its subdomains only', () => {
    for (const referringSite of ['https://x.com/', 'https://l.facebook.com/l.php', 'https://out.reddit.com/']) {
      expect(classifyChannelGroup({ referringSite })).toBe('social')
    }
    expect(classifyChannelGroup({ referringSite: 'https://netflix.com/' })).toBe('other')
    expect(classifyChannelGroup({ referringSite: 'https://instagram.com.example.com/' })).toBe('other')
  })

  it('classifies direct when there is no referring site or utm source', () => {
    expect(classifyChannelGroup({})).toBe('direct')
  })

  it('classifies other for an unrecognized referrer', () => {
    expect(classifyChannelGroup({ referringSite: 'https://some-blog.example.com/post' })).toBe('other')
  })

  // Ticket #15003 (daily promo email program, owner direction 2026-10-12):
  // Klaviyo's send links carry utm_medium=email and utm_source=klaviyo.
  describe('email (ticket #15003)', () => {
    it('classifies email from utm_medium=email', () => {
      expect(classifyChannelGroup({ utmSource: null, utmMedium: 'email', referringSite: null })).toBe('email')
    })

    it('classifies email from utm_source=klaviyo alone', () => {
      expect(classifyChannelGroup({ utmSource: 'klaviyo', utmMedium: null, referringSite: null })).toBe('email')
    })

    it('classifies email from both signals together', () => {
      expect(classifyChannelGroup({ utmSource: 'klaviyo', utmMedium: 'email', referringSite: null })).toBe('email')
    })

    it('email takes priority over a social referring site carried on the same order', () => {
      expect(classifyChannelGroup({ utmSource: 'klaviyo', utmMedium: 'email', referringSite: 'https://www.instagram.com/' })).toBe('email')
    })
  })

  // Ticket #16409 (ads control plane phase 2c): the paid bucket.
  describe('paid (ticket #16409)', () => {
    type Signals = Parameters<typeof classifyChannelGroup>[0]
    const cases: Array<[string, Signals, ReturnType<typeof classifyChannelGroup>]> = [
      // Paid mediums, case-insensitive.
      ['utm_medium=cpc', { utmMedium: 'cpc' }, 'paid'],
      ['utm_medium=ppc', { utmMedium: 'ppc' }, 'paid'],
      ['utm_medium=paid', { utmMedium: 'paid' }, 'paid'],
      ['utm_medium=paid_social', { utmMedium: 'paid_social' }, 'paid'],
      ['utm_medium=paid_search', { utmMedium: 'paid_search' }, 'paid'],
      ['utm_medium=display', { utmMedium: 'display' }, 'paid'],
      ['utm_medium=CPC (uppercase)', { utmMedium: 'CPC' }, 'paid'],
      ['utm_medium=Paid_Social (mixed case)', { utmMedium: 'Paid_Social' }, 'paid'],
      // Registered channel ids and their aliases as utm_source.
      ['utm_source=meta', { utmSource: 'meta' }, 'paid'],
      ['utm_source=facebook', { utmSource: 'facebook' }, 'paid'],
      ['utm_source=fb', { utmSource: 'fb' }, 'paid'],
      ['utm_source=instagram', { utmSource: 'instagram' }, 'paid'],
      ['utm_source=ig', { utmSource: 'ig' }, 'paid'],
      ['utm_source=microsoft', { utmSource: 'microsoft' }, 'paid'],
      ['utm_source=bing', { utmSource: 'bing' }, 'paid'],
      ['utm_source=msads', { utmSource: 'msads' }, 'paid'],
      ['utm_source=snapchat', { utmSource: 'snapchat' }, 'paid'],
      ['utm_source=snap', { utmSource: 'snap' }, 'paid'],
      ['utm_source=adnetwork (ad-export adult lane)', { utmSource: 'adnetwork' }, 'paid'],
      ['utm_source=adult:trafficjunky', { utmSource: 'adult:trafficjunky' }, 'paid'],
      ['utm_source=META (uppercase)', { utmSource: 'META' }, 'paid'],
      ['utm_source=Adult:ExoClick (mixed case)', { utmSource: 'Adult:ExoClick' }, 'paid'],
      // google only counts with a paid medium or a click id.
      ['utm_source=google alone stays organic-search', { utmSource: 'google' }, 'organic-search'],
      ['utm_source=google + utm_medium=cpc', { utmSource: 'google', utmMedium: 'cpc' }, 'paid'],
      ['utm_source=google + gclid', { utmSource: 'google', clickIds: ['google'] }, 'paid'],
      // Click ids alone.
      ['fbclid alone', { clickIds: ['meta'] }, 'paid'],
      ['gclid alone', { clickIds: ['google'] }, 'paid'],
      ['msclkid alone', { clickIds: ['microsoft'] }, 'paid'],
      // Precedence: paid wins over social and organic-search.
      ['paid source beats a social referrer', { utmSource: 'meta', referringSite: 'https://www.instagram.com/' }, 'paid'],
      ['fbclid beats a social referrer', { referringSite: 'https://l.facebook.com/', clickIds: ['meta'] }, 'paid'],
      ['paid medium beats a search referrer', { utmMedium: 'cpc', referringSite: 'https://www.google.com/' }, 'paid'],
      ['gclid beats a search referrer', { referringSite: 'https://www.google.com/', clickIds: ['google'] }, 'paid'],
      ['msclkid beats a bing referrer', { referringSite: 'https://www.bing.com/', clickIds: ['microsoft'] }, 'paid'],
      // Email and ai-assistant stay ahead of a paid source when there is no click id and no paid medium.
      ['email beats a paid source with no click id', { utmSource: 'facebook', utmMedium: 'email' }, 'email'],
      ['ai-assistant beats a paid-source alias on the referrer side', { utmSource: 'bing', referringSite: 'https://chatgpt.com/' }, 'ai-assistant'],
      // ...and lose to a click id or a paid medium.
      ['gclid beats email', { utmSource: 'klaviyo', utmMedium: 'email', clickIds: ['google'] }, 'paid'],
      ['fbclid beats ai-assistant', { utmSource: 'chatgpt.com', clickIds: ['meta'] }, 'paid'],
      ['paid medium beats klaviyo source', { utmSource: 'klaviyo', utmMedium: 'paid' }, 'paid'],
      ['paid medium beats an AI referrer', { utmMedium: 'cpc', referringSite: 'https://www.perplexity.ai/' }, 'paid'],
      // Organic social links we build stay social.
      ['organic IG link (utm_source=instagram, utm_medium=social)', { utmSource: 'instagram', utmMedium: 'social' }, 'social'],
      ['organic FB link (utm_source=facebook, utm_medium=organic)', { utmSource: 'facebook', utmMedium: 'organic' }, 'social'],
      ['organic IG link with fbclid decoration stays social', { utmSource: 'instagram', utmMedium: 'social', clickIds: ['meta'] }, 'social'],
      ['organic medium does not shield a gclid', { utmSource: 'instagram', utmMedium: 'social', clickIds: ['google'] }, 'paid'],
      // Inputs that match no new rule keep their old bucket.
      ['utm_source=x stays social', { utmSource: 'x', utmMedium: 'social' }, 'social'],
      ['utm_source=tiktok stays social', { utmSource: 'tiktok' }, 'social'],
      ['bing referrer with no utm stays organic-search', { referringSite: 'https://www.bing.com/search?q=x' }, 'organic-search'],
      ['empty click id list stays direct', { clickIds: [] }, 'direct'],
      ['utm_medium=referral stays other', { utmSource: 'some-blog', utmMedium: 'referral' }, 'other'],
    ]
    it.each(cases)('%s', (_label, signals, expected) => {
      expect(classifyChannelGroup(signals)).toBe(expected)
    })
  })
})

describe('clickIdsFromNoteAttributes (ticket #16409)', () => {
  it.each([
    ['_fbc', 'meta'],
    ['_fbclid', 'meta'],
    ['fbclid', 'meta'],
    ['_gclid', 'google'],
    ['gclid', 'google'],
    ['_wbraid', 'google'],
    ['wbraid', 'google'],
    ['_gbraid', 'google'],
    ['gbraid', 'google'],
    ['_msclkid', 'microsoft'],
    ['msclkid', 'microsoft'],
  ])('reads %s as a %s click', (name, expected) => {
    expect(clickIdsFromNoteAttributes([{ name, value: 'abc123' }])).toEqual([expected])
  })

  it('reads the _msclkid attribute the cart stamps from a captured msclkid (ticket #16437)', async () => {
    const { captureMicrosoftClickId } = await import('../app/lib/attribution.server')
    const { attributionCartAttrs } = await import('../app/lib/attribution-cart.server')
    const [cookie] = captureMicrosoftClickId(new Request('https://xdipx.com/?msclkid=4f2a9c1b8e7d'))
    const cart = attributionCartAttrs(new Request('https://xdipx.com/api/cart', { headers: { Cookie: cookie!.split(';')[0]! } }))
    // Shopify copies cart attributes onto the order as note_attributes, key becoming name.
    const noteAttributes = cart.map(a => ({ name: a.key, value: a.value }))
    expect(noteAttributes).toContainEqual({ name: '_msclkid', value: '4f2a9c1b8e7d' })
    expect(clickIdsFromNoteAttributes(noteAttributes)).toEqual(['microsoft'])
  })

  it('ignores _fbp, which is a browser id and not a click', () => {
    expect(clickIdsFromNoteAttributes([{ name: '_fbp', value: 'fb.1.2.3' }])).toEqual([])
  })

  it('ignores an empty value', () => {
    expect(clickIdsFromNoteAttributes([{ name: '_gclid', value: '' }])).toEqual([])
  })

  it('handles missing attributes', () => {
    expect(clickIdsFromNoteAttributes(undefined)).toEqual([])
    expect(clickIdsFromNoteAttributes(null)).toEqual([])
  })

  it('dedupes and reports each platform once', () => {
    const ids = clickIdsFromNoteAttributes([
      { name: '_fbc', value: 'fb.1.1.x' },
      { name: '_gclid', value: 'g1' },
      { name: '_gclid_type', value: 'gclid' },
      { name: 'fbclid', value: 'x' },
    ])
    expect(ids.sort()).toEqual(['google', 'meta'])
  })
})

describe('orderAttributionRow (ticket #16409)', () => {
  const base = { id: 9001, total_price: '30.65', referring_site: null, landing_site: null, source_name: 'web' }

  it('writes channel_group paid for a test order with utm_source=meta', () => {
    const row = orderAttributionRow({ ...base, note_attributes: [{ name: '_utm_source', value: 'meta' }] })
    expect(row.channelGroup).toBe('paid')
    expect(row.utmSource).toBe('meta')
    expect(row.shopifyOrderId).toBe('9001')
  })

  it('writes paid from the _fbc note attribute with no utm', () => {
    const row = orderAttributionRow({ ...base, note_attributes: [{ name: '_fbc', value: 'fb.1.1700000000000.abc' }] })
    expect(row.channelGroup).toBe('paid')
  })

  it('writes paid from the _gclid note attribute over a google referrer', () => {
    const row = orderAttributionRow({
      ...base,
      referring_site: 'https://www.google.com/',
      note_attributes: [{ name: '_gclid', value: 'Cj0K' }, { name: '_gclid_type', value: 'gclid' }],
    })
    expect(row.channelGroup).toBe('paid')
  })

  it('keeps an email order as email', () => {
    const row = orderAttributionRow({
      ...base,
      note_attributes: [{ name: '_utm_source', value: 'klaviyo' }, { name: '_utm_medium', value: 'email' }],
    })
    expect(row.channelGroup).toBe('email')
  })

  it('keeps an order with no signals as direct', () => {
    expect(orderAttributionRow({ ...base, note_attributes: [] }).channelGroup).toBe('direct')
  })
})

// ticket #9329: for logged-in-account checkouts, api.cart stamps the
// customer's own email onto the cart (customerEmailCartAttr in
// attribution-cart.server.ts) as `_customer_email`, the same channel
// `_ref_code` already crosses the Shopify checkout boundary through.
describe('customerEmailFromNoteAttributes', () => {
  it('reads the customer email from the `_customer_email` note attribute the cart writes', () => {
    expect(customerEmailFromNoteAttributes([{ name: '_customer_email', value: 'cust@example.com' }])).toBe('cust@example.com')
  })

  it('finds `_customer_email` among the sibling attribution keys', () => {
    const attrs = [
      { name: '_fbp', value: 'fb.1.2.3' },
      { name: '_ref_code', value: 'AFF42' },
      { name: '_customer_email', value: 'cust@example.com' },
    ]
    expect(customerEmailFromNoteAttributes(attrs)).toBe('cust@example.com')
  })

  it('returns undefined when there is no customer email (or no attributes)', () => {
    expect(customerEmailFromNoteAttributes([])).toBeUndefined()
    expect(customerEmailFromNoteAttributes(undefined)).toBeUndefined()
  })
})

// Every webhook route must ANSWER a malformed body. `JSON.parse` throwing
// inside an async Express handler writes no response at all, so the request
// hangs until Shopify's 5s budget expires, and Shopify then retry-storms an
// endpoint that can never succeed. A signed-but-malformed probe against
// production found four routes doing exactly that: order-fulfilled,
// product-created, inventory-update and returns-update.

/** Minimal Express res double: records status and the body written. */
function resDouble() {
  const sent: { status: number; body: unknown }[] = []
  const res = {
    statusCode: 200,
    status(code: number) { this.statusCode = code; return this },
    json(body: unknown) { sent.push({ status: this.statusCode, body }); return this },
  }
  return { res, sent }
}

const reqWith = (raw: string) => ({ body: Buffer.from(raw) })

describe('parseWebhookBody', () => {
  it('returns the parsed payload and writes nothing on a good body', () => {
    const { res, sent } = resDouble()
    const out = parseWebhookBody<{ id: number }>(
      reqWith('{"id":42}') as never, res as never, 'order-created',
    )
    expect(out).toEqual({ id: 42 })
    expect(sent).toEqual([])
  })

  it('answers 400 instead of hanging on a malformed body', () => {
    const { res, sent } = resDouble()
    const out = parseWebhookBody(reqWith('not-json') as never, res as never, 'inventory-update')
    expect(out).toBeNull()
    // The response is what matters: returning null alone would still hang.
    expect(sent).toEqual([{ status: 400, body: { error: 'Bad Request' } }])
  })

  it('answers on an empty body too', () => {
    const { res, sent } = resDouble()
    expect(parseWebhookBody(reqWith('') as never, res as never, 'returns-update')).toBeNull()
    expect(sent[0]!.status).toBe(400)
  })

  it('never throws, whatever the body is', () => {
    for (const raw of ['', 'not-json', '{', '[1,', 'undefined', ' ']) {
      const { res } = resDouble()
      expect(() => parseWebhookBody(reqWith(raw) as never, res as never, 'x')).not.toThrow()
    }
  })
})

// Webhook work must COMPLETE before the response is written. Every route used
// to call its handler after res.json() and drop the promise; Vercel freezes the
// instance the moment the response goes out, so that work never ran. Proven in
// production 2026-08-05: a signed inventory payload got 200 and the KV key the
// handler writes first was still absent nine seconds later, with no error
// logged either.

describe('runWebhookWork', () => {
  it('does not resolve until the work has finished', async () => {
    let finished = false
    const work = new Promise<void>(resolve => setTimeout(() => { finished = true; resolve() }, 30))
    await runWebhookWork('inventory-update', work, 5000)
    // If this were fire-and-forget, finished would still be false here — which
    // is exactly the production bug.
    expect(finished).toBe(true)
  })

  it('swallows a rejecting handler so the route still acks', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(
      runWebhookWork('returns-update', Promise.reject(new Error('boom')), 5000),
    ).resolves.toBeUndefined()
    expect(spy.mock.calls.some(c => String(c[0]).includes('returns-update'))).toBe(true)
    spy.mockRestore()
  })

  it('gives up at the budget rather than blowing Shopify 5s delivery window', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const started = Date.now()
    await runWebhookWork('order-created:enrich', new Promise(() => {}), 40)
    const elapsed = Date.now() - started
    expect(elapsed).toBeLessThan(1000)
    // A timeout must be loud: the remainder is lost to the freeze, so this line
    // is the only trace that anything was left undone.
    expect(spy.mock.calls.some(c => String(c[0]).includes('exceeded its 40ms budget'))).toBe(true)
    spy.mockRestore()
  })

  it('stays quiet when the work finishes inside the budget', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await runWebhookWork('product-updated', Promise.resolve(), 5000)
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('clears its timer so a fast handler leaves nothing pending', async () => {
    const clear = vi.spyOn(globalThis, 'clearTimeout')
    await runWebhookWork('product-created', Promise.resolve(), 5000)
    expect(clear).toHaveBeenCalled()
    clear.mockRestore()
  })
})

// ─── handleOrderFulfilled: review invites (ticket #3443) ──────────────────

describe('handleOrderFulfilled', () => {
  const baseOrder = {
    id: 111,
    order_number: 1002,
    email: '',
    total_price: '50.00',
    line_items: [
      { id: 1, product_id: 100, sku: 'A1', title: 'Product A', quantity: 1, price: '20.00' },
    ],
    fulfillments: [],
  }

  async function mocks() {
    const mod = await import('../app/lib/reviews.server.js')
    return mod as unknown as {
      createInvite: ReturnType<typeof vi.fn>
      getInvitedProductIdsForOrder: ReturnType<typeof vi.fn>
      recordOrderFulfillmentOutcome: ReturnType<typeof vi.fn>
    }
  }

  it('logs a failure instead of silently returning when the payload has no email', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { createInvite, recordOrderFulfillmentOutcome } = await mocks()
    createInvite.mockClear()
    recordOrderFulfillmentOutcome.mockClear()

    await handleOrderFulfilled({ ...baseOrder } as Parameters<typeof handleOrderFulfilled>[0])

    // The Basic plan redacts PII from Admin API reads; if webhook payloads are
    // redacted the same way this branch is every future invite's fate, so it
    // must be loud (same silent-success class as ADR-009).
    expect(spy.mock.calls.some(c => String(c[0]).includes('no email in the payload'))).toBe(true)
    expect(createInvite).not.toHaveBeenCalled()
    // ticket #16267: a silent drop here must leave a durable trace, not just
    // a console line that rolls off.
    expect(recordOrderFulfillmentOutcome).toHaveBeenCalledWith('111', 'no_email_pii_redacted', expect.any(String))
    spy.mockRestore()
  })

  it('records no_line_items when the order has nothing to invite on (ticket #16267)', async () => {
    const { createInvite, recordOrderFulfillmentOutcome } = await mocks()
    createInvite.mockClear()
    recordOrderFulfillmentOutcome.mockClear()

    await handleOrderFulfilled({
      ...baseOrder,
      email: 'buyer@example.com',
      line_items: [],
    } as Parameters<typeof handleOrderFulfilled>[0])

    expect(createInvite).not.toHaveBeenCalled()
    expect(recordOrderFulfillmentOutcome).toHaveBeenCalledWith('111', 'no_line_items')
  })

  it('falls back to customer.email when order.email is empty', async () => {
    const { createInvite, recordOrderFulfillmentOutcome } = await mocks()
    createInvite.mockClear()
    recordOrderFulfillmentOutcome.mockClear()

    await handleOrderFulfilled({
      ...baseOrder,
      customer: { id: 9, email: 'cust@example.com' },
    } as Parameters<typeof handleOrderFulfilled>[0])

    expect(createInvite).toHaveBeenCalledTimes(1)
    expect(createInvite.mock.calls[0]![0]).toMatchObject({
      reviewerEmail: 'cust@example.com',
      shopifyProductId: 'gid://shopify/Product/100',
      shopifyOrderId: '111',
    })
    // ticket #16267: a real invite records 'invited', not a fault outcome.
    expect(recordOrderFulfillmentOutcome).toHaveBeenCalledWith('111', 'invited')
  })

  it('falls back to the note_attributes _customer_email when email/contact_email/customer.email are all empty (ticket #9329)', async () => {
    // The exact case the ticket targets: an account-holder checkout on this
    // Basic-plan store, where order.email/contact_email/customer.email are
    // ALL redacted, so the only surviving source is the email the cart
    // stamped from the customer's own logged-in session.
    const { createInvite } = await mocks()
    createInvite.mockClear()

    await handleOrderFulfilled({
      ...baseOrder,
      note_attributes: [{ name: '_customer_email', value: 'account-holder@example.com' }],
    } as Parameters<typeof handleOrderFulfilled>[0])

    expect(createInvite).toHaveBeenCalledTimes(1)
    expect(createInvite.mock.calls[0]![0]).toMatchObject({
      reviewerEmail: 'account-holder@example.com',
      shopifyProductId: 'gid://shopify/Product/100',
      shopifyOrderId: '111',
    })
  })

  it('collapses duplicate products and skips products already invited for the order', async () => {
    const { createInvite, getInvitedProductIdsForOrder } = await mocks()
    createInvite.mockClear()
    getInvitedProductIdsForOrder.mockResolvedValueOnce(new Set(['gid://shopify/Product/300']))

    await handleOrderFulfilled({
      ...baseOrder,
      email: 'buyer@example.com',
      line_items: [
        { id: 1, product_id: 200, sku: 'B1', title: 'B', quantity: 1, price: '10.00' },
        { id: 2, product_id: 200, sku: 'B2', title: 'B variant', quantity: 1, price: '10.00' },
        { id: 3, product_id: 300, sku: 'C1', title: 'C already invited', quantity: 1, price: '10.00' },
      ],
    } as Parameters<typeof handleOrderFulfilled>[0])

    expect(createInvite).toHaveBeenCalledTimes(1)
    expect(createInvite.mock.calls[0]![0]).toMatchObject({ shopifyProductId: 'gid://shopify/Product/200' })
  })

  it('records no_invite_created with a reason when every line item is already invited (ticket #16267)', async () => {
    const { createInvite, getInvitedProductIdsForOrder, recordOrderFulfillmentOutcome } = await mocks()
    createInvite.mockClear()
    recordOrderFulfillmentOutcome.mockClear()
    getInvitedProductIdsForOrder.mockResolvedValueOnce(new Set(['gid://shopify/Product/100']))

    await handleOrderFulfilled({
      ...baseOrder,
      email: 'buyer@example.com',
    } as Parameters<typeof handleOrderFulfilled>[0])

    expect(createInvite).not.toHaveBeenCalled()
    expect(recordOrderFulfillmentOutcome).toHaveBeenCalledWith(
      '111', 'no_invite_created', expect.stringContaining('already_invited:gid://shopify/Product/100'),
    )
  })

  // ticket #16818: a `no_invite_created` outcome used to carry no reason at
  // all, so a recurring silent drop could never be diagnosed from the data
  // without re-reading rolled-off function logs. Each skip path now names
  // itself in the stored reason.
  it('records a no_sku reason when every line item is missing a SKU (ticket #16818)', async () => {
    const { createInvite, recordOrderFulfillmentOutcome } = await mocks()
    createInvite.mockClear()
    recordOrderFulfillmentOutcome.mockClear()

    await handleOrderFulfilled({
      ...baseOrder,
      email: 'buyer@example.com',
      line_items: [{ id: 7, product_id: 100, sku: '', title: 'No SKU', quantity: 1, price: '20.00' }],
    } as Parameters<typeof handleOrderFulfilled>[0])

    expect(createInvite).not.toHaveBeenCalled()
    expect(recordOrderFulfillmentOutcome).toHaveBeenCalledWith(
      '111', 'no_invite_created', expect.stringContaining('no_sku:line_item_7'),
    )
  })

  it('records a no_product_id reason when a line item has a SKU but no product_id (ticket #16818)', async () => {
    const { createInvite, recordOrderFulfillmentOutcome } = await mocks()
    createInvite.mockClear()
    recordOrderFulfillmentOutcome.mockClear()

    await handleOrderFulfilled({
      ...baseOrder,
      email: 'buyer@example.com',
      line_items: [{ id: 8, sku: 'Z9', title: 'No product id', quantity: 1, price: '20.00' }],
    } as Parameters<typeof handleOrderFulfilled>[0])

    expect(createInvite).not.toHaveBeenCalled()
    expect(recordOrderFulfillmentOutcome).toHaveBeenCalledWith(
      '111', 'no_invite_created', expect.stringContaining('no_product_id:sku_Z9'),
    )
  })

  it('records a create_invite_error reason when createInvite throws (ticket #16818)', async () => {
    const { createInvite, recordOrderFulfillmentOutcome } = await mocks()
    recordOrderFulfillmentOutcome.mockClear()
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    createInvite.mockRejectedValueOnce(new Error('duplicate key value'))

    await handleOrderFulfilled({
      ...baseOrder,
      email: 'buyer@example.com',
    } as Parameters<typeof handleOrderFulfilled>[0])

    expect(recordOrderFulfillmentOutcome).toHaveBeenCalledWith(
      '111', 'no_invite_created', expect.stringContaining('create_invite_error:gid://shopify/Product/100:duplicate key value'),
    )
    spy.mockRestore()
  })
})
