/**
 * Signed tokens for in-house email links: unsubscribe, open pixel, click
 * redirect. An HMAC over the payload keeps the links from being forged
 * (nobody can unsubscribe someone else, inflate opens, or turn the click
 * route into an open redirect).
 *
 * Secret: EMAIL_TOKEN_SECRET. There is no fallback secret; with it unset,
 * signing throws and the sender sends nothing.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'

function secret(): string {
  const s = process.env['EMAIL_TOKEN_SECRET']
  if (!s || s.length < 16) throw new Error('EMAIL_TOKEN_SECRET is not set (needs 16+ characters)')
  return s
}

function b64url(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64url')
}

function sign(purpose: string, payload: string): string {
  return createHmac('sha256', secret()).update(`${purpose}:${payload}`).digest('base64url').slice(0, 32)
}

function verify(purpose: string, token: string): string | null {
  const dot = token.lastIndexOf('.')
  if (dot <= 0) return null
  const payload = token.slice(0, dot)
  const sig = token.slice(dot + 1)
  let expected: string
  try {
    expected = sign(purpose, payload)
  } catch {
    return null
  }
  const a = Buffer.from(sig)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null
  try {
    return Buffer.from(payload, 'base64url').toString('utf8')
  } catch {
    return null
  }
}

export interface UnsubscribePayload {
  email: string
  /** The campaign the link came from, for attribution. Optional. */
  campaignKey?: string
}

export function unsubscribeToken(p: UnsubscribePayload): string {
  const payload = b64url(JSON.stringify({ e: p.email, ...(p.campaignKey ? { c: p.campaignKey } : {}) }))
  return `${payload}.${sign('unsub', payload)}`
}

export function readUnsubscribeToken(token: string): UnsubscribePayload | null {
  const raw = verify('unsub', token)
  if (!raw) return null
  try {
    const j = JSON.parse(raw) as { e?: unknown; c?: unknown }
    if (typeof j.e !== 'string' || !j.e.includes('@')) return null
    return { email: j.e, ...(typeof j.c === 'string' ? { campaignKey: j.c } : {}) }
  } catch {
    return null
  }
}

export function openToken(messageId: number): string {
  const payload = b64url(String(messageId))
  return `${payload}.${sign('open', payload)}`
}

export function readOpenToken(token: string): number | null {
  const raw = verify('open', token)
  const n = raw ? Number(raw) : NaN
  return Number.isInteger(n) && n > 0 ? n : null
}

export function clickToken(messageId: number, url: string): string {
  const payload = b64url(JSON.stringify({ m: messageId, u: url }))
  return `${payload}.${sign('click', payload)}`
}

export function readClickToken(token: string): { messageId: number; url: string } | null {
  const raw = verify('click', token)
  if (!raw) return null
  try {
    const j = JSON.parse(raw) as { m?: unknown; u?: unknown }
    if (typeof j.m !== 'number' || typeof j.u !== 'string' || !/^https?:\/\//.test(j.u)) return null
    return { messageId: j.m, url: j.u }
  } catch {
    return null
  }
}
