import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createRoutesStub } from 'react-router'

vi.mock('~/lib/kv.server', () => ({
  kvGet: async () => null,
  kvGetMemo: async () => null,
  kvSet: async () => {},
  primeKvMemo: () => {},
  cached: async (_k: string, _t: number, fn: () => Promise<unknown>) => fn(),
}))

import { loadLubePage, type LubePageDeps, type LubePageData } from '~/lib/lube-page.server'
import type { LubeFactRow } from '~/lib/lube-types'
import { FIXED_LINES, LUBE_COPY_DEFAULTS, LUBE_PAGE_DRAFT_LINES, clinicianLine, emptyStateLine, fillLine, renderFactRow, ruleLine } from '~/lib/lube-lines'
import { LubePickerPage } from './LubePickerPage'
import { LubeFactsList } from './LubeFactsList'
import { config, facts, index, mf, product, shelf } from './lube-test-fixtures'

const IX = index()

function deps(over: Partial<LubePageDeps> = {}): LubePageDeps {
  return {
    getIndex: async () => IX,
    getLastGood: async () => null,
    getConfig: async () => config(),
    getToyTitle: async () => 'Velvet Rabbit',
    ...over,
  }
}

async function page(query: string, over: Partial<LubePageDeps> = {}): Promise<LubePageData> {
  return loadLubePage(new URL(`https://xdipx.com/lube${query}`), deps(over))
}

function render(data: LubePageData): string {
  const Stub = createRoutesStub([{ path: '/lube', Component: () => <LubePickerPage data={data} /> }])
  return renderToStaticMarkup(<Stub initialEntries={['/lube']} />)
}

/** Coral as a color utility, not the coral-soft tint ground or coral-2 hover. */
const CORAL = /\b(?:bg|text|border|ring|outline|fill|stroke|decoration|from|to|via)-coral(?![\w-])/g

function visibleText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
}

describe('acceptance 12: one coral element on the result state', () => {
  it('only the add-to-cart is coral, with condoms, alternates, the list and pairings all rendered', async () => {
    const data = await page('?for=anal&with=condoms')
    expect(data.result?.pick).toBeTruthy()
    expect(data.result?.alternates.length).toBeGreaterThan(0)
    expect(data.result?.pairings.length).toBeGreaterThan(0)
    const html = render(data)
    const hits = html.match(CORAL) ?? []
    expect(hits).toEqual(['bg-coral'])
    expect(html).not.toContain('link-coral')
    // The coral element is the submit button of the add-to-cart form.
    expect(html).toMatch(/<button type="submit"[^>]*bg-coral[^>]*>I&#x27;ll take it ♥<\/button>/)
  })

  it('the cold state also spends coral once', async () => {
    const html = render(await page(''))
    expect(html.match(CORAL) ?? []).toEqual(['bg-coral'])
  })

  it('plum appears only on the H1 emphasis word', async () => {
    const html = render(await page('?for=anal'))
    expect(html).not.toMatch(/\b(?:text|bg|border)-plum(?![\w-])/)
    expect(html).toContain('<em class="em">your</em>')
  })

  it('pairings sit below the add-to-cart and nothing is preselected', async () => {
    const html = render(await page('?for=anal&with=condoms'))
    expect(html.indexOf('bg-coral')).toBeLessThan(html.indexOf('id="lube-pairings"'))
    // Only the size radios may be checked; no checkbox anywhere.
    expect(html).not.toContain('type="checkbox"')
  })
})

describe('acceptance 11: no "safe" claim, unknown facts read "Not on the label"', () => {
  it('no rendered string says safe, across every branch', async () => {
    for (const q of ['', '?for=anal&with=condoms', '?for=shower', '?toy=velvet-rabbit', '?for=oral', '?for=vaginal&need=sensitive', '?step=with']) {
      const text = visibleText(render(await page(q)))
      expect(text, q).not.toMatch(/\bsafe(ly)?\b/i)
      expect(text, q).not.toMatch(/bestseller|popular|known for|hypoallergenic|\u2013|\u2014/i)
    }
  })

  it('an unknown fact renders "Not on the label" in secondary ink', () => {
    const rows: LubeFactRow[] = [
      { label: 'condoms', tone: 'stated', lineKey: 'condoms.labeled' },
      { label: 'flavor', tone: 'unknown', lineKey: 'flavor.unknown' },
    ]
    const html = renderToStaticMarkup(<LubeFactsList rows={rows} />)
    expect(html).toContain('<dd class="text-right text-ink-3">Not on the label</dd>')
    expect(html).toContain('<dl')
  })

  it('the pick on a real answer shows its unknown rows instead of hiding them', async () => {
    // Anal pick list rows include "use.unknown" for products the maker does not label for anal.
    const p = product('mystery-water', facts({ condom: { status: 'labeled_yes', source: 'maker_text', quote: 'latex' } }))
    const data = await page('?for=anal', { getIndex: async () => index([p, ...shelf().filter((x) => x.facts.base?.value !== 'silicone' && !x.facts.uses.anal)]) })
    const text = visibleText(render(data))
    expect(text).toContain(FIXED_LINES.unknownFact)
  })

  it('the facts list never has more than three rows', () => {
    const rows: LubeFactRow[] = Array.from({ length: 5 }, () => ({ label: 'base', tone: 'stated', lineKey: 'base.stated', vars: { base: 'water' } }))
    const html = renderToStaticMarkup(<LubeFactsList rows={rows} />)
    expect(html.match(/<dt/g)?.length).toBe(3)
  })
})

describe('acceptance 16: works with JavaScript off', () => {
  it('every answer is a plain link to a normalized picker URL', async () => {
    const html = render(await page(''))
    expect(html).toContain('href="/lube?for=vaginal"')
    expect(html).toContain('href="/lube?for=anal"')
    // Question one offers only the gate branches.
    expect(html).not.toContain('href="/lube?for=oral"')
    expect(html).toContain('href="/lube?step=with"')
    expect(html).toContain('href="#lube-pick"')
  })

  it('the add-to-cart is a real form post that carries redirectTo', async () => {
    const data = await page('?for=anal&with=condoms&entry=cart')
    const html = render(data)
    expect(html).toMatch(/<form[^>]*action="\/api\/cart" method="post"/)
    expect(html).toContain('name="intent" value="add-item"')
    expect(html).toContain(`name="redirectTo" value="${data.url.replace(/&/g, '&amp;')}"`)
  })

  it('see all is a native details element and refinements are links', async () => {
    const html = render(await page('?for=anal&with=condoms'))
    expect(html).toContain('<details')
    expect(html).toContain('<summary')
  })

  it('sizes are radios named variantId with the second smallest preselected', async () => {
    const data = await page('', { getConfig: async () => config({ pins: { default: 'aqua-glide' } }) })
    expect(data.result?.pick?.product.handle).toBe('aqua-glide')
    const html = render(data)
    const radios = html.match(/<input type="radio"[^>]*name="variantId"[^>]*>/g) ?? []
    expect(radios).toHaveLength(3)
    expect(radios[1]).toContain('checked')
    expect(radios[0]).not.toContain('checked')
  })
})

describe('states', () => {
  it('cold arrival renders question one before the pick', async () => {
    const html = render(await page(''))
    expect(html.indexOf('lube-q-for')).toBeLessThan(html.indexOf('id="lube-pick-title"'))
    expect(html).toContain('1 of 2')
  })

  it('the fallback state shows the heading, one sentence and the collection link', async () => {
    const html = render(await page('', { getIndex: async () => null }))
    expect(visibleText(html)).toContain(LUBE_PAGE_DRAFT_LINES.fallback)
    expect(html).toContain('href="/collections/lubricants"')
    expect(html).not.toContain('bg-coral')
  })

  it('an empty result names the answer and offers to drop it', async () => {
    const html = render(await page('?for=oral'))
    expect(visibleText(html)).toContain(emptyStateLine('for'))
    expect(html).toContain('href="/lube"')
  })

  it('a carried toy shows its row with Change', async () => {
    const text = visibleText(render(await page('?toy=velvet-rabbit')))
    expect(text).toContain(`${fillLine(FIXED_LINES.carriedToy, { toy: 'Velvet Rabbit' })}, ${LUBE_PAGE_DRAFT_LINES.toyMaterialShort.silicone}.`)
    expect(text).toContain(LUBE_COPY_DEFAULTS.change)
  })

  it('shower shows the slip note', async () => {
    const shower = visibleText(
      render(await page('?for=shower', { getIndex: async () => index([...shelf(), product('wet-silicone', facts({ base: mf('silicone'), uses: { shower: mf(true) } }))]) })),
    )
    expect(shower).toContain(FIXED_LINES.showerNote)
  })

  it('a sold-out pick says so and offers the first alternate', async () => {
    const ix = index(shelf().map((p) => (p.handle === 'silk-water' ? { ...p, variants: p.variants.map((v) => ({ ...v, available: false })) } : p)))
    const html = render(await page('', { getIndex: async () => ix }))
    expect(visibleText(html)).toContain(FIXED_LINES.staleSoldOut)
    expect(html.match(CORAL) ?? []).toEqual(['bg-coral'])
  })
})

describe('integration with the reviewed engine and lines', () => {
  const plain = { claims: { glycerin_free: mf(true) as never } }
  const needShelf = () => [
    ...shelf(),
    product('plain-one', facts(plain)),
    product('plain-two', facts(plain), { brand: 'P2' }),
    product('plain-three', facts(plain), { brand: 'P3' }),
  ]

  it('renders need chips as links when the engine offers them', async () => {
    const ix = index(needShelf())
    const data = await page('?for=vaginal', { getIndex: async () => ix })
    expect(data.result?.refinements.needs).toEqual(['sensitive', 'dryness'])
    const html = render(data)
    expect(html).toContain('href="/lube?for=vaginal&amp;need=sensitive"')
    expect(html).toContain('href="/lube?for=vaginal&amp;need=dryness"')
    expect(html).not.toContain('need=conceive')
  })

  it('shows the clinician line for the answered need', async () => {
    const ix = index(needShelf())
    const sensitive = visibleText(render(await page('?for=vaginal&need=sensitive', { getIndex: async () => ix })))
    expect(sensitive).toContain(clinicianLine('sensitive'))
    const dryness = visibleText(render(await page('?for=vaginal&need=dryness', { getIndex: async () => ix })))
    expect(dryness).toContain(clinicianLine('dryness'))
    expect(clinicianLine('sensitive')).not.toBe(clinicianLine('dryness'))
  })

  it('conceive is closed: an empty result that names the need', async () => {
    const text = visibleText(render(await page('?for=vaginal&need=conceive')))
    expect(text).toContain(emptyStateLine('need'))
  })

  it('massage with condoms shows the rule and links to drop either answer, and no product', async () => {
    const candle = product('amber-candle', facts({ kind: 'massage_candle', base: null, condom: { status: 'unknown', source: 'rule' } }), { brand: 'Glow' })
    const data = await page('?for=massage&with=condoms', { getIndex: async () => index([...shelf(), candle]) })
    const html = render(data)
    const text = visibleText(html)
    expect(text).toContain(ruleLine('massage-external-only'))
    expect(html).toContain('href="/lube?for=massage"')
    expect(html).toContain('href="/lube?with=condoms"')
    expect(html).not.toContain('amber-candle')
    expect(html).not.toContain('action="/api/cart"')
    expect(html.match(CORAL) ?? []).toEqual([])
  })

  it('massage without condoms keeps its note', async () => {
    const candle = product('amber-candle', facts({ kind: 'massage_candle', base: null, condom: { status: 'unknown', source: 'rule' } }), { brand: 'Glow' })
    const data = await page('?for=massage', { getIndex: async () => index([...shelf(), candle]) })
    expect(visibleText(render(data))).toContain(ruleLine('massage-external-only'))
    expect(data.result?.pick).toBeTruthy()
  })

  it('a candle pick renders the wax row', async () => {
    const candle = product('amber-candle', facts({ kind: 'massage_candle', base: null, condom: { status: 'unknown', source: 'rule' } }), { brand: 'Glow' })
    const data = await page('?for=massage', { getIndex: async () => index([...shelf(), candle]) })
    expect(data.result?.pick?.product.handle).toBe('amber-candle')
    const text = visibleText(render(data))
    expect(text).toContain(FIXED_LINES.candleWax)
    expect(FIXED_LINES.candleWax).toMatch(/wrist/)
  })

  it('the two condom keys render their two different lines', async () => {
    const latex = product('latex-named', facts({ uses: { anal: mf(true) }, thickness: mf('thick') }))
    const generic = product('condoms-only', facts({ uses: { anal: mf(true) }, thickness: mf('thick'), condom: { status: 'labeled_yes', source: 'maker_text', quote: 'condom compatible' } }), { brand: 'Gen' })
    const a = visibleText(render(await page('?for=anal&with=condoms', { getIndex: async () => index([latex]) })))
    const latexLine = renderFactRow({ label: 'condoms', tone: 'stated', lineKey: 'condoms.labeled-latex' }).value
    const genericLine = renderFactRow({ label: 'condoms', tone: 'stated', lineKey: 'condoms.labeled' }).value
    expect(latexLine).not.toBe(genericLine)
    expect(a).toContain(latexLine)
    const b = visibleText(render(await page('?for=anal&with=condoms', { getIndex: async () => index([generic]) })))
    expect(b).toContain(genericLine)
    expect(b).not.toContain(latexLine)
  })
})

describe('the no-JavaScript cart contract', () => {
  it('pick and pairing forms are plain posts to /api/cart with intent, variantId and redirectTo', async () => {
    const data = await page('?for=anal&with=condoms')
    const html = render(data)
    const forms = html.match(/<form[^>]*action="\/api\/cart"[\s\S]*?<\/form>/g) ?? []
    expect(forms.length).toBe(1 + (data.result?.pairings.length ?? 0))
    for (const f of forms) {
      expect(f).toMatch(/method="post"/)
      expect(f).toContain('name="intent" value="add-item"')
      expect(f).toMatch(/name="variantId"/)
      expect(f).toContain('name="redirectTo" value="/lube?for=anal&amp;with=condoms"')
    }
  })
})

describe('list cap, from prices and titles', () => {
  it('shows the real total and a plain show-more link that works without JavaScript', async () => {
    const extra = Array.from({ length: 40 }, (_, i) => product(`more-water-${i}`, undefined, { brand: `B${i}` }))
    const data = await page('', { getIndex: async () => index([...shelf(), ...extra]) })
    const html = render(data)
    expect(html).toContain(`>${data.fullList.total}</span>`)
    expect(html).toContain('href="/lube?more=24#lube-all"')
    expect(visibleText(html)).toContain(fillLine(LUBE_PAGE_DRAFT_LINES.showMore, { count: String(data.fullList.nextCount) }))
  })

  it('the pick card: preselected size, shown price and title agree', async () => {
    const fam = product('glide-2oz', facts({ thickness: mf('light'), uses: { vaginal: mf(true) } }), {
      title: 'Glide Water 2oz',
      sizesReliable: true,
      price: '7.99',
      variants: [
        { id: 'v-small', sizeLabel: '2 oz', price: '7.99', available: true, productHandle: 'glide-2oz' },
        { id: 'v-big', sizeLabel: '4.2 oz', price: '10.99', available: true, productHandle: 'glide-4oz' },
      ],
      stock: 999,
    })
    const data = await page('', { getIndex: async () => index([fam, ...shelf()]), getConfig: async () => config({ pins: { default: 'glide-2oz' } }) })
    expect(data.result?.pick?.product.handle).toBe('glide-2oz')
    const html = render(data)
    // Second smallest size preselected, its price shown, and no size in the title.
    expect(html).toMatch(/<input type="radio"[^>]*name="variantId"[^>]*checked=""[^>]*value="v-big"/)
    expect(html).toContain('$10.99')
    expect(html).toMatch(/id="lube-pick-title"[^>]*>Glide Water<\/h2>/)
    // The list row for the same product reads as a from price.
    expect(visibleText(html)).toContain(fillLine(LUBE_PAGE_DRAFT_LINES.fromPrice, { price: '$7.99' }))
  })
})
