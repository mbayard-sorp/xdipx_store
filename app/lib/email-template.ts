/**
 * Per-recipient rendering for in-house email (migration 139).
 *
 * The daily email HTML (email-blocks.ts) was written for Klaviyo and carries
 * a small set of Klaviyo template tags. This module renders exactly that
 * subset, so the same assembled HTML can go out through our own sender:
 *
 *   {{ profile.X }}                 contact property X, HTML-escaped
 *   {{ organization.full_address }} the store's physical address
 *   {% if A or B %} … {% else %} … {% endif %}   truthiness, `or`, `== "x"`
 *   {% unsubscribe 'Label' %}       a link to our one-click unsubscribe page
 *   {% manage_preferences 'Label' %} the same page (it offers unsubscribe)
 *
 * Anything else throws. Sending a raw `{% … %}` tag to a customer is worse
 * than not sending, so an unknown tag fails the render instead of passing
 * through.
 *
 * Pure: no DB, no network, no secrets. The caller supplies the URLs.
 */

export interface TemplateContext {
  properties: Readonly<Record<string, string | null | undefined>>
  address: string
  unsubscribeUrl: string
  preferencesUrl: string
}

export interface RenderOptions {
  /** 'html' escapes values and renders links; 'text' leaves values raw and renders bare URLs. */
  mode: 'html' | 'text'
}

export class TemplateError extends Error {}

type Node =
  | { kind: 'text'; value: string }
  | { kind: 'var'; expr: string }
  | { kind: 'tag'; name: string; arg: string }
  | { kind: 'if'; cond: string; then: Node[]; else: Node[] }

const TOKEN_RE = /\{%\s*([\s\S]*?)\s*%\}|\{\{\s*([\s\S]*?)\s*\}\}/g

function parse(src: string): Node[] {
  const root: Node[] = []
  // Stack of open if-blocks; `branch` is where children currently go.
  const stack: { node: Extract<Node, { kind: 'if' }>; inElse: boolean }[] = []
  const target = (): Node[] => {
    const top = stack[stack.length - 1]
    if (!top) return root
    return top.inElse ? top.node.else : top.node.then
  }

  let last = 0
  for (const m of src.matchAll(TOKEN_RE)) {
    const idx = m.index ?? 0
    if (idx > last) target().push({ kind: 'text', value: src.slice(last, idx) })
    last = idx + m[0].length

    if (m[2] !== undefined) {
      target().push({ kind: 'var', expr: m[2].trim() })
      continue
    }
    const body = (m[1] ?? '').trim()
    const [name = '', ...rest] = body.split(/\s+/)
    const arg = rest.join(' ')
    if (name === 'if') {
      if (!arg) throw new TemplateError('{% if %} with no condition')
      const node: Extract<Node, { kind: 'if' }> = { kind: 'if', cond: arg, then: [], else: [] }
      target().push(node)
      stack.push({ node, inElse: false })
    } else if (name === 'else') {
      const top = stack[stack.length - 1]
      if (!top || top.inElse) throw new TemplateError('{% else %} without a matching {% if %}')
      top.inElse = true
    } else if (name === 'endif') {
      if (!stack.pop()) throw new TemplateError('{% endif %} without a matching {% if %}')
    } else if (name === 'unsubscribe' || name === 'manage_preferences') {
      target().push({ kind: 'tag', name, arg })
    } else {
      throw new TemplateError(`unsupported template tag: {% ${body} %}`)
    }
  }
  if (stack.length) throw new TemplateError('unclosed {% if %}')
  if (last < src.length) root.push({ kind: 'text', value: src.slice(last) })
  return root
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function lookup(expr: string, ctx: TemplateContext): string {
  if (expr === 'organization.full_address') return ctx.address
  const m = /^profile\.([A-Za-z0-9_]+)$/.exec(expr)
  if (m) return ctx.properties[m[1] as string] ?? ''
  throw new TemplateError(`unsupported template variable: {{ ${expr} }}`)
}

function evalCond(cond: string, ctx: TemplateContext): boolean {
  return cond.split(/\s+or\s+/).some((part) => {
    const eq = /^(\S+)\s*==\s*"([^"]*)"$/.exec(part.trim())
    if (eq) return lookup(eq[1] as string, ctx) === eq[2]
    return lookup(part.trim(), ctx) !== ''
  })
}

/** The quoted label of `{% unsubscribe 'Label' %}`, defaulting to the tag's purpose. */
function tagLabel(arg: string, fallback: string): string {
  const m = /^['"](.*)['"]$/.exec(arg.trim())
  return m ? (m[1] as string) : fallback
}

function renderNodes(nodes: Node[], ctx: TemplateContext, opts: RenderOptions): string {
  let out = ''
  for (const n of nodes) {
    switch (n.kind) {
      case 'text':
        out += n.value
        break
      case 'var': {
        const v = lookup(n.expr, ctx)
        out += opts.mode === 'html' ? escapeHtml(v) : v
        break
      }
      case 'if':
        out += renderNodes(evalCond(n.cond, ctx) ? n.then : n.else, ctx, opts)
        break
      case 'tag': {
        const isUnsub = n.name === 'unsubscribe'
        const url = isUnsub ? ctx.unsubscribeUrl : ctx.preferencesUrl
        const label = tagLabel(n.arg, isUnsub ? 'Unsubscribe' : 'Email preferences')
        out += opts.mode === 'html'
          ? `<a href="${escapeHtml(url)}" target="_blank" style="color:inherit;text-decoration:underline;">${escapeHtml(label)}</a>`
          : `${label}: ${url}`
        break
      }
    }
  }
  return out
}

/** Render one recipient's copy. Throws TemplateError on any tag outside the supported subset. */
export function renderTemplate(src: string, ctx: TemplateContext, opts: RenderOptions = { mode: 'html' }): string {
  return renderNodes(parse(src), ctx, opts)
}

/** True when a string still holds template syntax. The sender refuses to send such a string. */
export function hasUnrenderedTags(s: string): boolean {
  return /\{%|%\}|\{\{|\}\}/.test(s)
}

/** A hidden preheader right after <body>, the inbox preview line Klaviyo used to set from preview_text. */
export function injectPreheader(html: string, previewText: string | null | undefined): string {
  if (!previewText) return html
  const div = `<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:transparent;opacity:0;">${escapeHtml(previewText)}</div>`
  return /<body[^>]*>/i.test(html) ? html.replace(/<body[^>]*>/i, (b) => `${b}${div}`) : `${div}${html}`
}

/**
 * Rewrites every absolute http(s) href through `wrap` for click tracking,
 * and appends an open pixel before </body>. mailto: links and the
 * unsubscribe/preferences links (`skip`) stay direct, so unsubscribing never
 * depends on the tracking route.
 */
export function addTracking(
  html: string,
  opts: { wrap: (url: string) => string; pixelUrl: string; skip: readonly string[] },
): string {
  const skip = new Set(opts.skip.map((u) => escapeHtml(u)))
  const withLinks = html.replace(/href="(https?:\/\/[^"]+)"/g, (whole, raw: string) => {
    if (skip.has(raw)) return whole
    // Hrefs in the HTML are entity-encoded (&amp;); track the real URL.
    const url = raw.replace(/&amp;/g, '&')
    return `href="${escapeHtml(opts.wrap(url))}"`
  })
  const pixel = `<img src="${escapeHtml(opts.pixelUrl)}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0;">`
  return /<\/body>/i.test(withLinks) ? withLinks.replace(/<\/body>/i, `${pixel}</body>`) : `${withLinks}${pixel}`
}
