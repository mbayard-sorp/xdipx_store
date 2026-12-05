/**
 * ARCHIVED (410). Internal endpoint for the former Fly.io IVR service to fetch today's live deal.
 * Guarded by a shared secret header; never exposed to end users.
 */
import type { LoaderFunctionArgs } from 'react-router'
import { getDailyDeal } from '~/lib/shopify.server'
import { verifyInternalSecret } from '~/lib/env.server'

// The Fly.io IVR bridge is archived (ivr/ is kept for reference only), so nothing
// legitimate calls this route any more. Flip to false only if the bridge is revived.
const BRIDGE_ARCHIVED = true

function gone(): Response {
  return new Response('gone', { status: 410 })
}

export async function loader({ request }: LoaderFunctionArgs) {
  if (BRIDGE_ARCHIVED) return gone()
  if (!verifyInternalSecret(request.headers.get('x-internal-secret'), 'INTERNAL_API_SECRET')) {
    return new Response('forbidden', { status: 403 })
  }

  const deal = await getDailyDeal()
  if (!deal) {
    return Response.json({ deal: null })
  }

  // Return a slim shape — the IVR only needs what Claude will say aloud.
  const origin = new URL(request.url).origin
  return Response.json({
    deal: {
      title: deal.seoTitle,
      tagline: deal.tagline,
      brand: deal.brand,
      category: deal.category,
      dealPrice: deal.dealPrice,
      msrp: deal.msrp,
      mapPrice: deal.mapPrice,
      savingsPct: deal.msrp > 0 ? Math.round(((deal.msrp - deal.dealPrice) / deal.msrp) * 100) : 0,
      inStock: deal.qty > 0,
      url: `${origin}/products/${deal.handle}`,
    },
  })
}
