import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createRoutesStub } from 'react-router'
import type { ReactNode } from 'react'
import { LubeCollectionStrip, LubeCompassLink, LubePdpEntry, lubePdpLinkKind } from './LubeEntryLink'
import { Footer } from '~/components/store/Footer'

function render(node: ReactNode, live: boolean): string {
  const Stub = createRoutesStub([
    {
      id: 'routes/_layout',
      path: '/',
      loader: () => ({ lubePickerLive: live }),
      Component: () => <>{node}</>,
      HydrateFallback: () => null,
    },
  ])
  return renderToStaticMarkup(
    <Stub initialEntries={['/']} hydrationData={{ loaderData: { 'routes/_layout': { lubePickerLive: live } } }} />,
  )
}

function renderPlain(node: ReactNode): string {
  const Stub = createRoutesStub([{ path: '/', Component: () => <>{node}</> }])
  return renderToStaticMarkup(<Stub initialEntries={['/']} />)
}

describe('lubePdpLinkKind', () => {
  it('sends douche and enema pages to the anal answer', () => {
    expect(lubePdpLinkKind('anal', 'douche-enema')).toBe('anal')
    expect(lubePdpLinkKind(undefined, 'douche-enema')).toBe('anal')
  })

  it('carries toys and skips everything else', () => {
    for (const t of ['vibrator', 'dildo', 'anal', 'cock-ring', 'stroker', 'couples', 'harness', 'extender', 'pump']) {
      expect(lubePdpLinkKind(t, null)).toBe('toy')
    }
    for (const t of ['lube', 'bondage', 'wear', 'condom', 'massage', 'wellness', 'sex-machine', '', undefined]) {
      expect(lubePdpLinkKind(t, null)).toBeNull()
    }
  })
})

describe('entry links', () => {
  it('render nothing before launch', () => {
    expect(render(<LubePdpEntry handle="velvet-rabbit" productTypeDial="vibrator" />, false)).toBe('')
    expect(render(<LubeCollectionStrip />, false)).toBe('')
    expect(render(<LubeCompassLink />, false)).toBe('')
  })

  it('render nothing outside the store layout', () => {
    expect(renderPlain(<LubeCompassLink />)).toBe('')
  })

  it('toy page link carries the handle, nofollow, never coral', () => {
    const html = render(<LubePdpEntry handle="velvet-rabbit" productTypeDial="vibrator" />, true)
    expect(html).toContain('href="/lube?toy=velvet-rabbit&amp;entry=pdp"')
    expect(html).toContain('rel="nofollow"')
    expect(html).toContain('Find your fit →')
    expect(html).not.toContain('coral')
  })

  it('douche page link answers anal', () => {
    const html = render(<LubePdpEntry handle="d" productTypeDial="anal" productSubtypeDial="douche-enema" />, true)
    expect(html).toContain('href="/lube?for=anal&amp;entry=anal-pdp"')
    expect(html).toContain('rel="nofollow"')
  })

  it('collection strip and Compass link point at their entries', () => {
    expect(render(<LubeCollectionStrip />, true)).toContain('href="/lube?entry=collection"')
    expect(render(<LubeCompassLink />, true)).toContain('href="/lube?entry=compass"')
  })
})

describe('footer', () => {
  const order = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1])

  it('puts the picker link directly after Lubricants in the fallback row', () => {
    const hrefs = order(renderPlain(<Footer lubePickerLive />))
    const at = hrefs.indexOf('/collections/lubricants')
    expect(hrefs[at + 1]).toBe('/lube?entry=footer')
  })

  it('does the same for CMS links', () => {
    const links = [
      { _key: 'a', label: 'Wands', href: '/collections/wands' },
      { _key: 'b', label: 'Lube', href: '/collections/lubricants' },
      { _key: 'c', label: 'Couples', href: '/collections/couples' },
    ]
    const hrefs = order(renderPlain(<Footer lubePickerLive categoryLinks={links} />))
    const at = hrefs.indexOf('/collections/lubricants')
    expect(hrefs.slice(at, at + 3)).toEqual(['/collections/lubricants', '/lube?entry=footer', '/collections/couples'])
  })

  it('has no picker link before launch', () => {
    expect(renderPlain(<Footer />)).not.toContain('/lube')
  })
})
