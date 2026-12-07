import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ attached: [] as unknown[], existing: [] as unknown[], dbDown: false }))
const mocks = vi.hoisted(() => ({ sendSms: vi.fn() }))

vi.mock('~/lib/db.server', () => ({
  db: {
    update: () => ({ set: () => ({ where: () => ({ returning: () =>
      state.dbDown ? Promise.reject(new Error('neon is down')) : Promise.resolve(state.attached) }) }) }),
    select: () => ({ from: () => ({ where: () => Promise.resolve(state.existing) }) }),
  },
}))
vi.mock('~/lib/klaviyo.server', () => ({ trackEvent: vi.fn() }))
vi.mock('~/lib/twilio.server', () => ({
  sendSms: mocks.sendSms,
  verifyTwilioRequest: async (request: Request) => ({
    ok: true,
    params: Object.fromEntries(new URLSearchParams(await request.text())),
  }),
}))

import { action } from '~/routes/api.twilio.recording-status'

function callback(extra: Record<string, string> = {}): Promise<Response> {
  const request = new Request('https://xdipx.com/api/twilio/recording-status', {
    method: 'POST',
    body: new URLSearchParams({
      CallSid: 'CA1',
      RecordingUrl: 'https://api.twilio.com/Recordings/RE1',
      RecordingStatus: 'completed',
      RecordingDuration: '12',
      ...extra,
    }).toString(),
  })
  return action({ request, params: {}, context: {} } as never) as Promise<Response>
}

const saved = process.env['VOICEMAIL_ALERT_PHONE']

beforeEach(() => {
  process.env['VOICEMAIL_ALERT_PHONE'] = '+15555550100'
  state.attached = [{ fromNumber: '+15555550123' }]
  state.existing = []
  state.dbDown = false
  mocks.sendSms.mockReset().mockResolvedValue('SM1')
})
afterEach(() => {
  if (saved === undefined) delete process.env['VOICEMAIL_ALERT_PHONE']
  else process.env['VOICEMAIL_ALERT_PHONE'] = saved
})

describe('recording-status voicemail text', () => {
  it('texts the caller number and length on the first attach', async () => {
    expect((await callback()).status).toBe(200)
    expect(mocks.sendSms).toHaveBeenCalledWith(
      '+15555550100',
      'xdipx voicemail from +15555550123 (12s). Listen: https://xdipx.com/admin/voicemails',
    )
  })

  it('stays quiet on a retried callback', async () => {
    state.attached = []
    state.existing = [{ id: 1 }]
    await callback()
    expect(mocks.sendSms).not.toHaveBeenCalled()
  })

  it('still texts when the row is missing or the database is down', async () => {
    state.attached = []
    await callback()
    state.dbDown = true
    await callback()
    expect(mocks.sendSms).toHaveBeenCalledTimes(2)
    expect(mocks.sendSms.mock.calls[0]![1]).toBe('xdipx voicemail (12s). Listen: https://xdipx.com/admin/voicemails')
  })

  it('sends nothing when no alert number is set or the recording is not complete', async () => {
    await callback({ RecordingStatus: 'in-progress' })
    delete process.env['VOICEMAIL_ALERT_PHONE']
    await callback()
    expect(mocks.sendSms).not.toHaveBeenCalled()
  })

  it('answers 200 when Twilio refuses the text', async () => {
    mocks.sendSms.mockRejectedValue(new Error('21610'))
    expect((await callback()).status).toBe(200)
  })
})
