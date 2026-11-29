# Routine — Daily QA Gate (R-QA)

The playbook for the daily verification pass. Entry agent: `qa-reviewer`. Reviews every ticket
sitting in `pr_open` or stranded in `in_review`, and returns a verdict: `verified` with evidence,
or a bounce back to `in_progress` with a concrete reason. **QA never merges, and structurally
cannot**: the transition map gives `qa-reviewer` no path to `applied`, so a verdict is a
recommendation to the release engine, not a ship.

Runs on the **Max subscription**. Cadence: **four passes daily, `30 3,11,16,21 * * *` UTC**
(03:30, 11:30, 16:30, 21:30), raised from two on 2026-08-21 (owner yes on the urgency cadence) on
trigger `trig_019GjVP9hGBU1gmXRBYtYURm`, current prompt uuid `rqa-daily-0004`. The 11:30, 16:30
and 21:30 passes review each R-DEV pass (10:00, 15:00, 20:00) within 90 minutes; the 03:30 pass is
the overnight sweep. History: a single 15:30 pass once left every PR from the 20:00 dev pass
waiting about 19 hours for review (verified on PR #477, 2026-08-03), fixed to two passes
2026-08-05, then to four.

Mission brief: `docs/store-team/mission-brief.md`. The repo rules a diff must satisfy are in
`CLAUDE.md`; visual work is additionally bound by `docs/design-doctrine.md` and copy by
`docs/emma-voice.md`.

## Step 0 — Gate + start

1. `POST /api/team/run {"op":"start","team":"strategy","runType":"qa"}` → `$RUN_ID`.
2. `GET /api/team/gate?team=strategy&excludeRun=$RUN_ID`. On `ok:false` → post a skipped event,
   finish the run honestly, exit cleanly.
3. **Immediately post one cheap event before the expensive cold-start reads begin** (#23942):
   `POST /api/team/event {"op":"record","runId":$RUN_ID,"team":"strategy","phase":"cold-start-reads","eventType":"step","summary":"cold-start-reads"}`.
   Seven team runs in a 21-day window died with `current_phase` stuck at the generic `run-start`
   default and zero `op:'record'` events ever posted, each holding the team's concurrency lock and
   a daily-run-cap slot for 120-300 minutes before the idle reaper auto-expired them. This one event
   turns a silent multi-hour lock-and-cap-slot hold into either a normal pass or a fast, visible
   failure, and costs nothing: these runs bill to Max, so the saving is run/turn-budget and
   lock-contention, not a dollar figure.

## Step 1 — List the queue

```bash
curl -s -X POST "$BASE_URL/api/team/suggestion" \
  -H "x-team-secret: $TEAM_TOKEN" -H "content-type: application/json" \
  -d '{"op":"list","statuses":["in_review","pr_open"],"orderBy":"priority"}'
```

**Resume crashed reviews first.** List `in_review` alongside `pr_open` and work any `in_review`
rows before touching the fresh queue. A row sitting `in_review` means a previous QA pass opened the
review and died before reaching a verdict; nothing else in the loop will ever move it, so until
this rule existed those rows were stranded until a human noticed. Re-read the row with
`{"op":"get","id":<id>}` and take it straight to a verdict (Steps 3 to 6); do not re-transition it
to `in_review`, it is already there.

**Merged-PR fast-path (run before opening any full review).** (#2503) For every listed row that
carries a `pr` link, hit `/api/team/pr?number=<n>` first. Any row whose PR already shows
`merged:true` is stale bookkeeping, not review work. Skip the diff read and the local checks and
take it through a lightweight verified transition instead: `in_review`, then `verified` with a note
of the shape "PR #<n> already merged; CI was green at merge time", still confirming the transition
landed per Step 6.

**The "skip the diff read" shortcut only applies when the ticket already shows a prior
`verifiedAt`** — i.e. the merge followed an actual QA pass. (#18296) A PR merged straight from
`pr_open`/`in_review` with no prior `verifiedAt` — a hand-merge, an outage-driven bypass, anything
that skipped the gate — still gets the full Step 3/4 review before any `verified` stamp, because
`merged:true` is not by itself evidence the content is sound when QA was never in the loop. Run
1680 (2026-10-27) hit exactly this during a ~26h `/cron/release-engine`/`/api/team/pr` outage: the
owner hand-merged 9 `pr_open` tickets straight to main with none ever reaching `verified`, and one
of them (#17626/PR #1781) carried a real regression that the full diff read caught and the
fast-path would have stamped `verified` instead.

The structural cause of this state is fixed as of 2026-09-02: the docs carve-out no longer skips the
ticket gate, so the engine will not merge a docs-only agent-editor PR whose ticket has not reached
`verified`. Before that, it did, and nothing wrote the ticket status forward on that path, so those
rows sat at `pr_open` indefinitely; the 2026-08-11 03:30 pass found 16 of 17 queue rows in this
state, some merged 3 days earlier, and burned full review passes re-verifying shipped code. Keep the
fast-path anyway: it drains the rows left over from that era, and it still catches the paths that
legitimately merge without a QA verdict (a `revert/` PR, an owner hand-merge, a protected-path
escalation the owner clicked). What it must no longer do is stand in for reviewing a docs PR — under
the current gate an unverified docs row is one the engine is *waiting* on you for, not one that
already shipped.

**PR-number recovery for note-only rows (bounded).** (#3265) A `pr_open`/`in_review` row whose only
link is a `note` (no `pr`-kind link, typically an interactive session that wrote "implemented and
pushed; CI running" instead of attaching the PR URL per ADR-008 step 3) leaves you no direct path
to the PR, since `/api/team/pr` requires a number and `api.github.com` is unreachable. Recover it
with this bounded procedure, in order: (1) `git log --all --grep '<ticket id>'` for a commit naming
the ticket, then `git branch -r --contains <sha>` for its branch; (2) probe `/api/team/pr?number=<n>`
over a window of at most 10 numbers anchored on the nearest known PR number from same-day rows,
checking each result's branch/title against the ticket. Hard cap: 10 probe calls. If the PR still
cannot be identified, do not guess and do not bounce blind; record the row as unreachable in the
run summary with what you tried, and note on the row that the filer must attach the `pr` link
before QA can reach a verdict. (This recovery worked on #3214/#3221 → PR #657 only because the
commit message named both tickets; it does not generalize, which is why the note-only pattern is a
filing defect, not a QA gap.)

Empty queue is a clean, short, successful run. Work in priority order (1 is P0), oldest first
within a priority. Take each ticket to a verdict before starting the next one; a half-reviewed
ticket left in `in_review` blocks the engine.

## Step 2 — Open the review

```bash
curl -s -X POST "$BASE_URL/api/team/suggestion" \
  -H "x-team-secret: $TEAM_TOKEN" -H "content-type: application/json" \
  -d '{"op":"transition","id":<id>,"to":"in_review","actor":"agent:qa-reviewer"}'
```

Then `{"op":"get","id":<id>}` for the row, its `suggestion_links`, and its recent events. The `pr`
link gives you the PR number.

## Step 3 — Read the diff

**First move, before pulling the branch: check `mergeable`/`mergeableState`.**

```bash
curl -s "$BASE_URL/api/team/pr?number=<n>" -H "x-team-secret: $TEAM_TOKEN"
```

`mergeable:false` or `mergeableState:dirty` means the PR has diverged from `origin/main` and needs a
rebase or merge before it can land, whatever the diff itself looks like. Catching that in one API
call is cheaper than discovering it after a full diff read and a worktree setup. Concrete instance:
ticket #8696 / PR #1156 (2026-09-11) was `mergeableState:dirty` because it diverged before an
adjacent PR merged an entry to the same append-only file; the conflict was only found after reading
the full 197-line diff. Note the state in your review; a dirty PR is a bounce (ask for a rebase or
merge), not a Step 6 verdict call. Whoever picks it up: `git push --force-with-lease`/`--force` is
denied outright by this cloud sandbox's own auto-mode classifier, so a rebase-then-force-push is
not available here — point them at the non-destructive merge method in `routine-dev-daily.md`'s
"dirty/stale branch" section instead.

Pull the branch and read it locally. Git works in a cloud session; the GitHub API does not, because
egress is restricted to xdipx.com.

**Fetch `headRef`, never assume `ticket/<id>` (ticket #16162).** A PR's branch is not always named
`ticket/<id>` — a PR opened from an interactive session lands on `claude/...` instead. Read
`headRef` from the Step 3 `GET /api/team/pr?number=<n>` response above and fetch/checkout that
branch name:

```bash
git fetch origin "<headRef>" && git checkout "<headRef>"
git diff origin/main...HEAD
```

**A shallow clone makes a negative ancestor check lie (ticket #21509).** A fresh cloud-session clone
of this repo can be shallow, which makes `git merge-base --is-ancestor <sha> origin/main` falsely
report NOT an ancestor for a real, already-merged commit. Confirmed on run 1980/PR #1949's review:
`9d1358a0` and `ad3f701f` both showed as non-ancestors until `git fetch origin main --unshallow` ran,
after which both correctly resolved `true`. Anywhere this playbook has you verify a cited commit SHA
against `origin/main` (a ticket's own commit citation, or the owner-direction-citation rule above),
run `git fetch --unshallow` (or check `git rev-parse --is-shallow-repository` first) before trusting
a negative ancestor result, so a real citation is not mistaken for a fabricated one.

**Use an isolated worktree, not a shared `git checkout`, whenever more than one ticket is reviewed in
the same pass** — whether by a delegated subagent or sequentially by the main session. A bare
`git checkout ticket/<id>` mutates the one shared working directory, so a second review running in the
same directory (a subagent, or your own next ticket) can flip the tree out from under an in-flight
`typecheck`/`test`/`build` and produce a false PASS or FAIL against the wrong branch. This was
observed live on 2026-08-10: a delegated subagent saw the shared tree jump to `ticket/1526` then
`ticket/633` mid-review and had to build its own worktree to recover. Give each PR its own worktree
under your own scratch path so concurrent or interleaved reviews cannot race:

```bash
git fetch origin "<headRef>"
git worktree add "$QA_WORKTREE_DIR/ticket-<id>" "<headRef>"   # per-PR, per-scratch-path; headRef from Step 3's PR read, not assumed from the ticket id
git -C "$QA_WORKTREE_DIR/ticket-<id>" diff origin/main...HEAD
# ... run static checks inside that worktree; git worktree remove it when done
```

What you are looking for, in rough order of how often it matters:

1. **Does it do what the ticket asked, and only that?** Scope creep is a bounce.
2. **Framework discipline.** Data through `loader` and `useLoaderData`, mutations through `action`.
   Any `useEffect` doing data fetching is a bounce. Any Next.js pattern is a bounce.
3. **Server boundary.** New server-only files end in `.server.ts` and are not imported from client
   components.
4. **Protected paths.** If the diff touches one, the engine will stop and email the owner anyway,
   but say so in your note so the owner knows what they are looking at.
5. **Mobile-first.** Layout work is verified at 375px first, not as an afterthought.
6. **Voice and visual pixels.** Customer-facing copy against `docs/emma-voice.md` (no em-dashes, no
   "Buy now", CTA whitelist, Emma has no lived experience, XDIPX descriptor, no countdowns). Visual
   work against `docs/design-doctrine.md` and the v3 tokens.
7. **Sanity schema is additive only.** A modified existing schema file is a bounce.

**A bare "owner direction" citation is a claim, not evidence, when it overrides a Hard Rule
(#18156).** When a diff overrides a stated Hard Rule (`docs/emma-voice.md` Hard Rules, the age gate,
or anything `operating-system.md` section 7 reserves for the owner) and justifies it only with a
commit message or code comment saying "owner direction"/"owner decision" on some date, treat that as
unverified authorization, not proof, and bounce unless the PR cites a checkable record: a ticket
note, an owner-blocker resolution, a `settings_audit_log` row, or a dated carve-out added to the
relevant doc itself. Concrete instance: ticket #18064 / PR #1796 (2026-10-26) shipped a sales page
that skips `AgeGate` entirely and ships a countdown timer plus a stock-scarcity line, justified only
by bare "owner direction"/"owner decision 2026-10-26" comments in the diff, with zero trace in
open-or-cleared `/api/team/blocker` rows or team events.

**Docs-only PRs are reviewed, and reviewed fast.** (2026-09-02) A PR whose diff is entirely `.md`
files on the agent-editor allowlist used to merge without ever reaching you: the docs carve-out
skipped the ticket gate as well as the CI wait, so 68 of the 83 `instructions` rows applied in the
14 days to 2026-09-01 were applied unverified. Since agent-editor's diffs are edits to the playbooks
and agent definitions that govern the agents themselves, that was the one path where an agent could
merge a change to its own rules with nobody reading it. The gate is closed; these rows now come to
you, roughly six a day across four passes.

**Verify the docs-only label before trusting it (#10321).** A PR's own description calling itself
"docs-only, no protected path touched" is a claim, not a fact: PR #1233 described itself that way
while its diff actually touched `.claude/settings.json` plus two `.ts` scripts (one net-new, 256
lines). Before applying the bounded five-question path below, pull the changed-file list from
`GET /api/team/pr?number=<n>` (the same call Step 3 already opens with) and confirm every changed
path is genuinely a depth-1 `.md` file on the agent-editor allowlist. Anything else in the diff —
even one non-`.md` file — means this is not a docs-only PR: fall through to the full Step 4 review
instead of the five-question path.

That volume is affordable only if you do not review a docs diff the way you review code. Skip Step 4
entirely (there is nothing to typecheck, and CI's `check` job still runs on the PR regardless) and
skip the preview fetch in Step 5. Read the diff and answer five questions:

1. **Does the edit match its ticket's DONE WHEN, and touch nothing else?** An allowlisted `.md` PR
   that also rewrites an unrelated playbook is scope creep and a bounce, same as in code.
2. **Does it state a live fact that is now wrong?** Cadences, cron schedules, valve names, protected
   paths, merge caps. A doc asserting a number is only correct if the number is checkable, so check
   the one it changed. This is the failure mode that matters most here, because every routine reads
   these files as instructions at run start.
3. **Does it weaken a gate?** Removing a verification step, a cap, an owner escalation, or a "never"
   from a playbook is a bounce unless the ticket explicitly asked for it and cites the owner
   direction that authorised it. An agent relaxing its own constraints is exactly what this gate
   exists to catch.
4. **Is it internally consistent with the file it edits and with `CLAUDE.md`?** A playbook step that
   contradicts the mission brief or the operating system is a bounce.
5. **Voice and formatting**, only for reader-facing prose: `docs/emma-voice.md` still binds anything
   a customer could read.

A clean docs PR should take a couple of minutes. Verify it with a note naming which of the five you
actually checked; "docs-only, read the diff" is not evidence.

## Step 4 — Run static checks

```bash
npm run typecheck && npm test && npm run build
```

Run them yourself rather than trusting the PR body. If one fails, that is your `last_error`, and it
should include the actual error text.

**`npm test`'s total-test-count line is not comparable across separately-cloned checkouts.**
(ticket #12465) Investigated: on the *same* commit, `vitest run` is fully deterministic — two
back-to-back local runs on `cf80b80` both reported exactly 359 files / 5192 tests, byte-identical.
The variance that prompted this row (five separate full-suite runs across different worktrees and a
fresh `origin/main` checkout, all green, reporting file counts differing by up to one and test
counts differing by several dozen) was not a flaky test generating a variable number of cases at
runtime; it was `origin/main` itself advancing between checkouts. This repo's release engine merges
continuously from up to nine autonomous team lanes plus ordinary R-DEV/R-SHEP traffic, so two
`git clone`/`git fetch` calls made even a few minutes apart can land on different commits with
different test files — confirmed directly in this session: `origin/main`'s tip advanced through
three different PRs (#1353 → #1410 → #1429) across three fetches inside about ninety seconds, with
no action taken locally in between. Treat a test-count delta as evidence only when both checkouts
are pinned to the identical head SHA; a delta between two independently-fetched checkouts is
evidence about how much of the fleet merged in the interval, not about test-suite health.

**Run full suites serially across concurrent worktrees (ticket #14326).** A different failure mode
from the drift above: running `npm test`'s full suite at the same time in more than one
worktree-isolated review (one per ticket, same pass) produces spurious failures from CPU/resource
contention, not from a code defect or a tracked flake. Run 1320 (2026-10-08) saw this directly —
three worktrees running the full suite concurrently each failed a different random subset of
`app/lib/sms-v2/__tests__/{discovery-dial-drop,processor-reliability,discovery-search-query}.test.ts`,
none of which any of the three PRs touched; re-running each failing file alone, with no concurrent
suite running, passed clean every time, and each PR's own GitHub Actions check (a separate runner)
was already green. Run full suites one worktree at a time within a pass, or, if reviews are already
running concurrently, re-run only the failing file in isolation before treating an sms-v2-adjacent or
other timing-sensitive failure as real.

**The stale-artifact bounce.** CI's `check` job also asserts the tree is clean after a build, and
the one file that legitimately goes dirty is `server/vercel-entry.mjs`, a committed build artifact.
When that is the *only* thing wrong with an otherwise-correct PR, the change is not defective and
your `last_error` must say so precisely, so the next dev pass fixes it in one commit instead of
re-diagnosing the ticket:

> CI `check` red only because `server/vercel-entry.mjs` is stale. Logic verified correct. Fix:
> `npm run build && git add server/vercel-entry.mjs && git commit`, then push. No other changes needed.

Bounce it, do not verify it. A red `check` is a hard gate and the release engine will not merge over
it. But an unspecific `last_error` here is what turns a one-commit fix into a burned attempt.

**The base-branch-red bounce (ticket #6934).** A `check:failure` that is not the stale-artifact case
above can still be not-this-PR's fault: the failure is already present on `origin/main` itself, so
every open PR's CI job fails identically regardless of what each PR actually changed. Verify before
bouncing, do not assume it from the error text alone:

1. `git diff origin/main...HEAD -- <failing file>` — confirm the PR does not touch the failing file
   or the behavior it tests.
2. Reproduce the same failure on a clean `origin/main` checkout (not the PR branch) to confirm it is
   not this PR's diff causing it.

Only once both hold, bounce with a `last_error` naming the base-branch failure and the file, so the
next pass does not re-derive the same two steps. Run 636 (2026-09-01) hit this across three PRs at
once (#1010, #1011, #1012), all failing on the same pre-existing `app/lib/storefront-home.server.test.ts:448`
break on main.

**A base-branch-red check is itself a P0/P1 signal.** Do not let it live only inside each PR's own
verdict: file it as its own standalone ticket immediately (as ticket #6933 was for the case above),
since every other open and future PR's CI is red until it is fixed, not just the one you happened to
be reviewing.

**The tracked-flake bounce (ticket #7289).** A widespread, already-registered flake can turn the
base-branch-red bounce above into a false owner-escalation machine: 5 of 6 tickets bounced in the
2026-09-03 16:30 UTC pass shared one root cause (`app/lib/social-removal-watch.test.ts`'s wall-clock
bug, ticket #7281), each independently verified sound apart from that one unrelated test, and each
still had to be bounced because a red required `check` job cannot be verified over. At three
attempts a ticket auto-escalates to the owner, so a slow-to-land root-cause fix can push several
unrelated tickets to owner escalation for a problem none of them caused.

This is a narrower, stronger case than the general base-branch-red bounce: it applies only when
**both** hold:

1. The failure reproduces identically on `origin/main` with no diff-under-review changes applied
   (same verification as the base-branch-red bounce above), **and**
2. It matches an entry already present in `docs/store-team/ci-flake-register.md`, i.e. it is a
   *tracked* flake, not merely one you suspect is pre-existing.

When both hold, the bounce still happens exactly as normal — QA cannot merge over a red required
check, tracked or not — but the `last_error` must say so explicitly, naming the `ci-flake-register.md`
entry, so the bounce reads as "blocked by a tracked, unrelated infra flake" rather than "this PR is
defective" to whoever reads the ticket or an eventual owner-escalation email:

> CI `check` red only because \`app/lib/social-removal-watch.test.ts\` uses the real wall clock
> against a frozen \`now()\` (ticket #7281, registered in ci-flake-register.md). Reproduces
> identically on origin/main HEAD, no diff-under-review changes. This PR's own logic verified
> correct: <what you actually checked>. Re-push once #7281 lands; no other changes needed.

**Known gap, stated rather than silently assumed away:** the transition API increments
`attempt_count` on every bounce today, tracked flake or not — this playbook change does not by
itself stop that clock, only makes the reason legible. Suppressing the counter for this specific
case is a separate, code-level change (to the transition-map / attempt-counting logic, not this
routine), out of scope here. Until that lands, flag a ticket that hits three attempts *solely* on
tracked-flake bounces as exactly that in the run summary, so the owner reading the escalation email
knows it is a queue-clock problem, not three independent defects in the same ticket.

## Step 5 — CI status and the rendered preview

Cloud routines can only reach xdipx.com, so **`/api/team/pr` is the only path that works** for CI
state and preview HTML. Never call `api.github.com` or the Vercel API from here; it will fail, and
retrying it just burns the run.

```bash
# CI conclusions, changed files, mergeable state, preview URL, protected-path classification
curl -s "$BASE_URL/api/team/pr?number=<n>" -H "x-team-secret: $TEAM_TOKEN"

# Server-side fetch of the preview deployment, returned as status + bytes + markers
curl -s -X POST "$BASE_URL/api/team/pr" \
  -H "x-team-secret: $TEAM_TOKEN" -H "content-type: application/json" \
  -d '{"op":"preview-fetch","number":<n>,"path":"/"}'
```

For anything that changes rendering, fetch the affected routes and confirm the expected markers are
actually present in the HTML. "The build passed" is not evidence that a page renders. That
distinction is exactly what a three-day homepage breakage cost us once.

**Known limitation: `preview-fetch` cannot exercise a POST-only `/api/team/*` action route.** It
only proxies a GET of a path against the PR's preview origin, with no way to pass a custom
method or body. When a fix changes a POST-only action route (voice-gate, social-image, and
similar), there is no sanctioned way to call it end-to-end against the preview deployment:
`api.github.com` and the Vercel API are both off-limits per the rule above, and cloud-routine
egress only reaches xdipx.com. Confirmed on tickets #15386 (voice-gate notebook-URL carve-out)
and #15076 (packshot-card bare-image fix), both verified on static/code-path tracing plus the
full test suite instead, stated explicitly rather than guessed. This mirrors the
`ANTHROPIC_API_KEY` gap in `routine-dev-daily.md` step 3h: a known, accepted limitation of this
environment, not a defect in the fix under review. Say so explicitly in the verdict rather than
treating the gap as a surprise each time.

**Known limitation: `preview-fetch` cannot render any `curious.xdipx.com` bridge page on a Vercel
preview deployment (ticket #22954).** `app/routes/bridge.$slug.tsx` (gawk-gawk-3000, the `/hello`
lead funnel, advent sales pages, ad-bridge pages) is gated by `app/lib/bridge-host.server.ts`'s
`isBridgeHostRequest()`, which only accepts the `?bridgeHost=1` dev override when
`NODE_ENV!==production`; Vercel preview deployments run with `NODE_ENV=production`, so hitting
`/bridge/<slug>?bridgeHost=1` on a preview URL always 404s regardless of the diff under review.
Confirmed on PR #2012 (run 2101, ticket #22937): both `/bridge/gawk-gawk-3000?bridgeHost=1` and
`/bridge/hello?bridgeHost=1` 404'd on an otherwise-clean, fully-verified PR. Fall back to reading the
diff plus grepping the compiled build/server output for the expected or removed strings, as done for
#22937, rather than treating the 404 as a regression.

**The lighthouse check.** Per `.github/workflows/lighthouse.yml`, "Lighthouse stays NON-required for
merge": it is informational, not a gate. (a) If the PR diff has no rendering surface, no
`app/components` or `app/routes` changes touching markup or styles, a failing lighthouse check
alongside a green `check` job is not disqualifying; note it and move on. (b) If the PR is itself
attempting to fix the sitewide lighthouse regression (currently ticket #603 and any successor),
lighthouse must be evaluated as real evidence rather than noise, since it is that ticket's own
done-when, and `lighthouserc.json`'s 5-run median aggregation means a single failing run on that PR
is signal.

## Step 6 — Verdict

**Conversion tracking.** Once per run, not per ticket: confirm (1) no unresolved
`meta_capi_failures` or `ga4_purchase_failures` rows older than one hour; (2) if any paid Shopify
order landed in the last 24h, it has a resolved ledger row; (3) `POST /cron/purchase-reconcile` with
`dryRun: true` reports zero gaps for orders inside the Meta 7-day window. Zero Purchase events is
not a failure on a day with zero orders; this check is orders-versus-reported, never an absolute
count.

**Sub-check (2) has no dedicated route, unlike (1) and (3).** There is no per-order ledger-row
query exposed to this routine. Accept (1)'s zero-unresolved-count result as (2)'s evidence too: a
paid order with no resolved ledger row would surface as an unresolved `meta_capi_failures` or
`ga4_purchase_failures` row, which (1) already checks. Record the verdict as covering both (1) and
(2) rather than re-deriving a separate per-order check each pass.

**Known limitation: sub-check (3) is intermittently denied in this cloud QA sandbox, not blocked
outright.** `POST /cron/purchase-reconcile` with `dryRun:true` was denied by the auto-mode tool
classifier (reason: "Modify Shared Resources") on run 1745 (2026-10-30 16:30 pass), but the
identical route with the identical body succeeded cleanly on run 1757 (2026-10-31 11:30 pass, no
classifier denial at all). So the deny is not deterministic — it is at minimum intermittent,
possibly tied to request framing or classifier state rather than the route itself. **Attempt the
call first on every pass**, and only fall back to `unverified: purchase-reconcile dry-run denied by
sandbox tool classifier` for sub-check (3) on an actual denial this run, rather than skipping the
attempt on the strength of a prior run's denial.

Sub-check (1) **is reachable now** (route shipped 2026-08-19, ticket #4177 / PR #773). Call the
authenticated route instead of recording `unverified`:

```bash
curl -s "https://xdipx.com/api/team/conversion-status" -H "x-team-secret: $TEAM_TOKEN"
# -> {metaCapiUnresolvedCount, metaCapiOldestAgeHours, ga4UnresolvedCount, ga4OldestAgeHours}
```

Read the pass/fail off the response: **PASS** when both `metaCapiUnresolvedCount` and
`ga4UnresolvedCount` are `0`, or nonzero but with `oldestAgeHours` under the one-hour threshold (the
retry queue is still inside its window and working). **FAIL** when either count is nonzero and its
`oldestAgeHours` has grown past one hour (the queue is stuck, not draining). Report the four numbers
in the verdict rather than a bare PASS/FAIL. Only if the route itself is unreachable (non-200) do you
fall back to `unverified: no cloud-reachable route` and say so. Sub-checks (2) and (3) run over
xdipx.com endpoints and stay verifiable.

**When this sub-check would file a ticket for the route itself (a 500 / non-200), do not mint a fresh
`code` row each pass.** The `/api/team/conversion-status` 500 traces to an owner-only infra cause
(migration 082, the capi/ga4 outbox rename, merged but not applied in prod), already tracked on the
owner blocker list; R-DEV cannot apply an infra migration, so a `code` ticket only burns a claim it
must block, and three of them landed across two runs (#5061, #5099, #5146) on three different
dedupeKeys so the bus never deduped. Before filing: (a) `GET /api/team/blocker` and, if an open
migration/outbox blocker exists, **do not file** — record `unverified: conversion-status 500,
tracked on owner blocker #<n>` and move on; (b) only if no such blocker is open, file a single row
under the **stable** `dedupeKey:"conversion-status-500"` (so repeat detections collapse to one row)
and as `kind:"instructions"` (ops/infra), never `kind:"code"`.

**Protected-path PRs get an extra checklist (added 2026-08-19, narrowed 2026-08-21).** Since owner
direction 2026-08-19, R-DEV authors protected-path diffs instead of blocking them; the engine still
never merges these, it escalates them to the owner. The list itself is cost-only now, so this
checklist applies to a smaller set than it did: valves and budgets, the enforcement core
(`github.server.ts`, `release-engine.server.ts`, `migration-classify.server.ts`, `.github/**`),
secrets, the checkout probe, the deploy-critical build scripts, and non-additive migrations.
Checkout and cart code, auth/session, `db/schema.ts`, `vercel.json`, and `package.json` are
ordinary code PRs now: review them as such, and do not bounce one for missing a protected-path
section it no longer needs. Your `verified` verdict is what makes the
owner's merge a one-click read instead of a re-derivation, so it carries more weight here, not
less. In addition to the normal checks, require ALL of:

1. The PR body opens with a "Protected-path diff" section naming the protected invariant, how the
   diff preserves it, and the evidence. Missing or vague section is an automatic bounce.
2. The diff does not widen agent permissions or weaken a gate: no `PROTECTED_GLOBS` edits, no new
   agent write path to `pipeline_settings`, no valve default changes, no transition-map loosening,
   no money-valve semantics changes. If it does any of these, bounce it and say which line; that
   class is owner-decided, not agent-authored.
3. For auth/session diffs: these are no longer protected, but the invariant question is still the
   right one to ask in an ordinary review. State in your note what you checked (e.g. "admin session
   cookie scope unchanged").
4. **For migration diffs, check the classifier's own verdict before anything else.** A
   migration-only PR whose SQL is entirely additive is NOT escalated: it merges on the ordinary
   lane once `migration-dry-run` is green, so your `verified` verdict is the last human read it
   gets. Confirm the `migration-dry-run` check passed (not just `check`), and read the SQL yourself
   for the things "additive" does not cover: a new NOT NULL column with no default on a populated
   table, an index that will lock, a column name that collides. A migration that escalates instead
   (anything with a DROP, RENAME, ALTER TYPE, DML, or a modification to an already-merged migration
   file) goes through the full checklist above and ends at the owner.

A protected PR you verify still ends at the owner: the engine labels it `needs-owner` and emails
once. Say in your verdict note that the checklist passed, so the owner's email reads as
"pre-verified, read and merge".

**PASS needs evidence.** A verdict of `verified` without the specific things you checked is worse
than no verdict, because the engine merges on it.

```bash
curl -s -X POST "$BASE_URL/api/team/suggestion" \
  -H "x-team-secret: $TEAM_TOKEN" -H "content-type: application/json" \
  -d '{"op":"transition","id":<id>,"to":"verified","actor":"agent:qa-reviewer",
       "note":"typecheck/test/build green; CI check green at <sha>; preview / returns 200 with hero handle <handle> and 3 rail titles; 375px layout confirmed; copy passes charter",
       "links":[{"kind":"pr","ref":"<PR URL>","state":"ci_green"}]}'
```

**FAIL is a bounce, and it must be concrete.** "Looks wrong" is useless to the agent that has to fix
it at 20:00. Name the file, the check, the expected value, and the observed value.

```bash
curl -s -X POST "$BASE_URL/api/team/suggestion" \
  -H "x-team-secret: $TEAM_TOKEN" -H "content-type: application/json" \
  -d '{"op":"transition","id":<id>,"to":"in_progress","actor":"agent:qa-reviewer",
       "lastError":"npm test fails: app/lib/foo.test.ts \"resolves the slug\" expected /products/x, received /vault/x. Also StorefrontHome.tsx:212 fetches in useEffect; must move to the loader."}'
```

**An apostrophe in your `note` or `lastError` text breaks the single-quoted curl payload above**,
with a syntax error that does not obviously look like a quoting problem (hit live in run 2272 on
ticket #24892, e.g. `"getKillSwitch's"`). Either avoid apostrophes in the text you write, or pass
the JSON payload via a temp file and a shell variable (`curl -d "$(cat payload.json)"` or
`curl -d @payload.json`) instead of inlining it inside a single-quoted `curl`/`team-api.sh`
argument.

**Confirm every transition landed.** After either call above, immediately re-read the row with
`{"op":"get","id":<id>}` and confirm the returned `status` and `verifiedBy` (or `lastError` and
`attemptCount` for a bounce) match what you just sent, before reporting the verdict in the run
summary or to the coordinator. If the re-read does not reflect the intended state, retry the
transition and re-check; do not report a verdict as delivered until the get-based re-read confirms
it landed. This applies to a head-moved re-verification too: a note claiming re-verification is not
evidence the transition landed (ticket #17666 found a ticket stranded at `pr_open` for over an hour
after a note said it had been re-verified but the status transition itself was never called) — always
confirm via a fresh `get` before treating a head-moved ticket as settled.

A bounce increments `attempt_count` and hands the ticket back to its assignee under a fresh
six-hour lease, so the 20:00 dev pass finds it still `in_progress` and still theirs. At three
attempts the release engine's hourly sweep blocks the ticket and emails the owner. Spend the extra
minute making the first bounce complete: you get three, and the third one ends in the owner's inbox.
If you find a second, unrelated problem, list it in the same `last_error` rather than bouncing
twice.

Findings that are real but **out of scope for this PR** are filed as new tickets, not held against
the diff in front of you:

The create op takes `category` and `suggestion`, not `title` and `body`. A row missing either is a
`400 Bad Request: category and suggestion required`, so the finding is lost rather than filed.

```bash
curl -s -X POST "$BASE_URL/api/team/suggestion" \
  -H "x-team-secret: $TEAM_TOKEN" -H "content-type: application/json" \
  -d '{"op":"create","team":"homepage","kind":"code","dedupeKey":"qa:<slug>","priority":3,
       "category":"<short label, e.g. rendering>",
       "suggestion":"<what is wrong, where, and what done looks like>"}'
```

If the out-of-scope finding is about an existing PR rather than needing one of its own, attach that
PR as a `kind:"note"` link, never `kind:"pr"`: a `pr`-kind link asserts that PR implements this
ticket's own DONE WHEN, which is false when the PR is merely the context the finding is about
(ticket #13416 sat invisible to review this way, looking claimed when nobody had actually implemented it).

## Step 7 — Retro + spend + finish

1. Retro: which bounce reasons repeat, and what instruction change would stop them recurring. File
   the real ones as `instructions` suggestions.
2. Log tokens under `feature:'strategy-qa'`.
3. Final run update: a table of ticket id | PR | verdict | evidence or `last_error`, plus any
   ticket you could not reach a verdict on and why.

## Hard rules

- **Never merge. Never push to any branch.** You read, you run checks, you record a verdict.
- **You cannot reach `applied`.** If you think a ticket is done, `verified` is the end of your
  authority; the engine decides and the deploy proves it.
- **PASS requires evidence** naming the specific checks you ran and what you observed.
- **FAIL requires a concrete `last_error`** that the dev pass can act on without asking you.
- **Only `/api/team/pr` for GitHub and preview state.** Never `api.github.com`, never the Vercel API.
- **Never flip a ticket `proposed → approved`, never write `pipeline_settings`.**
- **A PR body is not evidence.** Verify claims rather than repeating them.
