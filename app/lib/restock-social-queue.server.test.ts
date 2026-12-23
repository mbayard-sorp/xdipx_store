import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  store: new Map<string, unknown>(),
  kvConfigured: true,
  fileRestockDigestEntry: vi.fn(async () => ({ id: 7, created: false })),
}))

vi.mock('~/lib/kv.server', () => ({
  isKvConfigured: () => h.kvConfigured,
  kvGet: async (k: string) => (h.store.has(k) ? h.store.get(k) : null),
  kvSet: async (k: string, v: unknown) => { h.store.set(k, v) },
  kvDel: async (k: string) => { h.store.delete(k) },
  kvIncr: async (k: string) => {
    const n = ((h.store.get(k) as number) ?? 0) + 1
    h.store.set(k, n)
    return n
  },
  kvSetNX: async (k: string, v: string) => {
    if (h.store.has(k)) return false
    h.store.set(k, v)
    return true
  },
}))
vi.mock('~/lib/restock-digest.server', () => ({ fileRestockDigestEntry: h.fileRestockDigestEntry }))
vi.mock('~/lib/new-product-social-filter', () => ({ restockPostExcludeReason: () => null }))

import {
  recordOrQueueRestockSocial,
  drainRestockSocialQueue,
  type RestockSocialEntry,
} from './restock-social-queue.server'

const entry = (handle: string): RestockSocialEntry => ({
  sku: null, handle, title: handle, dealScore: null, at: '2026-12-22T18:17:00.000Z',
})
const ON_TICK = Date.parse('2026-12-22T18:05:00Z')
const OFF_TICK = Date.parse('2026-12-22T18:17:00Z')

beforeEach(() => {
  h.store.clear()
  h.kvConfigured = true
  h.fileRestockDigestEntry.mockClear()
})

describe('recordOrQueueRestockSocial', () => {
  it('parks a crossing in KV off the :00 tick and touches nothing else', async () => {
    expect(await recordOrQueueRestockSocial(entry('a'), OFF_TICK)).toBe(true)
    expect(h.fileRestockDigestEntry).not.toHaveBeenCalled()
    expect(h.store.get('restock-social:q:1')).toMatchObject({ handle: 'a' })
  })

  it('files straight away on the :00 tick', async () => {
    expect(await recordOrQueueRestockSocial(entry('a'), ON_TICK)).toBe(false)
    expect(h.fileRestockDigestEntry).toHaveBeenCalledTimes(1)
  })

  it('files straight away when there is no KV to park in', async () => {
    h.kvConfigured = false
    expect(await recordOrQueueRestockSocial(entry('a'), OFF_TICK)).toBe(false)
    expect(h.fileRestockDigestEntry).toHaveBeenCalledTimes(1)
  })

  it('files the digest line on the day the crossing happened, not the day it drained', async () => {
    await recordOrQueueRestockSocial(entry('a'), OFF_TICK)
    await drainRestockSocialQueue()
    const [, opts] = h.fileRestockDigestEntry.mock.calls[0] as unknown as [unknown, { now: Date }]
    expect(opts.now.toISOString()).toBe('2026-12-22T18:17:00.000Z')
  })
})

describe('drainRestockSocialQueue', () => {
  it('files every parked crossing in order, once', async () => {
    for (const x of ['a', 'b', 'c']) await recordOrQueueRestockSocial(entry(x), OFF_TICK)
    const seen: string[] = []
    const r = await drainRestockSocialQueue(async e => { seen.push(e.handle) })
    expect(r).toEqual({ filed: 3, failed: 0 })
    expect(seen).toEqual(['a', 'b', 'c'])
    expect((await drainRestockSocialQueue(async () => { throw new Error('should not run') })).filed).toBe(0)
  })

  it('picks up crossings queued after an earlier drain', async () => {
    await recordOrQueueRestockSocial(entry('a'), OFF_TICK)
    await drainRestockSocialQueue(async () => {})
    await recordOrQueueRestockSocial(entry('b'), OFF_TICK)
    const seen: string[] = []
    await drainRestockSocialQueue(async e => { seen.push(e.handle) })
    expect(seen).toEqual(['b'])
  })

  it('drops a failing entry instead of stalling the queue behind it', async () => {
    for (const x of ['a', 'bad', 'c']) await recordOrQueueRestockSocial(entry(x), OFF_TICK)
    const seen: string[] = []
    const r = await drainRestockSocialQueue(async e => {
      if (e.handle === 'bad') throw new Error('boom')
      seen.push(e.handle)
    })
    expect(r).toEqual({ filed: 2, failed: 1 })
    expect(seen).toEqual(['a', 'c'])
  })

  it('skips a missing (expired) entry', async () => {
    for (const x of ['a', 'b']) await recordOrQueueRestockSocial(entry(x), OFF_TICK)
    h.store.delete('restock-social:q:1')
    const seen: string[] = []
    await drainRestockSocialQueue(async e => { seen.push(e.handle) })
    expect(seen).toEqual(['b'])
  })

  it('stands down while another drain holds the lock', async () => {
    h.store.set('restock-social:drain-lock', '1')
    await recordOrQueueRestockSocial(entry('a'), OFF_TICK)
    const r = await drainRestockSocialQueue(async () => {})
    expect(r.skipped).toBeDefined()
    expect(r.filed).toBe(0)
  })
})
