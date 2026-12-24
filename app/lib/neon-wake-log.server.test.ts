import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { kvHashSetNX } = vi.hoisted(() => ({ kvHashSetNX: vi.fn(async (..._a: unknown[]) => {}) }))
vi.mock('./kv.server', () => ({ isKvConfigured: () => true, kvHashSetNX }))

import { callerLabel, firstTable, loggedNeonFetch, neonTouchWindow, noteNeonTouch, withNeonCaller } from './neon-wake-log.server'

const at = (t: string) => new Date(`2026-12-24T${t}Z`)

beforeEach(() => {
  kvHashSetNX.mockReset().mockResolvedValue(undefined)
  delete (globalThis as { __neonSeen?: unknown }).__neonSeen
  vi.stubEnv('VERCEL_ENV', 'production')
})
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

describe('callerLabel', () => {
  it('keeps fixed route names', () => {
    expect(callerLabel('POST', '/webhooks/inventory-update')).toBe('POST /webhooks/inventory-update')
    expect(callerLabel('GET', '/cron/warm?force=1')).toBe('GET /cron/warm')
    expect(callerLabel('POST', '/api/team/suggestion')).toBe('POST /api/team/suggestion')
    expect(callerLabel('GET', '/')).toBe('GET /')
    expect(callerLabel('GET', '/search.data?q=private+words')).toBe('GET /search')
  })
  it('drops slugs, ids and tokens', () => {
    expect(callerLabel('GET', '/products/some-slug')).toBe('GET /products/*')
    expect(callerLabel('GET', '/review/abcDEFtoken')).toBe('GET /review/*')
    expect(callerLabel('GET', '/api/unsubscribe/secrettoken')).toBe('GET /api/unsubscribe/*')
    expect(callerLabel('GET', '/api/8f3a9c')).toBe('GET /api/*')
    expect(callerLabel('GET', '/a@b.co')).toBe('GET /*')
  })
})

describe('firstTable', () => {
  it('reads the statement and never the parameters', () => {
    expect(firstTable(JSON.stringify({ query: 'select "value" from "pipeline_settings" where "key" = $1', params: ['x'] }))).toBe('pipeline_settings')
    expect(firstTable(JSON.stringify({ query: 'insert into "cron_runs" values ($1)', params: [] }))).toBe('cron_runs')
    expect(firstTable(JSON.stringify({ query: 'select 1', params: ['from secret_words'] }))).toBe('?')
    expect(firstTable(undefined)).toBe('?')
  })
})

describe('noteNeonTouch', () => {
  it('uses five-minute windows', () => {
    expect(neonTouchWindow(at('14:19:59'))).toBe('14:15')
    expect(neonTouchWindow(at('14:20:00'))).toBe('14:20')
  })

  it('writes once per caller per window', async () => {
    await withNeonCaller('GET', '/cron/warm', async () => {
      await noteNeonTouch('{"query":"select * from a"}', at('14:16:03.181'))
      await noteNeonTouch('{"query":"select * from b"}', at('14:17:00'))
      await noteNeonTouch('{"query":"select * from b"}', at('14:21:00'))
    })
    await withNeonCaller('GET', '/search', () => noteNeonTouch('{"query":"select * from c"}', at('14:22:00')))
    expect(kvHashSetNX.mock.calls.map((c) => c.slice(0, 3))).toEqual([
      ['neon:touch:2026-12-24', '14:15|GET /cron/warm', '14:16:03.181 a'],
      ['neon:touch:2026-12-24', '14:20|GET /cron/warm', '14:21:00.000 b'],
      ['neon:touch:2026-12-24', '14:20|GET /search', '14:22:00.000 c'],
    ])
  })

  it('marks queries from outside production', async () => {
    vi.stubEnv('VERCEL_ENV', 'preview')
    await withNeonCaller('GET', '/', () => noteNeonTouch('', at('01:00:00')))
    expect(kvHashSetNX.mock.calls[0]![1]).toBe('01:00|[preview] GET /')
  })
})

describe('loggedNeonFetch', () => {
  it('returns the query response when the log write fails or hangs', async () => {
    const res = new Response('ok')
    const fetchMock = vi.fn(async () => res)
    vi.stubGlobal('fetch', fetchMock)
    kvHashSetNX.mockRejectedValueOnce(new Error('kv down'))
    expect(await loggedNeonFetch('https://x/sql', { body: 'q' })).toBe(res)
    delete (globalThis as { __neonSeen?: unknown }).__neonSeen
    kvHashSetNX.mockReturnValueOnce(new Promise(() => {}))
    expect(await loggedNeonFetch('https://x/sql', { body: 'q' })).toBe(res)
    expect(fetchMock).toHaveBeenCalledWith('https://x/sql', { body: 'q' })
  })

  it('still surfaces a query failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('neon down') }))
    await expect(loggedNeonFetch('https://x/sql', { body: 'q' })).rejects.toThrow('neon down')
  })
})
