/**
 * /admin/lube-facts
 *
 * The review list for the lube facts layer (docs/store-team/lube-picker-design.md 7.3).
 * One row per open review item: the product, the field, each source's reading
 * with its quote, and why it was sent to review. A reviewer resolves a row from
 * a first-party source (the maker's own page or the label image) or dismisses
 * it when the maker does not say. The product team's agents use the same
 * module through POST /api/team/lube-facts-review.
 */
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from 'react-router'
import { Link, useFetcher, useLoaderData } from 'react-router'
import { getAdminUser, requireAdmin } from '~/lib/session.server'
import {
  dismissLubeReviewItem,
  listLubeReviewItems,
  resolveLubeReviewItem,
  type LubeReviewRow,
} from '~/lib/lube-facts-review.server'
import { ResponsiveTable } from '~/components/admin/ResponsiveTable'

export const meta: MetaFunction = () => [{ title: 'Lube facts review · xdipx admin' }]

/** Products read per load. Pages past this are reached with ?cursor=. */
const MAX_PRODUCTS = 200
const PAGE = 50

export async function loader({ request }: LoaderFunctionArgs) {
  await requireAdmin(request)
  const url = new URL(request.url)
  let cursor: string | null = url.searchParams.get('cursor') || null
  const rows: LubeReviewRow[] = []
  let error: string | null = null
  try {
    do {
      const page = await listLubeReviewItems({ limit: PAGE, cursor })
      rows.push(...page.rows)
      cursor = page.nextCursor
    } while (cursor && rows.length < MAX_PRODUCTS)
  } catch (e) {
    error = e instanceof Error ? e.message : String(e)
  }
  return {
    rows,
    nextCursor: cursor,
    error,
    storeDomain: process.env['SHOPIFY_STORE_DOMAIN'] ?? null,
  }
}

export async function action({ request }: ActionFunctionArgs) {
  await requireAdmin(request)
  const user = await getAdminUser(request)
  const reviewer = `admin:${user?.email || user?.name || user?.id || 'unknown'}`
  const form = await request.formData()
  const intent = String(form.get('intent') ?? '')
  const productId = String(form.get('productId') ?? '')
  const field = String(form.get('field') ?? '')

  const res =
    intent === 'resolve'
      ? await resolveLubeReviewItem({
          productId,
          field,
          value: String(form.get('value') ?? ''),
          evidence: String(form.get('evidence') ?? ''),
          reviewer,
          ...(form.get('quote') ? { quote: String(form.get('quote')) } : {}),
        })
      : intent === 'dismiss'
        ? await dismissLubeReviewItem({ productId, field, reviewer, reason: String(form.get('reason') ?? '') })
        : ({ ok: false, status: 400, error: 'unknown intent' } as const)

  return res.ok ? { ok: true as const, error: null } : { ok: false as const, error: res.error }
}

const REASON_LABEL: Record<string, string> = {
  conflict: 'Sources disagree',
  quote_not_found: 'Quote not found in maker text',
  low_confidence: 'Low confidence',
}

function shopifyAdminUrl(storeDomain: string | null, gid: string): string | null {
  const num = gid.split('/').pop()
  if (!storeDomain || !num) return null
  return `https://${storeDomain}/admin/products/${num}`
}

function ItemForms({
  productId,
  field,
  options,
}: {
  productId: string
  field: string
  options: readonly string[] | null
}) {
  const fetcher = useFetcher<typeof action>()
  const busy = fetcher.state !== 'idle'
  const done = fetcher.data?.ok === true && fetcher.state === 'idle'
  if (done) return <p className="text-xs font-medium text-emerald-700">Saved. It leaves the list on reload.</p>

  return (
    <div className="space-y-2">
      <fetcher.Form method="post" className="flex flex-col gap-2">
        <input type="hidden" name="intent" value="resolve" />
        <input type="hidden" name="productId" value={productId} />
        <input type="hidden" name="field" value={field} />
        {options ? (
          <select name="value" required defaultValue="" className="rounded border border-gray-300 px-2 py-1 text-sm">
            <option value="" disabled>
              Choose a value
            </option>
            {options.map(o => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </select>
        ) : (
          <input
            name="value"
            required
            maxLength={60}
            placeholder="Short text, for example cherry"
            className="rounded border border-gray-300 px-2 py-1 text-sm"
          />
        )}
        <input
          name="evidence"
          required
          placeholder="Maker page URL, or label image + URL"
          className="rounded border border-gray-300 px-2 py-1 text-sm"
        />
        <input
          name="quote"
          placeholder="Quote from that source (optional)"
          className="rounded border border-gray-300 px-2 py-1 text-sm"
        />
        <button
          type="submit"
          disabled={busy}
          className="rounded bg-ink px-3 py-1.5 text-sm font-medium text-paper disabled:opacity-50"
        >
          Resolve
        </button>
      </fetcher.Form>
      <details className="text-sm">
        <summary className="cursor-pointer text-gray-500">Maker does not say</summary>
        <fetcher.Form method="post" className="mt-2 flex flex-col gap-2">
          <input type="hidden" name="intent" value="dismiss" />
          <input type="hidden" name="productId" value={productId} />
          <input type="hidden" name="field" value={field} />
          <input
            name="reason"
            required
            placeholder="Where you looked"
            className="rounded border border-gray-300 px-2 py-1 text-sm"
          />
          <button
            type="submit"
            disabled={busy}
            className="rounded border border-gray-300 px-3 py-1.5 text-sm font-medium disabled:opacity-50"
          >
            Dismiss, leave unknown
          </button>
        </fetcher.Form>
      </details>
      {fetcher.data && !fetcher.data.ok && <p className="text-xs text-red-700">{fetcher.data.error}</p>}
    </div>
  )
}

export default function AdminLubeFacts() {
  const { rows, nextCursor, error, storeDomain } = useLoaderData<typeof loader>()
  const items = rows.flatMap(r => r.items.map(item => ({ row: r, item })))
  const invalid = rows.filter(r => !r.factsValid)

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Lube facts review</h1>
          <p className="text-sm text-gray-500">
            Resolve from the maker&apos;s own page or the label image. An unresolved row stays unknown.
          </p>
        </div>
        <p className="text-sm font-medium">
          {items.length} open item{items.length === 1 ? '' : 's'} on {rows.length} product{rows.length === 1 ? '' : 's'}
          {nextCursor ? ' (more on the next page)' : ''}
        </p>
      </div>

      {error && <p className="rounded bg-red-50 p-3 text-sm text-red-800">Could not read Shopify: {error}</p>}

      {invalid.length > 0 && (
        <p className="rounded bg-amber-50 p-3 text-sm text-amber-800">
          {invalid.length} product{invalid.length === 1 ? ' carries' : 's carry'} the lube-review tag with facts that do
          not parse: {invalid.map(r => r.title).join(', ')}. The next derivation run rewrites them.
        </p>
      )}

      {!error && items.length === 0 && invalid.length === 0 && (
        <p className="text-sm text-gray-500">Nothing to review. Every lube fact agreed or was reviewed.</p>
      )}

      {items.length > 0 && (
        <ResponsiveTable>
          <table className="min-w-[1100px] w-full text-left text-sm">
            <thead>
              <tr className="border-b border-gray-200 text-xs uppercase text-gray-500">
                <th className="py-2 pr-3">product</th>
                <th className="py-2 pr-3">field</th>
                <th className="py-2 pr-3">readings</th>
                <th className="py-2 pr-3">reason</th>
                <th className="py-2 w-[280px]">decision</th>
              </tr>
            </thead>
            <tbody>
              {items.map(({ row, item }) => {
                const adminUrl = shopifyAdminUrl(storeDomain, row.productId)
                return (
                  <tr key={`${row.productId}:${item.field}`} className="border-b border-gray-100 align-top">
                    <td className="py-3 pr-3 max-w-[240px]">
                      <p className="font-medium">{row.title}</p>
                      <p className="text-xs text-gray-500">{row.vendor}</p>
                      <p className="mt-1 flex flex-wrap gap-3 text-xs">
                        <Link to={`/products/${row.handle}`} target="_blank" rel="noreferrer" className="underline">
                          Storefront
                        </Link>
                        {adminUrl && (
                          <a href={adminUrl} target="_blank" rel="noreferrer" className="underline">
                            Shopify admin
                          </a>
                        )}
                      </p>
                      {row.makerText && (
                        <details className="mt-1 text-xs">
                          <summary className="cursor-pointer text-gray-500">Maker text</summary>
                          <p className="mt-1 whitespace-pre-wrap text-gray-700">{row.makerText}</p>
                        </details>
                      )}
                    </td>
                    <td className="py-3 pr-3 font-mono text-xs">{item.field}</td>
                    <td className="py-3 pr-3 max-w-[340px]">
                      <ul className="space-y-2">
                        {item.readings.map((r, i) => (
                          <li key={i}>
                            <span className="text-xs text-gray-500">{r.source}</span>{' '}
                            <span className="font-medium">{r.value}</span>
                            {r.quote && <q className="mt-0.5 block text-xs italic text-gray-700">{r.quote}</q>}
                          </li>
                        ))}
                        {item.readings.length === 0 && <li className="text-xs text-gray-500">No readings recorded</li>}
                      </ul>
                    </td>
                    <td className="py-3 pr-3 text-xs">{REASON_LABEL[item.reason] ?? item.reason}</td>
                    <td className="py-3">
                      <ItemForms productId={row.productId} field={item.field} options={item.options} />
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </ResponsiveTable>
      )}

      {nextCursor && (
        <Link to={`?cursor=${encodeURIComponent(nextCursor)}`} className="text-sm underline">
          Next page
        </Link>
      )}
    </div>
  )
}
