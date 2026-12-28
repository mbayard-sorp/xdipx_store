import { describe, expect, it } from 'vitest'
import { loader } from '~/routes/[robots.txt]'

/** Google's matching: longest matching rule wins, a tie goes to Allow. */
function allowed(body: string, path: string): boolean {
  const block = body.split('\n\n').find(b => b.startsWith('User-agent: *'))!
  let best = { length: -1, allow: true }
  for (const line of block.split('\n')) {
    const m = /^(Allow|Disallow): (\S+)$/.exec(line)
    if (!m) continue
    const [, kind, rule] = m as unknown as [string, string, string]
    const re = new RegExp('^' + rule.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*'))
    if (!re.test(path)) continue
    const allow = kind === 'Allow'
    if (rule.length > best.length || (rule.length === best.length && allow)) best = { length: rule.length, allow }
  }
  return best.allow
}

describe('robots.txt', () => {
  it('allows every request a public page makes while it loads', async () => {
    const body = await (await loader()).text()
    for (const path of [
      '/api/cart.data',
      '/api/session.data',
      '/api/emma-tagline',
      '/api/emma-discovery.data',
      '/api/emma-encouragement.data',
      '/api/discovery.data',
      '/collections/wicked.data',
      '/products/anything',
    ]) expect(allowed(body, path), path).toBe(true)
  })

  it('still blocks private surfaces', async () => {
    const body = await (await loader()).text()
    for (const path of ['/admin', '/account/login', '/api/generate-copy', '/cron/x', '/__manifest'])
      expect(allowed(body, path), path).toBe(false)
  })
})
