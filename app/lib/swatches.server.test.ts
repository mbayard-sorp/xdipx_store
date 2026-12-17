import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  kvStore: new Map<string, unknown>(),
  tableRows: [] as { colorKey: string; hex: string | null }[],
  selectCalls: [] as string[],
}))
const kvStore = h.kvStore
const selectCalls = h.selectCalls
const { kvGet, kvSet, insert, generateWithSystem } = vi.hoisted(() => ({
  kvGet: vi.fn(),
  kvSet: vi.fn(),
  insert: vi.fn(),
  generateWithSystem: vi.fn(),
}))
vi.mock('./kv.server', () => ({ kvGet, kvSet, KV_KEYS: { swatchMap: 'swatches:map:v1' } }))

vi.mock('./db.server', () => ({
  db: {
    select: () => ({
      from: () => {
        return {
          where: async () => { h.selectCalls.push('where'); return h.tableRows },
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
            h.selectCalls.push('all'); return Promise.resolve(h.tableRows).then(res, rej)
          },
        }
      },
    }),
    insert,
  },
}))
vi.mock('../../db/schema', () => ({ colorSwatchCache: { colorKey: 'color_key', hex: 'hex' } }))
vi.mock('./claude.server', () => ({ generateWithSystem }))

import { __resetSwatchCacheForTests, getSwatchMap } from './swatches.server'

beforeEach(() => {
  vi.clearAllMocks()
  kvGet.mockImplementation(async (k: string) => kvStore.get(k) ?? null)
  kvSet.mockImplementation(async (k: string, v: unknown) => { kvStore.set(k, v) })
  insert.mockImplementation(() => ({ values: () => ({ onConflictDoNothing: async () => undefined }) }))
  generateWithSystem.mockResolvedValue('{"Mauve":"#AA88AA"}')
  kvStore.clear()
  selectCalls.length = 0
  h.tableRows = [{ colorKey: 'red', hex: '#ff0000' }, { colorKey: 'purple', hex: null }]
  __resetSwatchCacheForTests()
})

describe('getSwatchMap', () => {
  it('seeds KV from Neon once, then answers known labels (resolved or not) without Neon', async () => {
    expect(await getSwatchMap(['Red', 'Purple'])).toEqual({ red: '#ff0000' })
    expect(selectCalls).toEqual(['all'])
    expect(kvStore.get('swatches:map:v1')).toEqual({ red: '#ff0000', purple: null })

    await getSwatchMap(['Red', 'Purple'])
    __resetSwatchCacheForTests() // a cold instance
    expect(await getSwatchMap(['Purple', 'red'])).toEqual({ red: '#ff0000' })
    expect(selectCalls).toEqual(['all'])
    expect(generateWithSystem).not.toHaveBeenCalled()
  })

  it('infers a genuinely new label once and publishes it to KV', async () => {
    expect(await getSwatchMap(['Mauve'])).toEqual({ mauve: '#aa88aa' })
    expect(generateWithSystem).toHaveBeenCalledTimes(1)
    expect(insert).toHaveBeenCalledTimes(1)
    expect((kvStore.get('swatches:map:v1') as Record<string, string>).mauve).toBe('#aa88aa')

    __resetSwatchCacheForTests()
    await getSwatchMap(['Mauve'])
    expect(generateWithSystem).toHaveBeenCalledTimes(1)
  })

  it('checks Neon before inferring a label KV does not know', async () => {
    kvStore.set('swatches:map:v1', { red: '#ff0000' })
    h.tableRows = [{ colorKey: 'teal', hex: '#008080' }]
    expect(await getSwatchMap(['Teal'])).toEqual({ teal: '#008080' })
    expect(selectCalls).toEqual(['where'])
    expect(generateWithSystem).not.toHaveBeenCalled()
  })
})
