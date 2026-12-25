/**
 * The Klaviyo write kill switch (in-house email phase 3).
 *
 * With the `email_klaviyo_retired` valve on, every helper that writes to
 * Klaviyo (profile imports, list subscriptions, events, campaign and template
 * creation) skips the request and logs it instead. Reads keep working, so the
 * metrics pull, the consent sync and the review fallback still see history
 * until the API key is revoked.
 *
 * A missing row reads as off, so deploying this changes nothing. Turning it
 * back off is the rollback. Our own tables (email_contacts, email_list_members,
 * email_suppressions) are written either way, which is what makes the flip
 * safe: Klaviyo stops hearing about new signups, our sender already has them.
 */
export const KLAVIYO_RETIRED_VALVE = 'email_klaviyo_retired'

const CACHE_MS = 60_000

/**
 * KV copy of the valve. Every Klaviyo write asks for it, the restock webhook
 * among them, and reading Neon each time woke an idle compute. Three things
 * keep it honest: /admin/email writes through, /cron/warm re-reads the row at
 * the top of every hour, and a failed read is never stored.
 */
const KV_KEY = 'email:klaviyo-retired'
const KV_TTL_SECONDS = 24 * 60 * 60

/**
 * Klaviyo's reporting endpoints take POST but change nothing, so the method
 * alone cannot tell a read from a write. These stay open when retired.
 */
const READ_ONLY_POST_PATHS = [
  /^\/metric-aggregates\/?/,
  /^\/campaign-values-reports\/?/,
  /^\/flow-values-reports\/?/,
  /^\/campaign-series-reports\/?/,
  /^\/flow-series-reports\/?/,
]

/** True when the request would change something in Klaviyo. */
export function isKlaviyoWrite(method: string, path: string): boolean {
  const m = method.toUpperCase()
  if (m === 'GET' || m === 'HEAD') return false
  const p = path.replace(/^https:\/\/a\.klaviyo\.com\/api/, '')
  return !READ_ONLY_POST_PATHS.some((re) => re.test(p))
}

let cached: { value: boolean; at: number } | null = null
let override: boolean | null = null

/** Test hook: force the valve state, or pass null to go back to reading it. */
export function setKlaviyoRetiredOverride(value: boolean | null): void {
  override = value
  cached = null
}

export async function klaviyoWritesRetired(now: number = Date.now()): Promise<boolean> {
  if (override !== null) return override
  // Tests never read the valve: a local .env can point at production.
  if (process.env['NODE_ENV'] === 'test' || !process.env['DATABASE_URL']) return false
  if (cached && now - cached.at < CACHE_MS) return cached.value
  const { kvGet } = await import('./kv.server')
  const hit = await kvGet<string>(KV_KEY)
  if (hit === 'on' || hit === 'off') {
    cached = { value: hit === 'on', at: now }
    return cached.value
  }
  try {
    return await refreshKlaviyoRetired()
  } catch (err) {
    // Reads as off, as it always has, but only for this call.
    console.error('[klaviyo-retire] valve read failed:', err)
    return false
  }
}

/** Records the valve's position, so a flip reaches every instance within a minute. */
export async function rememberKlaviyoRetired(value: boolean): Promise<void> {
  const { kvSet } = await import('./kv.server')
  // Stored as text: a bare `false` is easy to mistake for a missing key.
  await kvSet(KV_KEY, value ? 'on' : 'off', KV_TTL_SECONDS)
  cached = { value, at: Date.now() }
}

/** Re-reads the valve from Neon into KV. Throws when the read fails. */
export async function refreshKlaviyoRetired(): Promise<boolean> {
  const { eq } = await import('drizzle-orm')
  const { db } = await import('./db.server')
  const { pipelineSettings } = await import('../../db/schema')
  const [row] = await db
    .select({ value: pipelineSettings.value })
    .from(pipelineSettings)
    .where(eq(pipelineSettings.key, KLAVIYO_RETIRED_VALVE))
    .limit(1)
  const value = row?.value === 'true'
  await rememberKlaviyoRetired(value)
  return value
}

/**
 * Call at the top of every Klaviyo fetch helper. Returns true when the request
 * must be skipped; the caller then returns an empty response.
 */
export async function skipKlaviyoWrite(method: string, path: string, caller: string): Promise<boolean> {
  if (!isKlaviyoWrite(method, path)) return false
  if (!(await klaviyoWritesRetired())) return false
  console.info(`[${caller}] Klaviyo retired, skipped ${method.toUpperCase()} ${path.split('?')[0]}`)
  return true
}
