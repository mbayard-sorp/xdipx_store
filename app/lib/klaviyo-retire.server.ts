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
import { getPipelineSetting } from './feed-processor.server'

export const KLAVIYO_RETIRED_VALVE = 'email_klaviyo_retired'

const CACHE_MS = 60_000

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
  const value = (await getPipelineSetting(KLAVIYO_RETIRED_VALVE)) === 'true'
  cached = { value, at: now }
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
