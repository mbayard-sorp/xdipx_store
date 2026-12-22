/**
 * `/lube`: the lube picker ("Find your lube").
 *
 * Design: docs/store-team/lube-picker-design.md. The loader computes the
 * whole result on the server from whitelisted query parameters (no
 * useEffect data fetching, no useFetcher for results), so every answer is a
 * plain link and the page works with JavaScript off. Zero Neon queries on
 * render: the index comes from memo or KV, the copy from Sanity behind a KV
 * cache (lube-page.server.ts).
 *
 * SEO (section 12): canonical is always https://xdipx.com/lube. Every
 * answered state, and the fallback state, is `noindex, follow`. Structured
 * data is WebPage and BreadcrumbList only.
 */
import type { HeadersFunction, LoaderFunctionArgs, MetaFunction } from 'react-router'
import { useLoaderData } from 'react-router'
import { loadLubePage } from '~/lib/lube-page.server'
import { buildSocialMeta } from '~/lib/social-meta'
import { robotsContent } from '~/lib/seo'
import { LUBE_COPY_DEFAULTS } from '~/lib/lube-lines'
import { LubePickerPage } from '~/components/lube/LubePickerPage'
import { LUBE_CANONICAL } from '~/components/lube/lube-ui'

export const headers: HeadersFunction = () => ({
  'Cache-Control': 'public, max-age=0, s-maxage=60, stale-while-revalidate=300',
  'Vercel-CDN-Cache-Control': 'public, s-maxage=60, stale-while-revalidate=600',
})

export async function loader({ request }: LoaderFunctionArgs) {
  return loadLubePage(new URL(request.url))
}

export const meta: MetaFunction<typeof loader> = ({ data }) => {
  const title = data?.copy.title ?? LUBE_COPY_DEFAULTS.title
  const description = data?.copy.metaDescription ?? ''
  const noindex = data ? data.noindex : true
  return [
    { title },
    ...(description ? [{ name: 'description', content: description }] : []),
    ...(noindex ? [{ name: 'robots', content: robotsContent({ index: false, follow: true }) }] : []),
    { tagName: 'link', rel: 'canonical', href: LUBE_CANONICAL },
    { tagName: 'link', rel: 'alternate', type: 'text/markdown', href: 'https://xdipx.com/lube.md' },
    ...buildSocialMeta({ title, description, url: LUBE_CANONICAL, image: null, type: 'website' }),
  ]
}

export default function LubeRoute() {
  const data = useLoaderData<typeof loader>()
  return <LubePickerPage data={data} />
}
