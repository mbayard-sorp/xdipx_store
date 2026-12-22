import { describe, expect, it } from 'vitest'
import { isTopOfHourTick } from './neon-quiet'

describe('isTopOfHourTick', () => {
  it('is true only for the first 15-minute tick of each UTC hour, jitter included', () => {
    expect(isTopOfHourTick(Date.parse('2026-12-15T10:00:00Z'))).toBe(true)
    expect(isTopOfHourTick(Date.parse('2026-12-15T10:02:41Z'))).toBe(true)
    expect(isTopOfHourTick(Date.parse('2026-12-15T10:15:00Z'))).toBe(false)
    expect(isTopOfHourTick(Date.parse('2026-12-15T10:59:59Z'))).toBe(false)
  })
})

describe('secondsUntilNextHour', () => {
  it('lapses on the next UTC :00, with a one-minute floor', async () => {
    const { secondsUntilNextHour } = await import('./neon-quiet')
    expect(secondsUntilNextHour(Date.parse('2026-12-19T10:00:20Z'))).toBe(3580)
    expect(secondsUntilNextHour(Date.parse('2026-12-19T10:37:00Z'))).toBe(1380)
    expect(secondsUntilNextHour(Date.parse('2026-12-19T23:59:30Z'))).toBe(60)
  })
})
