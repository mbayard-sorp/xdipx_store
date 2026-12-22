import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  kv: new Map<string, unknown>(),
  sqlCalls: 0,
  candidatesFail: false,
}))

vi.mock('@neondatabase/serverless', () => ({
  neon: () => async (strings: TemplateStringsArray) => {
    h.sqlCalls++
    const q = strings.join('?')
    if (q.includes("e->>'productTypeDial'")) {
      if (h.candidatesFail) throw new Error('neon down')
      return [{ handle: 'wand-a', dial: 'wand', inventory: 3 }]
    }
    if (q.includes('ANY(')) return [{ url: 'https://xdipx.com/products/gone', coverage_state: 'Not found (404)', last_crawl_time: '2026-12-01' }]
    if (q.includes("'Submitted and indexed'")) return [{ url: 'https://xdipx.com/products/indexed-one' }]
    return []
  },
}))
vi.mock('~/lib/db.server', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => { h.sqlCalls++; return [] } }) }) }) },
}))
vi.mock('~/lib/kv.server', () => ({
  kvGet: async (k: string) => h.kv.get(k) ?? null,
  kvSet: async (k: string, v: unknown) => { h.kv.set(k, JSON.parse(JSON.stringify(v))) },
}))
vi.mock('~/lib/sanity.server', () => ({
  getBlogPostsForSitemap: vi.fn(), getBlogCategories: vi.fn(), getAllBlogSeries: vi.fn(), getPageList: vi.fn(),
  getProductHandlesForSitemap: vi.fn(), getComparisonsForSitemap: vi.fn(),
  getEditoriallyLinkedHandles: async () => ['emma-pick'],
}))
vi.mock('~/lib/shopify.server', () => ({
  getProductImagesForSitemap: vi.fn(), getCollectionsForSitemap: vi.fn(), getMainMenu: vi.fn(), getIndexableProductHandles: vi.fn(),
}))
vi.mock('~/lib/pseo-combos.server', () => ({ getPseoCombosForSitemap: vi.fn() }))
vi.mock('~/lib/category-page.server', () => ({ getDropPageUpdatedAt: vi.fn() }))
vi.mock('~/lib/lube-index.server', () => ({ isLubePickerLive: vi.fn() }))

import { getSitemapNeonInputs } from './sitemap.server'

beforeEach(() => {
  h.kv.clear()
  h.sqlCalls = 0
  h.candidatesFail = false
})

describe('getSitemapNeonInputs', () => {
  it('reads Neon once, then serves later builds from KV', async () => {
    const first = await getSitemapNeonInputs()
    expect(first.candidates).toEqual([{ handle: 'wand-a', dial: 'wand', inStock: true }])
    expect(first.protectedHandles).toEqual(expect.arrayContaining(['indexed-one', 'emma-pick']))
    expect(first.dead).toEqual(['https://xdipx.com/products/gone'])
    const callsAfterFirst = h.sqlCalls
    expect(callsAfterFirst).toBeGreaterThan(0)

    const second = await getSitemapNeonInputs()
    expect(second).toEqual(first)
    expect(h.sqlCalls).toBe(callsAfterFirst)
  })

  it('never caches a degraded read', async () => {
    h.candidatesFail = true
    const r = await getSitemapNeonInputs()
    expect(r.candidates).toEqual([])
    expect(h.kv.size).toBe(0)
  })
})
