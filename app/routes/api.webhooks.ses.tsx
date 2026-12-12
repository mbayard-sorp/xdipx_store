/**
 * POST /api/webhooks/ses: Amazon SNS delivers SES bounce and complaint
 * notifications here (app/lib/email-sns.server.ts verifies them). A
 * permanent bounce or a complaint suppresses the address for good, which is
 * what keeps the SES account under its 5% bounce / 0.1% complaint review
 * thresholds.
 */
import type { ActionFunctionArgs } from 'react-router'
import { applyFeedback, feedbackActions, isTrustedSnsUrl, verifySnsMessage, type SnsMessage } from '~/lib/email-sns.server'

export async function action({ request }: ActionFunctionArgs) {
  let msg: SnsMessage
  try {
    // SNS posts JSON with content-type text/plain.
    msg = JSON.parse(await request.text()) as SnsMessage
  } catch {
    return new Response('bad body', { status: 400 })
  }

  const verified = await verifySnsMessage(msg, { expectedTopicArn: process.env['EMAIL_SNS_TOPIC_ARN'] })
  if (!verified.ok) {
    console.warn('[webhooks/ses] rejected:', verified.reason)
    return new Response('forbidden', { status: 403 })
  }

  if (msg.Type === 'SubscriptionConfirmation') {
    if (!isTrustedSnsUrl(msg.SubscribeURL)) return new Response('bad SubscribeURL', { status: 400 })
    const res = await fetch(msg.SubscribeURL as string)
    return new Response(res.ok ? 'subscribed' : 'confirm failed', { status: res.ok ? 200 : 502 })
  }

  if (msg.Type === 'Notification') {
    await applyFeedback(feedbackActions(msg.Message))
  }
  return new Response('ok')
}

export function loader() {
  return new Response('method not allowed', { status: 405 })
}
