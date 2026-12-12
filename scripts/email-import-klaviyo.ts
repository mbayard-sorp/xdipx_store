/**
 * Copies our subscribers out of Klaviyo into the in-house email tables
 * (migration 139). Read-only against Klaviyo.
 *
 *   npx tsx scripts/email-import-klaviyo.ts                 # dry run, counts only
 *   npx tsx scripts/email-import-klaviyo.ts --apply         # write to DATABASE_URL
 *   npx tsx scripts/email-import-klaviyo.ts --list XyZ123   # extra list ids, repeatable
 *
 * Lists imported by default: KLAVIYO_LIST_ID_DAILY_DEAL, KLAVIYO_LIST_ID_WAITLIST,
 * KLAVIYO_LIST_ID_PAID_LEADS (whichever are set). Each keeps its Klaviyo list id
 * as our list_id, so the daily program's audienceListId resolves unchanged.
 *
 * Only profiles Klaviyo says can receive email marketing become subscribed
 * contacts. Bounced, complained and invalid addresses go on the suppression
 * list; everyone else on the list who is not sendable is skipped.
 * Safe to re-run: upserts never re-subscribe an address that unsubscribed.
 */
import './_load-env'
import { fetchKlaviyoListConsent } from '../app/lib/email-klaviyo-import.server'

const args = process.argv.slice(2)
const apply = args.includes('--apply')
const extra: string[] = []
for (let i = 0; i < args.length; i++) if (args[i] === '--list' && args[i + 1]) extra.push(args[++i] as string)

const listIds = [
  process.env['KLAVIYO_LIST_ID_DAILY_DEAL'],
  process.env['KLAVIYO_LIST_ID_WAITLIST'],
  process.env['KLAVIYO_LIST_ID_PAID_LEADS'],
  ...extra,
].filter((x): x is string => Boolean(x))

async function main(): Promise<void> {
  if (!listIds.length) throw new Error('no Klaviyo list ids set')
  const sender = apply ? await import('../app/lib/email-sender.server') : null
  for (const listId of [...new Set(listIds)]) {
    const profiles = await fetchKlaviyoListConsent(listId)
    const counts = { subscribed: 0, unsubscribed: 0, suppressed: 0 }
    for (const p of profiles) {
      counts[p.consent]++
      if (!sender) continue
      if (p.consent === 'subscribed') {
        await sender.upsertContact({ email: p.email, firstName: p.firstName, source: 'klaviyo-import', listIds: [listId], klaviyoProfileId: p.id })
      } else if (p.consent === 'suppressed') {
        await sender.suppressEmail(p.email, p.suppressionReasons.includes('SPAM_COMPLAINT') ? 'complaint' : 'bounce', `klaviyo: ${p.suppressionReasons.join(',')}`)
      }
    }
    console.log(`list ${listId}: ${profiles.length} profiles, ${counts.subscribed} subscribed, ${counts.unsubscribed} not sendable, ${counts.suppressed} suppressed${apply ? ' (written)' : ' (dry run)'}`)
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
