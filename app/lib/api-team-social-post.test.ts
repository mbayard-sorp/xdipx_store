/**
 * Guard tests for POST /api/team/social-post's `draft` op X-media preflight
 * (ticket #4140, split from #4131). The pre-publish gate blocks a media-less X
 * post, so the write path must refuse one too — failing closed like the
 * voiceGate check. The rule is X-scoped; other platforms keep their existing
 * draft behavior (their media requirement is enforced at the gate).
 *
 * Lives in app/lib rather than next to the route: anything in app/routes is
 * picked up by flatRoutes/typegen as a route module, tests included.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const createDraftMock = vi.hoisted(() => vi.fn())
const voiceGateMock = vi.hoisted(() => vi.fn())
const reworkParseMock = vi.hoisted(() => vi.fn())
const reworkMock = vi.hoisted(() => vi.fn())
const markStaleMock = vi.hoisted(() => vi.fn())

const getValveMock = vi.hoisted(() => vi.fn().mockResolvedValue(false))

// Ticket #11311: every draft's mediaUrls/posterUrl must resolve to a real
// library row. Defaults to "yes, it's a member" so every pre-existing test
// below (none of which cares about this check) keeps passing; the dedicated
// describe block flips it to false per-url to exercise the rejection.
const isLibraryMemberMock = vi.hoisted(() => vi.fn().mockResolvedValue(true))
const tryMarkPickedMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
vi.mock('~/lib/social-asset-library.server', () => ({
  isLibraryMember: isLibraryMemberMock,
  tryMarkPickedByUrls: tryMarkPickedMock,
}))

// Ticket #24818: the pairing-presence preflight resolves a draft's
// shopifyProductId to its xdipx.product_type_dial via a dynamic import of
// shopify.server. Defaults to "no deal found" (null) so every pre-existing
// test above (none of which cares about this check) keeps passing; the
// dedicated describe block below sets a productTypeDial per case.
const getDealByShopifyIdMock = vi.hoisted(() => vi.fn().mockResolvedValue(null))
vi.mock('~/lib/shopify.server', () => ({
  getDealByShopifyId: getDealByShopifyIdMock,
}))

vi.mock('~/lib/team.server', () => ({
  assertTeamAuth: vi.fn(),
  createDraftSocialPost: createDraftMock,
  listSocialPosts: vi.fn().mockResolvedValue([]),
  getSocialFrequencies: vi.fn().mockResolvedValue({}),
  getValve: getValveMock,
  VALVE_KEYS: {
    socialAutopost: 'social_team_autopost',
    instagramAutopublish: 'instagram_autopublish_enabled',
    xAutopublish: 'x_autopublish_enabled',
  },
}))
vi.mock('~/lib/team-keys', () => ({
  SOCIAL_PLATFORMS: ['x', 'instagram', 'tiktok', 'facebook', 'youtube', 'linkedin'],
  SOCIAL_REVIEW_STATUSES: ['pending_review', 'approved', 'needs_changes', 'rejected'],
}))
vi.mock('~/lib/social-voice-gate.server', () => ({ parseVoiceGateVerdict: voiceGateMock }))
vi.mock('~/lib/social-publish-approve.server', () => ({
  applyPublishGateVerdict: vi.fn(),
  parsePublishGateVerdict: vi.fn(),
  parseReworkInput: reworkParseMock,
  reworkSocialPost: reworkMock,
  markStaleSocialPostRejected: markStaleMock,
}))
vi.mock('~/lib/social-engagement.server', () => ({
  captureSocialEngagement: vi.fn().mockResolvedValue([]),
  captureInstagramAccount: vi.fn().mockResolvedValue({}),
  rankBySaves: (r: unknown[]) => r,
}))
const mixReportMock = vi.hoisted(() => vi.fn())
vi.mock('~/lib/social-mix-report.server', () => ({
  getSocialMixReport: mixReportMock,
  formatSocialMixReportLines: (report: unknown) => [`[mix-report] stub for ${JSON.stringify(report)}`],
}))

import { action } from '~/routes/api.team.social-post'

function post(body: Record<string, unknown>): Promise<Response> {
  const request = new Request('http://localhost/api/team/social-post', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return action({ request, params: {}, context: {} } as never) as Promise<Response>
}

const voiceGate = { verdict: 'PASS', reviewer: 'emma-empathy-reviewer' }

beforeEach(() => {
  vi.clearAllMocks()
  voiceGateMock.mockReturnValue({ ok: true, verdict: voiceGate })
  createDraftMock.mockResolvedValue({ id: 42, deduped: false })
  isLibraryMemberMock.mockResolvedValue(true)
  tryMarkPickedMock.mockResolvedValue(undefined)
  getDealByShopifyIdMock.mockResolvedValue(null)
})

describe('draft op — X media preflight', () => {
  it('rejects an X draft with no mediaUrls', async () => {
    const res = await post({ op: 'draft', platform: 'x', tweetText: 'A fresh line about the wand', voiceGate })
    expect(res.status).toBe(400)
    expect(await res.text()).toMatch(/mediaUrls/)
    expect(createDraftMock).not.toHaveBeenCalled()
  })

  it('rejects an X draft with an empty mediaUrls array', async () => {
    const res = await post({ op: 'draft', platform: 'x', tweetText: 'A fresh line', voiceGate, mediaUrls: [] })
    expect(res.status).toBe(400)
    expect(createDraftMock).not.toHaveBeenCalled()
  })

  it('accepts an X draft that carries a media URL and alt text', async () => {
    const res = await post({
      op: 'draft', platform: 'x', tweetText: 'A fresh line', voiceGate,
      mediaUrls: ['https://cdn.shopify.com/files/social-x-scene-20260818.jpg'],
      altText: 'The wand resting on a folded towel in morning light.',
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: 42, deduped: false })
    expect(createDraftMock).toHaveBeenCalledWith(expect.objectContaining({
      platform: 'x',
      mediaUrls: ['https://cdn.shopify.com/files/social-x-scene-20260818.jpg'],
    }))
  })

  it('leaves non-X drafts unchanged (Instagram media is gated elsewhere, not at write time)', async () => {
    const res = await post({ op: 'draft', platform: 'instagram', tweetText: 'IG caption', voiceGate })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalledWith(expect.objectContaining({ platform: 'instagram' }))
  })

  it('still fails closed on the voice gate before reaching the media preflight', async () => {
    voiceGateMock.mockReturnValue({ ok: false, status: 400, error: 'Bad Request: voiceGate must be an object' })
    const res = await post({ op: 'draft', platform: 'x', tweetText: 'no gate' })
    expect(res.status).toBe(400)
    expect(createDraftMock).not.toHaveBeenCalled()
  })
})

// Ticket #5486: a media-bearing Instagram or X draft born with no alt text is a
// guaranteed-REVISE row (alt text is a hard rule since 2026-08-22 and the
// publish gate REVISEs it), so refuse it at write time, the same fail-closed
// shape as the voiceGate and X-media checks.
describe('draft op — alt-text preflight (#5486)', () => {
  const igMedia = ['https://cdn.shopify.com/files/ig-scene.jpg']

  it('rejects a media-bearing Instagram draft with no altText', async () => {
    const res = await post({ op: 'draft', platform: 'instagram', tweetText: 'IG caption', voiceGate, mediaUrls: igMedia })
    expect(res.status).toBe(400)
    expect(await res.text()).toMatch(/altText/)
    expect(createDraftMock).not.toHaveBeenCalled()
  })

  it('rejects a media-bearing Instagram draft with a blank/whitespace altText', async () => {
    const res = await post({ op: 'draft', platform: 'instagram', tweetText: 'IG caption', voiceGate, mediaUrls: igMedia, altText: '   ' })
    expect(res.status).toBe(400)
    expect(createDraftMock).not.toHaveBeenCalled()
  })

  it('rejects a media-bearing X draft with no altText (after the X-media check passes)', async () => {
    const res = await post({ op: 'draft', platform: 'x', tweetText: 'X caption', voiceGate, mediaUrls: ['https://cdn.shopify.com/files/x-scene.jpg'] })
    expect(res.status).toBe(400)
    expect(await res.text()).toMatch(/altText/)
    expect(createDraftMock).not.toHaveBeenCalled()
  })

  it('accepts a media-bearing Instagram draft that carries altText', async () => {
    const res = await post({ op: 'draft', platform: 'instagram', tweetText: 'IG caption', voiceGate, mediaUrls: igMedia, altText: 'A cast member holds the toy in warm light.' })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalled()
  })

  it('leaves a media-less Instagram draft alone (no image, no alt-text requirement)', async () => {
    const res = await post({ op: 'draft', platform: 'instagram', tweetText: 'text-only IG', voiceGate })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalled()
  })

  it('does not require alt text on other platforms (LinkedIn media with no altText passes)', async () => {
    const res = await post({ op: 'draft', platform: 'linkedin', tweetText: 'LI post', voiceGate, mediaUrls: ['https://cdn.shopify.com/files/li-scene.jpg'] })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalled()
  })
})

// Ticket #13739: a product-featuring Instagram/X draft with no Writers Room
// story line is "a cast member holding a product up in an empty room" —
// exactly what rows 384/395 shipped with an empty imageBrief. Ticket #20000
// (post #564) narrowed this to drafts that actually carry a cast/body-zone
// frame (bodyZone/cropScale set, or postType:'campaign'), so these fixtures
// carry `bodyZone` to stand in for a real cast scene; the no-cast New-in
// carousel exemption has its own describe block below.
describe('draft op — Writers Room story-line preflight (ticket #13739)', () => {
  const igMedia = ['https://cdn.shopify.com/files/ig-scene.jpg']
  const altText = 'A cast member holds the toy in warm light.'
  const bodyZone = 'hip-hollow'
  const storyLine =
    'STORY LINE womanizer-next-sage, jade\n' +
    '  Moment: ANTICIPATION. Jade is about to start her evening wind-down.\n' +
    '  Set: her bed, with a warm lamp and a half-folded throw blanket.\n' +
    '  Cue: the lamp light.\n'

  it('rejects a cast-scene Instagram draft with no imageBrief at all', async () => {
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'IG caption', voiceGate, mediaUrls: igMedia, altText,
      shopifyProductId: 'gid://shopify/Product/1', bodyZone,
    })
    expect(res.status).toBe(400)
    expect(await res.text()).toMatch(/STORY LINE/)
    expect(createDraftMock).not.toHaveBeenCalled()
  })

  it('rejects a cast-scene X draft whose imageBrief has no STORY LINE block', async () => {
    const res = await post({
      op: 'draft', platform: 'x', tweetText: 'X caption', voiceGate, mediaUrls: igMedia, altText,
      shopifyProductId: 'gid://shopify/Product/1', cropScale: 'close', imageBrief: 'a cast member holding the toy in a kitchen',
    })
    expect(res.status).toBe(400)
    expect(createDraftMock).not.toHaveBeenCalled()
  })

  it('rejects a postType:campaign draft with no bodyZone/cropScale and no STORY LINE block', async () => {
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'IG caption', voiceGate, mediaUrls: igMedia, altText,
      shopifyProductId: 'gid://shopify/Product/1', postType: 'campaign',
    })
    expect(res.status).toBe(400)
    expect(createDraftMock).not.toHaveBeenCalled()
  })

  it('accepts a cast-scene Instagram draft with a well-formed STORY LINE block', async () => {
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'IG caption', voiceGate, mediaUrls: igMedia, altText,
      shopifyProductId: 'gid://shopify/Product/1', bodyZone, imageBrief: storyLine,
    })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalled()
  })

  it('does not require a story line on a non-product draft', async () => {
    const res = await post({ op: 'draft', platform: 'instagram', tweetText: 'no product here', voiceGate, mediaUrls: igMedia, altText })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalled()
  })

  it('does not require a story line on a video-fanout draft (videoJobId set)', async () => {
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'video clip still', voiceGate, mediaUrls: igMedia, altText,
      shopifyProductId: 'gid://shopify/Product/1', bodyZone, videoJobId: 42,
    })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalled()
  })

  it('does not require a story line on other platforms (LinkedIn)', async () => {
    const res = await post({
      op: 'draft', platform: 'linkedin', tweetText: 'LI post', voiceGate, mediaUrls: igMedia,
      shopifyProductId: 'gid://shopify/Product/1', bodyZone,
    })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalled()
  })
})

// Ticket #20000 (post #564): the Step 2.9a New-in carousel is a documented
// no-cast packshot/typographic format that records its hook product as
// shopifyProductId purely for cooldown/mix-report tracking, never a cast
// scene with a story to tell. A row with no bodyZone/cropScale and no
// postType:'campaign' is exempt from the story-line preflight even with no
// imageBrief at all.
describe('draft op — Writers Room story-line preflight exempts no-cast rows (ticket #20000)', () => {
  const cardMedia = ['https://cdn.shopify.com/files/social-card-plate-1.jpg']
  const altText = 'A typographic card.'

  it('accepts a shopifyProductId-bearing New-in carousel draft with no imageBrief and no cast signal', async () => {
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'New-in caption', voiceGate, mediaUrls: cardMedia, altText,
      shopifyProductId: 'gid://shopify/Product/1', postType: 'new_in',
    })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalled()
  })

  it('accepts the same shape on X', async () => {
    const res = await post({
      op: 'draft', platform: 'x', tweetText: 'New-in caption', voiceGate, mediaUrls: cardMedia, altText,
      shopifyProductId: 'gid://shopify/Product/1', postType: 'new_in',
    })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalled()
  })
})

// Ticket #24818 (second recurrence of rows 599/610): a toy-category draft
// with no lube keyword and no pairingNoneReason used to reach op:'draft'
// successfully, burn a full publish-gate cycle, and only then BLOCK on
// pairing-missing. Refusing it here mirrors the gate's own
// `pairingPresenceSatisfied` predicate (social-publish-gate.server.ts).
describe('draft op — pairing-presence preflight (ticket #24818)', () => {
  const igMedia = ['https://cdn.shopify.com/files/ig-scene.jpg']
  const altText = 'A cast member holds the toy in warm light.'

  it('rejects a toy-category Instagram draft with no lube mention and no pairingNoneReason', async () => {
    getDealByShopifyIdMock.mockResolvedValue({ productTypeDial: 'vibrator' })
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'A caption naming no compatible item', voiceGate,
      mediaUrls: igMedia, altText, shopifyProductId: 'gid://shopify/Product/1',
    })
    expect(res.status).toBe(400)
    expect(await res.text()).toMatch(/pairing|lubricant/i)
    expect(createDraftMock).not.toHaveBeenCalled()
  })

  it('rejects the same shape on X', async () => {
    getDealByShopifyIdMock.mockResolvedValue({ productTypeDial: 'dildo' })
    const res = await post({
      op: 'draft', platform: 'x', tweetText: 'A caption naming no compatible item', voiceGate,
      mediaUrls: igMedia, altText, shopifyProductId: 'gid://shopify/Product/1',
    })
    expect(res.status).toBe(400)
    expect(createDraftMock).not.toHaveBeenCalled()
  })

  it('accepts a toy-category draft whose caption names a lube', async () => {
    getDealByShopifyIdMock.mockResolvedValue({ productTypeDial: 'vibrator' })
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'Pair it with a water-based lube', voiceGate,
      mediaUrls: igMedia, altText, shopifyProductId: 'gid://shopify/Product/1',
    })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalled()
  })

  it('accepts a toy-category draft that supplies pairingNoneReason instead', async () => {
    getDealByShopifyIdMock.mockResolvedValue({ productTypeDial: 'vibrator' })
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'A caption naming no compatible item', voiceGate,
      mediaUrls: igMedia, altText, shopifyProductId: 'gid://shopify/Product/1',
      pairingNoneReason: 'external-only feature post, no internal use implied',
    })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalled()
  })

  it('leaves a non-pairing-required type dial alone (lube itself)', async () => {
    getDealByShopifyIdMock.mockResolvedValue({ productTypeDial: 'lube' })
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'A caption naming no compatible item', voiceGate,
      mediaUrls: igMedia, altText, shopifyProductId: 'gid://shopify/Product/1',
    })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalled()
  })

  it('leaves a draft with no shopifyProductId alone', async () => {
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'A caption naming no compatible item', voiceGate,
      mediaUrls: igMedia, altText,
    })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalled()
    expect(getDealByShopifyIdMock).not.toHaveBeenCalled()
  })

  it('leaves other platforms alone even for a toy product (LinkedIn)', async () => {
    getDealByShopifyIdMock.mockResolvedValue({ productTypeDial: 'vibrator' })
    const res = await post({
      op: 'draft', platform: 'linkedin', tweetText: 'A caption naming no compatible item', voiceGate,
      shopifyProductId: 'gid://shopify/Product/1',
    })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalled()
  })

  it('fails open when the type-dial lookup throws (cannot tell, not a violation)', async () => {
    getDealByShopifyIdMock.mockRejectedValue(new Error('network error'))
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'A caption naming no compatible item', voiceGate,
      mediaUrls: igMedia, altText, shopifyProductId: 'gid://shopify/Product/1',
    })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalled()
  })
})

// Ticket #11311 (split from #11302): a drafted url that resolves to no real
// social_media_assets row must be refused at write time, not discovered days
// later as a confusing vision-verdict gate block. Row 306's actual failure
// mode — the right scene suffix, the wrong product handle prefix — is the
// mismatched-prefix case below; a url nobody ever generated at all is the
// second.
describe('draft op — library-membership preflight (#11311)', () => {
  const mismatchedPrefixUrl =
    'https://cdn.shopify.com/s/files/1/0761/6872/4651/files/social-womanizer-beauty-lilac-cast-playful-idle-20260923-2.jpg'
  const neverGeneratedUrl = 'https://cdn.shopify.com/s/files/1/0761/6872/4651/files/social-totally-invented-scene.jpg'

  it('rejects a mediaUrls entry with the right scene suffix but the wrong product prefix (row 306\'s actual failure)', async () => {
    isLibraryMemberMock.mockResolvedValue(false)
    const res = await post({
      op: 'draft', platform: 'x', tweetText: 'Some afternoons', voiceGate,
      mediaUrls: [mismatchedPrefixUrl], altText: 'A cast member with the toy.',
    })
    expect(res.status).toBe(400)
    const body = await res.text()
    expect(body).toMatch(/no social_media_assets row indexes/)
    expect(body).toContain(mismatchedPrefixUrl)
    expect(createDraftMock).not.toHaveBeenCalled()
  })

  it('rejects a mediaUrls entry that was never generated at all', async () => {
    isLibraryMemberMock.mockResolvedValue(false)
    const res = await post({
      op: 'draft', platform: 'x', tweetText: 'caption', voiceGate,
      mediaUrls: [neverGeneratedUrl], altText: 'alt',
    })
    expect(res.status).toBe(400)
    expect(createDraftMock).not.toHaveBeenCalled()
  })

  it('rejects a posterUrl with no matching library row, even when mediaUrls is clean', async () => {
    isLibraryMemberMock.mockImplementation(async (u: string) => u !== neverGeneratedUrl)
    const res = await post({
      op: 'draft', platform: 'x', tweetText: 'video post', voiceGate,
      mediaUrls: ['https://cdn.shopify.com/files/social-real-scene.jpg'], altText: 'alt',
      posterUrl: neverGeneratedUrl,
    })
    expect(res.status).toBe(400)
    expect(createDraftMock).not.toHaveBeenCalled()
  })

  it('accepts a draft whose mediaUrls all resolve to real library rows', async () => {
    const res = await post({
      op: 'draft', platform: 'x', tweetText: 'caption', voiceGate,
      mediaUrls: ['https://cdn.shopify.com/files/social-real-scene.jpg'], altText: 'alt',
    })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalled()
  })

  it('skips the check entirely for a text-only draft with no mediaUrls and no posterUrl', async () => {
    const res = await post({ op: 'draft', platform: 'instagram', tweetText: 'text only', voiceGate })
    expect(res.status).toBe(200)
    expect(isLibraryMemberMock).not.toHaveBeenCalled()
    expect(createDraftMock).toHaveBeenCalled()
  })
})

// Ticket #4069: the route surfaces whatever createDraftSocialPost decides —
// a fresh row or the existing open duplicate — verbatim, so a caller can tell
// the two apart instead of always seeing a bare `{ id }`.
describe('draft op — idempotency surfacing (#4069)', () => {
  it('passes through deduped:true and the existing row id unchanged', async () => {
    createDraftMock.mockResolvedValue({ id: 46, deduped: true })
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'starting a little series', voiceGate,
      mediaUrls: ['https://cdn.shopify.com/files/ig-scene.jpg'], scheduledFor: '2026-08-16',
      altText: 'A cast member holding the toy against a warm wall.',
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: 46, deduped: true })
  })
})

// Ticket #2212: the durable product link the publish-time stock guard reads.
describe('draft op — shopifyProductId pass-through', () => {
  it('threads a supplied shopifyProductId to createDraftSocialPost', async () => {
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'A fresh line about the wand', voiceGate,
      shopifyProductId: 'gid://shopify/Product/123',
      // Ticket #13739: a product-featuring IG/X draft now requires a Writers
      // Room story line; irrelevant to what this test asserts, so supplied
      // just to clear that preflight.
      imageBrief: 'STORY LINE wand, jade\n  Moment: ANTICIPATION.\n  Set: her bed.\n  Cue: the lamp light.\n',
    })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalledWith(expect.objectContaining({
      shopifyProductId: 'gid://shopify/Product/123',
    }))
  })

  it('is optional: a draft with no featured product omits it rather than forcing one', async () => {
    const res = await post({ op: 'draft', platform: 'instagram', tweetText: 'License D, no product', voiceGate })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalledWith(expect.objectContaining({
      shopifyProductId: undefined,
    }))
  })

  it('drops a non-string shopifyProductId rather than passing it through', async () => {
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'bad type', voiceGate, shopifyProductId: 12345,
    })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalledWith(expect.objectContaining({
      shopifyProductId: undefined,
    }))
  })
})

// Migration 083 (owner direction 2026-08-22): altText/imageBrief/subject pass
// through draft and rework so the accessibility description has somewhere to
// live other than the caption.
describe('draft op, altText/imageBrief/subject pass-through (migration 084)', () => {
  it('threads altText/imageBrief/subject to createDraftSocialPost', async () => {
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'A fresh line about the wand', voiceGate,
      altText: 'Jade holding the wand at a sunlit bathroom sink.',
      imageBrief: 'cast member with product, warm light, no text',
      subject: 'jade + wand, morning light',
    })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalledWith(expect.objectContaining({
      altText: 'Jade holding the wand at a sunlit bathroom sink.',
      imageBrief: 'cast member with product, warm light, no text',
      subject: 'jade + wand, morning light',
    }))
  })

  it('is optional: a draft with none of them omits all three', async () => {
    const res = await post({ op: 'draft', platform: 'instagram', tweetText: 'no brief here', voiceGate })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalledWith(expect.objectContaining({
      altText: undefined,
      imageBrief: undefined,
      subject: undefined,
    }))
  })
})

// Ticket #10560: the pairing-presence self-check reason threads through the
// same way altText/imageBrief/subject do above.
describe('draft op, pairingNoneReason pass-through (migration 100)', () => {
  it('threads pairingNoneReason to createDraftSocialPost', async () => {
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'A fresh line about the wand', voiceGate,
      pairingNoneReason: 'external-only feature post, no internal use implied',
    })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalledWith(expect.objectContaining({
      pairingNoneReason: 'external-only feature post, no internal use implied',
    }))
  })

  it('is optional and trims, omitting a blank value', async () => {
    const res = await post({ op: 'draft', platform: 'instagram', tweetText: 'no reason here', voiceGate, pairingNoneReason: '   ' })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalledWith(expect.objectContaining({ pairingNoneReason: undefined }))
  })
})

// Ticket #10269: sceneLocation shipped in migration 093 and was accepted by
// this route from day one, but no caller ever sent it, so it sat null on
// every row. bodyZone/contactMode/cropScale (migration 099) are the sibling
// fields for the on-skin campaign's variety windows. All four thread through
// the same way altText/imageBrief/subject do above.
describe('draft op, sceneLocation/bodyZone/contactMode/cropScale pass-through (migration 099)', () => {
  it('threads sceneLocation/bodyZone/contactMode/cropScale to createDraftSocialPost', async () => {
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'A fresh line about the wand', voiceGate,
      sceneLocation: 'bedroom-loft',
      bodyZone: 'hip-hollow',
      contactMode: 'resting',
      cropScale: 'close',
    })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalledWith(expect.objectContaining({
      sceneLocation: 'bedroom-loft',
      bodyZone: 'hip-hollow',
      contactMode: 'resting',
      cropScale: 'close',
    }))
  })

  it('is optional: a draft with none of them omits all four', async () => {
    const res = await post({ op: 'draft', platform: 'instagram', tweetText: 'no scene here', voiceGate })
    expect(res.status).toBe(200)
    // Omitted rather than explicitly undefined, because createDraftSocialPost
    // now distinguishes the two: an absent key is the one it backfills from
    // the asset (#10479).
    const arg = createDraftMock.mock.calls[0]![0] as Record<string, unknown>
    for (const key of ['sceneLocation', 'bodyZone', 'contactMode', 'cropScale']) {
      expect(arg).not.toHaveProperty(key)
    }
  })

  it('trims whitespace and reads an empty value as absent', async () => {
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'edge cases', voiceGate,
      sceneLocation: '  bathroom-spa  ',
      bodyZone: '',
      cropScale: 'macro',
    })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalledWith(expect.objectContaining({
      sceneLocation: 'bathroom-spa',
      cropScale: 'macro',
    }))
    // An absent axis is omitted here, not nulled: createDraftSocialPost
    // backfills it from the asset the mediaUrls resolve to (#10479).
    expect(createDraftMock.mock.calls[0]![0]).not.toHaveProperty('bodyZone')
  })
})

// Ticket #13163: wardrobeCoverage joined SCENE_AXIS_KEYS as a fifth axis, so
// it threads through `...sceneAxes` the same way the other four already do
// (no route change was needed), validates against the same closed vocab,
// and is optional for the same reason (the frame is already billed).
describe('draft op, wardrobeCoverage pass-through (ticket #13163)', () => {
  it('threads wardrobeCoverage to createDraftSocialPost', async () => {
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'a bra line, not a sheet', voiceGate,
      wardrobeCoverage: 'bra',
    })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalledWith(expect.objectContaining({ wardrobeCoverage: 'bra' }))
  })

  it('is optional: a draft with no wardrobeCoverage omits it entirely', async () => {
    const res = await post({ op: 'draft', platform: 'instagram', tweetText: 'no wardrobe here', voiceGate })
    expect(res.status).toBe(200)
    expect(createDraftMock.mock.calls[0]![0]).not.toHaveProperty('wardrobeCoverage')
  })

  it('400s an out-of-vocabulary wardrobeCoverage instead of persisting it', async () => {
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'typo coverage', voiceGate, wardrobeCoverage: 'lingerie',
    })
    expect(res.status).toBe(400)
    expect(await res.text()).toMatch(/wardrobeCoverage must be one of/)
    expect(createDraftMock).not.toHaveBeenCalled()
  })
})

// DONE WHEN (ticket #13163): "a draft row created with wardrobeCoverage
// persists it and returns it on list". listSocialPosts selects every column
// (db.select().from(socialPosts)), so once the draft call above persists the
// value, the 'list' op's response carries it with no separate mapping step.
describe('list op, wardrobeCoverage round-trip (ticket #13163)', () => {
  it('returns wardrobeCoverage on a listed post, unmodified from what was drafted', async () => {
    const { listSocialPosts } = await import('~/lib/team.server')
    vi.mocked(listSocialPosts).mockResolvedValue([
      { id: 42, platform: 'instagram', wardrobeCoverage: 'bra' } as never,
    ])
    const res = await post({ op: 'list' })
    expect(res.status).toBe(200)
    const body = await res.json() as { posts: Array<{ wardrobeCoverage: string }> }
    expect(body.posts[0]!.wardrobeCoverage).toBe('bra')
  })
})

// Ticket #10480: the axes are validated against the single-source vocabulary
// in app/lib/social-scene-vocab.ts, not by string length. A length-only check
// let `hip_hollow` persist and then match neither ceiling nor mid, which is a
// typo becoming an invisible hole in the compliance report.
describe('draft op, scene-axis vocabulary (#10480)', () => {
  it('400s an out-of-vocabulary body zone instead of persisting it', async () => {
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'typo zone', voiceGate, bodyZone: 'hip_hollow',
    })
    expect(res.status).toBe(400)
    expect(await res.text()).toMatch(/bodyZone must be one of/)
    expect(createDraftMock).not.toHaveBeenCalled()
  })

  it('400s a Title-Case zone, the casing-drift shape of the same bug', async () => {
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'casing', voiceGate, bodyZone: 'Hip-Hollow',
    })
    expect(res.status).toBe(400)
    expect(createDraftMock).not.toHaveBeenCalled()
  })

  it('400s an out-of-vocabulary crop scale', async () => {
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'tight?', voiceGate, cropScale: 'tight',
    })
    expect(res.status).toBe(400)
    expect(createDraftMock).not.toHaveBeenCalled()
  })

  it('accepts the "none" sentinel the art director is told to emit for a non-skin frame', async () => {
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'no skin in this one', voiceGate,
      bodyZone: 'none', contactMode: 'none', cropScale: 'medium', sceneLocation: 'kitchen-counter',
    })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalledWith(expect.objectContaining({
      bodyZone: 'none', contactMode: 'none',
    }))
  })

  it('never 400s a draft for an OMITTED axis: the frame is already billed (#10479)', async () => {
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'agent sent no axes at all', voiceGate,
      mediaUrls: ['https://cdn.shopify.com/files/social-cast-wand.jpg'],
      altText: 'The wand resting on folded linen.',
    })
    expect(res.status).toBe(200)
    expect(createDraftMock).toHaveBeenCalled()
  })

  // Ticket #13739: forearm stays a valid BODY_ZONES member (so a historical
  // row with it still reads back fine), but is refused at write time.
  it('400s a draft carrying the retired forearm body zone', async () => {
    const res = await post({
      op: 'draft', platform: 'instagram', tweetText: 'forearm again', voiceGate, bodyZone: 'forearm',
    })
    expect(res.status).toBe(400)
    expect(await res.text()).toMatch(/forearm/)
    expect(createDraftMock).not.toHaveBeenCalled()
  })
})

// Ticket #5413: op:'config' used to return only autopostValve
// (social_team_autopost), which gates nothing on the publish path. A routine
// reading it reports posting posture backwards. platformValves must carry the
// real per-platform valves the hourly publish tick reads, even when they
// disagree with social_team_autopost.
describe('config op — platformValves tracks the real publish-gating valves (#5413)', () => {
  it('reports instagram/x platformValves independently of autopostValve', async () => {
    getValveMock.mockImplementation(async (key: string) => {
      if (key === 'social_team_autopost') return false
      if (key === 'instagram_autopublish_enabled') return true
      if (key === 'x_autopublish_enabled') return false
      throw new Error(`unexpected valve key ${key}`)
    })
    const res = await post({ op: 'config' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.autopostValve).toBe(false)
    expect(body.platformValves).toEqual({ instagram: true, x: false })
    // The regression: platformValves must NOT just mirror autopostValve.
    expect(body.platformValves.instagram).not.toBe(body.autopostValve)
  })

  it('keeps autopostValve in the response for back-compat', async () => {
    getValveMock.mockResolvedValue(true)
    const res = await post({ op: 'config' })
    const body = await res.json()
    expect(body).toHaveProperty('autopostValve', true)
    expect(body).toHaveProperty('frequencies')
  })
})

describe('rework op — wiring (#4351)', () => {
  it('rejects a rework with no id', async () => {
    const res = await post({ op: 'rework', mediaUrls: ['https://cdn/x.jpg'] })
    expect(res.status).toBe(400)
    expect(await res.text()).toMatch(/id required/)
    expect(reworkMock).not.toHaveBeenCalled()
  })

  it('returns the parse error and does not call reworkSocialPost when the payload is invalid', async () => {
    reworkParseMock.mockReturnValue({ ok: false, status: 400, error: 'rework must change something' })
    const res = await post({ op: 'rework', id: 61 })
    expect(res.status).toBe(400)
    expect(await res.text()).toMatch(/change something/)
    expect(reworkMock).not.toHaveBeenCalled()
  })

  it('passes the parsed input to reworkSocialPost and returns its success result', async () => {
    reworkParseMock.mockReturnValue({ ok: true, input: { mediaUrls: ['https://cdn/reworked.jpg'] } })
    reworkMock.mockResolvedValue({ ok: true, reviewStatus: 'pending_review' })
    const res = await post({ op: 'rework', id: 61, mediaUrls: ['https://cdn/reworked.jpg'] })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, reviewStatus: 'pending_review' })
    expect(reworkMock).toHaveBeenCalledWith(61, { mediaUrls: ['https://cdn/reworked.jpg'] })
  })

  // Ticket #10339: the route has to hand the variety axes to the parser, or
  // they are silently dropped before validation ever sees them.
  it('forwards the variety axes to parseReworkInput', async () => {
    reworkParseMock.mockReturnValue({ ok: true, input: { bodyZone: 'sternum' } })
    reworkMock.mockResolvedValue({ ok: true, reviewStatus: 'pending_review' })
    await post({
      op: 'rework', id: 61, mediaUrls: ['https://cdn/reworked.jpg'],
      sceneLocation: 'bedroom, late afternoon', castSlugs: ['nadia'],
      bodyZone: 'sternum', contactMode: 'resting', cropScale: 'medium',
    })
    expect(reworkParseMock).toHaveBeenCalledWith(expect.objectContaining({
      sceneLocation: 'bedroom, late afternoon',
      castSlugs: ['nadia'],
      bodyZone: 'sternum',
      contactMode: 'resting',
      cropScale: 'medium',
    }))
  })

  it('relays a 409 (e.g. the row is not needs_changes) from reworkSocialPost', async () => {
    reworkParseMock.mockReturnValue({ ok: true, input: { tweetText: 'x' } })
    reworkMock.mockResolvedValue({ ok: false, status: 409, error: 'Post 61 is draft/approved, not */needs_changes.' })
    const res = await post({ op: 'rework', id: 61, tweetText: 'x' })
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatch(/needs_changes/)
  })

  it('passes altText/imageBrief/subject through to parseReworkInput (migration 084)', async () => {
    reworkParseMock.mockReturnValue({ ok: true, input: { mediaUrls: ['https://cdn/reworked.jpg'], altText: 'a', imageBrief: 'b', subject: 'c' } })
    reworkMock.mockResolvedValue({ ok: true, reviewStatus: 'pending_review' })
    const res = await post({
      op: 'rework', id: 61, mediaUrls: ['https://cdn/reworked.jpg'],
      altText: 'a', imageBrief: 'b', subject: 'c',
    })
    expect(res.status).toBe(200)
    expect(reworkParseMock).toHaveBeenCalledWith(expect.objectContaining({
      altText: 'a', imageBrief: 'b', subject: 'c',
    }))
  })

  it('passes pairingNoneReason through to parseReworkInput (migration 100, ticket #10560)', async () => {
    reworkParseMock.mockReturnValue({ ok: true, input: { tweetText: 'x', pairingNoneReason: 'external-only' } })
    reworkMock.mockResolvedValue({ ok: true, reviewStatus: 'pending_review' })
    const res = await post({ op: 'rework', id: 61, tweetText: 'x', pairingNoneReason: 'external-only' })
    expect(res.status).toBe(200)
    expect(reworkParseMock).toHaveBeenCalledWith(expect.objectContaining({ pairingNoneReason: 'external-only' }))
  })
})

// Ticket #11758: a non-gate write path to close a stale needs_changes row,
// distinct from op:'gate' — never accepts or implies a publish-gate verdict.
describe('stale op — wiring (#11758)', () => {
  it('rejects with no id', async () => {
    const res = await post({ op: 'stale', reason: 'campaign closed' })
    expect(res.status).toBe(400)
    expect(await res.text()).toMatch(/id required/)
    expect(markStaleMock).not.toHaveBeenCalled()
  })

  it('rejects with no reason', async () => {
    const res = await post({ op: 'stale', id: 131 })
    expect(res.status).toBe(400)
    expect(await res.text()).toMatch(/reason required/)
    expect(markStaleMock).not.toHaveBeenCalled()
  })

  it('rejects a blank reason', async () => {
    const res = await post({ op: 'stale', id: 131, reason: '   ' })
    expect(res.status).toBe(400)
    expect(markStaleMock).not.toHaveBeenCalled()
  })

  it('passes the trimmed id/reason/actor to markStaleSocialPostRejected and returns ok', async () => {
    markStaleMock.mockResolvedValue({ ok: true })
    const res = await post({ op: 'stale', id: 131, reason: '  16 days past, campaign closed  ', actor: 'agent:social' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(markStaleMock).toHaveBeenCalledWith(131, '16 days past, campaign closed', { actor: 'agent:social' })
  })

  it('omits actor when not supplied', async () => {
    markStaleMock.mockResolvedValue({ ok: true })
    await post({ op: 'stale', id: 131, reason: 'stale' })
    expect(markStaleMock).toHaveBeenCalledWith(131, 'stale', { actor: undefined })
  })

  it('relays a 409 (e.g. the row is not needs_changes) from markStaleSocialPostRejected', async () => {
    markStaleMock.mockResolvedValue({ ok: false, status: 409, error: 'Post 131 is draft/approved, not needs_changes.' })
    const res = await post({ op: 'stale', id: 131, reason: 'stale' })
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatch(/needs_changes/)
  })

  it('relays a 404 from markStaleSocialPostRejected', async () => {
    markStaleMock.mockResolvedValue({ ok: false, status: 404, error: 'No social post 999' })
    const res = await post({ op: 'stale', id: 999, reason: 'stale' })
    expect(res.status).toBe(404)
  })
})

// Ticket #10271: the rolling-window mix report is a REPORT op, not a gate.
// This route must not require a voiceGate or any of the draft-op validation;
// it just fetches and returns the computed report.
describe('mixReport op (ticket #10271)', () => {
  it('returns the computed report and formatted lines', async () => {
    mixReportMock.mockResolvedValue({
      sampleSize: 21,
      lines: { ceiling: { label: 'Ceiling (last 7)', detail: '1 / 7 -- BREACH', status: 'breach' } },
      anyBreach: true,
    })
    const res = await post({ op: 'mixReport' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.report.anyBreach).toBe(true)
    expect(body.report.sampleSize).toBe(21)
    expect(Array.isArray(body.lines)).toBe(true)
    expect(body.lines[0]).toMatch(/^\[mix-report\]/)
  })
})
