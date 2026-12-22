/**
 * No-JavaScript cart posts (lube picker design, acceptance test 16).
 *
 * A plain HTML form that posts to /api/cart with a hidden `redirectTo` should
 * land the shopper back on a page, not on a JSON body. React Router fetchers
 * and <Form> submissions must keep getting JSON.
 *
 * Telling them apart: React Router sends fetcher and <Form> submissions with
 * window.fetch to `/api/cart.data`, and the server strips the `.data` suffix
 * before the action runs, so the action cannot see it in `request.url`. It
 * adds no header of its own either. What does differ is what the browser
 * sends: a document form post is a navigation (`Sec-Fetch-Mode: navigate`)
 * and asks for HTML; a fetch() is `Sec-Fetch-Mode: cors` or `same-origin`
 * with `Accept: *` by default. Browsers without Fetch Metadata fall back to
 * the Accept header.
 */

/** True for a browser document navigation, false for fetch() and data requests. */
export function isDocumentRequest(request: Request): boolean {
  const mode = request.headers.get('Sec-Fetch-Mode')
  if (mode) return mode.toLowerCase() === 'navigate'
  const accept = request.headers.get('Accept') ?? ''
  return /\btext\/html\b/i.test(accept)
}

const MAX_REDIRECT_LENGTH = 2048
// Control characters, whitespace and backslashes. Browsers treat "\" as "/",
// so "/\evil.com" would leave the site.
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f\s\\]/

/**
 * A same-site path, or "/". Accepts only a value that starts with exactly one
 * "/" and resolves to the same origin. Rejects "//host", backslashes, schemes,
 * control characters and whitespace.
 */
export function safeRedirectPath(raw: unknown): string {
  if (typeof raw !== 'string') return '/'
  if (raw.length === 0 || raw.length > MAX_REDIRECT_LENGTH) return '/'
  if (!raw.startsWith('/') || raw.startsWith('//')) return '/'
  if (UNSAFE.test(raw)) return '/'
  try {
    const base = 'https://redirect.invalid'
    const url = new URL(raw, base)
    if (url.origin !== base) return '/'
    const out = `${url.pathname}${url.search}${url.hash}`
    return out.startsWith('/') && !out.startsWith('//') ? out : '/'
  } catch {
    return '/'
  }
}
