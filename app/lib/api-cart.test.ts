/**
 * /api/cart: the no-JavaScript redirect branch of add-item, the redirect
 * validator, and the loader's lube suggestion wiring.
 *
 * Lives in app/lib/ so flatRoutes() does not treat it as a route module.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getCartIdFromCookie: vi.fn(),
  setCartCookie: vi.fn(),
  addToCart: vi.fn(),
  createCart: vi.fn(),
  getCart: vi.fn(),
  getCustomerProfile: vi.fn(),
  getAccessoryProducts: vi.fn(),
  checkRateLimit: vi.fn(),
  getCustomerToken: vi.fn(),
  getPinnedAccessoryIds: vi.fn(),
  applyAttributionAttrs: vi.fn(),
  getStoredUTM: vi.fn(),
  fireCapiEvent: vi.fn(),
  getMarketingConsent: vi.fn(),
  lubeCartSuggestion: vi.fn(),
}))

vi.mock('~/lib/cart.server', () => ({ getCartIdFromCookie: mocks.getCartIdFromCookie, setCartCookie: mocks.setCartCookie }))
vi.mock('~/lib/shopify.server', () => ({
  addToCart: mocks.addToCart,
  addLinesToCart: vi.fn(),
  createCart: mocks.createCart,
  getCart: mocks.getCart,
  getCustomerProfile: mocks.getCustomerProfile,
  getAccessoryProducts: mocks.getAccessoryProducts,
  removeFromCart: vi.fn(),
  updateCartLine: vi.fn(),
  toCartUpsell: (p: { handle: string }) => ({ handle: p.handle, projected: true }),
}))
vi.mock('~/lib/bundles.server', () => ({ getBundleByHandle: vi.fn(), bundleCartLines: vi.fn() }))
vi.mock('~/lib/rate-limit.server', () => ({ checkRateLimit: mocks.checkRateLimit, rateLimited: () => new Response(null, { status: 429 }) }))
vi.mock('~/lib/customer-session.server', () => ({ getCustomerToken: mocks.getCustomerToken }))
vi.mock('~/lib/kv.server', () => ({ getPinnedAccessoryIds: mocks.getPinnedAccessoryIds }))
vi.mock('~/lib/emma-cart.server', () => ({ deriveEmmaCartContext: (a: { upsells: unknown[] }) => ({ seen: a.upsells }) }))
vi.mock('~/lib/attribution-cart.server', () => ({ applyAttributionAttrs: mocks.applyAttributionAttrs }))
vi.mock('~/lib/attribution.server', () => ({ getStoredUTM: mocks.getStoredUTM }))
vi.mock('~/lib/meta-capi.server', () => ({ fireCapiEvent: mocks.fireCapiEvent }))
vi.mock('~/lib/consent.server', () => ({ getMarketingConsent: mocks.getMarketingConsent }))
vi.mock('~/lib/klaviyo.server', () => ({ trackAddedToCart: vi.fn() }))
vi.mock('~/lib/klaviyo-flows.server', () => ({ flowEventProps: vi.fn(), handleFromProductId: vi.fn() }))
vi.mock('~/lib/lube-cart.server', () => ({ lubeCartSuggestion: mocks.lubeCartSuggestion }))

import { action, loader } from '~/routes/api.cart'
import { isDocumentRequest, safeRedirectPath } from '~/lib/cart-redirect.server'

// Headers a browser sends for a plain HTML form submission, and for fetch().
const DOCUMENT_HEADERS = { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document', Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' }
const FETCH_HEADERS = { 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty', Accept: '*/*' }

function post(fields: Record<string, string>, headers: Record<string, string>): Promise<unknown> {
  const body = new URLSearchParams(fields)
  const request = new Request('https://xdipx.com/api/cart', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body,
  })
  return action({ request, params: {}, context: {} } as never) as Promise<unknown>
}

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset()
  mocks.checkRateLimit.mockResolvedValue({ ok: true })
  mocks.getCartIdFromCookie.mockReturnValue('gid://shopify/Cart/existing')
  mocks.createCart.mockResolvedValue({ id: 'gid://shopify/Cart/new' })
  mocks.setCartCookie.mockImplementation((id: string) => `cart=${id}; Path=/`)
  mocks.addToCart.mockResolvedValue(undefined)
  mocks.applyAttributionAttrs.mockResolvedValue(undefined)
  mocks.fireCapiEvent.mockResolvedValue('evt-1')
  mocks.getMarketingConsent.mockReturnValue(false)
  mocks.getCustomerToken.mockResolvedValue(null)
})

describe('safeRedirectPath', () => {
  it.each([
    ['/lube?for=anal', '/lube?for=anal'],
    ['/lube?toy=a&toy=b&entry=cart', '/lube?toy=a&toy=b&entry=cart'],
    ['/', '/'],
    ['/products/x#top', '/products/x#top'],
  ])('keeps the same-site path %s', (raw, want) => {
    expect(safeRedirectPath(raw)).toBe(want)
  })

  it.each([
    '',
    'lube',
    '//evil.com',
    '//evil.com/lube',
    '/\\evil.com',
    '\\\\evil.com',
    '/lube\\x',
    'https://evil.com/',
    'javascript:alert(1)',
    ' /lube',
    '/lube\n',
    '/lu\tbe',
    '/lube\u0000',
    '/lube\u007f',
    '/..//evil.com',
    '/' + 'a'.repeat(3000),
  ])('rejects %j', (raw) => {
    expect(safeRedirectPath(raw)).toBe('/')
  })

  it('rejects a non-string', () => {
    expect(safeRedirectPath(null)).toBe('/')
    expect(safeRedirectPath(new File(['x'], 'x.txt'))).toBe('/')
  })
})

describe('isDocumentRequest', () => {
  const req = (h: Record<string, string>) => new Request('https://xdipx.com/api/cart', { method: 'POST', headers: h })
  it('is true for a browser navigation', () => expect(isDocumentRequest(req(DOCUMENT_HEADERS))).toBe(true))
  it('is false for fetch()', () => expect(isDocumentRequest(req(FETCH_HEADERS))).toBe(false))
  it('is false for a same-origin fetch that asks for HTML', () =>
    expect(isDocumentRequest(req({ 'Sec-Fetch-Mode': 'same-origin', Accept: 'text/html' }))).toBe(false))
  it('falls back to Accept without Fetch Metadata', () => {
    expect(isDocumentRequest(req({ Accept: 'text/html' }))).toBe(true)
    expect(isDocumentRequest(req({ Accept: '*/*' }))).toBe(false)
    expect(isDocumentRequest(req({}))).toBe(false)
  })
})

describe('add-item, no-JavaScript form post', () => {
  const fields = { intent: 'add-item', variantId: 'gid://shopify/ProductVariant/1', redirectTo: '/lube?for=anal' }

  it('adds the item exactly as before and answers 303 to redirectTo', async () => {
    const res = (await post(fields, DOCUMENT_HEADERS)) as Response
    expect(res.status).toBe(303)
    expect(res.headers.get('Location')).toBe('/lube?for=anal')
    expect(mocks.addToCart).toHaveBeenCalledWith('gid://shopify/Cart/existing', 'gid://shopify/ProductVariant/1', 1, undefined)
    expect(mocks.applyAttributionAttrs).toHaveBeenCalledTimes(1)
    expect(mocks.fireCapiEvent).toHaveBeenCalledTimes(1)
  })

  it('keeps the new cart cookie on the redirect', async () => {
    mocks.getCartIdFromCookie.mockReturnValue(null)
    const res = (await post(fields, DOCUMENT_HEADERS)) as Response
    expect(res.status).toBe(303)
    expect(res.headers.get('Set-Cookie')).toBe('cart=gid://shopify/Cart/new; Path=/')
  })

  it('sends an unsafe redirectTo to /', async () => {
    const res = (await post({ ...fields, redirectTo: '//evil.com' }, DOCUMENT_HEADERS)) as Response
    expect(res.status).toBe(303)
    expect(res.headers.get('Location')).toBe('/')
  })

  it('still redirects when the add fails', async () => {
    mocks.addToCart.mockRejectedValue(new Error('nope'))
    const res = (await post(fields, DOCUMENT_HEADERS)) as Response
    expect(res.status).toBe(303)
    expect(res.headers.get('Location')).toBe('/lube?for=anal')
  })
})

describe('add-item, unchanged paths', () => {
  it('a fetcher with redirectTo still gets JSON', async () => {
    const res = (await post(
      { intent: 'add-item', variantId: 'gid://shopify/ProductVariant/1', redirectTo: '/lube?for=anal' },
      FETCH_HEADERS,
    )) as Response
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, addToCartEventId: 'evt-1' })
  })

  it('a document post without redirectTo still gets JSON', async () => {
    const res = (await post({ intent: 'add-item', variantId: 'gid://shopify/ProductVariant/1' }, DOCUMENT_HEADERS)) as Response
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, addToCartEventId: 'evt-1' })
  })

  it('a fetcher failure is still a 400 JSON', async () => {
    mocks.addToCart.mockRejectedValue(new Error('nope'))
    const res = (await post({ intent: 'add-item', variantId: 'v', redirectTo: '/lube' }, FETCH_HEADERS)) as Response
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ ok: false, error: 'Could not add item' })
  })

  it('a missing variantId is still the plain object for a fetcher', async () => {
    expect(await post({ intent: 'add-item' }, FETCH_HEADERS)).toEqual({ ok: false, error: 'Missing variantId' })
  })
})

describe('loader, lube suggestion', () => {
  function load() {
    return loader({ request: new Request('https://xdipx.com/api/cart'), params: {}, context: {} } as never) as Promise<Response>
  }

  beforeEach(() => {
    mocks.getCart.mockResolvedValue({ id: 'c', lines: [] })
    mocks.getPinnedAccessoryIds.mockResolvedValue(['p1', 'p2'])
    mocks.getAccessoryProducts.mockResolvedValue([{ handle: 'pinned-lube' }, { handle: 'toy-wash' }])
  })

  it('with no suggestion, the upsells are the pinned accessories as before', async () => {
    mocks.lubeCartSuggestion.mockImplementation(async (_c: unknown, ups: unknown[]) => ({ pick: null, upsells: ups }))
    const body = await (await load()).json()
    expect(body.upsells).toEqual([
      { handle: 'pinned-lube', projected: true },
      { handle: 'toy-wash', projected: true },
    ])
    expect(body.emma.seen).toEqual([{ handle: 'pinned-lube' }, { handle: 'toy-wash' }])
  })

  it('a pick leads the upsells and filtered lubes reach neither the rail nor Emma', async () => {
    const pick = { handle: 'plain-water', reason: 'r', more: { href: '/lube?toy=t&entry=cart', label: 'm' } }
    mocks.lubeCartSuggestion.mockResolvedValue({ pick, upsells: [{ handle: 'toy-wash' }] })
    const body = await (await load()).json()
    expect(body.upsells).toEqual([pick, { handle: 'toy-wash', projected: true }])
    expect(body.emma.seen).toEqual([{ handle: 'toy-wash' }])
  })
})
