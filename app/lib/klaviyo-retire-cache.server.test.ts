import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ kv: new Map<string, unknown>(), read: vi.fn() }))
vi.mock('./db.server', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: h.read }) }) }) },
}))
vi.mock('./kv.server', () => ({
  kvGet: async (k: string) => h.kv.get(k) ?? null,
  kvSet: async (k: string, v: unknown) => { h.kv.set(k, v) },
}))

import { klaviyoWritesRetired, refreshKlaviyoRetired, rememberKlaviyoRetired, setKlaviyoRetiredOverride } from './klaviyo-retire.server'

/** What a different server instance sees: same KV, no memory. */
const otherInstance = () => setKlaviyoRetiredOverride(null)

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'production')
  vi.stubEnv('DATABASE_URL', 'postgres://stub')
  h.kv.clear(); h.read.mockReset(); otherInstance()
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe('klaviyoWritesRetired', () => {
  it('reads Neon once, then answers every instance from KV', async () => {
    h.read.mockResolvedValue([{ value: 'true' }])
    expect(await klaviyoWritesRetired()).toBe(true)
    otherInstance()
    expect(await klaviyoWritesRetired()).toBe(true)
    expect(h.read).toHaveBeenCalledTimes(1)
  })

  it('takes a flip from the admin page without a Neon read', async () => {
    await rememberKlaviyoRetired(true)
    expect(await klaviyoWritesRetired()).toBe(true)
    await rememberKlaviyoRetired(false)
    otherInstance()
    expect(await klaviyoWritesRetired()).toBe(false)
    expect(h.read).not.toHaveBeenCalled()
  })

  it('picks up a change made straight in the database at the hourly re-read', async () => {
    await rememberKlaviyoRetired(false)
    h.read.mockResolvedValue([{ value: 'true' }])
    await refreshKlaviyoRetired()
    otherInstance()
    expect(await klaviyoWritesRetired()).toBe(true)
  })

  it('never stores a failed read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.read.mockRejectedValueOnce(new Error('neon down')).mockResolvedValueOnce([{ value: 'true' }])
    expect(await klaviyoWritesRetired()).toBe(false)
    expect(h.kv.size).toBe(0)
    expect(await klaviyoWritesRetired()).toBe(true)
  })
})
