/**
 * Reads Klaviyo list membership with each profile's email-marketing consent,
 * for two callers:
 *   - scripts/email-import-klaviyo.ts, the one-time copy of our subscribers
 *     out of Klaviyo into email_contacts (phase 0 of the in-house move);
 *   - email-sender.server.ts `syncKlaviyoUnsubscribes`, which re-reads the
 *     audience before every in-house send so an unsubscribe made in Klaviyo
 *     is honoured while both systems run.
 *
 * Read-only against Klaviyo. Never changes a profile there.
 */

const BASE = 'https://a.klaviyo.com/api'
const REVISION = '2026-07-15'

export type KlaviyoConsent = 'subscribed' | 'unsubscribed' | 'suppressed'

export interface KlaviyoConsentProfile {
  id: string
  email: string
  firstName: string | null
  consent: KlaviyoConsent
  /** Klaviyo's suppression reasons, e.g. HARD_BOUNCE, SPAM_COMPLAINT, USER_SUPPRESSED. */
  suppressionReasons: string[]
}

interface ProfileAttributes {
  email?: string | null
  first_name?: string | null
  subscriptions?: {
    email?: {
      marketing?: {
        consent?: string
        can_receive_email_marketing?: boolean
        suppression?: { reason?: string }[]
      }
    }
  }
}

/** Bounces, complaints and invalid addresses are permanent; anything else not sendable is an unsubscribe. */
const HARD_SUPPRESSIONS = new Set(['HARD_BOUNCE', 'SPAM_COMPLAINT', 'INVALID_EMAIL'])

export function classifyConsent(attrs: ProfileAttributes): { consent: KlaviyoConsent; suppressionReasons: string[] } {
  const marketing = attrs.subscriptions?.email?.marketing
  const suppressionReasons = (marketing?.suppression ?? []).map((s) => s.reason ?? '').filter(Boolean)
  if (suppressionReasons.some((r) => HARD_SUPPRESSIONS.has(r))) return { consent: 'suppressed', suppressionReasons }
  // can_receive_email_marketing is Klaviyo's own verdict (consent SUBSCRIBED and
  // no suppression). Without the subscriptions field we know nothing, and
  // unknown never counts as consent.
  if (marketing?.can_receive_email_marketing === true) return { consent: 'subscribed', suppressionReasons }
  return { consent: 'unsubscribed', suppressionReasons }
}

export async function fetchKlaviyoListConsent(
  listId: string,
  fetchImpl: typeof fetch = fetch,
  apiKey: string | undefined = process.env['KLAVIYO_API_KEY'],
): Promise<KlaviyoConsentProfile[]> {
  if (!apiKey) throw new Error('KLAVIYO_API_KEY is not set')
  const out: KlaviyoConsentProfile[] = []
  let url: string | null = `${BASE}/lists/${encodeURIComponent(listId)}/profiles/?additional-fields[profile]=subscriptions&page[size]=100`
  while (url) {
    const res = await fetchImpl(url, {
      headers: { accept: 'application/json', revision: REVISION, Authorization: `Klaviyo-API-Key ${apiKey}` },
    })
    if (!res.ok) throw new Error(`Klaviyo API error ${res.status}: ${await res.text()}`)
    const json = (await res.json()) as { data?: { id: string; attributes?: ProfileAttributes }[]; links?: { next?: string | null } }
    for (const p of json.data ?? []) {
      const email = p.attributes?.email
      if (!email) continue
      out.push({ id: p.id, email, firstName: p.attributes?.first_name ?? null, ...classifyConsent(p.attributes ?? {}) })
    }
    url = json.links?.next ?? null
  }
  return out
}
