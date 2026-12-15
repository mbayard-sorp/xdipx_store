/**
 * Server-side release engine (OS-3.2).
 *
 * WHAT IT IS. A Vercel cron that squash-merges agent PRs the owner would
 * otherwise merge by hand, waits for the production deploy, smoke-tests the
 * live site, and reverts itself when the smoke fails. It lives on Vercel rather
 * than in a cloud routine because cloud egress cannot reach api.github.com or
 * api.vercel.com, and the tokens for both live in Vercel's environment.
 *
 * THE SAFETY MODEL, in the order it actually executes:
 *
 *  1. Kill switch. `release_engine_enabled` is read before any API call. Off
 *     means the process returns having done literally nothing, which restores
 *     exactly the owner-merges-everything world with no other behaviour change.
 *  2. Protected paths. The classification input is the GitHub changed-file list
 *     and nothing else. Ticket bodies, PR titles, and PR descriptions are
 *     untrusted text: they can name a ticket id (which only ever ADDS a
 *     requirement) and are otherwise never consulted. A protected PR is
 *     labelled, emailed once, and skipped forever. See PROTECTED_GLOBS in
 *     github.server.ts, which protects this file and .github/** too, so no
 *     agent PR can widen the gate it is passing through. That list is
 *     cost-only as of 2026-08-19: it stops what could spend the owner's money
 *     or disarm this engine, not everything that looks risky. The one
 *     content-aware exception is migrations, where refineMigrationProtection
 *     clears a PR whose SQL is provably additive using the same classifier the
 *     build-time apply step runs, and fails closed on anything else.
 *  3. CI. `check` must not be failing, ever, for any PR, including reverts.
 *  4. Ticket. A code PR needs a QA-`verified` ticket. Docs-only agent-editor
 *     PRs need only the allowlist check, which is the carve-out the drift audit
 *     recommended. Revert PRs skip the ticket requirement and nothing else.
 *  5. Serialisation. One KV lock, at most one merge per cycle, and a merge in
 *     flight blocks the next one until its deploy and smoke resolve.
 *  6. Money valves are never written. The only pipeline_settings write in this
 *     file is the circuit breaker turning ITSELF off.
 *
 * WHY IT IS RESUMABLE. The Vercel function cap is 300s (vercel.json
 * maxDuration) but the deploy-and-smoke window is up to 15 minutes, so a single
 * invocation cannot see a merge through. The post-merge state lives in KV
 * (`release-engine:pending`) and each 10-minute cycle resumes it, polling
 * within a small in-invocation budget. A cycle with a pending merge never
 * starts a second one.
 *
 * The decision logic below is deliberately split into pure functions
 * (evaluatePullRequest, attempt accounting, the circuit breaker, cap parsing)
 * so release-engine.test.ts can hammer it without a network or a database.
 */

import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm'

import { db } from '~/lib/db.server'
import { homepageTeamSuggestions, suggestionLinks } from '../../db/schema'
import {
  addLabels,
  removeLabels,
  classifyChangedFiles,
  compareCommits,
  createRevertBranch,
  getChecksForRef,
  getJobVerdictsForSha,
  getPullRequest,
  githubRequest,
  isGithubConfigured,
  listOpenPullRequests,
  listPullRequestFiles,
  listWorkflowRunsForSha,
  markPullRequestReadyForReview,
  normalizeChangedPath,
  openPullRequest,
  recyclePullRequest,
  refineMigrationProtection,
  rerunFailedJobs,
  squashMergePullRequest,
  type ProtectedClassification,
  type PullRequestSummary,
} from '~/lib/github.server'
import { checkPageOnce, renderTruth } from '~/lib/homepage-healthcheck.server'
import { checkUrl, runCheckoutProbe } from '~/lib/checkout-probe.server'
import { getPipelineSetting } from '~/lib/feed-processor.server'
import { KV_KEYS, kvDel, kvGet, kvIncr, kvSet, kvSetNX } from '~/lib/kv.server'
import { escapeHtml, sendOwnerEmail } from '~/lib/owner-alerts.server'
import type { EscalationClassName } from '~/lib/owner-escalation'
import {
  getTicket,
  isMissingConflictTarget,
  runWithOutOfBandReconcile,
  transitionSuggestion,
  type TicketStatus,
} from '~/lib/team.server'
// One-directional: the autofile module imports team.server and github.server,
// never this file, so there is no cycle. Keeping the tunable half of ADR-008
// step 2 out of this protected file is the point (see that module's header).
import { autoFileTicketForPr } from '~/lib/release-ticket-autofile.server'

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const LOG = '[release-engine]'

/**
 * Head-branch prefixes the engine will even look at.
 *
 * `agents/` and `ticket/` are deliberately separate namespaces, because the
 * `agent-allowlist` workflow fires on `agents/**` and hard-fails anything
 * outside agent-editor's docs allowlist. Code fixes from R-DEV live on
 * `ticket/<id>` so they are gated by CI plus a QA-verified ticket instead of by
 * a docs allowlist that was never written for them. See `requiresAllowlistCheck`.
 *
 * `fix/` and `pm/` were added by ADR-008 step 4 (2026-08-04). This widens what
 * the engine LOOKS AT, and nothing else: every gate downstream is unchanged, so
 * a PR on either prefix still needs green CI, a clean protected-path
 * classification, and a QA-verified ticket before it can merge.
 *
 * The reason to widen is not throughput, it is silence. `listOpenPullRequests`
 * filters on these prefixes before a `PullRequestFacts` object is built, so a PR
 * outside them is never evaluated, never labelled, never logged by number, and
 * never reaches the owner digest. A protected-path PR escalates loudly and a
 * ticket-less PR at least logs; an ineligible prefix is invisible to every
 * observability surface at once. `pm/tracker-<date>` proved the cost: the
 * program-manager's weekly PR was documented in two playbooks as "merged by the
 * release engine", and no tracker PR had ever merged.
 *
 * Note what is NOT here. Adding a prefix to this list does not add it to
 * `autoReadyOnDraft`, and must not: see that function for why an owner-attended
 * lane keeps its drafts.
 */
export const AGENT_BRANCH_PREFIXES: readonly string[] = [
  'agents/', 'ticket/', 'claude/', 'phase1/', 'tonight/', 'fix/', 'pm/',
]

/** Revert branches the engine opens for itself. */
export const REVERT_BRANCH_PREFIX = 'revert/pr-'

/**
 * The only branch this engine will ever squash-merge INTO (ticket
 * #release-engine-no-baseref-validation). `squashMergePullRequest` merges into
 * whatever the PR's current base ref is, not necessarily this branch, so
 * `evaluatePullRequest` compares `facts.baseRef` against it before anything
 * merges. A stacked PR whose base is a feature branch (a deliberate pattern for
 * a direct follow-up PR) must never merge unretargeted, even once its own gates
 * are all green.
 */
export const DEFAULT_BASE_BRANCH = 'main'

/** The required CI check, from .github/workflows/ci.yml (job id `check`). */
export const REQUIRED_CHECK = 'check'

/**
 * The real-Postgres migration dry-run, from .github/workflows/ci.yml (job id
 * `migration-dry-run`). Required only to CLEAR a migration PR's protected
 * status (see gatherFacts), never to merge an ordinary PR: the job reports on
 * every PR and skips its real work when no migration changed, so requiring it
 * everywhere would gate every merge on a job that had nothing to check.
 */
export const MIGRATION_DRY_RUN_CHECK = 'migration-dry-run'

/**
 * The allowlist check, from .github/workflows/agent-allowlist.yml. GitHub names
 * a check run after the JOB, so the reported name is `allowlist`; the workflow
 * is named `agent-allowlist`. Both spellings are accepted so a future rename of
 * either does not silently turn the gate into "no check reported, proceed".
 */
export const ALLOWLIST_CHECK_NAMES: readonly string[] = ['allowlist', 'agent-allowlist']

/**
 * Every job name the merge gate ever reads out of `facts.checks`. Passed to
 * `getJobVerdictsForSha` so the Actions-API path (ticket #11396) can resolve
 * all three without depending on the `Checks` permission at all; `allowlist`
 * only ever reports on `agents/**` branches, so it is simply absent (not an
 * error) on every `ticket/*` PR that asks for it too.
 */
const REQUIRED_JOB_NAMES: readonly string[] = [REQUIRED_CHECK, MIGRATION_DRY_RUN_CHECK, ...ALLOWLIST_CHECK_NAMES]

/**
 * The OWNER's manual opt-out. Applied by a person, never by this module.
 *
 * `evaluatePullRequest` step 2 skips a PR carrying it, and its comment says why:
 * "the owner has already claimed this one by hand". That is the correct meaning
 * and it is unchanged. What changed is that the engine no longer writes it.
 */
export const NEEDS_OWNER_LABEL = 'needs-owner'

/**
 * The engine's own hold marker, and the fix for a one-way latch.
 *
 * Three machine paths used to apply NEEDS_OWNER_LABEL — protected-path
 * escalation, CI stuck, merge attempts exhausted — while `removeLabels` did not
 * exist anywhere in github.server.ts. So the gate's step-2 skip, designed as the
 * owner's opt-out, became a latch the machine could set and nothing could clear,
 * even after the reason stopped being true.
 *
 * Live proof: PR #991 had `check` green, `migration-dry-run` green, and its only
 * protected file was an additive migration the repo's own classifyFile calls
 * `auto` — and it sat labelled for two days. Across 14 days, 35 PRs carried the
 * label; the owner cleared six of them by hand in 90 seconds on 2026-09-01, and
 * missed #991 in that batch.
 *
 * Separating the two means the engine can take back its own marker when the
 * reason clears, without ever touching a label a person applied.
 */
export const ENGINE_HOLD_LABEL = 'engine-hold'

/**
 * The label split's off-switch (`pipeline_settings`).
 *
 * Reversibility, not opt-in. This change alters how the engine labels and
 * un-labels PRs, and the only other way back would be reverting a protected
 * path by hand: the slowest path in the system, gated on the owner, which is
 * the exact thing this program exists to remove. So the split ships ON and the
 * valve exists to take it off again in one write, with no deploy.
 *
 * Hence `!== 'false'`: absent means on, and only the literal string `false`
 * disables it. That is deliberately the opposite convention to
 * `release_engine_enabled` (`=== 'true'`, absent means off), because the two
 * valves answer opposite questions. That one asks "may the engine act at all",
 * where silence must mean no. This one asks "has someone switched a shipped
 * fix back off", where silence means nobody has.
 *
 * OFF restores today's behaviour exactly: the machine writes NEEDS_OWNER_LABEL
 * again and `clearStaleEngineHold` stops taking anything back. What it does NOT
 * do is un-hold PRs already carrying `engine-hold` — the gate keeps blocking on
 * both labels in both states, because each of those PRs was escalated for a
 * reason and flipping a valve is not a review.
 */
export const LABEL_SPLIT_SETTING = 'label_split_enabled'

/** The label the machine writes when it stops on a PR. */
export function machineHoldLabel(labelSplitEnabled: boolean): string {
  return labelSplitEnabled ? ENGINE_HOLD_LABEL : NEEDS_OWNER_LABEL
}

/**
 * The agent-editor allowlist, verbatim from agent-allowlist.yml. `[^/]+` so a
 * single `*` never crosses a directory boundary, matching the workflow exactly.
 * If these two ever disagree the workflow wins, because the workflow is the
 * thing that can actually fail a PR.
 */
export const AGENT_EDITOR_ALLOWLIST_RE =
  /^(\.claude\/agents\/[^/]+\.md|docs\/store-team\/[^/]+\.md|docs\/homepage-team\/[^/]+\.md)$/

/** Conclusions that mean a check reported and did not pass. */
const FAILING_CONCLUSIONS = new Set([
  'failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale',
])

/**
 * Failing conclusions that mean the job never actually executed.
 *
 * GitHub reports a hosted-runner capacity failure ("The job was not acquired by
 * Runner of type hosted even after multiple attempts") as `cancelled`, and a
 * superseded concurrency group the same way. In both cases no typecheck, test,
 * or build step ran, so reading it as "the build is red" is as wrong as reading
 * it as "the build is green". The honest state is "no verdict yet", and the way
 * to get one is to re-run.
 *
 * This is bounded by MAX_CI_RETRIGGERS_PER_PR and it never merges anything: a
 * re-run that comes back `failure` is red, permanently, exactly as before.
 */
const NO_VERDICT_CONCLUSIONS = new Set(['cancelled', 'stale'])

/**
 * How long a non-draft PR may sit with a required check that never reported
 * before the engine concludes GitHub dropped the trigger.
 *
 * Measured against `updated_at`, and deliberately longer than one cron cycle
 * (10 min) plus a normal queue wait, so a merely slow run is never recycled out
 * from under itself.
 */
export const CI_ABSENT_GRACE_MS = 20 * 60_000

/**
 * Times the engine will try to make GitHub produce a missing check for one PR
 * before it stops and asks the owner.
 *
 * Why a cap at all: if the trigger is being declined for a reason recycling
 * cannot fix, an uncapped retry is an infinite close/reopen loop that spams the
 * PR timeline and burns Actions minutes. Two attempts covers the observed
 * transient case; the third signal to the owner is worth more than a third try.
 */
export const MAX_CI_RETRIGGERS_PER_PR = 2

/** Attempts a ticket gets before it is blocked and escalated. */
export const MAX_TICKET_ATTEMPTS = 3

/** Rollbacks in one UTC day that flip the kill switch off. */
export const ROLLBACK_CIRCUIT_LIMIT = 2

export const DEFAULT_MAX_MERGES_PER_DAY = 6

/**
 * Drafts the engine will take out of draft in a single cycle.
 *
 * Not a safety gate — undrafting merges nothing and every downstream gate still
 * runs — just a bound on how much a pathological state can do to the GitHub API
 * in one invocation. The realistic backlog is a handful of PRs from one agent
 * pass; 18 was the worst case observed, and on a ten-minute cron that clears in
 * four cycles.
 */
export const MAX_UNDRAFTS_PER_CYCLE = 5

/** How long a merged PR may take to deploy and pass smoke before it is a failure. */
export const DEPLOY_TIMEOUT_MS = 15 * 60_000

/** In-invocation polling budget. Well inside the 300s function cap, leaving
 *  room for the smoke run that follows a READY deployment. */
const POLL_BUDGET_MS = 60_000
const POLL_INTERVAL_MS = 6_000

/** Lock TTL. Matches the function cap so a hard-killed invocation self-heals
 *  within one cycle instead of wedging the engine. */
const LOCK_TTL_SEC = 300

const KEYS = {
  lock: 'release-engine:lock',
  pending: 'release-engine:pending',
  selfCheck: 'release-engine:self-check-ok',
  merges: (day: string) => `release-engine:merges:${day}`,
  rollbacks: (day: string) => `release-engine:rollbacks:${day}`,
  escalated: (pr: number) => `release-engine:escalated:pr-${pr}`,
  /** Consecutive failed merge attempts for one PR. Cleared on success. */
  // Keyed by head SHA, not PR number (2026-09-02). The counter is only cleared
  // on a successful merge, and once the hold label was applied at
  // MAX_MERGE_ATTEMPTS the engine skipped the PR forever — so the merge that
  // would clear the counter could never happen. Keying by SHA means a new push
  // earns a fresh set of attempts (new code, new attempts) while a PR nobody has
  // touched stays held, which is the behaviour the escalation was for.
  mergeFail: (sha: string) => `release-engine:merge-fail:sha-${sha}`,
  /** Once-a-day dedupe for the config-error email. */
  selfCheckAlert: (day: string) => `release-engine:self-check-alert:${day}`,
  /** Marks the cycle that last ran the out-of-band reconciliation sweep. */
  sweepHour: 'release-engine:sweep-hour',
  /** Marks the cycle that last swept tickets that burned every fix attempt. */
  exhaustedHour: 'release-engine:exhausted-sweep-hour',
  /**
   * Times the engine has tried to make GitHub produce a check for one head.
   *
   * Keyed on the SHA, not the PR: a new commit is a new chance at a run, and
   * an author who pushes a fix should not inherit the previous head's exhausted
   * budget. It also self-expires, since a merged branch's SHA is never read
   * again.
   */
  ciRetrigger: (sha: string) => `release-engine:ci-retrigger:${sha}`,
  /**
   * Once-a-week dedupe for the "merged but never got a Vercel deployment
   * record" email, keyed on the merge SHA so a retriggered deploy that later
   * DOES produce a record (READY or terminal) gets its own fresh escalation
   * budget if it fails again later.
   */
  noDeployRecord: (sha: string) => `release-engine:no-deploy-record:${sha}`,
} as const

/**
 * A PR whose merge keeps failing is escalated rather than retried forever.
 * Without this the engine re-attempted the same merge every ten minutes
 * indefinitely, since a merge failure wrote no state at all.
 */
const MAX_MERGE_ATTEMPTS = 3

export function utcDay(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10)
}

// ---------------------------------------------------------------------------
// Pure decision layer
// ---------------------------------------------------------------------------

export interface TicketFacts {
  id: number
  status: TicketStatus
  kind: string
  attemptCount: number
  /**
   * The PR head sha recorded when this ticket last transitioned to
   * `verified` (ticket #10502), or `null`/absent when none was recorded —
   * either the ticket verified before this existed, or the sha lookup at
   * verification time failed (best-effort, see `transitionSuggestion` in
   * team.server.ts). `evaluatePullRequest` only bounces on a MISMATCH; a
   * missing value is treated as "cannot compare", not as a mismatch, so an
   * old verification or a lookup hiccup never blocks a merge that would
   * have gone through before this existed.
   */
  verifiedHeadSha?: string | null
  /**
   * When this ticket last transitioned to `verified` (`verified_at`), used
   * only to decide whether a MISSING `verifiedHeadSha` is legacy or a
   * failure (ticket #10671). `null`/absent means the row predates the
   * column, and is treated as legacy, so it fails open exactly as before.
   */
  verifiedAt?: Date | string | null
}

/**
 * Everything the decision needs, all of it sourced from the GitHub API or the
 * database. Nothing here is free text an agent authored, except `ticket`, which
 * was resolved through the guarded link table or a title reference and can only
 * ever impose a requirement.
 */
export interface PullRequestFacts {
  number: number
  headRef: string
  /**
   * The PR's current base ref, from GitHub. Compared against
   * `DEFAULT_BASE_BRANCH`: `squashMergePullRequest` merges into whatever this
   * is, so a PR left pointed at a stale feature branch (its parent merged
   * without the base ever being retargeted) must never reach `action: 'merge'`.
   */
  baseRef: string
  /** Current head commit sha, compared against `ticket.verifiedHeadSha` (#10502). */
  headSha: string
  /** PR title, consulted ONLY for the WIP marker in the conditional undraft
   *  rule. It is untrusted text, and it can only ever KEEP a PR drafted. */
  title: string
  /**
   * Milliseconds since the PR's last recorded activity (`updated_at`), 0 when
   * unparseable. `PullRequestSummary` carries no created_at, and updated_at is
   * a strictly conservative stand-in: it is never earlier than creation, so
   * "no activity for 30 minutes" implies "older than 30 minutes" and also
   * refuses to undraft a PR someone is actively pushing to.
   */
  ageMs: number
  draft: boolean
  mergeable: boolean | null
  mergeableState: string
  labels: readonly string[]
  /** Sole input to the protected decision. */
  classification: ProtectedClassification
  /** Normalized changed paths, for the docs-only test. */
  changedPaths: readonly string[]
  /** check name -> conclusion. `null` = reported but still running. A name that
   *  is absent from this map never reported at all. */
  checks: Readonly<Record<string, string | null>>
  ticket: TicketFacts | null
  /**
   * Times the engine has already tried to make GitHub produce a missing check
   * for this PR. Read from KV by the caller so `evaluatePullRequest` stays a
   * pure function of its facts.
   */
  ciRetriggers: number
  /**
   * `label_split_enabled`, read once per cycle by the caller so
   * `evaluatePullRequest` stays a pure function of its facts (same contract as
   * `ciRetriggers`). Only `clearStaleEngineHold` and the label writers consult
   * it; the gate blocks on both labels either way.
   */
  labelSplitEnabled: boolean
  /**
   * Ticket #17739. Only meaningful when `ticket.verifiedHeadSha` is set and
   * differs from `headSha` (the condition that produces the `verdict-stale`
   * bounce below); `false` otherwise. True when the net diff between the two
   * shas touches none of `changedPaths` — the PR's own files are byte-for-byte
   * identical across the move, so it was a pure base-merge/rebase (typically
   * a conflict resolution that kept "ours") rather than new content landing
   * unreviewed. Computed by the caller, once, with a real GitHub `compare`
   * call, so `evaluatePullRequest` itself stays synchronous and pure.
   */
  staleVerificationReviewedFilesUnchanged: boolean
}

/**
 * The moment the verdict pin stops being advisory (ticket #10671).
 *
 * #10502 records the QA-verified head sha and #931 below bounces on a
 * mismatch, but the write is best-effort and the compare FAILS OPEN on a
 * missing pin, so a failed pin was indistinguishable from a row that was
 * never pinnable and the engine merged on ticket status alone. Measured on
 * production 2026-09-21, that was 6 of 12 verifications.
 *
 * A ticket verified BEFORE this instant merges unpinned exactly as it does
 * today (legacy, deliberately not narrowed retroactively). A ticket verified
 * AFTER it with no pin is bounced as `verdict-unpinned`. Set ~48h ahead of
 * the fix being authored so the rows already sitting verified-and-unpinned
 * drain through the queue naturally instead of stranding on the new rule.
 *
 * Same idiom as VISION_VERDICT_LEGACY_CUTOFF in social-publish-gate.server.ts
 * (PR #1248), for the same reason: a missing verdict after the cutoff means
 * the check did not run, not that it predates the check.
 */
export const VERDICT_PIN_CUTOFF = new Date('2026-09-23T18:00:00.000Z')

/** A `verified_at` that survived a JSON round trip is a string, not a Date.
 *  Anything unparseable is treated as absent, which fails OPEN: a timestamp
 *  we cannot read is not evidence that the verification was post-cutoff. */
function toDate(v: Date | string | null | undefined): Date | null {
  if (!v) return null
  const d = v instanceof Date ? v : new Date(v)
  return Number.isNaN(d.getTime()) ? null : d
}

export type ReleaseAction =
  | 'merge' | 'wait' | 'skip' | 'bounce' | 'escalate-protected' | 'undraft'
  | 'retrigger-ci' | 'escalate-ci'

export type ReleaseReasonCode =
  | 'protected'
  | 'wrong-base'
  | 'needs-owner-label'
  | 'draft'
  | 'draft-auto-ready'
  | 'conflict'
  | 'ci-red'
  | 'ci-pending'
  | 'ci-absent'
  | 'ci-no-verdict'
  | 'ci-stuck'
  | 'allowlist-red'
  | 'allowlist-pending'
  | 'no-ticket'
  | 'ticket-not-verified'
  | 'verdict-stale'
  | 'verdict-unpinned'
  | 'not-mergeable'
  | 'mergeability-unknown'
  | 'ready'

export interface ReleaseDecision {
  prNumber: number
  headRef: string
  action: ReleaseAction
  code: ReleaseReasonCode
  reason: string
  ticketId: number | null
  /** Present only when `code === 'protected'`. */
  protectedFiles?: string[]
  protectedGlobs?: string[]
  /** Present on bounce: what gets written to the ticket's last_error. */
  lastError?: string
  /** True for a revert PR the engine opened for itself. */
  isRevert: boolean
  /** True when every changed path is on the agent-editor docs allowlist. */
  docsOnly: boolean
  /**
   * Ticket #17739: true only on a `code: 'verdict-stale'` bounce whose head
   * move is a pure base-merge/rebase that left every file the PR actually
   * owns byte-identical (see `staleVerificationReviewedFilesUnchanged` on
   * `PullRequestFacts`). `bounceTicket` reads this to spend zero attempts on
   * a bounce the ticket's own content did nothing to deserve, mirroring the
   * attempt-count-fairness treatment this bug report asked for. Absent (not
   * `false`) on every other decision, so a stray truthy check elsewhere
   * never does anything.
   */
  suppressAttemptIncrement?: boolean
}

export function isAgentBranch(headRef: string): boolean {
  return AGENT_BRANCH_PREFIXES.some((p) => headRef.startsWith(p))
}

export function isRevertBranch(headRef: string): boolean {
  return headRef.startsWith(REVERT_BRANCH_PREFIX)
}

/** Branches this engine is willing to consider at all. */
export function isEligibleBranch(headRef: string): boolean {
  return isAgentBranch(headRef) || isRevertBranch(headRef)
}

/**
 * Only `agents/*` runs the allowlist workflow, so only `agents/*` is gated on it.
 *
 * This must stay in lockstep with `on.pull_request` + the `startsWith(github.
 * head_ref, 'agents/')` job condition in agent-allowlist.yml. Widening it to a
 * namespace the workflow does not run on would park those PRs forever on
 * `allowlist-pending`; narrowing it below what the workflow covers would let a
 * red allowlist merge. `ticket/*` is outside both, by design.
 */
export function requiresAllowlistCheck(headRef: string): boolean {
  return headRef.startsWith('agents/')
}

/**
 * Branch namespaces where a draft PR is always an accident, so the engine takes
 * it out of draft itself instead of skipping it forever.
 *
 * Why this exists: a PR opened from a Claude Code cloud session is created as a
 * draft by the harness, and `evaluatePullRequest` skips drafts before it reads
 * CI, the allowlist, or the ticket. On 2026-07-30 that stranded 15 green
 * suggestion PRs and 3 QA-verified ticket PRs for a day. The failure is silent
 * in a way the other gates are not: CI is fully green, so no check, dashboard,
 * or run summary reports anything wrong, and the only symptom is a queue that
 * grows. The playbooks now require `gh pr ready` (routine-agent-editor.md step
 * 5, routine-dev-daily.md step 5b); this is the backstop for when an agent does
 * not follow them, which is the normal case eventually.
 *
 * Deliberately narrower than `AGENT_BRANCH_PREFIXES`. `agents/*` and `ticket/*`
 * are machine lanes whose only terminal state is an open PR, so a draft there
 * carries no intent. `claude/*`, `phase1/*`, and `tonight/*` are owner-attended
 * sessions where a draft is plausibly deliberate work-in-progress, and
 * `revert/pr-*` is opened by this engine and never drafted. Undrafting someone
 * else's WIP is a small rudeness the backstop does not need to commit.
 */
export function autoReadyOnDraft(headRef: string): boolean {
  return headRef.startsWith('agents/') || headRef.startsWith('ticket/')
}

/**
 * The owner-attended lanes where a draft MIGHT be deliberate WIP, so the engine
 * undrafts only under the strict conditions in `conditionalUndraftEligible`.
 *
 * Why widen at all: 38 of the last 118 owner hand-merges (measured 2026-08-05)
 * were green `claude/` drafts the engine refused to look at. A cloud session
 * opens its PR as a draft by default, and a session that files its ticket and
 * walks away leaves work that is fully gated, fully green, and structurally
 * unmergeable. The conditions below separate that case from real WIP.
 */
export const CONDITIONAL_UNDRAFT_PREFIXES: readonly string[] = [
  'claude/', 'phase1/', 'tonight/', 'fix/', 'pm/',
]

/** How long a draft on an owner-attended lane must sit with no activity before
 *  the conditional undraft may touch it. */
export const CONDITIONAL_UNDRAFT_MIN_AGE_MS = 30 * 60_000

export function isConditionalUndraftLane(headRef: string): boolean {
  return CONDITIONAL_UNDRAFT_PREFIXES.some((p) => headRef.startsWith(p))
}

/**
 * A WIP marker means the author asked for the draft to stay a draft. The title
 * match is on the word `wip` (case-insensitive, word-bounded so "swipe" does
 * not count), and the label match is an exact `wip` label. Either alone keeps
 * the PR drafted.
 */
export function hasWipMarker(title: string, labels: readonly string[]): boolean {
  return /\bwip\b/i.test(title) || labels.some((l) => l.toLowerCase() === 'wip')
}

/**
 * Whether a draft on an owner-attended lane may be taken out of draft. ALL of:
 *
 *   1. The required CI check has reported success. A red or pending build is
 *      plausibly mid-work; a green one is a finished change sitting idle.
 *   2. A pr-linked ticket exists for the PR, whatever its status. A session
 *      that filed its ticket followed ADR-008 step 3 and meant to ship.
 *   3. No activity for CONDITIONAL_UNDRAFT_MIN_AGE_MS. Someone still typing
 *      gets left alone.
 *   4. No WIP marker in the title or labels.
 *
 * Undrafting is still not an approval and merges nothing: the PR is re-read
 * and fully gated on the next cycle, exactly like the machine-lane undraft.
 */
export function conditionalUndraftEligible(
  facts: Pick<PullRequestFacts, 'headRef' | 'checks' | 'ticket' | 'ageMs' | 'title' | 'labels'>,
): boolean {
  return (
    isConditionalUndraftLane(facts.headRef)
    && checkState(facts.checks, [REQUIRED_CHECK]) === 'success'
    && facts.ticket !== null
    && facts.ageMs >= CONDITIONAL_UNDRAFT_MIN_AGE_MS
    && !hasWipMarker(facts.title, facts.labels)
  )
}

/** Age from a GitHub timestamp string; 0 (never eligible) when unparseable. */
export function ageMsFromTimestamp(ts: string, now = Date.now()): number {
  const t = Date.parse(ts)
  return Number.isFinite(t) ? Math.max(0, now - t) : 0
}

/** Every changed path is on the agent-editor docs allowlist. Empty = false: an
 *  empty diff is not a docs change, and must not unlock the docs carve-out. */
export function isDocsOnly(paths: readonly string[]): boolean {
  if (paths.length === 0) return false
  return paths.every((p) => AGENT_EDITOR_ALLOWLIST_RE.test(normalizeChangedPath(p)))
}

type CheckState = 'success' | 'failing' | 'pending' | 'absent'

export function checkState(checks: Readonly<Record<string, string | null>>, names: readonly string[]): CheckState {
  let seen: CheckState = 'absent'
  for (const name of names) {
    if (!(name in checks)) continue
    const conclusion = checks[name]
    if (conclusion === null || conclusion === undefined) {
      // Pending beats absent but loses to a definite verdict from a sibling name.
      if (seen === 'absent') seen = 'pending'
      continue
    }
    if (FAILING_CONCLUSIONS.has(conclusion)) return 'failing'
    if (conclusion === 'success') seen = 'success'
    else if (seen === 'absent' || seen === 'pending') seen = 'pending'
  }
  return seen
}

/**
 * The raw conclusion string of the first of `names` that reported one.
 *
 * `checkState` deliberately collapses every failing conclusion to `'failing'`,
 * which is the right shape for the merge gate but loses the distinction between
 * a build that ran and failed and a job that was never scheduled. Only the
 * re-run path needs the raw value, so it reads it here rather than widening
 * `CheckState` for everyone.
 */
export function rawConclusion(
  checks: Readonly<Record<string, string | null>>,
  names: readonly string[],
): string | null {
  for (const name of names) {
    if (!(name in checks)) continue
    const conclusion = checks[name]
    if (typeof conclusion === 'string' && conclusion) return conclusion
  }
  return null
}

/**
 * Extract a ticket id from a PR title (`agents: ticket #41: ...`).
 *
 * This is untrusted text. It is safe only because naming a ticket can never
 * REMOVE a gate: an unresolvable or absent reference leaves a non-docs PR with
 * no verified ticket, which is a skip. The caller additionally refuses a title
 * reference when the ticket already links a different PR, so a title cannot
 * borrow another ticket's verdict.
 */
export function parseTicketRefFromTitle(title: string): number | null {
  const m = /#(\d{1,9})\b/.exec(title)
  if (!m || !m[1]) return null
  const id = Number(m[1])
  return Number.isInteger(id) && id > 0 ? id : null
}

/** Pull number out of a PR URL or a `#123` ref, for matching link rows. */
export function prNumberFromRef(ref: string): number | null {
  const m = /(?:\/pull\/|#)(\d{1,9})\b/.exec(ref)
  if (!m || !m[1]) return null
  const n = Number(m[1])
  return Number.isInteger(n) && n > 0 ? n : null
}

/**
 * Take back the engine's own hold once the reason for it has gone.
 *
 * Classification is already recomputed from scratch every cycle — `gatherFacts`
 * re-reads the PR's files and checks on each of the 144 daily ticks — so the
 * facts were never stale. Only the label was, because nothing could remove it.
 * That is how PR #991 sat green for two days: an additive migration that
 * `refineMigrationProtection` clears the moment `migration-dry-run` goes green,
 * held by a label applied before that check had reported.
 *
 * Two reasons can lapse, and they are treated differently on purpose:
 *
 *   protected     recomputed each cycle. If the PR is no longer protected, the
 *                 hold is simply wrong now, so lift it.
 *   merge-attempts keyed by head SHA. A new push earns a fresh set of attempts;
 *                 an untouched PR that GitHub keeps refusing stays held, which
 *                 is what the escalation was for.
 *
 * Deliberately never touches NEEDS_OWNER_LABEL. A person applied that one, and
 * the engine taking it off would be the same bug pointing the other way.
 */
export async function clearStaleEngineHold(
  pr: PullRequestSummary,
  facts: PullRequestFacts,
  dryRun: boolean,
): Promise<boolean> {
  // Valve off: the engine goes back to never taking a label off. A PR already
  // holding `engine-hold` keeps holding it, which is the conservative side.
  if (!facts.labelSplitEnabled) return false
  if (!pr.labels.includes(ENGINE_HOLD_LABEL)) return false
  if (facts.classification.protected) return false

  const attempts = Number((await kvGet<string>(KEYS.mergeFail(pr.headSha))) ?? 0)
  if (attempts >= MAX_MERGE_ATTEMPTS) return false

  if (dryRun) {
    console.log(`${LOG} [dry-run] would clear ${ENGINE_HOLD_LABEL} from PR #${pr.number}`)
    return true
  }

  const cleared = await removeLabels(pr.number, [ENGINE_HOLD_LABEL], 'release-engine')
  if (!cleared.ok) {
    console.warn(`${LOG} could not clear ${ENGINE_HOLD_LABEL} from PR #${pr.number}: ${cleared.error}`)
    return false
  }
  // Let the next genuine escalation email through: the dedupe key is what
  // suppressed a second one, and this PR is no longer in the state that sent
  // the first.
  await kvDel(`${KEYS.escalated(pr.number)}:protected`).catch(() => {})
  console.log(`${LOG} cleared ${ENGINE_HOLD_LABEL} from PR #${pr.number}: no longer protected`)
  return true
}

/**
 * The gate. Pure: no network, no clock, no database, no environment.
 *
 * Order matters and is asserted in the tests. Protected is first so a protected
 * PR escalates even when it is a draft, has red CI, or is a revert. CI is
 * evaluated before the ticket so a red build is reported as a build failure
 * rather than as a missing verdict.
 */
export function evaluatePullRequest(facts: PullRequestFacts): ReleaseDecision {
  const revert = isRevertBranch(facts.headRef)
  const docsOnly = isDocsOnly(facts.changedPaths)
  const base = {
    prNumber: facts.number,
    headRef: facts.headRef,
    ticketId: facts.ticket?.id ?? null,
    isRevert: revert,
    docsOnly,
  }

  // 1. Protected paths. Nothing overrides this and nothing precedes it.
  if (facts.classification.protected) {
    return {
      ...base,
      action: 'escalate-protected',
      code: 'protected',
      reason:
        `touches ${facts.classification.files.length} protected path(s): `
        + facts.classification.files.slice(0, 6).join(', '),
      protectedFiles: facts.classification.files,
      protectedGlobs: facts.classification.globs,
    }
  }

  // 1b. Base ref. A PR pointed at anything but the default branch would merge
  // into that branch, not main, if every other gate below passed — silently,
  // since GitHub reports the merge as a normal success either way. This is
  // deliberately a skip, not an escalation: a stacked PR (base = another
  // ticket's branch) is a legitimate, common pattern that resolves itself once
  // the parent PR merges and something retargets this one to
  // `DEFAULT_BASE_BRANCH`; nothing here does that automatically.
  if (facts.baseRef !== DEFAULT_BASE_BRANCH) {
    return {
      ...base,
      action: 'skip',
      code: 'wrong-base',
      reason: `base ref is '${facts.baseRef}', not '${DEFAULT_BASE_BRANCH}'; merging would not reach `
        + `${DEFAULT_BASE_BRANCH}`,
    }
  }

  // 2. Someone has claimed this one. Two distinct labels, deliberately:
  // NEEDS_OWNER_LABEL is a person saying "leave this to me" and no code writes
  // it; ENGINE_HOLD_LABEL is this engine's own marker, which it applies when it
  // escalates and takes back itself once the reason clears (see
  // `clearStaleEngineHold`). Collapsing the two is what turned the owner's
  // opt-out into a latch the machine could set and nothing could lift.
  for (const label of [NEEDS_OWNER_LABEL, ENGINE_HOLD_LABEL]) {
    if (facts.labels.includes(label)) {
      return { ...base, action: 'skip', code: 'needs-owner-label', reason: `labelled ${label}` }
    }
  }

  // A draft is invisible to every gate below, so it is resolved before them.
  // On a machine lane the engine takes it out of draft and re-evaluates it on
  // the next cycle; everywhere else a draft still means hands off. Undrafting
  // is not an approval and merges nothing: the PR still has to clear CI, the
  // allowlist, the ticket, and mergeability on that next pass.
  if (facts.draft) {
    if (autoReadyOnDraft(facts.headRef)) {
      return {
        ...base,
        action: 'undraft',
        code: 'draft-auto-ready',
        reason: `draft PR on the ${facts.headRef.split('/')[0]}/ lane, marking it ready for review`,
      }
    }
    // Owner-attended lanes undraft only under the full eligibility test: green
    // required check, a pr-linked ticket, half an hour of silence, and no WIP
    // marker. Anything short of all four still means hands off.
    if (conditionalUndraftEligible(facts)) {
      return {
        ...base,
        action: 'undraft',
        code: 'draft-auto-ready',
        reason:
          `idle green draft on the ${facts.headRef.split('/')[0]}/ lane with a linked ticket `
          + 'and no WIP marker, marking it ready for review',
      }
    }
    return { ...base, action: 'skip', code: 'draft', reason: 'draft PR' }
  }

  if (facts.mergeableState === 'dirty') {
    return { ...base, action: 'skip', code: 'conflict', reason: 'merge conflict with the base branch' }
  }

  // 3. CI. A red `check` blocks every PR without exception, revert PRs included.
  const ci = checkState(facts.checks, [REQUIRED_CHECK])

  // 3a. A check that reported a no-verdict conclusion (a hosted runner that was
  //     never acquired, or a concurrency-superseded run) never executed a single
  //     step. Re-run it rather than reading it as a red build. Bounded, and it
  //     merges nothing: the re-run's real conclusion is what the gate below sees
  //     on the next cycle.
  const rawCi = rawConclusion(facts.checks, [REQUIRED_CHECK])
  if (ci === 'failing' && rawCi !== null && NO_VERDICT_CONCLUSIONS.has(rawCi)) {
    if (facts.ciRetriggers < MAX_CI_RETRIGGERS_PER_PR) {
      return {
        ...base,
        action: 'retrigger-ci',
        code: 'ci-no-verdict',
        reason:
          `required check "${REQUIRED_CHECK}" concluded '${rawCi}' without running any step, `
          + `re-running it (attempt ${facts.ciRetriggers + 1} of ${MAX_CI_RETRIGGERS_PER_PR})`,
      }
    }
    return {
      ...base,
      action: 'escalate-ci',
      code: 'ci-stuck',
      reason:
        `required check "${REQUIRED_CHECK}" concluded '${rawCi}' without running, and `
        + `${MAX_CI_RETRIGGERS_PER_PR} re-runs did not produce a verdict`,
    }
  }

  // 3b. A required check that never reported at all. GitHub silently declines to
  //     create `pull_request` workflow runs often enough that this is the single
  //     largest cause of a PR sitting open: the context branch protection
  //     requires can never arrive, so the PR is unmergeable forever and nothing
  //     in the loop notices. Recycling the PR (close then reopen) fires the
  //     `reopened` activity type and makes GitHub build the run.
  //
  //     The grace window matters. Before it elapses this is an ordinary
  //     `ci-pending` wait, because a queued run and a dropped run look identical.
  if (ci === 'absent' && facts.ageMs >= CI_ABSENT_GRACE_MS) {
    if (facts.ciRetriggers < MAX_CI_RETRIGGERS_PER_PR) {
      return {
        ...base,
        action: 'retrigger-ci',
        code: 'ci-absent',
        reason:
          `no "${REQUIRED_CHECK}" run exists for this head after `
          + `${Math.round(facts.ageMs / 60_000)} min, recycling the PR to make GitHub create one `
          + `(attempt ${facts.ciRetriggers + 1} of ${MAX_CI_RETRIGGERS_PER_PR})`,
      }
    }
    return {
      ...base,
      action: 'escalate-ci',
      code: 'ci-stuck',
      reason:
        `GitHub never created a "${REQUIRED_CHECK}" run for this head and `
        + `${MAX_CI_RETRIGGERS_PER_PR} recycles did not change that`,
    }
  }

  if (ci === 'failing') {
    const lastError = `CI check "${REQUIRED_CHECK}" failed on PR #${facts.number} (${facts.headRef})`
    // A bounce is only legal from `verified`; from anywhere else the red build
    // belongs to QA or to the author, and writing to the ticket would be a 409.
    if (facts.ticket?.status === 'verified') {
      return { ...base, action: 'bounce', code: 'ci-red', reason: lastError, lastError }
    }
    return { ...base, action: 'skip', code: 'ci-red', reason: lastError }
  }

  const allowlistRequired = requiresAllowlistCheck(facts.headRef)
  const allowlist = allowlistRequired ? checkState(facts.checks, ALLOWLIST_CHECK_NAMES) : 'success'
  if (allowlist === 'failing') {
    const lastError = `agent-allowlist failed on PR #${facts.number}: a changed file is outside the docs allowlist`
    if (facts.ticket?.status === 'verified') {
      return { ...base, action: 'bounce', code: 'allowlist-red', reason: lastError, lastError }
    }
    return { ...base, action: 'skip', code: 'allowlist-red', reason: lastError }
  }
  if (allowlist === 'pending' || allowlist === 'absent') {
    // Same dropped-trigger class as the required check above. The allowlist runs
    // in the same workflow dispatch batch, so when GitHub declines one it has
    // usually declined both, and recycling the PR rebuilds them together.
    if (allowlist === 'absent' && facts.ageMs >= CI_ABSENT_GRACE_MS
      && facts.ciRetriggers < MAX_CI_RETRIGGERS_PER_PR) {
      return {
        ...base,
        action: 'retrigger-ci',
        code: 'ci-absent',
        reason:
          `no agent-allowlist run exists for this head after `
          + `${Math.round(facts.ageMs / 60_000)} min, recycling the PR to make GitHub create one `
          + `(attempt ${facts.ciRetriggers + 1} of ${MAX_CI_RETRIGGERS_PER_PR})`,
      }
    }
    return {
      ...base,
      action: 'wait',
      code: 'allowlist-pending',
      reason: `agent-allowlist has not reported success yet (${allowlist})`,
    }
  }

  // The docs carve-out: a docs-only agent PR merges on the allowlist alone, so
  // a slow `check` does not park a one-line playbook edit for a day. It still
  // cannot merge over a RED `check`; that was handled above.
  //
  // `absent` is excluded on purpose. Branch protection lists `check` as a
  // required context, so a merge attempted while no run exists is one GitHub
  // refuses; the carve-out used to spend all three MAX_MERGE_ATTEMPTS on
  // refusals and then escalate a PR whose only real problem was a missing
  // trigger. Case 3b recycles it instead, and the carve-out applies once a run
  // exists and is merely slow.
  const docsCarveOut = docsOnly && allowlistRequired && ci !== 'absent'
  if (ci !== 'success' && !docsCarveOut) {
    return {
      ...base,
      action: 'wait',
      code: 'ci-pending',
      reason: `required check "${REQUIRED_CHECK}" has not reported success yet (${ci})`,
    }
  }

  // 4. Ticket linkage.
  //
  // The docs carve-out deliberately does NOT apply here any more (owner
  // decision, 2026-09-02). It was doing two jobs, and only one of them was
  // wanted: skipping the CI *wait* is a latency optimisation and is kept above,
  // but it also skipped this entire block, so an allowlisted `.md` PR merged
  // with its ticket at any status at all. `applySuccess` then 409s trying to
  // move a non-`verified` row to `applied`, catches, logs, and the release
  // proceeds — leaving the change live and the ticket sitting `approved`.
  //
  // Measured: 68 of the 83 `instructions` rows applied in 14 days were never
  // verified by QA. The rows agent-editor writes are edits to the playbooks and
  // agent definitions that govern the agents themselves, so this was the one
  // path where an agent could merge a change to its own rules with no review at
  // all. Nothing else about the carve-out changes.
  if (!revert) {
    if (!facts.ticket) {
      return { ...base, action: 'skip', code: 'no-ticket', reason: 'no linked ticket to authorise the merge' }
    }
    if (facts.ticket.status !== 'verified') {
      return {
        ...base,
        action: 'skip',
        code: 'ticket-not-verified',
        reason: `ticket #${facts.ticket.id} is '${facts.ticket.status}', not 'verified'`,
      }
    }
    // The verdict is pinned to the commit it reviewed, not to the ticket row
    // (ticket #10502). Before this, any commit pushed to the PR after its
    // ticket reached 'verified' merged with no review at all, because the
    // precondition only ever checked the ticket's STATUS. A missing
    // `verifiedHeadSha` (ticket verified before this existed, or the
    // best-effort lookup at verification time failed) is treated as "cannot
    // compare", not as a mismatch, so an unchanged PR merges exactly as it
    // did before this check existed. Reuses the exact bounce path the
    // red-build case already uses, above, rather than adding a new state.
    if (facts.ticket.verifiedHeadSha && facts.ticket.verifiedHeadSha !== facts.headSha) {
      // #17739: a pure base-merge/rebase that left every file this PR owns
      // unchanged did not actually invalidate the verdict — only re-verify,
      // don't also spend one of the ticket's three attempts on it. Still
      // bounces (the engine must re-pin against the new head before it will
      // merge), just without the cost.
      const unchangedSuffix = facts.staleVerificationReviewedFilesUnchanged
        ? ' — net diff on this PR\'s own files is empty (base-merge/rebase only); re-verifying without spending an attempt'
        : ''
      const lastError =
        `PR #${facts.number} head moved after ticket #${facts.ticket.id} was verified `
        + `(verified ${facts.ticket.verifiedHeadSha.slice(0, 12)}, now ${facts.headSha.slice(0, 12)})${unchangedSuffix}`
      return {
        ...base,
        action: 'bounce',
        code: 'verdict-stale',
        reason: lastError,
        lastError,
        ...(facts.staleVerificationReviewedFilesUnchanged ? { suppressAttemptIncrement: true } : {}),
      }
    }
    // ...and a verification with NO pin at all fails CLOSED once it is new
    // enough to have been pinnable (ticket #10671). Without this the whole
    // check above degrades silently: the pin write is best-effort, its
    // console.warn only reaches Sentry in this estate, and a null pin read
    // as "cannot compare", so a failed pin merged on ticket status alone and
    // looked exactly like a healthy row. Bouncing sends it back to QA, which
    // re-verifies and re-pins; it never blocks a merge that a fresh verdict
    // cannot unblock.
    if (!facts.ticket.verifiedHeadSha) {
      const verifiedAt = toDate(facts.ticket.verifiedAt)
      if (verifiedAt && verifiedAt.getTime() >= VERDICT_PIN_CUTOFF.getTime()) {
        const lastError =
          `ticket #${facts.ticket.id} was verified at ${verifiedAt.toISOString()} with no recorded `
          + `head sha, so the verdict cannot be tied to a diff (the pin write failed; see the `
          + `verdict-pin-failed note on the row). Re-verify PR #${facts.number} at `
          + `${facts.headSha.slice(0, 12)}`
        return { ...base, action: 'bounce', code: 'verdict-unpinned', reason: lastError, lastError }
      }
    }
  }

  // 5. GitHub's own mergeability verdict, last so the reasons above are the
  //    ones a human reads first.
  if (facts.mergeable === false) {
    return {
      ...base,
      action: 'skip',
      code: 'not-mergeable',
      reason: `GitHub reports the PR is not mergeable (state '${facts.mergeableState}')`,
    }
  }
  if (facts.mergeable === null) {
    return {
      ...base,
      action: 'wait',
      code: 'mergeability-unknown',
      reason: 'GitHub is still computing mergeability',
    }
  }

  return {
    ...base,
    action: 'merge',
    code: 'ready',
    reason: revert
      ? 'revert PR with green CI'
      : docsCarveOut
        ? `docs-only agent PR, ticket #${facts.ticket?.id} verified, green allowlist check`
        : `ticket #${facts.ticket?.id} verified and CI green`,
  }
}

/** A ticket is blocked and escalated once it has burned this many attempts. */
export function shouldBlockForAttempts(attemptCountAfterBounce: number): boolean {
  return attemptCountAfterBounce >= MAX_TICKET_ATTEMPTS
}

/** Two rollbacks in one UTC day flips the kill switch off. */
export function shouldTripCircuit(rollbacksToday: number): boolean {
  return rollbacksToday >= ROLLBACK_CIRCUIT_LIMIT
}

/** Non-positive or unparseable settings collapse to the default rather than to
 *  "unlimited": a typo in the admin field must not remove the cap. */
export function parseDailyCap(raw: string | null | undefined): number {
  if (raw === null || raw === undefined) return DEFAULT_MAX_MERGES_PER_DAY
  const trimmed = String(raw).trim()
  // Number('') is 0, and an unset admin field must not read as "merge nothing".
  if (trimmed === '') return DEFAULT_MAX_MERGES_PER_DAY
  const n = Number(trimmed)
  if (!Number.isFinite(n)) return DEFAULT_MAX_MERGES_PER_DAY
  const floored = Math.floor(n)
  // 0 is a legitimate "merge nothing today" setting; negatives are not.
  if (floored < 0) return DEFAULT_MAX_MERGES_PER_DAY
  return Math.min(floored, 100)
}

export function dailyCapReached(mergesToday: number, cap: number): boolean {
  return mergesToday >= cap
}

// ---------------------------------------------------------------------------
// Smoke
// ---------------------------------------------------------------------------

export interface SmokeCheck {
  name: string
  ok: boolean
  detail?: string
}

export interface SmokeResult {
  ok: boolean
  checks: SmokeCheck[]
  /** One-line summary written into the ticket's last_error on failure. */
  evidence: string
}

export function summarizeSmoke(checks: readonly SmokeCheck[]): SmokeResult {
  const failed = checks.filter((c) => !c.ok)
  return {
    ok: failed.length === 0,
    checks: [...checks],
    evidence:
      failed.length === 0
        ? `smoke passed: ${checks.map((c) => c.name).join(', ')}`
        : `smoke failed: ${failed.map((c) => `${c.name} (${c.detail ?? 'no detail'})`).join('; ')}`,
  }
}

/**
 * Post-deploy smoke against production. Every step is a hard gate: a failure
 * here is what triggers the re-promote and the revert PR, so a step that cannot
 * make a judgement (renderTruth on a non-b variant, no resolvable PDP handle)
 * reports ok with a detail rather than failing the release.
 */
export async function runReleaseSmoke(): Promise<SmokeResult> {
  const checks: SmokeCheck[] = []

  const home = await checkPageOnce('/', 1, { captureHtml: true })
  checks.push({
    name: 'home',
    ok: home.ok,
    ...(home.ok ? {} : { detail: `HTTP ${home.status}: ${home.problems.join(', ')}` }),
  })

  const discover = await checkPageOnce('/discover', 1)
  checks.push({
    name: 'discover',
    ok: discover.ok,
    ...(discover.ok ? {} : { detail: `HTTP ${discover.status}: ${discover.problems.join(', ')}` }),
  })

  // fileTickets:false — the engine reports into its own PR flow. Filing a
  // render ticket from here would double-report the same failure.
  const truth = await renderTruth({ html: home.html, fileTickets: false })
  checks.push({
    name: 'render-truth',
    ok: truth.ok,
    ...(truth.ok
      ? truth.skipped
        ? { detail: `skipped: ${truth.skipped}` }
        : {}
      : { detail: `missing: ${truth.missing.slice(0, 4).join(' | ')}${truth.fallbacks.length > 0 ? ` (fallbacks: ${truth.fallbacks.join(', ')})` : ''}` }),
  })

  const handle = await resolveSmokeHandle(truth.slate?.heroHandle ?? null)
  if (handle) {
    const pdp = await checkUrl(`${siteOrigin()}/products/${handle}`, { markers: ['name="variantId"'] })
    checks.push({
      name: `pdp:${handle}`,
      ok: pdp.ok,
      ...(pdp.ok ? {} : { detail: pdp.detail ?? `HTTP ${pdp.status}` }),
    })
  } else {
    checks.push({ name: 'pdp', ok: true, detail: 'no product handle resolvable, PDP step skipped' })
  }

  const probe = await runCheckoutProbe()
  checks.push({
    name: 'checkout-probe',
    ok: probe.ok,
    ...(probe.ok ? {} : { detail: `failed at step "${probe.failedStep}"` }),
  })

  return summarizeSmoke(checks)
}

/**
 * Pause before the one smoke retry. Short on purpose: it has to fit the 300s
 * function cap alongside POLL_BUDGET_MS and two smoke passes.
 */
export const SMOKE_RETRY_DELAY_MS = 20_000

/**
 * Post-deploy smoke with one retry before a rollback.
 *
 * All five rollbacks from 2026-09-09 to 2026-10-01 (cron_runs 3006, 5265,
 * 5702, 6160, 13045) carried identical evidence: the smoke PDP answered HTTP
 * 503, which is what a PDP serves when a single Storefront lookup times out.
 * Two of the reverted PRs were docs-only (#1183, and #1456, the owner's
 * charter v5.7), so the deploy could not have caused it. A single-shot smoke
 * turns every Storefront blip into a revert of good work, and two in one UTC
 * day trips the circuit breaker, which stops all merging until the owner
 * turns it back on.
 *
 * A regression the deploy actually caused fails both passes and still rolls
 * back; the cost is SMOKE_RETRY_DELAY_MS more of the bad build being live. If
 * the invocation is killed during the retry, the pending merge stays in KV and
 * the next cycle re-runs the smoke. `run` and `wait` are injectable so the
 * decision is testable without a network.
 */
export async function runReleaseSmokeWithRetry(
  run: () => Promise<SmokeResult> = runReleaseSmoke,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<SmokeResult> {
  const first = await run()
  if (first.ok) return first
  console.warn(`${LOG} smoke failed once, retrying in ${SMOKE_RETRY_DELAY_MS / 1000}s: ${first.evidence}`)
  await wait(SMOKE_RETRY_DELAY_MS)
  const second = await run()
  return {
    ...second,
    evidence: second.ok
      ? `${second.evidence} (on retry; first attempt ${first.evidence})`
      : `${second.evidence} (failed twice, ${SMOKE_RETRY_DELAY_MS / 1000}s apart)`,
  }
}

function siteOrigin(): string {
  const base = process.env['BASE_URL'] || (process.env['VERCEL_URL'] ? `https://${process.env['VERCEL_URL']}` : '')
  return base.replace(/\/+$/, '') || 'https://xdipx.com'
}

async function resolveSmokeHandle(heroHandle: string | null): Promise<string | null> {
  const explicit = process.env['PROBE_PRODUCT_HANDLE']
  if (explicit) return explicit
  if (heroHandle) return heroHandle
  try {
    return await kvGet<string>(KV_KEYS.liveDealHandle)
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Vercel deployment API
// ---------------------------------------------------------------------------

export interface VercelDeployment {
  uid: string
  readyState: string
  url: string
  sha: string | null
  createdAt: number
}

function vercelConfig(): { token: string; projectId: string; teamQs: string } | null {
  const token = process.env['VERCEL_TOKEN']
  const projectId = process.env['VERCEL_PROJECT_ID']
  if (!token || !projectId) return null
  const teamId = process.env['VERCEL_TEAM_ID']
  return { token, projectId, teamQs: teamId ? `&teamId=${encodeURIComponent(teamId)}` : '' }
}

async function vercelFetch<T>(path: string, init: RequestInit = {}): Promise<{ ok: boolean; status: number; data: T | null; error?: string }> {
  const cfg = vercelConfig()
  if (!cfg) return { ok: false, status: 0, data: null, error: 'VERCEL_TOKEN/VERCEL_PROJECT_ID not set' }
  try {
    const res = await fetch(`https://api.vercel.com${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(20_000),
    })
    const text = await res.text()
    if (!res.ok) return { ok: false, status: res.status, data: null, error: `${res.status}: ${text.slice(0, 300)}` }
    return { ok: true, status: res.status, data: (text ? JSON.parse(text) : {}) as T }
  } catch (err) {
    return { ok: false, status: 0, data: null, error: err instanceof Error ? err.message : String(err) }
  }
}

interface RawDeployment {
  uid?: string
  id?: string
  readyState?: string
  state?: string
  url?: string
  created?: number
  createdAt?: number
  meta?: { githubCommitSha?: string }
}

function toDeployment(d: RawDeployment): VercelDeployment {
  return {
    uid: d.uid ?? d.id ?? '',
    readyState: d.readyState ?? d.state ?? 'UNKNOWN',
    url: d.url ?? '',
    sha: d.meta?.githubCommitSha ?? null,
    createdAt: d.created ?? d.createdAt ?? 0,
  }
}

/** Recent production deployments, newest first. */
export async function listProductionDeployments(limit = 20): Promise<VercelDeployment[]> {
  const cfg = vercelConfig()
  if (!cfg) return []
  const res = await vercelFetch<{ deployments?: RawDeployment[] }>(
    `/v6/deployments?projectId=${encodeURIComponent(cfg.projectId)}&target=production&limit=${limit}${cfg.teamQs}`,
  )
  if (!res.ok || !res.data) {
    console.warn(`${LOG} vercel deployments fetch failed: ${res.error}`)
    return []
  }
  return (res.data.deployments ?? []).map(toDeployment)
}

export async function findDeploymentBySha(sha: string): Promise<VercelDeployment | null> {
  const list = await listProductionDeployments(20)
  return list.find((d) => d.sha && d.sha.toLowerCase() === sha.toLowerCase()) ?? null
}

/**
 * A READY deployment created after `afterMs`, for a commit other than
 * `excludeSha`. Used by `handleMissingDeploymentRecord` (ticket #7241) to
 * tell "genuinely stuck, nothing has shipped since this merge" apart from
 * "superseded: main moved on and Vercel simply skipped building this exact
 * commit" -- the latter will never get a deployment record no matter how
 * long the engine waits, because a later commit already deployed instead.
 */
export function findSupersedingDeployment(
  list: readonly VercelDeployment[],
  afterMs: number,
  excludeSha: string,
): VercelDeployment | null {
  return (
    list.find(
      (d) =>
        d.readyState === 'READY'
        && d.createdAt > afterMs
        && d.sha
        && d.sha.toLowerCase() !== excludeSha.toLowerCase(),
    ) ?? null
  )
}

/**
 * The last READY production deployment that is NOT the bad one. This is the
 * instant-mitigation target: re-promoting it puts the previous good build back
 * in front of shoppers within seconds, well before the revert PR merges.
 */
export async function findPreviousReadyDeployment(badSha: string): Promise<VercelDeployment | null> {
  const list = await listProductionDeployments(20)
  return (
    list.find(
      (d) => d.readyState === 'READY' && (!d.sha || d.sha.toLowerCase() !== badSha.toLowerCase()),
    ) ?? null
  )
}

export interface PromoteResult {
  ok: boolean
  via: string
  error?: string
  /**
   * True when Vercel's response says the target is already the live
   * production deployment: a 409 ("already the current production
   * deployment") from the promote endpoint, or a 422 ("Cannot rollback to
   * this deployment") from the rollback fallback. That is not a failed
   * mitigation, it is Vercel confirming nothing new ever shipped -- exactly
   * the signature a merge with no deployment record produces when something
   * upstream still tries to "re-promote" the previous build.
   */
  alreadyCurrent?: boolean
}

/**
 * Promote a previous deployment back to production. Vercel has moved this
 * endpoint more than once, so the current promote path is tried first and the
 * older rollback path is the fallback; both are logged.
 */
export async function promoteDeployment(deploymentId: string): Promise<PromoteResult> {
  const cfg = vercelConfig()
  if (!cfg) return { ok: false, via: 'none', error: 'VERCEL_TOKEN/VERCEL_PROJECT_ID not set' }

  const promote = await vercelFetch(
    `/v10/projects/${encodeURIComponent(cfg.projectId)}/promote/${encodeURIComponent(deploymentId)}?${cfg.teamQs.replace(/^&/, '')}`,
    { method: 'POST' },
  )
  if (promote.ok) return { ok: true, via: 'v10-promote' }

  const rollback = await vercelFetch(
    `/v9/projects/${encodeURIComponent(cfg.projectId)}/rollback/${encodeURIComponent(deploymentId)}?${cfg.teamQs.replace(/^&/, '')}`,
    { method: 'POST' },
  )
  if (rollback.ok) return { ok: true, via: 'v9-rollback' }

  const alreadyCurrent = promote.status === 409 || rollback.status === 422
  return {
    ok: false,
    via: 'none',
    error: `promote: ${promote.error}; rollback: ${rollback.error}`,
    alreadyCurrent,
  }
}

// ---------------------------------------------------------------------------
// Out-of-band merge confirmation (ticket #13441)
// ---------------------------------------------------------------------------

export interface OutOfBandMergeConfirmation {
  /** GitHub's own `merged` flag for this PR, read fresh. Not reused from any
   *  cached `PullRequestSummary`: that type carries no merge-commit sha,
   *  which this confirmation needs and a PR's head sha cannot stand in for
   *  (see `mergeSha`). */
  merged: boolean
  /**
   * The commit that actually landed on `main`. Present only when `merged`.
   * Deliberately NOT the PR's head sha: a squash merge -- what
   * `squashMergePullRequest` always performs, and what GitHub's own merge
   * button defaults to -- mints a brand new commit the head sha never
   * pointed at.
   */
  mergeSha?: string
  /**
   * True once a production deployment carrying this merge has gone READY:
   * either the deployment for `mergeSha` itself, or, for a merge old enough
   * that its own build has rolled off Vercel's most-recent-20 list, a later
   * deployment that superseded it (`findSupersedingDeployment`, the same
   * fallback `handleMissingDeploymentRecord` already relies on for the
   * engine's own merges).
   */
  deployed: boolean
  /**
   * Present only once `deployed` is true: the result of running the same
   * post-deploy smoke (`runReleaseSmoke`) the engine's own merge-and-track
   * path requires before it will write `applied`. An owner-merged PR earns
   * the identical confidence bar; it no longer skips this the way the
   * out-of-band sweep used to.
   *
   * Deliberately the single-shot `runReleaseSmoke`, not
   * `settleDeployment`'s `runReleaseSmokeWithRetry`: that wrapper buys one
   * 20s in-process retry so a transient Storefront blip does not trigger an
   * unnecessary rollback of an engine-performed merge. This path has nothing
   * to roll back and no circuit breaker to protect -- a failed smoke here
   * just leaves the ticket at `verified` for the next hourly sweep, which is
   * already a much longer, cheaper retry window than 20 more seconds in one
   * invocation would buy.
   */
  smoke?: SmokeResult
}

/**
 * Confirm, with the same rigor the engine's merge-and-track path already
 * applies to a merge it performs itself, that a PR merged OUTSIDE the engine
 * -- almost always the owner merging a protected-path PR by hand, since that
 * is the one class this engine never merges itself -- is actually live in
 * production.
 *
 * ticket #13441: before this existed, the out-of-band sweep
 * (`ticket-out-of-band-sweep.server.ts`) read a bare `merged: true` from
 * GitHub as sufficient proof and wrote `applied` immediately. That is a
 * materially lower bar than the one the engine holds its OWN merges to,
 * which must clear a READY production deployment and a clean
 * `runReleaseSmoke` first (see `settleDeployment`). 18 rows sat stranded at
 * `verified` for days to weeks before the owner retired them by hand, and
 * closing that gap by simply trusting `merged: true` faster would have
 * traded "never applies" for "applies before production actually serves the
 * change" -- a worse failure mode. This closes the real gap -- detection,
 * not authority -- without changing who may write `applied` (`system` only,
 * same `team.server.ts` map entry) or weakening what counts as proof.
 *
 * Read-only: never mutates a ticket, a label, or anything on GitHub. The sole
 * caller is the out-of-band sweep's `applyCandidateIfMerged`, which decides
 * whether to call `transitionSuggestion` once this comes back with
 * `deployed: true` and `smoke.ok: true`. The decision stays in that
 * non-protected file, by the same design note at its own header: keeping
 * cadence and matching rules tunable through the normal PR lane. What moves
 * into this protected file is only the confirmation machinery that already
 * lives and is tested here.
 */
export async function confirmOutOfBandMerge(prNumber: number): Promise<OutOfBandMergeConfirmation> {
  const raw = await githubRequest<{
    merged?: boolean
    merge_commit_sha?: string | null
    merged_at?: string | null
  }>(`/repos/{owner}/{repo}/pulls/${prNumber}`, { context: 'release-engine' })

  if (!raw.ok || raw.data.merged !== true || !raw.data.merge_commit_sha) {
    return { merged: false, deployed: false }
  }
  const mergeSha = raw.data.merge_commit_sha
  const mergedAtMs = raw.data.merged_at ? Date.parse(raw.data.merged_at) : NaN

  const list = await listProductionDeployments(20)
  const exact = list.find((d) => d.sha && d.sha.toLowerCase() === mergeSha.toLowerCase()) ?? null
  const deployment =
    exact && exact.readyState === 'READY'
      ? exact
      : findSupersedingDeployment(list, Number.isFinite(mergedAtMs) ? mergedAtMs : 0, mergeSha)

  if (!deployment || deployment.readyState !== 'READY') {
    return { merged: true, mergeSha, deployed: false }
  }

  const smoke = await runReleaseSmoke()
  return { merged: true, mergeSha, deployed: true, smoke }
}

// ---------------------------------------------------------------------------
// Startup self-check
// ---------------------------------------------------------------------------

export interface SelfCheckResult {
  ok: boolean
  problems: string[]
}

/**
 * Confirm the engine can actually do its job before it half-does it: the
 * GitHub token reads checks, the repo allows squash merges, and the Vercel
 * credentials exist for the deploy poll. A failure logs one clear config error
 * and the cycle returns without touching a PR. A pass is cached for an hour so
 * this costs three API calls a day, not three every ten minutes.
 */
export async function runSelfCheck(opts: { force?: boolean } = {}): Promise<SelfCheckResult> {
  if (!opts.force) {
    const cached = await kvGet<{ ok: true; at: number }>(KEYS.selfCheck)
    if (cached?.ok) return { ok: true, problems: [] }
  }

  const problems: string[] = []

  if (!isGithubConfigured()) {
    problems.push('GITHUB_TOKEN / GITHUB_OWNER / GITHUB_REPO are not all set')
    return { ok: false, problems }
  }
  const vercelProblem = await checkVercelCredentials()
  if (vercelProblem) problems.push(vercelProblem)

  const repo = await githubRequest<{ allow_squash_merge?: boolean; default_branch?: string; permissions?: { push?: boolean } }>(
    '/repos/{owner}/{repo}',
    { context: 'release-engine' },
  )
  if (!repo.ok) {
    problems.push(`cannot read the repository: ${repo.error}`)
  } else {
    if (repo.data.allow_squash_merge === false) {
      problems.push('squash merging is disabled on the repository, so the engine cannot merge at all')
    }
    if (repo.data.permissions && repo.data.permissions.push === false) {
      problems.push('the token has no push permission, so it cannot merge')
    }
  }

  const branch = repo.ok ? (repo.data.default_branch ?? 'main') : 'main'
  const ref = await githubRequest<{ object: { sha: string } }>(`/repos/{owner}/{repo}/git/ref/heads/${branch}`, {
    context: 'release-engine',
  })
  if (!ref.ok) {
    problems.push(`cannot read refs/heads/${branch}: ${ref.error}`)
  } else {
    // Checks (getChecksForRef) needs the `Checks` permission, which GitHub
    // does not grant to fine-grained PATs at all (ticket #11396). Try the
    // Actions-API path too before failing the self-check: gatherFacts below
    // can run on Actions alone, so a token that can read Actions but not
    // Checks can still do the engine's job and must not be reported as
    // config-broken.
    const checks = await getChecksForRef(ref.data.object.sha, 'release-engine')
    if (!checks.ok) {
      const viaActions = await getJobVerdictsForSha(ref.data.object.sha, [REQUIRED_CHECK], 'release-engine')
      if (!viaActions.ok) {
        problems.push(
          `the token cannot read check runs (Checks API: ${checks.error}; Actions API: ${viaActions.error})`,
        )
      }
    }
  }

  if (problems.length === 0) {
    await kvSet(KEYS.selfCheck, { ok: true, at: Date.now() }, 3600)
    return { ok: true, problems: [] }
  }
  console.error(`${LOG} CONFIG ERROR, refusing to run:\n  - ${problems.join('\n  - ')}`)
  return { ok: false, problems }
}

/**
 * Prove the Vercel credentials WORK, not merely that they are set.
 *
 * An invalid VERCEL_TOKEN used to pass the self-check (which only tested
 * presence) and then made listProductionDeployments return [] on every poll, so
 * every merge "timed out waiting for a deploy", failed, and rolled back a
 * perfectly good release. Two of those in a day trip the circuit breaker, which
 * turns a stale token into a self-inflicted engine shutdown plus a rollback of
 * healthy code. A definitive 401/403 from the API is therefore a config error
 * that stops the cycle up front, on the same once-daily owner email path as a
 * dead GitHub token.
 *
 * Any other failure (network blip, 429, 5xx) is transient and reports nothing:
 * failing the self-check on a hiccup would stop releases for an hour at a time.
 *
 * Returns the problem string, or null when the credentials are usable.
 */
export async function checkVercelCredentials(): Promise<string | null> {
  const cfg = vercelConfig()
  if (!cfg) {
    return 'VERCEL_TOKEN / VERCEL_PROJECT_ID are not set, so the deploy poll cannot run'
  }
  const probe = await vercelFetch<unknown>(
    `/v6/deployments?projectId=${encodeURIComponent(cfg.projectId)}&target=production&limit=1${cfg.teamQs}`,
  )
  if (!probe.ok && (probe.status === 401 || probe.status === 403)) {
    return (
      `VERCEL_TOKEN is set but the Vercel API rejects it (HTTP ${probe.status}), `
      + 'so the deploy poll would see no deployments and every merge would falsely roll back'
    )
  }
  return null
}

// ---------------------------------------------------------------------------
// Ticket resolution
// ---------------------------------------------------------------------------

/**
 * Find the ticket a PR implements.
 *
 * Preferred path: a `suggestion_links` row of kind `pr` whose ref names this PR.
 * That row was written through the guarded transition API by the agent that
 * opened the PR, so it is the authoritative link.
 *
 * Fallback: a `#<id>` in the PR title, for when that write failed. Because the
 * title is untrusted, the fallback is refused when the ticket already links a
 * DIFFERENT PR: a title must not be able to borrow another ticket's QA verdict.
 */
export async function resolveTicketForPr(pr: PullRequestSummary): Promise<TicketFacts | null> {
  // Match this PR's links directly. This used to pull the most recent 500 pr
  // links and scan them in memory, which quietly stops finding older tickets
  // once the table passes that mark.
  const direct = await db
    .select({ suggestionId: suggestionLinks.suggestionId, ref: suggestionLinks.ref })
    .from(suggestionLinks)
    .where(and(
      eq(suggestionLinks.kind, 'pr'),
      sql`${suggestionLinks.ref} LIKE ${'%/pull/' + pr.number} OR ${suggestionLinks.ref} = ${'#' + pr.number}`,
    ))
    .orderBy(desc(suggestionLinks.createdAt))
    .limit(20)

  const candidates = direct.filter((l) => prNumberFromRef(l.ref) === pr.number)
  if (candidates.length > 0) {
    // #22577: a suggestion that merely CITES another ticket's PR number in
    // its own text can end up with its own pr-kind link to that same PR,
    // filed after the real implementer's link -- and recency-only matching
    // then resolves this PR to the citing ticket forever, never to the one
    // that actually implements it. Confirmed live on PR #1987: ticket #22423
    // (an unrelated CI-guard ticket that only cited "PR #1987" as the
    // originating incident in its own prose) got a pr-kind link to #1987 at
    // its own creation time, newer than #22350's real link to the PR it
    // actually opened, so every cycle resolved #1987 to #22423 instead of
    // #22350 -- bouncing #22423 on a false head-moved mismatch while #22350
    // could never resolve and merge at all. When more than one candidate
    // links this PR number, prefer whichever one's own verified head sha
    // actually matches the PR's current head, checked in recency order;
    // fall back to the most-recently-linked candidate (the original,
    // single-candidate behavior) when none match.
    let mostRecent: TicketFacts | null = null
    for (const candidate of candidates) {
      const facts = await loadTicketFacts(candidate.suggestionId)
      if (mostRecent === null) mostRecent = facts
      if (facts?.verifiedHeadSha && facts.verifiedHeadSha === pr.headSha) return facts
    }
    return mostRecent
  }

  const titleId = parseTicketRefFromTitle(pr.title)
  if (titleId === null) return null

  // The title claims a ticket. Refuse it if that ticket already links a
  // different PR, so an untrusted title cannot borrow another ticket's verdict.
  const claimed = await db
    .select({ suggestionId: suggestionLinks.suggestionId, ref: suggestionLinks.ref })
    .from(suggestionLinks)
    .where(and(
      eq(suggestionLinks.kind, 'pr'),
      eq(suggestionLinks.suggestionId, titleId),
    ))
    .orderBy(desc(suggestionLinks.createdAt))
    .limit(20)

  const otherPr = claimed.find((l) => prNumberFromRef(l.ref) !== pr.number)
  if (otherPr) {
    console.warn(
      `${LOG} PR #${pr.number} title claims ticket #${titleId}, but that ticket links PR ${otherPr.ref}. Refusing the title reference.`,
    )
    return null
  }
  return loadTicketFacts(titleId)
}

async function loadTicketFacts(id: number): Promise<TicketFacts | null> {
  const [row] = await db
    .select({
      id: homepageTeamSuggestions.id,
      status: homepageTeamSuggestions.status,
      kind: homepageTeamSuggestions.kind,
      attemptCount: homepageTeamSuggestions.attemptCount,
      verifiedAt: homepageTeamSuggestions.verifiedAt,
    })
    .from(homepageTeamSuggestions)
    .where(eq(homepageTeamSuggestions.id, id))
    .limit(1)
  if (!row) return null
  // The commit sha team.server.ts's transitionSuggestion recorded the last
  // time this ticket hit 'verified' (ticket #10502). Most recent wins: a
  // ticket bounced and re-verified after a fix carries a fresh one.
  const [commitLink] = await db
    .select({ ref: suggestionLinks.ref })
    .from(suggestionLinks)
    .where(and(eq(suggestionLinks.suggestionId, id), eq(suggestionLinks.kind, 'commit')))
    .orderBy(desc(suggestionLinks.createdAt))
    .limit(1)
  return {
    id: row.id,
    status: row.status as TicketStatus,
    kind: row.kind,
    attemptCount: row.attemptCount,
    verifiedHeadSha: commitLink?.ref ?? null,
    verifiedAt: row.verifiedAt ?? null,
  }
}

// ---------------------------------------------------------------------------
// Escalation
// ---------------------------------------------------------------------------

type EscalationKind = 'protected' | 'attempts' | 'merge-attempts' | 'revert-ci' | 'circuit' | 'ci-stuck' | 'no-deploy'

/**
 * Maps this engine's own internal escalation reasons onto the shared
 * `owner-escalation.ts` vocabulary, so `sendOwnerEmail`'s suppression guard
 * (queue-suppressible vs not) is applied to the class the email actually is,
 * not to whichever class `escalate()` happened to hardcode.
 *
 * Ticket #12093: every kind below was previously sent as `'protected-merge'`
 * regardless of `kind` (a copy-paste from this function's first caller, the
 * protected-path escalation, which is the one case where that string was
 * correct). Since `owner_queue_enabled` has been on since 2026-09-02 and
 * `'protected-merge'` is a queue-suppressible class, every OTHER kind here
 * — most importantly `'attempts'` (a ticket exhausting the 3-strikes retry
 * ladder) — was silently swallowed by `sendOwnerEmail`'s suppression guard,
 * even though none of these classes are actually rendered by
 * `computeOwnerQueue()`. The owner never received a ticket-exhausted email,
 * so nothing ever prompted them to unblock those rows, which is why the
 * `attempt_count = 0` blocked pile (tracker `e1-blocked`) only grew.
 * `'circuit'`, `'merge-attempts'`, `'revert-ci'`, and `'no-deploy'` have no
 * exact vocabulary match; they map to `'engine-down'`, the closest existing
 * class for "the release engine's own operation is stuck and needs a human",
 * rather than inventing a new `ESCALATION_CLASSES` entry for this fix.
 */
export const ESCALATION_KIND_TO_CLASS: Record<EscalationKind, EscalationClassName> = {
  protected: 'protected-merge',
  attempts: 'ticket-exhausted',
  'ci-stuck': 'ci-stuck',
  'merge-attempts': 'engine-down',
  'revert-ci': 'engine-down',
  circuit: 'engine-down',
  'no-deploy': 'engine-down',
}

/**
 * One email per PR per escalation kind, deduped in KV for a week. Without this
 * a protected PR that sits open for a day emails the owner 144 times.
 */
async function escalate(
  kind: EscalationKind,
  dedupeKey: string,
  subject: string,
  html: string,
  dryRun: boolean,
): Promise<boolean> {
  if (dryRun) {
    console.log(`${LOG} [dry-run] would escalate (${kind}) ${dedupeKey}: ${subject}`)
    return false
  }
  const first = await kvSetNX(`${dedupeKey}:${kind}`, String(Date.now()), 7 * 24 * 3600)
  if (!first) {
    console.log(`${LOG} escalation (${kind}) already sent for ${dedupeKey}, not re-sending`)
    return false
  }
  const res = await sendOwnerEmail(subject, html, {
    escalation: ESCALATION_KIND_TO_CLASS[kind],
    fromName: 'xdipx release engine',
  })
  if (!res.sent) console.warn(`${LOG} escalation email not sent: ${res.error}`)
  return res.sent
}

function emailShell(title: string, rows: Array<[string, string]>, body: string): string {
  const table = rows
    .map(
      ([k, v]) =>
        `<tr><td style="padding:4px 12px 4px 0;color:#6B5F68;">${escapeHtml(k)}</td><td style="padding:4px 0;"><strong>${escapeHtml(v)}</strong></td></tr>`,
    )
    .join('')
  return `<div style="font-family:system-ui,sans-serif;color:#1A1418;max-width:640px;">
<h2 style="margin:0 0 12px;">${escapeHtml(title)}</h2>
<table style="border-collapse:collapse;font-size:14px;">${table}</table>
<div style="margin-top:16px;font-size:14px;line-height:1.5;">${body}</div>
</div>`
}

// ---------------------------------------------------------------------------
// Cycle
// ---------------------------------------------------------------------------

export interface PendingMerge {
  prNumber: number
  prUrl: string
  headRef: string
  mergeSha: string
  mergedAt: number
  ticketId: number | null
}

export type CyclePhase =
  | 'idle'
  | 'disabled'
  | 'locked'
  | 'config-error'
  | 'daily-cap'
  | 'circuit-open'
  | 'awaiting-deploy'
  | 'merged'
  | 'applied'
  | 'rolled-back'
  | 'no-deploy-record'
  | 'superseded-self-cleared'

export interface ReleaseCycleResult {
  ok: boolean
  dryRun: boolean
  phase: CyclePhase
  message: string
  decisions: ReleaseDecision[]
  /** Set when this cycle merged something. */
  merged?: { prNumber: number; sha: string; ticketId: number | null }
  /** Set when this cycle resolved a pending merge. */
  resolved?: { prNumber: number; outcome: 'applied' | 'rolled-back' | 'waiting' | 'no-deploy-record'; evidence?: string }
  errors: string[]
}

function baseResult(dryRun: boolean): ReleaseCycleResult {
  return { ok: true, dryRun, phase: 'idle', message: '', decisions: [], errors: [] }
}

/**
 * One release cycle. Safe to call from a cron on any cadence: the kill switch,
 * the KV lock, the pending-merge gate, and the daily cap all make a second
 * concurrent or over-eager invocation a no-op.
 */
export async function runReleaseEngineCycle(opts: { dryRun?: boolean } = {}): Promise<ReleaseCycleResult> {
  const dryRun = opts.dryRun ?? false
  const result = baseResult(dryRun)

  // 1. KILL SWITCH, before anything else touches the network.
  const enabled = await getPipelineSetting('release_engine_enabled')
  if (enabled !== 'true') {
    return { ...result, phase: 'disabled', message: 'release_engine_enabled is not true, doing nothing' }
  }

  // 2. Serialise. A cycle that cannot take the lock does not queue, it returns.
  const token = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  const acquired = await kvSetNX(KEYS.lock, token, LOCK_TTL_SEC)
  if (!acquired) {
    return { ...result, phase: 'locked', message: 'another cycle holds release-engine:lock' }
  }

  try {
    return await cycleBody(dryRun)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error(`${LOG} cycle threw`, err)
    return { ...result, ok: false, message: `cycle error: ${msg}`, errors: [msg] }
  } finally {
    // Release only our own lock, so a cycle that overran its TTL cannot delete
    // the lock a later cycle now legitimately holds.
    const held = await kvGet<string>(KEYS.lock)
    if (held === token) await kvDel(KEYS.lock)
  }
}

async function cycleBody(dryRun: boolean): Promise<ReleaseCycleResult> {
  const result = baseResult(dryRun)

  // Read once per cycle, then threaded as a plain boolean, so the gate and the
  // label writers cannot disagree about it partway through a pass. A failed
  // read leaves the split ON: this is a fix, and a transient settings blip must
  // not silently reinstate the latch it removes.
  let labelSplitEnabled = true
  try {
    labelSplitEnabled = (await getPipelineSetting(LABEL_SPLIT_SETTING)) !== 'false'
  } catch (err) {
    console.warn(`${LOG} could not read ${LABEL_SPLIT_SETTING}, assuming on`, err)
  }

  const self = await runSelfCheck()
  if (!self.ok) {
    // A silent config error stops every merge. The GitHub token expiring in
    // July took roughly two days to notice because nothing announced it, so
    // the engine now tells the owner once a day that it is not working.
    await alertSelfCheckFailure(self.problems, dryRun)
    return {
      ...result,
      ok: false,
      phase: 'config-error',
      message: `config error: ${self.problems.join('; ')}`,
      errors: self.problems,
    }
  }

  // Ahead of every early return below: a ticket that has burned all three
  // attempts should stop consuming dev-pass claim slots whether or not the
  // engine is mid-merge, circuit-broken, or capped out for the day.
  await maybeSweepExhaustedTickets(dryRun)

  // A merge in flight owns the engine until its deploy and smoke resolve.
  const pending = await kvGet<PendingMerge>(KEYS.pending)
  if (pending) return resolvePending(pending, dryRun)

  // Reconcile hand-merged tickets roughly hourly, not on all 144 daily cycles:
  // a verified ticket with an unmerged PR would otherwise be re-queried every
  // ten minutes forever against an API that has already failed silently once.
  if (!dryRun) await maybeSweepOutOfBand()

  const day = utcDay()
  const rollbacks = Number((await kvGet<number>(KEYS.rollbacks(day))) ?? 0)
  if (shouldTripCircuit(rollbacks)) {
    return {
      ...result,
      phase: 'circuit-open',
      message: `${rollbacks} rollback(s) today, circuit breaker is open`,
    }
  }

  const cap = parseDailyCap(await getPipelineSetting('release_engine_max_merges_per_day'))
  const mergesToday = Number((await kvGet<number>(KEYS.merges(day))) ?? 0)
  // The cap bounds MERGES, not vision. This used to return here, which meant a
  // capped engine also stopped classifying, labelling, escalating, autofiling,
  // and undrafting: on 2026-08-04 the cap was hit at 05:30 and a protected-path
  // PR opened later that day got no needs-owner label and no owner email until
  // the next UTC day. Now a capped cycle still lists and evaluates every PR and
  // executes every side action; only the merge itself is withheld.
  const capped = dailyCapReached(mergesToday, cap)

  const open = await listOpenPullRequests({
    headPrefixes: [...AGENT_BRANCH_PREFIXES, REVERT_BRANCH_PREFIX],
    context: 'release-engine',
  })
  if (!open.ok) {
    return { ...result, ok: false, message: `cannot list PRs: ${open.error}`, errors: [open.error] }
  }

  // Reverts first: mitigating a bad release outranks shipping the next one.
  const candidates = [...open.data].sort((a, b) => {
    const ra = isRevertBranch(a.headRef) ? 0 : 1
    const rb = isRevertBranch(b.headRef) ? 0 : 1
    return ra !== rb ? ra - rb : a.number - b.number
  })

  const decisions: ReleaseDecision[] = []
  const undraftErrors: string[] = []
  let undrafted = 0
  for (const summary of candidates) {
    const facts = await gatherFacts(summary, labelSplitEnabled)
    if (!facts) continue
    // Take back a hold whose reason has stopped being true, BEFORE the gate
    // reads the labels — otherwise step 2 short-circuits and the PR can never
    // be re-evaluated, which is the latch this exists to break.
    if (await clearStaleEngineHold(summary, facts, dryRun)) {
      facts.labels = facts.labels.filter(l => l !== ENGINE_HOLD_LABEL)
    }
    const decision = evaluatePullRequest(facts)
    decisions.push(decision)
    console.log(
      `${LOG}${dryRun ? ' [dry-run]' : ''} PR #${decision.prNumber} (${decision.headRef}) -> ${decision.action} [${decision.code}]: ${decision.reason}`,
    )

    if (decision.action === 'escalate-protected') {
      await handleProtected(summary, decision, dryRun, labelSplitEnabled)
      continue
    }
    // Undrafting is not a merge and does not consume the one-merge-per-cycle
    // budget: it costs one cheap mutation and only restores the PR to the state
    // its author meant to leave it in. `continue` so the PR is re-read and fully
    // gated on the next cycle rather than merged on stale facts from this one.
    if (decision.action === 'undraft') {
      if (undrafted >= MAX_UNDRAFTS_PER_CYCLE) {
        console.warn(
          `${LOG} undraft cap reached (${MAX_UNDRAFTS_PER_CYCLE}/cycle), PR #${summary.number} waits for the next cycle`,
        )
        continue
      }
      undrafted += 1
      const problem = await undraftOne(summary, dryRun)
      if (problem) undraftErrors.push(problem)
      continue
    }
    // GitHub declined to build a required check, or built one that never ran a
    // step. Neither is a verdict, and until this existed neither had an exit:
    // the PR sat on `wait` every ten minutes until the owner merged it by hand.
    // Recycling costs one cheap mutation, merges nothing, and every gate is
    // re-evaluated from scratch on the next cycle against the real result.
    if (decision.action === 'retrigger-ci') {
      await retriggerChecks(summary, decision, dryRun)
      continue
    }
    if (decision.action === 'escalate-ci') {
      await escalateStuckCi(summary, decision, dryRun, labelSplitEnabled)
      continue
    }
    if (decision.code === 'ci-red' && decision.isRevert) {
      await escalateRevertCiFailure(summary, dryRun)
    }
    if (decision.action === 'bounce') {
      await bounceTicket(decision.ticketId, decision.lastError ?? decision.reason, summary, dryRun, decision.suppressAttemptIncrement === true)
      continue
    }
    // ADR-008 step 2. The single enforcement point for autofile: by the time a
    // decision reads `no-ticket`, every condition the ADR listed as a skip has
    // already been checked by `evaluatePullRequest` above (protected path,
    // draft, needs-owner, the docs carve-out, an existing ticket, red CI). See
    // the table in release-ticket-autofile.server.ts. Filing here does not merge
    // anything now: the ticket lands at `pr_open`, QA reviews it, and the engine
    // reconsiders the PR on a later cycle once it is `verified`.
    if (decision.code === 'no-ticket') {
      await autoFileTicketForPr(summary, dryRun)
      continue
    }
    if (decision.action !== 'merge') continue

    // The daily cap withholds exactly this one action. Every side action above
    // (label, escalate, bounce, autofile, undraft) already ran for this cycle.
    if (capped) {
      console.log(
        `${LOG} daily cap reached (${mergesToday}/${cap}), PR #${summary.number} is merge-ready but waits for the next UTC day`,
      )
      continue
    }

    // ONE merge per cycle, and in dry-run zero.
    if (dryRun) {
      return {
        ...result,
        phase: 'idle',
        decisions,
        message: `[dry-run] would squash-merge PR #${summary.number} (${summary.headRef})`,
      }
    }
    return mergeOne(summary, decision, decisions, day, labelSplitEnabled)
  }

  const undraftNote = undrafted > 0 ? `, ${undrafted} taken out of draft` : ''
  const evaluatedNote = `${decisions.length} open PR(s) evaluated, nothing merged${undraftNote}`
  return {
    ...result,
    // A failed undraft is reported rather than swallowed. Silence is what made
    // the original stall invisible, and a backstop that fails quietly is just a
    // slower version of the same bug.
    ...(undraftErrors.length > 0 ? { ok: false, errors: undraftErrors } : {}),
    ...(capped ? { phase: 'daily-cap' as const } : {}),
    decisions,
    message: capped
      ? `daily cap reached (${mergesToday}/${cap}); ${evaluatedNote}`
      : evaluatedNote,
  }
}

/**
 * Take one PR out of draft. Returns null on success, or the problem string when
 * GitHub refused, for the caller to surface on the run result.
 *
 * Failure is never fatal to the cycle: the PR stays a draft and is retried on
 * the next one, exactly as if the backstop did not exist. The realistic failure
 * is a token without `pull_requests: write`, which is worth seeing in the run
 * output rather than discovering a day later through another stalled queue.
 */
async function undraftOne(pr: PullRequestSummary, dryRun: boolean): Promise<string | null> {
  if (dryRun) {
    console.log(`${LOG} [dry-run] would mark PR #${pr.number} (${pr.headRef}) ready for review`)
    return null
  }
  const ready = await markPullRequestReadyForReview(pr.nodeId, 'release-engine')
  if (!ready.ok) {
    const problem = `could not mark PR #${pr.number} ready for review: ${ready.error}`
    console.warn(`${LOG} ${problem}`)
    return problem
  }
  console.log(`${LOG} marked PR #${pr.number} (${pr.headRef}) ready for review, it is gated on the next cycle`)
  return null
}

/** Assemble the decision inputs for one PR. Returns null when GitHub will not
 *  tell us something the decision needs: fail closed, evaluate nothing. */
async function gatherFacts(
  summary: PullRequestSummary,
  labelSplitEnabled: boolean,
): Promise<PullRequestFacts | null> {
  // Re-read the PR: the list endpoint does not populate `mergeable`.
  const full = await getPullRequest(summary.number, 'release-engine')
  const pr = full.ok ? full.data : summary

  const files = await listPullRequestFiles(pr.number, 'release-engine')
  if (!files.ok) {
    console.warn(`${LOG} cannot read changed files for PR #${pr.number}, skipping: ${files.error}`)
    return null
  }
  const changedPaths = files.data.flatMap((f) =>
    f.previousFilename ? [f.filename, f.previousFilename] : [f.filename],
  )

  // Actions is the primary source (ticket #11396): it is a normal grantable
  // fine-grained permission, unlike `Checks`, which fine-grained PATs cannot
  // hold at all. getChecksForRef still runs and fills in anything Actions did
  // not resolve (a check name outside REQUIRED_JOB_NAMES, or a job Actions
  // could not find yet) whenever the token happens to be able to read it, so
  // a classic PAT or GitHub App token loses no coverage.
  const actionsRes = await getJobVerdictsForSha(pr.headSha, REQUIRED_JOB_NAMES, 'release-engine')
  const checksRes = await getChecksForRef(pr.headSha, 'release-engine')
  if (!actionsRes.ok && !checksRes.ok) {
    console.warn(
      `${LOG} cannot read checks for PR #${pr.number}, skipping `
      + `(Actions: ${actionsRes.error}; Checks: ${checksRes.error})`,
    )
    return null
  }
  const checks: Record<string, string | null> = {}
  if (actionsRes.ok) {
    for (const [name, verdict] of Object.entries(actionsRes.data)) checks[name] = verdict.conclusion
  }
  if (checksRes.ok) {
    for (const c of checksRes.data.checks) {
      if (!(c.name in checks)) checks[c.name] = c.status === 'completed' ? c.conclusion : null
    }
  }

  // A migration-only PR whose SQL is provably additive rides the ordinary lane
  // instead of waiting on the owner, because the build-time apply step will run
  // exactly those statements unattended anyway. Everything else, including any
  // read failure inside the refinement, stays protected.
  //
  // Checks are read FIRST because clearing one also requires the real-Postgres
  // dry-run to be green. `check` (REQUIRED_CHECK) proves the app compiles; it
  // executes no SQL, so on its own it would let a migration that is additive by
  // shape but broken in execution (a bad type, a missing table) auto-merge.
  // MIGRATION_DRY_RUN_CHECK is the job that actually runs the file against
  // postgres:16. It reports on every PR, so a missing or pending result here is
  // an unfinished CI run, not an absent gate, and holds the PR for the owner.
  const raw = classifyChangedFiles(files.data)
  const refinement = checks[MIGRATION_DRY_RUN_CHECK] === 'success'
    ? await refineMigrationProtection(raw, { files: files.data, ref: pr.headSha, context: 'release-engine' })
    : { classification: raw, refined: false, reason: `${MIGRATION_DRY_RUN_CHECK} is not green` }
  if (refinement.refined) {
    console.log(`${LOG} PR #${pr.number}: migration protection cleared by content: ${refinement.reason}`)
  }
  const classification = refinement.classification

  let ticket: TicketFacts | null = null
  try {
    ticket = await resolveTicketForPr(pr)
  } catch (err) {
    console.warn(`${LOG} ticket resolution failed for PR #${pr.number}`, err)
  }

  // #17739: only worth the extra GitHub call when the stale-verification
  // bounce would otherwise fire. A failed or inconclusive compare fails
  // CLOSED (stays `false`) so a read hiccup never suppresses an attempt that
  // real content movement should cost.
  let staleVerificationReviewedFilesUnchanged = false
  if (ticket?.verifiedHeadSha && ticket.verifiedHeadSha !== pr.headSha) {
    const cmp = await compareCommits(ticket.verifiedHeadSha, pr.headSha, 'release-engine')
    if (cmp.ok) {
      const movedFiles = new Set(cmp.data.flatMap((f) => f.previousFilename ? [f.filename, f.previousFilename] : [f.filename]))
      staleVerificationReviewedFilesUnchanged = !changedPaths.some((p) => movedFiles.has(p))
    } else {
      console.warn(`${LOG} could not compare ${ticket.verifiedHeadSha.slice(0, 12)}..${pr.headSha.slice(0, 12)} for PR #${pr.number}, treating as changed: ${cmp.error}`)
    }
  }

  return {
    number: pr.number,
    headRef: pr.headRef,
    baseRef: pr.baseRef,
    headSha: pr.headSha,
    title: pr.title,
    ageMs: ageMsFromTimestamp(pr.updatedAt),
    draft: pr.draft,
    mergeable: pr.mergeable,
    mergeableState: pr.mergeableState,
    labels: pr.labels,
    classification,
    changedPaths,
    checks,
    ticket,
    ciRetriggers: Number((await kvGet<number>(KEYS.ciRetrigger(pr.headSha))) ?? 0),
    labelSplitEnabled,
    staleVerificationReviewedFilesUnchanged,
  }
}

/**
 * Announce a config error to the owner, once per UTC day.
 *
 * Deliberately not deduped per problem text: the owner needs to know the engine
 * is down, not to receive a message for each distinct symptom.
 */
async function alertSelfCheckFailure(problems: readonly string[], dryRun: boolean): Promise<void> {
  if (dryRun) return
  const first = await kvSetNX(KEYS.selfCheckAlert(utcDay()), String(Date.now()), 26 * 3600)
  if (!first) return
  await sendOwnerEmail(
    '[xdipx] release engine is not running: config error',
    emailShell(
      'The release engine failed its self-check, so nothing is being merged',
      [['Problems', problems.join('; ') || 'unknown']],
      `<p>Every agent PR is waiting until this is fixed. The most common cause is an expired
      <code>GITHUB_TOKEN</code> in the Vercel project environment.</p>
      <p>This message is sent once a day while the condition lasts.</p>`,
    ),
    { escalation: 'engine-down' },
  )
}

/**
 * Run the out-of-band merge sweep at most once an hour. The hour marker is
 * stored rather than a TTL lock so a missed cycle simply sweeps on the next
 * one instead of waiting out a lease.
 */
async function maybeSweepOutOfBand(): Promise<void> {
  const hour = new Date().toISOString().slice(0, 13)
  const last = await kvGet<string>(KEYS.sweepHour)
  if (last === hour) return
  await kvSet(KEYS.sweepHour, hour)

  try {
    const { sweepOutOfBandMerges } = await import('~/lib/ticket-out-of-band-sweep.server')
    // The wrapper is the sweep's key to the `outOfBandReconcileOnly` edges
    // (pr_open/in_review -> applied; verified -> applied is unfenced). Its
    // transition calls live in ticket-out-of-band-sweep.server.ts, outside
    // this file, so the engine hands it the reconcile declaration ambiently
    // here at the one place the sweep is invoked. Without the wrapper the map
    // itself would 409 those transitions.
    const swept = await runWithOutOfBandReconcile(() => sweepOutOfBandMerges())
    if (swept.applied.length > 0) {
      console.log(`${LOG} out-of-band sweep applied tickets: ${swept.applied.join(', ')}`)
    }
    for (const err of swept.errors) console.warn(`${LOG} sweep: ${err}`)
  } catch (err) {
    // Reconciliation is a bookkeeping nicety; never let it stop a release.
    console.error(`${LOG} out-of-band sweep failed`, err)
  }

  // ADR-008 step 2's companion. `sweepOutOfBandMerges` above recognises work
  // that shipped; this recognises work that was abandoned. Same hourly cadence,
  // same isolation: an auto-filed ticket left parked at `pr_open` is untidy, not
  // urgent, and must never cost a merge.
  try {
    const { dismissTicketsForClosedUnmergedPrs } = await import('~/lib/release-ticket-autofile.server')
    const closed = await dismissTicketsForClosedUnmergedPrs()
    if (closed.dismissed > 0) {
      console.log(`${LOG} abandoned-PR sweep dismissed ${closed.dismissed} auto-filed ticket(s)`)
    }
    for (const err of closed.errors) console.warn(`${LOG} abandoned-PR sweep: ${err}`)
  } catch (err) {
    console.error(`${LOG} abandoned-PR sweep failed`, err)
  }

  // Third pass, same cadence and same isolation: tickets stranded in `approved`
  // or `blocked` whose linked PR already merged. See sweepOrphanedMergedPrTickets.
  try {
    const orphans = await sweepOrphanedMergedPrTickets()
    if (orphans.applied.length > 0) {
      console.log(`${LOG} orphan sweep applied tickets: ${orphans.applied.join(', ')}`)
    }
    for (const err of orphans.errors) console.warn(`${LOG} orphan sweep: ${err}`)
  } catch (err) {
    console.error(`${LOG} orphan sweep failed`, err)
  }
}

/**
 * Statuses the orphan sweep reconciles, complementing the out-of-band sweep's
 * `verified`/`in_review`/`pr_open` (ticket-out-of-band-sweep.server.ts, which
 * this file cannot widen without an owner merge; the two lists must stay
 * disjoint so a ticket is never swept twice in one hour).
 *
 * How a ticket strands here with a merged PR:
 *   - `approved`: a bounce plus a lease expiry returns the row to the
 *     unassigned queue with its PR link intact, then the owner merges the PR
 *     by hand. Tickets #120 and #423 (PRs #436/#429 merged) sat this way.
 *   - `blocked`: the engine blocks a ticket after three attempts, then the
 *     owner fixes and merges the PR himself but never revisits the ticket.
 *     Ticket #455 (PR #508 merged) sat this way.
 *
 * `in_progress` stays excluded for the same reason it is excluded over there:
 * an active lease means an agent is mid-edit and a link may be a superseded
 * attempt.
 */
export const ORPHAN_SWEEP_STATUSES: readonly TicketStatus[] = ['approved', 'blocked']

/** Tickets checked per sweep. Bounds the GitHub calls one cycle can make. */
export const ORPHAN_SWEEP_MAX_TICKETS = 5

/** Grace period so the sweep never races a transition that is mid-flight. */
const ORPHAN_SWEEP_MIN_AGE_MS = 60 * 60_000

/**
 * Reconcile `approved`/`blocked` tickets whose most recent PR link points at a
 * PR GitHub reports as merged, using the two out-of-band `-> applied` system
 * edges added for exactly this. Identical safety shape to the main sweep: only
 * `merged: true` from GitHub itself moves a ticket, a 409 means the row moved
 * first and is ignored, and nothing here can mark unmerged work as shipped.
 *
 * Both edges are `outOfBandReconcileOnly` in the transition map, so they open
 * only to a call that passes `viaOutOfBandReconcile` (this sweep, after the
 * merged check) or runs inside `runWithOutOfBandReconcile`. A plain
 * `transitionSuggestion(id, 'applied', 'system')` from anywhere else, present
 * or future, is a 409 at the map.
 */
export async function sweepOrphanedMergedPrTickets(
  limit = ORPHAN_SWEEP_MAX_TICKETS,
): Promise<{ checked: number; applied: number[]; errors: string[] }> {
  const out = { checked: 0, applied: [] as number[], errors: [] as string[] }
  const cutoff = new Date(Date.now() - ORPHAN_SWEEP_MIN_AGE_MS)

  let rows: Array<{ ticketId: number; status: string; ref: string }> = []
  try {
    rows = await db
      .select({
        ticketId: homepageTeamSuggestions.id,
        status: homepageTeamSuggestions.status,
        ref: suggestionLinks.ref,
      })
      .from(homepageTeamSuggestions)
      .innerJoin(suggestionLinks, eq(suggestionLinks.suggestionId, homepageTeamSuggestions.id))
      .where(and(
        inArray(homepageTeamSuggestions.status, [...ORPHAN_SWEEP_STATUSES]),
        eq(suggestionLinks.kind, 'pr'),
        lt(homepageTeamSuggestions.updatedAt, cutoff),
      ))
      // Oldest ticket first; within a ticket the newest link is the live claim.
      .orderBy(homepageTeamSuggestions.updatedAt, desc(suggestionLinks.createdAt))
  } catch (err) {
    out.errors.push(`orphan candidate query failed: ${String(err)}`)
    return out
  }

  const seen = new Set<number>()
  for (const row of rows) {
    if (out.checked >= limit) break
    if (seen.has(row.ticketId)) continue
    seen.add(row.ticketId)
    const prNumber = prNumberFromRef(row.ref)
    if (prNumber === null) continue
    out.checked += 1

    try {
      const pr = await getPullRequest(prNumber, 'release-engine')
      if (!pr.ok || !pr.data) {
        out.errors.push(`ticket #${row.ticketId}: PR #${prNumber}: ${pr.ok ? 'no data' : pr.error}`)
        continue
      }
      if (pr.data.merged !== true) continue

      // `viaOutOfBandReconcile` is what unlocks the fenced approved/blocked
      // `-> applied` edges, and this call has earned it: the `merged: true`
      // check above is the precondition the flag declares.
      await transitionSuggestion(row.ticketId, 'applied', 'system', {
        note: `merged out-of-band while '${row.status}' (PR #${prNumber} was already merged when the engine reconciled it)`,
        links: [{ kind: 'pr', ref: pr.data.htmlUrl, state: 'merged' }],
        viaOutOfBandReconcile: true,
      })
      out.applied.push(row.ticketId)
      console.log(`${LOG} orphan ticket #${row.ticketId} (${row.status}) applied: PR #${prNumber} merged out of band`)
    } catch (err) {
      // A 409 is normal: the row moved between the query and the transition.
      const msg = err instanceof Response ? `${err.status}` : String(err)
      if (msg.includes('409')) continue
      out.errors.push(`ticket #${row.ticketId}: ${msg}`)
    }
  }
  return out
}

/**
 * Hourly backstop: block and escalate any ticket that has burned every fix
 * attempt, whichever agent spent them.
 *
 * Only `in_progress` is swept, because it is the only status with a `->
 * blocked` edge in the transition map, and (since the bounce lease renewal in
 * team.server.ts) it is where a bounced ticket actually sits. A row that has
 * already moved on to `pr_open` is someone's live work and is left alone; if it
 * bounces again it comes straight back here.
 */
async function maybeSweepExhaustedTickets(dryRun: boolean): Promise<void> {
  if (dryRun) return
  const hour = new Date().toISOString().slice(0, 13)
  if ((await kvGet<string>(KEYS.exhaustedHour)) === hour) return
  await kvSet(KEYS.exhaustedHour, hour)

  let rows: Array<Record<string, unknown>> = []
  try {
    const res = await db.execute(sql`
      SELECT id, attempt_count, last_error
        FROM homepage_team_suggestions
       WHERE status = 'in_progress'
         AND attempt_count >= ${MAX_TICKET_ATTEMPTS}
       ORDER BY priority ASC, updated_at ASC
       LIMIT 20`)
    rows = (res.rows ?? []) as Array<Record<string, unknown>>
  } catch (err) {
    // Housekeeping must never stop a release.
    console.error(`${LOG} exhausted-ticket sweep failed`, err)
    return
  }

  for (const row of rows) {
    const id = Number(row['id'] ?? 0)
    if (!Number.isInteger(id) || id <= 0) continue
    await blockExhaustedTicket(
      id,
      Number(row['attempt_count'] ?? MAX_TICKET_ATTEMPTS),
      typeof row['last_error'] === 'string' && row['last_error']
        ? row['last_error']
        : 'no error recorded on the ticket',
    )
  }
}

async function handleProtected(
  pr: PullRequestSummary,
  decision: ReleaseDecision,
  dryRun: boolean,
  labelSplitEnabled: boolean,
): Promise<void> {
  const hold = machineHoldLabel(labelSplitEnabled)
  if (!dryRun && !pr.labels.includes(hold)) {
    const labelled = await addLabels(pr.number, [hold], 'release-engine')
    if (!labelled.ok) console.warn(`${LOG} could not label PR #${pr.number}: ${labelled.error}`)
  }
  // Record the stop on the ticket itself. The owner digest builds its
  // escalation list from pr links in state 'needs-owner'; nothing wrote that
  // state before, so that section could never show anything. Only possible for
  // PRs that resolve to a ticket — an ad-hoc protected PR still gets the label
  // and the email, but has no row to hang a link on.
  if (!dryRun && decision.ticketId !== null) {
    await addTicketLink(decision.ticketId, {
      kind: 'pr',
      ref: pr.htmlUrl,
      state: 'needs-owner',
    })
  }
  await escalate(
    'protected',
    KEYS.escalated(pr.number),
    `[xdipx] PR #${pr.number} needs you: protected path`,
    emailShell(
      'A PR touches a protected path, so the release engine stopped',
      [
        ['PR', `#${pr.number} ${pr.title}`],
        ['Branch', pr.headRef],
        ['Protected files', (decision.protectedFiles ?? []).join(', ') || 'unknown'],
        ['Matched rules', (decision.protectedGlobs ?? []).join(', ') || 'unknown'],
      ],
      `<p>The engine will never merge this one. Review and merge it yourself if it is right: <a href="${escapeHtml(pr.htmlUrl)}">${escapeHtml(pr.htmlUrl)}</a></p>
<p>The classification comes only from the GitHub changed-file list. Nothing in the PR title, body, or the linked ticket was consulted.</p>`,
    ),
    dryRun,
  )
}

/**
 * Make GitHub produce a check it did not produce.
 *
 * Two mechanisms, chosen by what is actually wrong:
 *   - a run exists but concluded without executing (`ci-no-verdict`): re-run its
 *     failed jobs, which keeps the same run and the same head;
 *   - no run exists at all (`ci-absent`): close and reopen the PR, which is the
 *     only thing that reliably makes GitHub dispatch `pull_request` workflows it
 *     skipped the first time.
 *
 * The counter is incremented before the mutation, not after. If the mutation
 * throws or the function is killed mid-flight, the attempt is still spent, so a
 * pathological PR converges on the escalation instead of recycling forever.
 */
async function retriggerChecks(
  pr: PullRequestSummary,
  decision: ReleaseDecision,
  dryRun: boolean,
): Promise<void> {
  if (dryRun) {
    console.log(`${LOG} [dry-run] would re-trigger checks on PR #${pr.number}: ${decision.reason}`)
    return
  }
  const attempts = await kvIncr(KEYS.ciRetrigger(pr.headSha))
  console.log(`${LOG} re-triggering checks on PR #${pr.number} (attempt ${attempts}): ${decision.reason}`)

  if (decision.code === 'ci-no-verdict') {
    const runs = await listWorkflowRunsForSha(pr.headSha, 'release-engine')
    if (!runs.ok) {
      console.warn(`${LOG} cannot list workflow runs for PR #${pr.number}: ${runs.error}`)
      return
    }
    const stalled = runs.data.filter((r) =>
      r.status === 'completed' && r.conclusion !== null && NO_VERDICT_CONCLUSIONS.has(r.conclusion),
    )
    if (stalled.length === 0) {
      console.warn(`${LOG} PR #${pr.number} reported a no-verdict check but no matching run was found`)
      return
    }
    for (const run of stalled) {
      const res = await rerunFailedJobs(run.id, 'release-engine')
      if (!res.ok) console.warn(`${LOG} rerun of run ${run.id} failed: ${res.error}`)
    }
    return
  }

  const recycled = await recyclePullRequest(pr.number, 'release-engine')
  if (!recycled.ok) {
    console.warn(`${LOG} recycle of PR #${pr.number} failed: ${recycled.error}`)
  }
}

/**
 * The re-trigger budget is spent and GitHub still will not produce a verdict.
 *
 * This is the one case the engine genuinely cannot resolve, so it does what it
 * does for a protected path: labels the PR and tells the owner once. The point
 * is that a PR is never again stuck silently. Before this, `wait / ci-pending`
 * was written only to a Vercel function log that nothing reads.
 */
async function escalateStuckCi(
  pr: PullRequestSummary,
  decision: ReleaseDecision,
  dryRun: boolean,
  labelSplitEnabled: boolean,
): Promise<void> {
  const hold = machineHoldLabel(labelSplitEnabled)
  if (!dryRun && !pr.labels.includes(hold)) {
    const labelled = await addLabels(pr.number, [hold], 'release-engine')
    if (!labelled.ok) console.warn(`${LOG} could not label PR #${pr.number}: ${labelled.error}`)
  }
  if (!dryRun && decision.ticketId !== null) {
    await addTicketLink(decision.ticketId, { kind: 'pr', ref: pr.htmlUrl, state: 'needs-owner' })
  }
  await escalate(
    'ci-stuck',
    KEYS.escalated(pr.number),
    `[xdipx] PR #${pr.number} needs you: CI will not report`,
    emailShell(
      'GitHub will not produce a required check, so the release engine stopped',
      [
        ['PR', `#${pr.number} ${pr.title}`],
        ['Branch', pr.headRef],
        ['Head', pr.headSha.slice(0, 8)],
        ['Detail', decision.reason],
      ],
      `<p>The engine re-triggered the checks ${MAX_CI_RETRIGGERS_PER_PR} times and GitHub still reported no verdict. This is a GitHub Actions problem, not a problem with the diff.</p>
<p>Re-run the checks from the PR page, or merge it yourself if you are satisfied it is right: <a href="${escapeHtml(pr.htmlUrl)}">${escapeHtml(pr.htmlUrl)}</a></p>`,
    ),
    dryRun,
  )
}

async function escalateRevertCiFailure(pr: PullRequestSummary, dryRun: boolean): Promise<void> {
  await escalate(
    'revert-ci',
    KEYS.escalated(pr.number),
    `[xdipx] revert PR #${pr.number} is failing CI`,
    emailShell(
      'A revert PR opened by the release engine cannot pass CI',
      [
        ['PR', `#${pr.number} ${pr.title}`],
        ['Branch', pr.headRef],
      ],
      `<p>Production was already re-promoted to the previous READY deployment, so the site should be healthy. The durable revert is stuck: <a href="${escapeHtml(pr.htmlUrl)}">${escapeHtml(pr.htmlUrl)}</a></p>`,
    ),
    dryRun,
  )
}

async function mergeOne(
  pr: PullRequestSummary,
  decision: ReleaseDecision,
  decisions: ReleaseDecision[],
  day: string,
  labelSplitEnabled: boolean,
): Promise<ReleaseCycleResult> {
  const result = baseResult(false)

  // expectedHeadSha: GitHub refuses the merge if the branch moved between
  // classification and merge, which is exactly how an unclassified commit
  // would otherwise reach main.
  const merged = await squashMergePullRequest(pr.number, {
    title: `${pr.title} (#${pr.number})`,
    message: `Merged by the xdipx release engine.\n\nGate: ${decision.reason}`,
    expectedHeadSha: pr.headSha,
    context: 'release-engine',
  })
  if (!merged.ok) {
    console.error(`${LOG} merge of PR #${pr.number} failed: ${merged.error}`)
    // Count the failure. A merge that cannot succeed (a rule GitHub enforces
    // and the gate does not model, say) used to be retried every ten minutes
    // forever with no record and no escalation.
    const attempts = await kvIncr(KEYS.mergeFail(pr.headSha))
    if (attempts >= MAX_MERGE_ATTEMPTS) {
      const hold = machineHoldLabel(labelSplitEnabled)
      if (!pr.labels.includes(hold)) {
        const labelled = await addLabels(pr.number, [hold], 'release-engine')
        if (!labelled.ok) console.warn(`${LOG} could not label PR #${pr.number}: ${labelled.error}`)
      }
      await escalate(
        'merge-attempts',
        KEYS.escalated(pr.number),
        `[xdipx] PR #${pr.number} cannot be merged after ${attempts} attempts`,
        emailShell(
          'The release engine gave up merging a PR',
          [
            ['PR', `#${pr.number} ${pr.title}`],
            ['Branch', pr.headRef],
            ['Attempts', String(attempts)],
            ['Last error', merged.error],
          ],
          `<p>The gate keeps saying this PR is mergeable and GitHub keeps refusing. It now carries the
          <code>${escapeHtml(ENGINE_HOLD_LABEL)}</code> label, so the engine will skip it from here on:
          <a href="${escapeHtml(pr.htmlUrl)}">${escapeHtml(pr.htmlUrl)}</a></p>`,
        ),
        false,
      )
    }
    return {
      ...result,
      ok: false,
      decisions,
      message: `merge failed for PR #${pr.number} (attempt ${attempts}): ${merged.error}`,
      errors: [merged.error],
    }
  }

  await kvDel(KEYS.mergeFail(pr.headSha))
  await kvIncr(KEYS.merges(day))
  const pending: PendingMerge = {
    prNumber: pr.number,
    prUrl: pr.htmlUrl,
    headRef: pr.headRef,
    mergeSha: merged.data.sha,
    mergedAt: Date.now(),
    ticketId: decision.ticketId,
  }
  await kvSet(KEYS.pending, pending)
  console.log(`${LOG} merged PR #${pr.number} as ${merged.data.sha}, awaiting production deploy`)

  if (decision.ticketId !== null) {
    await addTicketLink(decision.ticketId, { kind: 'commit', ref: merged.data.sha, state: 'merged' })
  }

  return {
    ...result,
    phase: 'merged',
    decisions,
    merged: { prNumber: pr.number, sha: merged.data.sha, ticketId: decision.ticketId },
    message: `merged PR #${pr.number} as ${merged.data.sha.slice(0, 7)}`,
  }
}

/**
 * Resume a merge that is waiting on its production deployment. Polls inside a
 * small budget, then either finishes (deploy READY, smoke run) or leaves the
 * pending row for the next cycle until the 15-minute deadline turns silence
 * into a failure.
 */
/**
 * Whether a merge is waiting on its deploy and smoke. KV only, no Neon: the
 * cron route asks this on every 15-minute tick to decide whether the tick is
 * worth a full cycle.
 */
export async function hasPendingReleaseMerge(): Promise<boolean> {
  try {
    return (await kvGet<PendingMerge>(KEYS.pending)) != null
  } catch {
    // Unknown means run: a missed smoke check is worse than one Neon wake.
    return true
  }
}

export async function resolvePending(pending: PendingMerge, dryRun: boolean): Promise<ReleaseCycleResult> {
  const result = baseResult(dryRun)
  const deadline = Date.now() + POLL_BUDGET_MS

  let deployment = await findDeploymentBySha(pending.mergeSha)
  while (
    Date.now() < deadline
    && (!deployment || (deployment.readyState !== 'READY' && !isTerminalFailure(deployment.readyState)))
  ) {
    await sleep(POLL_INTERVAL_MS)
    deployment = await findDeploymentBySha(pending.mergeSha)
  }

  const settled = await settleDeployment(pending, deployment, dryRun)
  if (settled) return settled

  if (Date.now() - pending.mergedAt <= DEPLOY_TIMEOUT_MS) {
    return {
      ...result,
      phase: 'awaiting-deploy',
      resolved: { prNumber: pending.prNumber, outcome: 'waiting' },
      message: `PR #${pending.prNumber} merged ${Math.round((Date.now() - pending.mergedAt) / 60_000)} min ago, deployment ${deployment?.readyState ?? 'not found yet'}`,
    }
  }

  // The deploy window has closed. A deployment record that exists but never
  // reached READY (stuck QUEUED/BUILDING/INITIALIZING) is a real, durable
  // failure worth reverting. NO record at all is a different situation --
  // see handleMissingDeploymentRecord for why it must not take the same path.
  if (!deployment) {
    return handleMissingDeploymentRecord(pending, dryRun)
  }

  return failAndRollback(
    pending,
    `production deployment ${deployment.uid} stuck in ${deployment.readyState} for over ${Math.round(DEPLOY_TIMEOUT_MS / 60_000)} min`,
    dryRun,
  )
}

/**
 * READY -> run smoke and apply or roll back on failure. A record in a
 * terminal failure state (ERROR/CANCELED/DELETED) -> roll back, the bad
 * build did exist. Returns null when the deployment has not settled yet
 * (still building, or absent), which is the caller's cue to keep waiting or
 * to escalate rather than to treat "not settled" as "failed".
 */
async function settleDeployment(
  pending: PendingMerge,
  deployment: VercelDeployment | null,
  dryRun: boolean,
): Promise<ReleaseCycleResult | null> {
  if (deployment?.readyState === 'READY') {
    if (pending.ticketId !== null && !dryRun) {
      await addTicketLink(pending.ticketId, {
        kind: 'deploy',
        ref: deployment.url ? `https://${deployment.url}` : deployment.uid,
        state: 'ready',
      })
    }
    const smoke = await runReleaseSmokeWithRetry()
    console.log(`${LOG} smoke for PR #${pending.prNumber}: ${smoke.evidence}`)
    if (smoke.ok) return applySuccess(pending, smoke, dryRun)
    return failAndRollback(pending, smoke.evidence, dryRun)
  }

  if (deployment && isTerminalFailure(deployment.readyState)) {
    return failAndRollback(pending, `production deployment ${deployment.uid} is ${deployment.readyState}`, dryRun)
  }

  return null
}

/**
 * The merge SHA has no Vercel deployment record at all, after the full
 * DEPLOY_TIMEOUT_MS window: not queued, not building, not errored, simply
 * absent. This is NOT the same failure as `isTerminalFailure` (a deployment
 * that shipped and then failed) or a stuck build (a deployment that exists
 * but never reached READY): here nothing new ever went live, production is
 * still serving the previous commit, and there is nothing to roll back.
 * Calling `failAndRollback` anyway opens a revert PR for good, unshipped
 * work and spends a rollback-circuit-breaker slot for a release that never
 * happened.
 *
 * Evidence: merge commits 2fd28c7 (PR #560, ticket #619) and 7d30082 (PR
 * #569, ticket #2015), both merged 2026-08-08, had no Vercel deployment
 * record in any state for their SHA while every other push to main that day
 * deployed normally. The old code path reverted both anyway (PR #563, PR
 * #573); the second rollback tripped `release-engine:rollbacks:<day>` at
 * 22:51:36Z and took the merge lane down for a day. The tell in both cases
 * was `promoteDeployment` coming back 409 "already the current production
 * deployment" (or 422 "Cannot rollback to this deployment" on the fallback
 * endpoint) when it tried to re-promote the previous build: Vercel saying the
 * mitigation target was already live, because nothing new ever shipped.
 *
 * Response here: one fresh retry of the lookup (the Vercel deployment list
 * can lag the GitHub push slightly), then escalate to the owner only if that
 * retry is ALSO empty. The pending merge is left exactly as it is either
 * way -- never reverted, never deleted -- so a later cycle finishes the job
 * the moment a real deployment record appears, and the owner can retrigger
 * the Vercel deploy (or clear the pending row) in the meantime.
 */
export async function handleMissingDeploymentRecord(pending: PendingMerge, dryRun: boolean): Promise<ReleaseCycleResult> {
  const result = baseResult(dryRun)
  const minutesSinceMerge = Math.round((Date.now() - pending.mergedAt) / 60_000)

  // One fetch, reused for both the sha-match retry and the superseded check
  // below, so this branch costs the same single deployments-list call it
  // always has.
  const deployments = await listProductionDeployments(20)
  const retry = deployments.find((d) => d.sha && d.sha.toLowerCase() === pending.mergeSha.toLowerCase()) ?? null
  const settled = await settleDeployment(pending, retry, dryRun)
  if (settled) return settled

  if (retry) {
    // The retry found a record after all (queued/building) -- this is a slow
    // deploy, not a missing one. Keep waiting for it the normal way.
    return {
      ...result,
      phase: 'awaiting-deploy',
      resolved: { prNumber: pending.prNumber, outcome: 'waiting' },
      message: `PR #${pending.prNumber} merged ${minutesSinceMerge} min ago, deployment ${retry.readyState} (found on retry)`,
    }
  }

  // No record for this exact SHA, even after a retry. If a LATER deployment
  // has already gone READY since this merge, main has moved past this SHA
  // for good (ticket #7241): Vercel skipped building it, most likely a rapid
  // follow-up push superseding the queued build, and no amount of further
  // waiting will ever produce a record for it. Leaving the pending row in
  // place in that case blocks every future cycle -- merges, the out-of-band
  // sweep, everything -- on a deployment that will never appear. Evidence:
  // PR #1030 (de5353d) halted the engine from ~17:51 UTC to past 22:00 this
  // way while 14 later commits deployed fine and 7 already-merged tickets
  // sat stranded at `verified`. Self-clearing here does not lose anything:
  // the merge is still on `main` (part of every later deployment's history),
  // it just never got its own dedicated build.
  const supersededBy = findSupersedingDeployment(deployments, pending.mergedAt, pending.mergeSha)
  if (supersededBy) {
    console.warn(
      `${LOG} PR #${pending.prNumber} (${pending.mergeSha.slice(0, 7)}) has no deployment record, but `
      + `${(supersededBy.sha ?? supersededBy.uid).slice(0, 7)} deployed READY ${minutesSinceMerge} min after `
      + `the merge -- treating as superseded, not stuck, and clearing the pending row so the engine resumes.`,
    )
    if (!dryRun) await kvDel(KEYS.pending)
    return {
      ...result,
      phase: 'superseded-self-cleared',
      resolved: { prNumber: pending.prNumber, outcome: 'no-deploy-record' },
      message:
        `PR #${pending.prNumber} merged ${minutesSinceMerge} min ago, never got its own deployment record, but `
        + `a later commit (${(supersededBy.sha ?? supersededBy.uid).slice(0, 7)}) shipped READY -- self-cleared `
        + `the pending row instead of blocking the engine`,
    }
  }

  console.error(
    `${LOG} PR #${pending.prNumber} (${pending.mergeSha.slice(0, 7)}) has NO Vercel deployment record at all `
    + `${minutesSinceMerge} min after merge, even after a retry. Nothing shipped, so nothing is being rolled back.`,
  )

  await escalate(
    'no-deploy',
    KEYS.noDeployRecord(pending.mergeSha),
    `[xdipx] release engine: PR #${pending.prNumber} merged but never deployed`,
    emailShell(
      'A merge to main has no Vercel deployment record at all',
      [
        ['PR', `#${pending.prNumber}`],
        ['Merge SHA', pending.mergeSha],
        ['Minutes since merge', String(minutesSinceMerge)],
      ],
      `<p>The release engine merged this PR and polled for a production deployment matching `
      + `<code>${escapeHtml(pending.mergeSha)}</code>, retrying once, but Vercel has no deployment record for that `
      + `SHA in any state: not queued, not building, not errored, simply absent. Production never moved off the `
      + `previous commit, so nothing shipped and nothing was rolled back or reverted. This usually means the `
      + `GitHub-to-Vercel deploy hook did not fire for this push. Check the Vercel deployments list for this SHA `
      + `and retrigger a deploy if needed. The merge is still on <code>main</code> and the pending row is `
      + `untouched, so the engine will finish the job automatically the moment a real deployment appears.</p>`,
    ),
    dryRun,
  )

  return {
    ...result,
    phase: 'no-deploy-record',
    resolved: { prNumber: pending.prNumber, outcome: 'no-deploy-record' },
    message:
      `PR #${pending.prNumber} merged ${minutesSinceMerge} min ago, no Vercel deployment record for `
      + `${pending.mergeSha.slice(0, 7)} at all after a retry; escalated to the owner, left on main`,
  }
}

function isTerminalFailure(state: string): boolean {
  return state === 'ERROR' || state === 'CANCELED' || state === 'DELETED'
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

async function applySuccess(pending: PendingMerge, smoke: SmokeResult, dryRun: boolean): Promise<ReleaseCycleResult> {
  const result = baseResult(dryRun)
  const errors: string[] = []

  if (!dryRun && pending.ticketId !== null) {
    try {
      await transitionSuggestion(pending.ticketId, 'applied', 'system', {
        note: smoke.evidence,
        links: [{ kind: 'pr', ref: pending.prUrl, state: 'merged' }],
      })
    } catch (err) {
      // A ticket that is not in `verified` (a docs PR, a revert, an owner move)
      // is a 409 here and is not a release failure: the code is live and smoke
      // passed. Record it and move on.
      const msg = err instanceof Response ? `${err.status} ${await err.text()}` : String(err)
      console.warn(`${LOG} could not apply ticket #${pending.ticketId}: ${msg}`)
      errors.push(msg)
    }
  }

  if (!dryRun) {
    await markPrLinksMerged(pending)
    await kvDel(KEYS.pending)
  }

  return {
    ...result,
    phase: 'applied',
    resolved: { prNumber: pending.prNumber, outcome: 'applied', evidence: smoke.evidence },
    message: `PR #${pending.prNumber} deployed and smoke-clean`,
    errors,
  }
}

/**
 * Mitigate, then make it durable.
 *
 * Order is deliberate: re-promoting the previous READY deployment puts a
 * healthy build in front of shoppers in seconds. The revert PR that follows is
 * the durable fix and goes through CI and the protected classifier like any
 * other change; it only skips the QA verdict, because there is no QA verdict
 * to have for a machine-generated tree restore.
 */
async function failAndRollback(pending: PendingMerge, evidence: string, dryRun: boolean): Promise<ReleaseCycleResult> {
  const result = baseResult(dryRun)
  const errors: string[] = []
  console.error(`${LOG} release of PR #${pending.prNumber} FAILED: ${evidence}`)

  if (dryRun) {
    return {
      ...result,
      phase: 'rolled-back',
      resolved: { prNumber: pending.prNumber, outcome: 'rolled-back', evidence },
      message: `[dry-run] would re-promote and open ${REVERT_BRANCH_PREFIX}${pending.prNumber}`,
    }
  }

  // 1. Instant mitigation.
  let promotedTo = 'none'
  const previous = await findPreviousReadyDeployment(pending.mergeSha)
  if (previous) {
    const promoted = await promoteDeployment(previous.uid)
    if (promoted.ok) {
      promotedTo = `${previous.uid} (${promoted.via})`
    } else if (promoted.alreadyCurrent) {
      // Vercel says the "previous" deployment is already the live one. That
      // is not a failed mitigation, it confirms production was already
      // sitting there -- nothing new ever made it to production for this
      // merge, so there was nothing to mitigate away from.
      promotedTo = `${previous.uid} (already the current production deployment, nothing new had shipped)`
    } else {
      promotedTo = `failed: ${promoted.error}`
      errors.push(`re-promote failed: ${promoted.error}`)
    }
  } else {
    errors.push('no previous READY production deployment to re-promote')
  }

  // 2. Circuit breaker counts every rollback, whether or not the promote worked.
  const day = utcDay()
  const rollbacks = await kvIncr(KEYS.rollbacks(day))

  // 3. Durable revert PR.
  const branch = `${REVERT_BRANCH_PREFIX}${pending.prNumber}`
  let revertUrl = ''
  const revert = await createRevertBranch({
    badSha: pending.mergeSha,
    branch,
    base: 'main',
    message: `revert: PR #${pending.prNumber} failed post-deploy smoke\n\n${evidence}`,
    context: 'release-engine',
  })
  if (revert.ok) {
    const opened = await openPullRequest({
      title: `revert: PR #${pending.prNumber} failed post-deploy smoke`,
      head: branch,
      base: 'main',
      body:
        `The release engine merged #${pending.prNumber}, the production deploy went out, and the post-deploy smoke failed.\n\n`
        + `Evidence:\n\n> ${evidence}\n\n`
        + `Production was already re-promoted to ${promotedTo}. This PR restores the tree from before the bad squash and will be merged by the engine once CI is green. It skips the QA verdict, never CI and never the protected-path classifier.`,
      context: 'release-engine',
    })
    if (opened.ok) revertUrl = opened.data.htmlUrl
    else errors.push(`could not open the revert PR: ${opened.error}`)
  } else {
    errors.push(`could not create the revert branch: ${revert.error}`)
  }

  // 4. Bounce the ticket and, at attempt 3, block and escalate.
  await bounceTicket(pending.ticketId, evidence, null, false)

  // 5. Circuit breaker.
  if (shouldTripCircuit(rollbacks)) {
    await setReleaseEngineEnabled(false)
    await escalate(
      'circuit',
      `release-engine:circuit:${day}`,
      '[xdipx] release engine circuit breaker tripped, auto-merge is OFF',
      emailShell(
        'Two rollbacks in one day, so the release engine turned itself off',
        [
          ['Rollbacks today', String(rollbacks)],
          ['Last PR', `#${pending.prNumber}`],
          ['Evidence', evidence.slice(0, 400)],
        ],
        `<p><code>release_engine_enabled</code> is now <strong>false</strong>. Agent PRs wait for you exactly as they did before the engine existed. Flip it back on in /admin once you know what broke.</p>`,
      ),
      false,
    )
  }

  await markPrLinksState(pending, 'reverted')
  await kvDel(KEYS.pending)

  return {
    ...result,
    ok: false,
    phase: 'rolled-back',
    resolved: { prNumber: pending.prNumber, outcome: 'rolled-back', evidence },
    message: `PR #${pending.prNumber} rolled back (promoted ${promotedTo}${revertUrl ? `, revert ${revertUrl}` : ''})`,
    errors,
  }
}

/**
 * Send a ticket back for another fix attempt, and block it once it has burned
 * MAX_TICKET_ATTEMPTS. The bounce edge (`verified -> in_progress`, actor
 * `system`) increments the attempt itself; the block is a second hop because
 * the transition map has no `verified -> blocked` edge, deliberately.
 */
async function bounceTicket(
  ticketId: number | null,
  lastError: string,
  pr: PullRequestSummary | null,
  dryRun: boolean,
  suppressAttemptIncrement = false,
): Promise<void> {
  if (ticketId === null) return
  if (dryRun) {
    console.log(`${LOG} [dry-run] would bounce ticket #${ticketId}${suppressAttemptIncrement ? ' (no attempt spent)' : ''}: ${lastError}`)
    return
  }
  let attemptCount = 0
  try {
    const row = await transitionSuggestion(ticketId, 'in_progress', 'system', {
      lastError: lastError.slice(0, 2000),
      ...(pr ? { links: [{ kind: 'pr', ref: pr.htmlUrl, state: 'open' }] } : {}),
      ...(suppressAttemptIncrement ? { suppressAttemptIncrement: true } : {}),
    })
    attemptCount = row.attemptCount
  } catch (err) {
    const msg = err instanceof Response ? `${err.status}` : String(err)
    console.warn(`${LOG} could not bounce ticket #${ticketId} (${msg})`)
    return
  }

  if (!shouldBlockForAttempts(attemptCount)) return
  await blockExhaustedTicket(ticketId, attemptCount, lastError)
}

/**
 * Block a ticket that has burned every fix attempt, and tell the owner once.
 *
 * Split out of bounceTicket because the engine's own `verified -> in_progress`
 * bounce is not the only one that spends an attempt: QA's `in_review ->
 * in_progress` FAIL bounce walks the same attempt-incrementing edge from inside
 * the R-QA routine, which has no path to `blocked` and no escalation channel.
 * Three docs promised this block happened for any third failure; only the
 * engine's path implemented it, so a ticket QA failed three times cycled dev ->
 * QA -> dev forever and took one of the dev pass's three claim slots with it
 * every time. maybeSweepExhaustedTickets is the backstop for every other
 * bouncer; this is the shared tail both call.
 */
async function blockExhaustedTicket(
  ticketId: number,
  attemptCount: number,
  lastError: string,
): Promise<void> {
  try {
    await transitionSuggestion(ticketId, 'blocked', 'system', {
      note: `blocked after ${attemptCount} fix attempts`,
      lastError: lastError.slice(0, 2000),
    })
  } catch (err) {
    console.warn(`${LOG} could not block ticket #${ticketId}`, err)
  }

  const ticket = await getTicket(ticketId).catch(() => null)
  const recentErrors = (ticket?.links ?? [])
    .filter((l) => l.kind === 'note')
    .slice(0, 3)
    .map((l) => l.ref)
  await escalate(
    'attempts',
    `release-engine:ticket:${ticketId}`,
    `[xdipx] ticket #${ticketId} is blocked after ${attemptCount} attempts`,
    emailShell(
      'A ticket burned every fix attempt and is now blocked',
      [
        ['Ticket', `#${ticketId}`],
        ['Attempts', String(attemptCount)],
        ['Summary', (ticket?.suggestion.suggestion ?? '').slice(0, 200)],
      ],
      `<p>Latest error:</p><pre style="white-space:pre-wrap;font-size:13px;">${escapeHtml(lastError.slice(0, 800))}</pre>
${recentErrors.length > 0 ? `<p>Recent notes:</p><ul>${recentErrors.map((e) => `<li>${escapeHtml(e.slice(0, 200))}</li>`).join('')}</ul>` : ''}
<p>Unblock it in /admin when you have decided what to do.</p>`,
    ),
    false,
  )
}

// ---------------------------------------------------------------------------
// Small DB helpers (reads and link writes only; the engine never writes a valve
// except its own kill switch in the circuit breaker)
// ---------------------------------------------------------------------------

// #7308: same degrade as addTicketLinks in team.server.ts (#7150). Without
// migration 092's unique index, the targeted onConflictDoNothing throws
// SQLSTATE 42P10, which this function used to swallow into a console.warn --
// quieter than the 500 team.server.ts had, since this writer never throws at
// all, so the link row was just silently never written. Retry with a plain
// insert on that specific error; any other error keeps the existing warn.
export async function addTicketLink(
  ticketId: number,
  link: { kind: string; ref: string; state?: string },
): Promise<void> {
  const row = {
    suggestionId: ticketId,
    kind: link.kind.slice(0, 12),
    ref: link.ref,
    state: link.state ? link.state.slice(0, 16) : null,
  }
  try {
    await db.insert(suggestionLinks).values(row).onConflictDoNothing({
      target: [suggestionLinks.suggestionId, suggestionLinks.kind, suggestionLinks.ref],
    })
  } catch (err) {
    if (!isMissingConflictTarget(err)) {
      console.warn(`${LOG} could not add ${link.kind} link to ticket #${ticketId}`, err)
      return
    }
    try {
      await db.insert(suggestionLinks).values(row)
    } catch (retryErr) {
      console.warn(`${LOG} could not add ${link.kind} link to ticket #${ticketId}`, retryErr)
    }
  }
}

async function markPrLinksMerged(pending: PendingMerge): Promise<void> {
  await markPrLinksState(pending, 'merged')
}

async function markPrLinksState(pending: PendingMerge, state: string): Promise<void> {
  if (pending.ticketId === null) return
  try {
    await db
      .update(suggestionLinks)
      .set({ state: state.slice(0, 16), updatedAt: new Date() })
      .where(
        and(
          eq(suggestionLinks.suggestionId, pending.ticketId),
          eq(suggestionLinks.kind, 'pr'),
          eq(suggestionLinks.ref, pending.prUrl),
        ),
      )
  } catch (err) {
    console.warn(`${LOG} could not update link state for ticket #${pending.ticketId}`, err)
  }
}

/**
 * The ONLY pipeline_settings write in this module, and it only ever turns the
 * engine off. There is no code path here that enables anything.
 */
async function setReleaseEngineEnabled(value: false): Promise<void> {
  try {
    const { setPipelineSettingAudited } = await import('~/lib/settings.server')
    await setPipelineSettingAudited(
      'release_engine_enabled',
      String(value),
      'system',
      'release-engine:circuit-breaker',
    )
    console.error(`${LOG} circuit breaker: release_engine_enabled set to false`)
  } catch (err) {
    console.error(`${LOG} could not flip release_engine_enabled off`, err)
  }
}
