import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ live: false as boolean | 'throw' }))

vi.mock('@neondatabase/serverless', () => ({ neon: () => async () => [] }))
vi.mock('~/lib/db.server', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) },
}))
vi.mock('~/lib/kv.server', () => ({
  // A warm KV entry, so the build never reaches Neon.
  kvGet: async () => ({
    liveDealDate: null,
    dead: [],
    stale: [],
    candidates: [{ handle: 'wand-a', dial: 'wand', inStock: true }],
    protectedHandles: [],
  }),
  kvSet: async () => {},
}))
vi.mock('~/lib/sanity.server', () => ({
  getBlogPostsForSitemap: async () => [],
  getBlogCategories: async () => [],
  getAllBlogSeries: async () => [],
  getPageList: async () => [],
  getProductHandlesForSitemap: async () => [],
  getComparisonsForSitemap: async () => [],
  getEditoriallyLinkedHandles: async () => [],
}))
vi.mock('~/lib/shopify.server', () => ({
  getProductImagesForSitemap: async () => new Map(),
  getCollectionsForSitemap: async () => [],
  getMainMenu: async () => [],
  getIndexableProductHandles: async () => null,
}))
vi.mock('~/lib/pseo-combos.server', () => ({ getPseoCombosForSitemap: async () => [] }))
vi.mock('~/lib/category-page.server', () => ({ getDropPageUpdatedAt: async () => undefined }))
vi.mock('~/lib/lube-index.server', () => ({
  isLubePickerLive: async () => {
    if (h.live === 'throw') throw new Error('kv down')
    return h.live
  },
}))

import { buildSitemapSegments, clearSitemapMemo } from './sitemap.server'

async function locs(): Promise<string[]> {
  clearSitemapMemo()
  const segments = await buildSitemapSegments()
  return segments.flatMap((s) => s.urls.map((u) => u.loc))
}

beforeEach(() => {
  h.live = false
})

describe('sitemap: lube picker', () => {
  it('lists /lube when the picker is live', async () => {
    h.live = true
    const all = await locs()
    expect(all).toContain('https://xdipx.com/lube')
    expect(all.some((l) => l.includes('/lube?'))).toBe(false)
  })

  it('leaves /lube out before launch', async () => {
    expect(await locs()).not.toContain('https://xdipx.com/lube')
  })

  it('leaves /lube out when the gate read fails', async () => {
    h.live = 'throw'
    const all = await locs()
    expect(all).not.toContain('https://xdipx.com/lube')
    expect(all).toContain('https://xdipx.com/')
  })
})
