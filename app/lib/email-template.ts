/**
 * Per-recipient rendering for in-house email (migration 139).
 *
 * The daily email HTML (email-blocks.ts) and the flow templates
 * (klaviyo-flow-templates.ts, klaviyo-welcome-templates.ts) were written for
 * Klaviyo and carry a small set of Klaviyo template tags. This module renders
 * exactly that subset, so the same HTML can go out through our own sender:
 *
 *   {{ profile.X }} / {{ person.X }} contact property X, HTML-escaped
 *   {{ first_name }}                the contact's first name
 *   {{ event.X }}                   property X of the event that started a flow
 *   {{ X|default:"fallback" }}      the fallback when X is empty
 *   {{ organization.full_address }} the store's physical address
 *   {% if A or B %} … {% elif C %} … {% else %} … {% endif %}
 *                                   truthiness, `or`, `== "x"`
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
  /** The flow trigger's event properties (`event.X`). Absent for campaigns. */
  event?: Readonly<Record<string, unknown>>
  firstName?: string | null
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
  | { kind: 'if'; branches: { cond: string; body: Node[] }[]; else: Node[] }

const TOKEN_RE = /\{%\s*([\s\S]*?)\s*%\}|\{\{\s*([\s\S]*?)\s*\}\}/g

function parse(src: string): Node[] {
  const root: Node[] = []
  // Stack of open if-blocks; children go to the last branch, or to else.
  const stack: { node: Extract<Node, { kind: 'if' }>; inElse: boolean }[] = []
  const target = (): Node[] => {
    const top = stack[stack.length - 1]
    if (!top) return root
    return top.inElse ? top.node.else : (top.node.branches[top.node.branches.length - 1] as { body: Node[] }).body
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
      const node: Extract<Node, { kind: 'if' }> = { kind: 'if', branches: [{ cond: arg, body: [] }], else: [] }
      target().push(node)
      stack.push({ node, inElse: false })
    } else if (name === 'elif') {
      const top = stack[stack.length - 1]
      if (!top || top.inElse) throw new TemplateError('{% elif %} without a matching {% if %}')
      if (!arg) throw new TemplateError('{% elif %} with no condition')
      top.node.branches.push({ cond: arg, body: [] })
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

function stringify(v: unknown): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return ''
}

/** `name|default:"x"` (or 'x'): the variable, and the fallback used when it is empty. */
function splitFilter(expr: string): { name: string; fallback: string | null } {
  const bar = expr.indexOf('|')
  if (bar < 0) return { name: expr.trim(), fallback: null }
  const name = expr.slice(0, bar).trim()
  const filter = expr.slice(bar + 1).trim()
  const m = /^default:\s*(?:"([^"]*)"|'([^']*)')$/.exec(filter)
  if (!m) throw new TemplateError(`unsupported template filter: {{ ${expr} }}`)
  return { name, fallback: m[1] ?? m[2] ?? '' }
}

function lookup(expr: string, ctx: TemplateContext): string {
  const { name, fallback } = splitFilter(expr)
  const value = lookupName(name, ctx)
  return value === '' && fallback !== null ? fallback : value
}

function lookupName(name: string, ctx: TemplateContext): string {
  if (name === 'organization.full_address') return ctx.address
  if (name === 'first_name' || name === 'person.first_name') return ctx.firstName ?? stringify(ctx.properties['first_name'])
  const profile = /^(?:profile|person)\.([A-Za-z0-9_]+)$/.exec(name)
  if (profile) return ctx.properties[profile[1] as string] ?? ''
  const event = /^event\.([A-Za-z0-9_]+)$/.exec(name)
  if (event) return stringify(ctx.event?.[event[1] as string])
  throw new TemplateError(`unsupported template variable: {{ ${name} }}`)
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
      case 'if': {
        const hit = n.branches.find((b) => evalCond(b.cond, ctx))
        out += renderNodes(hit ? hit.body : n.else, ctx, opts)
        break
      }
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
