/**
 * Control plane for the store-wide agent teams (homepage | social | ads |
 * email | strategy). Generalizes the original homepage-team control plane
 * (app/lib/homepage-team.server.ts, which now re-exports homepage-bound
 * wrappers from here for backward compatibility).
 *
 * Responsibilities:
 *   - Per-team kill switch + daily $ budget + run caps from pipeline_settings.
 *   - Per-team spend from api_token_log (feature '{team}-%') and a budget gate
 *     every scheduled cloud routine calls BEFORE any paid step.
 *   - Per-team concurrency guard so two runs of the same team never overlap.
 *   - Run + event recorders backing the /admin/homepage-team dashboard.
 *   - The store-wide improvement bus (suggestions: proposed -> approved|dismissed
 *     -> pr_open -> applied), the weekly strategy brief, ad campaign proposals,
 *     draft-only social posts, and marketing-calendar reads/proposals.
 *
 * Spend is NEVER stored here — it lives in api_token_log and surfaces on
 * /admin/usage. This module only reads spend to gate, and writes run/status.
 *
 * Server-only.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { timingSafeEqual } from 'node:crypto'
import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, ne, or, sql, type SQL } from 'drizzle-orm'
import { db } from '~/lib/db.server'
import { contentSlotForDate, type ContentSlot } from '~/lib/content-slot'
import { formatLiveFeedback, type LivePostVerdict } from '~/lib/live-post-feedback'
import { parseGateStamp, preserveGateStamp, stripGateStamp } from '~/lib/social-publish-approve.server'
import { TEAM_KEYS } from '~/lib/homepage-team-keys'
import {
  canonicalDedupeKey,
  findNearDuplicate,
  hadDateStamp,
  type DedupeScope,
} from '~/lib/dedupe-key'
import { cached, invalidateCache, kvDel, kvGet, kvGetMemo, kvSet, kvSetNX, primeKvMemo } from '~/lib/kv.server'
import { getPullRequest } from '~/lib/github.server'
import {
  teamKeys,
  teamSpendKvKey,
  teamImagesKvKey,
  TEAM_IDS,
  TEAM_DEFAULTS,
  VALVE_KEYS,
  CONTENT_EXTRA_KEYS,
  CONTENT_MAX_IMAGES_DEFAULT,
  SOCIAL_EXTRA_KEYS,
  SOCIAL_MAX_IMAGES_DEFAULT,
  TEAM_IMAGE_FEATURES,
  OWNER_IMAGE_CALLERS,
  extraSpendFeaturesForTeam,
  VIDEO_EXTRA_KEYS,
  VIDEO_MAX_COST_CENTS_DEFAULT,
  VIDEO_MAX_VARIANTS_PER_SET_DEFAULT,
  SOCIAL_PLATFORMS,
  SOCIAL_FREQ_DEFAULTS,
  socialFreqKey,
  type TeamId,
  type SocialPlatform,
  type SocialReviewStatus,
} from '~/lib/team-keys'
import {
  pipelineSettings,
  homepageTeamRuns,
  homepageTeamEvents,
  homepageTeamSuggestions,
  suggestionLinks,
  strategyBriefs,
  adCampaigns,
  socialPosts,
  marketingCalendar,
} from '../../db/schema'

export { TEAM_IDS, isTeamId, teamKeys, TEAM_DEFAULTS, VALVE_KEYS, type TeamId } from '~/lib/team-keys'

/**
 * Constant-time check of the team callback secret. The scheduled cloud routine
 * sends `x-team-secret: <token>` (or `Authorization: Bearer <token>`). Accepts
 * TEAM_TOKEN or HOMEPAGE_TEAM_TOKEN (the originally-deployed name), falling
 * back to CRON_SECRET. Throws a 401 Response when missing or wrong.
 */
export function assertTeamAuth(request: Request): void {
  const expected =
    process.env['TEAM_TOKEN'] ??
    process.env['HOMEPAGE_TEAM_TOKEN'] ??
    process.env['CRON_SECRET'] ??
    ''
  const auth = request.headers.get('authorization') ?? ''
  const provided = request.headers.get('x-team-secret') ?? auth.replace(/^Bearer\s+/i, '')
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  const ok = expected.length > 0 && a.length === b.length && timingSafeEqual(a, b)
  if (!ok) {
    throw new Response('Unauthorized', { status: 401 })
  }
}

/**
 * A run is presumed dead after this long with no recorded activity.
 *
 * Liveness is measured from activity, never from total elapsed time. The old
 * 20-minute start-time window reaped live runs mid-flight: run 106 (homepage,
 * 2026-07-28) was marked failed at 22 minutes and went on posting events for
 * another 82 seconds, and content runs 102/111 ran 190 and 200 minutes and
 * survived only because the reaper's 5-minute throttle happened to miss them.
 *
 * The default threshold is generous on purpose. Measured over 21 days of
 * SUCCEEDED runs, healthy routines go quiet for long stretches between steps:
 * content p95 45.6 min and max 155.6, strategy max 102.5, homepage max 36.5.
 * Anything near 20 minutes re-creates the bug. The failure modes are
 * asymmetric, since a false reap corrupts the record and masks real failures,
 * while a late reap only leaves a dead row marked 'running' a while longer.
 *
 * This also releases the concurrency lock, because isRunInProgress() only
 * counts status='running' rows: reaping a dead run is what frees its team.
 *
 * Per-team overrides (ticket #3191): one flat threshold sized for the slowest
 * team makes a hung run on a FAST team invisible for hours. Social routines
 * finish in 10-15 min, yet stuck run 251 held the social gate for 5h42m and
 * silently cost the weekly trend-scout its whole cycle (run 254 skipped on
 * run_in_progress with no retry until the next Monday). 60 min is 4-6x
 * social's normal runtime, so a healthy-but-slow social run is still safe,
 * while a silent one stops blocking the gate the moment it crosses the hour
 * (isRunInProgress filters on activity, so the unblock does not even wait for
 * the reaper sweep). Teams with measured long quiet stretches keep the 240
 * default; add a team here only with runtime data to back the number.
 *
 * strategy 120 (ticket #5252): three strategy runs went silent and were
 * auto-expired at the 240 default in one 7d window -- 390(qa), 414(dev),
 * 420(qa) -- and each held the strategy concurrency lock long enough to skip a
 * real sibling while only ~92 min idle: 391(apply) skipped on 390, 417(qa) on
 * 414, 421(qa)+422(apply) on 420. A dead run stalled QA and Apply (the
 * release-engine feed) for ~148 min past the point it was provably dead.
 * strategy's healthy max quiet stretch is 102.5 min (see line above), so 120
 * is ~1.2x measured max: safely above a healthy-but-slow run, while a silent
 * one unblocks the gate ~2 hours sooner than the 240 default did.
 */
const RUN_IDLE_TIMEOUT_MIN_DEFAULT = 240
const RUN_IDLE_TIMEOUT_MIN_BY_TEAM: Partial<Record<TeamId, number>> = {
  social: 60,
  strategy: 120,
}

/**
 * Per-(team, runType) overrides, layered on top of the team-level override
 * above, for one run type within a team whose measured quiet stretch is
 * sharply different from its teammates (ticket #6760). `strategy` team's
 * runType `'strategy'` is the weekly cross-team retro (store-strategist
 * orchestrating inventory-sentinel, promo-manager, loyalty-referral-manager,
 * product-manager and program-manager IN SERIES): a real run (603,
 * 2026-08-31) posted its first event at 17:19, 5h14m after its 12:05 start,
 * doing legitimate research before the retro-writing phase produces anything
 * event-worthy, then went on to post 22 more events and finish successfully
 * at 18:03. The strategy team's other runTypes (dev/qa/apply, R-DEV/R-QA/the
 * release engine's own passes) are the short, frequent ones #5252 measured
 * (102.5 min healthy max) when it set the team-level 120, so raising the
 * team-level number back up would reopen the exact hung-lock problem #5252
 * fixed for THOSE run types. This overrides only the one run type that
 * legitimately needs longer, at 6h (360 min) — safely above the observed
 * 5h14m gap with room for a slower week, while a silent one still unblocks
 * the strategy gate a full day sooner than the 240 default would.
 */
const RUN_IDLE_TIMEOUT_MIN_BY_TEAM_RUNTYPE: Partial<Record<TeamId, Record<string, number>>> = {
  strategy: { strategy: 360 },
}

/** Idle minutes after which a silent run of this (team, runType) is presumed dead. */
export function runIdleTimeoutMin(team: TeamId, runType?: string | null): number {
  const runTypeOverride = runType ? RUN_IDLE_TIMEOUT_MIN_BY_TEAM_RUNTYPE[team]?.[runType] : undefined
  return runTypeOverride ?? RUN_IDLE_TIMEOUT_MIN_BY_TEAM[team] ?? RUN_IDLE_TIMEOUT_MIN_DEFAULT
}

/**
 * The widest idle allowance across every runType of this team, for callers
 * (isRunInProgress, getBlockingRun) that check "any run of this team" in one
 * query spanning mixed runTypes and so need a single scalar cutoff. Using the
 * widest applicable value only ever holds the concurrency lock LONGER than a
 * precise per-row check would — the same asymmetry the module-level comment
 * above already accepts (a late reap costs a stale 'running' row; a false one
 * corrupts the record) — never shorter, so this can't reintroduce a false reap.
 */
function maxRunIdleTimeoutMin(team: TeamId): number {
  const byRunType = RUN_IDLE_TIMEOUT_MIN_BY_TEAM_RUNTYPE[team]
  const runTypeMax = byRunType ? Math.max(...Object.values(byRunType)) : -Infinity
  return Math.max(runTypeMax, RUN_IDLE_TIMEOUT_MIN_BY_TEAM[team] ?? RUN_IDLE_TIMEOUT_MIN_DEFAULT)
}

/**
 * Last sign of life for a run: the newest event it posted, falling back to its
 * own start for a run that has not posted anything yet. Both the concurrency
 * lock and the zombie reaper key off this, so a routine that keeps reporting
 * keeps its lock and stays out of the reaper's way however long it takes.
 */
const lastActivityAt = sql`GREATEST(
  ${homepageTeamRuns.startedAt},
  COALESCE(
    (SELECT MAX(${homepageTeamEvents.ts}) FROM ${homepageTeamEvents}
      WHERE ${homepageTeamEvents.runId} = ${homepageTeamRuns.id}),
    ${homepageTeamRuns.startedAt}
  )
)`

export interface TeamConfig {
  team: TeamId
  enabled: boolean
  dailyCents: number
  maxRunsPerDay: number
  /** When true, suggestions this team acts on auto-approve at creation (062). */
  autoApproveSuggestions: boolean
  /** Homepage-only extras (undefined for other teams). */
  buildCents?: number
  maxImagesPerDay?: number
  /** Video-only extra (065): hard per-video cost ceiling in cents. */
  maxCostCents?: number
  /** Video-only extra (078): hard cap on jobs one enqueue-set call may expand to. */
  maxVariantsPerSet?: number
}

function num(v: string | undefined, fallback: number): number {
  if (v == null) return fallback
  const n = parseInt(v, 10)
  return Number.isFinite(n) ? n : fallback
}

/**
 * Config, valves, and the active-brief id are cached ~60s (L1 + KV) so gate()
 * doesn't re-read pipeline_settings from Neon before every paid agent step.
 * Admin edits call invalidateTeamSettingsCache(); worst case an un-invalidated
 * write (e.g. a direct DB edit) takes effect within the TTL. Kill-switch
 * flips therefore land within a minute, which is well inside the multi-minute
 * cadence of any team run.
 */
const SETTINGS_CACHE_TTL_SEC = 60

/**
 * Neon compute burn fix (owner direction 2026-11-27). Valves and team config
 * used to expire from KV after 60s too, so any steady traffic (a PDP render
 * reads `reviews_pdp_enabled`) re-read `pipeline_settings` from Neon about
 * once a minute, which alone keeps the compute from ever suspending.
 *
 * Now the per-instance L1 still expires after SETTINGS_CACHE_TTL_SEC, so a
 * flip lands on every instance within a minute exactly as before, but the
 * shared KV copy lives for SETTINGS_KV_TTL_SEC. That is safe because every
 * valve write goes through setPipelineSettingAudited, which calls
 * invalidateTeamSettingsCache() and kvDel's these keys, so the next read after
 * a flip misses KV and goes to Neon. Only an out-of-band write (a raw SQL edit)
 * waits for the long TTL.
 */
const SETTINGS_KV_TTL_SEC = 6 * 3600

interface SettingsEntry<T> { data: T; ts: number }

/** L1 for SETTINGS_CACHE_TTL_SEC, KV for SETTINGS_KV_TTL_SEC, Neon on a KV miss. */
async function settingsCached<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const hit = await kvGetMemo<SettingsEntry<T>>(key, SETTINGS_CACHE_TTL_SEC)
  if (hit && typeof hit === 'object' && 'data' in hit) return hit.data
  const entry: SettingsEntry<T> = { data: await fn(), ts: Date.now() }
  await kvSet(key, entry, SETTINGS_KV_TTL_SEC)
  primeKvMemo(key, entry)
  return entry.data
}

export async function getTeamConfig(team: TeamId): Promise<TeamConfig> {
  return settingsCached(`team:cfg:${team}`, () => getTeamConfigUncached(team))
}

async function getTeamConfigUncached(team: TeamId): Promise<TeamConfig> {
  const keys = teamKeys(team)
  const rows = await db
    .select()
    .from(pipelineSettings)
    .where(sql`${pipelineSettings.key} LIKE ${team + '_team_%'}`)
  const map = new Map(rows.map(r => [r.key, r.value]))
  const d = TEAM_DEFAULTS[team]
  const cfg: TeamConfig = {
    team,
    enabled:                (map.get(keys.enabled) ?? 'false') === 'true',
    dailyCents:             num(map.get(keys.dailyCents), d.dailyCents),
    maxRunsPerDay:          num(map.get(keys.maxRunsPerDay), d.maxRunsPerDay),
    autoApproveSuggestions: (map.get(keys.autoApproveSuggestions) ?? 'false') === 'true',
  }
  if (team === 'homepage') {
    cfg.buildCents = num(map.get(TEAM_KEYS.buildCents), 10000)
    cfg.maxImagesPerDay = num(map.get(TEAM_KEYS.maxImagesPerDay), 12)
  } else if (team === 'content') {
    cfg.maxImagesPerDay = num(map.get(CONTENT_EXTRA_KEYS.maxImagesPerDay), CONTENT_MAX_IMAGES_DEFAULT)
  } else if (team === 'social') {
    cfg.maxImagesPerDay = num(map.get(SOCIAL_EXTRA_KEYS.maxImagesPerDay), SOCIAL_MAX_IMAGES_DEFAULT)
  } else if (team === 'video') {
    cfg.maxCostCents = num(map.get(VIDEO_EXTRA_KEYS.maxCostCents), VIDEO_MAX_COST_CENTS_DEFAULT)
    cfg.maxVariantsPerSet = num(map.get(VIDEO_EXTRA_KEYS.maxVariantsPerSet), VIDEO_MAX_VARIANTS_PER_SET_DEFAULT)
  }
  return cfg
}

/** True when a standalone valve (social autopost, suggestion apply) is on. */
export async function getValve(key: (typeof VALVE_KEYS)[keyof typeof VALVE_KEYS]): Promise<boolean> {
  return settingsCached(`team:valve:${key}`, async () => {
    const [row] = await db
      .select()
      .from(pipelineSettings)
      .where(eq(pipelineSettings.key, key))
      .limit(1)
    return row?.value === 'true'
  })
}

/**
 * FAIL-OPEN kill-switch read for the live conversation channels (chat_enabled,
 * sms_agent_enabled). Unlike getValve — which treats a missing row as OFF —
 * a kill switch only trips when the row is explicitly 'false': a missing row,
 * an unapplied migration, or a slow/erroring DB must never take a customer
 * channel down. Same 60s cache; admin writes bust it via
 * invalidateTeamSettingsCache().
 */
export async function getKillSwitch(key: (typeof VALVE_KEYS)[keyof typeof VALVE_KEYS]): Promise<boolean> {
  try {
    return await settingsCached(`team:valve:${key}`, async () => {
      const [row] = await db
        .select()
        .from(pipelineSettings)
        .where(eq(pipelineSettings.key, key))
        .limit(1)
      return row?.value !== 'false'
    })
  } catch (err) {
    console.error(`[team] kill-switch read failed for ${key} — failing open`, err)
    return true
  }
}

/**
 * Bust the team config/valve caches after an admin settings write, both the
 * per-instance L1 and the shared KV L2, so toggles land immediately instead
 * of within the TTL.
 */
export async function invalidateTeamSettingsCache(): Promise<void> {
  invalidateCache('team:cfg:')
  invalidateCache('team:valve:')
  const keys = [
    ...TEAM_IDS.map(t => `team:cfg:${t}`),
    ...Object.values(VALVE_KEYS).map(k => `team:valve:${k}`),
  ]
  await Promise.all(keys.map(k => kvDel(k)))
}

// ── Daily spend/image counters (KV write-through, Neon as source of truth) ──
//
// gate() used to re-run a SUM over the ever-growing api_token_log on every
// call. Instead, today's totals live in a KV counter that token-log.server.ts
// bumps on each spend write. Neon stays the source of truth: the counter is
// seeded from a real SUM when missing and re-seeded every RESEED window, so
// any drift (a lost KV increment, per-row rounding) self-heals within minutes.

const SPEND_KV_TTL_SEC = 26 * 3600      // daily keys; TTL just prevents buildup
const SPEND_RESEED_MS = 15 * 60_000

function utcDay(): string {
  return new Date().toISOString().slice(0, 10)
}

async function counterRead(
  key: string,
  sumFromDb: () => Promise<number>,
  opts?: { forceFresh?: boolean },
): Promise<number> {
  const seedKey = `${key}:seededAt`
  // #5929: a caller may force a re-seed from the DB source of truth, ignoring
  // the cached KV value. Used by gate() to confirm an at/over-budget reading
  // before it skips a run, so a stale or inflated counter can never be the sole
  // reason a team forfeits a pass. The re-seed still overwrites the KV counter
  // below, so a phantom value self-heals for every later read too.
  if (!opts?.forceFresh) {
    const [count, seededAt] = await Promise.all([kvGet<number>(key), kvGet<number>(seedKey)])
    if (typeof count === 'number' && typeof seededAt === 'number' && Date.now() - seededAt < SPEND_RESEED_MS) {
      return count
    }
  }
  const fresh = await sumFromDb()
  // A concurrent bump between the SUM and this SET is dropped from the
  // counter (never from the DB); the next re-seed picks it up.
  await Promise.all([
    kvSet(key, fresh, SPEND_KV_TTL_SEC),
    kvSet(seedKey, Date.now(), SPEND_KV_TTL_SEC),
  ])
  return fresh
}

/**
 * Today's team spend (USD cents) from api_token_log feature '{team}-%', plus
 * any override labels attributed to the team (FEATURE_TEAM_OVERRIDES — e.g.
 * 'notebook-images' bills to content even though it carries no team prefix;
 * ticket #581 found those real dollars counting against no team at all).
 */
export async function getTodaySpendCents(
  team: TeamId,
  opts?: { forceFresh?: boolean },
): Promise<number> {
  return counterRead(teamSpendKvKey(team, utcDay()), async () => {
    const extras = extraSpendFeaturesForTeam(team)
    const featureCond = extras.length
      ? sql`(feature LIKE ${team + '-%'} OR feature IN (${sql.join(extras.map(f => sql`${f}`), sql`, `)}))`
      : sql`feature LIKE ${team + '-%'}`
    const res = await db.execute(
      sql`SELECT COALESCE(SUM(est_cost_usd), 0)::float8 AS dollars
          FROM api_token_log
          WHERE ts >= current_date AND ${featureCond}`,
    )
    const dollars = Number((res.rows?.[0] as { dollars?: number } | undefined)?.dollars ?? 0)
    return Math.round(dollars * 100)
  }, opts)
}

/**
 * Count of this team's runs started today. Pass the caller's own run id so a
 * routine that starts its row before gating doesn't count itself toward the cap.
 */
export async function getTodayRunCount(team: TeamId, excludeRunId?: number): Promise<number> {
  const res = await db.execute(
    excludeRunId == null
      ? sql`SELECT COUNT(*)::int AS n FROM homepage_team_runs
            WHERE started_at >= current_date AND team = ${team}`
      : sql`SELECT COUNT(*)::int AS n FROM homepage_team_runs
            WHERE started_at >= current_date AND team = ${team} AND id <> ${excludeRunId}`,
  )
  return Number((res.rows?.[0] as { n?: number } | undefined)?.n ?? 0)
}

/**
 * Count of images `team` generated today, summed over that team's image
 * feature labels (TEAM_IMAGE_FEATURES: homepage-images, notebook-images/
 * content-images, social-images/social-drafts). Was hardcoded to the homepage
 * feature, which made every other team's cap decorative (tickets #3678/#3390/
 * #581). Rows land in api_token_log at GENERATION time, so
 * rejected-then-never-uploaded candidates still count (ticket #887). Returns 0
 * for a team with no image features configured.
 *
 * Ticket #5429 added three more corrections on top of the feature list above:
 *
 *  1. `input_tokens = 0 AND output_tokens = 0` — a feature can be SHARED
 *     between image rows and plain token rows ('social-drafts' carries both
 *     the drafting routine's Claude turns and its atlas/seedream image
 *     calls). `logImageCost` always writes a zero-token row and
 *     `logApiTokens` never does for a real model call, so this is the
 *     structural signature of "this row is actually an image", independent of
 *     which feature label it landed under. Verified against production: this
 *     plus the feature list above sums to exactly 34 for social since
 *     2026-08-22, matching the real generation count cited in #5429.
 *
 *  2. `caller NOT IN OWNER_IMAGE_CALLERS` — an owner-initiated Studio
 *     regenerate is real spend (still counted in getTodaySpendCents) but not
 *     the scheduled agent's own generation; it must not shrink the agent's
 *     daily allowance the way it did in run 475 (4 of the 13 images that
 *     tripped the cap carried caller='owner-slate-preview').
 *
 *  3. An explicit UTC-midnight boundary rather than the bare `current_date`
 *     this used to compare against. `current_date` resolves in whatever
 *     TimeZone the Postgres session happens to be running under, and the KV
 *     cache key above (`utcDay()`) is always UTC; if those two ever disagree,
 *     a reseed after UTC midnight can silently inherit the wrong day's count
 *     into a fresh KV key. Pinning the boundary explicitly removes that
 *     dependence entirely rather than relying on a session setting staying
 *     what it is today.
 */
export async function getTodayImageCount(team: TeamId = 'homepage'): Promise<number> {
  const features = TEAM_IMAGE_FEATURES[team]
  if (!features?.length) return 0
  const day = utcDay()
  return counterRead(teamImagesKvKey(team, day), async () => {
    const dayStartIso = `${day}T00:00:00Z`
    const res = await db.execute(
      sql`SELECT COALESCE(SUM(request_count), 0)::int AS n
          FROM api_token_log
          WHERE ts >= ${dayStartIso}::timestamptz
            AND feature IN (${sql.join(features.map(f => sql`${f}`), sql`, `)})
            AND input_tokens = 0 AND output_tokens = 0
            AND (caller IS NULL OR caller NOT IN (${sql.join(OWNER_IMAGE_CALLERS.map(c => sql`${c}`), sql`, `)}))`,
    )
    return Number((res.rows?.[0] as { n?: number } | undefined)?.n ?? 0)
  })
}

/**
 * True if a run of THIS TEAM is currently in progress (active within the idle
 * timeout). Teams don't block each other, a social run never locks homepage.
 * Callers that already hold a run row pass excludeRunId to avoid self-blocking.
 */
export async function isRunInProgress(team: TeamId, excludeRunId?: number): Promise<boolean> {
  const since = new Date(Date.now() - maxRunIdleTimeoutMin(team) * 60_000)
  const conditions = [
    eq(homepageTeamRuns.team, team),
    eq(homepageTeamRuns.status, 'running'),
    sql`${lastActivityAt} >= ${since}`,
  ]
  if (excludeRunId !== undefined) conditions.push(ne(homepageTeamRuns.id, excludeRunId))
  const [row] = await db
    .select({ id: homepageTeamRuns.id })
    .from(homepageTeamRuns)
    .where(and(...conditions))
    .limit(1)
  return !!row
}

/**
 * The sibling run currently holding this team's concurrency lock, with how
 * long it has been silent, or null when none is. Same predicate as
 * isRunInProgress; the extra detail exists so a gate refusal can NAME the
 * blocker (id + idle age) instead of a bare run_in_progress, which is what
 * lets a low-frequency routine decide to wait out a suspiciously quiet
 * sibling rather than silently forfeiting its weekly slot (ticket #3191).
 */
export async function getBlockingRun(
  team: TeamId,
  excludeRunId?: number,
): Promise<{ id: number; runType: string; idleMinutes: number } | null> {
  const since = new Date(Date.now() - maxRunIdleTimeoutMin(team) * 60_000)
  const conditions = [
    eq(homepageTeamRuns.team, team),
    eq(homepageTeamRuns.status, 'running'),
    sql`${lastActivityAt} >= ${since}`,
  ]
  if (excludeRunId !== undefined) conditions.push(ne(homepageTeamRuns.id, excludeRunId))
  const [row] = await db
    .select({
      id: homepageTeamRuns.id,
      runType: homepageTeamRuns.runType,
      idleSec: sql<number>`EXTRACT(epoch FROM now() - ${lastActivityAt})::float8`,
    })
    .from(homepageTeamRuns)
    .where(and(...conditions))
    .orderBy(desc(homepageTeamRuns.startedAt))
    .limit(1)
  if (!row) return null
  return {
    id: row.id,
    runType: row.runType ?? '',
    idleMinutes: Math.max(0, Math.floor(Number(row.idleSec ?? 0) / 60)),
  }
}

/**
 * Mark zombie rows failed across ALL teams: status='running' with no recorded
 * activity for the team's idle timeout, meaning the routine died without
 * posting a final update. A slow-but-reporting run is not a zombie and is left
 * alone. Teams with a shorter override sweep on their own cutoff; everything
 * else, including any unknown/legacy team value, falls under the default so a
 * zombie can never dodge the reaper by having an unrecognised team.
 */
export async function expireStaleRuns(): Promise<void> {
  const overrides = Object.entries(RUN_IDLE_TIMEOUT_MIN_BY_TEAM) as Array<[TeamId, number]>
  // Flattened (team, runType, mins) triples, ticket #6760's per-runType tier.
  const runTypeOverrides = (Object.entries(RUN_IDLE_TIMEOUT_MIN_BY_TEAM_RUNTYPE) as Array<[TeamId, Record<string, number>]>)
    .flatMap(([team, byRunType]) => Object.entries(byRunType).map(([runType, mins]): [TeamId, string, number] => [team, runType, mins]))
  const expireSet = (mins: number) => ({
    status: 'failed',
    error: `auto-expired: no recorded activity for ${mins} minutes`,
    finishedAt: new Date(),
  })

  // Tier 1: the default cutoff, for every team with no team-level override.
  // A runType override only ever exists inside a team that already HAS a
  // team-level override (strategy), so it is already excluded here — no
  // separate runType exclusion needed at this tier.
  const defaultCutoff = new Date(Date.now() - RUN_IDLE_TIMEOUT_MIN_DEFAULT * 60_000)
  const defaultConds = [eq(homepageTeamRuns.status, 'running'), sql`${lastActivityAt} < ${defaultCutoff}`]
  if (overrides.length > 0) {
    defaultConds.push(sql`${homepageTeamRuns.team} NOT IN (${sql.join(overrides.map(([t]) => sql`${t}`), sql`, `)})`)
  }
  await db
    .update(homepageTeamRuns)
    .set(expireSet(RUN_IDLE_TIMEOUT_MIN_DEFAULT))
    .where(and(...defaultConds))

  // Tier 2: each team-level override, excluding any runType inside it that
  // has its own (necessarily longer, see maxRunIdleTimeoutMin) tier-3 cutoff.
  for (const [team, mins] of overrides) {
    const cutoff = new Date(Date.now() - mins * 60_000)
    const conds = [
      eq(homepageTeamRuns.status, 'running'),
      eq(homepageTeamRuns.team, team),
      sql`${lastActivityAt} < ${cutoff}`,
    ]
    const exemptRunTypes = runTypeOverrides.filter(([t]) => t === team).map(([, rt]) => rt)
    if (exemptRunTypes.length > 0) {
      conds.push(sql`${homepageTeamRuns.runType} NOT IN (${sql.join(exemptRunTypes.map(rt => sql`${rt}`), sql`, `)})`)
    }
    await db.update(homepageTeamRuns).set(expireSet(mins)).where(and(...conds))
  }

  // Tier 3: per-runType overrides (ticket #6760).
  for (const [team, runType, mins] of runTypeOverrides) {
    const cutoff = new Date(Date.now() - mins * 60_000)
    await db
      .update(homepageTeamRuns)
      .set(expireSet(mins))
      .where(and(
        eq(homepageTeamRuns.status, 'running'),
        eq(homepageTeamRuns.team, team),
        eq(homepageTeamRuns.runType, runType),
        sql`${lastActivityAt} < ${cutoff}`,
      ))
  }
}

export interface GateResult {
  team: TeamId
  enabled: boolean
  /** Why a run is refused, when ok=false. */
  reason?: 'disabled' | 'over_budget' | 'over_run_cap' | 'run_in_progress' | 'over_image_cap'
  /**
   * Present only when reason='run_in_progress': the sibling run holding the
   * lock and how long it has been silent. A weekly-cadence routine uses this
   * to decide whether to re-check the gate later in the same session (its
   * only same-day retry path) instead of forfeiting the week (ticket #3191).
   */
  blockingRun?: { id: number; runType: string; idleMinutes: number }
  ok: boolean
  dailyCents: number
  spentCents: number
  remainingCents: number
  runsToday: number
  maxRunsPerDay: number
  /** Real count for every team with a configured image cap; 0/0 otherwise. */
  imagesToday: number
  /**
   * Present only for a team that has a configured image cap (homepage,
   * content, social). Omitted for teams where an image cap does not apply
   * (video), so a missing field reads as "not applicable" rather than as a
   * literal 0 meaning "zero images allowed". Enforcement is unaffected: the
   * cap branches below guard on cfg.maxImagesPerDay directly.
   */
  maxImagesPerDay?: number
  /** Active strategy brief id, so routines know to fetch it (null = none yet). */
  activeBriefId: number | null
  /** Content-only: standalone valves the routine needs (absent for other teams). */
  valves?: { autopublish: boolean }
  /** Content-only: today's weekday->category slot, computed server-side in PT. */
  contentSlot?: ContentSlot
}

/**
 * The gate every scheduled routine calls before doing anything paid. Returns
 * ok=false (with a reason) when disabled, over budget, over the daily run cap,
 * over the image cap (any team with a cap configured), or a same-team run is
 * already in progress.
 */
export async function gate(team: TeamId, excludeRunId?: number): Promise<GateResult> {
  // Zombie cleanup is time-based housekeeping, not a per-call invariant:
  // throttle it to once per 5 min store-wide (well inside the 20-min lock
  // window) instead of an UPDATE on every gate call.
  if (await kvSetNX('team:expire-stale:throttle', String(Date.now()), 300)) {
    // Same throttle, same reason: both are "a worker died holding something".
    await Promise.all([expireStaleRuns(), expireStaleClaims()])
  }
  const [cfg, spentCentsCached, runsToday, imagesToday, blockingRun, briefId, autopublish] = await Promise.all([
    getTeamConfig(team),
    getTodaySpendCents(team),
    getTodayRunCount(team, excludeRunId),
    // Counted for every team with image features, not just homepage (#3390):
    // getTodayImageCount returns 0 on its own for a team with none configured.
    getTodayImageCount(team),
    getBlockingRun(team, excludeRunId),
    getActiveBriefId(),
    team === 'content' ? getValve(VALVE_KEYS.contentAutopublish) : Promise.resolve(undefined),
  ])
  // #5929: never issue an over_budget skip on a stale or inflated KV spend
  // counter. If the cached counter reads at/over budget, re-confirm against the
  // DB source of truth (a forced re-seed) before trusting it. Strictly
  // corrective: the fresh read replaces the cached value with the real DB sum,
  // which can only be equal or LOWER when the counter drifted high, so a
  // genuinely over-budget team still skips while a phantom (e.g. run 528's
  // 3649c counter against a ~4c DB sum) no longer forfeits the pass. Only paid
  // when the cheap cached read already says over budget, so the common
  // under-budget path adds no query.
  const spentCents = cfg.dailyCents - spentCentsCached <= 0
    ? await getTodaySpendCents(team, { forceFresh: true })
    : spentCentsCached
  const remainingCents = Math.max(0, cfg.dailyCents - spentCents)
  // Coalesced only for the enforcement comparisons below (byte-for-byte
  // unchanged). The gate RESPONSE omits maxImagesPerDay entirely when the team
  // has no cap configured, so callers never see an invented 0 (see the field's
  // doc comment on GateResult).
  const maxImagesPerDay = cfg.maxImagesPerDay ?? 0
  const base = {
    team,
    enabled: cfg.enabled,
    dailyCents: cfg.dailyCents,
    spentCents,
    remainingCents,
    runsToday,
    maxRunsPerDay: cfg.maxRunsPerDay,
    imagesToday,
    ...(cfg.maxImagesPerDay != null ? { maxImagesPerDay: cfg.maxImagesPerDay } : {}),
    activeBriefId: briefId,
    ...(autopublish !== undefined ? { valves: { autopublish } } : {}),
    ...(team === 'content' ? { contentSlot: contentSlotForDate(new Date()) } : {}),
  }
  if (!cfg.enabled)                   return { ...base, ok: false, reason: 'disabled' }
  if (blockingRun)                    return { ...base, ok: false, reason: 'run_in_progress', blockingRun }
  if (remainingCents <= 0)            return { ...base, ok: false, reason: 'over_budget' }
  if (runsToday >= cfg.maxRunsPerDay) return { ...base, ok: false, reason: 'over_run_cap' }
  // Image-cap enforcement for every team with a cap configured, not homepage
  // only (#3390/#3678). Homepage keeps its exact historical semantics (a cap
  // of 0 refuses the run). For the other capped teams a cap of 0 has always
  // meant "no image budget, run proceeds without art" (content ships posts
  // heroless), so 0 refuses image generation at the gen scripts — which read
  // imagesToday/maxImagesPerDay from this gate — rather than refusing the
  // whole run here.
  const imageCapEnforced =
    cfg.maxImagesPerDay != null && (team === 'homepage' || maxImagesPerDay > 0)
  const overImageCap = imageCapEnforced && imagesToday >= maxImagesPerDay
  if (imageCapRefusesRun(team, overImageCap))
    return { ...base, ok: false, reason: 'over_image_cap' }
  return { ...base, ok: true }
}

/**
 * Ticket #5429 fix 4: does an exceeded image cap refuse team's WHOLE run?
 *
 * Before this fix, YES for every capped team — contradicting the comment
 * above `gate()`'s image-cap block (whose "rather than refusing the whole run
 * here" was only ever true for the cap-of-0 case). Run 475 (2026-08-24 05:12
 * UTC) lost its entire evening pass — drafting, rework, the Step 6.5 gate
 * sweep, Step 7b triage — to imagesToday=13 > maxImagesPerDay=12, none of
 * which spends an image.
 *
 * Scoped to `social` only, the team this was diagnosed against. Homepage's
 * byte-for-byte historical behavior is untouched (still refuses the run on
 * ANY configured cap, including 0), and content is deliberately left as-is
 * too rather than re-litigated here. Money is unaffected either way: `gate()`
 * still refuses the whole run on `remainingCents <= 0` before this predicate
 * ever runs, and that check is untouched.
 *
 * Enforcement of the SPEND moves entirely to the generation call sites, which
 * already read (or, this PR, now read) `imagesToday`/`maxImagesPerDay` off
 * the gate response independent of `ok`: scripts/gen-social-image.ts step 2
 * already did; app/routes/api.team.social-image.tsx and
 * app/routes/api.admin.social-image.tsx previously relied on `ok` alone and
 * now check the numbers explicitly too (same PR).
 *
 * Exported (pure) so this is a direct unit test rather than something only
 * provable by standing up a fully-mocked `gate()` call.
 */
export function imageCapRefusesRun(team: TeamId, overImageCap: boolean): boolean {
  return overImageCap && team !== 'social'
}

// ── Run + event recorders (back the dashboard) ──────────────────────────────

/**
 * Ticket #16387: a caller that retries `op:'start'` after a transport hiccup
 * (a dropped connection, a proxy TLS failure) mints a brand-new run row every
 * time, and `homepage_team_runs` has no idempotency key to collapse those on.
 * Each duplicate still counts against that team's `{team}_team_max_runs` cap
 * for the day even though it did no work (runs 1478/1479 and 1325/1326, both
 * self-reported as a duplicate-on-retry and immediately skipped).
 *
 * Fixed with a short server-side dedupe window rather than a caller-supplied
 * key, since every existing caller (the scheduled routine prompts) already
 * calls `op:'start'` with no way to pass one. If this exact team+runType
 * already has a `status:'running'` row started in the last
 * `START_RUN_DEDUPE_WINDOW_MS`, return that row's id instead of inserting a
 * new one. A genuine second run of the same team+runType inside the window is
 * not a pattern this loop produces today (each scheduled pass starts at most
 * one run per team+runType), so the window only ever catches the retry case
 * it was written for.
 */
export const START_RUN_DEDUPE_WINDOW_MS = 60_000

export async function startRun(team: TeamId, runType: string): Promise<number> {
  const cutoff = new Date(Date.now() - START_RUN_DEDUPE_WINDOW_MS)
  const recent = await db
    .select({ id: homepageTeamRuns.id })
    .from(homepageTeamRuns)
    .where(and(
      eq(homepageTeamRuns.team, team),
      eq(homepageTeamRuns.runType, runType),
      eq(homepageTeamRuns.status, 'running'),
      gte(homepageTeamRuns.startedAt, cutoff),
    ))
    .orderBy(desc(homepageTeamRuns.startedAt))
    .limit(1)
  if (recent[0]) return recent[0].id

  const [row] = await db
    .insert(homepageTeamRuns)
    .values({ team, runType, status: 'running' })
    .returning({ id: homepageTeamRuns.id })
  return row!.id
}

export interface RunUpdate {
  status?: 'running' | 'succeeded' | 'failed' | 'skipped' | 'rolled_back'
  currentPhase?: string
  currentAgent?: string
  summary?: string
  prUrl?: string
  error?: string
  finished?: boolean
  incrementAttempt?: boolean
}

export async function updateRun(id: number, u: RunUpdate): Promise<void> {
  const patch: Record<string, unknown> = {}
  if (u.status) patch['status'] = u.status
  if (u.currentPhase !== undefined) patch['currentPhase'] = u.currentPhase
  if (u.currentAgent !== undefined) patch['currentAgent'] = u.currentAgent
  if (u.summary !== undefined) patch['summary'] = u.summary
  if (u.prUrl !== undefined) patch['prUrl'] = u.prUrl
  if (u.error !== undefined) patch['error'] = u.error
  if (u.finished) patch['finishedAt'] = new Date()
  if (u.incrementAttempt) patch['attemptCount'] = sql`${homepageTeamRuns.attemptCount} + 1`
  if (Object.keys(patch).length === 0) return
  await db.update(homepageTeamRuns).set(patch).where(eq(homepageTeamRuns.id, id))
}

export interface TeamEvent {
  runId: number
  eventType: 'step' | 'message' | 'tool' | 'decision' | 'error'
  summary: string
  agentRole?: string | undefined
  phase?: string | undefined
  transcriptRef?: string | undefined
}

export async function recordEvent(e: TeamEvent): Promise<void> {
  await db.insert(homepageTeamEvents).values({
    runId:         e.runId,
    eventType:     e.eventType,
    summary:       e.summary,
    agentRole:     e.agentRole ?? null,
    phase:         e.phase ?? null,
    transcriptRef: e.transcriptRef ?? null,
  })
}

/** Recent runs for the dashboard (newest first), optionally filtered by team. */
export async function listRecentRuns(team?: TeamId, limit = 25) {
  const q = db.select().from(homepageTeamRuns)
  return (team ? q.where(eq(homepageTeamRuns.team, team)) : q)
    .orderBy(desc(homepageTeamRuns.startedAt))
    .limit(limit)
}

/** Events for one run (oldest first — timeline order). */
export async function listRunEvents(runId: number) {
  return db
    .select()
    .from(homepageTeamEvents)
    .where(eq(homepageTeamEvents.runId, runId))
    .orderBy(homepageTeamEvents.ts)
}

/**
 * Recent events across runs — cross-team visibility for the store-strategist's
 * weekly retro. Optionally filter to one team; newest first.
 */
export async function listRecentEvents(team?: TeamId, sinceDays = 7, limit = 500) {
  const since = new Date(Date.now() - sinceDays * 24 * 60 * 60_000)
  const conditions = [gte(homepageTeamEvents.ts, since)]
  if (team) conditions.push(eq(homepageTeamRuns.team, team))
  return db
    .select({
      id:        homepageTeamEvents.id,
      runId:     homepageTeamEvents.runId,
      team:      homepageTeamRuns.team,
      ts:        homepageTeamEvents.ts,
      agentRole: homepageTeamEvents.agentRole,
      phase:     homepageTeamEvents.phase,
      eventType: homepageTeamEvents.eventType,
      summary:   homepageTeamEvents.summary,
    })
    .from(homepageTeamEvents)
    .innerJoin(homepageTeamRuns, eq(homepageTeamEvents.runId, homepageTeamRuns.id))
    .where(and(...conditions))
    .orderBy(desc(homepageTeamEvents.ts))
    .limit(limit)
}

// ── Improvement bus (suggestions) ────────────────────────────────────────────
//
// Lifecycle: proposed -> approved|dismissed (owner in the admin UI, OR
//                        auto-approved at creation when the acting team's
//                        `{team}_team_auto_approve_suggestions` valve is on)
//                     -> pr_open (agent-editor opens a PR)
//                     -> applied (owner merges the PR)
// Agents may only CREATE proposed rows and MARK approved rows pr_open/applied;
// they can never flip proposed->approved. That transition is the owner's, or
// the acting team's auto-approve valve (which the owner controls).
//
// The richer ticket lifecycle (claims, QA review, release-engine apply) is
// additive and lives further down under "Ticket lifecycle (070)". Everything
// in this section keeps its exact pre-070 behaviour.

/**
 * Every kind the executor taxonomy knows. `code` is claimed by the daily dev
 * routine, `instructions`/`agent-def`/`config` by agent-editor, and the rest
 * route to a daily run or to the owner. A kind outside this list has no
 * executor at all, so a row filed under one would sit in the queue forever
 * with nothing scheduled to ever read it.
 */
export const KNOWN_TICKET_KINDS: readonly string[] = [
  'code', 'instructions', 'agent-def', 'config',
  'campaign', 'promo', 'program', 'process', 'strategy',
]

/**
 * Coerce an unknown kind to `process` while preserving what the caller said.
 *
 * Agents invent kinds ('bug', 'improvement', 'seo') and the column is
 * write-once at insert, so before this a typo'd kind either landed in a
 * no-executor bucket nobody sweeps or, past 16 characters, failed the insert
 * outright. `process` is the safest landing: it is the kind the hygiene pass
 * and the daily runs already read, and rekindSuggestion can move it to a real
 * lane later. The original string is preserved by prefixing the suggestion
 * text, so triage can see what was meant.
 */
export function normalizeTicketKind(kind: string | undefined): { kind: string; original: string | null } {
  if (kind === undefined) return { kind: 'process', original: null }
  if (KNOWN_TICKET_KINDS.includes(kind)) return { kind, original: null }
  return { kind: 'process', original: kind }
}

export interface SuggestionInput {
  team: TeamId
  targetTeam?: TeamId | undefined
  runId?: number | undefined
  category: string   // model|turns|caching|prompt|agents|other
  kind?: string | undefined // process|strategy|instructions|agent-def|config|code|campaign|promo|program
  suggestion: string
  estSavingsUsd?: number | undefined
  cxRisk?: 'low' | 'med' | 'high' | undefined
  /** Ticket priority, 1 (highest) .. 5 (lowest). Defaults to 3 (070). */
  priority?: number | undefined
  /**
   * Stable identity for a recurring signal (070). While a ticket carrying this
   * key is still live (status not in applied|dismissed) a second insert with
   * the same key is a no-op, so a metric that trips every day reopens the
   * conversation on one ticket instead of flooding the queue.
   */
  dedupeKey?: string | undefined
  /**
   * Whether `dedupeKey` names an ongoing condition (`recurring`, the default)
   * or one day's occurrence (`daily`). A recurring key has its date stamps
   * stripped during canonicalization, because a key carrying today's date can
   * never dedupe against itself tomorrow — that is how one 500 became a fresh
   * ticket every morning. Pass `daily` only when a new row per day is the
   * point, as in the new-products enrichment campaign.
   */
  dedupeScope?: DedupeScope | undefined
  /** Soft deadline for the ticket, ISO string or Date (070). */
  dueAt?: string | Date | undefined
  /**
   * Id of the live row this filing replaces (#3406). Persisted to the
   * `supersedes_id` column, and on a successful create the superseded row is
   * moved out of the active set (proposed/approved -> dismissed) with a note
   * pointing at the new row. A superseded row already in flight (in_progress,
   * pr_open, in_review, verified, blocked) is never yanked out from under its
   * executor: it gets a note link naming the successor instead.
   */
  supersedesId?: number | undefined
  /**
   * Links to persist with the filing (#1686). Same shape as the transition
   * op's links, so ADR-008's "every agent PR ticket carries a pr link" is
   * satisfiable in the single create call.
   */
  links?: readonly TicketLinkInput[] | undefined
  /**
   * The agent doing the filing, used only to attribute the supersession
   * dismissal (#3406). Falls back to `agent:<team>` when absent so the
   * dismissal is never written as `owner` or `system` from an API call.
   */
  actor?: TicketActor | undefined
}

/** What happened to the row a create with `supersedesId` pointed at. */
export type SupersededOutcome = 'dismissed' | 'noted' | 'not-found' | 'error'

/**
 * File a suggestion. Returns the new row's id, or 0 when the insert was
 * absorbed by the dedupe_key partial-unique index (a live ticket for this
 * signal already exists). Callers that only care "is it filed" can ignore the
 * distinction; callers reporting counts should treat 0 as "already open".
 *
 * Unchanged contract: `createSuggestionDetailed` is the one that tells you
 * WHICH live ticket absorbed a duplicate.
 */
export async function createSuggestion(s: SuggestionInput): Promise<number> {
  const res = await createSuggestionDetailed(s)
  return res.deduped ? 0 : res.id
}

/**
 * As createSuggestion, but resolves the duplicate: on a dedupe collision it
 * looks up the live ticket carrying that key and returns its id, so an API
 * caller can answer "already filed, here it is" instead of a bare 0.
 */
export async function createSuggestionDetailed(
  s: SuggestionInput,
): Promise<{ id: number; deduped: boolean; superseded?: { id: number; outcome: SupersededOutcome } }> {
  // Owner triage (proposed -> approved) is automated per-team via the
  // `{team}_team_auto_approve_suggestions` valve. Key it off the team that ACTS
  // on the suggestion — its targetTeam, or the proposer when unrouted — so a
  // strategy-proposed row aimed at homepage auto-approves under homepage's
  // valve. A failed config read falls back to manual review (proposed).
  const actingTeam = s.targetTeam ?? s.team
  const autoApprove = await getTeamConfig(actingTeam)
    .then(c => c.autoApproveSuggestions)
    .catch(() => false)
  // An unknown kind is coerced to `process` (see normalizeTicketKind), and the
  // original string survives as a prefix on the suggestion text so triage and
  // a later rekind can see what the filer meant.
  const nk = normalizeTicketKind(s.kind)
  const suggestionText = nk.original === null
    ? s.suggestion
    : `[unknown kind '${nk.original.slice(0, 64)}' coerced to process] ${s.suggestion}`
  // Canonicalize before the insert AND before the collision lookup below, so
  // two filers who wrote the same signal in different casing, separators, or
  // with a date stamp land on one row instead of several. Raw keys are never
  // stored: a mix of raw and canonical rows would dedupe against neither.
  const dedupeKey = s.dedupeKey
    ? canonicalDedupeKey(s.dedupeKey, { scope: s.dedupeScope ?? 'recurring' }) || null
    : null
  if (s.dedupeKey && dedupeKey && s.dedupeScope !== 'daily' && hadDateStamp(s.dedupeKey)) {
    console.warn(
      `[team] dedupeKey '${s.dedupeKey}' carried a date stamp; canonicalized to '${dedupeKey}'. ` +
      'Pass dedupeScope:"daily" if a row per day is intended.',
    )
  }
  // #6762: a filing that already carries an open `pr` link (ADR-008 step 3 —
  // "opened a PR, file its ticket in the same breath") is a self-filed
  // PR-tracking ticket, not new work waiting on triage or a claim. Landing it
  // at 'approved' drops it into R-DEV's claim pool describing a PR that is
  // already written and pushed — phantom rework (#4539) — and there is no
  // repair path afterward, since 'approved' -> 'pr_open' is not an agent-
  // reachable edge. operating-system.md section 3 rule 4 and program-
  // manager.md both document the contract this enforces: it lands at
  // pr_open with the pr link, never as a bare kind:'code' row at approved.
  const hasOpenPrLink = (s.links ?? []).some(l => l.kind === 'pr' && l.state === 'open')
  const initialStatus: TicketStatus = hasOpenPrLink ? 'pr_open' : autoApprove ? 'approved' : 'proposed'
  const [row] = await db
    .insert(homepageTeamSuggestions)
    .values({
      team:          s.team,
      targetTeam:    s.targetTeam ?? null,
      runId:         s.runId ?? null,
      category:      s.category,
      kind:          nk.kind,
      suggestion:    suggestionText,
      estSavingsUsd: String(s.estSavingsUsd ?? 0),
      cxRisk:        s.cxRisk ?? 'low',
      status:        initialStatus,
      decidedBy:     initialStatus !== 'proposed' ? 'auto' : null,
      decidedAt:     initialStatus !== 'proposed' ? new Date() : null,
      priority:      s.priority ?? 3,
      dedupeKey,
      dueAt:         s.dueAt == null ? null : new Date(s.dueAt),
      // #3406: previously silently dropped, so no supersession was ever
      // recorded in data and superseded rows sat approved forever.
      supersedesId:  s.supersedesId ?? null,
    })
    // Untargeted DO NOTHING so the dedupe_key partial-unique index (070)
    // swallows a repeat filing instead of throwing inside a cron handler.
    .onConflictDoNothing()
    .returning({ id: homepageTeamSuggestions.id })
  if (row?.id) {
    // A genuinely new row. Exact matching already said "no duplicate", so ask
    // the softer question: did someone file this same signal under different
    // words? Advisory only — it records a note naming the suspect and never
    // merges, because a fuzzy match is sometimes wrong and a wrongly-merged
    // ticket is a defect that silently stops being tracked.
    if (dedupeKey) await noteNearDuplicate(row.id, dedupeKey)
    return finishCreate(s, row.id, false)
  }
  if (!dedupeKey) return { id: 0, deduped: false }
  // The insert was absorbed by uq_team_sugg_dedupe_key: find the live ticket
  // that owns the key so the caller can point at the open conversation.
  const [live] = await db
    .select({ id: homepageTeamSuggestions.id, status: homepageTeamSuggestions.status })
    .from(homepageTeamSuggestions)
    .where(and(
      eq(homepageTeamSuggestions.dedupeKey, dedupeKey),
      sql`${homepageTeamSuggestions.status} NOT IN ('applied', 'dismissed')`,
    ))
    .limit(1)
  if (!live) return { id: 0, deduped: false }
  // A `blocked` row still owns its dedupe key, and `blocked` has no edge any
  // agent can walk, so every later observation of the same condition was
  // silently swallowed by a ticket nobody was working. That is how the browser
  // checkout probe failed five days running against one three-day-old blocked
  // row (#455), and it is the same hole the detector self-close edge already
  // documents for `proposed`. Drive the blocked -> approved `system` edge the
  // ALLOWED map already permits and attach the fresh evidence, so the SAME
  // ticket comes back onto the board instead of the alarm going mute. No new
  // row, no silence, and the reopen is bounded to the row the key already
  // pointed at.
  if (live.status === 'blocked') {
    await reopenBlockedOnRepeatObservation(live.id, s.suggestion)
  }
  return finishCreate(s, live.id, true)
}

/**
 * Post-insert side effects shared by the fresh-insert and dedupe branches of
 * createSuggestionDetailed: persist any links the filing carried (#1686), and
 * resolve the supersession the filing declared (#3406). On the dedupe branch
 * the links attach to the live row that absorbed the filing, which is where
 * the release engine will look for a pr link, and the supersession still
 * resolves — the caller declared the old row replaced by whichever row now
 * tracks the signal.
 */
/**
 * Attach a "possible duplicate of #N" note when a newly-filed ticket's key is
 * near-identical to a live one's.
 *
 * Canonicalization only merges keys that differ cosmetically. It cannot merge
 * `conversion-status-500-regression` with `qa:conversion-status-500-...`,
 * because nothing in the strings says they are the same defect — a human (or
 * the apply pass's hygiene step) has to make that call. So this leaves a
 * pointer instead of acting: worst case it is a wrong guess costing one line
 * of ticket text, where a wrong auto-merge costs a tracked defect.
 *
 * Never throws. Filing a ticket must not fail because a bookkeeping note
 * could not be written.
 */
async function noteNearDuplicate(id: number, dedupeKey: string): Promise<void> {
  try {
    const liveRows = await db
      .select({ id: homepageTeamSuggestions.id, dedupeKey: homepageTeamSuggestions.dedupeKey })
      .from(homepageTeamSuggestions)
      .where(and(
        ne(homepageTeamSuggestions.id, id),
        sql`${homepageTeamSuggestions.dedupeKey} IS NOT NULL`,
        sql`${homepageTeamSuggestions.status} NOT IN ('applied', 'dismissed')`,
      ))
      .limit(500)

    const hit = findNearDuplicate(dedupeKey, liveRows)
    if (!hit) return

    const pct = Math.round(hit.score * 100)
    await addTicketLinks(id, [{
      kind: 'note',
      ref: `possible duplicate of #${hit.candidate.id} (key '${hit.key}', ${pct}% key overlap) — confirm before merging`,
    }])
  } catch (err) {
    console.warn(`[team] create #${id}: near-duplicate check failed:`, String(err).slice(0, 200))
  }
}

async function finishCreate(
  s: SuggestionInput,
  id: number,
  deduped: boolean,
): Promise<{ id: number; deduped: boolean; superseded?: { id: number; outcome: SupersededOutcome } }> {
  if (s.links?.length) {
    try {
      await addTicketLinks(id, s.links)
    } catch (err) {
      console.warn(`[team] create #${id}: persisting links failed:`, String(err).slice(0, 200))
    }
  }
  if (s.supersedesId == null || s.supersedesId === id) return { id, deduped }
  const actor: TicketActor = s.actor && AGENT_ACTOR_RE.test(s.actor) ? s.actor : `agent:${s.team}`
  const outcome = await resolveSupersession(s.supersedesId, id, actor)
  return { id, deduped, superseded: { id: s.supersedesId, outcome } }
}

/**
 * #3406: a create carrying `supersedesId` moves the superseded row out of the
 * active set. Only `proposed`/`approved` rows are dismissed — those are the
 * statuses where nothing is in flight, and they are exactly the edges the
 * delegated-supersession rule (#3573) opens for an agent actor whose note
 * references a live replacement. A row already claimed or in review keeps its
 * status and gets a note link naming the successor, so its executor decides.
 * Never throws: a failed supersession must not fail the create that carried
 * it, so failures degrade to a note (or to 'error' when even that fails).
 */
async function resolveSupersession(
  oldId: number,
  newId: number,
  actor: TicketActor,
): Promise<SupersededOutcome> {
  try {
    const [old] = await db
      .select({ id: homepageTeamSuggestions.id, status: homepageTeamSuggestions.status })
      .from(homepageTeamSuggestions)
      .where(eq(homepageTeamSuggestions.id, oldId))
      .limit(1)
    if (!old) return 'not-found'
    if ((TERMINAL_TICKET_STATUSES as readonly string[]).includes(old.status ?? '')) {
      // Already closed; the supersedes_id column on the new row records the
      // lineage and there is nothing to move.
      return 'noted'
    }
    if (old.status === 'proposed' || old.status === 'approved') {
      await transitionSuggestion(oldId, 'dismissed', actor, {
        note: `Superseded by #${newId}: replaced by a newer filing on create (supersedesId).`,
      })
      return 'dismissed'
    }
    // In flight: never yank a claimed/reviewed row out from under its executor.
    await addTicketLinks(oldId, [{
      kind: 'note',
      ref: `superseded by #${newId} (filed while this row was ${old.status}; left for its executor)`,
      state: old.status ?? undefined,
    }])
    return 'noted'
  } catch (err) {
    console.warn(`[team] supersession #${oldId} -> #${newId} failed:`, String(err).slice(0, 200))
    return 'error'
  }
}

/**
 * Put a blocked ticket back on the queue because its condition was observed
 * again. Best-effort by construction: a detector filing a routine observation
 * must never fail because the reopen lost a race, so a rejected transition is
 * swallowed and the caller still gets its `deduped` answer.
 */
async function reopenBlockedOnRepeatObservation(id: number, evidence: string): Promise<void> {
  try {
    await transitionSuggestion(id, 'approved', 'system', {
      note: `Re-observed while blocked, reopened by the detector: ${evidence.slice(0, 600)}`,
    })
  } catch {
    // Raced with another writer, or the row moved off `blocked` in between.
    // Either way the ticket is no longer silently muted, which is the point.
  }
}

/**
 * ADR-008 step 2. File a ticket for a PR that already exists and carries none.
 *
 * The release engine refuses to merge an eligible PR without a linked ticket in
 * status `verified`. Work born in an owner-attended session never touches the
 * bus, so it can never acquire that ticket, and the owner merges it by hand
 * forever. This is the backstop that gives such a PR a bus row so QA can review
 * it and the engine can then merge it.
 *
 * Deliberately NOT a `transitionSuggestion` call: there is no prior status to
 * transition from. It is a raw insert at `pr_open`, which is the literal truth
 * (a PR is open, waiting on QA). Routing it through `proposed → approved →
 * in_progress` would be theatre, since the work is already done and there is no
 * claim to make.
 *
 * This writes no new capability into the merge path. The row lands at `pr_open`,
 * and every gate downstream is unchanged: QA still has to verify it, the
 * protected-path classifier still runs first, CI still has to be green. All it
 * removes is the state where a PR is structurally unreviewable.
 *
 * Idempotency comes from `dedupeKey`, not from a GitHub label: the partial-
 * unique index from migration 070 covers rows whose status is not applied or
 * dismissed, so a second call for the same PR is swallowed by
 * `onConflictDoNothing` while the first ticket is still live. That also means a
 * ticket the owner dismisses will be re-filed if the PR is still open and still
 * ticket-less, which is correct: dismissing the ticket does not close the PR.
 *
 * Returns the new ticket id, or 0 when the insert was deduped.
 */
export async function fileTicketForOpenPr(input: {
  prNumber: number
  prUrl: string
  prTitle: string
  headRef: string
}): Promise<number> {
  const [row] = await db
    .insert(homepageTeamSuggestions)
    .values({
      team:       'strategy',
      category:   'other',
      kind:       'code',
      // The PR title is opaque text here, never executed, and rendered through
      // escapeHtml downstream like every other suggestion body.
      suggestion:
        `Auto-filed for PR #${input.prNumber} (${input.headRef}), which had no linked ticket. ` +
        `Title: ${input.prTitle}\n\n` +
        `The work is already done and the PR is open. QA should review the diff and the ` +
        `rendered preview as normal, then verify or bounce. DONE WHEN: QA has recorded a ` +
        `verdict on ${input.prUrl}.`,
      status:     'pr_open',
      // `auto` matches how the auto-approve valves record a non-human decision.
      decidedBy:  'auto',
      // The owner is the only actor who can move a bounced ticket back to
      // `pr_open` after pushing a fix, and this work came from his session.
      assignee:   'owner',
      applyRef:   input.prUrl,
      priority:   3,
      dedupeKey:  autofileDedupeKey(input.prNumber),
    })
    .onConflictDoNothing()
    .returning({ id: homepageTeamSuggestions.id })

  if (!row?.id) return 0

  // The link table is what `resolveTicketForPr` reads first and trusts most, so
  // the engine finds this ticket on its next cycle without going near the title
  // parser.
  await addTicketLinks(row.id, [{ kind: 'pr', ref: input.prUrl, state: 'open' }])
  return row.id
}

/** Stable dedupe key for an auto-filed ticket. Also the marker that lets the
 *  abandoned-PR sweep restrict itself to rows it created. */
export function autofileDedupeKey(prNumber: number): string {
  return `autofile:pr-${prNumber}`
}

export interface SuggestionListFilter {
  team?: TeamId | undefined
  targetTeam?: TeamId | undefined
  status?: string | undefined
  /** Any-of status filter (070); combines with `status` as an additional AND. */
  statuses?: readonly string[] | undefined
  /** Any-of kind filter (070). */
  kinds?: readonly string[] | undefined
  assignee?: string | undefined
  /**
   * Any-of dedupe-key filter. Exists so a detector that files rows under a
   * known key can find them again to close them: before this, the only
   * key-to-id lookup in the codebase was inlined inside createSuggestionDetailed
   * and unexported, so the one caller that needed it went around the transition
   * map with a bulk UPDATE instead.
   */
  dedupeKeys?: readonly string[] | undefined
  updatedSince?: Date | undefined
  limit?: number | undefined
  /**
   * priority = work-queue order (most urgent, then oldest).
   * age      = oldest first.
   * created  = newest first (default, what the admin dashboard has always had).
   */
  orderBy?: 'priority' | 'age' | 'created' | undefined
}

export const SUGGESTION_LIST_MAX = 200

/**
 * The effective sort mode a list call will use (#2071). Explicit orderBy wins.
 * A status-filtered call with no orderBy sorts OLDEST first ('age'): a
 * status-filtered list is a work queue, and under truncation a desc default
 * silently and permanently hides the oldest rows — exactly the stale ones —
 * while an asc default only delays the newest, which are re-listed next run
 * anyway (verified live 2026-08-08: row #12, 26 days old, sat just past the
 * newest-100 cut and was invisible to six consecutive apply passes). An
 * unfiltered call keeps 'created' (newest first), which is what the admin
 * dashboard has always had.
 */
export function resolveListOrder(
  filter: Pick<SuggestionListFilter, 'orderBy' | 'status' | 'statuses'>,
): 'priority' | 'age' | 'created' {
  if (filter.orderBy) return filter.orderBy
  if (filter.status || filter.statuses?.length) return 'age'
  return 'created'
}

/**
 * Exported for the same reason `buildClaimQuery` is: the target_team semantics
 * are load-bearing and easier to prove against the rendered predicate than
 * through a mocked select chain. Pure — no IO.
 */
export function listConditions(filter: SuggestionListFilter): SQL[] {
  const conditions: SQL[] = []
  if (filter.team) conditions.push(eq(homepageTeamSuggestions.team, filter.team))
  // NULL target_team means "the proposer owns it", which createSuggestion already
  // declares at the write side (`const actingTeam = s.targetTeam ?? s.team`) and
  // db/schema.ts documents on the column. The read side used a plain eq(), so 75
  // approved rows filed without an explicit route were invisible to every
  // target-filtered mailbox — reachable by nobody, on either team.
  //
  // Deliberately NOT `OR target_team IS NULL`, which was the first fix I wrote
  // and is a fan-out bug: it shows all 75 rows to all five teams, any of which
  // could then close a row it does not own. Scoping the NULL branch to the
  // proposing team reproduces the documented semantics exactly.
  if (filter.targetTeam) {
    conditions.push(or(
      eq(homepageTeamSuggestions.targetTeam, filter.targetTeam),
      and(
        isNull(homepageTeamSuggestions.targetTeam),
        eq(homepageTeamSuggestions.team, filter.targetTeam),
      ),
    )!)
  }
  if (filter.status) conditions.push(eq(homepageTeamSuggestions.status, filter.status))
  if (filter.statuses?.length) {
    conditions.push(inArray(homepageTeamSuggestions.status, [...filter.statuses]))
  }
  if (filter.kinds?.length) {
    conditions.push(inArray(homepageTeamSuggestions.kind, [...filter.kinds]))
  }
  if (filter.dedupeKeys?.length) {
    conditions.push(inArray(homepageTeamSuggestions.dedupeKey, [...filter.dedupeKeys]))
  }
  if (filter.assignee) conditions.push(eq(homepageTeamSuggestions.assignee, filter.assignee))
  if (filter.updatedSince) {
    conditions.push(gte(homepageTeamSuggestions.updatedAt, filter.updatedSince))
  }
  return conditions
}

export async function listSuggestions(filter: SuggestionListFilter = {}) {
  const conditions = listConditions(filter)
  const mode = resolveListOrder(filter)
  const order =
    mode === 'priority'
      ? [asc(homepageTeamSuggestions.priority), asc(homepageTeamSuggestions.createdAt)]
      : mode === 'age'
        ? [asc(homepageTeamSuggestions.createdAt)]
        : [desc(homepageTeamSuggestions.createdAt)]
  const limit = Math.min(SUGGESTION_LIST_MAX, Math.max(1, filter.limit ?? 100))
  const q = db.select().from(homepageTeamSuggestions)
  return (conditions.length ? q.where(and(...conditions)) : q)
    .orderBy(...order)
    .limit(limit)
}

/**
 * Total rows matching a list filter, ignoring limit/order (#2071). Returned
 * alongside every list response so truncation is detectable by the caller:
 * `total > suggestions.length` means the cap bit and a narrower filter (or
 * paging by age) is needed. Before this the cut was invisible — no count, no
 * has-more flag — and rows past it could neither be executed nor retired.
 */
export async function countSuggestions(filter: SuggestionListFilter = {}): Promise<number> {
  const conditions = listConditions(filter)
  const q = db
    .select({ n: sql<number>`count(*)::int` })
    .from(homepageTeamSuggestions)
  const [row] = await (conditions.length ? q.where(and(...conditions)) : q)
  return row?.n ?? 0
}

/** Owner decision from the admin UI: proposed -> approved | dismissed. */
export async function decideSuggestion(id: number, status: 'approved' | 'dismissed'): Promise<void> {
  await db
    .update(homepageTeamSuggestions)
    .set({ status, decidedBy: 'owner', decidedAt: new Date() })
    .where(and(eq(homepageTeamSuggestions.id, id), eq(homepageTeamSuggestions.status, 'proposed')))
}

/**
 * Owner retires a stale already-approved row: approved -> dismissed. Needed
 * because auto-approve (and past owner approvals) can leave rows in `approved`
 * that later ship by other means, get superseded, or turn out not to be the
 * agent-editor's to apply. Guarded on status='approved' so it is idempotent and
 * cannot touch pr_open/applied rows (a PR in flight is closed on GitHub, not
 * here). Reversible: re-approving is a status flip back to 'approved'.
 */
export async function retireSuggestion(id: number): Promise<void> {
  await db
    .update(homepageTeamSuggestions)
    .set({ status: 'dismissed', decidedBy: 'owner', decidedAt: new Date() })
    .where(and(eq(homepageTeamSuggestions.id, id), eq(homepageTeamSuggestions.status, 'approved')))
}

/**
 * Re-file a suggestion under the kind that actually has an executor.
 *
 * A lot of what agents file as `process` ("the playbook should compute the
 * weekday differently") is really instruction work, and some is a code change.
 * `kind` was previously write-once at insert, so a misfiled row could never
 * reach the lane that would have done it — the 52-row `process` pile was
 * mostly this.
 *
 * Deliberately one-way: `process` is the only source, and the targets are
 * lanes with real executors. Rekinding *into* a retirable kind would compose
 * with the hygiene pass into an unaudited kill switch (rekind an inconvenient
 * `instructions` row to `process`, then retire it), so that direction stays
 * closed. Every rekind leaves a note link naming the actor.
 */
export const REKIND_FROM_KINDS: readonly string[] = ['process']
export const REKIND_TO_KINDS: readonly string[] = ['instructions', 'code']
// `agent:store-strategist` joined 2026-09-02: the weekly three-strikes rung asks
// the strategist to dismiss with evidence, rekind, or retire a stalled row, and
// it could previously do none of those — the rung was unbuildable as written.
// Rekind stays one-way (REKIND_FROM_KINDS -> REKIND_TO_KINDS), so this cannot be
// used to launder a row into a kind that is easier to retire.
export const REKIND_ACTORS: readonly TicketActor[] = [
  'owner', 'agent:agent-editor', 'agent:store-strategist',
]

export async function rekindSuggestion(
  id: number,
  toKind: string,
  actor: TicketActor,
  note?: string,
): Promise<TicketRow> {
  if (!isTicketActor(actor) || !REKIND_ACTORS.includes(actor)) {
    throw new Response(`Forbidden: actor '${String(actor)}' may not rekind`, { status: 403 })
  }
  if (!REKIND_TO_KINDS.includes(toKind)) {
    throw new Response(
      `Bad Request: cannot rekind to '${toKind}' (allowed: ${REKIND_TO_KINDS.join(', ')})`,
      { status: 400 },
    )
  }

  const [row] = await db
    .select()
    .from(homepageTeamSuggestions)
    .where(eq(homepageTeamSuggestions.id, id))
    .limit(1)
  if (!row) throw new Response(`Not Found: suggestion ${id}`, { status: 404 })

  if (!REKIND_FROM_KINDS.includes(row.kind ?? '')) {
    throw new Response(
      `Conflict: only ${REKIND_FROM_KINDS.join('/')} rows may be rekinded, suggestion ${id} is '${row.kind}'`,
      { status: 409 },
    )
  }
  if ((TERMINAL_TICKET_STATUSES as readonly string[]).includes(row.status ?? '')) {
    throw new Response(`Conflict: suggestion ${id} is ${row.status}`, { status: 409 })
  }

  const fromKind = row.kind
  const updated = await db
    .update(homepageTeamSuggestions)
    .set({ kind: toKind, updatedAt: new Date() })
    .where(and(eq(homepageTeamSuggestions.id, id), eq(homepageTeamSuggestions.kind, fromKind)))
    .returning()
  if (updated.length === 0) {
    throw new Response(`Conflict: suggestion ${id} changed underneath the rekind`, { status: 409 })
  }

  await addTicketLinks(id, [{
    kind: 'note',
    ref: `rekind ${fromKind} -> ${toKind} by ${actor}${note ? `: ${note}` : ''}`,
    state: updated[0]!.status ?? undefined,
  }])

  return updated[0]!
}

/** Evidence an agent may attach to a retire (#2864). At least one member must
 *  be present and must VALIDATE for the evidence edge to open. */
export interface RetireEvidence {
  /** Id of the live-or-applied row that superseded the retired one. Its text
   *  must name the retired row (`#<id>`), or the evidence is rejected. */
  supersededById?: number | undefined
  /** A PR URL, or a repo doc path with an anchor (e.g.
   *  `docs/store-team/routine-agent-editor.md#step-2`), showing the rule
   *  already exists in the target doc. */
  satisfiedBy?: string | undefined
  /**
   * Diagnosis evidence (#7037): the row was investigated and no code fix is
   * warranted (block class `no-code-work`). Unlike the other two shapes there
   * is no external artifact to check the claim against — no PR, no
   * superseding row — so the fence is a substantive note plus a real repo
   * path the investigator names as what they read.
   */
  noCodeWork?: { note: string; file: string } | undefined
}

/** `docs/foo/bar.md` or `docs/foo/bar.md#anchor` — a repo doc reference. */
const SATISFIED_BY_DOC_RE = /^[\w./-]+\.md(#[\w./-]+)?$/
const SATISFIED_BY_PR_RE = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d{1,6}\b/
/**
 * A repo source/doc path, e.g. `app/lib/foo.server.ts` or `db/schema.ts`.
 * Format-only, like SATISFIED_BY_DOC_RE above — deliberately NOT an
 * `existsSync` disk check. Only `docs/**`, `build/**` and `.claude/agents/**`
 * ship in the Vercel function bundle (`includeFiles` in vercel.json); a real
 * `app/lib/*.ts` diagnosis target is compiled away and would never resolve on
 * disk in production, so a disk check would reject every genuine no-code-work
 * evidence rather than validate it.
 */
const NO_CODE_WORK_FILE_RE = /^(app|server|db|scripts|ivr|docs)\/[\w./-]+\.\w+$/
/** Filters out "n/a", "see above", and other non-answers. */
const NO_CODE_WORK_MIN_NOTE_LEN = 40

/**
 * agent-editor retiring an approved row, during its hygiene pass. Thin wrapper
 * over the transition map so ALLOWED stays the only source of transition
 * authority (the kind fences live in the map, not here).
 *
 * Two tiers (#2864). Without evidence this is the original call: it can walk
 * only the AGENT_RETIRE_KINDS edge (process/strategy/program) and 409s on
 * everything else. With evidence that validates, it can also walk the
 * `retireEvidenceOnly` edge for AGENT_EVIDENCE_RETIRE_KINDS
 * (instructions/agent-def): the evidence is verified here — a superseding row
 * must exist, be live-or-applied, and literally name the retired row; a
 * satisfied-by ref must be a PR URL or a repo doc path — recorded as links on
 * the ticket, and only then does the transition carry the `viaRetireEvidence`
 * declaration the map demands. Invalid evidence throws 409 rather than
 * silently downgrading to the plain edge, so a caller cannot discover-by-retry
 * what evidence shape slips through.
 */
export async function agentRetireSuggestion(
  id: number,
  actor: TicketActor,
  note: string,
  evidence?: RetireEvidence,
): Promise<TicketRow> {
  if (!evidence || (evidence.supersededById == null && !evidence.satisfiedBy && !evidence.noCodeWork)) {
    return transitionSuggestion(id, 'dismissed', actor, { note })
  }

  const links: TicketLinkInput[] = []
  if (evidence.supersededById != null) {
    const [sup] = await db
      .select({
        id: homepageTeamSuggestions.id,
        status: homepageTeamSuggestions.status,
        suggestion: homepageTeamSuggestions.suggestion,
      })
      .from(homepageTeamSuggestions)
      .where(eq(homepageTeamSuggestions.id, evidence.supersededById))
      .limit(1)
    if (!sup) {
      throw new Response(
        `Conflict: retire evidence rejected — superseding row #${evidence.supersededById} does not exist`,
        { status: 409 },
      )
    }
    if (sup.status === 'dismissed') {
      throw new Response(
        `Conflict: retire evidence rejected — superseding row #${sup.id} is dismissed, not live-or-applied`,
        { status: 409 },
      )
    }
    if (!new RegExp(`#${id}(?!\\d)`).test(sup.suggestion ?? '')) {
      throw new Response(
        `Conflict: retire evidence rejected — row #${sup.id} does not name #${id} in its text`,
        { status: 409 },
      )
    }
    links.push({
      kind: 'note',
      ref: `retire evidence: superseded by #${sup.id} (${sup.status}), whose text names #${id}`,
    })
  }
  if (evidence.satisfiedBy) {
    const ref = evidence.satisfiedBy.trim()
    const isPr = SATISFIED_BY_PR_RE.test(ref)
    if (!isPr && !SATISFIED_BY_DOC_RE.test(ref)) {
      throw new Response(
        'Conflict: retire evidence rejected — satisfiedBy must be a GitHub PR URL or a repo doc path (optionally with #anchor)',
        { status: 409 },
      )
    }
    links.push({ kind: isPr ? 'pr' : 'doc', ref })
  }
  if (evidence.noCodeWork) {
    const diagNote = evidence.noCodeWork.note?.trim() ?? ''
    const file = evidence.noCodeWork.file?.trim() ?? ''
    if (diagNote.length < NO_CODE_WORK_MIN_NOTE_LEN) {
      throw new Response(
        `Conflict: retire evidence rejected — noCodeWork.note must be a substantive diagnosis `
        + `(>= ${NO_CODE_WORK_MIN_NOTE_LEN} chars, got ${diagNote.length})`,
        { status: 409 },
      )
    }
    if (!NO_CODE_WORK_FILE_RE.test(file)) {
      throw new Response(
        'Conflict: retire evidence rejected — noCodeWork.file must name a real repo source/doc path '
        + '(e.g. app/lib/foo.server.ts) that the investigator read',
        { status: 409 },
      )
    }
    links.push({ kind: 'diagnosis', ref: `no-code-work: ${file} — ${diagNote}` })
  }

  return transitionSuggestion(id, 'dismissed', actor, {
    note,
    links,
    viaRetireEvidence: true,
  })
}

/**
 * Append a free-text note to a ticket without changing its status. Lets a run
 * record what it did to a row it could not close (refused, partially handled)
 * so the next reader sees the history instead of re-deriving it.
 */
export async function addSuggestionNote(id: number, ref: string): Promise<void> {
  const [row] = await db
    .select({ id: homepageTeamSuggestions.id, status: homepageTeamSuggestions.status })
    .from(homepageTeamSuggestions)
    .where(eq(homepageTeamSuggestions.id, id))
    .limit(1)
  if (!row) throw new Response(`Not Found: suggestion ${id}`, { status: 404 })
  await addTicketLinks(id, [{ kind: 'note', ref, state: row.status ?? undefined }])
}

/**
 * Agent-side transition (agent-editor): approved -> pr_open -> applied, with
 * the PR URL in applyRef. Throws 409 on any other transition — agents can
 * never move a row out of `proposed`; that decision is the owner's.
 *
 * LEGACY COMPATIBILITY PATH, deliberately untouched by the ticket lifecycle
 * below. agent-editor's docs-only loop (approved -> pr_open -> applied) runs
 * through here and through the `mark` op on /api/team/suggestion; the richer
 * `transitionSuggestion` is additive and every existing call site keeps its
 * exact semantics. New callers should prefer `transitionSuggestion`.
 */
export async function markSuggestion(
  id: number,
  status: 'pr_open' | 'applied',
  applyRef: string,
): Promise<void> {
  const allowedFrom = status === 'pr_open' ? 'approved' : 'pr_open'
  const res = await db
    .update(homepageTeamSuggestions)
    .set({ status, applyRef, updatedAt: new Date() })
    .where(and(eq(homepageTeamSuggestions.id, id), eq(homepageTeamSuggestions.status, allowedFrom)))
    .returning({ id: homepageTeamSuggestions.id })
  if (res.length === 0) {
    throw new Response(
      `Conflict: suggestion ${id} is not in '${allowedFrom}' (agents cannot move rows out of 'proposed')`,
      { status: 409 },
    )
  }
  // Record the PR as a `pr` link too, not only in applyRef (ticket #12639).
  // The verdict pin, the engine's PR-to-ticket lookup, and the out-of-band
  // sweep all read suggestion_links, so a row that only carried applyRef was
  // invisible to all three. Best-effort: the status write above has committed.
  if (status === 'pr_open' && /\/pull\/\d+/.test(applyRef)) {
    try {
      await addTicketLinks(id, [{ kind: 'pr', ref: applyRef, state: 'open' }])
    } catch (err) {
      console.warn(`[team] could not record pr link for suggestion ${id} (non-fatal)`, err)
    }
  }
}

// ── Ticket lifecycle (070) ───────────────────────────────────────────────────
//
// The improvement bus doubles as the ticket board for the self-healing loop:
// a detector files a ticket, the owner (or an auto-approve valve) approves it,
// a dev agent CLAIMS it, opens a PR, QA reviews and verifies, and the release
// engine applies it after a merge and a green smoke run.
//
//   proposed ─owner|auto→ approved ─claim→ in_progress ─assignee→ pr_open
//     ─qa→ in_review ─qa→ verified ─system→ applied
//
// Every edge is declared once, in ALLOWED, with the actors permitted to walk
// it. A pair that is not in the map is a 409. Three structural properties fall
// out of the map rather than out of prose:
//   - QA cannot reach `applied`. It has no edge to it from anywhere.
//   - Only the release engine (`system`) applies code tickets, and only from
//     `verified`, which only QA can produce.
//   - The out-of-band merged-PR reconcile edges (approved/blocked/pr_open/
//     in_review -> applied) are `outOfBandReconcileOnly`: a plain `system`
//     transition cannot walk them, only a caller that has declared itself the
//     reconcile path can, and that declaration is an in-process signal the
//     team HTTP API cannot express.

export const TICKET_STATUSES = [
  'proposed', 'approved', 'in_progress', 'pr_open', 'in_review',
  'verified', 'applied', 'blocked', 'dismissed',
] as const
export type TicketStatus = (typeof TICKET_STATUSES)[number]

/** Nothing transitions out of these. */
export const TERMINAL_TICKET_STATUSES: readonly TicketStatus[] = ['applied', 'dismissed']

export function isTicketStatus(v: unknown): v is TicketStatus {
  return typeof v === 'string' && (TICKET_STATUSES as readonly string[]).includes(v)
}

/**
 * Who is asking. `owner` is a human in /admin, `auto` is an auto-approve valve,
 * `system` is server-side machinery (lease expiry, the release engine), and
 * `agent:<slug>` is one of the roster agents calling the team API.
 */
export type TicketActor = 'owner' | 'auto' | 'system' | `agent:${string}`

// Exported for the column-width guard in team-tickets.test.ts (#15009): the
// longest string this grammar admits must fit in every
// homepage_team_suggestions column that stores a raw actor value
// (decided_by, assignee, verified_by).
export const AGENT_ACTOR_RE = /^agent:[a-z0-9][a-z0-9-]{0,24}$/

export function isTicketActor(v: unknown): v is TicketActor {
  return typeof v === 'string'
    && (v === 'owner' || v === 'auto' || v === 'system' || AGENT_ACTOR_RE.test(v))
}

/**
 * The only kinds agent-editor may carry all the way to `applied` on its own.
 * These are the docs/config rows it has always owned end to end; anything else
 * (notably `code`) has to go through QA and the release engine.
 */
export const AGENT_EDITOR_APPLY_KINDS: readonly string[] = ['instructions', 'agent-def', 'config']

/** Agents permitted to claim an approved ticket. */
export const CLAIMANT_ACTORS: readonly TicketActor[] = ['agent:rr7-engineer', 'agent:agent-editor']

/**
 * Kinds agent-editor may retire on its own during its weekly hygiene pass.
 *
 * These are the kinds with no automated executor: the taxonomy routes them to
 * "the owner acts directly", and with auto-approve on they never pass through
 * a triage click, so nothing ever closed one. 52 `process` rows accumulated
 * this way, including run-observations that were only ever notes to nobody.
 * Deliberately excludes `code` (the ticket lane owns those) and
 * `instructions`/`agent-def`/`config` (agent-editor's own work queue — letting
 * it retire those would let it dismiss the suggestions that constrain it).
 */
export const AGENT_RETIRE_KINDS: readonly string[] = ['process', 'strategy', 'program']

/**
 * Kinds agent-editor may retire WITH EVIDENCE (#2864, all-hands audit
 * 2026-08-12 gap 3). Its own work queue (`instructions`/`agent-def`) stays
 * unretirable on the plain edge — being able to retire your own instruction
 * rows is being able to dismiss the suggestions that constrain you — but a row
 * it can PROVE superseded or already satisfied used to be un-closable by
 * anyone, re-listed every run forever. The evidence requirement is the fence:
 * an evidence-free retire on these kinds still 409s (see `retireEvidenceOnly`
 * on the rule and the validation in `agentRetireSuggestion`), and every
 * evidence retire lands with the evidence attached as links and is listed in
 * the owner digest like any other retire. `config` is deliberately absent:
 * config rows are valve-adjacent and stay the owner's.
 */
export const AGENT_EVIDENCE_RETIRE_KINDS: readonly string[] = ['instructions', 'agent-def']

/**
 * Kinds the dev lane may retire WITH EVIDENCE, and who may do it.
 *
 * `code` had no agent-reachable terminal state except a merged PR, so R-DEV
 * expressed "done", "duplicate", "not a bug" and "needs the owner" the only way
 * the map allowed: by parking the row at `blocked`. Live consequence, measured
 * 2026-09-02: 45 blocked rows, every one at attempt_count 0, so the
 * three-strikes ladder has never fired once; and nine rows the owner un-blocked
 * by hand were re-blocked on the next pass, because nothing about the ticket had
 * changed and the playbook still said to park it.
 *
 * The fence is the evidence, not the actor's good intentions. `retireEvidenceOnly`
 * means this edge matches ONLY when `agentRetireSuggestion` validated either a
 * merged-PR reference or a live superseding row that names this ticket by id.
 * An evidence-free retire on a `code` row still 409s, exactly as before.
 *
 * Reading the 45 notes, ~20 of them already cite a merged PR or a superseding
 * ticket in prose. This edge is what lets that evidence close the row instead of
 * sitting in a note nobody can query.
 *
 * A third bucket (#7037) has no PR and no superseding row to cite: rows whose
 * note says the investigation is complete and no code fix is warranted
 * ('DIAGNOSIS COMPLETE', 'not a reproducible repo defect'). `RetireEvidence
 * .noCodeWork` covers those — see its own doc comment for why the fence is a
 * substantive note plus a repo path, not a disk existence check.
 */
export const CODE_EVIDENCE_RETIRE_KINDS: readonly string[] = ['code']
export const CODE_EVIDENCE_RETIRE_ACTORS: readonly TicketActor[] = [
  'agent:rr7-engineer',
  'agent:qa-reviewer',
  'agent:store-strategist',
]

/**
 * Why a ticket is blocked, as a closed vocabulary (migration 089).
 *
 * R-DEV already writes these in the transition note, sometimes in literal
 * brackets. Persisting the class is what lets a router hand the row to the actor
 * the class names, instead of defaulting every one of them to the owner:
 *
 *   protected-path  an owner-attended session authors it
 *   needs-split     a conjunctive DONE WHEN; split it rather than block it
 *   superseded      already shipped, usually with the PR named in the note
 *   duplicate       another row covers it
 *   no-code-work    diagnosis complete, nothing to build
 *   owner-env       an owner-only environment, secret, or console action
 *   dependency      waiting on another ticket that is not yet applied
 *
 * Advisory, not a gate: an unrecognised value is dropped rather than rejected,
 * because a filer that cannot classify its own block must still be able to block.
 */
export const TICKET_BLOCK_CLASSES: readonly string[] = [
  'protected-path', 'needs-split', 'superseded', 'duplicate',
  'no-code-work', 'owner-env', 'dependency',
]

export function normalizeBlockClass(value: unknown): string | null {
  return typeof value === 'string' && TICKET_BLOCK_CLASSES.includes(value) ? value : null
}

/**
 * Fallback classifier for a `blocked` transition that did not pass a
 * recognised `blockClass` (ticket #13678, the e1-blocked class-drain). A
 * 2026-10-05 snapshot found 33 of 91 blocked code rows at attempt_count 0
 * with `block_class` NULL, and every one of those rows' own notes opened
 * with the literal bracket tag the filing conventions ask for
 * (`[no-code-work] ...`, `[owner-env] ...`) — the filer wrote the tag into
 * the prose and simply forgot the separate `blockClass` field on the same
 * call. Reads only the first 200 characters, so a class word mentioned deep
 * inside a long diagnosis is never mistaken for the filer's own
 * classification.
 */
export function inferBlockClassFromNote(text: string | null | undefined): string | null {
  if (!text) return null
  const match = /\[([a-z-]+)\]/.exec(text.slice(0, 200))
  return match ? normalizeBlockClass(match[1]) : null
}

/**
 * Design-kind gate on the `applied` transition (migration 106, ticket #11084:
 * "three of four tickets marked applied were not actually fixed"). A
 * design-critic finding that needs a code fix is filed at `kind:'process'`
 * and rekinded to `kind:'code'` by agent-editor (REKIND_FROM_KINDS), so by
 * the time it reaches `applied` its `kind` is indistinguishable from any
 * other code ticket. `category:'design'` is the field design-critic /
 * homepage-orchestrator set when filing the finding, and is what this gate
 * keys on.
 *
 * The defect this closes: one applied row fixed a single named SKU when the
 * design-critic finding described a catalog-wide class defect (an INSTANCE
 * remedy standing in for a CLASS one), and a second was marked `applied`
 * with no code behind it at all -- nothing on the transition asked whether
 * the remedy matched the defect's scope, or whether anyone had looked at
 * fresh pixels since the fix landed.
 */
export function isDesignTicket(category: string | null | undefined): boolean {
  return category === 'design'
}

/**
 * Whether a design ticket's remedy fixed one named instance or the whole
 * defect class (migration 106). Set once, on the row, before the ticket may
 * reach `applied`; a later transition does not overwrite an already-set
 * value.
 */
export const REMEDY_SCOPES = ['instance', 'class'] as const
export type RemedyScope = (typeof REMEDY_SCOPES)[number]

export function normalizeRemedyScope(value: unknown): RemedyScope | null {
  return typeof value === 'string' && (REMEDY_SCOPES as readonly string[]).includes(value)
    ? (value as RemedyScope)
    : null
}

/**
 * Link kind for a dated, fresh screenshot re-score confirming a design fix
 * actually shipped (migration 106). The link's own `createdAt` is the
 * "dated" part of the requirement; no separate date field is needed on the
 * link itself (the row also mirrors a recaptureAt/recaptureRef pair for a
 * cheap read, set alongside this link -- see the applied-transition gate in
 * `transitionSuggestion`).
 */
export const RECAPTURE_LINK_KIND = 'recapture'

/**
 * True when a dated recapture reference already exists for this ticket,
 * either freshly attached on the current transition call or previously
 * recorded on the row. Mirrors the read pattern in `pinVerifiedCommit`.
 */
async function hasRecaptureLink(id: number, incoming: readonly TicketLinkInput[]): Promise<boolean> {
  if (incoming.some(l => l.kind === RECAPTURE_LINK_KIND && l.ref?.trim())) return true
  const [existing] = await db
    .select({ ref: suggestionLinks.ref })
    .from(suggestionLinks)
    .where(and(eq(suggestionLinks.suggestionId, id), eq(suggestionLinks.kind, RECAPTURE_LINK_KIND)))
    .limit(1)
  return existing != null
}

/**
 * Entry agents for the daily routines, permitted to close an inbound
 * operational row they acted on.
 *
 * Routed findings (inventory-sentinel's out-of-stock carousel swaps, say) used
 * to be filed at a team and then read by nobody, because the daily playbooks
 * only ever *wrote* suggestions. Now each routine reads its inbound approved
 * rows, and a row it actually acts on has to be closable in the same run or
 * tomorrow's run re-reads it forever.
 */
export const RUN_CLOSE_ACTORS: readonly TicketActor[] = [
  'agent:homepage-orchestrator',
  'agent:content-writer',
  'agent:social-media-manager',
  'agent:product-manager',
  'agent:store-strategist',
]

/**
 * Operational kinds a daily run may close once it has executed the ask.
 *
 * `campaign`/`promo` joined `process`/`strategy` here 2026-08-19: the social
 * lane files roughly 14 campaign rows a day ("product went live, post about
 * it"), and with no agent close edge those sat `approved` forever even after
 * the drafting routine had actually executed the ask, inflating the owner's
 * daily decision queue with rows that were already done. Closing one to
 * `applied` records only that a RUN_CLOSE_ACTORS routine executed the ask in
 * this run (e.g. drafted and gated the post) — it grants no publishing power.
 * A social send still requires the emma voice gate, the social-publish-gate
 * verdict, and the instagram/x autopublish valves; nothing here touches those.
 */
export const RUN_CLOSE_KINDS: readonly string[] = ['process', 'strategy', 'campaign', 'promo']

/**
 * Kinds a detector may close on its own evidence, as actor `system`.
 *
 * Narrower than RUN_CLOSE_KINDS on purpose. This edge is not "a human-equivalent
 * judged the work done", it is "the machine that raised the alarm observed the
 * condition clear", so it is fenced to the one kind detectors actually file.
 * Nothing here can close an instruction, a code ticket, or a strategy row.
 */
export const DETECTOR_SELF_CLOSE_KINDS: readonly string[] = ['process']

export interface TransitionRule {
  to: TicketStatus
  /**
   * Literal actors permitted on this edge. The pseudo-actor `assignee` matches
   * whoever currently holds the claim, so "only the agent that claimed it may
   * open its PR" is one entry rather than a special case in the code. The
   * pseudo-actor `any-agent` matches every `agent:<slug>` actor, used only by
   * the fenced delegated-supersession dismissal (#3573).
   */
  actors: readonly (TicketActor | 'assignee' | 'any-agent')[]
  /** When present, the ticket's `kind` must be one of these. */
  kinds?: readonly string[]
  /** Edges that always burn a fix attempt (QA bounce, smoke-failure bounce). */
  incrementAttempt?: boolean
  /**
   * The fence on the merged-PR reconcile edges. A rule carrying this flag is
   * matched only when the transition arrives through the out-of-band reconcile
   * path (see `viaOutOfBandReconcile` on TransitionOpts and
   * `runWithOutOfBandReconcile`). Without the fence the actor check alone
   * guarded these edges, so ANY present or future `system` call site could
   * close an approved/blocked/pr_open/in_review ticket of any kind at the map
   * level; the "only on a merged PR" precondition lived solely in the sweeps'
   * own code. With it, the map itself rejects every caller that has not
   * declared itself a reconciler, and the declaration is an in-process signal
   * the team HTTP API cannot express, so no agent posting to
   * /api/team/suggestion can reach these edges at all.
   */
  outOfBandReconcileOnly?: boolean
  /**
   * The fence on the owner-delegated dismissal edges (#3573, owner-approved
   * 2026-08-16). A rule carrying this flag matches only when the transition's
   * note contains a VERIFIED supersession reference — a GitHub PR URL, or a
   * `#<ticketId>` that `transitionSuggestion` has resolved against the DB to a
   * live (non-dismissed) replacement row. The flag is computed server-side
   * from the note; nothing in the HTTP body can assert it directly. Every walk
   * of a flagged rule records the true agent actor in `decided_by` plus a
   * `delegated_by=owner` note link, mirroring the settings_audit_log
   * actor+source pattern from migration 072.
   */
  delegatedSupersessionOnly?: boolean
  /**
   * The fence on agent-editor's evidence-carrying retire (#2864). Matches only
   * when the call came through `agentRetireSuggestion` with evidence that
   * validated (a superseding row that names this one, or a satisfied-by ref).
   * Like the reconcile fence, the flag is an internal signal the transition op
   * on /api/team/suggestion never forwards; only the retire op's evidence
   * validation can set it.
   */
  retireEvidenceOnly?: boolean
}

/** Every non-terminal status can be retired by the owner. */
const OWNER_DISMISS: TransitionRule = { to: 'dismissed', actors: ['owner'] }

export const ALLOWED: Readonly<Record<TicketStatus, readonly TransitionRule[]>> = {
  proposed: [
    { to: 'approved', actors: ['owner', 'auto'] },
    // A detector closing its own alarm because the condition it reported has
    // demonstrably cleared. Reachable only by `system` and only for `process`,
    // and it has to exist at `proposed` as well as `approved`: a detector row
    // on a team without auto-approve never reaches `approved`, and while it
    // sits open it holds the undated dedupe key, so the detector can never file
    // for that slot again. That is how four homepage freshness slots went mute.
    { to: 'applied', actors: ['system'], kinds: DETECTOR_SELF_CLOSE_KINDS },
    // Owner-delegated supersession dismissal (#3573): any agent may retract a
    // proposed row its own filing replaced, provided the note carries a
    // verified reference to the replacement. See the flag's doc on
    // TransitionRule for the fence mechanics.
    { to: 'dismissed', actors: ['any-agent'], delegatedSupersessionOnly: true },
    // Out-of-band merged-PR reconcile only (#10342). Same fence and same
    // evidence as the `approved` edge below: only a `merged: true` read from
    // GitHub for this ticket's own linked PR lets the reconcile walk it. An
    // untriaged row can carry a PR link (a session files the ticket with its
    // PR in the same breath, per ADR-008 step 3), and when that PR merges the
    // row's work is live, so leaving it at `proposed` is drift, not a gate.
    { to: 'applied', actors: ['system'], outOfBandReconcileOnly: true },
    OWNER_DISMISS,
  ],
  approved: [
    { to: 'in_progress', actors: CLAIMANT_ACTORS },
    // A daily routine executed the ask in this run: close it so it is not
    // re-read tomorrow. Operational kinds only.
    { to: 'applied', actors: RUN_CLOSE_ACTORS, kinds: RUN_CLOSE_KINDS },
    // Same detector self-close, from the status auto-approve actually puts
    // these rows in. Kept as its own rule rather than adding `system` to
    // RUN_CLOSE_ACTORS, which would also hand the release engine the ability to
    // close `strategy` rows it has no business touching.
    { to: 'applied', actors: ['system'], kinds: DETECTOR_SELF_CLOSE_KINDS },
    // Out-of-band merged-PR reconcile only, mirroring the `pr_open -> applied`
    // system edge below. `applied` means "the fix is live on xdipx.com", and the
    // sweep earns that claim the same way it does on the pr_open edge: it asks
    // GitHub whether the PR this ticket links is already merged, and only a
    // `merged: true` from GitHub itself lets it write this edge. Nothing here
    // can mark unmerged work as shipped.
    //
    // Why `approved` can be stranded at all: a bounced ticket whose lease
    // expires returns to `approved` with its PR link intact, and if the owner
    // then merges that PR by hand the ticket sits on the unassigned queue
    // forever while its fix is live in production. Tickets #120 and #423 sat
    // exactly this way with PRs #436 and #429 merged. Unlike the detector
    // self-close above this edge is deliberately not fenced by kind: a
    // hand-merged PR strands a ticket of any kind, exactly as on `pr_open`.
    // What fences it instead of a kind list is `outOfBandReconcileOnly`: a
    // plain system transition cannot walk it, only the reconcile sweeps can.
    { to: 'applied', actors: ['system'], outOfBandReconcileOnly: true },
    // agent-editor's hygiene pass retiring a row with no executor. Kinds are
    // fenced so it can never dismiss the instruction rows aimed at itself.
    { to: 'dismissed', actors: ['agent:agent-editor'], kinds: AGENT_RETIRE_KINDS },
    // Owner-delegated supersession dismissal (#3573): an interactive session's
    // agent actor retiring a row that owner direction has superseded, with the
    // replacement named in the note. Motivating rows: 3186/3198/3227, which
    // sat approved after PR #676 + ticket #3531 replaced them because writing
    // actor 'owner' from a session is (correctly) impersonation.
    { to: 'dismissed', actors: ['any-agent'], delegatedSupersessionOnly: true },
    // agent-editor retiring a superseded/satisfied instructions row WITH
    // EVIDENCE (#2864). Evidence-free retires on these kinds still 409.
    { to: 'dismissed', actors: ['agent:agent-editor'], kinds: AGENT_EVIDENCE_RETIRE_KINDS, retireEvidenceOnly: true },
    // The dev lane's evidence-only retire for `code` (2026-09-01 audit, F14).
    // Same fence as the rule above: matches only when agentRetireSuggestion
    // validated a merged PR or a live superseding row that names this ticket.
    { to: 'dismissed', actors: CODE_EVIDENCE_RETIRE_ACTORS, kinds: CODE_EVIDENCE_RETIRE_KINDS, retireEvidenceOnly: true },
    OWNER_DISMISS,
  ],
  in_progress: [
    { to: 'pr_open', actors: ['assignee'] },
    // Out-of-band merged-PR reconcile only (#10342), same fence and same
    // evidence as the `approved` edge above: GitHub itself must report the
    // linked PR merged. A claimed ticket whose PR the owner merges by hand is
    // otherwise stranded until its lease expires and then cycles forever.
    { to: 'applied', actors: ['system'], outOfBandReconcileOnly: true },
    { to: 'blocked',  actors: ['assignee', 'system'] },
    // Lease expiry releases the ticket back onto the unassigned queue.
    { to: 'approved', actors: ['system'] },
    OWNER_DISMISS,
  ],
  pr_open: [
    { to: 'in_review', actors: ['agent:qa-reviewer'] },
    // The legacy agent-editor docs path, preserved verbatim.
    { to: 'applied', actors: ['agent:agent-editor'], kinds: AGENT_EDITOR_APPLY_KINDS },
    // Out-of-band reconciliation. See the note on the `in_review` edge below.
    // Fenced: the merged-PR precondition used to live only in the sweep, so
    // any plain system call could walk this edge. Now the map itself demands
    // the reconcile declaration.
    { to: 'applied', actors: ['system'], outOfBandReconcileOnly: true },
    // Abandoned-PR cleanup for ADR-008 step 2 (`dismissTicketsForClosedUnmergedPrs`).
    // Without it an auto-filed ticket whose PR is closed unmerged sits at
    // `pr_open` forever, and the autofile backstop turns into a litter machine.
    //
    // Two things bound this edge. It fires only when GitHub itself reports the
    // PR closed with `merged !== true`, so it follows reality rather than
    // deciding it. And its sole caller restricts the update to rows whose
    // `dedupe_key` starts with `autofile:pr-`, so it can only ever retire
    // tickets the autofile pass created, never one an agent or the owner filed.
    //
    // This is not a gate weakening: `dismissed` is terminal and ships nothing.
    // The worst case is a closed work item, not a bad deploy, and the PR being
    // closed unmerged is what makes that the right outcome.
    { to: 'dismissed', actors: ['system'] },
    OWNER_DISMISS,
  ],
  in_review: [
    { to: 'verified', actors: ['agent:qa-reviewer'] },
    // FAIL bounce: back to the assignee with a reason, one attempt spent.
    { to: 'in_progress', actors: ['agent:qa-reviewer'], incrementAttempt: true },
    // Out-of-band reconciliation, same edge as `pr_open` above.
    //
    // `applied` means "the fix is live on xdipx.com". The engine earns that
    // claim by merging, deploying, and smoking. The sweep earns it a different
    // way: it asks GitHub whether the linked PR is already merged, and only a
    // `merged: true` from GitHub itself lets it write this edge. Nothing here
    // can mark unmerged work as shipped.
    //
    // Without these two edges a PR the owner merges by hand strands its ticket
    // forever, because the only exits from `pr_open`/`in_review` were QA and an
    // owner dismissal. Tickets #291, #323 and #441 sat exactly this way while
    // their PRs (#413, #414, #420) were live in production, and R-DEV then
    // spent later passes re-diagnosing incidents that had already shipped.
    // The sweep only ever moves a ticket in the direction reality already went.
    // Fenced like the `pr_open` edge above: reconcile callers only.
    { to: 'applied', actors: ['system'], outOfBandReconcileOnly: true },
    OWNER_DISMISS,
  ],
  verified: [
    // Release engine only, post-merge and post-smoke.
    { to: 'applied', actors: ['system'] },
    // Merge, deploy, or smoke failed: bounce and spend an attempt.
    { to: 'in_progress', actors: ['system'], incrementAttempt: true },
    OWNER_DISMISS,
  ],
  blocked: [
    { to: 'approved', actors: ['owner', 'system'] },
    // Out-of-band merged-PR reconcile only, mirroring the `pr_open -> applied`
    // system edge above. Only a `merged: true` from GitHub itself lets the
    // sweep write this edge, so nothing here can mark unmerged work as shipped.
    //
    // A blocked ticket whose PR the owner then merges by hand is otherwise
    // stranded forever: `blocked` used to have no exit but the owner, so the
    // fix went live while the ticket kept holding its dedupe key and kept
    // showing in the blocked count. Ticket #455 sat exactly this way with
    // PR #508 merged. Fenced by `outOfBandReconcileOnly` like the `approved`
    // edge above: a plain system transition is rejected at the map.
    { to: 'applied', actors: ['system'], outOfBandReconcileOnly: true },
    // Evidence-only retire out of `blocked`, the state R-DEV was instructed to
    // park code tickets in and that nothing but the owner could empty. 45 rows
    // sit here, every one at attempt_count 0; ~20 already cite a merged PR or a
    // superseding ticket in their own transition note. This edge is what lets
    // that evidence close the row. An evidence-free retire still 409s, so
    // "blocked" cannot become a quiet delete.
    { to: 'dismissed', actors: CODE_EVIDENCE_RETIRE_ACTORS, kinds: CODE_EVIDENCE_RETIRE_KINDS, retireEvidenceOnly: true },
    { to: 'dismissed', actors: ['agent:agent-editor'], kinds: AGENT_EVIDENCE_RETIRE_KINDS, retireEvidenceOnly: true },
    OWNER_DISMISS,
  ],
  applied: [],
  dismissed: [],
}

export interface TransitionContext {
  assignee?: string | null | undefined
  kind?: string | null | undefined
  /** True only when the call arrives through the out-of-band reconcile path.
   *  Rules flagged `outOfBandReconcileOnly` match on no other condition. */
  viaOutOfBandReconcile?: boolean | undefined
  /** True only when the transition note carried a supersession reference that
   *  verified (#3573). Rules flagged `delegatedSupersessionOnly` match on no
   *  other condition. Computed inside transitionSuggestion, never taken from
   *  the HTTP body. */
  viaDelegatedSupersession?: boolean | undefined
  /** True only when agentRetireSuggestion validated retire evidence (#2864).
   *  Rules flagged `retireEvidenceOnly` match on no other condition. */
  viaRetireEvidence?: boolean | undefined
}

/** A supersession reference parsed out of a dismissal note (#3573). */
export type SupersessionRef =
  | { kind: 'pr'; url: string }
  | { kind: 'ticket'; id: number }

/**
 * Find the supersession reference in a note: a GitHub PR URL wins, else the
 * first `#<id>` ticket reference. Pure; the DB liveness check on a ticket ref
 * happens in transitionSuggestion. Exported for the route docs and tests.
 */
export function parseSupersessionRef(note: string): SupersessionRef | null {
  const pr = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d{1,6})\b/.exec(note)
  if (pr) return { kind: 'pr', url: pr[0] }
  const ticket = /#(\d{1,7})(?!\d)/.exec(note)
  if (ticket?.[1]) return { kind: 'ticket', id: Number(ticket[1]) }
  return null
}

/**
 * Ambient reconcile scope for sweep code whose transition calls live outside
 * this module and outside the release engine's file (today that is
 * ticket-out-of-band-sweep.server.ts, kept out of the protected engine file on
 * purpose so its cadence can be tuned through the normal PR lane). The engine
 * wraps its invocation of that sweep in `runWithOutOfBandReconcile`, and every
 * transitionSuggestion call inside the wrapped promise chain carries the
 * reconcile declaration without the sweep having to thread an option through.
 *
 * This is an in-process signal only. Nothing arriving over HTTP can set it,
 * and the /api/team/suggestion transition op does not forward any equivalent
 * field, so the fenced edges are structurally unreachable from the team API.
 */
const outOfBandReconcileScope = new AsyncLocalStorage<boolean>()

export function runWithOutOfBandReconcile<T>(fn: () => Promise<T>): Promise<T> {
  return outOfBandReconcileScope.run(true, fn)
}

/**
 * The single arbiter of "may this actor walk this edge". Pure: no DB, no time,
 * no env. `ctx` carries the row facts the map needs (current assignee for the
 * `assignee` pseudo-actor, kind for the agent-editor apply carve-out).
 */
export function findTransitionRule(
  from: TicketStatus,
  to: TicketStatus,
  actor: TicketActor,
  ctx: TransitionContext = {},
): TransitionRule | null {
  for (const rule of ALLOWED[from] ?? []) {
    if (rule.to !== to) continue
    const actorOk = rule.actors.some(a =>
      a === 'assignee' ? !!ctx.assignee && ctx.assignee === actor
      : a === 'any-agent' ? AGENT_ACTOR_RE.test(actor)
      : a === actor,
    )
    if (!actorOk) continue
    if (rule.kinds && !rule.kinds.includes(ctx.kind ?? '')) continue
    // The reconcile fence: these rules are invisible to any caller that has
    // not declared itself the out-of-band reconcile path.
    if (rule.outOfBandReconcileOnly && ctx.viaOutOfBandReconcile !== true) continue
    // The delegated-supersession fence (#3573) and the retire-evidence fence
    // (#2864): invisible without their server-side-verified declarations.
    if (rule.delegatedSupersessionOnly && ctx.viaDelegatedSupersession !== true) continue
    if (rule.retireEvidenceOnly && ctx.viaRetireEvidence !== true) continue
    return rule
  }
  return null
}

export function isTransitionAllowed(
  from: TicketStatus,
  to: TicketStatus,
  actor: TicketActor,
  ctx: TransitionContext = {},
): boolean {
  return findTransitionRule(from, to, actor, ctx) !== null
}

export interface TicketLinkInput {
  kind: string           // pr|issue|run|url|doc|commit|deploy|note|recapture
  ref: string
  state?: string | undefined  // open|merged|closed|passed|failed|ready
}

export interface TransitionOpts {
  /** Free-text reason, stored as a `note` link so it survives on the ticket. */
  note?: string | undefined
  links?: readonly TicketLinkInput[] | undefined
  lastError?: string | undefined
  /**
   * Closed-vocabulary reason class, persisted when transitioning to `blocked`
   * (089, TICKET_BLOCK_CLASSES). Advisory rather than required: a filer that
   * cannot classify its own block must still be able to block, so an
   * unrecognised value is dropped and a missing one is simply null.
   */
  blockClass?: string | undefined
  /**
   * Instance-or-class classification for a design-kind ticket's remedy
   * (migration 106, ticket #11084). Required, together with a `recapture`
   * link, before a `category:'design'` row may transition to `applied`;
   * ignored on every other ticket. An unrecognised value is dropped, same
   * shape as `blockClass`.
   */
  remedyScope?: string | undefined
  /** Force an attempt increment on an edge that does not always spend one. */
  incrementAttempt?: boolean | undefined
  /**
   * Suppress the attempt increment on an edge that otherwise always spends
   * one (ticket #17739: the release engine's `verified -> in_progress`
   * bounce, when the PR's head moved only because of a pure base-merge/rebase
   * that left every file the PR owns unchanged — re-verification is still
   * needed, but the ticket's own content did nothing to deserve the cost).
   * Deliberately NOT forwarded by the `/api/team/suggestion` transition op,
   * same fence as `incrementAttempt`/the reconcile flags above: only a
   * direct server-side caller that computed the "unchanged" fact itself (the
   * release engine) may set this, never a value an agent can post over HTTP.
   */
  suppressAttemptIncrement?: boolean | undefined
  /**
   * Declares this call the out-of-band merged-PR reconcile, unlocking the
   * `outOfBandReconcileOnly` edges. Passed only by the release engine's sweep
   * call sites, which have already asked GitHub and received `merged: true`
   * for the ticket's linked PR. Deliberately NOT forwarded by the
   * /api/team/suggestion transition op, so the fence cannot be crossed from
   * the HTTP surface. Sweep code that cannot pass options gets the same
   * declaration ambiently via `runWithOutOfBandReconcile`.
   */
  viaOutOfBandReconcile?: boolean | undefined
  /**
   * Declares this call an evidence-carrying retire (#2864), unlocking the
   * `retireEvidenceOnly` edge. Set only by `agentRetireSuggestion` AFTER its
   * evidence validation passes; the /api/team/suggestion transition op does
   * not forward it, so the fence cannot be crossed by a bare transition call.
   */
  viaRetireEvidence?: boolean | undefined
  /**
   * Reports the outcome of the verdict-pin write on a `-> verified` transition
   * (#12636), without widening `transitionSuggestion`'s return type for every
   * other caller. `pinned:true` means a `commit` link was recorded; `false`
   * means either a `verdict-pin-failed` note was recorded (`failure` set) or
   * there was never a PR link to pin (`failure` absent). Ignored on any other
   * target status.
   */
  onVerdictPin?: ((result: VerdictPinResult) => void) | undefined
}

/** The verdict-pin outcome of a `-> verified` transition. See `onVerdictPin`. */
export interface VerdictPinResult {
  pinned: boolean
  sha?: string | undefined
  failure?: string | undefined
}

export type TicketRow = typeof homepageTeamSuggestions.$inferSelect

/**
 * Postgres reports "no unique or exclusion constraint matching the ON
 * CONFLICT specification" as SQLSTATE 42P10 (invalid_column_reference).
 * `addTicketLinks` targets `uq_suggestion_links_sugg_kind_ref`, which only
 * migration 092 creates; that migration is manual-only (it opens with a
 * DELETE, per db/migrations/092_suggestion_links_dedupe.sql) and may not be
 * applied in every environment yet. Same cause-chain walk as
 * `classifyTeamTablesError` in ticket-queue-view.ts, since drizzle and the
 * Neon driver both wrap the raw pg error and the code can sit a level deep.
 */
export function isMissingConflictTarget(err: unknown): boolean {
  let cur: unknown = err
  for (let depth = 0; cur != null && typeof cur === 'object' && depth < 5; depth++) {
    const rec = cur as Record<string, unknown>
    if (rec['code'] === '42P10') return true
    if (typeof rec['message'] === 'string' && rec['message'].includes('42P10')) return true
    cur = rec['cause']
  }
  return false
}

/**
 * Postgres raises "index row size ... exceeds btree version 4 maximum ..."
 * as SQLSTATE 54000 (program_limit_exceeded) when an inserted row's entry
 * for `uq_suggestion_links_sugg_kind_ref` (suggestion_id, kind, ref) is too
 * large for the index, roughly 2704 bytes. Unlike 42P10 (the index itself
 * missing), the index exists and works; the VALUE is the problem, so simply
 * retrying without `onConflictDoNothing` (as `isMissingConflictTarget` does)
 * does not help — the oversized value still fails on the plain insert too.
 * Same cause-chain walk as `isMissingConflictTarget`: drizzle and the Neon
 * driver both wrap the raw pg error and the code can sit a level deep.
 */
export function isOversizedIndexEntry(err: unknown): boolean {
  let cur: unknown = err
  for (let depth = 0; cur != null && typeof cur === 'object' && depth < 5; depth++) {
    const rec = cur as Record<string, unknown>
    if (rec['code'] === '54000') return true
    if (typeof rec['message'] === 'string' && rec['message'].includes('54000')) return true
    cur = rec['cause']
  }
  return false
}

/**
 * Byte budget for a single `suggestion_links.ref` value, kept well under the
 * ~2704-byte btree index-tuple ceiling on `uq_suggestion_links_sugg_kind_ref`
 * (suggestion_id, kind, ref) so there is headroom left for the other two
 * indexed columns and per-attribute/tuple overhead (ticket #10506).
 */
export const LINK_REF_MAX_BYTES = 2000

/**
 * Truncates `ref` to at most `maxBytes` UTF-8 bytes, backing off to a
 * character boundary so a multi-byte trailing character is never split into
 * an invalid byte sequence (a plain character-length clamp does not do this:
 * multi-byte UTF-8 text can overflow the byte budget well before it hits a
 * character count that looks safe).
 */
export function clampRefBytes(ref: string, maxBytes: number = LINK_REF_MAX_BYTES): string {
  const buf = Buffer.from(ref, 'utf8')
  if (buf.byteLength <= maxBytes) return ref
  let end = maxBytes
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--
  return `${buf.subarray(0, end).toString('utf8')}…`
}

async function addTicketLinks(id: number, links: readonly TicketLinkInput[]): Promise<void> {
  if (links.length === 0) return
  const rows = links.map(l => ({
    suggestionId: id,
    kind:         l.kind.slice(0, 12),
    // Clamp defensively even though callers (the transition note especially)
    // should already be clamped: this is the last line of defense against
    // the btree index-tuple ceiling, for any link kind, not only notes.
    ref:          clampRefBytes(l.ref),
    state:        l.state ? l.state.slice(0, 16) : null,
  }))
  try {
    await db.insert(suggestionLinks).values(rows).onConflictDoNothing({
      target: [suggestionLinks.suggestionId, suggestionLinks.kind, suggestionLinks.ref],
    })
  } catch (err) {
    // #7150: without the migration-092 index this throws AFTER the caller's
    // status update already committed, turning a successful transition into
    // a 500 with the note/link silently lost. Degrade to a plain insert
    // (possible duplicate row, recoverable) rather than losing the write.
    if (isMissingConflictTarget(err)) {
      await db.insert(suggestionLinks).values(rows)
      return
    }
    // #10506: the clamp above should make this unreachable, but a `kind` or
    // `suggestionId` combination this function does not control could still
    // tip an already-clamped ref over the ceiling. Clamp harder and retry
    // once rather than rethrowing a write the caller cannot recover from.
    if (isOversizedIndexEntry(err)) {
      const tighter = rows.map(r => ({ ...r, ref: clampRefBytes(r.ref, Math.floor(LINK_REF_MAX_BYTES / 2)) }))
      await db.insert(suggestionLinks).values(tighter).onConflictDoNothing({
        target: [suggestionLinks.suggestionId, suggestionLinks.kind, suggestionLinks.ref],
      })
      return
    }
    throw err
  }
}

/**
 * Lease granted to the assignee when a ticket is bounced back to `in_progress`.
 *
 * Long enough to survive until the next dev pass (a QA bounce at ~15:40 has to
 * still be held at 20:00), short enough that a dead agent releases the row the
 * same day. See the renewal in transitionSuggestion for why this exists at all.
 */
export const VERDICT_PIN_RETRY_DELAY_MS = 250

/** Keep the failure note short. A long `ref` overflows the btree entry on the
 *  uq_suggestion_links_sugg_kind_ref unique index, which 500s the write AFTER
 *  the status update has already committed (ticket #10506). */
const VERDICT_PIN_NOTE_MAX = 180

export const VERDICT_PIN_NOTE_PREFIX = 'verdict-pin-failed'

function verdictPinNote(detail: string): string {
  const note = `${VERDICT_PIN_NOTE_PREFIX}: ${detail.replace(/\s+/g, ' ').trim()}`
  return note.length > VERDICT_PIN_NOTE_MAX ? `${note.slice(0, VERDICT_PIN_NOTE_MAX - 1)}\u2026` : note
}

/**
 * Attempts to read the PR head sha this verification should be pinned to
 * (ticket #10502, hardened by #10671).
 *
 * Returns `{ sha }` on success; `{ failure }` with a SHORT reason when a pin
 * was EXPECTED and could not be written; `{}` when no pin was ever expected
 * (the ticket carries no `pr` link at all, e.g. a docs or process row), which
 * is not a failure and must not be annotated as one.
 *
 * Measured on production 2026-09-21: only 6 of the 12 tickets verified after
 * #10502 deployed carried a pin, the failures interleaved with successes 19
 * seconds apart, so the live suspect is a transient `getPullRequest` failure
 * rather than a deploy boundary or a parsing bug. Hence the single retry.
 *
 * The PR to pin is resolved in this order: a `pr` link arriving on THIS
 * verify call, then the row's stored `pr` link, then `applyRef` (ticket
 * #12639). The stored link alone was not enough: the verify call's own links
 * are written after this runs, and agent-editor's `mark pr_open` sets only
 * `applyRef`. So every agent-editor row was verified with no pin, the engine
 * failed it closed and bounced it back to `approved`, and QA never lists
 * `approved`. On 2026-09-30 that stranded 7 of the 9 open agent PRs.
 */
async function pinVerifiedCommit(
  id: number,
  incoming: readonly TicketLinkInput[] = [],
  applyRef: string | null = null,
): Promise<{ sha?: string; failure?: string }> {
  try {
    let prLink: { ref: string } | undefined = incoming.find(l => l.kind === 'pr' && l.ref?.trim())
    if (!prLink) {
      ;[prLink] = await db
        .select({ ref: suggestionLinks.ref })
        .from(suggestionLinks)
        .where(and(eq(suggestionLinks.suggestionId, id), eq(suggestionLinks.kind, 'pr')))
        .orderBy(desc(suggestionLinks.createdAt))
        .limit(1)
    }
    if (!prLink && applyRef?.trim()) prLink = { ref: applyRef }
    // No PR link: nothing to pin, and never was. Not a failure.
    if (!prLink) return {}
    const prNumberMatch = /(?:\/pull\/|#)(\d{1,9})\b/.exec(prLink.ref)
    const prNumber = prNumberMatch?.[1] ? Number(prNumberMatch[1]) : null
    if (prNumber == null || !Number.isInteger(prNumber) || prNumber <= 0) {
      return { failure: verdictPinNote(`no PR number in link ${prLink.ref}`) }
    }
    // Retry once. The failures this is chasing are transient GitHub reads, and
    // a second attempt costs one HTTP call against a control that otherwise
    // degrades all the way back to pre-#10502 behaviour.
    let lastError = 'unknown error'
    for (let attempt = 1; attempt <= 2; attempt++) {
      const pr = await getPullRequest(prNumber, 'team-verify')
      if (pr.ok) return { sha: pr.data.headSha }
      lastError = String(pr.error)
      console.warn(
        `[team] could not read PR #${prNumber} head sha to pin ticket ${id}'s verdict `
        + `(attempt ${attempt} of 2): ${lastError}`,
      )
      if (attempt < 2 && VERDICT_PIN_RETRY_DELAY_MS > 0) {
        await new Promise(r => setTimeout(r, VERDICT_PIN_RETRY_DELAY_MS))
      }
    }
    return { failure: verdictPinNote(`PR #${prNumber} read failed twice: ${lastError}`) }
  } catch (err) {
    console.warn(`[team] failed to pin ticket ${id}'s verified commit (non-fatal)`, err)
    return { failure: verdictPinNote(`${err instanceof Error ? err.message : String(err)}`) }
  }
}

export const BOUNCE_LEASE_SEC = 6 * 3600

/**
 * Guarded ticket transition. Throws a 404 Response when the ticket is gone and
 * a 409 when the (from, to, actor) triple is not in ALLOWED — including the
 * case where the row moved underneath us between the read and the write, since
 * the UPDATE is guarded on the status we validated against.
 */
export async function transitionSuggestion(
  id: number,
  to: TicketStatus,
  actor: TicketActor,
  opts: TransitionOpts = {},
): Promise<TicketRow> {
  if (!isTicketStatus(to)) {
    throw new Response(`Bad Request: unknown status '${String(to)}'`, { status: 400 })
  }
  if (!isTicketActor(actor)) {
    throw new Response(`Bad Request: unknown actor '${String(actor)}'`, { status: 400 })
  }
  const [row] = await db
    .select()
    .from(homepageTeamSuggestions)
    .where(eq(homepageTeamSuggestions.id, id))
    .limit(1)
  if (!row) throw new Response(`Not Found: suggestion ${id}`, { status: 404 })

  const from = row.status as TicketStatus
  // The reconcile declaration travels either explicitly in opts (the engine's
  // own orphan sweep) or ambiently through runWithOutOfBandReconcile (the
  // out-of-band sweep module, whose transition calls live outside the engine).
  const viaOutOfBandReconcile =
    opts.viaOutOfBandReconcile === true || outOfBandReconcileScope.getStore() === true
  // The delegated-supersession declaration (#3573) is EARNED, never asserted:
  // computed here from the note, with ticket references resolved against the
  // DB so a note citing a dismissed or nonexistent row does not unlock the
  // edge. Scoped to the only shape the delegated rules cover (agent actor
  // dismissing a proposed/approved row) so no other transition pays the check.
  let viaDelegatedSupersession = false
  let supersessionRefText: string | null = null
  if (
    to === 'dismissed'
    && (from === 'proposed' || from === 'approved')
    && AGENT_ACTOR_RE.test(actor)
    && opts.note
  ) {
    const ref = parseSupersessionRef(opts.note)
    if (ref?.kind === 'pr') {
      viaDelegatedSupersession = true
      supersessionRefText = ref.url
    } else if (ref?.kind === 'ticket' && ref.id !== id) {
      const [replacement] = await db
        .select({ id: homepageTeamSuggestions.id, status: homepageTeamSuggestions.status })
        .from(homepageTeamSuggestions)
        .where(eq(homepageTeamSuggestions.id, ref.id))
        .limit(1)
      // "Live replacement": the row exists and was not itself dismissed.
      // `applied` counts — a replacement that already shipped is still the
      // thing that superseded this row.
      if (replacement && replacement.status !== 'dismissed') {
        viaDelegatedSupersession = true
        supersessionRefText = `#${ref.id}`
      }
    }
  }
  const rule = findTransitionRule(from, to, actor, {
    assignee: row.assignee,
    kind: row.kind,
    viaOutOfBandReconcile,
    viaDelegatedSupersession,
    viaRetireEvidence: opts.viaRetireEvidence === true,
  })
  if (!rule) {
    throw new Response(
      `Conflict: '${from}' -> '${to}' is not permitted for actor '${actor}' on suggestion ${id}`,
      { status: 409 },
    )
  }

  // Design-kind applied gate (migration 106, ticket #11084): a
  // `category:'design'` ticket may not reach `applied` -- on ANY edge, not
  // only the ordinary release-engine one -- without both an instance-or-class
  // remedy scope and a dated recapture reference confirming the fix was
  // re-checked against fresh pixels. Checked before any patch is built so a
  // rejection here leaves the row untouched, same contract as the `!rule`
  // 409 above.
  let gatedRemedyScope: RemedyScope | null = null
  if (to === 'applied' && isDesignTicket(row.category)) {
    gatedRemedyScope = normalizeRemedyScope(row.remedyScope) ?? normalizeRemedyScope(opts.remedyScope)
    const recaptured = await hasRecaptureLink(id, opts.links ?? [])
    if (!gatedRemedyScope || !recaptured) {
      const missing = [
        !gatedRemedyScope ? "remedyScope ('instance'|'class')" : null,
        !recaptured ? `a dated recapture link (kind:'${RECAPTURE_LINK_KIND}')` : null,
      ].filter(Boolean).join(' and ')
      throw new Response(
        `Conflict: design-kind suggestion ${id} cannot move '${from}' -> 'applied' without ${missing} -- `
        + 're-score the live page from fresh pixels and record the instance/class scope before applying',
        { status: 409 },
      )
    }
  }

  const now = new Date()
  const patch: Record<string, unknown> = { status: to, updatedAt: now }
  if ((rule.incrementAttempt || opts.incrementAttempt) && !opts.suppressAttemptIncrement) {
    patch['attemptCount'] = sql`${homepageTeamSuggestions.attemptCount} + 1`
  }
  if (opts.lastError !== undefined) patch['lastError'] = opts.lastError
  // A transition into `blocked` with no stated reason gets a stamped one. Ten
  // of the eleven blocked rows on 2026-08-05 had an empty last_error, which
  // left the owner digest nothing to flag and the owner nothing to act on. The
  // transition itself is never rejected, since refusing it would strand the
  // ticket in a worse state; the stamp just makes the silence attributable.
  // Persist the reason class alongside the prose (089). Advisory: an
  // unrecognised value is dropped rather than rejected, because a filer that
  // cannot classify its own block must still be able to block. When the
  // caller did not pass a recognised blockClass at all, fall back to the
  // bracket tag it (almost always) wrote into the note or lastError anyway
  // (#13678) — this is what stops the class column from silently staying
  // NULL on a row whose own prose already states its class.
  if (to === 'blocked') {
    const blockClass = normalizeBlockClass(opts.blockClass)
      ?? inferBlockClassFromNote(opts.note)
      ?? inferBlockClassFromNote(opts.lastError)
    if (blockClass) patch['blockClass'] = blockClass
  }

  if (to === 'blocked' && !opts.lastError?.trim() && !opts.note?.trim()) {
    patch['lastError'] = `blocked without stated reason by ${actor}`
  }
  // Returning to `approved` puts the ticket back on the unassigned queue,
  // whether that came from a lease expiry or from an unblock.
  if (to === 'approved') {
    patch['assignee'] = null
    patch['claimedAt'] = null
    patch['claimExpiresAt'] = null
  }
  if (to === 'verified') {
    patch['verifiedBy'] = actor
    patch['verifiedAt'] = now
  }
  // A bounce (`in_review` or `verified` -> `in_progress`) hands the ticket back
  // to the agent that still holds it, but under a lease that expired hours ago:
  // nothing on this edge used to touch claim_expires_at, so the row landed in
  // `in_progress` already stale. The next expireStaleClaims() sweep then reaped
  // it to `approved` and cleared the assignee, and since that sweep runs inside
  // gate(), the 20:00 dev pass's OWN gate call was what emptied the bounced
  // queue it then went looking for. Renew the lease so the bounce survives to
  // the pass that has to act on it. Only when a claim exists: an unassigned row
  // has no holder to grant time to, and `-> approved` above still clears it.
  if (to === 'in_progress' && row.assignee) {
    patch['claimedAt'] = now
    patch['claimExpiresAt'] = new Date(now.getTime() + BOUNCE_LEASE_SEC * 1000)
  }
  // decided_by/decided_at record the triage decision and the retirement. A
  // later system move (lease release, unblock) must not overwrite who triaged.
  if (from === 'proposed' || to === 'dismissed') {
    patch['decidedBy'] = actor
    patch['decidedAt'] = now
  }
  // Backward compat for readers of apply_ref (admin UI, agent-editor history):
  // the first PR link on the applying transition fills it if it is still empty.
  if (to === 'applied' && !row.applyRef) {
    const pr = opts.links?.find(l => l.kind === 'pr')
    if (pr) patch['applyRef'] = pr.ref
  }
  // Persist the gated remedy scope + recapture evidence the check above just
  // required, the same "fill once, never overwrite" contract as apply_ref.
  if (to === 'applied' && gatedRemedyScope && row.remedyScope == null) {
    patch['remedyScope'] = gatedRemedyScope
  }
  if (to === 'applied' && !row.recaptureAt) {
    const recapture = opts.links?.find(l => l.kind === RECAPTURE_LINK_KIND && l.ref?.trim())
    if (recapture) {
      patch['recaptureRef'] = recapture.ref
      patch['recaptureAt'] = now
    }
  }

  const links: TicketLinkInput[] = [...(opts.links ?? [])]
  // Pin the QA verdict to the exact commit it reviewed (ticket #10502).
  // Before this, the release engine's merge precondition checked only the
  // TICKET's status, never which diff earned it, so any commit pushed to
  // the PR after verification merged with zero review. Records the PR's
  // CURRENT head sha as a `commit` link (an existing link kind, no schema
  // change); `release-engine.server.ts` bounces the ticket if a later push
  // moves the head away from this recorded sha.
  //
  // Still best-effort on purpose (ticket #10671): a GitHub hiccup must not
  // fail QA's verdict, because that would turn an API blip into a stalled
  // queue. What #10671 adds is that the failure is no longer SILENT. When a
  // pin was expected and could not be written, a short `note` link records
  // that and why, so an unpinnable row says so instead of being
  // indistinguishable from a row that was never eligible; and the engine
  // fails CLOSED on an unpinned verification after VERDICT_PIN_CUTOFF.
  if (to === 'verified') {
    const pin = await pinVerifiedCommit(id, opts.links ?? [], row.applyRef ?? null)
    if (pin.sha) links.push({ kind: 'commit', ref: pin.sha, state: 'verified' })
    else if (pin.failure) links.push({ kind: 'note', ref: pin.failure, state: to })
    // Surface the outcome to the caller (#12636): before this, a failed pin
    // was recorded only in a `note` link the caller had no reason to go
    // looking for, and the first anyone learned of it was the release engine
    // bouncing the PR hours later with "the pin write failed" — turning a
    // one-call retry into a full bounce-and-reverify.
    opts.onVerdictPin?.({ pinned: Boolean(pin.sha), sha: pin.sha, failure: pin.failure })
  }
  if (opts.note) links.push({ kind: 'note', ref: opts.note, state: to })
  // Honest attribution on the delegated dismissal (#3573): decided_by above
  // records the true agent actor; this marker records that the authority was
  // delegated by the owner and what supersession earned it — the same
  // actor+source pattern settings_audit_log uses (migration 072).
  if (rule.delegatedSupersessionOnly) {
    links.push({
      kind: 'note',
      ref: `delegated_by=owner: '${from}' -> 'dismissed' by ${actor} via supersession ${supersessionRefText ?? ''}`.trim(),
      state: to,
    })
  }
  // Write links (notably the `note` recording WHY this transition happened)
  // BEFORE the status update commits (ticket #10506). addTicketLinks clamps
  // and retries defensively, but if it still fails for some unforeseen
  // reason, writing it first means the failure surfaces as an ordinary 500
  // with NO status change, rather than a status change whose stated reason
  // silently vanished. The old order (status first, links second) is exactly
  // what produced #10506: the transition committed, the note write then blew
  // the btree index-tuple ceiling with SQLSTATE 54000, and the caller saw a
  // 500 with no way to tell the transition had actually gone through.
  await addTicketLinks(id, links)

  const guards = [eq(homepageTeamSuggestions.id, id), eq(homepageTeamSuggestions.status, from)]
  if (rule.actors.includes('assignee')) {
    guards.push(eq(homepageTeamSuggestions.assignee, actor))
  }
  const updated = await db
    .update(homepageTeamSuggestions)
    .set(patch)
    .where(and(...guards))
    .returning()
  if (updated.length === 0) {
    throw new Response(
      `Conflict: suggestion ${id} changed underneath the '${from}' -> '${to}' transition`,
      { status: 409 },
    )
  }

  return updated[0]!
}

/**
 * Re-attempts the verdict-pin write for a ticket that is ALREADY `verified`,
 * without touching its status or re-running QA (#12636). `pinVerifiedCommit`
 * retries once against a transient GitHub read, but two verifies 40 seconds
 * apart in the same QA pass both lost their pin, so the outage window the
 * single 250ms retry is meant to survive can outlast it. Before this, the
 * only recovery path was the release engine bouncing the PR back to
 * `in_progress` hours later and QA re-verifying the whole ticket from
 * scratch, for a failure that has nothing to do with the diff.
 */
export async function repinVerifiedTicket(id: number): Promise<VerdictPinResult> {
  const [row] = await db
    .select({ status: homepageTeamSuggestions.status })
    .from(homepageTeamSuggestions)
    .where(eq(homepageTeamSuggestions.id, id))
    .limit(1)
  if (!row) throw new Response(`Not Found: suggestion ${id}`, { status: 404 })
  if (row.status !== 'verified') {
    throw new Response(
      `Conflict: suggestion ${id} is '${row.status}', not 'verified' — nothing to repin`,
      { status: 409 },
    )
  }
  const pin = await pinVerifiedCommit(id)
  if (pin.sha) {
    await addTicketLinks(id, [{ kind: 'commit', ref: pin.sha, state: 'verified' }])
    return { pinned: true, sha: pin.sha }
  }
  if (pin.failure) {
    await addTicketLinks(id, [{ kind: 'note', ref: pin.failure, state: 'verified' }])
    return { pinned: false, failure: pin.failure }
  }
  // No PR link at all — nothing was ever pinnable, and this is not a failure.
  return { pinned: false }
}

/**
 * Release zombie claims: rows still `in_progress` past their lease go back to
 * `approved` with the assignee cleared so another agent can pick them up. The
 * attempt count is deliberately untouched — a dead sandbox is not a failed fix
 * attempt, and burning attempts on infrastructure noise would escalate healthy
 * tickets to the owner. Sibling of expireStaleRuns(), same 5-minute throttle.
 *
 * A NULL lease counts as already expired. SQL NULL never satisfies `<`, so a
 * row that reached `in_progress` without a lease used to be skipped by every
 * sweep, forever. That is reachable in normal operation: the QA bounce edge
 * only renews the lease `if (row.assignee)`, so bouncing a row whose assignee a
 * previous reap had already cleared lands it in `in_progress` with no lease and
 * no holder — invisible to this sweep, and invisible to both executors, which
 * claim from `approved` only. Tickets #120, #423 and #471 sat exactly that way
 * for six days (#878).
 */
export async function expireStaleClaims(): Promise<number> {
  const res = await db
    .update(homepageTeamSuggestions)
    .set({
      status:         'approved',
      assignee:       null,
      claimedAt:      null,
      claimExpiresAt: null,
      updatedAt:      new Date(),
    })
    .where(and(
      eq(homepageTeamSuggestions.status, 'in_progress'),
      or(
        lt(homepageTeamSuggestions.claimExpiresAt, new Date()),
        isNull(homepageTeamSuggestions.claimExpiresAt),
      ),
    ))
    .returning({ id: homepageTeamSuggestions.id })
  return res.length
}

// ── Claims ───────────────────────────────────────────────────────────────────

export const CLAIM_LEASE_DEFAULT_SEC = 1200
export const CLAIM_LEASE_MAX_SEC = 6 * 3600

export interface ClaimFilter {
  kind?: string | undefined
  status?: TicketStatus | undefined
  team?: TeamId | undefined
  targetTeam?: TeamId | undefined
}

export interface ClaimInput {
  assignee: TicketActor
  leaseSeconds?: number | undefined
  /** Claim one specific ticket instead of the head of the queue. */
  id?: number | undefined
  filter?: ClaimFilter | undefined
}

export type ClaimResult = { empty: true } | { empty: false; id: number }

interface ResolvedClaim {
  assignee: TicketActor
  leaseSeconds: number
  from: TicketStatus
  id?: number | undefined
  filter: ClaimFilter
}

/**
 * One statement, no read-then-write. The inner SELECT takes a row lock and
 * SKIP LOCKED steps over rows another claimer is already taking, so two
 * concurrent claims of the same filter can never come back with the same
 * ticket. Splitting this into a SELECT and a later UPDATE is exactly the race
 * this exists to avoid; keep it a single statement.
 */
export function buildClaimQuery(c: ResolvedClaim): SQL {
  const conds: SQL[] = [sql`c.status = ${c.from}`]
  if (c.id != null) conds.push(sql`c.id = ${c.id}`)
  if (c.filter.kind) conds.push(sql`c.kind = ${c.filter.kind}`)
  if (c.filter.team) conds.push(sql`c.team = ${c.filter.team}`)
  // Same NULL-means-own-team semantics as listConditions above; the claim query
  // has to agree with the list query or a routine can see a row it cannot claim.
  if (c.filter.targetTeam) {
    conds.push(sql`(c.target_team = ${c.filter.targetTeam} OR (c.target_team IS NULL AND c.team = ${c.filter.targetTeam}))`)
  }
  // A live claim on the row blocks it; an expired one does not (expireStaleClaims
  // is throttled, so the queue must not wait on it to reclaim).
  conds.push(sql`(c.claim_expires_at IS NULL OR c.claim_expires_at < now())`)
  return sql`
    UPDATE homepage_team_suggestions AS s
       SET status           = 'in_progress',
           assignee         = ${c.assignee},
           claimed_at       = now(),
           claim_expires_at = now() + make_interval(secs => ${c.leaseSeconds}),
           updated_at       = now()
     WHERE s.id = (
       SELECT c.id
         FROM homepage_team_suggestions AS c
        WHERE ${sql.join(conds, sql` AND `)}
        ORDER BY c.priority ASC, c.created_at ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
     )
    RETURNING s.id AS id`
}

export type SqlExecutor = (query: SQL) => Promise<{ rows: Record<string, unknown>[] }>

const defaultExecutor: SqlExecutor = async query =>
  (await db.execute(query)) as unknown as { rows: Record<string, unknown>[] }

/**
 * Atomically take the head of a work queue. Returns `{empty:true}` when there
 * is nothing claimable, which is the normal case for an idle routine and is
 * not an error. The claim IS the `-> in_progress` transition, so it is refused
 * (409) for any actor the transition map would not let claim from that status.
 *
 * `exec` is injectable so the atomicity contract can be exercised in tests
 * without a database; production always uses the single-statement default.
 */
export async function claimSuggestion(
  input: ClaimInput,
  exec: SqlExecutor = defaultExecutor,
): Promise<ClaimResult> {
  if (!isTicketActor(input.assignee)) {
    throw new Response(`Bad Request: unknown actor '${String(input.assignee)}'`, { status: 400 })
  }
  const from = input.filter?.status ?? 'approved'
  if (!isTicketStatus(from)) {
    throw new Response(`Bad Request: unknown status '${String(from)}'`, { status: 400 })
  }
  // The claim edge is the transition map's, not the claim endpoint's: an actor
  // with no `-> in_progress` edge out of `from` cannot claim, full stop.
  if (!isTransitionAllowed(from, 'in_progress', input.assignee)) {
    throw new Response(
      `Conflict: actor '${input.assignee}' may not claim a '${from}' ticket`,
      { status: 409 },
    )
  }
  const leaseSeconds = Math.min(
    CLAIM_LEASE_MAX_SEC,
    Math.max(60, Math.floor(input.leaseSeconds ?? CLAIM_LEASE_DEFAULT_SEC)),
  )
  const res = await exec(buildClaimQuery({
    assignee: input.assignee,
    leaseSeconds,
    from,
    id: input.id,
    filter: input.filter ?? {},
  }))
  const id = Number((res.rows?.[0] as { id?: number } | undefined)?.id ?? 0)
  return id > 0 ? { empty: false, id } : { empty: true }
}

/** One ticket with its links and the last 20 events of the run that filed it. */
export async function getTicket(id: number) {
  const [suggestion] = await db
    .select()
    .from(homepageTeamSuggestions)
    .where(eq(homepageTeamSuggestions.id, id))
    .limit(1)
  if (!suggestion) return null
  const links = await db
    .select()
    .from(suggestionLinks)
    .where(eq(suggestionLinks.suggestionId, id))
    .orderBy(desc(suggestionLinks.createdAt))
    .limit(50)
  const events = suggestion.runId == null ? [] : await db
    .select()
    .from(homepageTeamEvents)
    .where(eq(homepageTeamEvents.runId, suggestion.runId))
    .orderBy(desc(homepageTeamEvents.ts))
    .limit(20)
  return { suggestion, links, events }
}

// ── Strategy brief ───────────────────────────────────────────────────────────

export async function getActiveBrief() {
  const [row] = await db
    .select()
    .from(strategyBriefs)
    .where(eq(strategyBriefs.status, 'active'))
    .orderBy(desc(strategyBriefs.createdAt))
    .limit(1)
  return row ?? null
}

/**
 * Cached id-only variant for gate(). Deliberately NOT a cached getActiveBrief:
 * the full row carries Date columns, which don't survive the KV JSON
 * round-trip inside cached() (see the sitemap incident).
 */
async function getActiveBriefId(): Promise<number | null> {
  return cached('team:brief:active-id', SETTINGS_CACHE_TTL_SEC, async () =>
    (await getActiveBrief())?.id ?? null,
  )
}

/** Publish a new active brief, superseding the previous active one. */
export async function publishBrief(input: {
  weekStart: string
  brief: string
  metricsJson?: unknown
  createdBy?: string | undefined
}): Promise<number> {
  await db
    .update(strategyBriefs)
    .set({ status: 'superseded' })
    .where(eq(strategyBriefs.status, 'active'))
  const [row] = await db
    .insert(strategyBriefs)
    .values({
      weekStart:   input.weekStart,
      brief:       input.brief,
      metricsJson: input.metricsJson ?? null,
      status:      'active',
      createdBy:   input.createdBy ?? 'store-strategist',
    })
    .returning({ id: strategyBriefs.id })
  invalidateCache('team:brief:')
  await kvDel('team:brief:active-id')
  return row!.id
}

export async function listBriefs(limit = 12) {
  return db.select().from(strategyBriefs).orderBy(desc(strategyBriefs.createdAt)).limit(limit)
}

// ── Ad campaign proposals (propose-only stub) ───────────────────────────────

export interface AdCampaignInput {
  platform: string          // meta|x|google|reddit|other
  name: string
  objective: string
  plannedDailyCents?: number | undefined
  plannedTotalCents?: number | undefined
  audienceJson?: unknown
  creativeJson?: unknown
  policyCheck: string       // REQUIRED — docs/ads-policy.md compliance note
  runId?: number | undefined
}

export async function createAdCampaign(c: AdCampaignInput): Promise<number> {
  const [row] = await db
    .insert(adCampaigns)
    .values({
      platform:          c.platform,
      name:              c.name,
      objective:         c.objective,
      plannedDailyCents: c.plannedDailyCents ?? 0,
      plannedTotalCents: c.plannedTotalCents ?? null,
      audienceJson:      c.audienceJson ?? null,
      creativeJson:      c.creativeJson ?? null,
      policyCheck:       c.policyCheck,
      runId:             c.runId ?? null,
      status:            'proposed',
    })
    .returning({ id: adCampaigns.id })
  return row!.id
}

export async function listAdCampaigns(status?: string, limit = 50) {
  const q = db.select().from(adCampaigns)
  return (status ? q.where(eq(adCampaigns.status, status)) : q)
    .orderBy(desc(adCampaigns.createdAt))
    .limit(limit)
}

/** Owner decision from the admin UI: proposed -> approved | rejected. */
export async function decideAdCampaign(id: number, status: 'approved' | 'rejected'): Promise<void> {
  await db
    .update(adCampaigns)
    .set({ status, updatedAt: new Date() })
    .where(and(eq(adCampaigns.id, id), eq(adCampaigns.status, 'proposed')))
}

// ── Draft-only social posts ──────────────────────────────────────────────────

export interface DraftSocialPostInput {
  platform: string          // x|instagram|tiktok|facebook|youtube — only x has live plumbing
  postType: string          // auto_deal|thread_reply|manual|campaign|video_reel|video_short
  tweetText: string         // the post body (column name is historical)
  mediaUrls?: string[] | undefined
  dealHistoryId?: number | undefined
  scheduledFor?: string | undefined  // ISO date the agent proposes for the calendar
  reworkedFrom?: number | undefined  // id of the needs_changes draft this replaces
  videoJobId?: number | undefined    // video pipeline linkage (065)
  posterUrl?: string | undefined
  // Durable product linkage (migration 080, ticket #2212). Set by the writer
  // when the post features a specific product; the publish-time stock guard
  // reads this fresh on every publish attempt. Optional — a post with no
  // featured product (education, inspiration) leaves it unset.
  shopifyProductId?: string | undefined
  // Accessibility + regeneration fields (migration 084, owner direction
  // 2026-08-22). altText is the accessibility description sent to the platform
  // as alt_text on the image container, it must never be the caption itself.
  // imageBrief/subject are the durable "what is this image supposed to depict"
  // record admin rework reads instead of reverse-engineering it from the caption.
  altText?: string | undefined
  imageBrief?: string | undefined
  subject?: string | undefined
  // Scene variety tracking (migration 093, ticket #4345, instagram-campaigns.md
  // §3.8). castSlugs already existed as a column (migration 084) but was never
  // threaded through the draft op; sceneLocation is the new column. Both are
  // optional: not every post is a cast/location shoot (education, inspiration
  // posts legitimately carry neither).
  sceneLocation?: string | undefined
  castSlugs?: string[] | undefined
  // Scene variety tracking, part 2 (migration 099, ticket #10269). Sibling
  // fields to sceneLocation, same optionality: not every post is a
  // cast/location shoot, and only the on-skin campaign's crops carry a
  // body zone, contact mode, or crop scale at all.
  bodyZone?: string | undefined
  contactMode?: string | undefined
  cropScale?: string | undefined
  // Wardrobe coverage (migration 113, ticket #13163). Same optionality and
  // same draft-time-confirmation treatment as the three siblings above;
  // report-only (social-mix-report.server.ts), not required at generation.
  wardrobeCoverage?: string | undefined
  // Pairing-presence self-check reason (migration 100, ticket #10560). The
  // explicit reason a toy-featuring draft records for why no lube pairing
  // applies, read by the deterministic pairing-missing check at gate time.
  // Optional: most drafts either name a pairing or feature no toy at all.
  pairingNoneReason?: string | undefined
}

/** Review states a still-open draft can sit in before the gate or the owner
 *  resolves it. A row in one of these is "the same post, still in flight" —
 *  a repeat draft attempt should land on it, not next to it. `rejected` and
 *  `approved` (which moves the row on to publish/`posted`) are terminal for
 *  this purpose: a legitimate rework after either is a new row by design
 *  (`reworkedFrom` chains it), so the guard does not fire on them. */
const SOCIAL_DRAFT_OPEN_REVIEW_STATUSES = ['pending_review', 'needs_changes'] as const

/**
 * Ticket #4069: five rows (ids 43-47) for one Instagram caption were written
 * in a single ~30-minute window on 2026-08-16 — id 46 sat `pending_review`,
 * unresolved, when id 47 was drafted eight minutes later with byte-identical
 * `tweetText` and went on to publish. Nothing stopped a second draft call for
 * a post already in flight from landing as a sibling row instead of being
 * recognized as the same post. This checks for that sibling before inserting.
 */
async function findOpenDuplicateDraft(
  p: Pick<DraftSocialPostInput, 'platform' | 'tweetText' | 'scheduledFor'>,
): Promise<number | null> {
  const conditions = [
    eq(socialPosts.platform, p.platform),
    eq(socialPosts.tweetText, p.tweetText),
    inArray(socialPosts.reviewStatus, [...SOCIAL_DRAFT_OPEN_REVIEW_STATUSES]),
  ]
  // Scope to the same campaign day when the caller gave us one (the routine
  // always sets scheduledFor per its workflow). Without a day to scope by,
  // matching on platform + exact caption + open status alone is still a
  // faithful "same post, still in flight" signal.
  if (p.scheduledFor) conditions.push(eq(socialPosts.scheduledFor, p.scheduledFor))
  const [existing] = await db
    .select({ id: socialPosts.id })
    .from(socialPosts)
    .where(and(...conditions))
    .orderBy(desc(socialPosts.createdAt))
    .limit(1)
  return existing?.id ?? null
}

/**
 * Insert a DRAFT social post for human review in /admin/socials. This is the
 * only write path the social-media-manager stub has — there is intentionally
 * no code path from here to postTweet()/live posting. Every draft enters the
 * review queue as pending_review; only the owner (admin action) moves it.
 *
 * Idempotency guard (#4069): a same-platform, same-caption row still open
 * (`pending_review`/`needs_changes`) for the same campaign day is a conflict,
 * not a new post — the existing row's id comes back with `deduped:true`
 * instead of a sibling row, mirroring the suggestion bus's dedupeKey shape
 * (`createSuggestionDetailed`, `{id, deduped}`).
 */
export async function createDraftSocialPost(
  p: DraftSocialPostInput,
): Promise<{ id: number; deduped: boolean }> {
  // Ticket #10479: the four scene axes are supplied where they are CHOSEN
  // (image generation stamps them on the asset row) and only CONFIRMED here.
  // Whatever the caller omitted is resolved back from the asset the media
  // URLs point at, so a drafter that sends none of them still writes a row
  // carrying all four. Never a 400: the frame is already billed.
  const { resolveDraftSceneAxes, backfillPostSceneAxes } = await import('./social-scene-axes.server')
  const axes = await resolveDraftSceneAxes(
    {
      bodyZone: p.bodyZone,
      contactMode: p.contactMode,
      cropScale: p.cropScale,
      sceneLocation: p.sceneLocation,
      wardrobeCoverage: p.wardrobeCoverage,
    },
    p.mediaUrls,
  )

  const existingId = await findOpenDuplicateDraft(p)
  if (existingId != null) {
    // The deduped branch has to backfill too. Returning an existing row's id
    // without touching it is what would leave that row's axes null forever
    // even though the asset knows all four.
    await backfillPostSceneAxes(existingId, axes)
    return { id: existingId, deduped: true }
  }
  const [row] = await db
    .insert(socialPosts)
    .values({
      platform:      p.platform,
      postType:      p.postType,
      tweetText:     p.tweetText,
      mediaUrls:     p.mediaUrls ?? null,
      dealHistoryId: p.dealHistoryId ?? null,
      status:        'draft',
      createdBy:     'agent',
      reviewStatus:  'pending_review',
      scheduledFor:  p.scheduledFor ?? null,
      reworkedFrom:  p.reworkedFrom ?? null,
      videoJobId:    p.videoJobId ?? null,
      posterUrl:     p.posterUrl ?? null,
      shopifyProductId: p.shopifyProductId ?? null,
      altText:       p.altText ?? null,
      imageBrief:    p.imageBrief ?? null,
      subject:       p.subject ?? null,
      sceneLocation: axes.sceneLocation ?? null,
      castSlugs:     p.castSlugs ?? null,
      bodyZone:      axes.bodyZone ?? null,
      contactMode:   axes.contactMode ?? null,
      cropScale:     axes.cropScale ?? null,
      wardrobeCoverage: axes.wardrobeCoverage ?? null,
      pairingNoneReason: p.pairingNoneReason ?? null,
    })
    .returning({ id: socialPosts.id })
  return { id: row!.id, deduped: false }
}

export async function listSocialPosts(status?: string, limit = 50, reviewStatus?: string) {
  const conditions = []
  if (status) conditions.push(eq(socialPosts.status, status))
  if (reviewStatus) conditions.push(eq(socialPosts.reviewStatus, reviewStatus))
  const q = db.select().from(socialPosts)
  return (conditions.length ? q.where(and(...conditions)) : q)
    .orderBy(desc(socialPosts.createdAt))
    .limit(limit)
}

/** Per-platform posting frequency (posts/day, 0 = off) from pipeline_settings. */
export async function getSocialFrequencies(): Promise<Record<SocialPlatform, number>> {
  const rows = await db
    .select()
    .from(pipelineSettings)
    .where(sql`${pipelineSettings.key} LIKE 'social_freq_%'`)
  const map = new Map(rows.map(r => [r.key, r.value]))
  const out = {} as Record<SocialPlatform, number>
  for (const p of SOCIAL_PLATFORMS) {
    out[p] = num(map.get(socialFreqKey(p)), SOCIAL_FREQ_DEFAULTS[p])
  }
  return out
}

export interface ReviewSocialPostInput {
  reviewStatus: SocialReviewStatus
  feedback?: string | undefined
  editedText?: string | undefined
  reviewedBy: string
}

export type ReviewSocialPostResult =
  | { ok: true }
  | { ok: false; reason: 'not_found'; error: string }
  | { ok: false; reason: 'gate_block'; error: string }

/** Matches the BLOCK form of the stamp `formatGateStamp` writes (see STAMP_RE
 * in social-publish-approve.server.ts), as a Postgres regex literal. Used as
 * an atomic WHERE guard so the refusal below does not depend on winning a
 * read-then-write race. Plain JS string, bound as a query parameter by the
 * `sql` tag below rather than interpolated into the query text. */
// TODO(#4913 burn-in): drop the stamp regex once `gate_status` alone guards this.
// Matches at any line start, since burn-in writers may carry the stamp behind a note.
const BLOCK_STAMP_REGEX = '(^|\\n)\\[publish-gate BLOCK by '

/**
 * Would approving a row right now silently clear an unresolved
 * social-publish-gate BLOCK? Pure and exported so the one predicate this
 * account-safety rule turns on is a direct unit test rather than something
 * only provable by reading `reviewSocialPost` or standing up a DB fixture.
 * `gate_status` is the verdict of record (Phase 5, #4913); `feedback` is the
 * row's CURRENT stored value and is read only as the legacy fallback, since a
 * BLOCK verdict stamps exactly this shape (`applyPublishGateVerdict`) and
 * nothing else does.
 */
export function wouldClearGateBlock(
  feedback: string | null | undefined,
  gateStatus?: string | null,
): boolean {
  if (gateStatus === 'block') return true
  // TODO(#4913 burn-in): remove the stamp fallback.
  return parseGateStamp(feedback)?.verdict === 'BLOCK'
}

/**
 * Owner-only review transition for a social draft (admin action; agents have
 * no write path to review state). Refuses to review already-posted rows —
 * review is an editorial gate on drafts, not a way to relabel history.
 *
 * Ticket #3895 (incident id49, 2026-08-16): a social-publish-gate BLOCK is an
 * account-safety hard stop the owner's click may never silently clear. A
 * BLOCK verdict lands here as `reviewStatus:'rejected'` with a stamped
 * `[publish-gate BLOCK ...]` feedback (`applyPublishGateVerdict`). Before this
 * fix nothing here refused a request that targets that row with
 * `reviewStatus:'approved'` — the Review tab's UI happens to hide rejected
 * drafts today (`ReviewQueue` only ever receives `pending_review` /
 * `needs_changes` rows), but a UI omission is not a server-side guarantee,
 * and this is the write path a future UI change, a stray fetcher call, or a
 * replayed request could still reach directly. This is that guarantee.
 *
 * There is no override, logged or otherwise: this codebase has no path that
 * can re-verdict a `rejected` row at all — `applyPublishGateVerdict` 409s any
 * row that is not `draft`/`pending_review` — so "an explicit, logged
 * BLOCK-override that re-runs the gate" would be new infrastructure this fix
 * deliberately does not add. The one BLOCKed post the owner needs published
 * has to come back as a fresh draft the gate verdicts on its own merits. That
 * also means the ads-policy imagery-ceiling BLOCK the gate agent can return
 * — one BLOCK reason among others, with no separate code path of its own —
 * inherits the same "never overridable" guarantee every BLOCK gets here.
 */
export async function reviewSocialPost(id: number, input: ReviewSocialPostInput): Promise<ReviewSocialPostResult> {
  // What the approval writes on top of the review fields. An owner approve
  // keeps the gate's verdict (columns untouched, legacy stamp preserved behind
  // his note for burn-in, #4913) UNLESS he also changed the caption: an edit
  // invalidates the verdict, so the gate columns and the stamp are burned and
  // the publish job will refuse the row until the gate looks again. That is
  // ADR-013 decision 4 applied to the queue's review intent.
  const now = new Date()
  let feedback: string | null = input.feedback ?? null
  // Ticket #5425: an owner approve is attended adversarial review, the same
  // reasoning already codified for manual Post-now in
  // `social-publish/manual-publish-gate.server.ts` (owner direction
  // 2026-08-23). A row that reaches `approved` here with no PASS of its own
  // used to fall into a "no_gate_verdict" trap at the next hourly tick: the
  // publisher refused it and wrote it BACK to needs_changes with feedback
  // that reads like the post itself was defective, when the only thing
  // missing was a stamped verdict the Studio click never produced. Stamping
  // gate_status='owner' here closes that gap. It is deliberately a distinct
  // value from the agent's 'pass' — `isTickEligible` in
  // social-publish-job.server.ts treats both as publishable, but nothing may
  // ever confuse 'owner' with an agent PASS, and this write path never
  // overwrites an existing 'pass'. It does NOT bypass the deterministic FACT
  // checks (stock, media provenance, caption ceiling, vocabulary): those run
  // again unconditionally at publish time regardless of gate_status.
  let gateStampWrite: { gateStatus?: string | null; gateCheckedAt?: Date | null; gateFindings?: null } = {}

  if (input.reviewStatus === 'approved') {
    const [current] = await db
      .select({
        feedback: socialPosts.feedback,
        status: socialPosts.status,
        gateStatus: socialPosts.gateStatus,
        editedText: socialPosts.editedText,
      })
      .from(socialPosts)
      .where(eq(socialPosts.id, id))
      .limit(1)
    if (!current || current.status === 'posted') {
      return { ok: false, reason: 'not_found', error: 'Post not found or already posted' }
    }
    if (wouldClearGateBlock(current.feedback, current.gateStatus)) {
      const stamp = parseGateStamp(current.feedback)
      const who = stamp ? `${stamp.reviewer}, ${stamp.day}` : 'gate_status = block'
      return {
        ok: false,
        reason: 'gate_block',
        error:
          `This draft carries an unresolved publish-gate BLOCK (${who}) ` +
          'and cannot be approved. A gate BLOCK has no manual override. The way forward is a ' +
          `fresh draft (POST /api/team/social-post {op:"draft", ..., "reworkedFrom":${id}}) that ` +
          'the gate verdicts on its own merits.',
      }
    }
    const edited = input.editedText !== undefined && input.editedText !== (current.editedText ?? undefined)
    if (edited) {
      feedback = input.feedback ?? stripGateStamp(current.feedback)
      // The edit invalidates whatever verdict was there (agent or owner), and
      // the owner is approving the edited text right now, so the row lands on
      // 'owner' rather than null: it is still attended, just not by the agent.
      gateStampWrite = { gateStatus: 'owner', gateCheckedAt: now, gateFindings: null }
    } else {
      feedback = preserveGateStamp(current.feedback, input.feedback)
      // Never overwrite an existing agent PASS. Anything else (revise, hold,
      // block already refused above, or null) becomes an owner verdict.
      if (current.gateStatus !== 'pass') {
        gateStampWrite = { gateStatus: 'owner', gateCheckedAt: now }
      }
    }
  }

  const result = await db
    .update(socialPosts)
    .set({
      reviewStatus: input.reviewStatus,
      feedback,
      editedText:   input.editedText ?? null,
      reviewedBy:   input.reviewedBy,
      reviewedAt:   now,
      updatedAt:    now,
      ...gateStampWrite,
    })
    .where(and(
      eq(socialPosts.id, id),
      ne(socialPosts.status, 'posted'),
      // Second, atomic layer: even if the read above raced a concurrent
      // write, a row whose CURRENT gate_status is 'block' (or whose feedback
      // carries a stamped BLOCK, burn-in) never transitions to approved
      // through this WHERE clause.
      input.reviewStatus === 'approved'
        ? and(
            or(isNull(socialPosts.gateStatus), ne(socialPosts.gateStatus, 'block')),
            or(isNull(socialPosts.feedback), sql`NOT (${socialPosts.feedback} ~ ${BLOCK_STAMP_REGEX})`),
          )
        : sql`true`,
    ))
    .returning({ id: socialPosts.id })
  if (result.length > 0) return { ok: true }
  return { ok: false, reason: 'not_found', error: 'Post not found or already posted' }
}

/**
 * Retrospective verdicts on a post that is already live (ticket #2738).
 *
 * The encoding lives in `./live-post-feedback` (no `.server` suffix) because
 * the Social Studio renders a stored verdict in component code, and a component
 * that imports a `.server` module drags the whole module into the client build.
 * Re-exported here so callers that already have this module keep working.
 */
export {
  LIVE_POST_VERDICTS,
  isLivePostVerdict,
  formatLiveFeedback,
  parseLiveFeedback,
  type LivePostVerdict,
} from './live-post-feedback'

export interface LivePostFeedbackInput {
  verdict: LivePostVerdict
  note?: string | undefined
  reviewedBy: string
}

/**
 * Record the owner's feedback on an already-published post.
 *
 * This exists because the owner said on 2026-08-11 that he would stop approving
 * posts before they ship and would instead review them once live and feed that
 * back to the team. Every write path to the review fields refused a posted row,
 * so that loop had nowhere to land and was not buildable. This is the writer
 * that closes it.
 *
 * Only touches posted rows, and only writes `feedback` plus the reviewer stamp.
 * `review_status` is left exactly as it was.
 */
export async function recordLivePostFeedback(
  id: number,
  input: LivePostFeedbackInput,
): Promise<boolean> {
  // Read first so the legacy gate stamp rides behind the live verdict for the
  // burn-in readers that still take the product handle from it (#4913).
  const [current] = await db
    .select({ feedback: socialPosts.feedback })
    .from(socialPosts)
    .where(and(eq(socialPosts.id, id), eq(socialPosts.status, 'posted')))
    .limit(1)
  if (!current) return false
  const result = await db
    .update(socialPosts)
    .set({
      feedback:   preserveGateStamp(current.feedback, formatLiveFeedback(input.verdict, input.note ?? '')),
      reviewedBy: input.reviewedBy,
      reviewedAt: new Date(),
      updatedAt:  new Date(),
    })
    .where(and(eq(socialPosts.id, id), eq(socialPosts.status, 'posted')))
    .returning({ id: socialPosts.id })
  return result.length > 0
}

/**
 * Move a draft's proposed calendar slot.
 *
 * `scheduledFor` (the date) is always written so legacy readers keep working.
 * `scheduledAt` is the Phase 4 instant (ADR-013 decision 9): pass a Date to
 * set a precise slot, or leave it out to clear one so the row falls back to
 * the date-only rule. A date of null clears both.
 */
export async function rescheduleSocialPost(
  id: number,
  scheduledFor: string | null,
  opts: { scheduledAt?: Date } = {},
): Promise<void> {
  await db
    .update(socialPosts)
    .set({
      scheduledFor,
      scheduledAt: scheduledFor ? (opts.scheduledAt ?? null) : null,
      updatedAt: new Date(),
    })
    .where(eq(socialPosts.id, id))
}

// ── Marketing calendar (read + propose) ─────────────────────────────────────

export async function listCalendar(from?: string, to?: string) {
  const conditions = []
  if (from) conditions.push(gte(marketingCalendar.eventDate, from))
  if (to) conditions.push(lte(marketingCalendar.eventDate, to))
  const q = db.select().from(marketingCalendar)
  return (conditions.length ? q.where(and(...conditions)) : q)
    .orderBy(marketingCalendar.eventDate)
    .limit(200)
}

export async function proposeCalendarEvent(input: {
  eventDate: string
  name: string
  type?: string | undefined   // holiday|promo|campaign
  theme?: string | undefined
  /**
   * Structured campaign payload (ticket #2736): endDate, pillars, formats,
   * product_scope, visualScheme. Until this landed nothing in app/ wrote
   * assets_json, so instagram-campaigns.md was the only authority for a
   * campaign window and posts could not be joined to their campaign without
   * reading markdown.
   */
  assetsJson?: Record<string, unknown> | undefined
}): Promise<number> {
  const [row] = await db
    .insert(marketingCalendar)
    .values({
      eventDate:  input.eventDate,
      name:       input.name,
      type:       input.type ?? 'promo',
      theme:      input.theme ?? null,
      status:     'planned',
      assetsJson: input.assetsJson ?? null,
    })
    .returning({ id: marketingCalendar.id })
  return row!.id
}
