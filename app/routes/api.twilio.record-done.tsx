/**
 * POST /api/twilio/record-done
 *
 * The action= target for the voicemail <Record>. Without one, Twilio re-requests
 * the document that held the <Record>, so a caller who stops talking but stays
 * on the line hears the greeting again. This just says thanks and hangs up.
 */
import type { ActionFunctionArgs } from 'react-router'
import { twiml, verifyTwilioRequest, xmlEscape } from '~/lib/twilio.server'
import { normalizeForTTS } from '~/lib/tts-normalize'

export async function action({ request }: ActionFunctionArgs) {
  const { ok } = await verifyTwilioRequest(request)
  if (!ok) return new Response('Forbidden', { status: 403 })
  return twiml(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="Polly.Joanna">${xmlEscape(normalizeForTTS('Thanks, talk soon.'))}</Say>
  <Hangup/>
</Response>`)
}
