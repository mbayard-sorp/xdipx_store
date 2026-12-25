/**
 * Neon work that can wait for the top of the hour, when the hourly crons
 * already have the compute awake. Called by /cron/warm on its :00 tick.
 *
 * The caches below used to lapse six hours after whichever request last filled
 * them, so the next shopper, crawler or cron tick after that woke Neon at a
 * random minute, up to four times a day each. Refreshing them here, before they
 * lapse, moves those reads into a wake the store already pays for.
 */
import { kvDel, kvSetNX } from './kv.server'

const REFRESH_MARKER = 'hourly-neon-work:refreshed'
/**
 * Just under six hours, so the marker has always gone by the sixth :00 tick.
 * The caches live eight (HOURLY_REFRESHED_TTL_SECONDS), which leaves two more
 * ticks to retry in before a request has to read Neon itself.
 */
const REFRESH_EVERY_SECONDS = 5.5 * 60 * 60

export interface HourlyNeonWorkResult {
  tokenRowsFiled: number
  cachesRefreshed: number
  failed: string[]
}

export async function runHourlyNeonWork(): Promise<HourlyNeonWorkResult> {
  const failed: string[] = []
  const attempt = async <T>(name: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn()
    } catch (err) {
      failed.push(name)
      console.warn(`[hourly-neon-work] ${name} failed:`, err)
      return null
    }
  }

  const [tokenRowsFiled] = await Promise.all([
    attempt('token rows', async () => (await import('./token-log.server')).fileParkedTokenRows()),
    // Every hour, not every six: these are owner switches, and this is what
    // bounds how long a flip made outside /admin/email takes to be noticed.
    attempt('klaviyo switch', async () => (await import('./klaviyo-retire.server')).refreshKlaviyoRetired()),
    attempt('back-in-stock switch', async () => (await import('./email-flows.server')).refreshFlowSwitch('back-in-stock')),
  ])

  let cachesRefreshed = 0
  if (await kvSetNX(REFRESH_MARKER, '1', REFRESH_EVERY_SECONDS)) {
    const caches: Array<[string, () => Promise<unknown>]> = [
      ['sitemap inputs', async () => (await import('./sitemap.server')).refreshSitemapNeonInputs()],
      ['discovery rules', async () => (await import('./discovery-rules.server')).refreshDiscoveryRulesCache()],
      ['co-purchase index', async () => (await import('./recommendations.server')).refreshCopurchaseIndex()],
      ['product votes', async () => (await import('./dial-votes.server')).refreshProductVoteIndex()],
    ]
    const before = failed.length
    await Promise.all(caches.map(([name, fn]) => attempt(name, fn)))
    const misses = failed.length - before
    cachesRefreshed = caches.length - misses
    // The old copies are still being served; try again next hour.
    if (misses > 0) await kvDel(REFRESH_MARKER)
  }

  return { tokenRowsFiled: tokenRowsFiled ?? 0, cachesRefreshed, failed }
}
