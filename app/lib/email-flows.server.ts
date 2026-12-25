/**
 * In-house email flows, phase 2: the engine. Flow definitions live in
 * email-flows.ts; sending is the phase 1 queue (email-sender.server.ts).
 *
 *   startFlow     a trigger (signup, add to cart, order, restock, review due)
 *                 opens a run, one per person per trigger.
 *   exitOnOrder   a placed order ends the runs whose flow says so, and cancels
 *                 anything of theirs still queued.
 *   advanceFlows  /cron/email-queue, before draining: each due run renders its
 *                 step into email_messages and moves on, or ends.
 *
 * Nothing starts or sends unless both the master valve
 * (`email_inhouse_send_enabled`) and the flow's own switch
 * (`email_flow_<id>_enabled`) are on. Marketing flows only ever reach a
 * subscribed, unsuppressed contact, checked when the run starts and again
 * before every step; a flow never creates consent. Transactional flows
 * (review requests) skip the consent check but still honor every
 * suppression, unsubscribes included.
 */
import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from './db.server'
import { emailContacts, emailFlowRuns, emailListMembers, emailMessages, emailSuppressions, pipelineSettings } from '../../db/schema'
import { getPipelineSetting } from './feed-processor.server'
import { kvGetMemo, kvSet, primeKvMemo } from './kv.server'
import {
  FLOWS,
  FLOW_IDS,
  SMART_SENDING_HOURS,
  STALE_AFTER_HOURS,
  flowValveKey,
  isFlowId,
  nextStepAt,
  type FlowContent,
  type FlowDef,
  type FlowId,
} from './email-flows'
import { inhouseSendEnabled, normalizeEmail } from './email-sender.server'

export async function flowEnabled(id: FlowId): Promise<boolean> {
  return (await getPipelineSetting(flowValveKey(id))) === 'true'
}

const FLOW_SWITCH_L1_SECONDS = 60
const FLOW_SWITCH_KV_SECONDS = 24 * 3600
const flowSwitchKey = (id: FlowId) => `email:flow-switch:${id}`

/** Records a switch position, so a flip from /admin/email reaches every instance within a minute. */
export async function rememberFlowSwitch(id: FlowId, on: boolean): Promise<void> {
  // Stored as text: a bare `false` is easy to mistake for a missing key.
  const value = on ? 'on' : 'off'
  await kvSet(flowSwitchKey(id), value, FLOW_SWITCH_KV_SECONDS)
  primeKvMemo(flowSwitchKey(id), value)
}

/** Re-reads the switch from Neon into KV. Throws when the read fails, so an outage is never stored as "off". */
export async function refreshFlowSwitch(id: FlowId): Promise<boolean> {
  const [row] = await db
    .select({ value: pipelineSettings.value })
    .from(pipelineSettings)
    .where(eq(pipelineSettings.key, flowValveKey(id)))
    .limit(1)
  const on = row?.value === 'true'
  await rememberFlowSwitch(id, on)
  return on
}

/**
 * flowEnabled from KV, for a caller that only wants to know whether to bother.
 * The restock webhook asks on every crossing, at about :15 past, and a Neon
 * read there woke the compute just to hear "off". Sending still goes through
 * the uncached gates in notifyBackInStock. A failed read is not cached: it must
 * not switch restock emails off for a day.
 */
export async function flowEnabledCached(id: FlowId): Promise<boolean> {
  const hit = await kvGetMemo<string>(flowSwitchKey(id), FLOW_SWITCH_L1_SECONDS)
  if (hit === 'on' || hit === 'off') return hit === 'on'
  try {
    return await refreshFlowSwitch(id)
  } catch (err) {
    console.error('[email-flows] flow switch read failed:', id, err)
    return false
  }
}

/** List id → the flow its signups start. Klaviyo list ids, as phase 1 imported them. */
export function flowForList(listId: string, env: NodeJS.ProcessEnv = process.env, exitOfferLists: readonly string[] = []): FlowId | null {
  if (exitOfferLists.includes(listId)) return 'exit-offer'
  if (env['KLAVIYO_LIST_ID_PAID_LEADS'] && listId === env['KLAVIYO_LIST_ID_PAID_LEADS']) return 'paid-leads-welcome'
  if (env['KLAVIYO_LIST_ID_DAILY_DEAL'] && listId === env['KLAVIYO_LIST_ID_DAILY_DEAL']) return 'email-list-welcome'
  return null
}

export function waitlistListId(handle: string): string {
  return `waitlist:${handle}`
}

async function isSuppressed(email: string): Promise<boolean> {
  const [row] = await db.select({ email: emailSuppressions.email }).from(emailSuppressions).where(eq(emailSuppressions.email, email)).limit(1)
  return !!row
}

async function contactFor(email: string): Promise<{ id: number; consent: string } | null> {
  const [row] = await db
    .select({ id: emailContacts.id, consent: emailContacts.consentStatus })
    .from(emailContacts)
    .where(eq(emailContacts.email, email))
    .limit(1)
  return row ?? null
}

// ─── Start / exit ───────────────────────────────────────────────────────────

export type StartResult = { started: true; runId: number } | { started: false; reason: string }

export async function startFlow(
  id: FlowId,
  input: {
    email: string
    triggerKey: string
    event?: Record<string, unknown>
    /** Written onto the contact for `person.X` (the paid-leads interest, for one). */
    properties?: Record<string, string>
    now?: Date
  },
): Promise<StartResult> {
  if (!(await inhouseSendEnabled())) return { started: false, reason: 'valve-off' }
  if (!(await flowEnabled(id))) return { started: false, reason: 'flow-off' }
  const def = FLOWS[id]
  const email = normalizeEmail(input.email)
  if (!email.includes('@')) return { started: false, reason: 'bad-email' }
  if (await isSuppressed(email)) return { started: false, reason: 'suppressed' }

  const contact = await contactFor(email)
  if (def.kind === 'marketing' && contact?.consent !== 'subscribed') return { started: false, reason: 'no-consent' }
  if (contact && input.properties && Object.keys(input.properties).length) {
    await db
      .update(emailContacts)
      .set({ properties: sql`${emailContacts.properties} || ${JSON.stringify(input.properties)}::jsonb`, updatedAt: new Date() })
      .where(eq(emailContacts.id, contact.id))
  }

  const now = input.now ?? new Date()
  const first = def.steps[0]
  if (!first) return { started: false, reason: 'no-steps' }
  const [row] = await db
    .insert(emailFlowRuns)
    .values({
      flow: id,
      email,
      contactId: contact?.id ?? null,
      triggerKey: input.triggerKey,
      event: input.event ?? {},
      nextAt: new Date(now.getTime() + first.delayHours * 3_600_000),
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: emailFlowRuns.id })
  if (!row) return { started: false, reason: 'duplicate' }
  await wakeEmailQueue()
  return { started: true, runId: row.id }
}

/** Klaviyo's "has not placed an order" filter, applied the moment the order lands. */
export async function exitOnOrder(rawEmail: string): Promise<number> {
  const email = normalizeEmail(rawEmail)
  const flows = FLOW_IDS.filter((f) => FLOWS[f].exitOnOrder)
  const exited = await db
    .update(emailFlowRuns)
    .set({ status: 'exited', exitReason: 'ordered', updatedAt: new Date() })
    .where(and(eq(emailFlowRuns.email, email), eq(emailFlowRuns.status, 'active'), inArray(emailFlowRuns.flow, [...flows])))
    .returning({ id: emailFlowRuns.id })
  if (exited.length) {
    await db
      .update(emailMessages)
      .set({ status: 'skipped', error: 'flow exited: ordered' })
      .where(and(inArray(emailMessages.flowRunId, exited.map((r) => r.id)), eq(emailMessages.status, 'queued')))
  }
  return exited.length
}

// ─── Trigger helpers (called from klaviyo.server.ts and server/cron.ts) ────

/** Fans a restock out to everyone on that product's waitlist, then clears the list: one notice per signup. */
export async function notifyBackInStock(handle: string, event: Record<string, unknown>, now: Date = new Date()): Promise<{ started: number; skipped: number } | null> {
  if (!(await inhouseSendEnabled()) || !(await flowEnabled('back-in-stock'))) return null
  const listId = waitlistListId(handle)
  const members = await db
    .select({ id: emailContacts.id, email: emailContacts.email })
    .from(emailListMembers)
    .innerJoin(emailContacts, eq(emailContacts.id, emailListMembers.contactId))
    .where(eq(emailListMembers.listId, listId))
  let started = 0
  for (const m of members) {
    const r = await startFlow('back-in-stock', { email: m.email, triggerKey: `restock:${handle}:${now.toISOString().slice(0, 10)}`, event, now })
    if (r.started) started++
  }
  if (members.length) {
    await db.delete(emailListMembers).where(and(eq(emailListMembers.listId, listId), inArray(emailListMembers.contactId, members.map((m) => m.id))))
  }
  return { started, skipped: members.length - started }
}

/** Event properties for a review email: the product (name, page, header art) plus the invite link. */
export async function reviewEvent(invite: { shopifyProductId: string; inviteToken: string; reviewerName: string }): Promise<Record<string, unknown>> {
  let product: Record<string, unknown> = {}
  try {
    const { flowEventProps, handleFromProductId } = await import('./klaviyo-flows.server')
    const handle = await handleFromProductId(invite.shopifyProductId)
    const props = handle ? await flowEventProps(handle) : null
    if (props) product = { ...props }
  } catch {
    /* the email reads "your pick" without a product name */
  }
  return {
    ...product,
    ReviewURL: `https://xdipx.com/api/reviews/invite/${invite.inviteToken}`,
    ReviewerName: invite.reviewerName,
  }
}

// ─── Advance (cron) ─────────────────────────────────────────────────────────

export interface AdvanceResult {
  skipped?: string
  claimed: number
  queued: number
  smartSkipped: number
  completed: number
  exited: Record<string, number>
  /** When the earliest still-active run comes due, so the cron's idle skip never outlasts it. */
  nextDueAt?: string | null
}

/**
 * How long /cron/email-queue may skip the database once the send queue is
 * empty. Flow steps come due on their own clock while the queue sits empty,
 * so the idle window ends at the next due step. Null means do not skip at all:
 * a step is due within one cron tick.
 */
export function flowIdleTtlSeconds(nextDueAt: string | null | undefined, now: Date, capSeconds: number): number | null {
  if (!nextDueAt) return capSeconds
  const secs = Math.floor((new Date(nextDueAt).getTime() - now.getTime()) / 1000)
  if (!Number.isFinite(secs)) return capSeconds
  if (secs < 300) return null
  return Math.min(secs, capSeconds)
}

/** Clears the email queue's idle flag so the cron advances a run that was just started. */
async function wakeEmailQueue(): Promise<void> {
  try {
    const { kvDel, KV_KEYS } = await import('./kv.server')
    await kvDel(KV_KEYS.emailQueueIdle)
  } catch (err) {
    console.error('[email-flows] could not clear the queue idle flag', err)
  }
}

interface DueRun {
  id: number
  flow: string
  email: string
  contact_id: number | null
  event: Record<string, unknown> | null
  step: number
  created_at: string | Date
  due_at: string | Date
}

/** The campaign_key of one flow email. Unique per run, so a later run of the same flow is a new message. */
export function flowCampaignKey(flow: FlowId, stepKey: string, runId: number): string {
  return `flow:${flow}:${stepKey}:${runId}`
}

export async function advanceFlows(opts: { now?: Date; limit?: number } = {}): Promise<AdvanceResult> {
  const result: AdvanceResult = { claimed: 0, queued: 0, smartSkipped: 0, completed: 0, exited: {} }
  if (!(await inhouseSendEnabled())) return { ...result, skipped: 'valve-off' }
  const now = opts.now ?? new Date()
  const limit = opts.limit ?? 500

  // Lease each due run for 10 minutes so an overlapping cron cannot take it too.
  const res = await db.execute(sql`
    with due as (
      select id, next_at from email_flow_runs
      where status = 'active' and next_at <= ${now.toISOString()}::timestamptz
      order by next_at limit ${limit} for update skip locked
    )
    update email_flow_runs r set next_at = ${now.toISOString()}::timestamptz + interval '10 minutes', updated_at = now()
    from due where r.id = due.id
    returning r.id, r.flow, r.email, r.contact_id, r.event, r.step, r.created_at, due.next_at as due_at`)
  const runs = ((res as unknown as { rows?: DueRun[] }).rows ?? []) as DueRun[]
  result.claimed = runs.length

  const enabled = new Map<FlowId, boolean>()
  const exit = async (run: DueRun, reason: string) => {
    await db.update(emailFlowRuns).set({ status: 'exited', exitReason: reason, updatedAt: new Date() }).where(eq(emailFlowRuns.id, run.id))
    result.exited[reason] = (result.exited[reason] ?? 0) + 1
  }

  for (const run of runs) {
    if (!isFlowId(run.flow)) {
      await exit(run, 'unknown-flow')
      continue
    }
    const def = FLOWS[run.flow]
    if (!enabled.has(def.id)) enabled.set(def.id, await flowEnabled(def.id))
    if (!enabled.get(def.id)) {
      await exit(run, 'flow-off')
      continue
    }
    if (now.getTime() - new Date(run.due_at).getTime() > STALE_AFTER_HOURS * 3_600_000) {
      await exit(run, 'stale')
      continue
    }
    const step = def.steps[run.step]
    if (!step) {
      await db.update(emailFlowRuns).set({ status: 'completed', updatedAt: new Date() }).where(eq(emailFlowRuns.id, run.id))
      result.completed++
      continue
    }
    if (await isSuppressed(run.email)) {
      await exit(run, 'suppressed')
      continue
    }
    const contact = await contactFor(run.email)
    if (def.kind === 'marketing' && contact?.consent !== 'subscribed') {
      await exit(run, 'no-consent')
      continue
    }

    if (step.smartSending && (await sentRecently(run.email, now))) {
      result.smartSkipped++
    } else {
      await queueStep(def, step.key, step.content(), run, contact?.id ?? run.contact_id)
      result.queued++
    }

    const next = nextStepAt(def, run.step, new Date(run.created_at))
    if (next) {
      await db.update(emailFlowRuns).set({ step: run.step + 1, nextAt: next, updatedAt: new Date() }).where(eq(emailFlowRuns.id, run.id))
    } else {
      await db.update(emailFlowRuns).set({ status: 'completed', step: run.step + 1, updatedAt: new Date() }).where(eq(emailFlowRuns.id, run.id))
      result.completed++
    }
  }
  const next = await db.execute(sql`select min(next_at) as next_at from email_flow_runs where status = 'active'`)
  const nextAt = ((next as unknown as { rows?: { next_at: string | Date | null }[] }).rows ?? [])[0]?.next_at ?? null
  result.nextDueAt = nextAt ? new Date(nextAt).toISOString() : null
  return result
}

/** Smart sending: any marketing email (campaign or marketing flow) sent to this address in the window. */
async function sentRecently(email: string, now: Date): Promise<boolean> {
  const since = new Date(now.getTime() - SMART_SENDING_HOURS * 3_600_000)
  const res = await db.execute(sql`
    select 1 from email_messages
    where email = ${email} and status = 'sent' and sent_at > ${since.toISOString()}::timestamptz
      and (flow_key is null or flow_key not like 'review-%')
    limit 1`)
  return ((res as unknown as { rows?: unknown[] }).rows ?? []).length > 0
}

async function queueStep(def: FlowDef, stepKey: string, content: FlowContent, run: DueRun, contactId: number | null): Promise<void> {
  await db
    .insert(emailMessages)
    .values({
      campaignKey: flowCampaignKey(def.id, stepKey, run.id),
      contactId,
      email: run.email,
      flowKey: `${def.id}/${stepKey}`,
      flowRunId: run.id,
      content: { ...content, event: run.event ?? {} },
    })
    .onConflictDoNothing()
}

// ─── Admin ──────────────────────────────────────────────────────────────────

export interface FlowStepStats {
  flowKey: string
  sent: number
  queued: number
  failed: number
  skipped: number
  opensUnique: number
  clicksUnique: number
  bounced: number
  complaints: number
}

export interface FlowAdminRow {
  id: FlowId
  name: string
  kind: 'marketing' | 'transactional'
  trigger: string
  klaviyoFlowId: string | null
  enabled: boolean
  active: number
  steps: FlowStepStats[]
}

/** Every flow with its switch, live runs and last-30-day delivery per step. */
export async function flowAdminData(): Promise<FlowAdminRow[]> {
  const active = await db.execute(sql`
    select flow, count(*)::int as n from email_flow_runs where status = 'active' group by flow`)
  const activeBy = new Map<string, number>()
  for (const r of ((active as unknown as { rows?: Record<string, unknown>[] }).rows ?? [])) activeBy.set(String(r['flow']), Number(r['n']))

  const stats = await db.execute(sql`
    select flow_key,
      count(*) filter (where status = 'sent')::int as sent,
      count(*) filter (where status in ('queued','sending'))::int as queued,
      count(*) filter (where status = 'failed')::int as failed,
      count(*) filter (where status = 'skipped')::int as skipped,
      count(first_opened_at)::int as opens_unique,
      count(first_clicked_at)::int as clicks_unique,
      count(bounced_at)::int as bounced,
      count(complained_at)::int as complaints
    from email_messages
    where flow_key is not null and queued_at > now() - interval '30 days'
    group by flow_key`)
  const statsBy = new Map<string, FlowStepStats>()
  for (const r of ((stats as unknown as { rows?: Record<string, unknown>[] }).rows ?? [])) {
    statsBy.set(String(r['flow_key']), {
      flowKey: String(r['flow_key']),
      sent: Number(r['sent']),
      queued: Number(r['queued']),
      failed: Number(r['failed']),
      skipped: Number(r['skipped']),
      opensUnique: Number(r['opens_unique']),
      clicksUnique: Number(r['clicks_unique']),
      bounced: Number(r['bounced']),
      complaints: Number(r['complaints']),
    })
  }

  const rows: FlowAdminRow[] = []
  for (const id of FLOW_IDS) {
    const def = FLOWS[id]
    rows.push({
      id,
      name: def.name,
      kind: def.kind,
      trigger: def.trigger,
      klaviyoFlowId: def.klaviyoFlowId,
      enabled: await flowEnabled(id),
      active: activeBy.get(id) ?? 0,
      steps: def.steps.map((s) => {
        const key = `${id}/${s.key}`
        return statsBy.get(key) ?? { flowKey: key, sent: 0, queued: 0, failed: 0, skipped: 0, opensUnique: 0, clicksUnique: 0, bounced: 0, complaints: 0 }
      }),
    })
  }
  return rows
}
