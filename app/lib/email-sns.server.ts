/**
 * Amazon SNS message verification and SES feedback handling for in-house
 * email. SES publishes bounces and complaints to an SNS topic; SNS POSTs
 * them to /api/webhooks/ses.
 *
 * Verification has two halves, both required:
 *   1. The signature checks against the signing certificate, fetched only
 *      from an https://sns.<region>.amazonaws.com/*.pem URL.
 *   2. TopicArn must equal EMAIL_SNS_TOPIC_ARN. Any AWS account can create
 *      a topic and send correctly signed messages, so a valid signature on
 *      its own proves nothing about who sent it.
 */
import { createVerify } from 'node:crypto'
import { eq } from 'drizzle-orm'

export interface SnsMessage {
  Type: string
  MessageId: string
  TopicArn: string
  Message: string
  Timestamp: string
  Signature: string
  SignatureVersion: string
  SigningCertURL: string
  Subject?: string
  SubscribeURL?: string
  Token?: string
}

const SNS_HOST_RE = /^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/

export function isTrustedSnsUrl(raw: string | undefined, pathSuffix?: string): boolean {
  if (!raw) return false
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' && SNS_HOST_RE.test(u.hostname) && (!pathSuffix || u.pathname.endsWith(pathSuffix))
  } catch {
    return false
  }
}

/** The canonical string SNS signs, per message type. */
export function snsStringToSign(m: SnsMessage): string {
  const keys =
    m.Type === 'Notification'
      ? ['Message', 'MessageId', ...(m.Subject !== undefined ? ['Subject'] : []), 'Timestamp', 'TopicArn', 'Type']
      : ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type']
  return keys.map((k) => `${k}\n${(m as unknown as Record<string, string>)[k] ?? ''}\n`).join('')
}

const certCache = new Map<string, string>()

export async function verifySnsMessage(
  m: SnsMessage,
  opts: { expectedTopicArn: string | undefined; fetchImpl?: typeof fetch },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!opts.expectedTopicArn) return { ok: false, reason: 'EMAIL_SNS_TOPIC_ARN is not set' }
  if (m.TopicArn !== opts.expectedTopicArn) return { ok: false, reason: 'unexpected TopicArn' }
  if (!isTrustedSnsUrl(m.SigningCertURL, '.pem')) return { ok: false, reason: 'untrusted SigningCertURL' }
  const algo = m.SignatureVersion === '2' ? 'RSA-SHA256' : m.SignatureVersion === '1' ? 'RSA-SHA1' : null
  if (!algo) return { ok: false, reason: `unsupported SignatureVersion ${m.SignatureVersion}` }

  let cert = certCache.get(m.SigningCertURL)
  if (!cert) {
    const res = await (opts.fetchImpl ?? fetch)(m.SigningCertURL)
    if (!res.ok) return { ok: false, reason: `cert fetch ${res.status}` }
    cert = await res.text()
    certCache.set(m.SigningCertURL, cert)
  }
  const v = createVerify(algo)
  v.update(snsStringToSign(m), 'utf8')
  return v.verify(cert, m.Signature, 'base64') ? { ok: true } : { ok: false, reason: 'bad signature' }
}

// ─── SES feedback ───────────────────────────────────────────────────────────

interface SesFeedback {
  notificationType?: string
  eventType?: string
  mail?: { messageId?: string }
  bounce?: { bounceType?: string; bounceSubType?: string; bouncedRecipients?: { emailAddress?: string; diagnosticCode?: string }[] }
  complaint?: { complainedRecipients?: { emailAddress?: string }[]; complaintFeedbackType?: string }
}

export interface FeedbackAction {
  email: string
  reason: 'bounce' | 'complaint'
  detail: string
  providerMessageId: string | null
}

/**
 * Turns one SES notification into the suppressions it calls for. Only a
 * permanent bounce suppresses; a transient one (full mailbox, greylisting)
 * is SES's to retry. Every complaint suppresses.
 */
export function feedbackActions(raw: string): FeedbackAction[] {
  let f: SesFeedback
  try {
    f = JSON.parse(raw) as SesFeedback
  } catch {
    return []
  }
  const type = f.notificationType ?? f.eventType
  const providerMessageId = f.mail?.messageId ?? null
  if (type === 'Bounce' && f.bounce?.bounceType === 'Permanent') {
    return (f.bounce.bouncedRecipients ?? [])
      .filter((r) => r.emailAddress)
      .map((r) => ({
        email: r.emailAddress as string,
        reason: 'bounce' as const,
        detail: `${f.bounce?.bounceSubType ?? 'Permanent'}${r.diagnosticCode ? `: ${r.diagnosticCode.slice(0, 200)}` : ''}`,
        providerMessageId,
      }))
  }
  if (type === 'Complaint') {
    return (f.complaint?.complainedRecipients ?? [])
      .filter((r) => r.emailAddress)
      .map((r) => ({ email: r.emailAddress as string, reason: 'complaint' as const, detail: f.complaint?.complaintFeedbackType ?? 'complaint', providerMessageId }))
  }
  return []
}

export async function applyFeedback(actions: readonly FeedbackAction[]): Promise<void> {
  if (!actions.length) return
  const { db } = await import('./db.server')
  const { emailMessages } = await import('../../db/schema')
  const { suppressEmail } = await import('./email-sender.server')
  for (const a of actions) {
    await suppressEmail(a.email, a.reason, a.detail)
    if (a.providerMessageId) {
      await db
        .update(emailMessages)
        .set(a.reason === 'bounce' ? { bouncedAt: new Date() } : { complainedAt: new Date() })
        .where(eq(emailMessages.providerMessageId, a.providerMessageId))
    }
  }
}
