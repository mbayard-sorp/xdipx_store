import { beforeEach, describe, expect, it, vi } from 'vitest'

// Neon burn fix: the PDP thumbs aggregate reads one table-wide KV index, so a
// crawler walking the catalog costs one Neon read per 6h, not one per product.

const store = new Map<string, unknown>()
const kvSet = vi.fn(async (k: string, v: unknown) => { store.set(k, v) })
const kvDel = vi.fn(async (k: string) => { store.delete(k) })

vi.mock('~/lib/kv.server', () => ({
  cached: vi.fn(async (_k: string, _t: number, fn: () => Promise<unknown>) => fn()),
  invalidateCache: vi.fn(),
  kvDel,
  kvGetMemo: vi.fn(async (k: string) => store.get(k) ?? null),
  kvSet,
  primeKvMemo: vi.fn(),
  KV_KEYS: {
    dialAggregate: (id: string) => `dial:agg:${id}`,
    productVoteIndex: 'dial:product-agg:index:v1',
  },
}))

const groupBy = vi.fn()
const onConflictDoUpdate = vi.fn(async () => {})
vi.mock('~/lib/db.server', () => ({
  db: {
    select: () => ({ from: () => ({ groupBy }) }),
    insert: () => ({ values: () => ({ onConflictDoUpdate }) }),
  },
}))

const { getProductVoteAggregate, castProductVote } = await import('~/lib/dial-votes.server')

beforeEach(() => {
  store.clear()
  groupBy.mockReset()
  kvSet.mockClear()
  kvDel.mockClear()
})

describe('product vote index', () => {
  it('reads every product from one Neon query and one KV entry', async () => {
    groupBy.mockResolvedValue([{ id: 'gid://p/1', agrees: 3, disagrees: 1 }])
    expect(await getProductVoteAggregate('gid://p/1')).toEqual({ agrees: 3, disagrees: 1, agreePct: 75 })
    expect(await getProductVoteAggregate('gid://p/2')).toEqual({ agrees: 0, disagrees: 0, agreePct: 0 })
    expect(groupBy).toHaveBeenCalledTimes(1)
    expect(kvSet).toHaveBeenCalledWith('dial:product-agg:index:v1', expect.anything(), 6 * 60 * 60)
  })

  it('a vote busts the index so the next read is fresh', async () => {
    groupBy.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'gid://p/1', agrees: 1, disagrees: 0 }])
    await getProductVoteAggregate('gid://p/1')
    await castProductVote({ shopifyProductId: 'gid://p/1', customerGid: 'c1', vote: 1 })
    expect(kvDel).toHaveBeenCalledWith('dial:product-agg:index:v1')
    expect(await getProductVoteAggregate('gid://p/1')).toMatchObject({ agrees: 1, agreePct: 100 })
  })

  it('degrades to zero votes when Neon fails, and caches nothing', async () => {
    groupBy.mockRejectedValue(new Error('connection reset'))
    expect(await getProductVoteAggregate('gid://p/1')).toEqual({ agrees: 0, disagrees: 0, agreePct: 0 })
    expect(kvSet).not.toHaveBeenCalled()
  })
})
