import { describe, expect, it } from 'vitest'
import { isAnswered, isLubeNoindex, lubeAnswersKey, lubeUrl, parseLubeAnswers } from './lube-params'

const parse = (qs: string) => parseLubeAnswers(new URLSearchParams(qs))
const roundTrip = (url: string) => lubeUrl(parseLubeAnswers(new URL(url, 'https://xdipx.com').searchParams))

describe('parseLubeAnswers', () => {
  it('returns the empty state for no parameters', () => {
    expect(parse('')).toEqual({ toys: [], claims: [], entry: 'direct' })
  })

  it('reads every whitelisted parameter', () => {
    const a = parse(
      'for=vaginal&with=condoms&feel=thick&flavored=1&sensation=warming&claim=vegan&claim=glycerin_free&need=dryness&brand=Sliquid&entry=footer',
    )
    expect(a).toEqual({
      for: 'vaginal',
      with: 'condoms',
      toys: [],
      feel: 'thick',
      flavored: true,
      sensation: 'warming',
      claims: ['glycerin_free', 'vegan'],
      need: 'dryness',
      brand: 'Sliquid',
      entry: 'footer',
    })
  })

  it('drops invalid values and unknown keys', () => {
    const a = parse('for=elbow&with=spoon&feel=medium&flavored=yes&sensation=hot&claim=safe&need=x&entry=tv&utm_source=ig&foo=bar')
    expect(a).toEqual({ toys: [], claims: [], entry: 'direct' })
  })

  it('accepts mixed case and padding on enum values', () => {
    expect(parse('for=%20Anal%20&with=TOY&material=Silicone').for).toBe('anal')
    expect(parse('for=Anal&with=TOY&material=Silicone')).toMatchObject({ with: 'toy', material: 'silicone' })
  })

  it('takes the first valid value of a single-value key', () => {
    expect(parse('for=nope&for=oral&for=anal').for).toBe('oral')
  })

  it('keeps material only for toy or both with no toy carried', () => {
    expect(parse('with=toy&material=hard').material).toBe('hard')
    expect(parse('with=both&material=soft').material).toBe('soft')
    expect(parse('with=condoms&material=hard').material).toBeUndefined()
    expect(parse('material=hard').material).toBeUndefined()
    expect(parse('with=toy&material=hard&toy=wand-one').material).toBeUndefined()
  })

  it('keeps only a condoms answer on the massage branch', () => {
    expect(parse('for=massage&with=condoms').with).toBe('condoms')
    expect(parse('for=massage&with=both&material=soft')).toMatchObject({ with: 'both' })
    expect(parse('for=massage&with=both&material=soft').material).toBeUndefined()
    expect(parse('for=massage&with=toy&material=silicone').with).toBeUndefined()
    expect(parse('for=massage&with=toy&material=silicone').material).toBeUndefined()
  })

  it('validates, lowercases, dedupes, sorts and caps toy handles', () => {
    expect(parse('toy=Rabbit-Two&toy=rabbit-two&toy=a-wand').toys).toEqual(['a-wand', 'rabbit-two'])
    expect(parse('toy=bad_handle&toy=has%20space&toy=-lead&toy=trail-&toy=a--b&toy=%3Cscript%3E').toys).toEqual([])
    const many = Array.from({ length: 30 }, (_, i) => `toy=t${i}`).join('&')
    expect(parse(many).toys).toHaveLength(10)
  })

  it('drops very long values', () => {
    const long = 'a'.repeat(121)
    expect(parse(`toy=${long}`).toys).toEqual([])
    expect(parse(`toy=${'a'.repeat(120)}`).toys).toHaveLength(1)
    expect(parse(`for=${'vaginal'.repeat(5000)}`).for).toBeUndefined()
    expect(parse(`brand=${'b'.repeat(61)}`).brand).toBeUndefined()
    expect(parse(`brand=${'b'.repeat(100000)}`).brand).toBeUndefined()
  })

  it('survives a flood of repeated keys', () => {
    const flood = Array.from({ length: 5000 }, () => 'claim=vegan').join('&')
    expect(parse(flood).claims).toEqual(['vegan'])
  })

  it('accepts flavored only as 1', () => {
    expect(parse('flavored=1').flavored).toBe(true)
    expect(parse('flavored=true').flavored).toBeUndefined()
    expect(parse('flavored=0').flavored).toBeUndefined()
  })

  it('normalizes brand whitespace and rejects markup', () => {
    expect(parse('brand=%20Pjur%20%20Med%20').brand).toBe('Pjur Med')
    expect(parse('brand=%3Cb%3E').brand).toBeUndefined()
    expect(parse('brand=Dr.%20Bronner%27s').brand).toBe("Dr. Bronner's")
  })
})

describe('lubeUrl', () => {
  it('is /lube with no answers', () => {
    expect(lubeUrl({})).toBe('/lube')
    expect(lubeUrl({ entry: 'direct' })).toBe('/lube')
  })

  it('writes parameters in the fixed order with repeatables sorted', () => {
    expect(
      lubeUrl({ entry: 'pdp', brand: 'Sliquid', claims: ['vegan', 'glycerin_free', 'vegan'], toys: ['b-toy', 'a-toy'], for: 'anal', with: 'toy' }),
    ).toBe('/lube?for=anal&with=toy&toy=a-toy&toy=b-toy&claim=glycerin_free&claim=vegan&brand=Sliquid&entry=pdp')
  })

  it('builds the entry point links', () => {
    expect(lubeUrl({ toys: ['velvet-rabbit'], entry: 'pdp' })).toBe('/lube?toy=velvet-rabbit&entry=pdp')
    expect(lubeUrl({ for: 'anal', entry: 'anal-pdp' })).toBe('/lube?for=anal&entry=anal-pdp')
    expect(lubeUrl({ entry: 'footer' })).toBe('/lube?entry=footer')
  })

  it('drops values the parser would drop', () => {
    expect(lubeUrl({ for: 'massage', with: 'toy' })).toBe('/lube?for=massage')
    expect(lubeUrl({ for: 'massage', with: 'condoms' })).toBe('/lube?for=massage&with=condoms')
    expect(lubeUrl({ with: 'toy', material: 'soft', toys: ['x'] })).toBe('/lube?with=toy&toy=x')
  })

  it('is stable under parse and rebuild', () => {
    const urls = [
      '/lube?entry=cart&toy=Zed&toy=alpha&claim=vegan&for=solo&claim=organic&utm=1&with=both',
      '/lube?brand=Pjur+Med&flavored=1&feel=light&sensation=cooling&need=sensitive',
      '/lube?with=toy&material=unsure',
      '/lube?x=1',
    ]
    for (const u of urls) {
      const once = roundTrip(u)
      expect(roundTrip(once)).toBe(once)
      expect(roundTrip(roundTrip(once))).toBe(once)
    }
    expect(roundTrip('/lube?brand=A%2BB')).toBe('/lube?brand=A%2BB')
  })
})

describe('lubeAnswersKey', () => {
  it('ignores entry and unknown parameters (acceptance test 14)', () => {
    const a = parse('for=oral&with=condoms&entry=footer&utm_source=meta&fbclid=abc')
    const b = parse('with=condoms&for=oral')
    expect(lubeAnswersKey(a)).toBe(lubeAnswersKey(b))
    expect(lubeAnswersKey(a)).toBe('for=oral&with=condoms')
  })

  it('differs when an answer differs', () => {
    expect(lubeAnswersKey(parse('for=oral'))).not.toBe(lubeAnswersKey(parse('for=anal')))
  })

  it('is empty for the unanswered state', () => {
    expect(lubeAnswersKey(parse('entry=compass&ref=x'))).toBe('')
  })
})

describe('isAnswered', () => {
  it('is false with no answers, even with an entry', () => {
    expect(isAnswered(parse(''))).toBe(false)
    expect(isAnswered(parse('entry=footer&gclid=1'))).toBe(false)
  })

  it('is true for any answer, refinement or carried toy', () => {
    for (const qs of ['for=solo', 'with=neither', 'toy=a', 'feel=thick', 'flavored=1', 'sensation=tingling', 'claim=vegan', 'need=conceive', 'brand=Uberlube']) {
      expect(isAnswered(parse(qs))).toBe(true)
    }
  })
})

describe('the page-only step parameter', () => {
  it('is whitelisted and validated', () => {
    expect(parse('step=with').step).toBe('with')
    expect(parse('step=WITH').step).toBe('with')
    expect(parse('step=for').step).toBeUndefined()
    expect(parse('step=%3Cscript%3E').step).toBeUndefined()
  })

  it('is kept only when nothing else is answered', () => {
    expect(parse('step=with&for=anal').step).toBeUndefined()
    expect(parse('step=with&toy=velvet').step).toBeUndefined()
    expect(parse('step=with&entry=pdp').step).toBe('with')
  })

  it('is written by lubeUrl before entry and survives a round trip', () => {
    expect(lubeUrl({ toys: [], claims: [], entry: 'pdp', step: 'with' })).toBe('/lube?step=with&entry=pdp')
    expect(roundTrip('/lube?entry=pdp&step=with&x=1')).toBe('/lube?step=with&entry=pdp')
  })

  it('is left out of the answers key and is not an answer', () => {
    expect(lubeAnswersKey(parse('step=with'))).toBe('')
    expect(isAnswered(parse('step=with'))).toBe(false)
  })

  it('makes the page noindex', () => {
    expect(isLubeNoindex(parse('step=with'))).toBe(true)
    expect(isLubeNoindex(parse('entry=footer'))).toBe(false)
    expect(isLubeNoindex(parse('for=anal'))).toBe(true)
  })
})

describe('the page-only more parameter', () => {
  it('accepts only positive multiples of the page size, capped', () => {
    expect(parse('more=24').more).toBe(24)
    expect(parse('more=48').more).toBe(48)
    for (const bad of ['0', '-24', '25', '24.0', 'abc', '99999', String(24 * 41)]) {
      expect(parse(`more=${bad}`).more, bad).toBeUndefined()
    }
  })

  it('is written before entry, left out of the key, and makes the page noindex', () => {
    const a = parse('for=anal&more=24&entry=pdp')
    expect(lubeUrl(a)).toBe('/lube?for=anal&more=24&entry=pdp')
    expect(lubeAnswersKey(a)).toBe(lubeAnswersKey(parse('for=anal')))
    expect(isAnswered(parse('more=24'))).toBe(false)
    expect(isLubeNoindex(parse('more=24'))).toBe(true)
  })
})
