import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router'
import { getCartIdFromCookie, setCartCookie } from '~/lib/cart.server'
import { addToCart, addLinesToCart, createCart, getCart, getCustomerProfile, getAccessoryProducts, removeFromCart, toCartUpsell, updateCartLine } from '~/lib/shopify.server'
import { getBundleByHandle, bundleCartLines } from '~/lib/bundles.server'
import { checkRateLimit, rateLimited } from '~/lib/rate-limit.server'
import { getCustomerToken } from '~/lib/customer-session.server'
import { getPinnedAccessoryIds } from '~/lib/kv.server'
import { deriveEmmaCartContext } from '~/lib/emma-cart.server'
import { applyAttributionAttrs } from '~/lib/attribution-cart.server'
import { getStoredUTM } from '~/lib/attribution.server'
import { fireCapiEvent } from '~/lib/meta-capi.server'
import { getMarketingConsent } from '~/lib/consent.server'
import { trackAddedToCart } from '~/lib/klaviyo.server'
import { flowEventProps, handleFromProductId } from '~/lib/klaviyo-flows.server'
import { lubeCartSuggestion } from '~/lib/lube-cart.server'
import { isDocumentRequest, safeRedirectPath } from '~/lib/cart-redirect.server'

export async function loader({ request }: LoaderFunctionArgs) {
  const cartId = getCartIdFromCookie(request)
  const [cart, customerToken, pinnedIds] = await Promise.all([
    cartId ? getCart(cartId) : Promise.resolve(null),
    getCustomerToken(request),
    getPinnedAccessoryIds().then(ids => ids ?? []),
  ])

  const [profile, upsells] = await Promise.all([
    customerToken?.tokenType === 'storefront'
      ? getCustomerProfile(customerToken.token).catch(() => null)
      : Promise.resolve(null),
    pinnedIds.length ? getAccessoryProducts(pinnedIds.slice(0, 6)) : Promise.resolve([]),
  ])

  // Lube picker (design section 9, item 2). A no-op unless the picker is live;
  // never throws, never touches Neon.
  const lube = await lubeCartSuggestion(cart, upsells)
  const emma = deriveEmmaCartContext({ cart, profile, upsells: lube.upsells })
  const cartUpsells = lube.pick ? [lube.pick, ...lube.upsells.map(toCartUpsell)] : lube.upsells.map(toCartUpsell)

  return Response.json(
    { cart, emma, upsells: cartUpsells },
    { headers: { 'Cache-Control': 'private, no-store' } },
  )
}

export async function action({ request }: ActionFunctionArgs) {
  const rl = await checkRateLimit(request, 'cart', 60, 60)
  if (!rl.ok) return rateLimited()

  const form   = await request.formData()
  const intent = form.get('intent') as string
  let   cartId = getCartIdFromCookie(request)

  if (intent === 'add-item') {
    // A plain HTML form post (no JavaScript) with a hidden redirectTo gets a
    // 303 back to that page instead of JSON. Fetchers never take this branch.
    const noJsRedirect = form.has('redirectTo') && isDocumentRequest(request)
      ? safeRedirectPath(form.get('redirectTo'))
      : null
    const seeOther = (headers: Headers) => {
      headers.set('Location', noJsRedirect ?? '/')
      return new Response(null, { status: 303, headers })
    }
    const variantId     = form.get('variantId') as string
    const quantity      = parseInt((form.get('quantity') as string) ?? '1', 10)
    const sellingPlanId = (form.get('sellingPlanId') as string) || undefined
    const productId     = (form.get('productId') as string) || variantId
    const price         = parseFloat((form.get('price') as string) ?? '0')
    if (!variantId) {
      if (noJsRedirect) return seeOther(new Headers())
      return { ok: false, error: 'Missing variantId' }
    }
    const headers = new Headers()
    if (!cartId) {
      const cart = await createCart()
      cartId = cart.id
      headers.set('Set-Cookie', setCartCookie(cartId))
    }
    try {
      await addToCart(cartId, variantId, quantity, sellingPlanId)
    } catch {
      // Cart may be expired — create a fresh one and retry once
      try {
        const freshCart = await createCart()
        cartId = freshCart.id
        headers.set('Set-Cookie', setCartCookie(cartId))
        await addToCart(cartId, variantId, quantity, sellingPlanId)
      } catch {
        if (noJsRedirect) return seeOther(headers)
        return Response.json({ ok: false, error: 'Could not add item' }, { status: 400, headers })
      }
    }
    // Write attribution cookies (_fbp/_fbc/_ga_cid/_utm_*/_ref_code) as cart
    // attributes so they flow to order.note_attributes for the order webhook.
    await applyAttributionAttrs(cartId, request)
    // AddToCart CAPI, awaited (Vercel drops post-response work). Null for a
    // crawler or the checkout probe, which also suppresses the browser pixel.
    const addToCartEventId = await fireCapiEvent(request, 'AddToCart', {
      contentIds: [productId],
      value:      price * quantity,
      numItems:   quantity,
    })
    // Klaviyo Added to Cart (abandoned-cart trigger), fire-and-forget like CAPI.
    // Needs a known profile + marketing consent, so anonymous carts send nothing.
    const cartIdForEvent = cartId
    void (async () => {
      try {
        if (!getMarketingConsent(request)) return
        const token = await getCustomerToken(request)
        if (token?.tokenType !== 'storefront') return
        const profile = await getCustomerProfile(token.token).catch(() => null)
        if (!profile?.email) return
        // Flow-template props (product name, URL, header art) so the cart
        // abandonment emails can open on the exact product. Null-safe.
        const flowHandle = await handleFromProductId(productId).catch(() => null)
        const flowProps = flowHandle ? await flowEventProps(flowHandle) : null
        await trackAddedToCart(profile.email, { variantId, price, quantity, cartId: cartIdForEvent }, flowProps ? { ...flowProps } : {})
      } catch { /* analytics never breaks the cart */ }
    })()
    if (noJsRedirect) return seeOther(headers)
    return Response.json({ ok: true, addToCartEventId }, { headers })
  }

  if (intent === 'addMany') {
    // Form fields: variantId_0, quantity_0, variantId_1, quantity_1, …
    const lines: { variantId: string; quantity: number }[] = []
    for (let i = 0; i < 25; i++) {
      const variantId = form.get(`variantId_${i}`) as string | null
      if (!variantId) break
      const quantity = parseInt((form.get(`quantity_${i}`) as string) ?? '1', 10)
      lines.push({ variantId, quantity: Math.max(1, quantity) })
    }
    if (lines.length === 0) return { ok: false, error: 'No items to add' }
    const headers = new Headers()
    if (!cartId) {
      const cart = await createCart()
      cartId = cart.id
      headers.set('Set-Cookie', setCartCookie(cartId))
    }
    try {
      await addLinesToCart(cartId, lines)
    } catch {
      try {
        const freshCart = await createCart()
        cartId = freshCart.id
        headers.set('Set-Cookie', setCartCookie(cartId))
        await addLinesToCart(cartId, lines)
      } catch {
        return Response.json({ ok: false, error: 'Could not add items' }, { status: 400, headers })
      }
    }
    // Optional: tag the cart with a custom attribute so a pre-configured
    // Shopify Automatic Discount rule can target it (e.g. pair_bundle=live).
    const cartTag = (form.get('cartTag') as string | null)?.trim()
    // Write attribution cookies as cart attributes alongside any cartTag so
    // they reach order.note_attributes for the order webhook.
    if (cartId) {
      await applyAttributionAttrs(cartId, request, cartTag ? [{ key: cartTag, value: 'live' }] : [])
    }
    // AddToCart CAPI, awaited; null for a crawler or the checkout probe.
    const totalValue = lines.reduce((sum, l) => {
      const p = parseFloat((form.get(`price_${lines.indexOf(l)}`) as string) ?? '0')
      return sum + p * l.quantity
    }, 0)
    const allProductIds = lines.map((_, i) => (form.get(`productId_${i}`) as string | null) ?? '').filter(Boolean)
    const addToCartEventId = await fireCapiEvent(request, 'AddToCart', {
      contentIds: allProductIds.length > 0 ? allProductIds : lines.map((_, i) => String(i)),
      value:      totalValue,
      numItems:   lines.length,
    })
    return Response.json({ ok: true, added: lines.length, addToCartEventId }, { headers })
  }

  if (intent === 'add-bundle') {
    const bundleHandle = form.get('bundleHandle') as string
    if (!bundleHandle) return { ok: false, error: 'Missing bundleHandle' }
    const bundle = await getBundleByHandle(bundleHandle)
    if (!bundle) return Response.json({ ok: false, error: 'Bundle not found' }, { status: 404 })
    const lines = bundleCartLines(bundle)
    if (lines.length === 0) return Response.json({ ok: false, error: 'Bundle has no buyable components' }, { status: 400 })
    const headers = new Headers()
    if (!cartId) {
      const cart = await createCart()
      cartId = cart.id
      headers.set('Set-Cookie', setCartCookie(cartId))
    }
    try {
      await addLinesToCart(cartId, lines)
    } catch {
      try {
        const freshCart = await createCart()
        cartId = freshCart.id
        headers.set('Set-Cookie', setCartCookie(cartId))
        await addLinesToCart(cartId, lines)
      } catch {
        return Response.json({ ok: false, error: 'Could not add bundle' }, { status: 400, headers })
      }
    }
    // Bundles used to skip attribution entirely, so a bundle purchase arrived
    // at the order webhook with empty note_attributes and no way to credit it.
    await applyAttributionAttrs(cartId, request)
    return Response.json({ ok: true, bundleTag: bundle.bundleTag }, { headers })
  }

  if (!cartId) return { ok: false, error: 'No cart' }

  if (intent === 'remove-item') {
    const lineId = form.get('lineId') as string
    if (lineId) await removeFromCart(cartId, [lineId])
  } else if (intent === 'update-quantity') {
    const lineId  = form.get('lineId') as string
    const qty     = parseInt(form.get('quantity') as string, 10)
    if (lineId) {
      if (qty < 1) {
        await removeFromCart(cartId, [lineId])
      } else {
        await updateCartLine(cartId, lineId, qty)
      }
    }
  }

  // A shopper who landed from an ad with a cart already open never hits an
  // add-to-cart path, so their cart would reach checkout without the creative id.
  // Touching the cart re-stamps it, but only when the cookie carries a
  // utm_content: ordinary carts pay no extra Shopify call.
  if (getStoredUTM(request)?.content) await applyAttributionAttrs(cartId, request)

  return { ok: true }
}
