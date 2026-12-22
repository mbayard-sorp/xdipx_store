import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('./feed-processor.server', () => ({ getPipelineSetting: vi.fn(async () => null) }))

import { isKlaviyoWrite, klaviyoWritesRetired, setKlaviyoRetiredOverride, skipKlaviyoWrite } from './klaviyo-retire.server'

afterEach(() => setKlaviyoRetiredOverride(null))

describe('isKlaviyoWrite', () => {
  it('treats GET as a read', () => {
    expect(isKlaviyoWrite('GET', '/profiles/?filter=x')).toBe(false)
    expect(isKlaviyoWrite('get', '/lists/')).toBe(false)
  })

  it('treats profile, subscription and event POSTs as writes', () => {
    expect(isKlaviyoWrite('POST', '/profile-import/')).toBe(true)
    expect(isKlaviyoWrite('POST', '/profile-subscription-bulk-create-jobs/')).toBe(true)
    expect(isKlaviyoWrite('POST', '/events/')).toBe(true)
    expect(isKlaviyoWrite('PATCH', '/profiles/abc/')).toBe(true)
    expect(isKlaviyoWrite('POST', '/campaigns/')).toBe(true)
  })

  it('keeps the reporting POSTs open', () => {
    expect(isKlaviyoWrite('POST', '/metric-aggregates/')).toBe(false)
    expect(isKlaviyoWrite('POST', '/campaign-values-reports/')).toBe(false)
    expect(isKlaviyoWrite('POST', 'https://a.klaviyo.com/api/flow-values-reports/')).toBe(false)
  })
})

describe('skipKlaviyoWrite', () => {
  it('never reads the valve in tests and lets writes through', async () => {
    expect(await klaviyoWritesRetired()).toBe(false)
    expect(await skipKlaviyoWrite('POST', '/events/', 't')).toBe(false)
  })

  it('skips writes once retired, never reads', async () => {
    setKlaviyoRetiredOverride(true)
    vi.spyOn(console, 'info').mockImplementation(() => {})
    expect(await skipKlaviyoWrite('POST', '/events/', 't')).toBe(true)
    expect(await skipKlaviyoWrite('GET', '/profiles/', 't')).toBe(false)
    expect(await skipKlaviyoWrite('POST', '/metric-aggregates/', 't')).toBe(false)
  })
})
