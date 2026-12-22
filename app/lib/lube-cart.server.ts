/**
 * Lube picker: the cart drawer's lube suggestion.
 *
 * Design: docs/store-team/lube-picker-design.md, section 9 item 2, and 5.2.
 *
 * Replaces the old tag match in emma-cart.server.ts, which called any product
 * tagged "lube" a good pairing without looking at the toy in the cart. Here:
 *  - a cart line whose handle is in the index's toy map is a toy;
 *  - a cart line whose handle is a pickable index product is a lube;
 *  - a cart with a toy and no lube gets the engine's pick for those toys,
 *    with a reason line from the rule that applied and a link to the picker;
 *  - a pinned accessory that is a lube and fails the rules for the cart's toys
 *    is dropped.
 *
 * Only when the picker is live. Otherwise, when the index is missing, or when
 * anything throws, the pinned upsells come back untouched. No Neon: the index
 * is read from memo or KV only (lube-index.server.ts).
 */

import type { Cart, CartUpsell } from '~/types'
import { isPickable } from './lube-facts'
import { runLubeEngine } from './lube-engine'
import { getLubeIndex, isLubePickerLive } from './lube-index.server'
import { CART_LUBE_MORE, cartLubeReason } from './lube-lines'
import { lubeUrl } from './lube-params'
import type { LubeIndex, LubeIndexProduct, LubeRuleId } from './lube-types'

/** A drawer upsell that carries the engine's reason and a link to the picker. */
export interface LubeCartUpsell extends CartUpsell {
  reason: string
  more: { href: string; label: string }
}

export interface LubeCartDeps {
  isLive: () => Promise<boolean>
  getIndex: () => Promise<LubeIndex | null>
}

const defaultDeps: LubeCartDeps = { isLive: isLubePickerLive, getIndex: getLubeIndex }

export interface LubeCartOutcome<P extends { handle: string }> {
  /** The engine's pick, to show first. Null when there is nothing to suggest. */
  pick: LubeCartUpsell | null
  /** The pinned upsells, minus any lube that fails the rules for the cart's toys. */
  upsells: P[]
}

/** Every handle a product answers to: its own and its size-split variants'. */
function handlesOf(p: LubeIndexProduct): string[] {
  return [p.handle, ...p.variants.map((v) => v.productHandle)]
}

function lubeHandleSet(index: LubeIndex): Set<string> {
  const set = new Set<string>()
  for (const p of index.products) if (isPickable(p.facts)) for (const h of handlesOf(p)) set.add(h)
  return set
}

function isToy(index: LubeIndex, handle: string): boolean {
  return Object.prototype.hasOwnProperty.call(index.toyMaterials, handle)
}

function toUpsell(p: LubeIndexProduct, variantIndex: number, reason: string, href: string): LubeCartUpsell | null {
  const v = p.variants[variantIndex]
  if (!v || !v.available || !v.id) return null
  const price = Number.parseFloat(v.price)
  if (!Number.isFinite(price)) return null
  return {
    handle: v.productHandle || p.handle,
    title: p.title,
    price,
    image: p.imageUrl ? { url: p.imageUrl, altText: null } : null,
    variantId: v.id,
    variantAvailableForSale: true,
    // The engine already chose the size, so the drawer can quick-add it.
    hasMultipleVariants: false,
    reason,
    more: { href, label: CART_LUBE_MORE },
  }
}

/**
 * Pure part: the suggestion for a cart, given an index. Exported for tests.
 * `cartHandles` are the product handles of the cart's lines.
 */
export function lubeCartFromIndex<P extends { handle: string }>(
  index: LubeIndex,
  cartHandles: string[],
  upsells: P[],
): LubeCartOutcome<P> {
  const toys = [...new Set(cartHandles.filter((h) => isToy(index, h)))].sort()
  if (toys.length === 0) return { pick: null, upsells }

  const lubes = lubeHandleSet(index)
  const result = runLubeEngine(index, { toys, claims: [], entry: 'cart' })

  // Lubes that pass the rules for these toys, under every handle they answer to.
  const fits = new Set<string>()
  for (const r of [...result.list, ...result.listMakerSilent]) for (const h of handlesOf(r.product)) fits.add(h)
  const kept = upsells.filter((u) => !lubes.has(u.handle) || fits.has(u.handle))

  const cartHasLube = cartHandles.some((h) => lubes.has(h))
  if (cartHasLube || !result.pick) return { pick: null, upsells: kept }

  const rule: LubeRuleId | undefined = result.rules.find((r) => r.startsWith('toy-'))
  if (!rule) return { pick: null, upsells: kept }

  const pick = toUpsell(
    result.pick.product,
    result.pick.defaultVariantIndex,
    cartLubeReason(rule, toys.length),
    lubeUrl({ toys, entry: 'cart' }),
  )
  if (!pick) return { pick: null, upsells: kept }

  // The pick leads; a pinned copy of the same product would repeat it.
  const pickHandles = new Set(handlesOf(result.pick.product))
  return { pick, upsells: kept.filter((u) => !pickHandles.has(u.handle)) }
}

/**
 * The cart drawer's lube suggestion. Never throws: on any failure, or when the
 * picker is not live, the upsells come back as they were and there is no pick.
 */
export async function lubeCartSuggestion<P extends { handle: string }>(
  cart: Cart | null,
  upsells: P[],
  deps: LubeCartDeps = defaultDeps,
): Promise<LubeCartOutcome<P>> {
  const unchanged: LubeCartOutcome<P> = { pick: null, upsells }
  try {
    const cartHandles = (cart?.lines ?? [])
      .map((l) => l.merchandise?.product?.handle)
      .filter((h): h is string => typeof h === 'string' && h !== '')
    if (cartHandles.length === 0) return unchanged
    if (!(await deps.isLive())) return unchanged
    const index = await deps.getIndex()
    if (!index || !index.gate?.live) return unchanged
    return lubeCartFromIndex(index, cartHandles, upsells)
  } catch (err) {
    console.warn('[lube-cart] suggestion skipped:', err instanceof Error ? err.message : err)
    return unchanged
  }
}
