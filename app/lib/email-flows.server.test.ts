import { beforeEach, describe, expect, it, vi } from 'vitest'

const settings = new Map<string, string>()
vi.mock('./db.server', () => ({ db: {} }))
vi.mock('./feed-processor.server', () => ({ getPipelineSetting: vi.fn(async (k: string) => settings.get(k) ?? null) }))

import { advanceFlows, flowCampaignKey, flowForList, notifyBackInStock, startFlow, waitlistListId } from './email-flows.server'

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
