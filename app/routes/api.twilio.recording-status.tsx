/**
 * POST /api/twilio/recording-status
 *
 * Twilio fires this when a voicemail <Record> finalises. We match on CallSid,
 * paint the recording URL onto the row persisted at Record time, and text the
 * owner. Only the first attach texts, so a retried callback stays quiet. If the
 * row is missing or the database is down the owner is still texted, without a
 * caller number, because a silent miss is the worse failure.
 */
import type { ActionFunctionArgs } from 'react-router'
import { and, eq, isNull } from 'drizzle-orm'
import { verifyTwilioRequest } from '~/lib/twilio.server'
import { db } from '~/lib/db.server'
import { textVoicemailAlert } from '~/lib/ivr-voicemail.server'
import { voicemails } from '../../db/schema'

export async function action({ request }: ActionFunctionArgs) {
  const { ok, params } = await verifyTwilioRequest(request)
  if (!ok) return new Response('Forbidden', { status: 403 })

  const callSid = params['CallSid'] ?? ''
  const recordingUrl = params['RecordingUrl'] ?? ''
  const status = params['RecordingStatus'] ?? ''

  if (!callSid || !recordingUrl || status !== 'completed') {
    return new Response('ok', { status: 200 })
  }

  const durationSec = params['RecordingDuration'] || null
  // undefined: nothing new to announce. null: announce, caller unknown.
  let fromNumber: string | null | undefined
  try {
    const attached = await db
      .update(voicemails)
      .set({ recordingUrl })
      .where(and(eq(voicemails.callSid, callSid), isNull(voicemails.recordingUrl)))
      .returning({ fromNumber: voicemails.fromNumber })
    if (attached[0]) {
      fromNumber = attached[0].fromNumber
    } else {
      const existing = await db
        .select({ id: voicemails.id })
        .from(voicemails)
        .where(eq(voicemails.callSid, callSid))
      if (existing.length === 0) fromNumber = null
    }
  } catch (err) {
    console.error('[ivr] recording-status update failed', err)
    fromNumber = null
  }

  // Awaited: Vercel drops work left running after the response is sent.
  if (fromNumber !== undefined) await textVoicemailAlert({ fromNumber, durationSec })

  return new Response('ok', { status: 200 })
}
