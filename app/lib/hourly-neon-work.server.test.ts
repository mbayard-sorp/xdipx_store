import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  marker: false,
  rows: vi.fn(async () => 3), klaviyo: vi.fn(async () => false), flow: vi.fn(async () => false),
  sitemap: vi.fn(async () => {}), rules: vi.fn(async () => {}), pairs: vi.fn(async () => ({})), votes: vi.fn(async () => ({})),
}))
vi.mock('./kv.server', () => ({
  kvSetNX: async () => { if (h.marker) return false; h.marker = true; return true },
  kvDel: async () => { h.marker = false },
}))
vi.mock('./token-log.server', () => ({ fileParkedTokenRows: h.rows }))
vi.mock('./klaviyo-retire.server', () => ({ refreshKlaviyoRetired: h.klaviyo }))
vi.mock('./email-flows.server', () => ({ refreshFlowSwitch: h.flow }))
vi.mock('./sitemap.server', () => ({ refreshSitemapNeonInputs: h.sitemap }))
vi.mock('./discovery-rules.server', () => ({ refreshDiscoveryRulesCache: h.rules }))
vi.mock('./recommendations.server', () => ({ refreshCopurchaseIndex: h.pairs }))
vi.mock('./dial-votes.server', () => ({ refreshProductVoteIndex: h.votes }))

import { runHourlyNeonWork } from './hourly-neon-work.server'

beforeEach(() => { h.marker = false; vi.clearAllMocks(); vi.spyOn(console, 'warn').mockImplementation(() => {}) })

describe('runHourlyNeonWork', () => {
  it('re-reads the switches every hour but the caches only when the marker has gone', async () => {
    expect(await runHourlyNeonWork()).toEqual({ tokenRowsFiled: 3, cachesRefreshed: 4, failed: [] })
    expect(await runHourlyNeonWork()).toEqual({ tokenRowsFiled: 3, cachesRefreshed: 0, failed: [] })
    expect(h.klaviyo).toHaveBeenCalledTimes(2)
    expect(h.sitemap).toHaveBeenCalledTimes(1)
  })

  it('finishes the rest and retries next hour when one cache fails', async () => {
    h.sitemap.mockRejectedValueOnce(new Error('degraded'))
    expect(await runHourlyNeonWork()).toMatchObject({ cachesRefreshed: 3, failed: ['sitemap inputs'] })
    expect(await runHourlyNeonWork()).toMatchObject({ cachesRefreshed: 4, failed: [] })
  })

  it('still refreshes the caches when the spend rows cannot be filed', async () => {
    h.rows.mockRejectedValueOnce(new Error('neon down'))
    expect(await runHourlyNeonWork()).toEqual({ tokenRowsFiled: 0, cachesRefreshed: 4, failed: ['token rows'] })
  })
})
