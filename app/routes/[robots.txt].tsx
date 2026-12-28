// Note: /search is intentionally crawl-allowed — the page emits
// `<meta name="robots" content="noindex, follow">`. Disallowing it in
// robots.txt would prevent Google from fetching the page and seeing the
// noindex directive, leaving any historically-indexed /search?q=… URLs
// stuck in SERPs as "URL blocked" stubs. Crawl + noindex is the
// recommended pattern for site-search results.

// Shared by every user-agent block below. Keep it that way: a rule added to
// one block and not the others silently applies to some crawlers only.
//
// /__manifest is React Router's route-discovery endpoint. It returns JSON
// route metadata with nothing indexable in it, and it was taking 24.42% of
// this site's crawl requests (GSC crawl stats, 2026-05-10..2026-07-29). The
// client no longer calls it (routeDiscovery is `initial` in
// react-router.config.ts), but the server still answers it and Googlebot
// still has ~1,767 of these URLs queued, so it needs the robots.txt rule too.
//
// NEVER block something a public page requests while it loads. Googlebot
// renders the page and obeys robots.txt for those requests too: a blocked
// fetcher.load fails, React Router sends the failure to the error boundary,
// and Google indexes "Something went sideways" in place of the page. That made
// product pages read as duplicates of the homepage (found 2026-12-28). So the
// load-time endpoints are allowed back out of /api/ (longest rule wins), and
// there is no /*.data rule, because fetchers request /<path>.data.
const DISALLOW = [
  'Allow: /api/cart',
  'Allow: /api/session',
  'Allow: /api/emma-',
  'Allow: /api/discovery',
  'Disallow: /admin',
  'Disallow: /account',
  'Disallow: /api/',
  'Disallow: /cron/',
  'Disallow: /mcp/',
  'Disallow: /__manifest',
  // Answered lube picker states are noindex and canonical to /lube; this stops the crawl spend too.
  'Disallow: /lube?',
]

const GENERIC_BLOCKS = ['User-agent: *', 'Allow: /', ...DISALLOW, '']

const AI_CRAWLERS = [
  'GPTBot',
  'ChatGPT-User',
  'OAI-SearchBot',
  'ClaudeBot',
  'Claude-Web',
  'anthropic-ai',
  'PerplexityBot',
  'Perplexity-User',
  'Google-Extended',
  'Applebot-Extended',
  'CCBot',
  'Bytespider',
  'Amazonbot',
  'MistralAI-User',
  'cohere-ai',
  'FacebookBot',
  'Meta-ExternalAgent',
  'Meta-ExternalFetcher',
]

export async function loader() {
  const aiBlocks = AI_CRAWLERS.flatMap(ua => [
    `User-agent: ${ua}`,
    'Allow: /',
    ...DISALLOW,
    '',
  ])

  const body = [
    ...GENERIC_BLOCKS,
    ...aiBlocks,
    'Sitemap: https://xdipx.com/sitemap.xml',
  ].join('\n')

  return new Response(body, {
    headers: {
      'Content-Type': 'text/plain',
      'Cache-Control': 'public, max-age=86400',
    },
  })
}
