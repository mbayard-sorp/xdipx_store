import { describe, expect, it } from 'vitest'
import type { LubeFacts } from '~/lib/lube-facts'
import { parseLubeFacts } from '~/lib/lube-facts'
import { factsHash } from '~/lib/lube-facts-derive'
import {
  dismissLubeReviewItem,
  listLubeReviewItems,
  resolveLubeReviewItem,
  reviewFieldSpec,
  type LubeReviewDeps,
  type LubeReviewProductSnapshot,
} from '~/lib/lube-facts-review.server'

const PID = 'gid://shopify/Product/101'
const EVIDENCE = 'https://maker.example.com/products/glide'

function baseFacts(over: Partial<LubeFacts> = {}): LubeFacts {
  const f: LubeFacts = {
    v: 1,
    kind: 'lubricant',
    kindSource: 'maker_text',
    base: null,
    containsOil: null,
    uses: { vaginal: { value: true, source: 'maker_text', quote: 'for vaginal use', confidence: 'high' } },
    condom: { status: 'unknown', source: 'rule' },
    toyCompat: null,
    flavor: null,
    scent: null,
    sensations: {},
    claims: {},
    thickness: null,
    review: [
      {
        field: 'base',
        reason: 'conflict',
        readings: [
          { source: 'maker_text', value: 'water', quote: 'water-based formula' },
          { source: 'shopify_attribute', value: 'silicone' },
        ],
      },
    ],
    hash: '',
    derivedAt: '2026-12-01T00:00:00.000Z',
    ...over,
  }
  f.hash = factsHash(f)
  return f
}

function fakeDeps(facts: LubeFacts | null, tags: string[]) {
  const product: LubeReviewProductSnapshot = {
    id: PID,
    title: 'Glide',
    handle: 'glide',
    vendor: 'Maker',
    tags: [...tags],
    factsRaw: facts ? JSON.stringify(facts) : null,
    makerText: 'A water-based formula for vaginal use.',
  }
  const calls = { reads: 0, writes: [] as string[], added: [] as string[], removed: [] as string[] }
  const deps: LubeReviewDeps = {
    async listTagged() {
      return { products: [product], nextCursor: null }
    },
    async getProduct(id) {
      calls.reads++
      return id === PID ? { ...product, tags: [...product.tags] } : null
    },
    async setFacts(_id, json) {
      calls.writes.push(json)
      product.factsRaw = json
    },
    async addTag(_id, tag) {
      calls.added.push(tag)
      product.tags.push(tag)
    },
    async removeTag(_id, tag) {
      calls.removed.push(tag)
      product.tags = product.tags.filter(t => t !== tag)
    },
    now: () => '2026-12-21T12:00:00.000Z',
  }
  return { deps, calls, product }
}

const written = (calls: { writes: string[] }) => parseLubeFacts(calls.writes.at(-1))!

describe('resolveLubeReviewItem', () => {
  it('writes source reviewed with evidence and clears the item', async () => {
    const { deps, calls } = fakeDeps(baseFacts(), ['lube-kind:lubricant', 'lube-use:vaginal', 'lube-review'])
    const res = await resolveLubeReviewItem(
      { productId: PID, field: 'base', value: 'water', evidence: EVIDENCE, reviewer: 'product-manager-agent' },
      deps,
    )
    expect(res.ok).toBe(true)
    const f = written(calls)
    expect(f.base).toMatchObject({ value: 'water', source: 'reviewed', confidence: 'high', evidence: EVIDENCE, reviewedBy: 'product-manager-agent' })
    expect(f.review).toHaveLength(0)
    expect(f.hash).toBe(factsHash(f))
  })

  it('rejects an unknown field and writes nothing', async () => {
    const { deps, calls } = fakeDeps(baseFacts(), [])
    const res = await resolveLubeReviewItem({ productId: PID, field: 'color', value: 'red', evidence: EVIDENCE, reviewer: 'a' }, deps)
    expect(res).toMatchObject({ ok: false, status: 400 })
    expect(calls.writes).toHaveLength(0)
    expect(calls.reads).toBe(0)
  })

  it('rejects a value the field does not allow and writes nothing', async () => {
    const { deps, calls } = fakeDeps(baseFacts(), [])
    const res = await resolveLubeReviewItem({ productId: PID, field: 'base', value: 'butter', evidence: EVIDENCE, reviewer: 'a' }, deps)
    expect(res).toMatchObject({ ok: false, status: 400 })
    expect(calls.writes).toHaveLength(0)
    expect(calls.added).toHaveLength(0)
  })

  it('rejects derived as a condom value', async () => {
    const { deps, calls } = fakeDeps(baseFacts(), [])
    const res = await resolveLubeReviewItem({ productId: PID, field: 'condom', value: 'derived', evidence: EVIDENCE, reviewer: 'a' }, deps)
    expect(res.ok).toBe(false)
    expect(calls.writes).toHaveLength(0)
  })

  it('rejects missing or non-URL evidence', async () => {
    const { deps, calls } = fakeDeps(baseFacts(), [])
    for (const evidence of ['', '   ', 'the box says so']) {
      const res = await resolveLubeReviewItem({ productId: PID, field: 'base', value: 'water', evidence, reviewer: 'a' }, deps)
      expect(res).toMatchObject({ ok: false, status: 400 })
    }
    expect(calls.writes).toHaveLength(0)
  })

  it('accepts label image evidence with the image URL', async () => {
    const { deps } = fakeDeps(baseFacts(), ['lube-review'])
    const res = await resolveLubeReviewItem(
      { productId: PID, field: 'base', value: 'water', evidence: 'label image https://cdn.example.com/label.jpg', reviewer: 'a' },
      deps,
    )
    expect(res.ok).toBe(true)
  })

  it('refuses when the item is no longer open on the fresh value', async () => {
    const { deps, calls } = fakeDeps(baseFacts({ review: [] }), [])
    const res = await resolveLubeReviewItem({ productId: PID, field: 'base', value: 'water', evidence: EVIDENCE, reviewer: 'a' }, deps)
    expect(res).toMatchObject({ ok: false, status: 409 })
    expect(calls.writes).toHaveLength(0)
  })

  it('applies the change to the fresh value, keeping a concurrent resolve', async () => {
    const twoItems = baseFacts({
      review: [
        { field: 'base', reason: 'conflict', readings: [] },
        { field: 'toyCompat', reason: 'low_confidence', readings: [] },
      ],
    })
    const { deps, calls } = fakeDeps(twoItems, ['lube-review'])
    await resolveLubeReviewItem({ productId: PID, field: 'toyCompat', value: 'yes', evidence: EVIDENCE, reviewer: 'a' }, deps)
    await resolveLubeReviewItem({ productId: PID, field: 'base', value: 'silicone', evidence: EVIDENCE, reviewer: 'b' }, deps)
    const f = written(calls)
    expect(f.toyCompat?.value).toBe('yes')
    expect(f.base?.value).toBe('silicone')
    expect(calls.reads).toBe(2)
  })

  it('handles the condom field as status and source, not a Fact', async () => {
    const facts = baseFacts({ review: [{ field: 'condom', reason: 'conflict', readings: [] }] })
    const { deps, calls } = fakeDeps(facts, ['lube-review'])
    const res = await resolveLubeReviewItem({ productId: PID, field: 'condom', value: 'labeled_yes', evidence: EVIDENCE, reviewer: 'a' }, deps)
    expect(res.ok).toBe(true)
    const f = written(calls)
    expect(f.condom).toEqual({ status: 'labeled_yes', source: 'reviewed', evidence: EVIDENCE, reviewedBy: 'a' })
    expect(f).not.toHaveProperty('condom.value')
  })

  it('writes a presence field for uses', async () => {
    const facts = baseFacts({ review: [{ field: 'uses.anal', reason: 'quote_not_found', readings: [] }] })
    const { deps, calls } = fakeDeps(facts, ['lube-review'])
    await resolveLubeReviewItem({ productId: PID, field: 'uses.anal', value: 'yes', evidence: EVIDENCE, reviewer: 'a' }, deps)
    expect(written(calls).uses.anal).toMatchObject({ value: true, source: 'reviewed' })
    expect(calls.added).toContain('lube-use:anal')
  })

  it('resolves kind to an excluded reason', async () => {
    const facts = baseFacts({
      kind: 'excluded',
      excludedReason: 'kind_unresolved',
      kindSource: 'rule',
      review: [{ field: 'kind', reason: 'conflict', readings: [] }],
    })
    const { deps, calls } = fakeDeps(facts, ['lube-review'])
    await resolveLubeReviewItem({ productId: PID, field: 'kind', value: 'excluded:arousal_gel', evidence: EVIDENCE, reviewer: 'a' }, deps)
    const f = written(calls)
    expect(f).toMatchObject({ kind: 'excluded', excludedReason: 'arousal_gel', kindSource: 'reviewed', kindEvidence: EVIDENCE })
  })

  it('brings derived tags in line and never touches other tags', async () => {
    const tags = ['lube-kind:lubricant', 'lube-use:vaginal', 'lube-base:silicone', 'lube-review', 'shelf:lube', 'cat:water-based', 'Sale']
    const { deps, calls, product } = fakeDeps(baseFacts(), tags)
    await resolveLubeReviewItem({ productId: PID, field: 'base', value: 'water', evidence: EVIDENCE, reviewer: 'a' }, deps)
    expect(calls.added).toEqual(['lube-base:water'])
    expect(calls.removed.sort()).toEqual(['lube-base:silicone', 'lube-review'])
    for (const t of ['shelf:lube', 'cat:water-based', 'Sale']) expect(product.tags).toContain(t)
  })

  it('keeps lube-review while items remain and removes it after the last', async () => {
    const facts = baseFacts({
      review: [
        { field: 'base', reason: 'conflict', readings: [] },
        { field: 'flavor', reason: 'low_confidence', readings: [] },
      ],
    })
    const { deps, calls, product } = fakeDeps(facts, ['lube-kind:lubricant', 'lube-use:vaginal', 'lube-review'])
    const first = await resolveLubeReviewItem({ productId: PID, field: 'base', value: 'water', evidence: EVIDENCE, reviewer: 'a' }, deps)
    expect(first).toMatchObject({ ok: true, openItems: 1 })
    expect(product.tags).toContain('lube-review')
    const second = await resolveLubeReviewItem({ productId: PID, field: 'flavor', value: ' Cherry ', evidence: EVIDENCE, reviewer: 'a' }, deps)
    expect(second).toMatchObject({ ok: true, openItems: 0 })
    expect(product.tags).not.toContain('lube-review')
    expect(calls.removed).toContain('lube-review')
    expect(written(calls).flavor?.value).toBe('cherry')
    expect(product.tags).toContain('lube-flavored')
  })
})

describe('dismissLubeReviewItem', () => {
  it('removes the item, leaves the fact null and records the reviewer', async () => {
    const { deps, calls, product } = fakeDeps(baseFacts(), ['lube-kind:lubricant', 'lube-use:vaginal', 'lube-review'])
    const res = await dismissLubeReviewItem({ productId: PID, field: 'base', reviewer: 'product-manager-agent', reason: 'maker page does not say' }, deps)
    expect(res.ok).toBe(true)
    const f = written(calls)
    expect(f.base).toBeNull()
    expect(f.review).toHaveLength(0)
    expect(f.dismissed).toEqual([
      { field: 'base', reviewedBy: 'product-manager-agent', reason: 'maker page does not say', at: '2026-12-21T12:00:00.000Z' },
    ])
    expect(product.tags).not.toContain('lube-review')
  })

  it('dismissing condom leaves status unknown', async () => {
    const facts = baseFacts({ condom: { status: 'derived', source: 'rule' }, review: [{ field: 'condom', reason: 'conflict', readings: [] }] })
    const { deps, calls } = fakeDeps(facts, ['lube-review'])
    await dismissLubeReviewItem({ productId: PID, field: 'condom', reviewer: 'a', reason: 'silent' }, deps)
    expect(written(calls).condom).toEqual({ status: 'unknown', source: 'rule' })
  })

  it('requires a reason', async () => {
    const { deps, calls } = fakeDeps(baseFacts(), [])
    const res = await dismissLubeReviewItem({ productId: PID, field: 'base', reviewer: 'a', reason: '' }, deps)
    expect(res.ok).toBe(false)
    expect(calls.writes).toHaveLength(0)
  })
})

describe('listLubeReviewItems', () => {
  it('returns open items with readings, quotes and allowed values', async () => {
    const { deps } = fakeDeps(baseFacts(), ['lube-review'])
    const { rows } = await listLubeReviewItems({ limit: 10 }, deps)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ title: 'Glide', handle: 'glide', vendor: 'Maker', factsValid: true })
    expect(rows[0]!.items[0]!.readings[0]!.quote).toBe('water-based formula')
    expect(rows[0]!.items[0]!.options).toEqual(['water', 'silicone', 'hybrid', 'oil'])
  })
})

describe('reviewFieldSpec', () => {
  it('knows the facts shape and nothing else', () => {
    expect(reviewFieldSpec('uses.anal')?.options).toEqual(['yes'])
    expect(reviewFieldSpec('claims.vegan')).not.toBeNull()
    expect(reviewFieldSpec('uses.feet')).toBeNull()
    expect(reviewFieldSpec('base.extra.deep')).toBeNull()
    expect(reviewFieldSpec('hash')).toBeNull()
    expect(reviewFieldSpec('kind')?.options).not.toContain('excluded')
  })
})
