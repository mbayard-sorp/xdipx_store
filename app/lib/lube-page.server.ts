/**
 * Lube picker page: everything the /lube route renders, from one call.
 *
 * Design: docs/store-team/lube-picker-design.md, sections 5, 8, 12 and 20.
 *
 * Read order (section 8, Cold start): the index (memo then KV, inside
 * getLubeIndex), then the last-good copy of the default picks, then a fallback
 * state with the heading, one sentence and a link to the Lubricants
 * collection. The page never renders empty, never queries Neon and never
 * triggers a rebuild. Nothing here imports db.server.ts; the only server
 * modules on this path are the index (KV), the config (Sanity behind a KV
 * cache) and, for a carried toy's title, the cached Storefront read.
 *
 * Dependencies are injectable so tests never reach KV, Sanity or Shopify.
 */

import type { LubePins } from './lube-engine'
import { runLubeEngine } from './lube-engine'
import { isAnswered, isLubeNoindex, lubeAnswersKey, lubeUrl, parseLubeAnswers } from './lube-params'
import { LUBE_LIST_PAGE } from './lube-types'
import type {
  ForAnswer,
  LubeAnswers,
  LubeIndex,
  LubeIndexProduct,
  LubeResult,
  LubeResultProduct,
  ToyMaterialClass,
} from './lube-types'
import type { LubeCopy, LubePickerConfig } from './lube-config.server'

import { LUBE_CANONICAL, toListItem, type LubeListItem } from '~/components/lube/lube-ui'

export { LUBE_CANONICAL, LUBE_COLLECTION_PATH } from '~/components/lube/lube-ui'

export type LubePageState = 'live' | 'last-good' | 'fallback'
export type LubeStep = 'for' | 'with' | 'material'

export interface LubeCarried {
  /** Carried toys the index knows as toys, with a title when one could be read. */
  toys: Array<{ handle: string; title: string | null }>
  material: ToyMaterialClass | null
  /** The carried toy's material is not on file from a first-party source. */
  materialUnknown: boolean
}

export interface LubeBuy {
  /** The product whose add-to-cart is shown. The pick, or the first alternate when the pick sold out. */
  item: LubeResultProduct
  /** True when the pick has sold out since the build and `item` is the first alternate. */
  pickSoldOut: boolean
}

export type { LubeListItem } from '~/components/lube/lube-ui'

export interface LubeFullListData {
  /** Rows that fit, maker-labeled or rule-derived, in rank order. */
  items: LubeListItem[]
  /** Rows that fit by base where the maker is silent on something asked. */
  silentItems: LubeListItem[]
  /** Every product that fits, both groups, however many are shown. */
  total: number
  /** Rows sent to the page, at most LUBE_LIST_PAGE plus `more`. */
  shown: number
  /** Plain link that shows the next page, or null when everything is shown. */
  moreHref: string | null
  /** How many rows the next page adds. */
  nextCount: number
  /** True when the URL asked for more rows, so the list renders open. */
  open: boolean
}

export interface LubePageData {
  state: LubePageState
  answers: LubeAnswers
  /** The normalized URL of this state. The add-to-cart posts it as `redirectTo`. */
  url: string
  /** Stable key of the answers that affect the result. */
  answersKey: string
  answered: boolean
  noindex: boolean
  canonical: string
  copy: LubeCopy
  /** Question one offers only these branches. */
  branches: ForAnswer[]
  /** The questions that apply to these answers, in order. */
  steps: LubeStep[]
  /** The question shown first on a question-first screen, or the next open question below a result. */
  currentStep: LubeStep | null
  /** True when the result is the first screen (any answer, or a carried toy). */
  resultFirst: boolean
  result: LubeResult | null
  buy: LubeBuy | null
  carried: LubeCarried | null
  /** Condoms answered and no maker labels one of these for latex on this branch. */
  nothingLabeled: boolean
  /** The rule line shown under the facts list. */
  ruleId: LubeResult['rules'][number] | null
  /**
   * The capped full list. `result.list` and `result.listMakerSilent` are
   * emptied before the data leaves the loader, so the page never ships the
   * whole shelf twice (HTML plus hydration data).
   */
  fullList: LubeFullListData
}

export interface LubePageDeps {
  getIndex: () => Promise<LubeIndex | null>
  getLastGood: () => Promise<LubeIndexProduct[] | null>
  getConfig: () => Promise<LubePickerConfig>
  /** A toy's title by handle, or null. Optional: without it the row reads by handle. */
  getToyTitle?: (handle: string) => Promise<string | null>
}

const TOY_TITLE_TIMEOUT_MS = 1_500

async function defaultDeps(): Promise<LubePageDeps> {
  const [{ getLubeIndex, getLastGoodDefault }, { getLubePickerConfig }] = await Promise.all([
    import('./lube-index.server'),
    import('./lube-config.server'),
  ])
  return {
    getIndex: getLubeIndex,
    getLastGood: getLastGoodDefault,
    getConfig: getLubePickerConfig,
    getToyTitle: async (handle) => {
      const { getProductByHandle } = await import('./shopify.server')
      const p = await getProductByHandle(handle)
      return p?.title ?? null
    },
  }
}

async function safe<T>(p: Promise<T>, fallback: T, label: string): Promise<T> {
  try {
    return await p
  } catch (err) {
    console.warn(`[lube-page] ${label} failed:`, err instanceof Error ? err.message : err)
    return fallback
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms)
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      () => {
        clearTimeout(t)
        resolve(fallback)
      },
    )
  })
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests and for the markdown twin)
// ---------------------------------------------------------------------------

/** The questions that apply, in order (section 5.1). */
export function questionSteps(answers: LubeAnswers, branches: readonly ForAnswer[]): LubeStep[] {
  const steps: LubeStep[] = []
  if (branches.length > 0) steps.push('for')
  if (answers.for !== 'massage') steps.push('with')
  if ((answers.with === 'toy' || answers.with === 'both') && answers.toys.length === 0) steps.push('material')
  return steps
}

/** The first question in `steps` with no answer yet. "for" counts as done when skipped. */
export function openStep(answers: LubeAnswers, steps: readonly LubeStep[], skippedFor: boolean): LubeStep | null {
  for (const s of steps) {
    if (s === 'for' && !answers.for && !skippedFor) return 'for'
    if (s === 'with' && !answers.with) return 'with'
    if (s === 'material' && !answers.material) return 'material'
  }
  return null
}

/** True when the variant the page would preselect can still be bought. */
function buyable(item: LubeResultProduct): boolean {
  const v = item.product.variants[item.defaultVariantIndex] ?? item.product.variants[0]
  return item.product.inStock && !!v && v.available && !!v.id
}

/**
 * The add-to-cart target (section 8): the pick, or, when a stale pick has sold
 * out since the build, the first alternate that can still be bought.
 */
export function resolveBuy(result: LubeResult | null): LubeBuy | null {
  if (!result?.pick) return null
  if (buyable(result.pick)) return { item: result.pick, pickSoldOut: false }
  const alt = result.alternates.find(buyable)
  return alt ? { item: alt, pickSoldOut: true } : { item: result.pick, pickSoldOut: true }
}

/** An index made of the last-good default picks only, so the engine still applies every rule. */
export function lastGoodIndex(products: LubeIndexProduct[]): LubeIndex {
  return {
    v: 1,
    builtAt: '',
    products,
    toyMaterials: {},
    analEntryHandles: [],
    gate: { live: true, branches: [], condomLabeledBranches: [] },
  }
}

/**
 * Pure: the capped full list. Shows LUBE_LIST_PAGE rows plus `more`, never
 * more than the total, labeled rows first and the maker-silent group after.
 */
export function buildFullList(result: LubeResult | null, answers: LubeAnswers): LubeFullListData {
  const list = result?.list ?? []
  const silent = result?.listMakerSilent ?? []
  const total = list.length + silent.length
  const shown = Math.min(total, LUBE_LIST_PAGE + (answers.more ?? 0))
  const items = list.slice(0, shown).map(toListItem)
  const silentItems = silent.slice(0, Math.max(0, shown - items.length)).map(toListItem)
  const remaining = total - shown
  const nextMore = (answers.more ?? 0) + LUBE_LIST_PAGE
  return {
    items,
    silentItems,
    total,
    shown,
    moreHref: remaining > 0 ? `${lubeUrl({ ...answers, more: nextMore })}#lube-all` : null,
    nextCount: Math.min(LUBE_LIST_PAGE, Math.max(0, remaining)),
    open: !!answers.more,
  }
}

function humanizeHandle(handle: string): string {
  return handle
    .split('-')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ')
}

// ---------------------------------------------------------------------------
// The loader's one call
// ---------------------------------------------------------------------------

export async function loadLubePage(url: URL, overrides?: Partial<LubePageDeps>): Promise<LubePageData> {
  const deps: LubePageDeps =
    overrides?.getIndex && overrides.getLastGood && overrides.getConfig
      ? (overrides as LubePageDeps)
      : { ...(await defaultDeps()), ...overrides }

  // Unknown parameters are dropped here, before anything else sees them.
  const answers = parseLubeAnswers(url.searchParams)
  const answered = isAnswered(answers)
  const skippedFor = answers.step === 'with'

  const config = await safe(deps.getConfig(), null as LubePickerConfig | null, 'config')
  const { copy, pins }: { copy: LubeCopy; pins: LubePins } = config ?? (await fallbackConfig())

  let state: LubePageState = 'fallback'
  let result: LubeResult | null = null
  let branches: ForAnswer[] = []
  let index: LubeIndex | null = await safe(deps.getIndex(), null, 'index')

  if (index) {
    result = runLubeEngine(index, answers, { pins })
    // A built index with no pick and no answers has nothing honest to show;
    // fall through to the last-good copy.
    if (result.pick || answered) {
      state = 'live'
      branches = [...index.gate.branches]
    } else {
      result = null
      index = null
    }
  }

  if (!result) {
    const lastGood = await safe(deps.getLastGood(), null, 'last-good')
    if (lastGood && lastGood.length > 0) {
      const r = runLubeEngine(lastGoodIndex(lastGood), answers, { pins })
      if (r.pick) {
        state = 'last-good'
        result = r
      }
    }
  }

  let carried: LubeCarried | null = null
  if (state === 'live' && index && result) {
    const toyHandles = answers.toys.filter((h) => h in index!.toyMaterials)
    if (toyHandles.length > 0) {
      const titles =
        toyHandles.length === 1 && deps.getToyTitle
          ? [await withTimeout(deps.getToyTitle(toyHandles[0]!), TOY_TITLE_TIMEOUT_MS, null)]
          : toyHandles.map(() => null)
      carried = {
        toys: toyHandles.map((handle, i) => ({ handle, title: titles[i] ?? humanizeHandle(handle) })),
        material: result.toyMaterial,
        materialUnknown: result.toyMaterialUnknown,
      }
    }
  }

  const steps = state === 'fallback' ? [] : questionSteps(answers, branches)
  // The result leads once anything is answered, a toy is carried in, or the
  // shopper skipped question one (acceptance test 12).
  const resultFirst = (answered || skippedFor) && state !== 'fallback'
  const condoms = answers.with === 'condoms' || answers.with === 'both'
  const nothingLabeled =
    state === 'live' &&
    condoms &&
    !!answers.for &&
    answers.for !== 'massage' &&
    !!index &&
    !index.gate.condomLabeledBranches.includes(answers.for)

  const fullList = buildFullList(result, answers)
  // Links on the page start from the answers without `more`: any new answer
  // goes back to the first page.
  const pageAnswers: LubeAnswers = { ...answers }
  delete pageAnswers.more
  const shipped: LubeResult | null = result ? { ...result, list: [], listMakerSilent: [] } : null

  return {
    state,
    answers: pageAnswers,
    url: lubeUrl(pageAnswers),
    answersKey: lubeAnswersKey(answers),
    answered,
    noindex: isLubeNoindex(answers) || state === 'fallback',
    canonical: LUBE_CANONICAL,
    copy,
    branches,
    steps,
    currentStep: openStep(answers, steps, skippedFor),
    resultFirst,
    result: shipped,
    buy: resolveBuy(result),
    carried,
    nothingLabeled,
    ruleId: result?.rules[0] ?? null,
    fullList,
  }
}

async function fallbackConfig(): Promise<LubePickerConfig> {
  const { mergeLubeConfig } = await import('./lube-config.server')
  return mergeLubeConfig(null)
}
