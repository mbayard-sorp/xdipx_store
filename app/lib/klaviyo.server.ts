import { skipKlaviyoWrite } from './klaviyo-retire.server'

const BASE = 'https://a.klaviyo.com/api'

/**
 * Mirrors a subscribe or unsubscribe into the in-house email tables
 * (migration 139) so our own list stays current while Klaviyo still takes
 * signups. Best effort and never throws: a mirror failure must not fail the
 * signup the customer just made. Skipped without DATABASE_URL and in tests.
 */
async function mirrorInhouse(
  op: { kind: 'subscribe'; listId: string; email: string; firstName?: string | undefined }
    | { kind: 'leave-list'; listId: string; email: string }
    | { kind: 'unsubscribe-all'; email: string }
    | { kind: 'properties'; email: string; properties: Record<string, string | null> },
): Promise<void> {
  // Never from a test run: a local .env can point DATABASE_URL at production.
  if (!process.env['DATABASE_URL'] || process.env['NODE_ENV'] === 'test') return
  try {
    const sender = await import('./email-sender.server')
    if (op.kind === 'subscribe') {
      await sender.upsertContact({ email: op.email, firstName: op.firstName ?? null, source: 'signup', listIds: [op.listId], resubscribe: true })
    } else if (op.kind === 'leave-list') {
      await sender.removeFromList(op.listId, op.email)
    } else if (op.kind === 'properties') {
      const { mergeContactProperties } = await import('./email-preferences.server')
      await mergeContactProperties(op.email, op.properties)
    } else {
      await sender.suppressEmail(op.email, 'unsubscribe', 'preferences')
    }
  } catch (err) {
    console.error('[klaviyo.mirrorInhouse] in-house mirror failed:', op.kind, err)
  }
}

/**
 * Starts or ends an in-house flow run (app/lib/email-flows.server.ts) at the
 * same moment the matching Klaviyo event or list signup fires. Each flow is
 * off until its own switch and the master valve are on, so this is a no-op
 * until cutover. Best effort and never throws, like mirrorInhouse.
 */
type FlowHookOp =
  | { kind: 'list-signup'; listId: string; email: string; properties?: Record<string, unknown> | undefined }
  | { kind: 'added-to-cart'; email: string; triggerKey: string; event: Record<string, unknown> }
  | { kind: 'placed-order'; email: string; orderId: string; event: Record<string, unknown> }
  | { kind: 'waitlist'; email: string; handle: string }
  | { kind: 'back-in-stock'; product: { handle: string; title?: string | undefined } }

async function inhouseFlowHook(op: FlowHookOp): Promise<void> {
  if (!process.env['DATABASE_URL'] || process.env['NODE_ENV'] === 'test') return
  try {
    const flows = await import('./email-flows.server')
    if (op.kind === 'list-signup') {
      const { exitOfferListIds } = await import('./exit-offer.server')
      const flow = flows.flowForList(op.listId, process.env, exitOfferListIds())
      if (!flow) return
      const properties: Record<string, string> = {}
      for (const [k, v] of Object.entries(op.properties ?? {})) if (typeof v === 'string' && v) properties[k] = v
      await flows.startFlow(flow, { email: op.email, triggerKey: `list:${op.listId}`, properties })
    } else if (op.kind === 'added-to-cart') {
      await flows.startFlow('cart-abandonment', { email: op.email, triggerKey: op.triggerKey, event: op.event })
    } else if (op.kind === 'placed-order') {
      await flows.exitOnOrder(op.email)
      await flows.startFlow('post-purchase', { email: op.email, triggerKey: `order:${op.orderId}`, event: op.event })
    } else if (op.kind === 'waitlist') {
      const sender = await import('./email-sender.server')
      await sender.upsertContact({ email: op.email, source: 'waitlist', listIds: [flows.waitlistListId(op.handle)], resubscribe: true })
    } else {
      if (!(await flows.flowEnabledCached('back-in-stock'))) return
      const { flowEventProps } = await import('./klaviyo-flows.server')
      const props = await flowEventProps(op.product.handle)
      await flows.notifyBackInStock(
        op.product.handle,
        props ? { ...props } : { ProductName: op.product.title ?? '', ProductURL: `https://xdipx.com/products/${op.product.handle}`, ProductHandle: op.product.handle },
      )
    }
  } catch (err) {
    console.error('[klaviyo.inhouseFlowHook] in-house flow hook failed:', op.kind, err)
  }
}

async function klaviyoFetch<T>(
  path: string,
  method = 'GET',
  body?: unknown,
): Promise<T> {
  if (await skipKlaviyoWrite(method, path, 'klaviyo')) return {} as T
  const init: RequestInit = {
    method,
    headers: {
      accept:         'application/json',
      'content-type': 'application/json',
      revision:       '2024-10-15',
      Authorization:  `Klaviyo-API-Key ${process.env['KLAVIYO_API_KEY']}`,
    },
  }
  if (body) init.body = JSON.stringify(body)
  const res = await fetch(`${BASE}${path}`, init)
  if (!res.ok) {
    const text = await res.text()
    throw new Error(`Klaviyo API error ${res.status}: ${text}`)
  }
  if (res.status === 204 || res.status === 202) return {} as T
  const text = await res.text()
  if (!text) return {} as T
  return JSON.parse(text) as T
}

/**
 * Create or update a profile by email or phone: first name and custom
 * properties (signup_source, utm_*, interest, ...). Klaviyo's subscription
 * job endpoint accepts only identifiers and subscriptions on its profile
 * objects; sending `first_name` or `properties` there is a 400 ("not a valid
 * field for the resource 'profile'"), which is why every subscribe that
 * carried attribution failed until the 2026-10-18 funnel audit. So the
 * profile fields go through profile-import first, then the subscription job
 * carries identifiers only.
 */
export async function upsertProfile(opts: {
  email?: string | null | undefined
  phone?: string | null | undefined
  firstName?: string | null | undefined
  properties?: Record<string, unknown> | undefined
}): Promise<string | null> {
  const attributes: Record<string, unknown> = {}
  if (opts.email) attributes['email'] = opts.email
  if (opts.phone) attributes['phone_number'] = opts.phone
  if (opts.firstName) attributes['first_name'] = opts.firstName
  if (opts.properties && Object.keys(opts.properties).length > 0) attributes['properties'] = opts.properties
  if (!attributes['email'] && !attributes['phone_number']) return null
  const res = await klaviyoFetch<{ data?: { id?: string } }>('/profile-import/', 'POST', { data: { type: 'profile', attributes } })
  return res.data?.id ?? null
}

/**
 * Subscribe a profile to a list. Optional first name and custom properties
 * (e.g. signup_source, utm_source) are written to the profile first via
 * upsertProfile, then the list subscription is created with the email alone.
 */
export async function subscribeToList(
  listId: string,
  email: string,
  firstName?: string,
  properties?: Record<string, unknown>,
): Promise<void> {
  if (firstName || (properties && Object.keys(properties).length > 0)) {
    await upsertProfile({ email, firstName, properties })
  }

  await klaviyoFetch('/profile-subscription-bulk-create-jobs/', 'POST', {
    data: {
      type: 'profile-subscription-bulk-create-job',
      attributes: {
        profiles: {
          data: [{ type: 'profile', attributes: { email, subscriptions: { email: { marketing: { consent: 'SUBSCRIBED' } } } } }],
        },
      },
      relationships: {
        list: { data: { type: 'list', id: listId } },
      },
    },
  })
  await mirrorInhouse({ kind: 'subscribe', listId, email, firstName })
  await inhouseFlowHook({ kind: 'list-signup', listId, email, properties })
}

/**
 * Subscribe a paid-funnel lead (curious.xdipx.com) to email marketing on the
 * paid-leads list, with first name, phone and attribution on the profile.
 * The phone rides as a profile attribute only; SMS consent is a separate,
 * explicit call (subscribeToSms) made only when the visitor ticked the box.
 * Falls back to the daily-deal list when KLAVIYO_LIST_ID_PAID_LEADS is unset
 * so a lead is never dropped, and says so in the log.
 */
export async function subscribeLead(opts: {
  email: string
  firstName?: string
  phone?: string | null
  properties: Record<string, unknown>
  /** A list other than paid leads, whose welcome series offers CURIOUS15. */
  listId?: string
}): Promise<string | null> {
  let listId = opts.listId ?? process.env['KLAVIYO_LIST_ID_PAID_LEADS']
  if (!listId) {
    console.warn('[klaviyo.subscribeLead] KLAVIYO_LIST_ID_PAID_LEADS unset, using the daily-deal list')
    listId = process.env['KLAVIYO_LIST_ID_DAILY_DEAL']!
  }
  // Profile fields first (profile-import), then the email subscription with
  // identifiers only; see upsertProfile for why they cannot ride together.
  const profileId = await upsertProfile({ email: opts.email, phone: opts.phone, firstName: opts.firstName, properties: opts.properties })

  const profileAttrs: Record<string, unknown> = {
    email: opts.email,
    subscriptions: { email: { marketing: { consent: 'SUBSCRIBED' } } },
  }
  if (opts.phone) profileAttrs['phone_number'] = opts.phone

  await klaviyoFetch('/profile-subscription-bulk-create-jobs/', 'POST', {
    data: {
      type: 'profile-subscription-bulk-create-job',
      attributes: { profiles: { data: [{ type: 'profile', attributes: profileAttrs }] } },
      relationships: { list: { data: { type: 'list', id: listId } } },
    },
  })
  await mirrorInhouse({ kind: 'subscribe', listId, email: opts.email, firstName: opts.firstName })
  await inhouseFlowHook({ kind: 'list-signup', listId, email: opts.email, properties: opts.properties })
  return profileId
}

export async function subscribeToDailyDeal(
  email: string,
  firstName?: string,
  properties?: Record<string, unknown>,
): Promise<void> {
  const listId = process.env['KLAVIYO_LIST_ID_DAILY_DEAL']!
  await subscribeToList(listId, email, firstName, properties)
}

export async function subscribeToWaitlist(email: string, productHandle: string): Promise<void> {
  const listId = process.env['KLAVIYO_LIST_ID_WAITLIST']!

  // Subscribe profile to the waitlist list
  await klaviyoFetch('/profile-subscription-bulk-create-jobs/', 'POST', {
    data: {
      type: 'profile-subscription-bulk-create-job',
      attributes: {
        profiles: {
          data: [{
            type: 'profile',
            attributes: {
              email,
              subscriptions: {
                email: { marketing: { consent: 'SUBSCRIBED' } },
              },
            },
          }],
        },
      },
      relationships: {
        list: { data: { type: 'list', id: listId } },
      },
    },
  })

  // Track which product they want so we can notify them later
  await trackEvent(email, 'Waitlist Signup', { product_handle: productHandle })
  await inhouseFlowHook({ kind: 'waitlist', email, handle: productHandle })
}

export async function trackEvent(
  email: string,
  eventName: string,
  properties: Record<string, unknown>,
  opts: { uniqueId?: string } = {},
): Promise<void> {
  const attributes: Record<string, unknown> = {
    metric:  { data: { type: 'metric', attributes: { name: eventName } } },
    profile: { data: { type: 'profile', attributes: { email } } },
    properties,
  }
  // Klaviyo dedupes events sharing a unique_id, so a retried webhook or a repeat
  // checkout click does not double-count.
  if (opts.uniqueId) attributes['unique_id'] = opts.uniqueId
  await klaviyoFetch('/events/', 'POST', { data: { type: 'event', attributes } })
}

interface LineItemInfo { productHandle?: string; productTitle?: string; variantId?: string; price?: number; quantity?: number }

/**
 * Cart/checkout/order lifecycle events. These are the trigger metrics for
 * abandoned-cart, browse-abandonment, and post-purchase Klaviyo flows, which
 * could not fire before because the headless storefront never sent them. All
 * swallow-and-log: analytics must never break a cart action or an order webhook.
 * Events need a profile identifier, so anonymous carts produce no event.
 */
export async function trackAddedToCart(email: string, item: LineItemInfo & { cartId?: string }, extra: Record<string, unknown> = {}): Promise<void> {
  // One run per cart: a second add to the same cart does not restart the timer.
  await inhouseFlowHook({ kind: 'added-to-cart', email, triggerKey: `cart:${item.cartId ?? item.variantId ?? 'unknown'}`, event: { ...item, ...extra } })
  try {
    // `extra` carries the flow-template properties (ProductName, HeaderImageURL, ...)
    // from klaviyo-flows.server.ts flowEventProps().
    await trackEvent(email, 'Added to Cart', { ...item, ...extra })
  } catch (err) {
    console.error('[klaviyo] trackAddedToCart failed:', err instanceof Error ? err.message : err)
  }
}

export async function trackStartedCheckout(email: string, params: { cartId: string; value: number; currency: string; items: LineItemInfo[]; uniqueId?: string; extra?: Record<string, unknown> }): Promise<void> {
  try {
    const opts = params.uniqueId ? { uniqueId: params.uniqueId } : {}
    await trackEvent(email, 'Started Checkout', { cartId: params.cartId, value: params.value, currency: params.currency, items: params.items, ...(params.extra ?? {}) }, opts)
  } catch (err) {
    console.error('[klaviyo] trackStartedCheckout failed:', err instanceof Error ? err.message : err)
  }
}

export async function trackPlacedOrder(email: string, params: { orderId: string; orderNumber?: string | number; value: number; currency: string; items: LineItemInfo[]; attribution?: Record<string, string>; extra?: Record<string, unknown> }): Promise<void> {
  await inhouseFlowHook({ kind: 'placed-order', email, orderId: params.orderId, event: { orderId: params.orderId, ...(params.extra ?? {}) } })
  try {
    await trackEvent(
      email,
      'Placed Order',
      // Optional attribution props (utm_source etc., extracted from the order's
      // note_attributes by the webhook) ride along on the event.
      { orderId: params.orderId, orderNumber: params.orderNumber, value: params.value, currency: params.currency, items: params.items, ...(params.attribution ?? {}), ...(params.extra ?? {}) },
      { uniqueId: `placed_order_${params.orderId}` },
    )
  } catch (err) {
    console.error('[klaviyo] trackPlacedOrder failed:', err instanceof Error ? err.message : err)
  }
}

/**
 * Browse-abandonment trigger. The headless storefront does not load Klaviyo's
 * onsite JS, so no Viewed Product event exists until a caller sends this one.
 * Needs a known profile email, same as the cart events. NOT wired into the PDP
 * loader yet: see docs/store-team/klaviyo-flows.md, "Browse abandonment has no
 * trigger yet".
 */
export async function trackViewedProduct(email: string, extra: Record<string, unknown>): Promise<void> {
  try {
    await trackEvent(email, 'Viewed Product', { ...extra })
  } catch (err) {
    console.error('[klaviyo] trackViewedProduct failed:', err instanceof Error ? err.message : err)
  }
}

// ─── Review events ─────────────────────────────────────────────────────────

/**
 * Fire when a new review is submitted.
 * Triggers the "Review Submitted" Klaviyo flow.
 */
export async function trackReviewSubmitted(params: {
  email: string
  reviewerName: string
  shopifyProductId: string
  rating: number
  reviewId: string
  isVerifiedPurchase: boolean
}): Promise<void> {
  await trackEvent(params.email, 'Review Submitted', {
    reviewer_name:        params.reviewerName,
    shopify_product_id:   params.shopifyProductId,
    rating:               params.rating,
    review_id:            params.reviewId,
    is_verified_purchase: params.isVerifiedPurchase,
    submitted_at:         new Date().toISOString(),
  })
}

/**
 * Fire when a review is approved and published.
 * Can trigger a "Your review is live!" email.
 */
export async function trackReviewApproved(params: {
  email: string
  reviewerName: string
  shopifyProductId: string
  reviewId: string
}): Promise<void> {
  await trackEvent(params.email, 'Review Approved', {
    reviewer_name:      params.reviewerName,
    shopify_product_id: params.shopifyProductId,
    review_id:          params.reviewId,
    approved_at:        new Date().toISOString(),
  })
}

/**
 * Fire when a review invite is sent.
 * Triggers the "Review Request" Klaviyo flow.
 */
export async function trackReviewInviteSent(params: {
  email: string
  reviewerName: string
  shopifyProductId: string
  shopifyOrderId: string
  inviteToken: string
}): Promise<void> {
  await trackEvent(params.email, 'Review Invite Sent', {
    reviewer_name:      params.reviewerName,
    shopify_product_id: params.shopifyProductId,
    shopify_order_id:   params.shopifyOrderId,
    invite_token:       params.inviteToken,
    invite_url:         `https://xdipx.com/api/reviews/invite/${params.inviteToken}`,
    sent_at:            new Date().toISOString(),
  })
}

/**
 * Fire when a review invite reminder is sent.
 */
export async function trackReviewReminderSent(params: {
  email: string
  reviewerName: string
  shopifyProductId: string
  inviteToken: string
}): Promise<void> {
  await trackEvent(params.email, 'Review Reminder Sent', {
    reviewer_name:      params.reviewerName,
    shopify_product_id: params.shopifyProductId,
    invite_token:       params.inviteToken,
    invite_url:         `https://xdipx.com/api/reviews/invite/${params.inviteToken}`,
    reminder_at:        new Date().toISOString(),
  })
}

export async function triggerDailyDealEmail(deal: {
  title: string
  tagline: string
  dealPrice: number
  msrp: number
  handle: string
  imageUrl: string
  subjectLine: string
}): Promise<void> {
  // Fire a "Deal Activated" event — Klaviyo flow picks it up
  await klaviyoFetch('/events/', 'POST', {
    data: {
      type: 'event',
      attributes: {
        metric:  { data: { type: 'metric', attributes: { name: 'Daily Deal Activated' } } },
        profile: { data: { type: 'profile', attributes: { email: 'broadcast@xdipx.com' } } },
        properties: { ...deal },
      },
    },
  })
}

/**
 * Fire a "Back in Stock" event when a product's availability crosses from
 * sold-out to in-stock. Mirrors triggerDailyDealEmail's broadcast pattern: one
 * event on the broadcast profile carries the product handle, and the Klaviyo
 * "Back in Stock" flow fans it out to the waitlist profiles that recorded a
 * "Waitlist Signup" event for this same handle (see subscribeToWaitlist). This
 * is the notification path for already-captured buyer intent that had no trigger
 * before. Swallow-and-log: a Klaviyo hiccup must never fail the inventory
 * webhook that calls it.
 */
export async function triggerBackInStock(product: {
  handle: string
  title?: string
  imageUrl?: string
  price?: number
}): Promise<void> {
  await inhouseFlowHook({ kind: 'back-in-stock', product: { handle: product.handle, title: product.title } })
  try {
    await trackEvent('broadcast@xdipx.com', 'Back in Stock', {
      product_handle:   product.handle,
      product_title:    product.title ?? null,
      image_url:        product.imageUrl ?? null,
      price:            product.price ?? null,
      product_url:      `https://xdipx.com/products/${product.handle}`,
      back_in_stock_at: new Date().toISOString(),
    })
  } catch (err) {
    console.error('[klaviyo.triggerBackInStock] failed:', err instanceof Error ? err.message : err)
  }
}

// ─── Preference management (Phase 0B) ─────────────────────────────────────
//
// These functions back the /account/preferences surface: look up a profile,
// inspect its current list memberships across the two app-managed lists
// (Daily Deal + Waitlist), and diff-apply subscribe/unsubscribe changes.

/** All list IDs this app manages. Filters out any that are not configured. */
function knownListIds(): string[] {
  const ids = [
    process.env['KLAVIYO_LIST_ID_DAILY_DEAL'],
    process.env['KLAVIYO_LIST_ID_WAITLIST'],
  ]
  return ids.filter((id): id is string => !!id)
}

/**
 * Look up a Klaviyo profile by email. Returns `{ id }` or null if no match.
 * Uses GET /api/profiles/?filter=equals(email,"…") (v2024-10-15).
 */
export async function getProfileByEmail(
  email: string,
): Promise<{ id: string } | null> {
  try {
    // Klaviyo filter language requires the value to be a quoted string.
    // The URL-encoded equivalent of `filter=equals(email,"foo@bar.com")`.
    const filter = `equals(email,"${email}")`
    const path = `/profiles/?filter=${encodeURIComponent(filter)}`
    const res = await klaviyoFetch<{
      data?: {
        id: string
        type: string
        attributes: { email: string }
      }[]
    }>(path, 'GET')
    const first = res.data?.[0]
    return first ? { id: first.id } : null
  } catch (err) {
    // Swallow 404 → null; rethrow would prevent /account/preferences from loading.
    console.error('[klaviyo.getProfileByEmail] failed:', err)
    return null
  }
}

/**
 * List IDs (not names) that the profile is currently subscribed to,
 * across the app's known lists (Daily Deal + Waitlist).
 * Returns an array like [{ listId, subscribed }].
 *
 * If the profile does not exist, returns every known list with
 * `subscribed: false` so the UI can still render.
 */
export async function getProfileSubscriptions(
  email: string,
): Promise<{ listId: string; subscribed: boolean }[]> {
  const known = knownListIds()
  if (known.length === 0) return []

  const profile = await getProfileByEmail(email)
  if (!profile) {
    return known.map(listId => ({ listId, subscribed: false }))
  }

  try {
    const res = await klaviyoFetch<{
      data?: { type: string; id: string }[]
    }>(`/profiles/${profile.id}/relationships/lists/`, 'GET')

    const memberships = new Set((res.data ?? []).map(d => d.id))
    return known.map(listId => ({
      listId,
      subscribed: memberships.has(listId),
    }))
  } catch (err) {
    console.error('[klaviyo.getProfileSubscriptions] failed:', err)
    return known.map(listId => ({ listId, subscribed: false }))
  }
}

/**
 * Unsubscribe a single profile from a single list.
 * Uses POST /api/profile-subscription-bulk-delete-jobs/ (v2024-10-15).
 */
export async function unsubscribeFromList(
  listId: string,
  email: string,
): Promise<void> {
  await klaviyoFetch('/profile-subscription-bulk-delete-jobs/', 'POST', {
    data: {
      type: 'profile-subscription-bulk-delete-job',
      attributes: {
        profiles: {
          data: [{ type: 'profile', attributes: { email } }],
        },
      },
      relationships: {
        list: { data: { type: 'list', id: listId } },
      },
    },
  })
  await mirrorInhouse({ kind: 'leave-list', listId, email })
}

/**
 * Diff-apply a set of list-subscription updates for a profile.
 * Calls subscribeToList / unsubscribeFromList per entry.
 * Swallows per-entry errors so one failure doesn't block the rest —
 * the failure is logged and we continue.
 */
export async function updatePreferences(
  email: string,
  updates: { listId: string; subscribed: boolean }[],
): Promise<void> {
  for (const { listId, subscribed } of updates) {
    try {
      if (subscribed) {
        await subscribeToList(listId, email)
      } else {
        await unsubscribeFromList(listId, email)
      }
    } catch (err) {
      console.error(
        `[klaviyo.updatePreferences] failed for list=${listId} subscribed=${subscribed}:`,
        err,
      )
    }
  }
}

/**
 * Unsubscribe from every list the app knows about
 * (KLAVIYO_LIST_ID_DAILY_DEAL + KLAVIYO_LIST_ID_WAITLIST).
 * Used by "Unsubscribe from all" and account-delete flows.
 * Swallows individual failures.
 */
export async function unsubscribeAll(email: string): Promise<void> {
  await mirrorInhouse({ kind: 'unsubscribe-all', email })
  for (const listId of knownListIds()) {
    try {
      await unsubscribeFromList(listId, email)
    } catch (err) {
      console.error(
        `[klaviyo.unsubscribeAll] failed for list=${listId}:`,
        err,
      )
    }
  }
}

/**
 * Update custom profile properties on a Klaviyo profile.
 * Used by the "Tell us about you" profile section to sync
 * gender_identity, relationship_status, date_of_birth, anniversaries.
 * Swallows errors so a Klaviyo outage never blocks the DB save.
 */
export async function updateProfileProperties(
  email: string,
  properties: Record<string, string | null>,
): Promise<void> {
  await mirrorInhouse({ kind: 'properties', email, properties })
  try {
    const profile = await getProfileByEmail(email)
    if (!profile) {
      console.warn('[klaviyo.updateProfileProperties] no profile found for', email)
      return
    }
    await klaviyoFetch(`/profiles/${profile.id}/`, 'PATCH', {
      data: {
        type: 'profile',
        id: profile.id,
        attributes: { properties },
      },
    })
  } catch (err) {
    console.error('[klaviyo.updateProfileProperties] failed:', err)
  }
}

// ─── Wishlist events & sync ─────────────────────────────────────────────────

type WishlistItemInfo = {
  productHandle: string
  productTitle?: string
  price?: string | number
  listName?: string
}

export async function trackWishlistAdded(email: string, item: WishlistItemInfo): Promise<void> {
  try {
    await trackEvent(email, 'Added to Wishlist', {
      product_handle: item.productHandle,
      product_title:  item.productTitle ?? null,
      price:          item.price ?? null,
      list_name:      item.listName ?? null,
      added_at:       new Date().toISOString(),
    })
  } catch (err) {
    console.error('[klaviyo.trackWishlistAdded] failed:', err)
  }
}

export async function trackWishlistRemoved(email: string, item: { productHandle: string; listName?: string }): Promise<void> {
  try {
    await trackEvent(email, 'Removed from Wishlist', {
      product_handle: item.productHandle,
      list_name:      item.listName ?? null,
      removed_at:     new Date().toISOString(),
    })
  } catch (err) {
    console.error('[klaviyo.trackWishlistRemoved] failed:', err)
  }
}

/**
 * Sync the customer's current wishlist state to their Klaviyo profile so flows
 * can segment on wishlist_count / filter by wishlist_handles.
 * Accepts a wider property shape than updateProfileProperties (arrays + numbers).
 */
export async function syncWishlistProfileProperty(
  email: string,
  handles: string[],
): Promise<void> {
  await mirrorInhouse({
    kind: 'properties',
    email,
    properties: { wishlist_handles: JSON.stringify(handles), wishlist_count: String(handles.length) },
  })
  try {
    const profile = await getProfileByEmail(email)
    if (!profile) {
      console.warn('[klaviyo.syncWishlistProfileProperty] no profile found for', email)
      return
    }
    await klaviyoFetch(`/profiles/${profile.id}/`, 'PATCH', {
      data: {
        type: 'profile',
        id: profile.id,
        attributes: {
          properties: {
            wishlist_handles: handles,
            wishlist_count:   handles.length,
          },
        },
      },
    })
  } catch (err) {
    console.error('[klaviyo.syncWishlistProfileProperty] failed:', err)
  }
}

// ─── List membership ────────────────────────────────────────────────────────

export interface KlaviyoListProfile {
  id: string
  email: string
}

interface KlaviyoListProfilesPage {
  data?: { id: string; attributes?: { email?: string | null } }[]
  links?: { next?: string | null }
}

/**
 * Every profile on a Klaviyo list, with its email, paginated via the API's
 * own `links.next`. Used by the daily email program (ticket #15002) to sync
 * each recipient's add-on properties before a draft push. A profile with no
 * email on file is skipped — there is nothing to key an add-on sync on.
 */
export async function listProfilesInList(listId: string): Promise<KlaviyoListProfile[]> {
  const out: KlaviyoListProfile[] = []
  let path: string | null = `/lists/${encodeURIComponent(listId)}/profiles/?fields[profile]=email&page[size]=100`
  while (path) {
    const json: KlaviyoListProfilesPage = await klaviyoFetch<KlaviyoListProfilesPage>(path, 'GET')
    for (const p of json.data ?? []) {
      if (p.attributes?.email) out.push({ id: p.id, email: p.attributes.email })
    }
    const next: string | null = json.links?.next ?? null
    path = next ? next.replace(BASE, '') : null
  }
  return out
}
