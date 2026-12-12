import { beforeEach, describe, expect, it } from 'vitest'
import { clickToken, openToken, readClickToken, readOpenToken, readUnsubscribeToken, unsubscribeToken } from './email-tokens.server'

beforeEach(() => {
  process.env['EMAIL_TOKEN_SECRET'] = 'test-secret-0123456789'
})

describe('email tokens', () => {
  it('round-trips each token kind', () => {
    expect(readUnsubscribeToken(unsubscribeToken({ email: 'a@b.co', campaignKey: 'daily-20261212' }))).toEqual({ email: 'a@b.co', campaignKey: 'daily-20261212' })
    expect(readOpenToken(openToken(42))).toBe(42)
    expect(readClickToken(clickToken(7, 'https://xdipx.com/x?y=1'))).toEqual({ messageId: 7, url: 'https://xdipx.com/x?y=1' })
  })

  it('rejects tampered tokens and tokens of another purpose', () => {
    const t = unsubscribeToken({ email: 'a@b.co' })
    const [, sig] = t.split('.')
    const forged = `${Buffer.from(JSON.stringify({ e: 'victim@b.co' })).toString('base64url')}.${sig}`
    expect(readUnsubscribeToken(forged)).toBeNull()
    expect(readOpenToken(clickToken(1, 'https://x.y'))).toBeNull()
    expect(readClickToken('garbage')).toBeNull()
  })

  it('rejects tokens signed with a different secret', () => {
    const t = openToken(5)
    process.env['EMAIL_TOKEN_SECRET'] = 'another-secret-0123456789'
    expect(readOpenToken(t)).toBeNull()
  })

  it('refuses to sign without a secret', () => {
    delete process.env['EMAIL_TOKEN_SECRET']
    expect(() => openToken(1)).toThrow(/EMAIL_TOKEN_SECRET/)
  })
})
