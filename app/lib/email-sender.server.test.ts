import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./db.server', () => ({ db: {} }))
vi.mock('./feed-processor.server', () => ({ getPipelineSetting: vi.fn(async () => null) }))
const kvSet = vi.fn(async () => {})
vi.mock('./kv.server', () => ({ kvSet: (...a: unknown[]) => kvSet(...(a as [])), kvDel: vi.fn(async () => {}), KV_KEYS: { emailQueueIdle: 'email:queue:idle' } }))

import { drainQueue, parseProviderMessageId, personalize, renderCampaign, senderConfig } from './email-sender.server'
import { readClickToken, readUnsubscribeToken } from './email-tokens.server'
import type { EmailSection } from './email-daily.server'

const sections: EmailSection[] = [
  { kind: 'hero', headline: 'Right where you left it.', cta: 'Show me', product: { handle: 'the-compass-wand', name: 'The Compass Wand', imageUrl: 'https://cdn.shopify.com/hero.jpg' } },
  { kind: 'yourAddOns' },
  { kind: 'emmaNote', note: 'Start slow. There is no schedule here.' },
]
const send = { sendDate: '2026-12-12', subject: 'Test send', hypothesis: null, previewText: 'Peek inside', blocks: sections as unknown as Record<string, unknown>[] }
const cfg = { appUrl: 'https://xdipx.com', address: '1 Main St, Phoenix AZ 85001', configurationSet: 'xdipx-marketing' }

beforeEach(() => {
  process.env['EMAIL_TOKEN_SECRET'] = 'test-secret-0123456789'
})

describe('personalize', () => {
  it('renders the real daily email with no Klaviyo tags left, a working unsubscribe, and one-click headers', () => {
    const base = renderCampaign(send)
    expect(base).not.toBeNull()
    const m = personalize(base!, { id: 9, email: 'reader@x.co', campaignKey: 'daily-20261212', properties: { xdipx_addon_1_handle: 'slow-hands', xdipx_addon_1_title: 'Slow Hands', xdipx_addon_1_url: 'https://xdipx.com/products/slow-hands', xdipx_addon_1_image: 'https://cdn.shopify.com/s.jpg', xdipx_addon_1_why: 'Pairs well', xdipx_addons_kind: 'generic' } }, cfg)

    expect(m.html).not.toMatch(/\{%|\{\{/)
    expect(m.text).not.toMatch(/\{%|\{\{/)
    expect(m.html).toContain('1 Main St, Phoenix AZ 85001')
    expect(m.html).toContain('Pairs well with it')
    expect(m.html).toContain('Peek inside')

    const unsubUrl = /<(https:\/\/xdipx\.com\/email\/unsubscribe\?t=[^>]+)>/.exec(m.headers['List-Unsubscribe'] ?? '')?.[1]
    expect(unsubUrl).toBeDefined()
    expect(readUnsubscribeToken(new URL(unsubUrl!).searchParams.get('t')!)).toEqual({ email: 'reader@x.co', campaignKey: 'daily-20261212' })
    expect(m.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click')
    expect(m.headers['X-SES-CONFIGURATION-SET']).toBe('xdipx-marketing')
    // The unsubscribe link in the body stays direct, never through click tracking.
    expect(m.html).toContain(`href="${unsubUrl!.replace(/&/g, '&amp;')}"`)

    const tracked = [...m.html.matchAll(/href="https:\/\/xdipx\.com\/email\/c\/([^"]+)"/g)].map((x) => readClickToken(x[1]!))
    expect(tracked.length).toBeGreaterThan(0)
    expect(tracked.every((t) => t?.messageId === 9)).toBe(true)
    expect(m.html).toMatch(/\/email\/o\/[^"]+\.gif/)
  })

  it('returns null for a row with no stored blocks', () => {
    expect(renderCampaign({ ...send, blocks: null })).toBeNull()
  })
})

describe('config + provider id', () => {
  it('names every missing env var', () => {
    const r = senderConfig({ EMAIL_SMTP_HOST: 'h' } as NodeJS.ProcessEnv)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.missing).toEqual(['EMAIL_SMTP_USER', 'EMAIL_SMTP_PASS', 'EMAIL_MARKETING_FROM', 'EMAIL_PHYSICAL_ADDRESS', 'EMAIL_TOKEN_SECRET'])
  })

  it('defaults to the SES sandbox rate', () => {
    const r = senderConfig({ EMAIL_SMTP_HOST: 'h', EMAIL_SMTP_USER: 'u', EMAIL_SMTP_PASS: 'p', EMAIL_MARKETING_FROM: 'f', EMAIL_PHYSICAL_ADDRESS: 'a', EMAIL_TOKEN_SECRET: 's' } as NodeJS.ProcessEnv)
    expect(r.ok && r.config.ratePerSec).toBe(1)
    expect(r.ok && r.config.port).toBe(587)
  })

  it('reads the SES message id from the SMTP reply', () => {
    expect(parseProviderMessageId('250 Ok 0100018c-abc-000000')).toBe('0100018c-abc-000000')
    expect(parseProviderMessageId(undefined)).toBeNull()
  })
})

describe('drainQueue negative cache', () => {
  it('marks the queue idle when the valve is off, so the cron stops waking Neon', async () => {
    kvSet.mockClear()
    const r = await drainQueue()
    expect(r.skipped).toBe('valve-off')
    expect(kvSet).toHaveBeenCalledWith('email:queue:idle', expect.any(Number), 3600)
  })
})
