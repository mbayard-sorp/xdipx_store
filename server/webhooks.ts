import { Router, type Request, type Response } from 'express'
import crypto from 'node:crypto'
import { ga4PurchaseOutbox, googleClickConversions, orderAttribution, orderLineItems, productCopurchase, referrals } from '../db/schema.js'
import { eq, sql } from 'drizzle-orm'
import { canonicalDedupeKey } from '../app/lib/dedupe-key.js'
import { invalidateCopurchaseIndex } from '../app/lib/recommendations.server.js'

/**
 * Ceiling on the pre-response conversion sends. Shopify gives a webhook 5s
 * before it counts as failed and starts retrying; two Graph API POSTs are
 * normally well under 300ms.
 */
const PURCHASE_SIGNAL_TIMEOUT_MS = 2500

// ─── HMAC verification ────────────────────────────────────────────────────

function verifyShopifyWebhook(req: Request): boolean {
  const secret = process.env['SHOPIFY_WEBHOOK_SECRET']
  if (!secret) return false
  const hmac = req.headers['x-shopify-hmac-sha256']
  if (typeof hmac !== 'string' || hmac.length === 0) return false
  const body   = req.body as Buffer
  const digest = crypto
    .createHmac('sha256', secret)
    .update(body)
    .digest('base64')
  const a = Buffer.from(hmac)
  const b = Buffer.from(digest)
  // timingSafeEqual throws on length mismatch, turning a bad header into a 500
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

// ─── Order payload types ──────────────────────────────────────────────────

interface ShopifyLineItem {
  id: number
  product_id?: number
  variant_id?: number
  sku: string
  title: string
  quantity: number
  price: string
}

interface ShopifyNoteAttribute { name: string; value: string }

/**
 * Referral code carried on an order's note_attributes.
 *
 * The key is `_ref_code`: that is what api.cart stamps onto the cart via
 * applyAttributionAttrs (app/lib/attribution-cart.server.ts), matching the
 * underscore-prefixed convention of every other attribution key (_fbp, _fbc,
 * _ga_cid, _utm_*) and the Klaviyo reader further down in handleOrderCreated.
 * This reader historically looked for `ref_source`, a key nothing ever writes,
 * so every referral click was silently dropped and the referrals table stayed
 * empty for its entire lifetime. Kept as an exported pure helper so the exact
 * attribute-name data contract is unit-tested and cannot drift again.
 */
export function referralCodeFromNoteAttributes(
  attrs: readonly ShopifyNoteAttribute[] | undefined,
): string | undefined {
  return attrs?.find(a => a.name === '_ref_code')?.value
}

/**
 * A logged-in customer's own email, carried on the order's note_attributes as
 * `_customer_email` (ticket #9329; stamped by customerEmailCartAttr in
 * app/lib/attribution-cart.server.ts, same mechanism as `_ref_code` above).
 *
 * This store is on the Basic plan, where Admin API PII redaction empties
 * `order.email`/`contact_email`/`customer.email` on every order (see the PII
 * note on handleOrderFulfilled below), so for an account-holder checkout this
 * is the only surviving email source: one the shopper already handed over by
 * authenticating into their own account via the Customer Account API, a
 * different access grant from the redacted Admin-API path. Guest checkouts
 * are unaffected by this fallback and stay unattributable, as before.
 */
export function customerEmailFromNoteAttributes(
  attrs: readonly ShopifyNoteAttribute[] | undefined,
): string | undefined {
  return attrs?.find(a => a.name === '_customer_email')?.value
}

interface ShopifyOrder {
  id: number
  order_number: number
  email: string
  /** Present on some payloads when `email` is empty (e.g. phone checkouts). */
  contact_email?: string | null
  total_price: string
  /** After discounts, before tax and shipping. */
  subtotal_price?: string
  currency?: string
  created_at?: string
  line_items: ShopifyLineItem[]
  note_attributes?: ShopifyNoteAttribute[]
  customer?: { id: number }
  // Shopify records the checkout session's network context. Forwarding it to
  // Meta costs nothing and no new data is collected: same shopper, same
  // browser, and the Purchase event's action_source is already 'website'.
  browser_ip?: string
  client_details?: { user_agent?: string; browser_ip?: string } | null
  referring_site?: string | null
  landing_site?: string | null
  source_name?: string | null
}

/**
 * Buckets an order into the channel the owner digest and weekly brief report
 * on, from whichever acquisition signal survived to the order (ticket
 * #12669). `ai-assistant` is checked first and matches either the UTM source
 * or the referring-site host against the known AI-assistant domains, because
 * an order can carry one signal without the other (orders #1005 and #1008
 * both carried `_utm_source=chatgpt.com` with no referring_site). Exported as
 * a pure function so the classification is unit-tested and does not drift as
 * new assistants show up.
 */
const AI_ASSISTANT_HOSTS = [
  'chatgpt.com', 'openai.com', 'perplexity.ai', 'claude.ai', 'gemini.google.com', 'copilot.microsoft.com',
]

/**
 * Ticket #16409 (ads control plane phase 2c, plan §7): the paid bucket.
 *
 * Paid mediums: the ones the ad-export build layer and the ad bridge stamp
 * (`utm_medium=paid`), plus the common platform conventions.
 */
const PAID_MEDIUMS = new Set(['cpc', 'ppc', 'paid', 'paid_social', 'paid_search', 'display'])

/**
 * Source aliases for the registered ad channels (ChannelId in
 * app/lib/ads/channels/types.ts) that never show up on an organic link we
 * build. `adnetwork` is what ad-export/common.ts stamps for the adult lane.
 * Any source starting with `adult:` counts too.
 */
const PAID_SOURCES = new Set(['meta', 'microsoft', 'bing', 'msads', 'snapchat', 'snap', 'adnetwork'])

/**
 * Sources that name both an ad channel and an organic social account. Our
 * organic posts link with `utm_source=instagram&utm_medium=social`
 * (`_layout.social.tsx`), so these count as paid only when the medium does not
 * say organic. Without that guard every organic Instagram order would land in
 * paid.
 */
const SOCIAL_AD_SOURCES = new Set(['facebook', 'fb', 'instagram', 'ig'])
const ORGANIC_MEDIUMS = new Set(['social', 'organic', 'organic_social'])

/**
 * Click ids Shopify copies from cart attributes onto the order's
 * note_attributes. `_fbc` is the Meta click cookie built from `fbclid`
 * (attribution.server.ts). `_gclid` holds the gclid, wbraid or gbraid value,
 * with the type in `_gclid_type` (attribution-cart.server.ts). The bare and
 * underscored names for fbclid, wbraid, gbraid and msclkid are accepted as
 * well, so a capture path added later classifies without touching this file.
 */
export const PAID_CLICK_ID_ATTRIBUTES: readonly string[] = [
  '_fbc', '_fbclid', 'fbclid',
  '_gclid', 'gclid', '_wbraid', 'wbraid', '_gbraid', 'gbraid',
  '_msclkid', 'msclkid',
  '_exoclid',
]

/** Meta click ids. Meta also appends fbclid to organic links, so an explicit organic medium outranks it. */
const META_CLICK_ID_ATTRIBUTES = new Set(['_fbc', '_fbclid', 'fbclid'])

export type ClickIdSignal = 'meta' | 'google' | 'microsoft' | 'exoclick'

/** Which ad-click ids an order carries, read from its note_attributes. */
export function clickIdsFromNoteAttributes(
  attrs: ReadonlyArray<{ name: string; value?: string | null }> | null | undefined,
): ClickIdSignal[] {
  const found = new Set<ClickIdSignal>()
  for (const a of attrs ?? []) {
    if (!a?.value || !PAID_CLICK_ID_ATTRIBUTES.includes(a.name)) continue
    if (META_CLICK_ID_ATTRIBUTES.has(a.name)) found.add('meta')
    else if (a.name.endsWith('msclkid')) found.add('microsoft')
    else if (a.name === '_exoclid') found.add('exoclick')
    else found.add('google')
  }
  return [...found]
}

export type ChannelGroup = 'email' | 'ai-assistant' | 'paid' | 'organic-search' | 'social' | 'direct' | 'other'

export function classifyChannelGroup(signals: {
  utmSource?: string | null
  utmMedium?: string | null
  referringSite?: string | null
  sourceName?: string | null
  /** Ad-click ids on the order, from clickIdsFromNoteAttributes. */
  clickIds?: ReadonlyArray<ClickIdSignal> | null
}): ChannelGroup {
  const host = (value: string | null | undefined): string => {
    if (!value) return ''
    try {
      return new URL(value.includes('://') ? value : `https://${value}`).hostname.toLowerCase()
    } catch {
      return value.toLowerCase()
    }
  }
  const utmSourceHost = (signals.utmSource ?? '').toLowerCase()
  const utmMediumValue = (signals.utmMedium ?? '').toLowerCase()
  const referringHost = host(signals.referringSite)
  const paidSourceValue = utmSourceHost.trim()
  const paidMediumValue = utmMediumValue.trim()

  // Ticket #16409: a paid medium or an ad-click id outranks every other
  // bucket, email and ai-assistant included. A Meta click id loses to an
  // explicit organic medium, because Meta decorates organic links with fbclid.
  const organicMedium = ORGANIC_MEDIUMS.has(paidMediumValue)
  const hasClickId = (signals.clickIds ?? []).some(id => id !== 'meta' || !organicMedium)
  if (PAID_MEDIUMS.has(paidMediumValue) || hasClickId) return 'paid'

  // Ticket #15003 (daily promo email program, owner direction 2026-10-12):
  // Klaviyo's own UTM convention is the only email signal that reaches this
  // function, so it is checked first, ahead of the heuristic host matches
  // below, the same way ai-assistant already takes priority over them.
  if (utmMediumValue === 'email' || utmSourceHost === 'klaviyo') {
    return 'email'
  }

  if (
    AI_ASSISTANT_HOSTS.some(h => utmSourceHost.includes(h)) ||
    AI_ASSISTANT_HOSTS.some(h => referringHost.includes(h))
  ) {
    return 'ai-assistant'
  }

  // Ticket #16409: a paid source on its own ranks behind email and
  // ai-assistant and ahead of organic-search and social. `google` is left out
  // on purpose. It counts as paid only with a paid medium or a click id, both
  // handled above, so a bare `utm_source=google` stays organic-search.
  if (
    PAID_SOURCES.has(paidSourceValue) ||
    paidSourceValue.startsWith('adult:') ||
    (SOCIAL_AD_SOURCES.has(paidSourceValue) && !organicMedium)
  ) {
    return 'paid'
  }

  const SEARCH_HOSTS = ['google.', 'bing.', 'duckduckgo.', 'yahoo.']
  if (SEARCH_HOSTS.some(h => referringHost.includes(h)) || utmSourceHost === 'google') {
    return 'organic-search'
  }

  const SOCIAL_HOSTS = ['instagram.com', 'facebook.com', 'tiktok.com', 'x.com', 'twitter.com', 'pinterest.com', 'reddit.com']
  // Exact domain or subdomain only: a substring match reads our own
  // xdipx.com as x.com and files every self-referred order under social.
  const isHostOrSubdomain = (domain: string): boolean =>
    referringHost === domain || referringHost.endsWith(`.${domain}`)
  if (SOCIAL_HOSTS.some(isHostOrSubdomain) || ['instagram', 'facebook', 'tiktok', 'x', 'twitter', 'pinterest', 'reddit'].includes(utmSourceHost)) {
    return 'social'
  }

  if (!referringHost && !utmSourceHost) return 'direct'

  return 'other'
}

/**
 * The order_attribution row for an orders/create payload. Pure, so the
 * classification that lands in channel_group is unit-tested end to end from
 * the note_attributes Shopify sends (ticket #16409).
 */
export function orderAttributionRow(order: Pick<ShopifyOrder,
  'id' | 'total_price' | 'note_attributes' | 'referring_site' | 'landing_site' | 'source_name'
>): typeof orderAttribution.$inferInsert {
  const attrOf = (name: string): string | undefined =>
    order.note_attributes?.find(a => a.name === name)?.value
  const utmSource     = attrOf('_utm_source') ?? null
  const utmMedium     = attrOf('_utm_medium') ?? null
  const referringSite = order.referring_site ?? null
  return {
    shopifyOrderId: String(order.id),
    utmSource,
    utmMedium,
    utmCampaign:    attrOf('_utm_campaign') ?? null,
    utmContent:     attrOf('_utm_content') ?? null,
    refCode:        referralCodeFromNoteAttributes(order.note_attributes) ?? null,
    referringSite,
    landingSite:    order.landing_site ?? null,
    sourceName:     order.source_name ?? null,
    channelGroup:   classifyChannelGroup({
      utmSource,
      utmMedium,
      referringSite,
      sourceName: order.source_name ?? null,
      clickIds: clickIdsFromNoteAttributes(order.note_attributes),
    }),
    totalPrice:     order.total_price,
  }
}

// ─── Handlers ─────────────────────────────────────────────────────────────

/**
 * The revenue-critical half of orders/create: tell Meta and GA4 a sale happened.
 *
 * This runs BEFORE the webhook responds, deliberately. It used to sit ~110
 * lines deep inside the fire-and-forget enrichment work that starts after
 * res.json(), which meant two independent ways to lose a conversion: any
 * unguarded await above it aborted the whole function, and Vercel makes no
 * promise that post-response work runs at all (there is no waitUntil here, and
 * the deployment is fluid compute).
 *
 * Kept deliberately small and dependency-light so it comfortably fits inside
 * Shopify's 5s webhook budget. Everything that can wait is in
 * handleOrderCreated.
 */
async function handlePurchaseSignals(order: ShopifyOrder): Promise<void> {
  // The two destinations are independent, so run them concurrently: serially
  // they stack latency against the pre-response ceiling for no reason.
  await Promise.allSettled([sendMetaPurchase(order), sendGa4Purchase_(order), sendExoClickConversion_(order)])
}

async function sendExoClickConversion_(order: ShopifyOrder): Promise<void> {
  // Tells ExoClick which banner click became a sale, so it can optimize toward
  // sales. Most orders carry no ExoClick click and return without a request.
  try {
    const { sendExoClickConversion } = await import('../app/lib/exoclick-postback.server.js')
    const result = await sendExoClickConversion(order)
    if (!result.ok) console.error('[webhook:order-created] ExoClick postback not delivered:', order.id, result.error)
  } catch (err) {
    console.error('[webhook:order-created] ExoClick postback block error:', err)
  }
}

async function sendMetaPurchase(order: ShopifyOrder): Promise<void> {
  // Meta CAPI. Dedup is by a stable event_id derived from the order id, so a
  // Shopify retry and the reconciliation sweep collapse into one conversion.
  // The webhook has no browser consent state, so this is the PII-free path.
  try {
    const { fromWebhookOrder, sendPurchaseWithLedger } = await import('../app/lib/purchase-capi.server.js')
    const result = await sendPurchaseWithLedger(fromWebhookOrder(order))
    if (!result.ok) {
      console.error('[webhook:order-created] Meta CAPI Purchase not delivered:', result.error ?? result.skipped)
    }
  } catch (err) {
    console.error('[webhook:order-created] Meta CAPI Purchase block error:', err)
  }
}

async function sendGa4Purchase_(order: ShopifyOrder): Promise<void> {
  // GA4 Measurement Protocol. GA4 is the stack's analytics of record for
  // strategy and ads decisions, but the client funnel ends at begin_checkout
  // (checkout is on Shopify's domain), so the conversion is sent server-side
  // alongside the CAPI event. GA4 dedupes ecommerce on transaction_id.
  try {
    const { sendGa4Purchase } = await import('../app/lib/ga4-mp.server.js')
    const gaCid = order.note_attributes?.find(a => a.name === '_ga_cid')?.value || null
    // Ticket #12670: without a session_id, Measurement Protocol purchases are
    // not joined to a session and land in GA4's "Unassigned" channel, which
    // was hiding every channel's purchases (AI Assistant included) from the
    // strategy brief. Stamped onto the cart by attributionCartAttrs as
    // `_ga_sid` (attribution-cart.server.ts / getGaSessionId).
    const gaSid = order.note_attributes?.find(a => a.name === '_ga_sid')?.value || null
    const lineItems = order.line_items ?? []
    const gaEvent = {
      transactionId: String(order.id),
      value:         parseFloat(order.total_price) || 0,
      currency:      order.currency || 'USD',
      items: lineItems.map(li => ({
        item_id:   li.product_id ? String(li.product_id) : (li.sku || String(li.variant_id ?? '')),
        item_name: li.title,
        price:     parseFloat(li.price) || 0,
        quantity:  li.quantity || 0,
      })),
      clientId: gaCid,
      sessionId: gaSid,
    }
    const gaResult = await sendGa4Purchase(gaEvent)
    if (!gaResult.ok && !gaResult.skipped) {
      const { db } = await import('../app/lib/db.server.js')
      await db.insert(ga4PurchaseOutbox)
        .values({ orderId: String(order.id), payload: gaEvent, attempts: 1, lastError: gaResult.error ?? 'unknown' })
        .onConflictDoNothing({ target: ga4PurchaseOutbox.orderId })
      console.error('[webhook:order-created] GA4 purchase failed, queued for retry:', gaResult.error)
    }
  } catch (err) {
    console.error('[webhook:order-created] GA4 purchase block error:', err)
  }
}

/**
 * orders/create — Item 1 (Day-1 non-negotiable): write wholesale cost per order.
 * Also captures referral code.
 *
 * Best-effort enrichment: a failure here costs profit attribution and
 * co-purchase data, never a conversion event, because the conversion sends live
 * in handlePurchaseSignals under their own ceiling.
 *
 * Runs BEFORE the response, under runWebhookWork's budget. It used to be fired
 * fire-and-forget after res.json(), which on Vercel meant it never ran at all.
 */
async function handleOrderCreated(order: ShopifyOrder): Promise<void> {
  // A module that fails to load is a deployment problem, not an order problem.
  // Unguarded, these two lines aborted every downstream step silently.
  let db: Awaited<typeof import('../app/lib/db.server.js')>['db']
  let getWholesaleCostBySKU: Awaited<typeof import('../app/lib/shopify.server.js')>['getWholesaleCostBySKU']
  let getHandleByProductId: Awaited<typeof import('../app/lib/shopify.server.js')>['getHandleByProductId']
  let shopifyAdmin: Awaited<typeof import('../app/lib/shopify.server.js')>['shopifyAdmin']
  try {
    ;({ db } = await import('../app/lib/db.server.js'))
    ;({ getWholesaleCostBySKU, getHandleByProductId, shopifyAdmin } = await import('../app/lib/shopify.server.js'))
  } catch (err) {
    console.error('[webhook:order-created] enrichment imports failed, skipping enrichment', err)
    return
  }

  const orderLines = order.line_items ?? []

  // Resolve handles for each line item (used for copurchase rollup).
  const resolvedHandles: (string | null)[] = await Promise.all(
    orderLines.map(li =>
      li.product_id ? getHandleByProductId(li.product_id).catch(() => null) : Promise.resolve(null),
    ),
  )

  // Per-line-item work is independent — parallelize to keep the webhook
  // inside Shopify's retry budget on multi-item orders. allSettled, not all:
  // one throwing line item must not take down the rest of the enrichment.
  await Promise.allSettled(orderLines.map(async lineItem => {
    // null = wholesale cost genuinely unknown for this SKU. Never coerce it to
    // 0: a fabricated zero is indistinguishable from a real zero cost and would
    // record the line at 100% margin. Recording null lets the profit summary
    // exclude the line instead of counting it as pure profit.
    const cost   = await getWholesaleCostBySKU(lineItem.sku).catch(() => null)
    const price  = parseFloat(lineItem.price)
    const profit = cost === null ? null : price - cost

    const metafieldWrite = shopifyAdmin(`/orders/${order.id}/metafields.json`, 'POST', {
      metafield: {
        namespace: 'xdipx',
        key:       `profit_${lineItem.sku}`,
        value:     JSON.stringify({
          sku:           lineItem.sku,
          wholesale_cost: cost,
          deal_price:    price,
          profit_per_unit: profit,
          quantity:      lineItem.quantity,
          total_profit:  profit === null ? null : profit * lineItem.quantity,
        }),
        type: 'json',
      },
    }).catch(err => console.error('[webhook] metafield write failed:', err))

    // No deal_history rollup here. It used to write unitsSold from a COUNT of
    // deal_history rows matching the SKU (an aggregate that never meant units
    // sold) and overwrite, rather than accumulate, revenue and profit per line
    // item — so a two-item order left the totals reflecting only whichever
    // line finished last. Revenue and profit come from daily_profit_summary,
    // which is computed from Shopify's own paid orders.
    await metafieldWrite
  }))

  // Persist raw line items for analytics + copurchase rollups
  try {
    const rows = orderLines.map((li, i) => ({
      shopifyOrderId:   String(order.id),
      shopifyProductId: li.product_id ? String(li.product_id) : '',
      handle:           resolvedHandles[i] ?? null,
      sku:              li.sku || null,
      quantity:         li.quantity,
      unitPrice:        li.price,
    }))
    if (rows.length > 0) await db.insert(orderLineItems).values(rows)
  } catch (err) {
    console.error('[webhook:order-created] line items insert failed:', err)
  }

  // UPSERT co-purchase pairs. Convention: handle_a < handle_b (lexicographic).
  const uniqueHandles = Array.from(
    new Set(resolvedHandles.filter((h): h is string => !!h)),
  )
  if (uniqueHandles.length >= 2) {
    for (let i = 0; i < uniqueHandles.length; i++) {
      for (let j = i + 1; j < uniqueHandles.length; j++) {
        const [a, b] = [uniqueHandles[i]!, uniqueHandles[j]!].sort() as [string, string]
        try {
          await db.insert(productCopurchase)
            .values({ handleA: a, handleB: b, count: 1 })
            .onConflictDoUpdate({
              target: [productCopurchase.handleA, productCopurchase.handleB],
              set: {
                count:      sql`${productCopurchase.count} + 1`,
                lastSeenAt: new Date(),
              },
            })
        } catch (err) {
          console.error('[webhook:order-created] copurchase upsert failed:', err)
        }
      }
    }
    // The PDP rail reads one cached index of this table; bust it so the new
    // pair shows up on the next render instead of hours later.
    await invalidateCopurchaseIndex().catch(() => {})
  }

  // Persist acquisition attribution (ticket #12669). Best-effort: a write
  // failure here costs the owner digest's acquisition line, never the order.
  try {
    await db.insert(orderAttribution).values(orderAttributionRow(order))
      .onConflictDoNothing({ target: orderAttribution.shopifyOrderId })
  } catch (err) {
    console.error('[webhook:order-created] order_attribution insert failed:', err)
  }

  // Capture the Google click id for offline-conversion export (#3422/#3535).
  // attribution-cart.server.ts stamps _gclid / _gclid_type / _gclid_captured_at
  // / _marketing_consent as cart attributes, which Shopify copies onto the
  // order's note_attributes. Gated on stored marketing consent: an offline
  // upload to Google is itself an ad-data share. Best-effort, same as the
  // acquisition-attribution insert above: a write failure here costs the
  // Google Ads export, never the order.
  try {
    const attrOf = (name: string): string | undefined =>
      order.note_attributes?.find(a => a.name === name)?.value
    const gclid            = attrOf('_gclid')
    const gclidType        = attrOf('_gclid_type')
    const gclidCapturedAt  = attrOf('_gclid_captured_at')
    const marketingConsent = attrOf('_marketing_consent') === 'true'
    if (gclid && gclidType && marketingConsent) {
      await db.insert(googleClickConversions)
        .values({
          orderId:   String(order.id),
          gclid,
          gclidType,
          value:     order.total_price,
          currency:  order.currency || 'USD',
          clickTime: gclidCapturedAt ? new Date(gclidCapturedAt) : new Date(order.created_at ?? Date.now()),
          orderTime: order.created_at ? new Date(order.created_at) : new Date(),
        })
        .onConflictDoNothing({ target: googleClickConversions.orderId })
    } else if (gclid && !marketingConsent) {
      // Under-reporting must be visible, not silent (ticket #3422 DONE WHEN).
      console.warn(`[webhook:order-created] order ${order.id} carried a _gclid but no marketing consent; excluded from Google Ads export`)
    }
  } catch (err) {
    console.error('[webhook:order-created] google_click_conversions insert failed:', err)
  }

  // Capture referral code from note_attributes (stamped as `_ref_code` by the
  // cart; see referralCodeFromNoteAttributes for the data contract).
  const refCode = referralCodeFromNoteAttributes(order.note_attributes)
  if (refCode) {
    await db.insert(referrals).values({
      refCode,
      referrerType:       'affiliate',
      referredCustomerId: order.customer?.id ? String(order.customer.id) : null,
      firstOrderId:       String(order.id),
      firstOrderValue:    order.total_price,
    }).catch(() => {/* non-critical */})
  }

  // Capture ToS acceptance
  const tosVersion = order.note_attributes?.find(a => a.name === 'tos_version')?.value
  if (tosVersion && order.customer?.id) {
    try {
      const { logTosAcceptance } = await import('../app/lib/consent.server.js')
      // We don't have the original Request here; stub IP
      const fakeRequest = new Request('https://xdipx.com')
      await logTosAcceptance(fakeRequest, {
        customerId: String(order.customer.id),
        email:      order.email,
        tosVersion,
        method:     'checkout',
      }).catch(() => {})
    } catch (err) {
      console.error('[webhook:order-created] ToS logging failed', err)
    }
  }

  // ─── Klaviyo Placed Order ──────────────────────────────────────────────────
  // Post-purchase flow trigger. The headless storefront never sent order events;
  // trackPlacedOrder dedupes on the order id so a retried webhook is safe.
  try {
    // Basic-plan PII redaction empties order.email for guest AND account-holder
    // checkouts alike; the note_attributes fallback (see
    // customerEmailFromNoteAttributes) recovers it for the account-holder
    // subset, so this event is no longer permanently blind on this store.
    const placedOrderEmail = order.email || customerEmailFromNoteAttributes(order.note_attributes) || null
    if (placedOrderEmail) {
      const { trackPlacedOrder } = await import('../app/lib/klaviyo.server.js')
      // UTM + ref attribution stamped onto the cart by api.cart survives here
      // as note_attributes; forward whatever is present as event properties.
      const attribution: Record<string, string> = {}
      const attrMap: Record<string, string> = {
        _utm_source:   'utm_source',
        _utm_medium:   'utm_medium',
        _utm_campaign: 'utm_campaign',
        _utm_content:  'utm_content',
        _ref_code:     'ref_code',
      }
      for (const attr of order.note_attributes ?? []) {
        const prop = attrMap[attr.name]
        if (prop && attr.value) attribution[prop] = attr.value
      }
      // Flow-template props for the post-purchase emails, from the first line
      // item's product. Null-safe: a lookup miss sends the event unchanged.
      let flowProps: Record<string, unknown> = {}
      try {
        const firstProductId = order.line_items?.[0]?.product_id
        if (firstProductId) {
          const { flowEventProps, handleFromProductId } = await import('../app/lib/klaviyo-flows.server.js')
          const handle = await handleFromProductId(String(firstProductId))
          const props = handle ? await flowEventProps(handle) : null
          if (props) flowProps = { ...props }
        }
      } catch { /* enrichment never blocks the event */ }
      await trackPlacedOrder(placedOrderEmail, {
        extra: flowProps,
        orderId:     String(order.id),
        orderNumber: order.order_number,
        value:       parseFloat(order.total_price) || 0,
        currency:    order.currency || 'USD',
        ...(Object.keys(attribution).length > 0 ? { attribution } : {}),
        items: (order.line_items ?? []).map(li => ({
          productTitle: li.title,
          ...(li.variant_id ? { variantId: String(li.variant_id) } : {}),
          price:        parseFloat(li.price) || 0,
          quantity:     li.quantity || 0,
        })),
      })
    }
  } catch (err) {
    console.error('[webhook:order-created] Klaviyo Placed Order block error:', err)
  }
}

// ─── Fulfilled order: send review invite ──────────────────────────────────

interface ShopifyFulfillment {
  id: number
  status: string
}

interface ShopifyFulfilledOrder extends ShopifyOrder {
  fulfillments: ShopifyFulfillment[]
  customer?: {
    id: number
    email: string
    first_name?: string
    last_name?: string
  }
}

export async function handleOrderFulfilled(order: ShopifyFulfilledOrder): Promise<void> {
  // PII note (verified 2026-08-16): this store is on the Basic plan, and the
  // Admin API refuses customer PII outright ("Access to personally identifiable
  // information ... is only available on Shopify, Advanced, and Plus plans";
  // REST silently nulls email/contact_email/customer.*). If webhook payloads
  // are redacted the same way, every invite dies right here — so a missing
  // email is a loud failure, never a silent return (ticket #3443; same
  // silent-success class as ADR-009). The fallback chain covers payloads where
  // `email` is empty but contact_email, customer.email, or (ticket #9329) the
  // account-holder's own email stamped onto note_attributes survives.
  const { getReviewSettings, createInvite, getInvitedProductIdsForOrder, recordOrderFulfillmentOutcome } =
    await import('../app/lib/reviews.server.js')

  const reviewerEmail = order.email || order.contact_email || order.customer?.email
    || customerEmailFromNoteAttributes(order.note_attributes) || null
  if (!reviewerEmail) {
    const reason = 'email/contact_email/customer.email all empty — PII likely redacted on the Basic plan'
    console.error(
      `[webhook:order-fulfilled] order ${order.id} (#${order.order_number}) has no email in the payload (${reason}); ` +
      `cannot create review invites. Owner action: upgrade plan or grant PII access, then run ` +
      `scripts/backfill-review-invites.ts for this order.`,
    )
    await recordOrderFulfillmentOutcome(String(order.id), 'no_email_pii_redacted', reason)
    return
  }
  if (!Array.isArray(order.line_items) || order.line_items.length === 0) {
    console.warn(`[webhook:order-fulfilled] order ${order.id} has no line items, nothing to invite`)
    await recordOrderFulfillmentOutcome(String(order.id), 'no_line_items')
    return
  }

  const settings = await getReviewSettings()

  // Shopify fires orders/fulfilled per fulfillment event and retries failed
  // deliveries; without this check a partial fulfillment or retry duplicates
  // every invite (and two line items of the same product already did).
  const alreadyInvited = await getInvitedProductIdsForOrder(String(order.id))
    .catch(() => new Set<string>())

  // Insert scheduled invite rows immediately; a serverless instance does not
  // live long enough for a days-long setTimeout (the previous approach, which
  // is why no delayed invite ever fired). The daily /cron/review-reminders
  // job sends invites whose send_after has passed and fires the Klaviyo
  // "Review Invite Sent" event at actual send time.
  const sendAfter = new Date(Date.now() + settings.inviteDelayDays * 24 * 60 * 60 * 1000)
  let invited = false
  // Per-line-item skip reasons, so a `no_invite_created` outcome names the
  // actual cause in the data instead of leaving the investigator to guess
  // from a list of candidate branches (ticket #16818, same silent-success
  // class as #16267: that ticket gave the PII-redaction branch a reason, but
  // this branch still recorded no reason at all).
  const skipReasons: string[] = []

  for (const lineItem of order.line_items) {
    if (!lineItem.sku) {
      skipReasons.push(`no_sku:line_item_${lineItem.id}`)
      continue
    }

    // The product id is already in the fulfillment payload. This used to call
    // `/products.json?limit=1&sku=...`, but REST `/products.json` has no `sku`
    // filter: Shopify ignored it and returned the first product in the shop, so
    // every invite was either attributed to an unrelated product or dropped.
    // `review_invites` is empty despite a real fulfilled order, which is also
    // why /cron/review-reminders has never had anything to send.
    const productId = lineItem.product_id
    if (!productId) {
      console.warn(`[webhook:order-fulfilled] line item ${lineItem.sku} has no product_id, skipping invite`)
      skipReasons.push(`no_product_id:sku_${lineItem.sku}`)
      continue
    }

    const shopifyProductId = `gid://shopify/Product/${productId}`
    if (alreadyInvited.has(shopifyProductId)) {
      skipReasons.push(`already_invited:${shopifyProductId}`)
      continue
    }
    alreadyInvited.add(shopifyProductId)

    const reviewerName = [
      order.customer?.first_name,
      order.customer?.last_name,
    ].filter(Boolean).join(' ') || 'Customer'

    await createInvite({
      shopifyOrderId:    String(order.id),
      shopifyCustomerId: order.customer?.id ? String(order.customer.id) : undefined,
      shopifyProductId,
      reviewerEmail,
      reviewerName,
      sendAfter,
    }).then(() => { invited = true }).catch(err => {
      console.error('[webhook:invite-create]', err)
      skipReasons.push(`create_invite_error:${shopifyProductId}:${err instanceof Error ? err.message : String(err)}`)
    })
  }

  if (invited) {
    await recordOrderFulfillmentOutcome(String(order.id), 'invited')
  } else {
    await recordOrderFulfillmentOutcome(
      String(order.id), 'no_invite_created',
      skipReasons.join('; ').slice(0, 500) || 'no line items to evaluate',
    )
  }
}

// ─── Product created handler ──────────────────────────────────────────────

interface ShopifyProductWebhook {
  id: number
  handle: string
  title: string
  images?: { src: string }[]
  // Present on products/update payloads; used by the new-product social
  // trigger below (#3736). All optional so older fixtures keep parsing.
  status?: string
  vendor?: string
  product_type?: string
  published_at?: string | null
  // Shopify sends the full product on products/update, variants included. Used
  // by the new-product curation gate (#4360) to look up pricing_audit_log rows
  // by SKU. All optional so older fixtures keep parsing.
  variants?: { id?: number; sku?: string | null }[]
}

async function handleProductCreated(product: ShopifyProductWebhook): Promise<void> {
  const { upsertProductPage } = await import('../app/lib/sanity.server.js')
  const gid = `gid://shopify/Product/${product.id}`
  const result = await upsertProductPage({
    handle: product.handle,
    shopifyProductId: gid,
    title: product.title,
    imageUrl: product.images?.[0]?.src,
  })
  // A new product is exactly the case the discovery index must not miss: it is
  // absent from the index until the next crawl, so it is unreachable from
  // discovery, the rails, and the homepage payload built from them.
  const { markDiscoveryIndexDirty } = await import('../app/lib/discovery.server.js')
  await markDiscoveryIndexDirty(`products/create ${product.handle}`)
  console.log(`[webhook:product-created] ${product.handle} → ${result.created ? 'created in Sanity' : 'already exists'}`)
}

// ─── Product updated: purge markdown twin cache ──────────────────────────
//
// Shopify fires `products/update` on any product mutation (price, availability,
// title, status, etc). The markdown twin at /products/:slug.md caches its
// rendered body in KV for 900s (app/routes/products.$slug[.md].tsx), which
// means an AI crawler can cite a stale price or "in stock" claim for up to
// 15 minutes after a change. Purge just that product's own cache key (plus
// the two handle-scoped Shopify read caches backing the same PDP data),
// cheap, precise, single-key deletes. Collection/homepage markdown that
// happens to embed this product's price is left to expire on its own TTL;
// purging those would require a scan we don't want on a webhook hot path.

async function handleProductUpdated(product: ShopifyProductWebhook): Promise<void> {
  if (!product.handle) {
    console.warn('[webhook:product-updated] payload missing handle, skipping purge:', product.id)
    return
  }
  const { purgeMarkdownCache } = await import('../app/lib/kv.server.js')
  await purgeMarkdownCache(product.handle)
  // Tell /cron/warm the catalog moved. Without this signal the warm cron has no
  // way to know, so it re-crawled the whole catalog every 15 minutes — 5,888
  // rate-limit points against a 2,000-point bucket, which starved every other
  // Admin API caller for ~60s per tick.
  const { markDiscoveryIndexDirty } = await import('../app/lib/discovery.server.js')
  await markDiscoveryIndexDirty(`products/update ${product.handle}`)

  // New-product social trigger (ticket #3736). Runs INLINE before the
  // response: on Vercel any work after res.json() is silently discarded, the
  // exact failure mode that killed six webhook handlers for months. Isolated
  // try/catch so a filing hiccup never breaks the cache purge above.
  try {
    await maybeFileNewProductSuggestion(product)
  } catch (err) {
    console.warn(`[webhook:product-updated] new-product suggestion filing failed (non-blocking) for ${product.handle}:`, err)
  }

  console.log(`[webhook:product-updated] purged markdown + PDP cache for ${product.handle}`)
}

/**
 * Tell the social team a product just went live (ticket #3736, owner
 * direction 2026-08-16: posts about new products we now have on the site).
 *
 * Filed as kind:'process' (was kind:'campaign' until #4360). RUN_CLOSE_KINDS is
 * ['process','strategy'], so a campaign row could never be closed by a routine
 * (Step 7b returned 409) and campaign has no automated executor at all, which
 * is why 37 rows sat inert at 'approved'. A process row the social routine can
 * read, act on, and close is the fix.
 *
 * Shopify's products/update payload carries no previous status, so the
 * "transition to active" is detected by proxy: status is active AND
 * published_at (stamped when the product first goes live on the online
 * store) is within the last hour. Later edits to an active product keep
 * their original published_at, so they fall outside the window and file
 * nothing.
 *
 * Products the enrich-to-publish chain just activated are skipped here:
 * that chain files its own batched one-row-per-run suggestion
 * (publishEnrichedProducts in app/lib/import-enrich.server.ts), and filing
 * both would double every bulk publish. The dedupe key (new-product:<handle>)
 * additionally absorbs Shopify's own webhook retries and multi-update bursts
 * while the ticket is live.
 *
 * A curation gate (#4360, newProductPostExcludeReason) runs before filing:
 * posting every product that goes live is filler, so discontinued, dead-
 * velocity, commodity-consumable, and off-theme SKUs file nothing, and a weekly
 * cap refuses the burst. See docs/store-team/instagram-campaigns.md section 4c.
 */
const NEW_PRODUCT_LIVE_WINDOW_MS = 60 * 60 * 1000
const ENRICH_CHAIN_LOOKBACK_MS = 2 * 60 * 60 * 1000
// Pricing rationales (discontinued/dead-velocity) are persistent editorial
// signals; a 90-day lookback catches them without an unbounded scan.
const PRICING_RATIONALE_LOOKBACK_MS = 90 * 24 * 60 * 60 * 1000
const NEW_PRODUCT_WEEKLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Dedupe-key stem this trigger owns, in the form the bus actually stores.
 *
 * `createSuggestion` runs every key through `canonicalDedupeKey`, which splits
 * on `[-:._/\s]+` and rejoins with `-`. So a row filed as `new-product:<handle>`
 * lands as `new-product-<handle>`, and the weekly cap below — which hand-wrote
 * the raw `new-product:%` prefix — matched zero rows on every single call. The
 * count was permanently 0, so the cap of three launches a week never once fired:
 * 122 rows in six days, all auto-approved into a lane that then could not drain
 * them. Deriving the stem from the same helper that stores it is what stops the
 * reader and the writer drifting apart again.
 */
const NEW_PRODUCT_KEY_STEM = canonicalDedupeKey('new-product')

async function maybeFileNewProductSuggestion(product: ShopifyProductWebhook): Promise<void> {
  if (product.status !== 'active' || !product.published_at || !product.handle) return
  const publishedAtMs = Date.parse(product.published_at)
  if (!Number.isFinite(publishedAtMs) || Date.now() - publishedAtMs > NEW_PRODUCT_LIVE_WINDOW_MS) return

  // Cheap DB check, only reached for genuinely-recent activations: did the
  // enrich chain publish this product? Its batched suggestion already covers it.
  const { db } = await import('../app/lib/db.server.js')
  const { importCandidates, dealHistory } = await import('../db/schema.js')
  const { and, eq, gte } = await import('drizzle-orm')
  const [enrichPublished] = await db
    .select({ id: importCandidates.id })
    .from(importCandidates)
    .innerJoin(dealHistory, eq(importCandidates.dealHistoryId, dealHistory.id))
    .where(and(
      eq(dealHistory.shopifyProductId, String(product.id)),
      gte(importCandidates.publishedAt, new Date(Date.now() - ENRICH_CHAIN_LOOKBACK_MS)),
    ))
    .limit(1)
  if (enrichPublished) return

  // Curation gate (#4360): posting every product that goes live is filler.
  // Gather the DB-derived signals, then let the pure filter decide. Reuses
  // `and`/`gte` already imported above; pulls in the extra operators it needs.
  const { newProductPostExcludeReason } = await import('../app/lib/new-product-social-filter.js')
  const { pricingAuditLog, homepageTeamSuggestions } = await import('../db/schema.js')
  const { inArray, like, count } = await import('drizzle-orm')

  // Recent pricing_audit_log rationales for this product's SKUs. A discontinued
  // or dead-velocity marker is a hard exclude.
  const skus = (product.variants ?? [])
    .map(v => v?.sku)
    .filter((s): s is string => typeof s === 'string' && s.length > 0)
  let pricingRationales: (string | null)[] = []
  if (skus.length > 0) {
    const rows = await db
      .select({ rationale: pricingAuditLog.rationale })
      .from(pricingAuditLog)
      .where(and(
        inArray(pricingAuditLog.sku, skus),
        gte(pricingAuditLog.occurredAt, new Date(Date.now() - PRICING_RATIONALE_LOOKBACK_MS)),
      ))
      .limit(50)
    pricingRationales = rows.map(r => r.rationale)
  }

  // How many product-triggered rows have been filed this week, across all
  // statuses, keyed off the dedupeKey prefix this trigger owns.
  const weeklyRows = await db
    .select({ n: count() })
    .from(homepageTeamSuggestions)
    .where(and(
      like(homepageTeamSuggestions.dedupeKey, `${NEW_PRODUCT_KEY_STEM}-%`),
      gte(homepageTeamSuggestions.createdAt, new Date(Date.now() - NEW_PRODUCT_WEEKLY_WINDOW_MS)),
    ))
  const weeklyCount = Number(weeklyRows[0]?.n ?? 0)

  const excludeReason = newProductPostExcludeReason({
    title:       product.title,
    productType: product.product_type,
    pricingRationales,
    weeklyCount,
  })
  if (excludeReason) {
    console.log(`[webhook:product-updated] new-product social suggestion skipped for ${product.handle}: ${excludeReason}`)
    return
  }

  const { createSuggestion } = await import('../app/lib/team.server.js')
  await createSuggestion({
    team:       'social',
    targetTeam: 'social',
    kind:       'process',
    category:   'social-automation',
    dedupeKey:  `${NEW_PRODUCT_KEY_STEM}-${product.handle}`,
    suggestion:
      `Product just went live on the storefront: "${product.title}" ` +
      `(handle: ${product.handle}, category: ${product.product_type || 'unknown'}, ` +
      `vendor: ${product.vendor || 'unknown'}). Activated outside the enrich chain ` +
      `(manual Shopify status flip). Consider a new-arrival post per ` +
      `routine-social-daily.md; the usual gates apply, including Instagram ` +
      `category eligibility and stock.`,
  })
  console.log(`[webhook:product-updated] filed new-product social suggestion for ${product.handle}`)
}

// ─── Inventory update: auto-rotate on sold-out ──────────────────────────

interface ShopifyInventoryLevel {
  inventory_item_id: number
  location_id: number
  available: number
}

/** KV key holding the last-observed `available` for one inventory item, so the
 *  next update can tell a routine change apart from a sold-out -> in-stock
 *  crossing. */
function inventoryLevelKey(inventoryItemId: number): string {
  return `invlevel:${inventoryItemId}`
}

/**
 * Pure: did availability cross from sold-out to in-stock? True only when the
 * previous observed level was known and non-positive and the current level is
 * positive. A null `prev` (never observed) is deliberately NOT a crossing, so
 * the first webhook we ever see for an item, and routine positive updates
 * (e.g. 50 -> 49), never fire a back-in-stock notification.
 */
export function isRestockCrossing(prev: number | null, current: number): boolean {
  return prev !== null && prev <= 0 && current > 0
}

interface ShopifyInventoryItemWebhook {
  id: number
  sku?: string | null
  cost?: string | number | null
}

/** Per-inventory-item throttle so an edit storm on one product reprices it once. */
const INVENTORY_ITEM_REPRICE_THROTTLE_SECONDS = 300

/**
 * inventory_items/update fires when the Nalpac app writes a new Cost per item.
 * Before this, a cost change only reached a price at the next 07:00 UTC batch
 * (up to 24h of selling on yesterday's cost). Reprice the matching variant
 * now through the v2 engine; the batch remains the backstop.
 */
async function handleInventoryItemUpdated(item: ShopifyInventoryItemWebhook): Promise<void> {
  const sku = (item.sku ?? '').trim()
  if (!sku) return
  const { kvSetNX } = await import('../app/lib/kv.server.js')
  const fresh = await kvSetNX(`pricing:inv-item-reprice:${item.id}`, '1', INVENTORY_ITEM_REPRICE_THROTTLE_SECONDS)
  if (!fresh) return

  const { findVariantsBySkus } = await import('../app/lib/shopify.server.js')
  const { recomputeVariant } = await import('../app/lib/pricing-apply-v2.server.js')
  const matches = await findVariantsBySkus([sku])
  const match = matches.find(m => m.variant.sku === sku) ?? matches[0]
  if (!match) {
    console.log(`[webhook:inventory-item-updated] no variant for sku ${sku}; skipping`)
    return
  }
  const result = await recomputeVariant({ variantId: match.variant.variantId, trigger: 'webhook' })
  console.log(`[webhook:inventory-item-updated] ${sku} cost=${item.cost ?? '?'} -> ${result.status}${result.error ? ` (${result.error})` : ''}`)
}

async function handleInventoryUpdate(level: ShopifyInventoryLevel): Promise<void> {
  const { kvGet, kvSet } = await import('../app/lib/kv.server.js')
  const key = inventoryLevelKey(level.inventory_item_id)
  const prev = await kvGet<number>(key)
  // Record the current level first so any future crossing is detectable, even
  // if the notification path below throws.
  await kvSet(key, level.available)

  // Sold-out path: nothing to do beyond recording the level above. This used to
  // rotate the daily deal off a sold-out live deal; daily deals are retired.
  if (level.available <= 0) return

  // Restock path: only on a genuine sold-out -> in-stock crossing, notify
  // everyone waiting on this product. Firing on every positive update would
  // spam; the crossing guard limits us to the transition that matters.
  if (!isRestockCrossing(prev, level.available)) return

  const { getProductByInventoryItemId } = await import('../app/lib/shopify.server.js')
  const product = await getProductByInventoryItemId(String(level.inventory_item_id))
  if (!product) {
    console.warn(`[webhook:inventory-update] restock crossing but no product for inventory_item ${level.inventory_item_id}`)
    return
  }

  const { triggerBackInStock } = await import('../app/lib/klaviyo.server.js')
  await triggerBackInStock(product)
  console.log(`[webhook:inventory-update] back-in-stock fired for ${product.handle} (available ${level.available})`)

  // Restock -> social event trigger (#4361, batched per #5430). A true
  // sold-out -> in-stock crossing is the rarest, highest-intent signal we
  // have, so unlike the new-product trigger it needs no volume cap. It used
  // to file one `process` row per crossing (dedupeKey `restock:<handle>`),
  // which flooded a lane `process` has no executor for: 46 rows filed
  // 2026-08-21..08-25, all still approved, zero applied, against a fill rate
  // (~9.2/day) the routine's Step 7b close budget cannot match. Now every
  // crossing is folded into ONE digest row per UTC day
  // (restock-digest.server.ts), so N crossings in a day cost one row, not N.
  // This block is purely additive and runs AFTER Klaviyo, so the email
  // behaviour is unchanged; a throw here is caught and acked by
  // runWebhookWork.
  const sku = product.sku
  let pricingRationales: (string | null)[] = []
  if (sku) {
    const { db } = await import('../app/lib/db.server.js')
    const { pricingAuditLog } = await import('../db/schema.js')
    const { and, eq, gte } = await import('drizzle-orm')
    const rows = await db
      .select({ rationale: pricingAuditLog.rationale })
      .from(pricingAuditLog)
      .where(and(
        eq(pricingAuditLog.sku, sku),
        gte(pricingAuditLog.occurredAt, new Date(Date.now() - PRICING_RATIONALE_LOOKBACK_MS)),
      ))
      .limit(50)
    pricingRationales = rows.map(r => r.rationale)
  }

  const { restockPostExcludeReason } = await import('../app/lib/new-product-social-filter.js')
  const excludeReason = restockPostExcludeReason({ pricingRationales })
  if (excludeReason) {
    console.log(`[webhook:inventory-update] restock social suggestion skipped for ${product.handle}: ${excludeReason}`)
    return
  }

  const { fileRestockDigestEntry } = await import('../app/lib/restock-digest.server.js')
  const { id, created } = await fileRestockDigestEntry({
    handle:    product.handle,
    title:     product.title,
    dealScore: product.dealScore ?? null,
  })
  console.log(
    `[webhook:inventory-update] restock crossing for ${product.handle} ` +
    (id === 0
      ? 'could not be recorded in a digest row (see warning above)'
      : `${created ? 'opened' : 'appended to'} today's digest row #${id}`),
  )
}

// ─── Returns: tracking + auto-refund ──────────────────────────────────────
//
// Shopify fires `returns/update` when a return's status changes AND when the
// attached reverse delivery's tracking updates. We refetch the return on each
// fire to get current state, then:
//   - update tracking info on our row
//   - if the reverse delivery is "delivered" OR Shopify marks the return as
//     "received" / processed, kick the refund + close pipeline
// Idempotent — markReceivedAndRefund short-circuits on already-refunded rows.

interface ShopifyReturnWebhook {
  id: number
  admin_graphql_api_id?: string
  status?: string
  order_id?: number
}

async function handleReturnsUpdate(payload: ShopifyReturnWebhook): Promise<void> {
  const returnGid =
    payload.admin_graphql_api_id ?? `gid://shopify/Return/${payload.id}`

  const { getReturn } = await import('../app/lib/shopify.server.js')
  const { recordLabelTracking, markReceivedAndRefund } =
    await import('../app/lib/returns.server.js')

  const current = await getReturn(returnGid).catch(() => null)
  if (!current) {
    console.warn('[webhook:returns-update] return not found in Shopify:', returnGid)
    return
  }

  // Update tracking from the first reverse delivery (we only buy one per RMA).
  const rd = current.reverseDeliveries[0]
  if (rd?.trackingNumber) {
    await recordLabelTracking(returnGid, {
      trackingNumber: rd.trackingNumber,
      // Shopify's Return query doesn't expose granular tracking states;
      // we just flip status → in_transit. Actual delivery triggers refund below.
      trackingStatus: 'in_transit',
    }).catch(err => console.error('[webhook:returns-update] tracking update failed:', err))
  }

  // Terminal state → refund + close. Shopify return statuses we care about:
  //   OPEN → nothing to do
  //   CLOSED → already refunded, nothing to do (our row will also be closed)
  //   DECLINED / CANCELED → mark row, no refund
  //   processed (via reverse delivery delivered) → fire refund
  const status = (current.status ?? '').toUpperCase()
  if (status === 'DECLINED' || status === 'CANCELED') {
    const { db } = await import('../app/lib/db.server.js')
    const { returns } = await import('../db/schema.js')
    await db.update(returns)
      .set({ status: status === 'DECLINED' ? 'denied' : 'canceled', updatedAt: new Date() })
      .where(eq(returns.shopifyReturnId, returnGid))
    return
  }

  // Fire refund when Shopify signals the return is complete. We check both
  // the top-level status AND (defensively) the webhook payload status.
  const terminalSignals = ['CLOSED', 'RECEIVED', 'PROCESSED']
  const webhookStatus = (payload.status ?? '').toUpperCase()
  if (terminalSignals.includes(status) || terminalSignals.includes(webhookStatus)) {
    const result = await markReceivedAndRefund(returnGid, { currencyCode: 'USD' })
    if (!result.ok) {
      console.error('[webhook:returns-update] refund failed:', result.error)
    }
  }
}

// ─── Router ───────────────────────────────────────────────────────────────

/**
 * Parse a verified webhook body, or answer the request and return null.
 *
 * `JSON.parse` throwing inside an async Express handler writes no response at
 * all: the request hangs until Shopify's 5s budget expires, Shopify records a
 * failed delivery, and it retry-storms an endpoint that will never succeed
 * (the body is malformed; retrying cannot fix it). `/order-created` learned
 * this the hard way and guarded itself; four sibling routes did not, and a
 * signed-but-malformed probe against production confirmed all four hang.
 *
 * 400 rather than 200: a body that cannot be parsed is a client error, it will
 * not parse on the next attempt either, and answering honestly is what stops
 * the retry loop.
 */
export function parseWebhookBody<T>(req: Request, res: Response, route: string): T | null {
  try {
    return JSON.parse((req.body as Buffer).toString()) as T
  } catch (err) {
    console.error(`[webhook:${route}] unparseable body`, err)
    res.status(400).json({ error: 'Bad Request' })
    return null
  }
}

/**
 * Wall-clock ceiling for a webhook's work, sized under Shopify's 5s delivery
 * budget with headroom for the ack itself. Exceeding Shopify's budget would
 * make it record a failed delivery and retry, and these handlers are not all
 * idempotent, so responding late is worse than responding with work unfinished.
 */
const WEBHOOK_WORK_BUDGET_MS = 4000

/**
 * Run a webhook's work to completion BEFORE the response, bounded.
 *
 * Every route used to write the response first and then call its handler
 * fire-and-forget. On Vercel the instance is frozen the moment the response is
 * written, so that work never ran at all — the ack was honest and the
 * processing was silently discarded.
 *
 * Proven in production 2026-08-05: a signed, well-formed inventory payload got
 * `200 {"ok":true}`, and the KV key handleInventoryUpdate writes as its first
 * action was still absent nine seconds later, with no error logged either. Two
 * real products/update deliveries the same hour returned 200 and emitted none
 * of the handler's own log lines. Lost with it: profit metafields and
 * order_line_items on every order, review invites, the markdown cache purge,
 * back-in-stock notifications, and the returns auto-refund pipeline.
 *
 * A timeout is logged at error level rather than swallowed. Work left
 * unfinished at the ceiling is still lost to the freeze, so this line is the
 * only trace that anything was left undone — silence here would recreate
 * exactly the failure mode this function exists to fix.
 */
export async function runWebhookWork(
  route: string,
  work: Promise<unknown>,
  budgetMs: number = WEBHOOK_WORK_BUDGET_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const done = work
    .then(() => 'done' as const)
    .catch(err => {
      console.error(`[webhook:${route}] handler failed`, err)
      return 'done' as const
    })
  const expired = new Promise<'timeout'>(resolve => {
    timer = setTimeout(() => resolve('timeout'), budgetMs)
  })
  const outcome = await Promise.race([done, expired])
  clearTimeout(timer)
  if (outcome === 'timeout') {
    console.error(
      `[webhook:${route}] work exceeded its ${budgetMs}ms budget; acking anyway, the remainder is lost to the instance freeze`,
    )
  }
}

export function createWebhookRoutes() {
  const router = Router()

  router.post('/order-created', async (req: Request, res: Response) => {
    if (!verifyShopifyWebhook(req)) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }

    // This route already had the guard; parseWebhookBody is that same guard,
    // shared so the sibling routes cannot drift back out of it.
    const order = parseWebhookBody<ShopifyOrder>(req, res, 'order-created')
    if (!order) return

    // Both halves run BEFORE the response, concurrently, each with its own
    // ceiling and its own log line. They are independent — signals are two HTTP
    // POSTs (Meta CAPI, GA4), enrichment is metafield writes and DB inserts —
    // so running them in parallel gives enrichment the full budget instead of
    // whatever the signals left over. Signals keep the tighter ceiling because
    // a stalled send is recoverable: the reconciliation sweep catches the order
    // within 15 minutes. Enrichment has no such sweep, which is why it gets the
    // wider one.
    await Promise.all([
      runWebhookWork('order-created:signals', handlePurchaseSignals(order), PURCHASE_SIGNAL_TIMEOUT_MS),
      runWebhookWork('order-created:enrich', handleOrderCreated(order)),
    ])

    res.json({ ok: true })
  })

  router.post('/order-fulfilled', async (req: Request, res: Response) => {
    if (!verifyShopifyWebhook(req)) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }

    const order = parseWebhookBody<ShopifyFulfilledOrder>(req, res, 'order-fulfilled')
    if (!order) return

    await runWebhookWork('order-fulfilled', handleOrderFulfilled(order))

    res.json({ ok: true })
  })

  router.post('/product-created', async (req: Request, res: Response) => {
    if (!verifyShopifyWebhook(req)) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }

    const product = parseWebhookBody<ShopifyProductWebhook>(req, res, 'product-created')
    if (!product) return

    await runWebhookWork('product-created', handleProductCreated(product))

    res.json({ ok: true })
  })

  router.post('/product-updated', async (req: Request, res: Response) => {
    if (!verifyShopifyWebhook(req)) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }

    let product: ShopifyProductWebhook | null = null
    try {
      product = JSON.parse((req.body as Buffer).toString()) as ShopifyProductWebhook
    } catch (err) {
      console.error('[webhook:product-updated] malformed payload, skipping:', err)
    }

    // This route acks 200 even on a malformed payload, deliberately and unlike
    // its siblings: Shopify retries any non-2xx, and retrying a body that can
    // never parse is pure noise on the highest-volume topic we subscribe to.
    if (product) {
      await runWebhookWork('product-updated', handleProductUpdated(product))
    }

    res.json({ ok: true })
  })

  router.post('/inventory-item-updated', async (req: Request, res: Response) => {
    if (!verifyShopifyWebhook(req)) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }

    const item = parseWebhookBody<ShopifyInventoryItemWebhook>(req, res, 'inventory-item-updated')
    if (!item) return

    await runWebhookWork('inventory-item-updated', handleInventoryItemUpdated(item))

    res.json({ ok: true })
  })

  router.post('/inventory-update', async (req: Request, res: Response) => {
    if (!verifyShopifyWebhook(req)) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }

    const level = parseWebhookBody<ShopifyInventoryLevel>(req, res, 'inventory-update')
    if (!level) return

    await runWebhookWork('inventory-update', handleInventoryUpdate(level))

    res.json({ ok: true })
  })

  router.post('/returns-update', async (req: Request, res: Response) => {
    if (!verifyShopifyWebhook(req)) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }

    const payload = parseWebhookBody<ShopifyReturnWebhook>(req, res, 'returns-update')
    if (!payload) return

    await runWebhookWork('returns-update', handleReturnsUpdate(payload))

    res.json({ ok: true })
  })

  return router
}
