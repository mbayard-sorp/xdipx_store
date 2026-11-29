import { beforeEach, describe, expect, it, vi } from 'vitest'

// The valve cache must not re-read Neon once a minute (Neon burn fix): the
// per-instance memo expires after 60s, but the KV copy lives for hours, and a
// settings write busts both.

const store = new Map<string, unknown>()
const memo = new Map<string, { data: unknown; ts: number }>()
const kvSet = vi.fn(async (k: string, v: unknown) => { store.set(k, v) })
const kvDel = vi.fn(async (k: string) => { store.delete(k) })

vi.mock('~/lib/kv.server', () => ({
  cached: vi.fn(async (_k: string, _t: number, fn: () => Promise<unknown>) => fn()),
  invalidateCache: vi.fn((prefix: string) => {
    for (const k of memo.keys()) if (k.startsWith(prefix)) memo.delete(k)
  }),
  kvDel,
  kvGet: vi.fn(async (k: string) => store.get(k) ?? null),
  kvGetMemo: vi.fn(async (k: string, l1: number) => {
    const hit = memo.get(k)
    if (hit && Date.now() - hit.ts < l1 * 1000) return hit.data
    const data = store.get(k) ?? null
    memo.set(k, { data, ts: Date.now() })
    return data
  }),
  primeKvMemo: vi.fn((k: string, v: unknown) => { memo.set(k, { data: v, ts: Date.now() }) }),
  kvSet,
  kvSetNX: vi.fn(async () => true),
}))

const limit = vi.fn()
vi.mock('~/lib/db.server', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit }) }) }) },
}))

const { getValve, getKillSwitch, invalidateTeamSettingsCache } = await import('~/lib/team.server')

beforeEach(() => {
  store.clear()
  memo.clear()
  limit.mockReset()
  kvSet.mockClear()
})

describe('valve settings cache', () => {
  it('stores the valve in KV for hours, not 60s', async () => {
    limit.mockResolvedValue([{ value: 'true' }])
    expect(await getValve('reviews_pdp_enabled' as never)).toBe(true)
    expect(kvSet).toHaveBeenCalledWith('team:valve:reviews_pdp_enabled', expect.anything(), 6 * 3600)
  })

  it('serves a new instance from KV without touching Neon', async () => {
    limit.mockResolvedValue([{ value: 'true' }])
    await getValve('reviews_pdp_enabled' as never)
    memo.clear() // a fresh serverless instance, or the 60s memo expiring
    expect(await getValve('reviews_pdp_enabled' as never)).toBe(true)
    expect(limit).toHaveBeenCalledTimes(1)
  })

  it('re-reads Neon after a settings write busts the cache', async () => {
    limit.mockResolvedValueOnce([{ value: 'true' }]).mockResolvedValueOnce([{ value: 'false' }])
    expect(await getValve('reviews_pdp_enabled' as never)).toBe(true)
    await invalidateTeamSettingsCache()
    expect(await getValve('reviews_pdp_enabled' as never)).toBe(false)
    expect(limit).toHaveBeenCalledTimes(2)
  })

  it('caches a false valve too, so off does not mean a Neon read per request', async () => {
    limit.mockResolvedValue([])
    expect(await getValve('reviews_pdp_enabled' as never)).toBe(false)
    memo.clear()
    expect(await getValve('reviews_pdp_enabled' as never)).toBe(false)
    expect(limit).toHaveBeenCalledTimes(1)
  })

  it('kill switches stay fail-open and share the long KV copy', async () => {
    limit.mockResolvedValue([])
    expect(await getKillSwitch('chat_enabled' as never)).toBe(true)
    memo.clear()
    expect(await getKillSwitch('chat_enabled' as never)).toBe(true)
    expect(limit).toHaveBeenCalledTimes(1)
  })
})
