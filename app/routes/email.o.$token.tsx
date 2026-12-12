/**
 * /email/o/<signed token>.gif: the open pixel in in-house emails. Always
 * answers with the gif, valid token or not, so a broken image never shows.
 */
import type { LoaderFunctionArgs } from 'react-router'
import { readOpenToken } from '~/lib/email-tokens.server'

const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')

export async function loader({ params }: LoaderFunctionArgs) {
  const id = readOpenToken((params['token'] ?? '').replace(/\.gif$/, ''))
  if (id) {
    try {
      const { recordOpen } = await import('~/lib/email-sender.server')
      await recordOpen(id)
    } catch (err) {
      console.error('[email/o] open not recorded', err)
    }
  }
  return new Response(GIF, {
    headers: { 'content-type': 'image/gif', 'cache-control': 'no-store, max-age=0' },
  })
}
