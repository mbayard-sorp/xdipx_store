/**
 * /email/c/<signed token>: click redirect for in-house emails. The
 * destination is inside the signed token, so this is never an open redirect.
 */
import type { LoaderFunctionArgs } from 'react-router'
import { redirect } from 'react-router'
import { readClickToken } from '~/lib/email-tokens.server'

export async function loader({ params }: LoaderFunctionArgs) {
  const click = readClickToken(params['token'] ?? '')
  if (!click) return redirect('/', 302)
  try {
    const { recordClick } = await import('~/lib/email-sender.server')
    await recordClick(click.messageId)
  } catch (err) {
    console.error('[email/c] click not recorded', err)
  }
  return redirect(click.url, 302)
}
