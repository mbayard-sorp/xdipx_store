// Pricing batch recompute cron handler.
// Registered in server/cron.ts as GET/POST /cron/pricing-batch-recompute.
// Schedule: 0 7 * * * UTC (02:00 ET / 03:00 EDT).
// See vercel.json for the registered schedule.
//
// Two behaviours worth knowing about:
//
//  1. A failure here used to be a console.error and a 500, nothing else. Prod
//     console output is swallowed (handleError routes to Sentry), so the
//     scheduled pass could die without anyone hearing: on 2026-07-28 the 07:00
//     run produced nothing and was only rescued by hand at 14:48, and on
//     2026-07-29 nothing ran at all. The first anyone knew was an audit days
//     later. It now captures to Sentry, files a deduped ticket, and emails the
//     owner. (An earlier version of this comment said both days wrote no rows;
//     07-28 did write 4,705, just seven hours late and only because a human
//     noticed. That is the failure this alarm is for.)
//  2. The pricing-ops agent can POST here to catch up a missed run. Catch-up
//     runs pass trigger='batch_catchup' so they are distinguishable from the
//     scheduled 07:00 pass. That distinction is the whole point: while both
//     wrote trigger='batch', every late rescue reset the agent's 26-hour
//     look-back, so a dead daily cron looked like a healthy every-other-day one.
//  3. It used to prune aged-out pricing_audit_log noise on the way out. That
//     moved to /cron/pricing-audit-prune (below, 07:15 UTC): a DELETE of up to
//     20,000 rows was competing for the same 300s budget the recompute needs to
//     finish the catalog, which is budget contention on the money path in
//     service of pure housekeeping. Retention is unchanged.

import type { Request, Response } from 'express'

/** Products a healthy full-catalog recompute is expected to consider. */
const EXPECTED_MIN_PRODUCTS = 800

/**
 * Wall-clock budget for one invocation, against the 300s global maxDuration in
 * vercel.json. The 60s margin covers the in-flight page, response
 * serialization, and the continuation kick. A walk that hits this stops at a
 * page boundary with its cursor persisted, rather than being SIGKILLed
 * mid-catalog and leaving no trace, which is what starved 2,349 SKUs for
 * seventeen days.
 */
const RECOMPUTE_BUDGET_MS = 240_000

/**
 * Ceiling on self-scheduled continuations per UTC day. A persistent Shopify
 * outage must not spin; once this is spent the coverage floor is what escalates.
 */
const MAX_CONTINUATIONS_PER_DAY = 8

/**
 * Lock TTL, seconds. Must exceed the budget so the 07:00 pass and a pricing-ops
 * catch-up can never both hold a cursor and double-apply on the money path.
 */
const RECOMPUTE_LOCK_TTL_SECONDS = 295

/**
 * Bound on how long `kickContinuation` waits for its outbound request to
 * actually leave this process, not for the next slice to finish running.
 * Sized well under the ~60s margin this handler has left after
 * RECOMPUTE_BUDGET_MS (240s) against the 300s vercel.json maxDuration, so
 * confirming dispatch never risks this invocation itself overrunning.
 */
const KICK_DISPATCH_TIMEOUT_MS = 10_000

export async function handlePricingBatchRecompute(req: Request, res: Response): Promise<void> {
  const body = (req.body ?? {}) as { trigger?: unknown }
  const asked = String(body.trigger ?? req.query['trigger'] ?? '')
  const trigger =
    asked === 'batch_catchup'      ? ('batch_catchup' as const)
    : asked === 'batch_continuation' ? ('batch_continuation' as const)
    : asked === 'manual'             ? ('manual' as const)
    : ('batch' as const)

  // A continuation resumes today's checkpoint; so does a catch-up, so the agent's
  // one daily rescue finishes the walk instead of restarting the same head.
  const resume = trigger === 'batch_continuation' || trigger === 'batch_catchup'

  const { kvSetNX, kvDel, kvGet, kvSet } = await import('../app/lib/kv.server.js')
  const lockKey = 'lock:pricing-batch-recompute'
  const acquired = await kvSetNX(lockKey, String(Date.now()), RECOMPUTE_LOCK_TTL_SECONDS)
  if (!acquired) {
    res.json({ ok: true, trigger, skipped: 'locked' })
    return
  }

  try {
    const { recomputeCatalog, isPartialBatchDay, getRecentBatchDayCounts } =
      await import('../app/lib/pricing-apply-v2.server.js')
    const result = await recomputeCatalog({ trigger, budgetMs: RECOMPUTE_BUDGET_MS, resume })

    // A run that "succeeds" while pricing almost nothing is the quiet version
    // of the same failure, so name it instead of reporting ok on a stub. Measured
    // against the day's cumulative total, not this invocation's slice, or every
    // continuation would look like a stub.
    if (result.done && result.dayTotal > 0 && result.dayTotal < EXPECTED_MIN_PRODUCTS) {
      console.warn(
        `[cron:pricing-batch-recompute] only ${result.dayTotal} variants priced today (expected >= ${EXPECTED_MIN_PRODUCTS})`,
      )
    }

    // A hardcoded floor (EXPECTED_MIN_PRODUCTS) misses a run that finishes
    // well above it but still far below the catalog's actual daily baseline
    // (see isPartialBatchDay's doc comment: the 2026-08-30..09-02 streak
    // logged 1,154-2,138 rows against a 3,000-5,900+ baseline, clearing 800
    // every day while still being partial). Compare against the trailing
    // baseline instead so that class of silent partial run gets a
    // distinguishable log line, same as the pricing-ops daily sweep looks for.
    if (result.done && result.dayTotal > 0) {
      try {
        const baseline = await getRecentBatchDayCounts(7)
        if (isPartialBatchDay(result.dayTotal, baseline)) {
          console.warn(
            `[cron:pricing-batch-recompute] PARTIAL RUN: ${result.dayTotal} variants priced today vs trailing baseline [${baseline.join(', ')}]`,
          )
        }
      } catch (err) {
        console.warn('[cron:pricing-batch-recompute] partial-run baseline check failed (ignored):', err)
      }
    }

    if (result.done) {
      // Lets the 15-minute watchdog stand down for the rest of the day
      // without reading the cursor from Neon.
      await kvSet(batchDoneKey(utcDayNow()), '1', 36 * 60 * 60).catch(() => {})
      await sendAutopilotDigest().catch(err =>
        console.error('[cron:pricing-batch-recompute] digest failed (ignored):', err))

      // Nightly `sale:active` tag sweep (ticket #17601): keeps the `on-sale`
      // smart collection matching the live catalog now that it is tag-ruled
      // instead of ruled on the "Discontinued" pricing-group key. Runs here,
      // once today's walk is done, rather than as its own scheduled surface —
      // see app/lib/sale-tag-sweep.server.ts. Already fails closed internally;
      // the outer catch is belt-and-braces.
      const { runLiveSaleTagSweep } = await import('../app/lib/sale-tag-sweep.server.js')
      await runLiveSaleTagSweep().catch(err =>
        console.error('[cron:pricing-batch-recompute] sale-tag sweep failed (ignored):', err))

      // Nightly `shelf:<type>` tag sweep (ticket #17678): keeps every active
      // and draft product's shelf tag matching its real type, and derives
      // one for a Discontinued product that never got a shelf tag at all.
      // See app/lib/shelf-tag-sweep.server.ts. Already fails closed
      // internally; the outer catch is belt-and-braces.
      const { runLiveShelfTagSweep } = await import('../app/lib/shelf-tag-sweep.server.js')
      await runLiveShelfTagSweep().catch(err =>
        console.error('[cron:pricing-batch-recompute] shelf-tag sweep failed (ignored):', err))
    }

    let continued = false
    if (!result.done) {
      const kickKey = `pricing-batch:continuations:${new Date().toISOString().slice(0, 10)}`
      const spent = Number((await kvGet<string>(kickKey)) ?? 0)
      if (spent < MAX_CONTINUATIONS_PER_DAY) {
        await kvSet(kickKey, String(spent + 1))
        continued = await kickContinuation()
      } else {
        console.warn('[cron:pricing-batch-recompute] continuation cap spent; coverage floor will escalate')
      }
    }

    res.json({ ok: true, trigger, continued, ...result })
  } catch (err) {
    console.error('[cron:pricing-batch-recompute]', err)
    await alertPricingFailure(err, trigger)
    res.status(500).json({ error: String(err), trigger })
  } finally {
    // Release before the TTL so the continuation is not blocked by our own lock.
    await kvDel(lockKey).catch(() => {})
  }
}

/**
 * Kick for the next slice, awaited just long enough to confirm the request
 * was actually dispatched (`KICK_DISPATCH_TIMEOUT_MS`), not to the next
 * slice's completion.
 *
 * A bare `void fetch(...)` used to return instantly here, so the serverless
 * instance could freeze or be reclaimed before the request ever left the
 * process: the self-continuation chain would just die with nothing to catch
 * it until the watchdog's next stale check, 20 minutes away. Awaiting with a
 * bound closes that gap without making this invocation wait out the next
 * slice's own budget.
 *
 * Preferred over extra vercel.json entries at fixed offsets: those would race
 * this invocation while it still holds its own budget, and they add two more
 * scheduled surfaces that can silently go missing, which is the original bug.
 */
export async function kickContinuation(): Promise<boolean> {
  const origin = process.env['APP_URL'] ?? process.env['VERCEL_URL']
  const secret = process.env['CRON_SECRET']
  if (!origin || !secret) {
    console.warn('[cron:pricing-batch-recompute] no APP_URL/CRON_SECRET; cannot self-continue')
    return false
  }
  const base = origin.startsWith('http') ? origin : `https://${origin}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), KICK_DISPATCH_TIMEOUT_MS)
  try {
    await fetch(`${base}/cron/pricing-batch-recompute`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cron-secret': secret },
      body: JSON.stringify({ trigger: 'batch_continuation' }),
      signal: controller.signal,
    })
    return true
  } catch (e) {
    // Hitting our own timeout still means the request was sent -- the next
    // slice runs under its own lock whether or not we stayed to see its
    // response. Any other failure (DNS, connection refused, etc.) means the
    // request never went out at all.
    if (e instanceof Error && e.name === 'AbortError') return true
    console.warn('[cron:pricing-batch-recompute] continuation kick failed:', e)
    return false
  } finally {
    clearTimeout(timer)
  }
}

/**
 * How stale today's batch-cursor checkpoint must be before the watchdog below
 * treats the self-continuation chain as dead rather than still walking.
 * Sized well above the ~4-5 minute gap between continuations under normal
 * operation (the 2026-09-26 incident's own continuations landed at
 * 07:05/07:10/07:14/07:18), so a live walk never trips it, but short enough
 * that a dead chain is caught in well under an hour instead of the 7+ hours
 * it took a human to notice by hand.
 */
const WATCHDOG_STALL_MS = 20 * 60 * 1000
/** vercel.json schedules the recompute at 07:00 UTC. */
const BATCH_START_HOUR_UTC = 7
const batchDoneKey = (day: string) => `pricing-batch:done:${day}`
const utcDayNow = () => new Date().toISOString().slice(0, 10)

/**
 * Backstop for the self-continuation chain above. `kickContinuation` used to
 * fire its next slice with an un-awaited `fetch` from a function that
 * returned immediately after, so the serverless instance could freeze before
 * the request was ever dispatched, silently dropping the rest of the day's
 * walk with nothing to catch it (2026-09-26: 4 continuations ran cleanly,
 * then nothing, for 7+ hours until pricing-ops manually caught it up).
 * `kickContinuation` now awaits a bounded dispatch confirmation
 * (`KICK_DISPATCH_TIMEOUT_MS`), which closes that specific gap, but
 * confirming the request left the process is not the same as confirming the
 * next slice actually ran: a dispatched request can still be dropped by
 * Vercel routing, hit a cold-start timeout, or crash before it ever acquires
 * the lock.
 *
 * So this still runs on its own schedule (registered separately in
 * vercel.json), reads the same durable checkpoint the chain writes, and when
 * it finds today's walk undone and stale, alerts the owner the same way
 * `alertPricingFailure` does AND resumes the walk itself with a normally
 * awaited call, run to completion — this invocation is not itself already
 * deep into its own budget the way the handler above is when it fires its
 * kick.
 */
export async function handlePricingBatchWatchdog(_req: Request, res: Response): Promise<void> {
  try {
    // Neon-free early exits (docs/store-team/neon-burn-runbook.md). The walk
    // starts at 07:00 UTC, so before then there is no today's cursor to stall;
    // once it reports done there is nothing left to watch.
    const now = new Date()
    const { kvGet } = await import('../app/lib/kv.server.js')
    if (now.getUTCHours() < BATCH_START_HOUR_UTC) {
      res.json({ ok: true, skipped: 'before-batch' })
      return
    }
    if ((await kvGet(batchDoneKey(utcDayNow()))) != null) {
      res.json({ ok: true, skipped: 'done-today' })
      return
    }

    const { utcDay, getPricingBatchCursorAgeMs } = await import('../app/lib/pricing-apply-v2.server.js')
    const day = utcDay()
    const ageMs = await getPricingBatchCursorAgeMs(day)
    if (ageMs == null || ageMs < WATCHDOG_STALL_MS) {
      res.json({ ok: true, skipped: ageMs == null ? 'not-stalled' : 'fresh', ageMs })
      return
    }

    // One owner alert per stalled day, not one per 15-minute tick while it
    // stays stalled.
    const { kvSetNX } = await import('../app/lib/kv.server.js')
    const alerted = await kvSetNX(`pricing-batch:stall-alerted:${day}`, '1', 24 * 60 * 60)
    if (alerted) {
      await alertPricingStall(ageMs)
    }

    const origin = process.env['APP_URL'] ?? process.env['VERCEL_URL']
    const secret = process.env['CRON_SECRET']
    let resumed = false
    if (origin && secret) {
      const base = origin.startsWith('http') ? origin : `https://${origin}`
      try {
        const r = await fetch(`${base}/cron/pricing-batch-recompute`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-cron-secret': secret },
          body: JSON.stringify({ trigger: 'batch_continuation' }),
        })
        resumed = r.ok
      } catch (err) {
        console.error('[cron:pricing-batch-watchdog] resume fetch failed:', err)
      }
    } else {
      console.warn('[cron:pricing-batch-watchdog] no APP_URL/CRON_SECRET; cannot resume')
    }

    res.json({ ok: true, stalled: true, ageMs, alerted, resumed })
  } catch (err) {
    console.error('[cron:pricing-batch-watchdog]', err)
    res.status(500).json({ error: String(err) })
  }
}

async function alertPricingStall(ageMs: number): Promise<void> {
  const minutes = Math.round(ageMs / 60_000)

  try {
    const { Sentry } = await import('../app/lib/sentry.server.js')
    Sentry.captureMessage(
      `pricing batch recompute stalled: no checkpoint progress for ${minutes} min`,
      { level: 'warning', tags: { cron: 'pricing-batch-watchdog', severity: 'P1' } },
    )
  } catch (e) {
    console.error('[cron:pricing-batch-watchdog] Sentry capture failed (ignored):', e)
  }

  try {
    const { fileDetectionTicket, makeDedupeKey, priorityFromSeverity } =
      await import('../app/lib/detection-tickets.server.js')
    await fileDetectionTicket({
      detector: 'pricing-batch-watchdog',
      // Undated: one open conversation per stall, like the failure ticket above.
      dedupeKey: makeDedupeKey('pricing', 'batch-stall'),
      priority: priorityFromSeverity('P1'),
      category: 'other',
      kind: 'code',
      suggestion:
        `The pricing batch recompute's self-continuation chain went quiet for ${minutes} minutes `
        + 'with today unfinished (pricing_batch_cursor done:false, no checkpoint progress). The '
        + 'watchdog is attempting one resume now. If this keeps recurring, the self-continuation '
        + "kick in kickContinuation() needs a durable dispatch path of its own, not just this backstop.",
    })
  } catch (e) {
    console.error('[cron:pricing-batch-watchdog] ticket filing failed (ignored):', e)
  }

  try {
    const { sendOwnerEmail, escapeHtml } = await import('../app/lib/owner-alerts.server.js')
    await sendOwnerEmail(
      '[P1] xdipx pricing batch recompute stalled',
      `<p>The pricing batch recompute stopped self-continuing ${escapeHtml(String(minutes))} minutes ago with today's catalog walk still unfinished.</p>
       <p>The watchdog is resuming it now. Prices already computed today are unaffected; the rest of the catalog keeps yesterday's price until the walk finishes.</p>`,
      { escalation: 'pricing-report' },
    )
  } catch (e) {
    console.error('[cron:pricing-batch-watchdog] owner email failed (ignored):', e)
  }
}

/**
 * Autopilot's replacement for the approval queue: once the day's walk is
 * complete, one email listing every applied change over the digest threshold
 * and every reject or apply error. Sent only in autopilot mode; the other
 * modes still have a queue to read. Empty days send nothing.
 */
async function sendAutopilotDigest(): Promise<void> {
  const { getPricingDigest, getDigestMinDelta, utcDay } =
    await import('../app/lib/pricing-apply-v2.server.js')
  const { getApprovalModeV2 } = await import('../app/lib/pricing-admin.server.js')
  if ((await getApprovalModeV2()) !== 'autopilot') return

  const minDelta = await getDigestMinDelta()
  const digest = await getPricingDigest(utcDay(), minDelta)
  if (digest.bigMoves.length === 0 && digest.problems.length === 0) return

  const { sendOwnerEmail, escapeHtml } = await import('../app/lib/owner-alerts.server.js')
  const money = (n: number) => `$${n.toFixed(2)}`
  const pct = (n: number) => `${n > 0 ? '+' : ''}${Math.round(n * 100)}%`
  const line = (r: { sku: string | null; productType: string | null; oldSell: number; newSell: number; deltaPct: number; marginAfter: number | null; rationale: string | null }) =>
    `<tr><td>${escapeHtml(r.sku ?? '?')}</td><td>${escapeHtml(r.productType ?? '')}</td>`
    + `<td>${money(r.oldSell)} → ${money(r.newSell)}</td><td>${pct(r.deltaPct)}</td>`
    + `<td>${r.marginAfter == null ? '' : Math.round(r.marginAfter * 100) + '%'}</td>`
    + `<td>${escapeHtml((r.rationale ?? '').slice(0, 120))}</td></tr>`
  const table = (rows: typeof digest.bigMoves) =>
    `<table cellpadding="4" style="border-collapse:collapse;font-size:12px"><tr><th>SKU</th><th>Type</th><th>Price</th><th>Δ</th><th>Margin</th><th>Why</th></tr>${rows.slice(0, 200).map(line).join('')}</table>`

  const html =
    `<p>Pricing autopilot, ${digest.day}: ${digest.applied} changes applied, ${digest.rejected} rejected, ${digest.errors} apply errors.</p>`
    + (digest.bigMoves.length
      ? `<h3>Moves of ${Math.round(minDelta * 100)}% or more (${digest.bigMoves.length})</h3>${table(digest.bigMoves)}`
      : '')
    + (digest.problems.length
      ? `<h3>Rejected or failed (${digest.problems.length})</h3><p>A reject is a floor or MAP hard stop the engine refused to cross; an apply error is a Shopify write that failed.</p>${table(digest.problems)}`
      : '')
    + `<p>Nothing here needs a click. Change the rules on /admin/pricing if the numbers are wrong.</p>`

  await sendOwnerEmail(
    `xdipx pricing digest ${digest.day}: ${digest.bigMoves.length} big moves, ${digest.problems.length} problems`,
    html,
    { escalation: 'pricing-report' },
  )
}

/**
 * Sentry, then a ticket, then the owner email. Each is independently guarded so
 * a failure in one cannot suppress the others. Same shape as the notebook and
 * homepage healthchecks.
 */
async function alertPricingFailure(err: unknown, trigger: string): Promise<void> {
  const detail = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err)

  try {
    const { Sentry } = await import('../app/lib/sentry.server.js')
    Sentry.captureException(
      err instanceof Error ? err : new Error(`pricing batch recompute failed: ${detail}`),
      { tags: { cron: 'pricing-batch-recompute', severity: 'P1', trigger } },
    )
  } catch (e) {
    console.error('[cron:pricing-batch-recompute] Sentry capture failed (ignored):', e)
  }

  try {
    const { fileDetectionTicket, makeDedupeKey, priorityFromSeverity } =
      await import('../app/lib/detection-tickets.server.js')
    await fileDetectionTicket({
      detector: 'pricing-batch',
      // Undated: one open conversation until the recompute is healthy again.
      dedupeKey: makeDedupeKey('pricing', 'batch-recompute'),
      priority: priorityFromSeverity('P1'),
      category: 'other',
      kind: 'code',
      suggestion:
        'The pricing batch recompute (/cron/pricing-batch-recompute, 07:00 UTC) threw and wrote no '
        + 'pricing rows.\n\nEvery product keeps whatever price it already had, and the pricing-ops '
        + 'sweep can only catch up once per day.\n\nError:\n'
        + detail.slice(0, 1200),
    })
  } catch (e) {
    console.error('[cron:pricing-batch-recompute] ticket filing failed (ignored):', e)
  }

  try {
    const { sendOwnerEmail, escapeHtml } = await import('../app/lib/owner-alerts.server.js')
    await sendOwnerEmail(
      '[P1] xdipx pricing batch recompute failed',
      `<p>The ${trigger === 'batch_catchup' ? 'catch-up' : '07:00 UTC scheduled'} pricing recompute threw before writing any rows.</p>
       <pre style="font-family:monospace;white-space:pre-wrap;font-size:12px;">${escapeHtml(detail.slice(0, 1500))}</pre>
       <p>Prices are unchanged from the last successful run. The daily pricing sweep will attempt one catch-up.</p>`,
      // Not money-path-down: prices are stale, not wrong, and nobody is blocked
      // from buying. A genuinely broken purchase path is the checkout probe's.
      { escalation: 'pricing-report' },
    )
  } catch (e) {
    console.error('[cron:pricing-batch-recompute] owner email failed (ignored):', e)
  }
}

/**
 * Audit-log retention, on its own budget.
 *
 * Split out of the recompute handler on 2026-09-02. `prunePricingAuditLog`
 * deletes up to PRUNE_CHUNK rows, and it ran after the full variant walk inside
 * the same 300s function — so on exactly the days the recompute most needed its
 * remaining margin, housekeeping was spending it. Retention policy itself is
 * unchanged (PRICING_AUDIT_RETENTION_DAYS).
 */
export async function handlePricingAuditPrune(_req: Request, res: Response): Promise<void> {
  try {
    const { prunePricingAuditLog } = await import('../app/lib/pricing-apply-v2.server.js')
    const pruned = await prunePricingAuditLog()
    res.json({ ok: true, pruned })
  } catch (err) {
    console.error('[cron:pricing-audit-prune]', err)
    res.status(500).json({ error: String(err) })
  }
}
