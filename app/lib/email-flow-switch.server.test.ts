import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ kv: new Map<string, unknown>(), read: vi.fn() }))
vi.mock('./db.server', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: h.read }) }) }) },
}))
vi.mock('./feed-processor.server', () => ({ getPipelineSetting: vi.fn() }))
vi.mock('./kv.server', () => ({
  kvGetMemo: vi.fn(async (k: string) => h.kv.get(k) ?? null),
  kvSet: vi.fn(async (k: string, v: unknown) => { h.kv.set(k, v) }),
  kvDel: vi.fn(),
  primeKvMemo: vi.fn(),
}))

import { flowEnabledCached, rememberFlowSwitch } from './email-flows.server'

beforeEach(() => { h.kv.clear(); h.read.mockReset() })

describe('flowEnabledCached', () => {
  it('reads Neon once, then answers from KV, including when off', async () => {
    h.read.mockResolvedValue([])
    expect(await flowEnabledCached('back-in-stock')).toBe(false)
    expect(await flowEnabledCached('back-in-stock')).toBe(false)
    expect(h.read).toHaveBeenCalledTimes(1)
  })

  it('takes a flip from the admin page without a Neon read', async () => {
    await rememberFlowSwitch('back-in-stock', false)
    expect(await flowEnabledCached('back-in-stock')).toBe(false)
    await rememberFlowSwitch('back-in-stock', true)
    expect(await flowEnabledCached('back-in-stock')).toBe(true)
    expect(h.read).not.toHaveBeenCalled()
  })

  it('does not cache a failed read as off', async () => {
    h.read.mockRejectedValueOnce(new Error('neon down')).mockResolvedValueOnce([{ value: 'true' }])
    expect(await flowEnabledCached('back-in-stock')).toBe(false)
    expect(await flowEnabledCached('back-in-stock')).toBe(true)
  })
})
