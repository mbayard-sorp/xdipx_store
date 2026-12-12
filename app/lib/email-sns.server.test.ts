import { createSign, generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { feedbackActions, isTrustedSnsUrl, snsStringToSign, verifySnsMessage, type SnsMessage } from './email-sns.server'

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
const TOPIC = 'arn:aws:sns:us-east-1:123:ses-feedback'
const CERT = 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-abc.pem'

function signed(m: Omit<SnsMessage, 'Signature'>): SnsMessage {
  const s = createSign('RSA-SHA256')
  s.update(snsStringToSign(m as SnsMessage))
  return { ...m, Signature: s.sign(privateKey, 'base64') } as SnsMessage
}

const fetchCert = (async () => new Response(pem)) as unknown as typeof fetch

const base = { Type: 'Notification', MessageId: 'm1', TopicArn: TOPIC, Message: '{}', Timestamp: '2026-12-12T00:00:00Z', SignatureVersion: '2', SigningCertURL: CERT }

describe('verifySnsMessage', () => {
  it('accepts a correctly signed message from the expected topic', async () => {
    expect(await verifySnsMessage(signed(base), { expectedTopicArn: TOPIC, fetchImpl: fetchCert })).toEqual({ ok: true })
  })

  it('rejects a tampered message, a foreign topic, an untrusted cert host, and a missing topic setting', async () => {
    const good = signed(base)
    expect((await verifySnsMessage({ ...good, Message: '{"x":1}' }, { expectedTopicArn: TOPIC, fetchImpl: fetchCert })).ok).toBe(false)
    expect((await verifySnsMessage(signed({ ...base, TopicArn: 'arn:aws:sns:us-east-1:999:evil' }), { expectedTopicArn: TOPIC, fetchImpl: fetchCert })).ok).toBe(false)
    expect((await verifySnsMessage(signed({ ...base, SigningCertURL: 'https://evil.example.com/x.pem' }), { expectedTopicArn: TOPIC, fetchImpl: fetchCert })).ok).toBe(false)
    expect((await verifySnsMessage(good, { expectedTopicArn: undefined, fetchImpl: fetchCert })).ok).toBe(false)
  })

  it('only trusts https sns.<region>.amazonaws.com urls', () => {
    expect(isTrustedSnsUrl(CERT, '.pem')).toBe(true)
    expect(isTrustedSnsUrl('http://sns.us-east-1.amazonaws.com/a.pem', '.pem')).toBe(false)
    expect(isTrustedSnsUrl('https://sns.us-east-1.amazonaws.com.evil.com/a.pem', '.pem')).toBe(false)
  })
})

describe('feedbackActions', () => {
  it('suppresses permanent bounces and complaints, ignores transient bounces and deliveries', () => {
    const permanent = JSON.stringify({ notificationType: 'Bounce', mail: { messageId: 'ses-1' }, bounce: { bounceType: 'Permanent', bounceSubType: 'General', bouncedRecipients: [{ emailAddress: 'gone@x.co' }] } })
    expect(feedbackActions(permanent)).toEqual([{ email: 'gone@x.co', reason: 'bounce', detail: 'General', providerMessageId: 'ses-1' }])
    const complaint = JSON.stringify({ eventType: 'Complaint', mail: { messageId: 'ses-2' }, complaint: { complainedRecipients: [{ emailAddress: 'mad@x.co' }], complaintFeedbackType: 'abuse' } })
    expect(feedbackActions(complaint)).toEqual([{ email: 'mad@x.co', reason: 'complaint', detail: 'abuse', providerMessageId: 'ses-2' }])
    expect(feedbackActions(JSON.stringify({ notificationType: 'Bounce', bounce: { bounceType: 'Transient', bouncedRecipients: [{ emailAddress: 'full@x.co' }] } }))).toEqual([])
    expect(feedbackActions(JSON.stringify({ notificationType: 'Delivery' }))).toEqual([])
    expect(feedbackActions('not json')).toEqual([])
  })
})
