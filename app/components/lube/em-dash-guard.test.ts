// Source guard for the lube picker components: no em dash or en dash in
// anything under app/components/lube/, comments included, because the voice
// charter bans both and these files sit one edit away from customer copy.
// Same text-scan approach as app/components/store/em-dash-guard.test.ts.
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'

const DIR = join(__dirname)

function sourceFiles(): string[] {
  return readdirSync(DIR).filter((f) => /\.(tsx?|md)$/.test(f))
}

describe('em-dash guard (app/components/lube)', () => {
  it.each(sourceFiles())('%s has no em dash or en dash', (file) => {
    const src = readFileSync(join(DIR, file), 'utf8')
    expect(src).not.toMatch(/[\u2013\u2014]/)
  })
})
