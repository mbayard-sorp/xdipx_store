/**
 * Email preferences on our own tables (in-house email phase 3).
 *
 * /account/preferences and account deletion read and write these instead of
 * Klaviyo. The list ids are the same strings the Klaviyo lists use
 * (KLAVIYO_LIST_ID_DAILY_DEAL, KLAVIYO_LIST_ID_WAITLIST), because phase 1
 * imported and mirrored memberships under those ids.
 *
 * "Subscribed" means all three: the contact is a list member, its consent
 * status is subscribed, and the address is not suppressed. A member who
 * unsubscribed from everything is shown as off, which is what they asked for.
 *
 * Back-in-stock signups live on per-product lists (`waitlist:<handle>`, see
 * email-flows.server.ts), so the waitlist row counts those too and turning
 * it off clears them.
 */
import { and, eq, like, sql } from 'drizzle-orm'
import { db } from './db.server'
import { emailContacts, emailListMembers, emailSuppressions } from '../../db/schema'
import { normalizeEmail, removeFromList, suppressEmail, upsertContact } from './email-sender.server'

export const WAITLIST_PRODUCT_LIST_PREFIX = 'waitlist:'

export interface PreferenceList {
  listId: string
  /** The waitlist row also covers every per-product waitlist list. */
  waitlist?: boolean
}

/** Pure: which of the known lists the contact's memberships switch on. */
export function resolvePreferences(
  lists: readonly PreferenceList[],
  memberships: readonly string[],
  canReceive: boolean,
): Map<string, boolean> {
  const set = new Set(memberships)
  const anyProductWaitlist = memberships.some((id) => id.startsWith(WAITLIST_PRODUCT_LIST_PREFIX))
  return new Map(
    lists.map((l) => [l.listId, canReceive && (set.has(l.listId) || (!!l.waitlist && anyProductWaitlist))]),
  )
}

export async function getPreferences(rawEmail: string, lists: readonly PreferenceList[]): Promise<Map<string, boolean>> {
  const email = normalizeEmail(rawEmail)
  const [contact] = await db
    .select({ id: emailContacts.id, consentStatus: emailContacts.consentStatus })
    .from(emailContacts)
    .where(eq(emailContacts.email, email))
    .limit(1)
  if (!contact) return resolvePreferences(lists, [], false)
  const [suppressed] = await db
    .select({ email: emailSuppressions.email })
    .from(emailSuppressions)
    .where(eq(emailSuppressions.email, email))
    .limit(1)
  const rows = await db
    .select({ listId: emailListMembers.listId })
    .from(emailListMembers)
    .where(eq(emailListMembers.contactId, contact.id))
  return resolvePreferences(
    lists,
    rows.map((r) => r.listId),
    contact.consentStatus === 'subscribed' && !suppressed,
  )
}

async function clearProductWaitlists(email: string): Promise<void> {
  const [c] = await db.select({ id: emailContacts.id }).from(emailContacts).where(eq(emailContacts.email, email)).limit(1)
  if (!c) return
  await db
    .delete(emailListMembers)
    .where(and(eq(emailListMembers.contactId, c.id), like(emailListMembers.listId, `${WAITLIST_PRODUCT_LIST_PREFIX}%`)))
}

/**
 * One toggle. Turning a list on is an explicit opt-in, so it lifts an
 * unsubscribe (never a bounce or complaint, upsertContact's own rule).
 * Throws on failure: the page shows the customer when it did not save.
 */
export async function setPreference(rawEmail: string, list: PreferenceList, subscribed: boolean): Promise<void> {
  const email = normalizeEmail(rawEmail)
  if (subscribed) {
    await upsertContact({ email, source: 'preferences', listIds: [list.listId], resubscribe: true })
    return
  }
  await removeFromList(list.listId, email)
  if (list.waitlist) await clearProductWaitlists(email)
}

/** Unsubscribe from everything: suppresses the address and drops every list it was on. */
export async function unsubscribeEverywhere(rawEmail: string, detail = 'preferences'): Promise<void> {
  const email = normalizeEmail(rawEmail)
  await suppressEmail(email, 'unsubscribe', detail)
  const [c] = await db.select({ id: emailContacts.id }).from(emailContacts).where(eq(emailContacts.email, email)).limit(1)
  if (c) await db.delete(emailListMembers).where(eq(emailListMembers.contactId, c.id))
}

/**
 * Account deletion. The address stays on the suppression list (that is how we
 * keep honoring the opt-out), everything else we hold about the person goes:
 * name, profile properties, list memberships.
 */
export async function forgetContact(rawEmail: string): Promise<void> {
  const email = normalizeEmail(rawEmail)
  await unsubscribeEverywhere(email, 'account-delete')
  await db
    .update(emailContacts)
    .set({ firstName: null, properties: {}, updatedAt: new Date() })
    .where(eq(emailContacts.email, email))
}

/**
 * Merges profile properties onto the contact (the "Tell us about you" fields,
 * the wishlist handles). Only touches an existing contact: saving a profile
 * is not consent to email. A null value removes the key.
 */
export async function mergeContactProperties(rawEmail: string, properties: Record<string, string | null>): Promise<boolean> {
  const email = normalizeEmail(rawEmail)
  const set: Record<string, string> = {}
  const drop: string[] = []
  for (const [k, v] of Object.entries(properties)) {
    if (v === null || v === '') drop.push(k)
    else set[k] = v
  }
  let expr = sql`${emailContacts.properties} || ${JSON.stringify(set)}::jsonb`
  for (const k of drop) expr = sql`(${expr}) - ${k}`
  const rows = await db
    .update(emailContacts)
    .set({ properties: expr, updatedAt: new Date() })
    .where(eq(emailContacts.email, email))
    .returning({ id: emailContacts.id })
  return rows.length > 0
}

/** The known preference lists from env, in display order. */
export function preferenceListsFromEnv(env: NodeJS.ProcessEnv = process.env): { dailyDeal?: string; waitlist?: string } {
  const out: { dailyDeal?: string; waitlist?: string } = {}
  if (env['KLAVIYO_LIST_ID_DAILY_DEAL']) out.dailyDeal = env['KLAVIYO_LIST_ID_DAILY_DEAL']
  if (env['KLAVIYO_LIST_ID_WAITLIST']) out.waitlist = env['KLAVIYO_LIST_ID_WAITLIST']
  return out
}
