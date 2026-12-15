import { beforeEach, describe, expect, it, vi } from 'vitest'

const settings = new Map<string, string>()
vi.mock('./db.server', () => ({ db: {} }))
vi.mock('./feed-processor.server', () => ({ getPipelineSetting: vi.fn(async (k: string) => settings.get(k) ?? null) }))

import { advanceFlows, flowCampaignKey, flowIdleTtlSeconds, flowForList, notifyBackInStock, startFlow, waitlistListId } from './email-flows.server'

beforeEach(() => settings.clear())

describe('gates', () => {
  it('starts nothing while the master valve is off, even with the flow switch on', async () => {
    settings.set('email_flow_cart_abandonment_enabled', 'true')
    expect(await startFlow('cart-abandonment', { email: 'a@b.co', triggerKey: 'cart:1' })).toEqual({ started: false, reason: 'valve-off' })
  })

  it('starts nothing while the flow switch is off', async () => {
    settings.set('email_inhouse_send_enabled', 'true')
    expect(await startFlow('cart-abandonment', { email: 'a@b.co', triggerKey: 'cart:1' })).toEqual({ started: false, reason: 'flow-off' })
    expect(await notifyBackInStock('wand', {})).toBeNull()
  })

  it('advances nothing while the master valve is off', async () => {
    expect((await advanceFlows()).skipped).toBe('valve-off')
  })
})

describe('routing', () => {
  it('maps signup lists to their welcome flows', () => {
    const env = { KLAVIYO_LIST_ID_PAID_LEADS: 'UHiJc9', KLAVIYO_LIST_ID_DAILY_DEAL: 'Daily1' } as unknown as NodeJS.ProcessEnv
    expect(flowForList('UHiJc9', env)).toBe('paid-leads-welcome')
    expect(flowForList('Daily1', env)).toBe('email-list-welcome')
    expect(flowForList('TVq6Jz', env, ['TVq6Jz'])).toBe('exit-offer')
    expect(flowForList('other', env)).toBeNull()
    expect(flowForList('', {} as NodeJS.ProcessEnv)).toBeNull()
  })

  it('keys messages per run and waitlists per product', () => {
    expect(flowCampaignKey('post-purchase', 'post-3d', 12)).toBe('flow:post-purchase:post-3d:12')
    expect(waitlistListId('the-compass-wand')).toBe('waitlist:the-compass-wand')
  })
})

describe('flowIdleTtlSeconds', () => {
  const now = new Date('2026-12-15T12:00:00Z')
  it('keeps the full idle window when no flow run is active', () => {
    expect(flowIdleTtlSeconds(null, now, 3600)).toBe(3600)
  })
  it('ends the idle window when the next step is due', () => {
    expect(flowIdleTtlSeconds('2026-12-15T12:20:00Z', now, 3600)).toBe(1200)
    expect(flowIdleTtlSeconds('2026-12-16T12:00:00Z', now, 3600)).toBe(3600)
  })
  it('does not idle at all when a step is due within one cron tick', () => {
    expect(flowIdleTtlSeconds('2026-12-15T12:03:00Z', now, 3600)).toBeNull()
    expect(flowIdleTtlSeconds('2026-12-15T11:00:00Z', now, 3600)).toBeNull()
  })
})
