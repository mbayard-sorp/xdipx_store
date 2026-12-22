/**
 * POST /api/team/lube-facts-review
 *
 * The product team's review surface for the lube facts layer
 * (docs/store-team/lube-picker-design.md 7.3). Team-token auth, JSON body:
 *
 *   { op: 'list', limit?, cursor? }
 *     -> { ok: true, rows, nextCursor }
 *   { op: 'resolve', productId, field, value, evidence, actor, quote? }
 *     -> { ok: true, productId, field, tagsAdded, tagsRemoved, openItems }
 *   { op: 'dismiss', productId, field, reason, actor }
 *     -> same shape as resolve
 *
 * `actor` is the acting agent's name (for example "agent:product-manager")
 * and is written onto the fact as `reviewedBy`. `evidence` is a URL on the
 * maker's own site, or "label image" with the image URL. Errors come back as
 * { ok: false, error } with a 400, 404 or 409 status.
 *
 * No valve: a write is one additive metafield and its derived tags.
 */
import type { ActionFunctionArgs } from 'react-router'
import { assertTeamAuth } from '~/lib/team.server'
import {
  dismissLubeReviewItem,
  listLubeReviewItems,
  resolveLubeReviewItem,
  type LubeReviewResult,
} from '~/lib/lube-facts-review.server'

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

function respond(res: LubeReviewResult): Response {
  if (res.ok) return Response.json(res)
  return Response.json({ ok: false, error: res.error }, { status: res.status })
}

export async function action({ request }: ActionFunctionArgs) {
  assertTeamAuth(request)
  if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 })
  const b = (await request.json().catch(() => ({}))) as Record<string, unknown>
  const actor = str(b['actor']) || str(b['reviewer'])

  if (b['op'] === 'list') {
    const limit = typeof b['limit'] === 'number' ? b['limit'] : undefined
    const cursor = typeof b['cursor'] === 'string' && b['cursor'] ? b['cursor'] : null
    const page = await listLubeReviewItems({ ...(limit !== undefined ? { limit } : {}), cursor })
    return Response.json({ ok: true, ...page })
  }

  if (b['op'] === 'resolve') {
    if (!actor) return Response.json({ ok: false, error: 'actor is required' }, { status: 400 })
    const quote = str(b['quote'])
    return respond(
      await resolveLubeReviewItem({
        productId: str(b['productId']),
        field: str(b['field']),
        value: str(b['value']),
        evidence: str(b['evidence']),
        reviewer: actor,
        ...(quote ? { quote } : {}),
      }),
    )
  }

  if (b['op'] === 'dismiss') {
    if (!actor) return Response.json({ ok: false, error: 'actor is required' }, { status: 400 })
    return respond(
      await dismissLubeReviewItem({
        productId: str(b['productId']),
        field: str(b['field']),
        reason: str(b['reason']),
        reviewer: actor,
      }),
    )
  }

  return Response.json({ ok: false, error: 'unknown op; expected list, resolve or dismiss' }, { status: 400 })
}
