// @vitest-environment jsdom
/**
 * The add-to-cart with JavaScript on (acceptance test 16, progressive path):
 * the form submits through a fetcher, the page does not navigate, and the
 * success and refusal paths both reach the UI. The no-JavaScript form post is
 * covered in LubePickerPage.test.tsx and app/lib/api-cart.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createRoutesStub, useLocation } from 'react-router'

// The React Router Vite plugin adds its HMR preamble check to every .tsx module
// in a DOM environment; there is no dev server here, so mark it installed.
vi.hoisted(() => {
  const w = window as unknown as Record<string, unknown>
  w.__vite_plugin_react_preamble_installed__ = true
  w.$RefreshReg$ = () => {}
  w.$RefreshSig$ = () => (type: unknown) => type
})

const analytics = vi.hoisted(() => ({
  trackAddToCart: vi.fn(),
  trackPickerPickAdd: vi.fn(),
  trackPickerPairingAdd: vi.fn(),
}))
vi.mock('~/lib/analytics.client', () => analytics)

import { FIXED_LINES, LUBE_COPY_DEFAULTS } from '~/lib/lube-lines'
import type { LubeResultProduct } from '~/lib/lube-types'
import type { LubeFacts } from '~/lib/lube-facts'
import type { LubeCopy } from '~/lib/lube-config.server'
import { LubeAddToCart } from './LubeAddToCart'

// Built inline: the shared fixtures import server modules, which a jsdom test may not.
const copy = { ...LUBE_COPY_DEFAULTS, pairingReasons: {} } as unknown as LubeCopy
const URL_ = '/lube?for=anal'
const ITEM: LubeResultProduct = {
  product: {
    handle: 'silk-water',
    id: 'gid://shopify/Product/1',
    title: 'Silk Water',
    brand: 'Maker',
    imageUrl: null,
    price: '12.00',
    inStock: true,
    stock: 20,
    variants: [
      { id: 'gid://shopify/ProductVariant/11', sizeLabel: '2 oz', price: '12.00', available: true, productHandle: 'silk-water' },
      { id: 'gid://shopify/ProductVariant/12', sizeLabel: '4 oz', price: '18.00', available: true, productHandle: 'silk-water' },
    ],
    sizesReliable: true,
    facts: {} as LubeFacts,
    factLine: 'Water-based.',
  },
  factRows: [],
  makerLabeled: true,
  defaultVariantIndex: 1,
}

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  vi.clearAllMocks()
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

async function pickFor(_query: string): Promise<{ item: LubeResultProduct; url: string }> {
  return { item: ITEM, url: URL_ }
}

async function mount(item: LubeResultProduct, redirectTo: string, reply: unknown, onRefused?: () => void) {
  const posts: FormData[] = []
  const paths: string[] = []
  function Probe() {
    paths.push(useLocation().pathname)
    return null
  }
  const Stub = createRoutesStub([
    {
      path: '/lube',
      Component: () => (
        <>
          <Probe />
          <LubeAddToCart item={item} copy={copy} redirectTo={redirectTo} entry="direct" answersKey="for=anal" {...(onRefused ? { onRefused } : {})} />
        </>
      ),
    },
    {
      path: '/api/cart',
      action: async ({ request }) => {
        posts.push(await request.formData())
        return reply
      },
    },
  ])
  await act(async () => root.render(<Stub initialEntries={['/lube']} />))
  return { posts, paths }
}

async function submit() {
  const form = container.querySelector('form') as HTMLFormElement
  await act(async () => form.requestSubmit())
}

describe('add-to-cart with JavaScript', () => {
  it('posts through the fetcher, stays on the page, and fires the cart-added event and both analytics calls', async () => {
    const { item, url } = await pickFor('?for=anal')
    const added = vi.fn()
    window.addEventListener('xdipx:cart-added', added)
    const { posts, paths } = await mount(item, url, { ok: true, addToCartEventId: 'e1' })

    await submit()
    await vi.waitFor(() => expect(added).toHaveBeenCalledTimes(1))
    window.removeEventListener('xdipx:cart-added', added)

    expect(posts).toHaveLength(1)
    expect(posts[0]!.get('intent')).toBe('add-item')
    expect(posts[0]!.get('redirectTo')).toBe(url)
    expect(posts[0]!.get('variantId')).toBe(item.product.variants[item.defaultVariantIndex]!.id)
    // No navigation: the page never left /lube.
    expect(new Set(paths)).toEqual(new Set(['/lube']))
    expect(analytics.trackAddToCart).toHaveBeenCalledTimes(1)
    expect(analytics.trackPickerPickAdd).toHaveBeenCalledWith(expect.objectContaining({ handle: item.product.handle, answersKey: 'for=anal' }))
  })

  it('a refusal calls onRefused and fires no add event', async () => {
    const { item, url } = await pickFor('?for=anal')
    const added = vi.fn()
    const refused = vi.fn()
    window.addEventListener('xdipx:cart-added', added)
    await mount(item, url, { ok: false, error: 'Could not add item' }, refused)

    await submit()
    await vi.waitFor(() => expect(refused).toHaveBeenCalledTimes(1))
    window.removeEventListener('xdipx:cart-added', added)
    expect(added).not.toHaveBeenCalled()
    expect(analytics.trackPickerPickAdd).not.toHaveBeenCalled()
  })

  it('a refusal with no fallback shows the sold-out line in place', async () => {
    const { item, url } = await pickFor('?for=anal')
      const Stub = createRoutesStub([
      {
        path: '/lube',
        Component: () => <LubeAddToCart item={item} copy={copy} redirectTo={url} entry="direct" answersKey="" refusedNote />,
      },
      { path: '/api/cart', action: async () => ({ ok: false }) },
    ])
    await act(async () => root.render(<Stub initialEntries={['/lube']} />))
    await submit()
    await vi.waitFor(() => expect(container.textContent).toContain(FIXED_LINES.staleSoldOut))
  })

  it('renders the size label once', async () => {
    const { item, url } = await pickFor('?for=anal')
    await mount(item, url, { ok: true })
      const count = (container.textContent ?? '').split(copy.size).length - 1
    expect(count).toBe(1)
  })
})
