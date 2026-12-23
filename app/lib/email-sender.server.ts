/**
 * In-house email sender, phase 1: the daily promo campaigns (owner direction
 * 2026-12-12, replacing Klaviyo as the sender to stay off its paid tier).
 *
 * Flow:
 *   1. The daily program drafts and the owner approves exactly as before
 *      (email-daily-draft.server.ts, /admin/email).
 *   2. The owner clicks "Send with xdipx mail" on an approved row. That calls
 *      `enqueueCampaign`, which writes one `email_messages` row per subscribed,
 *      unsuppressed member of the audience list. Owner-attended only: no
 *      routine or cron path reaches enqueue, matching the rule that sending a
 *      campaign is never unattended.
 *   3. `/cron/email-queue` drains the queue through SMTP (Amazon SES by
 *      default, any SMTP relay works), rendering each recipient's copy with
 *      their own unsubscribe link and the one-click List-Unsubscribe headers
 *      Gmail and Yahoo require from bulk senders.
 *   4. Bounces and complaints arrive through SNS (api.webhooks.ses.tsx) and
 *      suppress the address for good.
 *
 * Valve: `email_inhouse_send_enabled`, default OFF (a missing row reads as
 * off). With it off, enqueue refuses and the drain sends nothing.
 *
 * Env (all required to send; `senderConfig()` names what is missing):
 *   EMAIL_SMTP_HOST, EMAIL_SMTP_PORT (default 587), EMAIL_SMTP_USER,
 *   EMAIL_SMTP_PASS, EMAIL_MARKETING_FROM ("xdipx <hello@mail.xdipx.com>"),
 *   EMAIL_PHYSICAL_ADDRESS (CAN-SPAM postal address), EMAIL_TOKEN_SECRET.
 * Optional: EMAIL_REPLY_TO (default hello@xdipx.com), EMAIL_SES_CONFIGURATION_SET,
 *   EMAIL_SEND_RATE_PER_SEC (default 1, the SES sandbox rate),
 *   EMAIL_SEND_BATCH (default 200), APP_URL.
 */
import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from './db.server'
import { emailContacts, emailListMembers, emailMessages, emailSends, emailSuppressions } from '../../db/schema'
import { getPipelineSetting } from './feed-processor.server'
import { kvDel, kvSet, KV_KEYS } from './kv.server'
import { secondsUntilNextHour } from './neon-quiet'
import { assembleDailyEmail, type EmailSection } from './email-daily.server'
import { addTracking, hasUnrenderedTags, injectPreheader, renderTemplate } from './email-template'
import { clickToken, openToken, unsubscribeToken } from './email-tokens.server'
import { FLOWS, SAMPLE_FLOW_EVENT, type FlowContent, type FlowId } from './email-flows'

export const INHOUSE_SEND_VALVE = 'email_inhouse_send_enabled'

const MAX_ATTEMPTS = 3
/** A row claimed this long ago and still `sending` belonged to a run that died; requeue it. */
const STALE_CLAIM_MINUTES = 15
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

// ─── Config ─────────────────────────────────────────────────────────────────

export interface SenderConfig {
  host: string
  port: number
  user: string
  pass: string
  from: string
  replyTo: string
  address: string
  configurationSet: string | null
  ratePerSec: number
  batch: number
  appUrl: string
}

export function senderConfig(env: NodeJS.ProcessEnv = process.env): { ok: true; config: SenderConfig } | { ok: false; missing: string[] } {
  const required = ['EMAIL_SMTP_HOST', 'EMAIL_SMTP_USER', 'EMAIL_SMTP_PASS', 'EMAIL_MARKETING_FROM', 'EMAIL_PHYSICAL_ADDRESS', 'EMAIL_TOKEN_SECRET'] as const
  const missing = required.filter((k) => !env[k])
  if (missing.length) return { ok: false, missing }
  const num = (v: string | undefined, d: number) => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? n : d
  }
  return {
    ok: true,
    config: {
      host: env['EMAIL_SMTP_HOST'] as string,
      port: num(env['EMAIL_SMTP_PORT'], 587),
      user: env['EMAIL_SMTP_USER'] as string,
      pass: env['EMAIL_SMTP_PASS'] as string,
      from: env['EMAIL_MARKETING_FROM'] as string,
      replyTo: env['EMAIL_REPLY_TO'] ?? 'hello@xdipx.com',
      address: env['EMAIL_PHYSICAL_ADDRESS'] as string,
      configurationSet: env['EMAIL_SES_CONFIGURATION_SET'] ?? null,
      ratePerSec: num(env['EMAIL_SEND_RATE_PER_SEC'], 1),
      batch: num(env['EMAIL_SEND_BATCH'], 200),
      appUrl: (env['APP_URL'] ?? 'https://xdipx.com').replace(/\/$/, ''),
    },
  }
}

export async function inhouseSendEnabled(): Promise<boolean> {
  return (await getPipelineSetting(INHOUSE_SEND_VALVE)) === 'true'
}

// ─── Contacts and suppression ───────────────────────────────────────────────

/**
 * Adds or refreshes a subscribed contact and its list memberships. Never
 * re-subscribes an address that unsubscribed or is suppressed: a fresh signup
 * form submit is the only thing that should, and that path passes
 * `resubscribe: true`.
 */
export async function upsertContact(input: {
  email: string
  firstName?: string | null
  source: string
  listIds?: readonly string[]
  klaviyoProfileId?: string | null
  resubscribe?: boolean
}): Promise<number> {
  const email = normalizeEmail(input.email)
  const now = new Date()
  const [row] = await db
    .insert(emailContacts)
    .values({
      email,
      firstName: input.firstName ?? null,
      consentStatus: 'subscribed',
      consentSource: input.source,
      consentedAt: now,
      klaviyoProfileId: input.klaviyoProfileId ?? null,
    })
    .onConflictDoUpdate({
      target: emailContacts.email,
      set: {
        updatedAt: now,
        ...(input.firstName ? { firstName: input.firstName } : {}),
        ...(input.klaviyoProfileId ? { klaviyoProfileId: input.klaviyoProfileId } : {}),
        ...(input.resubscribe
          ? { consentStatus: 'subscribed', consentSource: input.source, consentedAt: now, unsubscribedAt: null }
          : {}),
      },
    })
    .returning({ id: emailContacts.id })
  if (!row) throw new Error(`could not upsert email contact ${email}`)
  if (input.resubscribe) {
    // An explicit re-signup lifts an unsubscribe, never a bounce or complaint.
    await db.delete(emailSuppressions).where(and(eq(emailSuppressions.email, email), eq(emailSuppressions.reason, 'unsubscribe')))
  }
  for (const listId of input.listIds ?? []) {
    await db.insert(emailListMembers).values({ listId, contactId: row.id }).onConflictDoNothing()
  }
  return row.id
}

/** Drops one list membership. Consent stays as it is: leaving the waitlist is not unsubscribing. */
export async function removeFromList(listId: string, rawEmail: string): Promise<void> {
  const email = normalizeEmail(rawEmail)
  const [c] = await db.select({ id: emailContacts.id }).from(emailContacts).where(eq(emailContacts.email, email)).limit(1)
  if (c) await db.delete(emailListMembers).where(and(eq(emailListMembers.listId, listId), eq(emailListMembers.contactId, c.id)))
}

export type SuppressionReason = 'unsubscribe' | 'bounce' | 'complaint' | 'manual'

/** Suppresses an address and marks its contact unsubscribed. Idempotent; the first reason wins. */
export async function suppressEmail(rawEmail: string, reason: SuppressionReason, detail?: string): Promise<void> {
  const email = normalizeEmail(rawEmail)
  await db.insert(emailSuppressions).values({ email, reason, detail: detail ?? null }).onConflictDoNothing()
  await db
    .update(emailContacts)
    .set({ consentStatus: 'unsubscribed', unsubscribedAt: new Date(), updatedAt: new Date() })
    .where(eq(emailContacts.email, email))
  // Anything still waiting for this address is cancelled, not sent.
  await db
    .update(emailMessages)
    .set({ status: 'skipped', error: `suppressed: ${reason}` })
    .where(and(eq(emailMessages.email, email), eq(emailMessages.status, 'queued')))
}

/**
 * Pulls the audience list's consent from Klaviyo and suppresses anyone who
 * unsubscribed there (a footer click in a Klaviyo flow email, for example).
 * While both systems run side by side this is what keeps an unsubscribe in
 * one from being ignored by the other. Best effort: with no Klaviyo key it
 * returns null and enqueue relies on our own suppression list.
 */
export async function syncKlaviyoUnsubscribes(listId: string): Promise<{ checked: number; suppressed: number } | null> {
  if (!process.env['KLAVIYO_API_KEY']) return null
  const { fetchKlaviyoListConsent } = await import('./email-klaviyo-import.server')
  const profiles = await fetchKlaviyoListConsent(listId)
  let suppressed = 0
  for (const p of profiles) {
    if (p.consent !== 'subscribed') {
      await suppressEmail(p.email, p.consent === 'suppressed' ? 'bounce' : 'unsubscribe', 'klaviyo')
      suppressed++
    }
  }
  return { checked: profiles.length, suppressed }
}

// ─── Enqueue (owner-attended) ───────────────────────────────────────────────

export type EnqueueResult =
  | { ok: true; queued: number; alreadyQueued: number; suppressed: number; klaviyoSync: { checked: number; suppressed: number } | null }
  | { ok: false; error: string }

/** Queues one approved `email_sends` row to every subscribed, unsuppressed member of its audience. */
export async function enqueueCampaign(sendId: number): Promise<EnqueueResult> {
  if (!(await inhouseSendEnabled())) return { ok: false, error: `${INHOUSE_SEND_VALVE} is off` }
  const cfg = senderConfig()
  if (!cfg.ok) return { ok: false, error: `missing env: ${cfg.missing.join(', ')}` }

  const [send] = await db.select().from(emailSends).where(eq(emailSends.id, sendId)).limit(1)
  if (!send) return { ok: false, error: `email_sends row ${sendId} not found` }
  if (send.reviewStatus !== 'approved') return { ok: false, error: 'approve the email before sending it' }
  if (send.status === 'sent') return { ok: false, error: 'this campaign was already sent' }
  if (!send.audience) return { ok: false, error: 'this row has no audience list' }
  if (!renderCampaign(send)) return { ok: false, error: 'this row has no stored content to send' }

  let klaviyoSync: { checked: number; suppressed: number } | null = null
  try {
    klaviyoSync = await syncKlaviyoUnsubscribes(send.audience)
  } catch (err) {
    // Refuse rather than risk mailing someone who unsubscribed in Klaviyo.
    return { ok: false, error: `could not read Klaviyo unsubscribes: ${err instanceof Error ? err.message : String(err)}` }
  }

  const members = await db
    .select({ id: emailContacts.id, email: emailContacts.email, consent: emailContacts.consentStatus, suppressedReason: emailSuppressions.reason })
    .from(emailListMembers)
    .innerJoin(emailContacts, eq(emailContacts.id, emailListMembers.contactId))
    .leftJoin(emailSuppressions, eq(emailSuppressions.email, emailContacts.email))
    .where(eq(emailListMembers.listId, send.audience))

  const sendable = members.filter((m) => m.consent === 'subscribed' && !m.suppressedReason)
  await refreshAddonProperties(sendable)

  let queued = 0
  for (let i = 0; i < sendable.length; i += 500) {
    const chunk = sendable.slice(i, i + 500)
    const rows = await db
      .insert(emailMessages)
      .values(chunk.map((m) => ({ campaignKey: send.campaignKey, contactId: m.id, email: m.email })))
      .onConflictDoNothing()
      .returning({ id: emailMessages.id })
    queued += rows.length
  }
  // Wake the drain: /cron/email-queue skips Neon while this flag is set.
  if (queued > 0) await kvDel(KV_KEYS.emailQueueIdle)
  return { ok: true, queued, alreadyQueued: sendable.length - queued, suppressed: members.length - sendable.length, klaviyoSync }
}

/**
 * Writes each recipient's add-on slots into `email_contacts.properties`, the
 * job `syncAddonsForAudience` did for Klaviyo profile properties. Best effort:
 * a failure leaves the block empty for that reader, never blocks the send.
 */
async function refreshAddonProperties(contacts: readonly { id: number; email: string }[]): Promise<void> {
  try {
    const { defaultAddonSyncDeps, syncAddonsForAudience } = await import('./email-addons.server')
    await syncAddonsForAudience(
      contacts.map((c) => ({ id: String(c.id), email: c.email })),
      {
        ...defaultAddonSyncDeps(),
        updateProfileProperties: async (email, properties) => {
          await db
            .update(emailContacts)
            .set({ properties: sql`${emailContacts.properties} || ${JSON.stringify(properties)}::jsonb`, updatedAt: new Date() })
            .where(eq(emailContacts.email, normalizeEmail(email)))
        },
      },
    )
  } catch (err) {
    console.error('[email-sender] add-on property refresh failed; sending without personal add-ons', err)
  }
}

// ─── Rendering ──────────────────────────────────────────────────────────────

type SendRow = typeof emailSends.$inferSelect

export function renderCampaign(send: Pick<SendRow, 'sendDate' | 'subject' | 'hypothesis' | 'blocks' | 'previewText'>): { html: string; text: string } | null {
  if (!Array.isArray(send.blocks) || send.blocks.length === 0) return null
  const assembled = assembleDailyEmail({
    date: send.sendDate ?? '1970-01-01',
    sections: send.blocks as EmailSection[],
    subject: send.subject ?? '',
    ...(send.hypothesis ? { hypothesis: send.hypothesis } : {}),
  })
  return { html: injectPreheader(assembled.html, send.previewText), text: assembled.text }
}

export interface RenderedMessage {
  html: string
  text: string
  headers: Record<string, string>
}

export interface PersonalizeTarget {
  id: number
  email: string
  campaignKey: string
  properties: Record<string, string | null>
  /** A flow message's trigger event (`event.X` in its template). */
  event?: Record<string, unknown>
  firstName?: string | null
}

/** One recipient's copy: their unsubscribe link, add-ons, tracked links and List-Unsubscribe headers. */
export function personalize(
  base: { html: string; text: string },
  msg: PersonalizeTarget,
  cfg: Pick<SenderConfig, 'appUrl' | 'address' | 'configurationSet'>,
): RenderedMessage {
  const unsubscribeUrl = `${cfg.appUrl}/email/unsubscribe?t=${unsubscribeToken({ email: msg.email, campaignKey: msg.campaignKey })}`
  const ctx = {
    properties: msg.properties,
    address: cfg.address,
    unsubscribeUrl,
    preferencesUrl: unsubscribeUrl,
    ...(msg.event ? { event: msg.event } : {}),
    ...(msg.firstName !== undefined ? { firstName: msg.firstName } : {}),
  }
  const html = addTracking(renderTemplate(base.html, ctx, { mode: 'html' }), {
    wrap: (url) => `${cfg.appUrl}/email/c/${clickToken(msg.id, url)}`,
    pixelUrl: `${cfg.appUrl}/email/o/${openToken(msg.id)}.gif`,
    skip: [unsubscribeUrl],
  })
  const text = renderTemplate(base.text, ctx, { mode: 'text' })
  if (hasUnrenderedTags(html) || hasUnrenderedTags(text)) {
    throw new Error('rendered email still contains template tags')
  }
  return {
    html,
    text,
    headers: {
      'List-Unsubscribe': `<${unsubscribeUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      'X-Xdipx-Campaign': msg.campaignKey,
      ...(cfg.configurationSet ? { 'X-SES-CONFIGURATION-SET': cfg.configurationSet } : {}),
    },
  }
}

/**
 * A flow message's copy. Flow content carries tags in the subject and preview
 * too (the product name), so those render first; then the body goes through
 * `personalize` like any campaign.
 */
export function renderFlowMessage(
  content: FlowContent,
  msg: PersonalizeTarget,
  cfg: Pick<SenderConfig, 'appUrl' | 'address' | 'configurationSet'>,
): RenderedMessage & { subject: string } {
  const ctx = {
    properties: msg.properties,
    address: cfg.address,
    unsubscribeUrl: '',
    preferencesUrl: '',
    ...(msg.event ? { event: msg.event } : {}),
    ...(msg.firstName !== undefined ? { firstName: msg.firstName } : {}),
  }
  const subject = renderTemplate(content.subject, ctx, { mode: 'text' }).trim()
  const preview = renderTemplate(content.preview, ctx, { mode: 'text' }).trim()
  if (!subject || hasUnrenderedTags(subject) || hasUnrenderedTags(preview)) throw new Error('flow subject or preview did not render')
  return { subject, ...personalize({ html: injectPreheader(content.html, preview), text: content.text }, msg, cfg) }
}

function isFlowContent(v: unknown): v is FlowContent & { event?: Record<string, unknown> } {
  const c = v as Partial<FlowContent> | null
  return !!c && typeof c.subject === 'string' && typeof c.preview === 'string' && typeof c.html === 'string' && typeof c.text === 'string'
}

// ─── Transport ──────────────────────────────────────────────────────────────

export interface MailTransport {
  send(mail: { from: string; replyTo: string; to: string; subject: string; html: string; text: string; headers: Record<string, string> }): Promise<{ providerMessageId: string | null }>
  close(): void
}

/** SES's SMTP reply is "250 Ok <ses-message-id>"; that id is what SNS notifications reference. */
export function parseProviderMessageId(response: string | undefined): string | null {
  const m = /^250\s+Ok\s+(\S+)/i.exec(response ?? '')
  return m ? (m[1] as string) : null
}

async function smtpTransport(cfg: SenderConfig): Promise<MailTransport> {
  // Same lazy-import pattern as owner-alerts.server.ts (ESM Vercel entry).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let nm: any = await import('nodemailer')
  nm = nm?.default ?? nm
  const t = nm.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.port === 465,
    auth: { user: cfg.user, pass: cfg.pass },
    pool: true,
    maxConnections: 1,
  })
  return {
    async send(mail) {
      const info = await t.sendMail(mail)
      return { providerMessageId: parseProviderMessageId(info?.response) ?? info?.messageId ?? null }
    },
    close() {
      t.close()
    },
  }
}

// ─── Test send (owner-attended) ─────────────────────────────────────────────

/** Sends one rendered copy of a campaign to `to`, outside the queue and the ledger. Valve-independent so the owner can check a draft before flipping it. */
export async function sendTestEmail(sendId: number, to: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const cfg = senderConfig()
  if (!cfg.ok) return { ok: false, error: `missing env: ${cfg.missing.join(', ')}` }
  const [send] = await db.select().from(emailSends).where(eq(emailSends.id, sendId)).limit(1)
  if (!send) return { ok: false, error: `email_sends row ${sendId} not found` }
  const base = renderCampaign(send)
  if (!base) return { ok: false, error: 'this row has no stored content to send' }
  const transport = await smtpTransport(cfg.config)
  try {
    // id 0 never matches a real email_messages row, so test opens and clicks record nothing.
    const m = personalize(base, { id: 0, email: to, campaignKey: `test-${send.campaignKey}`, properties: {} }, cfg.config)
    await transport.send({ from: cfg.config.from, replyTo: cfg.config.replyTo, to, subject: `[TEST] ${send.subject ?? ''}`, ...m })
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    transport.close()
  }
}

/** Sends every step of one flow to `to` with a sample event, outside the queue. Valve-independent, like sendTestEmail. */
export async function sendFlowTestEmail(flowId: FlowId, to: string): Promise<{ ok: true; sent: number } | { ok: false; error: string }> {
  const cfg = senderConfig()
  if (!cfg.ok) return { ok: false, error: `missing env: ${cfg.missing.join(', ')}` }
  const def = FLOWS[flowId]
  const transport = await smtpTransport(cfg.config)
  let sent = 0
  try {
    for (const step of def.steps) {
      const m = renderFlowMessage(
        step.content(),
        { id: 0, email: to, campaignKey: `test-flow:${flowId}:${step.key}`, properties: {}, event: SAMPLE_FLOW_EVENT, firstName: 'Sam' },
        cfg.config,
      )
      await transport.send({ from: cfg.config.from, replyTo: cfg.config.replyTo, to, ...m, subject: `[TEST ${def.name}, ${step.key}] ${m.subject}` })
      sent++
    }
    return { ok: true, sent }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    transport.close()
  }
}

// ─── Queue drain (cron) ─────────────────────────────────────────────────────

export interface DrainResult {
  skipped?: string
  claimed: number
  sent: number
  failed: number
  retried: number
  suppressed: number
  completedCampaigns: string[]
}

interface ClaimedRow {
  id: number
  campaign_key: string
  email: string
  attempts: number
  properties: Record<string, string | null> | null
  first_name: string | null
  content: unknown
}

/**
 * Lets the 5-minute cron skip Neon after a drain found the valve off or nothing
 * to claim. enqueueCampaign clears the flag, so a real send starts on the next
 * tick; the TTL only bounds a lost delete or a stale `sending` row left by a
 * run that died (those are reclaimed after STALE_CLAIM_MINUTES).
 *
 * The flag lapses at the next :00, not a flat hour later. A flat hour outlived
 * the tick one hour on by a few seconds, so the re-check slid five minutes
 * later every hour and woke Neon on its own for most of the day.
 */
async function markQueueIdle(): Promise<void> {
  await kvSet(KV_KEYS.emailQueueIdle, Date.now(), secondsUntilNextHour()).catch(() => {})
}

export async function drainQueue(opts: { transport?: MailTransport; sleep?: (ms: number) => Promise<void>; deadlineMs?: number } = {}): Promise<DrainResult> {
  const result: DrainResult = { claimed: 0, sent: 0, failed: 0, retried: 0, suppressed: 0, completedCampaigns: [] }
  if (!(await inhouseSendEnabled())) {
    await markQueueIdle()
    return { ...result, skipped: 'valve-off' }
  }
  const cfgRes = senderConfig()
  if (!cfgRes.ok) return { ...result, skipped: `missing env: ${cfgRes.missing.join(', ')}` }
  const cfg = cfgRes.config
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)))
  const deadline = Date.now() + (opts.deadlineMs ?? 240_000)

  // A run that died mid-batch leaves rows `sending`; hand them back.
  await db.execute(sql`
    update email_messages set status = 'queued'
    where status = 'sending' and claimed_at < now() - (${STALE_CLAIM_MINUTES} || ' minutes')::interval`)

  // Claim atomically so two overlapping runs never send the same row.
  const claimed = await db.execute(sql`
    with picked as (
      select id from email_messages where status = 'queued' order by id limit ${cfg.batch} for update skip locked
    )
    update email_messages m set status = 'sending', claimed_at = now(), attempts = m.attempts + 1
    from picked where m.id = picked.id
    returning m.id, m.campaign_key, m.email, m.attempts, m.content,
      (select c.properties from email_contacts c where c.email = m.email) as properties,
      (select c.first_name from email_contacts c where c.email = m.email) as first_name`)
  const rows = ((claimed as unknown as { rows?: ClaimedRow[] }).rows ?? []) as ClaimedRow[]
  result.claimed = rows.length
  if (!rows.length) {
    await markQueueIdle()
    return result
  }

  const keys = [...new Set(rows.map((r) => r.campaign_key))]
  const sends = await db.select().from(emailSends).where(inArray(emailSends.campaignKey, keys))
  const bases = new Map<string, { send: SendRow; base: { html: string; text: string } | null }>()
  for (const s of sends) bases.set(s.campaignKey, { send: s, base: renderCampaign(s) })

  const suppressedSet = new Set(
    (await db.select({ email: emailSuppressions.email }).from(emailSuppressions).where(inArray(emailSuppressions.email, rows.map((r) => r.email)))).map((r) => r.email),
  )

  const transport = opts.transport ?? (await smtpTransport(cfg))
  const gap = Math.ceil(1000 / cfg.ratePerSec)
  try {
    for (const row of rows) {
      if (Date.now() > deadline) {
        await db.update(emailMessages).set({ status: 'queued', attempts: row.attempts - 1 }).where(eq(emailMessages.id, row.id))
        continue
      }
      if (suppressedSet.has(row.email)) {
        await db.update(emailMessages).set({ status: 'skipped', error: 'suppressed' }).where(eq(emailMessages.id, row.id))
        result.suppressed++
        continue
      }
      const flowContent = isFlowContent(row.content) ? row.content : null
      const entry = flowContent ? null : bases.get(row.campaign_key)
      if (!flowContent && !entry?.base) {
        await db.update(emailMessages).set({ status: 'failed', error: 'campaign content missing' }).where(eq(emailMessages.id, row.id))
        result.failed++
        continue
      }
      const started = Date.now()
      try {
        const target: PersonalizeTarget = { id: row.id, email: row.email, campaignKey: row.campaign_key, properties: row.properties ?? {}, firstName: row.first_name }
        const m = flowContent
          ? renderFlowMessage(flowContent, { ...target, event: flowContent.event ?? {} }, cfg)
          : { subject: entry?.send.subject ?? '', ...personalize(entry?.base as { html: string; text: string }, target, cfg) }
        const { providerMessageId } = await transport.send({
          from: cfg.from,
          replyTo: cfg.replyTo,
          to: row.email,
          ...m,
        })
        await db.update(emailMessages).set({ status: 'sent', sentAt: new Date(), providerMessageId, error: null }).where(eq(emailMessages.id, row.id))
        result.sent++
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err)
        const final = row.attempts >= MAX_ATTEMPTS
        await db.update(emailMessages).set({ status: final ? 'failed' : 'queued', error }).where(eq(emailMessages.id, row.id))
        if (final) result.failed++
        else result.retried++
      }
      const wait = gap - (Date.now() - started)
      if (wait > 0) await sleep(wait)
    }
  } finally {
    if (!opts.transport) transport.close()
  }

  // A campaign with nothing left queued or in flight is done: mark the ledger row sent.
  // Flow messages have no ledger row.
  for (const key of keys.filter((k) => bases.has(k))) {
    const open = await db.execute(sql`select 1 from email_messages where campaign_key = ${key} and status in ('queued', 'sending') limit 1`)
    if (((open as unknown as { rows?: unknown[] }).rows ?? []).length === 0) {
      await db.update(emailSends).set({ status: 'sent', sentAt: new Date() }).where(and(eq(emailSends.campaignKey, key), eq(emailSends.status, 'drafted')))
      result.completedCampaigns.push(key)
    }
  }
  return result
}

// ─── Tracking ───────────────────────────────────────────────────────────────

export async function recordOpen(messageId: number): Promise<void> {
  await db.execute(sql`
    update email_messages set open_count = open_count + 1, first_opened_at = coalesce(first_opened_at, now())
    where id = ${messageId}`)
}

export async function recordClick(messageId: number): Promise<void> {
  // A click proves an open even when images were blocked.
  await db.execute(sql`
    update email_messages set click_count = click_count + 1,
      first_clicked_at = coalesce(first_clicked_at, now()),
      first_opened_at = coalesce(first_opened_at, now())
    where id = ${messageId}`)
}

// ─── Campaign stats (admin + metrics pull) ──────────────────────────────────

export interface CampaignDeliveryStats {
  queued: number
  sent: number
  failed: number
  skipped: number
  opensUnique: number
  clicksUnique: number
  bounced: number
  complaints: number
}

export async function campaignStats(keys: readonly string[]): Promise<Map<string, CampaignDeliveryStats>> {
  const out = new Map<string, CampaignDeliveryStats>()
  if (!keys.length) return out
  const res = await db.execute(sql`
    select campaign_key,
      count(*) filter (where status in ('queued','sending'))::int as queued,
      count(*) filter (where status = 'sent')::int as sent,
      count(*) filter (where status = 'failed')::int as failed,
      count(*) filter (where status = 'skipped')::int as skipped,
      count(first_opened_at)::int as opens_unique,
      count(first_clicked_at)::int as clicks_unique,
      count(bounced_at)::int as bounced,
      count(complained_at)::int as complaints
    from email_messages where campaign_key in (${sql.join(keys.map((k) => sql`${k}`), sql`, `)})
    group by campaign_key`)
  for (const r of ((res as unknown as { rows?: Record<string, unknown>[] }).rows ?? [])) {
    out.set(String(r['campaign_key']), {
      queued: Number(r['queued']),
      sent: Number(r['sent']),
      failed: Number(r['failed']),
      skipped: Number(r['skipped']),
      opensUnique: Number(r['opens_unique']),
      clicksUnique: Number(r['clicks_unique']),
      bounced: Number(r['bounced']),
      complaints: Number(r['complaints']),
    })
  }
  return out
}
