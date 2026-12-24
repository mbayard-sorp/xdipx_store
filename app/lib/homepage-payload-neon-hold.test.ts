import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ kv: new Map<string, unknown>(), upsert: vi.fn(async () => {}) }))
vi.mock('~/lib/db.server', () => ({
  db: { insert: () => ({ values: () => ({ onConflictDoUpdate: h.upsert }) }) },
}))
vi.mock('~/lib/kv.server', async (orig) => ({
  ...(await orig<typeof import('./kv.server')>()),
  kvGet: vi.fn(async (k: string) => h.kv.get(k) ?? null),
  kvSet: vi.fn(async (k: string, v: unknown) => { h.kv.set(k, v) }),
}))

import {
  HOMEPAGE_PAYLOAD_B_KV_KEY, HOMEPAGE_PAYLOAD_B_VERSION, HOMEPAGE_PAYLOAD_KV_KEY, HOMEPAGE_PAYLOAD_VERSION,
  writeHomepagePayloadA, writeHomepagePayloadB, type HomepagePayloadA, type HomepagePayloadB,
} from './homepage-payload.server'

const a = { version: HOMEPAGE_PAYLOAD_VERSION, variant: 'a', rails: [], builtAt: 1, degraded: false } as unknown as HomepagePayloadA
const b = { version: HOMEPAGE_PAYLOAD_B_VERSION, variant: 'b', sections: [], rails: [], builtAt: 1, degraded: false } as unknown as HomepagePayloadB

beforeEach(() => { h.kv.clear(); h.upsert.mockClear(); vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe.each([
  ['a', HOMEPAGE_PAYLOAD_KV_KEY, (o?: { force?: boolean }) => writeHomepagePayloadA(a, o)],
  ['b', HOMEPAGE_PAYLOAD_B_KV_KEY, (o?: { force?: boolean }) => writeHomepagePayloadB(b, o)],
] as const)('variant %s durable copy', (_v, kvKey, write) => {
  it('updates KV off the hour and leaves Neon for the :00 tick, which writes it once', async () => {
    vi.setSystemTime(new Date('2026-12-24T12:45:43Z'))
    expect(await write()).toBe(true)
    expect(h.kv.has(kvKey)).toBe(true)
    expect(h.upsert).not.toHaveBeenCalled()

    vi.setSystemTime(new Date('2026-12-24T13:03:00Z'))
    await write()
    await write()
    expect(h.upsert).toHaveBeenCalledTimes(1)
  })

  it('never holds a forced write', async () => {
    vi.setSystemTime(new Date('2026-12-24T12:45:43Z'))
    await write({ force: true })
    expect(h.upsert).toHaveBeenCalledTimes(1)
  })
})
