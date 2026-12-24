/**
 * Records what keeps Neon compute awake, in KV and never in Neon.
 *
 * Neon bills from the first query until about five minutes after the last one
 * (docs/store-team/neon-burn-runbook.md). Vercel's runtime logs only show
 * requests that print a line, so a route that quietly queries is invisible
 * there. This hooks the one place every query passes through, the Neon HTTP
 * driver's fetch, and writes one hash field per caller per five-minute window:
 *
 *   key    neon:touch:<UTC day>
 *   field  "<HH:MM window>|<caller>"      e.g. "14:15|POST /webhooks/inventory-update"
 *   value  "<HH:MM:SS.mmm> <first table>" e.g. "14:16:03.181 pipeline_settings"
 *
 * A window whose previous window is empty is a wake, and the earliest value in
 * it names the caller that caused it. Each instance reports a caller once per
 * window, so a busy page costs one KV round trip, not one per query.
 *
 * Callers are reduced to a route shape. Query strings, slugs, ids, tokens and
 * SQL parameters are never stored.
 *
 * Server-only.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { neonConfig } from '@neondatabase/serverless'
import { isKvConfigured, kvHashSetNX } from './kv.server'

const WINDOW_MS = 5 * 60_000
const TTL_SECONDS = 14 * 24 * 3600
/** Longest a query waits for the log write that runs beside it. */
const MAX_WAIT_MS = 300

// The Express bundle and the React Router build each carry their own copy of
// this module, so the request scope and the memo live on globalThis.
const g = globalThis as unknown as {
  __neonCaller?: AsyncLocalStorage<string>
  __neonSeen?: { window: string; callers: Set<string> }
}
const scope = (g.__neonCaller ??= new AsyncLocalStorage<string>())

export function neonTouchKey(now: Date): string {
  return `neon:touch:${now.toISOString().slice(0, 10)}`
}

/** Start of the five-minute window, "HH:MM" UTC. */
export function neonTouchWindow(now: Date): string {
  return new Date(Math.floor(now.getTime() / WINDOW_MS) * WINDOW_MS).toISOString().slice(11, 16)
}

/** Prefixes whose second segment is a fixed route name, not a slug or an id. */
const NAMED_PREFIXES = new Set(['cron', 'webhooks', 'mcp', 'admin', 'api'])

/** Method plus route shape. Anything that could be a slug, id or token becomes "*". */
export function callerLabel(method: string, url: string): string {
  const path = (url.split(/[?#]/)[0] ?? '/').replace(/\.data$/, '')
  const parts = path.split('/').filter(Boolean)
  const safe = (s: string) => (/^[a-z][a-z._-]{0,48}$/i.test(s) ? s : '*')
  const head = parts[0]
  if (!head) return `${method} /`
  const out = [safe(head)]
  if (parts.length > 1) {
    if (NAMED_PREFIXES.has(head)) {
      out.push(safe(parts[1]!))
      if (parts.length > 2) out.push(head === 'api' && parts[1] === 'team' ? safe(parts[2]!) : '*')
    } else {
      out.push('*')
    }
  }
  return `${method} /${out.join('/')}`
}

/** First table named in the statement. Reads the SQL text only, never the parameters. */
export function firstTable(body: unknown): string {
  if (typeof body !== 'string') return '?'
  const params = body.indexOf('"params":')
  const sqlText = params > 0 ? body.slice(0, params) : body
  return /\b(?:from|into|update)\s+(?:\\?")?([a-z_][a-z0-9_]*)/i.exec(sqlText)?.[1] ?? '?'
}

/** Runs a request with its caller label attached, so queries under it can name it. */
export function withNeonCaller<T>(method: string, url: string, fn: () => T): T {
  return scope.run(callerLabel(method, url), fn)
}

function currentCaller(): string {
  const caller = scope.getStore() ?? `process ${(process.argv[1] ?? 'unknown').split('/').pop()}`
  const env = process.env['VERCEL_ENV'] ?? 'local'
  return env === 'production' ? caller : `[${env}] ${caller}`
}

/** Records one query. Never throws. */
export async function noteNeonTouch(body: unknown, now: Date = new Date()): Promise<void> {
  try {
    const day = neonTouchKey(now)
    const window = neonTouchWindow(now)
    const caller = currentCaller()
    const windowId = `${day}|${window}`
    if (g.__neonSeen?.window !== windowId) g.__neonSeen = { window: windowId, callers: new Set() }
    if (g.__neonSeen.callers.has(caller)) return
    g.__neonSeen.callers.add(caller)
    await kvHashSetNX(day, `${window}|${caller}`, `${now.toISOString().slice(11, 23)} ${firstTable(body)}`, TTL_SECONDS)
  } catch {
    // Bookkeeping only: a failed log write must never affect the query.
  }
}

/**
 * The driver's fetch, with the log write running beside the query. It is
 * awaited (bounded) because work left over after a Vercel response is dropped.
 */
export async function loggedNeonFetch(url: string, init?: RequestInit): Promise<Response> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const logged = Promise.race([
    noteNeonTouch(init?.body),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, MAX_WAIT_MS) }),
  ]).finally(() => clearTimeout(timer))
  const [res] = await Promise.all([fetch(url, init), logged])
  return res
}

/** Called by db.server.ts. neonConfig is global, so this covers every neon() client. */
export function installNeonWakeLog(): void {
  if (process.env['NODE_ENV'] === 'test' || !isKvConfigured()) return
  neonConfig.fetchFunction = loggedNeonFetch
}
