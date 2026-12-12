import { describe, expect, it } from 'vitest'
import { addTracking, hasUnrenderedTags, injectPreheader, renderTemplate, TemplateError } from './email-template'

const ctx = {
  properties: { xdipx_addon_1_handle: 'lube', xdipx_addon_1_title: 'Slow <Hands>', xdipx_addons_kind: 'owned' },
  address: '1 Main St, Phoenix AZ',
  unsubscribeUrl: 'https://xdipx.com/email/unsubscribe?t=abc',
  preferencesUrl: 'https://xdipx.com/email/unsubscribe?t=abc',
}

describe('renderTemplate', () => {
  it('fills variables, escaping them in html mode', () => {
    expect(renderTemplate('<p>{{ profile.xdipx_addon_1_title }}</p>', ctx)).toBe('<p>Slow &lt;Hands&gt;</p>')
    expect(renderTemplate('{{ profile.xdipx_addon_1_title }}', ctx, { mode: 'text' })).toBe('Slow <Hands>')
    expect(renderTemplate('{{ organization.full_address }}', ctx)).toBe('1 Main St, Phoenix AZ')
  })

  it('evaluates nested if / else / or / ==', () => {
    const src = '{% if profile.xdipx_addon_1_handle or profile.xdipx_addon_2_handle %}[{% if profile.xdipx_addons_kind == "owned" %}own{% else %}gen{% endif %}{% if profile.xdipx_addon_2_handle %}2{% endif %}]{% endif %}'
    expect(renderTemplate(src, ctx)).toBe('[own]')
    expect(renderTemplate(src, { ...ctx, properties: {} })).toBe('')
  })

  it('reads event, person and first_name, with default fallbacks', () => {
    const flowCtx = { ...ctx, properties: { interest: 'wands' }, event: { ProductName: 'Wand <One>', Price: 49 }, firstName: 'Sam' }
    expect(renderTemplate('{{ event.ProductName|default:"your pick" }}', flowCtx)).toBe('Wand &lt;One&gt;')
    expect(renderTemplate('{{ event.ProductName|default:"your pick" }}', { ...flowCtx, event: {} })).toBe('your pick')
    expect(renderTemplate("{{ event.ProductURL|default:'https://xdipx.com/' }}", flowCtx)).toBe('https://xdipx.com/')
    expect(renderTemplate('{{ event.Price }}', flowCtx)).toBe('49')
    expect(renderTemplate('{% if first_name %}{{ first_name }}, hi{% else %}Hi{% endif %}', flowCtx)).toBe('Sam, hi')
    expect(renderTemplate('{% if first_name %}{{ first_name }}, hi{% else %}Hi{% endif %}', { ...flowCtx, firstName: null })).toBe('Hi')
    expect(renderTemplate('{{ person.interest }}', flowCtx)).toBe('wands')
  })

  it('takes the first matching elif branch', () => {
    const src = '{% if event.T == "a" %}A{% elif event.T == "b" %}B{% elif event.T == "c" %}C{% else %}Z{% endif %}'
    const r = (T: string) => renderTemplate(src, { ...ctx, event: { T } })
    expect([r('a'), r('b'), r('c'), r('d')]).toEqual(['A', 'B', 'C', 'Z'])
    expect(renderTemplate('{% if event.T %}x{% elif event.U %}y{% endif %}', { ...ctx, event: {} })).toBe('')
  })

  it('renders unsubscribe and preferences tags as links', () => {
    const html = renderTemplate("{% unsubscribe 'Unsubscribe' %} · {% manage_preferences 'Email preferences' %}", ctx)
    expect(html).toContain('href="https://xdipx.com/email/unsubscribe?t=abc"')
    expect(html).toContain('>Unsubscribe</a>')
    expect(renderTemplate("{% unsubscribe 'Unsubscribe' %}", ctx, { mode: 'text' })).toBe('Unsubscribe: https://xdipx.com/email/unsubscribe?t=abc')
  })

  it('throws on anything outside the supported subset', () => {
    expect(() => renderTemplate('{% for x in y %}', ctx)).toThrow(TemplateError)
    expect(() => renderTemplate('{{ catalog.item }}', ctx)).toThrow(TemplateError)
    expect(() => renderTemplate('{{ event.ProductName|upper }}', ctx)).toThrow(TemplateError)
    expect(() => renderTemplate('{% elif event.x %}', ctx)).toThrow(TemplateError)
    expect(() => renderTemplate('{% if profile.a %}', ctx)).toThrow(TemplateError)
    expect(() => renderTemplate('{% endif %}', ctx)).toThrow(TemplateError)
  })
})

describe('helpers', () => {
  it('detects leftover tags', () => {
    expect(hasUnrenderedTags('a {{ b }}')).toBe(true)
    expect(hasUnrenderedTags('plain')).toBe(false)
  })

  it('injects a preheader after <body>', () => {
    expect(injectPreheader('<html><body class="x"><p>hi</p></body></html>', 'Peek inside')).toMatch(/<body class="x"><div style="display:none[^"]*">Peek inside<\/div><p>/)
    expect(injectPreheader('<body></body>', null)).toBe('<body></body>')
  })

  it('wraps http links, keeps skipped and mailto links direct, adds the pixel', () => {
    const html = '<body><a href="https://xdipx.com/p?a=1&amp;b=2">x</a><a href="https://xdipx.com/email/unsubscribe?t=abc">u</a><a href="mailto:hello@xdipx.com">m</a></body>'
    const out = addTracking(html, { wrap: (u) => `https://t/c?u=${encodeURIComponent(u)}`, pixelUrl: 'https://t/o.gif', skip: ['https://xdipx.com/email/unsubscribe?t=abc'] })
    expect(out).toContain(`href="https://t/c?u=${encodeURIComponent('https://xdipx.com/p?a=1&b=2')}"`)
    expect(out).toContain('href="https://xdipx.com/email/unsubscribe?t=abc"')
    expect(out).toContain('href="mailto:hello@xdipx.com"')
    expect(out).toMatch(/<img src="https:\/\/t\/o\.gif"[^>]*><\/body>/)
  })
})
