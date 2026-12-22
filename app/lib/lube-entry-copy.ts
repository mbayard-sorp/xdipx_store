/**
 * Lube picker: every customer-facing word on the entry links.
 *
 * Design: docs/store-team/lube-picker-design.md, sections 9 and 10. Data only,
 * so a copywriter can gate the whole set in one pass. Link labels use the
 * whitelist CTA "Find your fit →". No compatibility claim lives here: the
 * picker page states facts, these lines only point to it.
 *
 * Drafts, pending the voice gate.
 */

export const LUBE_ENTRY_CTA = 'Find your fit →'

export interface LubeEntryLine {
  /** Short lead-in before the link. Empty string means the link stands alone. */
  lead: string
  /** The link label. */
  cta: string
}

export const LUBE_ENTRY_COPY = {
  /** Toy product page, in the pairing zone. */
  pdp: { lead: "Not sure which lube goes with this toy? Tell us what it's made of.", cta: LUBE_ENTRY_CTA },
  /** Douche and enema product pages. "anal" is already answered. */
  analPdp: { lead: 'Planning anal? Two questions find a lube that fits what you use.', cta: LUBE_ENTRY_CTA },
  /** The strip above the Lubricants collection grid. */
  collection: { lead: "Two questions, both skippable, and you'll see a lube that fits.", cta: LUBE_ENTRY_CTA },
  /** Footer link, directly after "Lubricants". A nav row carries the page's name, not a CTA. */
  footer: { lead: '', cta: 'Find your lube' },
  /** The Compass, below the fit card. */
  compass: { lead: 'Want something slick to go with it?', cta: LUBE_ENTRY_CTA },
} as const satisfies Record<string, LubeEntryLine>
