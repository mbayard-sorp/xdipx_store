import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ list: [] as unknown[], kvUp: true, locked: false }))
vi.mock('./kv.server', () => ({
  kvListPush: async (_k: string, v: unknown) => {
    if (!h.kvUp) return false
    h.list.push(JSON.parse(JSON.stringify(v)))
    return true
  },
  kvListRead: async (_k: string, max: number) => h.list.slice(0, max),
  kvListTrimHead: async (_k: string, n: number) => { h.list.splice(0, n) },
  kvSetNX: async () => { if (h.locked) return false; h.locked = true; return true },
  kvDel: async () => { h.locked = false },
}))

import { drainParkedTokenRows, parkTokenRow } from './token-log-queue.server'

const row = (over: Record<string, unknown> = {}) => ({
  feature: 'copy-gen', model: 'm', source: 'sync', caller: 'emma-encouragement', inputTokens: 5, ...over,
})
const OFF = Date.parse('2026-12-25T23:47:00Z')
const ON = Date.parse('2026-12-25T23:05:00Z')

beforeEach(() => { h.list = []; h.kvUp = true; h.locked = false })

describe('parkTokenRow', () => {
  it('parks a storefront line off the :00 tick', async () => {
    expect(await parkTokenRow(row(), OFF)).toBe(true)
    expect(h.list).toHaveLength(1)
  })

  it('leaves the row to the caller on the tick, when KV is down, and for everything else', async () => {
    expect(await parkTokenRow(row(), ON)).toBe(false)
    expect(await parkTokenRow(row({ caller: 'generateBlogDraft' }), OFF)).toBe(false)
    expect(await parkTokenRow(row({ caller: undefined }), OFF)).toBe(false)
    expect(await parkTokenRow(row({ feature: 'content-blog' }), OFF)).toBe(false)
    h.kvUp = false
    expect(await parkTokenRow(row(), OFF)).toBe(false)
    expect(h.list).toHaveLength(0)
  })
})

describe('drainParkedTokenRows', () => {
  it('files every row in one insert, dated when the call happened', async () => {
    await parkTokenRow(row(), OFF)
    await parkTokenRow(row({ caller: 'emma-aside' }), OFF)
    const insert = vi.fn(async (_rows: Array<{ ts?: Date | undefined }>) => {})
    expect(await drainParkedTokenRows(insert)).toEqual({ filed: 2, dropped: 0 })
    expect(insert).toHaveBeenCalledTimes(1)
    expect(insert.mock.calls[0]![0][0]!.ts!.toISOString()).toBe('2026-12-25T23:47:00.000Z')
    expect(h.list).toHaveLength(0)
    expect(await drainParkedTokenRows(insert)).toEqual({ filed: 0, dropped: 0 })
  })

  it('drops only the row the database refuses', async () => {
    for (const model of ['a', 'bad', 'c']) await parkTokenRow(row({ model }), OFF)
    const r = await drainParkedTokenRows(async rows => {
      if (rows.some(x => x.model === 'bad')) throw new Error('refused')
    })
    expect(r).toEqual({ filed: 2, dropped: 1 })
    expect(h.list).toHaveLength(0)
  })

  it('keeps everything parked, and releases the lock, when the database is down', async () => {
    await parkTokenRow(row(), OFF)
    await expect(drainParkedTokenRows(async () => { throw new Error('neon down') })).rejects.toThrow('neon down')
    expect(h.list).toHaveLength(1)
    expect(h.locked).toBe(false)
  })
})
