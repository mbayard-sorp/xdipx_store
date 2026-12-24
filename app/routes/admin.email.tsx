/**
 * /admin/email: read-only dashboard for the daily promo email program
 * (ticket #15005, owner direction 2026-10-12). Upcoming/drafted sends,
 * sent-campaign metrics with a per-block breakdown, and the email-analyst's
 * learning ledger (`decision` events).
 */
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from 'react-router'
import { useFetcher, useLoaderData } from 'react-router'
import { requireAdmin, getAdminUser } from '~/lib/session.server'
import {
  getEmailAdminData, approveEmailSend, requestEmailSendChanges,
  type EmailSendRow, type PendingCampaignRow,
} from '~/lib/email-admin.server'
import { ResponsiveTable } from '~/components/admin/ResponsiveTable'
import { pushApprovedCampaign, defaultCampaignPushDeps } from '~/lib/klaviyo-campaigns.server'
import { enqueueCampaign, sendFlowTestEmail, sendTestEmail } from '~/lib/email-sender.server'
import { flowAdminData, rememberFlowSwitch, type FlowAdminRow } from '~/lib/email-flows.server'
import { flowValveKey, isFlowId } from '~/lib/email-flows'
import { setPipelineSettingAudited } from '~/lib/settings.server'
import { KLAVIYO_RETIRED_VALVE, setKlaviyoRetiredOverride } from '~/lib/klaviyo-retire.server'
import { getPipelineSetting } from '~/lib/feed-processor.server'

export const meta: MetaFunction = () => [{ title: 'Email - xdipx Admin' }]

export async function loader({ request }: LoaderFunctionArgs) {
  await requireAdmin(request)
  const [data, flows, klaviyoRetired] = await Promise.all([
    getEmailAdminData(),
    // Before migration 140 is applied the flow tables do not exist; show the page without them.
    flowAdminData().catch((err: unknown) => {
      console.error('[admin.email] flow data unavailable', err)
      return null
    }),
    getPipelineSetting(KLAVIYO_RETIRED_VALVE).then((v) => v === 'true'),
  ])
  return { ...data, flows, klaviyoRetired }
}

/**
 * Ticket #19543: `push-campaign` turns an approved `kind:campaign` brief
 * into a Klaviyo draft, the admin-UI counterpart to
 * `scripts/push-approved-campaigns.ts`. `pushApprovedCampaign` is itself
 * valve-gated on `email_campaign_push_enabled` (default off) and draft-only;
 * this action adds no gate of its own beyond `requireAdmin`.
 *
 * Ticket #17445: the owner review loop. `approve-send` marks a drafted row
 * approved, pushing a Klaviyo draft from its stored blocks if one was not
 * pushed at draft time (valve-gated the same way). `request-changes` sends
 * a row back with a note, which `POST /api/team/email {op:'revisions'}`
 * surfaces to the daily routine. All three intents return the same shape so
 * one `useFetcher<typeof action>()` type covers every form on this page.
 */
export interface AdminEmailActionResult {
  ok: boolean
  error?: string
  result?: Awaited<ReturnType<typeof pushApprovedCampaign>>
  approved?: Awaited<ReturnType<typeof approveEmailSend>>
  revised?: Awaited<ReturnType<typeof requestEmailSendChanges>>
  message?: string
}

export async function action({ request }: ActionFunctionArgs): Promise<AdminEmailActionResult> {
  await requireAdmin(request)
  const form = await request.formData()
  const intent = String(form.get('intent') ?? '')

  if (intent === 'push-campaign') {
    const id = Number(form.get('id'))
    const suggestion = String(form.get('suggestion') ?? '')
    if (!Number.isFinite(id) || id <= 0 || !suggestion) {
      return { ok: false, error: 'bad request' }
    }
    const result = await pushApprovedCampaign({ id, suggestion }, defaultCampaignPushDeps())
    return { ok: result.pushed, result }
  }

  if (intent === 'approve-send') {
    const id = Number(form.get('id'))
    if (!Number.isFinite(id) || id <= 0) {
      return { ok: false, error: 'bad request' }
    }
    const adminUser = await getAdminUser(request)
    const approved = await approveEmailSend(id, adminUser?.email ?? 'admin')
    return approved.ok ? { ok: true, approved } : { ok: false, error: approved.error }
  }

  if (intent === 'request-changes') {
    const id = Number(form.get('id'))
    const note = String(form.get('note') ?? '')
    if (!Number.isFinite(id) || id <= 0 || !note.trim()) {
      return { ok: false, error: 'bad request' }
    }
    const revised = await requestEmailSendChanges(id, note)
    return revised.ok ? { ok: true, revised } : { ok: false, error: revised.error }
  }

  // In-house sender (migration 139). Both are owner-attended clicks; no
  // routine or cron can reach enqueueCampaign.
  if (intent === 'inhouse-test') {
    const id = Number(form.get('id'))
    const adminUser = await getAdminUser(request)
    const to = String(form.get('to') ?? '').trim() || adminUser?.email || ''
    if (!Number.isFinite(id) || id <= 0 || !to.includes('@')) return { ok: false, error: 'bad request' }
    const r = await sendTestEmail(id, to)
    return r.ok ? { ok: true, message: `Test sent to ${to}.` } : { ok: false, error: r.error }
  }

  if (intent === 'inhouse-send') {
    const id = Number(form.get('id'))
    if (!Number.isFinite(id) || id <= 0 || form.get('confirm') !== 'yes') return { ok: false, error: 'bad request' }
    const r = await enqueueCampaign(id)
    if (!r.ok) return { ok: false, error: r.error }
    const k = r.klaviyoSync ? ` Checked ${r.klaviyoSync.checked} Klaviyo profiles, ${r.klaviyoSync.suppressed} not sendable.` : ''
    return { ok: true, message: `Queued ${r.queued} (${r.alreadyQueued} already queued, ${r.suppressed} skipped as unsubscribed or suppressed).${k} Sending starts within 5 minutes.` }
  }

  // In-house flows (migration 140). Each flow's switch is an owner valve,
  // written with an audit row like every other valve flip.
  if (intent === 'flow-toggle') {
    const flow = String(form.get('flow') ?? '')
    const on = form.get('on') === 'true'
    if (!isFlowId(flow)) return { ok: false, error: 'bad request' }
    await setPipelineSettingAudited(flowValveKey(flow), on ? 'true' : 'false', 'owner', 'admin.email:flow-toggle')
    await rememberFlowSwitch(flow, on)
    return { ok: true, message: `${flow} turned ${on ? 'on' : 'off'}.` }
  }

  if (intent === 'klaviyo-retire') {
    const on = form.get('on') === 'true'
    await setPipelineSettingAudited(KLAVIYO_RETIRED_VALVE, on ? 'true' : 'false', 'owner', 'admin.email:klaviyo-retire')
    // Drop this instance's cached read so the flip applies here at once;
    // other instances pick it up within a minute.
    setKlaviyoRetiredOverride(null)
    return { ok: true, message: on ? 'Klaviyo writes stopped.' : 'Klaviyo writes resumed.' }
  }

  if (intent === 'flow-test') {
    const flow = String(form.get('flow') ?? '')
    const adminUser = await getAdminUser(request)
    const to = String(form.get('to') ?? '').trim() || adminUser?.email || ''
    if (!isFlowId(flow) || !to.includes('@')) return { ok: false, error: 'bad request' }
    const r = await sendFlowTestEmail(flow, to)
    return r.ok ? { ok: true, message: `${r.sent} test email${r.sent === 1 ? '' : 's'} sent to ${to}.` } : { ok: false, error: r.error }
  }

  return { ok: false, error: 'unknown intent' }
}

function FlowRow({ flow, ready }: { flow: FlowAdminRow; ready: boolean }) {
  const toggle = useFetcher<typeof action>()
  const test = useFetcher<typeof action>()
  const sent = flow.steps.reduce((n, s) => n + s.sent, 0)
  return (
    <li className="space-y-2 rounded-2xl border border-line bg-paper p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-sm font-medium text-ink">{flow.name}</p>
          <p className="text-xs text-ink-3">
            {flow.trigger}. {flow.kind === 'transactional' ? 'Transactional.' : 'Marketing, subscribers only.'}
            {flow.klaviyoFlowId ? ` Replaces Klaviyo flow ${flow.klaviyoFlowId}: set that to manual before turning this on.` : ' Klaviyo never sent this one.'}
          </p>
        </div>
        <toggle.Form
          method="post"
          onSubmit={(e) => {
            if (!flow.enabled && flow.klaviyoFlowId && !window.confirm(`Is Klaviyo flow ${flow.klaviyoFlowId} set to manual? If it is still live, people get both emails.`)) e.preventDefault()
          }}
        >
          <input type="hidden" name="intent" value="flow-toggle" />
          <input type="hidden" name="flow" value={flow.id} />
          <input type="hidden" name="on" value={flow.enabled ? 'false' : 'true'} />
          <button type="submit" disabled={toggle.state !== 'idle'} className={`rounded-full px-4 py-2 text-sm disabled:opacity-50 ${flow.enabled ? 'bg-ink text-paper' : 'border border-line text-ink'}`}>
            {flow.enabled ? 'On: turn off' : 'Off: turn on'}
          </button>
        </toggle.Form>
      </div>
      <p className="text-xs text-ink-2">
        {flow.active} in progress · {sent} sent in the last 30 days
      </p>
      <ResponsiveTable>
        <table className="w-full min-w-[560px] text-left text-xs">
          <thead className="text-ink-3">
            <tr>
              <th className="py-1 pr-3 font-normal">Step</th>
              <th className="py-1 pr-3 font-normal">Sent</th>
              <th className="py-1 pr-3 font-normal">Waiting</th>
              <th className="py-1 pr-3 font-normal">Opened</th>
              <th className="py-1 pr-3 font-normal">Clicked</th>
              <th className="py-1 pr-3 font-normal">Failed / skipped</th>
              <th className="py-1 pr-3 font-normal">Bounces / complaints</th>
            </tr>
          </thead>
          <tbody className="text-ink-2">
            {flow.steps.map((s) => (
              <tr key={s.flowKey} className="border-t border-line">
                <td className="py-1 pr-3">{s.flowKey.split('/')[1]}</td>
                <td className="py-1 pr-3">{s.sent}</td>
                <td className="py-1 pr-3">{s.queued}</td>
                <td className="py-1 pr-3">{s.opensUnique}</td>
                <td className="py-1 pr-3">{s.clicksUnique}</td>
                <td className="py-1 pr-3">{s.failed} / {s.skipped}</td>
                <td className="py-1 pr-3">{s.bounced} / {s.complaints}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </ResponsiveTable>
      <test.Form method="post" className="flex flex-col gap-2 md:flex-row md:items-center">
        <input type="hidden" name="intent" value="flow-test" />
        <input type="hidden" name="flow" value={flow.id} />
        <input name="to" type="email" placeholder="Test address (defaults to you)" className="rounded-full border border-line bg-paper px-3 py-2 text-sm" />
        <button type="submit" disabled={!ready || test.state !== 'idle'} className="rounded-full border border-line px-4 py-2 text-sm text-ink disabled:opacity-50">
          {test.state !== 'idle' ? 'Sending…' : `Send test (${flow.steps.length} email${flow.steps.length === 1 ? '' : 's'})`}
        </button>
      </test.Form>
      {[toggle.data, test.data].map((r, i) =>
        r ? <p key={i} className={`text-xs ${r.ok ? 'text-ink-3' : 'text-coral'}`}>{r.ok ? r.message : r.error}</p> : null,
      )}
    </li>
  )
}

function KlaviyoRetireSection({ retired }: { retired: boolean }) {
  const f = useFetcher<typeof action>()
  const confirmText = retired
    ? 'Resume writing signups, events and properties to Klaviyo?'
    : 'Stop every write to Klaviyo? Signups, unsubscribes, events and profile properties then live only in our own tables. Set every Klaviyo flow to manual first.'
  return (
    <div className="space-y-2 rounded-xl bg-paper-2 p-3">
      <p className="text-sm text-ink-2">
        {retired
          ? 'Klaviyo is retired: nothing is written to it. Reads (history, metrics, the review email fallback) still work until the API key is revoked.'
          : 'Klaviyo still receives signups, unsubscribes, events and profile properties. Our own tables get all of them too.'}
      </p>
      {f.data && 'error' in f.data && <p className="text-xs text-coral">{String(f.data.error)}</p>}
      <f.Form
        method="post"
        onSubmit={(e) => {
          if (!window.confirm(confirmText)) e.preventDefault()
        }}
      >
        <input type="hidden" name="intent" value="klaviyo-retire" />
        <input type="hidden" name="on" value={retired ? 'false' : 'true'} />
        <button type="submit" disabled={f.state !== 'idle'} className="rounded-full border border-line px-4 py-2 text-sm text-ink disabled:opacity-50">
          {retired ? 'Resume Klaviyo writes' : 'Stop writing to Klaviyo'}
        </button>
      </f.Form>
    </div>
  )
}

function FlowsSection({ flows, inhouse }: { flows: FlowAdminRow[] | null; inhouse: { valveOn: boolean; missingEnv: string[] } }) {
  if (!flows) return <p className="text-sm text-ink-3">Flow tables are not there yet. Apply migration 140 to turn this on.</p>
  return (
    <div className="space-y-3">
      <p className="text-xs text-ink-3">
        Each flow runs only while its switch and the email_inhouse_send_enabled valve are both on
        {inhouse.valveOn ? ' (the valve is on).' : ' (the valve is off, so nothing starts or sends yet).'} Test sends use a sample product.
      </p>
      <ul className="space-y-3">
        {flows.map((f) => (
          <FlowRow key={f.id} flow={f} ready={inhouse.missingEnv.length === 0} />
        ))}
      </ul>
    </div>
  )
}

function InhouseSendControls({ row, inhouse }: { row: EmailSendRow; inhouse: { valveOn: boolean; missingEnv: string[] } }) {
  const testFetcher = useFetcher<typeof action>()
  const sendFetcher = useFetcher<typeof action>()
  const approved = row.reviewStatus === 'approved'
  const d = row.delivery
  const ready = inhouse.valveOn && inhouse.missingEnv.length === 0
  return (
    <div className="space-y-2 rounded-xl bg-paper-2 p-3">
      <p className="kicker">Send with xdipx mail</p>
      {inhouse.missingEnv.length > 0 && (
        <p className="text-xs text-ink-3">Sender not configured: {inhouse.missingEnv.join(', ')}.</p>
      )}
      {!inhouse.valveOn && <p className="text-xs text-ink-3">The email_inhouse_send_enabled valve is off, so sending is disabled. Test sends still work.</p>}
      {d && (
        <p className="text-xs text-ink-2">
          {d.sent} sent · {d.queued} waiting · {d.failed} failed · {d.skipped} skipped · {d.opensUnique} opened · {d.clicksUnique} clicked · {d.bounced} bounced · {d.complaints} complaints
        </p>
      )}
      <div className="flex flex-col gap-2 md:flex-row md:items-center">
        <testFetcher.Form method="post" className="flex flex-col gap-2 md:flex-row md:items-center">
          <input type="hidden" name="intent" value="inhouse-test" />
          <input type="hidden" name="id" value={row.id} />
          <input name="to" type="email" placeholder="Test address (defaults to you)" className="rounded-full border border-line bg-paper px-3 py-2 text-sm" />
          <button type="submit" disabled={testFetcher.state !== 'idle' || inhouse.missingEnv.length > 0} className="rounded-full border border-line px-4 py-2 text-sm text-ink disabled:opacity-50">
            {testFetcher.state !== 'idle' ? 'Sending…' : 'Send test'}
          </button>
        </testFetcher.Form>
        <sendFetcher.Form
          method="post"
          onSubmit={(e) => {
            if (!window.confirm(`Send "${row.subject ?? row.campaignKey}" to everyone on the list? This can't be undone.`)) e.preventDefault()
          }}
        >
          <input type="hidden" name="intent" value="inhouse-send" />
          <input type="hidden" name="id" value={row.id} />
          <input type="hidden" name="confirm" value="yes" />
          <button type="submit" disabled={!ready || !approved || sendFetcher.state !== 'idle' || (d?.queued ?? 0) > 0} className="rounded-full bg-ink px-4 py-2 text-sm text-paper disabled:opacity-50">
            {sendFetcher.state !== 'idle' ? 'Queueing…' : approved ? 'Send to list' : 'Approve first'}
          </button>
        </sendFetcher.Form>
      </div>
      {[testFetcher.data, sendFetcher.data].map((r, i) =>
        r ? <p key={i} className={`text-xs ${r.ok ? 'text-ink-3' : 'text-coral'}`}>{r.ok ? r.message : r.error}</p> : null,
      )}
    </div>
  )
}

function pct(n: number | null): string {
  return n == null ? '—' : `${(n * 100).toFixed(1)}%`
}

function num(n: number | null): string {
  return n == null ? '—' : n.toLocaleString()
}

function money(v: string | null): string {
  return v == null ? '—' : `$${v}`
}

function StatCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-2xl border border-line bg-paper p-4">
      <p className="kicker">{label}</p>
      <p className="mt-1 font-display text-xl text-ink">{value}</p>
    </div>
  )
}

function UpcomingTable({ rows }: { rows: EmailSendRow[] }) {
  if (rows.length === 0) {
    return <p className="text-sm text-ink-3">No drafted or upcoming sends.</p>
  }
  return (
    <ResponsiveTable>
      <table className="min-w-[640px] w-full text-left text-sm">
        <thead>
          <tr className="border-b border-line text-ink-3">
            <th className="py-2 pr-4 font-medium">Send date</th>
            <th className="py-2 pr-4 font-medium">Subject</th>
            <th className="py-2 pr-4 font-medium">Audience</th>
            <th className="py-2 pr-4 font-medium">Status</th>
            <th className="py-2 font-medium">Klaviyo</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(r => (
            <tr key={r.id} className="border-b border-line last:border-0">
              <td className="py-2 pr-4 text-ink">{r.sendDate ?? '—'}</td>
              <td className="py-2 pr-4 text-ink">{r.subject ?? '—'}</td>
              <td className="py-2 pr-4 text-ink-2">{r.audience ?? '—'}</td>
              <td className="py-2 pr-4 text-ink-2">{r.status}</td>
              <td className="py-2 text-ink-2">
                {r.klaviyoCampaignId ? (
                  <a
                    href={`https://www.klaviyo.com/campaign/${r.klaviyoCampaignId}/edit`}
                    target="_blank" rel="noreferrer"
                    className="link-coral"
                  >
                    Open in Klaviyo
                  </a>
                ) : '—'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </ResponsiveTable>
  )
}

function ReviewStatusBadge({ reviewStatus }: { reviewStatus: string }) {
  const label = reviewStatus === 'changes_requested' ? 'Changes requested'
    : reviewStatus === 'approved' ? 'Approved'
    : 'Needs review'
  const cls = reviewStatus === 'changes_requested' ? 'bg-coral-soft text-coral'
    : reviewStatus === 'approved' ? 'bg-sage/15 text-sage'
    : 'bg-plum-soft text-plum'
  return <span className={`rounded-full px-2.5 py-1 text-xs font-medium ${cls}`}>{label}</span>
}

/**
 * Ticket #17445: one drafted send, full review loop. The HTML preview renders
 * in a sandboxed iframe (no scripts, no same-origin access to the admin
 * session) at 375px and desktop width so the owner sees the mobile read
 * before the wide one. A row drafted before this shipped has no stored
 * `blocks`, so `previewHtml` is null and the card says so plainly instead of
 * rendering an empty iframe.
 */
function ReviewCard({ row, inhouse }: { row: EmailSendRow; inhouse: { valveOn: boolean; missingEnv: string[] } }) {
  const approveFetcher = useFetcher<typeof action>()
  const changesFetcher = useFetcher<typeof action>()
  const approving = approveFetcher.state !== 'idle'
  const requestingChanges = changesFetcher.state !== 'idle'
  const approved = row.reviewStatus === 'approved' || approveFetcher.data?.ok === true

  return (
    <li id={row.campaignKey} className="rounded-2xl border border-line bg-paper p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="kicker">{row.sendDate ?? row.campaignKey} · #{row.id}</p>
        <ReviewStatusBadge reviewStatus={approved ? 'approved' : row.reviewStatus} />
      </div>
      <p className="text-sm font-medium text-ink">{row.subject ?? '—'}</p>

      {row.previewHtml ? (
        <div className="flex flex-col gap-3 md:flex-row md:items-start">
          <iframe
            title={`${row.campaignKey} preview, mobile width`}
            srcDoc={row.previewHtml}
            sandbox=""
            className="h-[500px] w-[375px] shrink-0 rounded-xl border border-line"
          />
          <iframe
            title={`${row.campaignKey} preview, desktop width`}
            srcDoc={row.previewHtml}
            sandbox=""
            className="h-[500px] w-full rounded-xl border border-line"
          />
        </div>
      ) : (
        <p className="text-xs text-ink-3">No stored preview for this send (drafted before the review loop shipped).</p>
      )}

      {row.reviewNotes.length > 0 && (
        <ul className="space-y-1 rounded-xl bg-paper-2 p-3">
          {row.reviewNotes.map((n, i) => (
            <li key={i} className="text-xs text-ink-2">
              <span className="text-ink-4">{n.at.slice(0, 10)}:</span> {n.note}
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-col gap-2 md:flex-row md:items-center">
        <approveFetcher.Form method="post">
          <input type="hidden" name="intent" value="approve-send" />
          <input type="hidden" name="id" value={row.id} />
          <button
            type="submit"
            disabled={approved || approving}
            className="rounded-full border border-line px-4 py-2 text-sm text-ink disabled:opacity-50"
          >
            {approved ? 'Approved' : approving ? 'Approving…' : 'Approve'}
          </button>
        </approveFetcher.Form>
        {approveFetcher.data && !approveFetcher.data.ok && (
          <span className="text-xs text-coral">{approveFetcher.data.error}</span>
        )}
        {approveFetcher.data?.approved?.ok && (
          <span className="text-xs text-ink-3">{approveFetcher.data.approved.message}</span>
        )}
      </div>

      <InhouseSendControls row={row} inhouse={inhouse} />

      <changesFetcher.Form method="post" className="flex flex-col gap-2 md:flex-row md:items-start">
        <input type="hidden" name="intent" value="request-changes" />
        <input type="hidden" name="id" value={row.id} />
        <textarea
          name="note"
          placeholder="What should change?"
          rows={2}
          className="w-full rounded-xl border border-line bg-paper p-2 text-sm text-ink md:flex-1"
        />
        <button
          type="submit"
          disabled={requestingChanges}
          className="rounded-full border border-line px-4 py-2 text-sm text-ink disabled:opacity-50"
        >
          {requestingChanges ? 'Sending…' : 'Request changes'}
        </button>
      </changesFetcher.Form>
      {changesFetcher.data && !changesFetcher.data.ok && (
        <span className="text-xs text-coral">{changesFetcher.data.error}</span>
      )}
    </li>
  )
}

function ReviewSection({ rows, inhouse }: { rows: EmailSendRow[]; inhouse: { valveOn: boolean; missingEnv: string[] } }) {
  if (rows.length === 0) {
    return <p className="text-sm text-ink-3">No drafted sends waiting on review.</p>
  }
  return (
    <ul className="space-y-4">
      {rows.map(r => <ReviewCard key={r.id} row={r} inhouse={inhouse} />)}
    </ul>
  )
}

function SentTable({ rows }: { rows: EmailSendRow[] }) {
  if (rows.length === 0) {
    return <p className="text-sm text-ink-3">No sent campaigns yet.</p>
  }
  return (
    <ResponsiveTable>
      <table className="min-w-[960px] w-full text-left text-sm">
        <thead>
          <tr className="border-b border-line text-ink-3">
            <th className="py-2 pr-4 font-medium">Sent</th>
            <th className="py-2 pr-4 font-medium">Subject</th>
            <th className="py-2 pr-4 font-medium">Recipients</th>
            <th className="py-2 pr-4 font-medium">Unique clicks</th>
            <th className="py-2 pr-4 font-medium">Click rate</th>
            <th className="py-2 pr-4 font-medium">Attributed orders</th>
            <th className="py-2 pr-4 font-medium">Attributed revenue</th>
            <th className="py-2 pr-4 font-medium">Unsubs</th>
            <th className="py-2 font-medium">Spam</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(r => (
            <tr key={r.id} className="border-b border-line last:border-0">
              <td className="py-2 pr-4 text-ink">{r.sentAt ? r.sentAt.slice(0, 10) : '—'}</td>
              <td className="py-2 pr-4 text-ink">{r.subject ?? '—'}</td>
              <td className="py-2 pr-4 text-ink-2">{num(r.metrics?.recipients ?? null)}</td>
              <td className="py-2 pr-4 text-ink-2">{num(r.metrics?.clicksUnique ?? null)}</td>
              <td className="py-2 pr-4 text-ink-2">{pct(r.metrics?.clickRate ?? null)}</td>
              <td className="py-2 pr-4 text-ink-2">{num(r.metrics?.attributedOrders ?? null)}</td>
              <td className="py-2 pr-4 text-ink-2">{money(r.metrics?.attributedRevenue ?? null)}</td>
              <td className="py-2 pr-4 text-ink-2">{num(r.metrics?.unsubscribes ?? null)}</td>
              <td className="py-2 text-ink-2">{num(r.metrics?.spamComplaints ?? null)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </ResponsiveTable>
  )
}

function ByBlockTable({ rows }: { rows: EmailSendRow[] }) {
  const withBlocks = rows.filter(r => r.metrics?.byBlock && Object.keys(r.metrics.byBlock).length > 0)
  if (withBlocks.length === 0) {
    return <p className="text-sm text-ink-3">No per-block attribution yet.</p>
  }
  return (
    <ResponsiveTable>
      <table className="min-w-[640px] w-full text-left text-sm">
        <thead>
          <tr className="border-b border-line text-ink-3">
            <th className="py-2 pr-4 font-medium">Send</th>
            <th className="py-2 pr-4 font-medium">Block</th>
            <th className="py-2 pr-4 font-medium">Orders</th>
            <th className="py-2 font-medium">Revenue</th>
          </tr>
        </thead>
        <tbody>
          {withBlocks.flatMap(r =>
            Object.entries(r.metrics!.byBlock!).map(([block, stats]) => (
              <tr key={`${r.id}-${block}`} className="border-b border-line last:border-0">
                <td className="py-2 pr-4 text-ink-3">{r.sendDate ?? r.campaignKey}</td>
                <td className="py-2 pr-4 text-ink">{block}</td>
                <td className="py-2 pr-4 text-ink-2">{num(stats.orders)}</td>
                <td className="py-2 text-ink-2">{money(stats.revenue)}</td>
              </tr>
            )),
          )}
        </tbody>
      </table>
    </ResponsiveTable>
  )
}

function PendingCampaignsSection({ rows, valveOn }: { rows: PendingCampaignRow[]; valveOn: boolean }) {
  if (rows.length === 0) {
    return <p className="text-sm text-ink-3">No approved campaign briefs waiting.</p>
  }
  return (
    <div className="space-y-3">
      {!valveOn && (
        <p className="text-xs text-ink-3">
          `email_campaign_push_enabled` is off. Pushing will not create a Klaviyo draft until the owner flips it on /admin/homepage-team.
        </p>
      )}
      <ul className="space-y-3">
        {rows.map(row => (
          <PendingCampaignCard key={row.id} row={row} />
        ))}
      </ul>
    </div>
  )
}

function PendingCampaignCard({ row }: { row: PendingCampaignRow }) {
  const fetcher = useFetcher<typeof action>()
  const pushed = row.alreadyDrafted || fetcher.data?.ok === true
  const pending = fetcher.state !== 'idle'
  return (
    <li className="rounded-2xl border border-line bg-paper p-4">
      <p className="kicker">{row.createdAt.slice(0, 10)} · #{row.id}</p>
      <p className="mt-1 whitespace-pre-wrap text-sm text-ink">{row.suggestion}</p>
      <fetcher.Form method="post" className="mt-3 flex flex-col gap-1 md:flex-row md:items-center">
        <input type="hidden" name="intent" value="push-campaign" />
        <input type="hidden" name="id" value={row.id} />
        <input type="hidden" name="suggestion" value={row.suggestion} />
        <button
          type="submit"
          disabled={pushed || pending}
          className="rounded-full border border-line px-4 py-2 text-sm text-ink disabled:opacity-50"
        >
          {pushed ? 'Drafted in Klaviyo' : pending ? 'Pushing…' : 'Push to Klaviyo draft'}
        </button>
        {fetcher.data && !fetcher.data.ok && (
          <span className="text-xs text-coral">{fetcher.data.result?.reason ?? fetcher.data.error}</span>
        )}
        {fetcher.data?.ok && fetcher.data.result?.editUrl && (
          <a href={fetcher.data.result.editUrl} target="_blank" rel="noreferrer" className="link-coral text-xs">
            Open in Klaviyo
          </a>
        )}
      </fetcher.Form>
    </li>
  )
}

export default function AdminEmail() {
  const { upcoming, sent, ledger, pendingCampaigns, campaignPushValveOn, inhouse, flows, klaviyoRetired } = useLoaderData<typeof loader>()

  const totalRecipients = sent.reduce((n, r) => n + (r.metrics?.recipients ?? 0), 0)
  const totalOrders = sent.reduce((n, r) => n + (r.metrics?.attributedOrders ?? 0), 0)
  const totalRevenue = sent.reduce((n, r) => n + parseFloat(r.metrics?.attributedRevenue ?? '0'), 0)
  const totalUnsubs = sent.reduce((n, r) => n + (r.metrics?.unsubscribes ?? 0), 0)

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h1 className="font-display text-xl md:text-2xl text-ink">Email</h1>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <StatCard label="Sent campaigns" value={String(sent.length)} />
        <StatCard label="Total recipients" value={totalRecipients.toLocaleString()} />
        <StatCard label="Attributed orders" value={totalOrders.toLocaleString()} />
        <StatCard label="Attributed revenue" value={`$${totalRevenue.toFixed(2)}`} />
      </div>
      {totalUnsubs > 0 && (
        <p className="text-xs text-ink-3">{totalUnsubs.toLocaleString()} total unsubscribes across sent campaigns.</p>
      )}

      <section className="space-y-3">
        <h2 className="font-display text-lg text-ink">Approved campaign briefs</h2>
        <PendingCampaignsSection rows={pendingCampaigns} valveOn={campaignPushValveOn} />
      </section>

      <section className="space-y-3">
        <h2 className="font-display text-lg text-ink">Needs your review</h2>
        <ReviewSection rows={upcoming} inhouse={inhouse} />
      </section>

      <section className="space-y-3">
        <h2 className="font-display text-lg text-ink">Automated flows</h2>
        <FlowsSection flows={flows} inhouse={inhouse} />
      </section>

      <section className="space-y-3">
        <h2 className="font-display text-lg text-ink">Klaviyo</h2>
        <KlaviyoRetireSection retired={klaviyoRetired} />
      </section>

      <section className="space-y-3">
        <h2 className="font-display text-lg text-ink">Upcoming &amp; drafted</h2>
        <UpcomingTable rows={upcoming} />
      </section>

      <section className="space-y-3">
        <h2 className="font-display text-lg text-ink">Sent campaigns</h2>
        <SentTable rows={sent} />
      </section>

      <section className="space-y-3">
        <h2 className="font-display text-lg text-ink">Per-block attribution</h2>
        <ByBlockTable rows={sent} />
      </section>

      <section className="space-y-3">
        <h2 className="font-display text-lg text-ink">Learning ledger</h2>
        {ledger.length === 0 ? (
          <p className="text-sm text-ink-3">No decisions recorded yet — nothing has cleared the confidence bar.</p>
        ) : (
          <ul className="space-y-3">
            {ledger.map(entry => (
              <li key={entry.id} className="rounded-2xl border border-line bg-paper p-4">
                <p className="kicker">{entry.ts.slice(0, 10)}</p>
                <p className="mt-1 text-sm text-ink">{entry.summary}</p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
