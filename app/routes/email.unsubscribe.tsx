/**
 * /email/unsubscribe?t=<signed token>: the unsubscribe link in every
 * in-house email (email-sender.server.ts).
 *
 * GET shows a confirm button, never unsubscribes on its own (link scanners
 * prefetch GETs). POST unsubscribes. Gmail and Yahoo's one-click unsubscribe
 * POSTs here directly with body `List-Unsubscribe=One-Click` (RFC 8058), so
 * the action accepts any POST with a valid token and needs no session,
 * cookie or CSRF token.
 */
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from 'react-router'
import { Form, useActionData, useLoaderData } from 'react-router'
import { readUnsubscribeToken } from '~/lib/email-tokens.server'

export const meta: MetaFunction = () => [{ title: 'Unsubscribe - xdipx' }, { name: 'robots', content: 'noindex' }]

function maskEmail(email: string): string {
  const [user = '', domain = ''] = email.split('@')
  return `${user.slice(0, 2)}${'•'.repeat(Math.max(1, user.length - 2))}@${domain}`
}

export async function loader({ request }: LoaderFunctionArgs) {
  const token = new URL(request.url).searchParams.get('t') ?? ''
  const payload = readUnsubscribeToken(token)
  return { valid: Boolean(payload), masked: payload ? maskEmail(payload.email) : null }
}

export async function action({ request }: ActionFunctionArgs) {
  const token = new URL(request.url).searchParams.get('t') ?? ''
  const payload = readUnsubscribeToken(token)
  if (!payload) return Response.json({ done: false }, { status: 400 })
  const { suppressEmail } = await import('~/lib/email-sender.server')
  await suppressEmail(payload.email, 'unsubscribe', payload.campaignKey ? `campaign ${payload.campaignKey}` : 'link')
  // While Klaviyo still sends flow emails, the unsubscribe has to reach it too.
  try {
    const { unsubscribeAll } = await import('~/lib/klaviyo.server')
    await unsubscribeAll(payload.email)
  } catch (err) {
    console.error('[email/unsubscribe] Klaviyo unsubscribe failed; our suppression still holds', err)
  }
  return { done: true }
}

export default function Unsubscribe() {
  const { valid, masked } = useLoaderData<typeof loader>()
  const result = useActionData<typeof action>()
  const done = result && 'done' in result && result.done

  return (
    <main className="min-h-screen bg-paper text-ink font-body flex items-center justify-center px-5 py-16">
      <div className="w-full max-w-md text-center">
        <p className="kicker text-ink-3 mb-4">xdipx email</p>
        {done ? (
          <>
            <h1 className="font-display text-3xl mb-3">You're unsubscribed.</h1>
            <p className="text-ink-3">We won't send marketing email to {masked} again. Order receipts and shipping notes still arrive.</p>
          </>
        ) : valid ? (
          <>
            <h1 className="font-display text-3xl mb-3">Unsubscribe from xdipx email?</h1>
            <p className="text-ink-3 mb-8">This stops our marketing email to {masked}.</p>
            <Form method="post">
              <button type="submit" className="rounded-full bg-ink text-paper px-6 py-3 text-sm font-medium">Unsubscribe</button>
            </Form>
          </>
        ) : (
          <>
            <h1 className="font-display text-3xl mb-3">This link doesn't work.</h1>
            <p className="text-ink-3">Reply to any of our emails or write to <a className="link-coral" href="mailto:hello@xdipx.com">hello@xdipx.com</a> and we'll take you off the list.</p>
          </>
        )}
      </div>
    </main>
  )
}
