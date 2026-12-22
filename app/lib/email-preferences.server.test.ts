import { describe, expect, it, vi } from 'vitest'

vi.mock('./db.server', () => ({ db: {} }))
vi.mock('./email-sender.server', () => ({
  normalizeEmail: (e: string) => e.trim().toLowerCase(),
  removeFromList: vi.fn(),
  suppressEmail: vi.fn(),
  upsertContact: vi.fn(),
}))

import { preferenceListsFromEnv, resolvePreferences } from './email-preferences.server'

const LISTS = [{ listId: 'DD' }, { listId: 'WL', waitlist: true }]

describe('resolvePreferences', () => {
  it('turns on the lists the contact is a member of', () => {
    const m = resolvePreferences(LISTS, ['DD'], true)
    expect(m.get('DD')).toBe(true)
    expect(m.get('WL')).toBe(false)
  })

  it('counts a per-product waitlist as the waitlist row', () => {
    const m = resolvePreferences(LISTS, ['waitlist:gawk-gawk-3000'], true)
    expect(m.get('WL')).toBe(true)
    expect(m.get('DD')).toBe(false)
  })

  it('shows everything off for an unsubscribed or suppressed contact', () => {
    const m = resolvePreferences(LISTS, ['DD', 'WL'], false)
    expect([...m.values()]).toEqual([false, false])
  })
})

describe('preferenceListsFromEnv', () => {
  it('reads the two Klaviyo list ids and skips unset ones', () => {
    expect(preferenceListsFromEnv({ KLAVIYO_LIST_ID_DAILY_DEAL: 'DD' } as NodeJS.ProcessEnv)).toEqual({ dailyDeal: 'DD' })
    expect(preferenceListsFromEnv({ KLAVIYO_LIST_ID_DAILY_DEAL: 'DD', KLAVIYO_LIST_ID_WAITLIST: 'WL' } as NodeJS.ProcessEnv)).toEqual({ dailyDeal: 'DD', waitlist: 'WL' })
  })
})
