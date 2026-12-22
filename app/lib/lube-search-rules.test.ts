import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ live: false as boolean | 'throw' }))

vi.mock('~/lib/sanity.server', () => ({
  getBlogCategories: async () => [],
  getBlogPostsForSitemap: async () => [],
  getPageList: async () => [],
  getProductHandlesForSitemap: async () => [],
  getComparisonList: async () => [],
}))
vi.mock('~/lib/shopify.server', () => ({
  getCollectionsForSitemap: async () => [],
  getLiveDealHandle: async () => null,
}))
vi.mock('~/lib/lube-index.server', () => ({
  isLubePickerLive: async () => {
    if (h.live === 'throw') throw new Error('kv down')
    return h.live
  },
}))

import { loader as robotsLoader } from '~/routes/[robots.txt]'
import { loader as llmsLoader } from '~/routes/[llms.txt]'

async function llms(): Promise<string> {
  const res = await llmsLoader()
  return res.text()
}

beforeEach(() => {
  h.live = false
})

describe('robots.txt: lube picker', () => {
  it('disallows answered states in every user-agent block, never /lube itself', async () => {
    const body = await (await robotsLoader()).text()
    const agents = body.split('\n').filter((l) => l.startsWith('User-agent:')).length
    const lubeRules = body.split('\n').filter((l) => l === 'Disallow: /lube?')
    expect(agents).toBeGreaterThan(1)
    expect(lubeRules).toHaveLength(agents)
    expect(body).not.toMatch(/^Disallow: \/lube$/m)
  })
})

describe('llms.txt: lube picker', () => {
  it('lists /lube and /lube.md when live', async () => {
    h.live = true
    const body = await llms()
    expect(body).toContain('(https://xdipx.com/lube):')
    expect(body).toContain('(https://xdipx.com/lube.md)')
  })

  it('lists neither before launch', async () => {
    expect(await llms()).not.toContain('https://xdipx.com/lube')
  })

  it('lists neither when the gate read fails', async () => {
    h.live = 'throw'
    const body = await llms()
    expect(body).not.toContain('https://xdipx.com/lube')
    expect(body).toContain('## Primary pages')
  })
})
