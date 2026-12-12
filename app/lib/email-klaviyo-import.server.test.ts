import { describe, expect, it } from 'vitest'
import { classifyConsent, fetchKlaviyoListConsent } from './email-klaviyo-import.server'

describe('classifyConsent', () => {
  it('trusts only can_receive_email_marketing for consent', () => {
    expect(classifyConsent({ subscriptions: { email: { marketing: { consent: 'SUBSCRIBED', can_receive_email_marketing: true } } } }).consent).toBe('subscribed')
    expect(classifyConsent({ subscriptions: { email: { marketing: { consent: 'UNSUBSCRIBED', can_receive_email_marketing: false } } } }).consent).toBe('unsubscribed')
    expect(classifyConsent({ subscriptions: { email: { marketing: { consent: 'NEVER_SUBSCRIBED' } } } }).consent).toBe('unsubscribed')
    expect(classifyConsent({}).consent).toBe('unsubscribed')
  })

  it('marks hard bounces and complaints suppressed', () => {
    const r = classifyConsent({ subscriptions: { email: { marketing: { can_receive_email_marketing: false, suppression: [{ reason: 'HARD_BOUNCE' }] } } } })
    expect(r).toEqual({ consent: 'suppressed', suppressionReasons: ['HARD_BOUNCE'] })
  })
})

describe('fetchKlaviyoListConsent', () => {
  it('follows pagination and skips profiles with no email', async () => {
    const pages = [
      { data: [{ id: 'p1', attributes: { email: 'a@x.co', subscriptions: { email: { marketing: { can_receive_email_marketing: true } } } } }, { id: 'p0', attributes: {} }], links: { next: 'https://a.klaviyo.com/api/next' } },
      { data: [{ id: 'p2', attributes: { email: 'b@x.co', first_name: 'B' } }], links: { next: null } },
    ]
    const urls: string[] = []
    const fetchImpl = (async (url: string) => {
      urls.push(url)
      return new Response(JSON.stringify(pages.shift()))
    }) as unknown as typeof fetch
    const out = await fetchKlaviyoListConsent('L1', fetchImpl, 'key')
    expect(out.map((p) => [p.email, p.consent])).toEqual([['a@x.co', 'subscribed'], ['b@x.co', 'unsubscribed']])
    expect(urls[0]).toContain('/lists/L1/profiles/?additional-fields[profile]=subscriptions')
    expect(urls[1]).toBe('https://a.klaviyo.com/api/next')
  })
})
