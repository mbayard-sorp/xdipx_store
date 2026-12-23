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

describe('renderFlowMessage', () => {
  it('renders a flow email per reader: product in the subject, preview, unsubscribe, tracked links', async () => {
    const { renderFlowMessage } = await import('./email-sender.server')
    const { FLOWS } = await import('./email-flows')
    const content = FLOWS['cart-abandonment'].steps[0]!.content()
    const m = renderFlowMessage(
      content,
      {
        id: 41,
        email: 'reader@x.co',
        campaignKey: 'flow:cart-abandonment:cart-1h:7',
        properties: {},
        event: { ProductName: 'The Compass Wand', ProductURL: 'https://xdipx.com/products/the-compass-wand', ProductType: 'wand', HeaderImageURL: 'https://cdn.shopify.com/h.jpg' },
        firstName: null,
      },
      cfg,
    )
    expect(m.subject).toBe('The Compass Wand is in your cart')
    expect(m.html).toContain('Exactly where you left it.')
    expect(m.html).toContain('A wand is the sure thing')
    expect(m.html).toContain('https://cdn.shopify.com/h.jpg')
    expect(m.html).not.toMatch(/\{%|\{\{/)
    expect(m.text).not.toMatch(/\{%|\{\{/)
    expect(m.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click')
    const tracked = /href="(https:\/\/xdipx\.com\/email\/c\/[^"]+)"/.exec(m.html)?.[1]
    expect(tracked).toBeDefined()
    const click = readClickToken(tracked!.split('/email/c/')[1]!.replace(/&amp;/g, '&'))
    expect(click?.messageId).toBe(41)
    expect(click?.url).toContain('utm_source=xdipx')
  })

  it('refuses a flow email whose subject renders empty', async () => {
    const { renderFlowMessage } = await import('./email-sender.server')
    expect(() =>
      renderFlowMessage({ subject: '{{ event.Nothing }}', preview: '', html: '<body></body>', text: '' }, { id: 1, email: 'a@b.co', campaignKey: 'k', properties: {} }, cfg),
    ).toThrow()
  })
})

describe('drainQueue negative cache', () => {
  it('marks the queue idle when the valve is off, so the cron stops waking Neon', async () => {
    kvSet.mockClear()
    vi.useFakeTimers({ now: new Date('2026-12-23T17:05:11Z'), toFake: ['Date'] })
    try {
      const r = await drainQueue()
      expect(r.skipped).toBe('valve-off')
      // 17:05:11 to 18:00:00. A flat hour would outlive the 18:05 tick and drift.
      expect(kvSet).toHaveBeenCalledWith('email:queue:idle', expect.any(Number), 3289)
    } finally {
      vi.useRealTimers()
    }
  })
})
