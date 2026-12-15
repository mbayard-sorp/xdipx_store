import { getProductsByHandles } from './shopify.server'
import { boxOfferForHandle } from './box-offers'
import type { BoxBuilderData } from '~/components/store/BoxBuilder'

/**
 * Builder data for the PDP at `handle`, or null when the product is not part of
 * a box offer. Each flavor read is the cached single-product fetch, so this is
 * KV hits on a warm page. A flavor missing from the Storefront (archived,
 * unpublished) drops out; fewer than two left means no builder.
 */
export async function getBoxBuilderForHandle(handle: string): Promise<BoxBuilderData | null> {
  const offer = boxOfferForHandle(handle)
  if (!offer) return null
  const products = await getProductsByHandles(offer.flavors.map(f => f.handle)).catch(() => [])
  const byHandle = new Map(products.map(p => [p.handle, p]))
  const flavors = offer.flavors.flatMap(f => {
    const p = byHandle.get(f.handle)
    const v = p?.variants[0]
    if (!p || !v) return []
    return [{
      handle: f.handle,
      label: f.label,
      shopifyProductId: p.id,
      variantId: v.id,
      price: parseFloat(v.price),
      image: v.image?.url ?? p.images[0]?.url ?? null,
      available: v.availableForSale,
    }]
  })
  if (flavors.length < 2) return null
  return {
    heading: offer.heading,
    blurb: offer.blurb,
    tiers: offer.tiers,
    maxPerFlavor: offer.maxPerFlavor,
    flavors,
  }
}
