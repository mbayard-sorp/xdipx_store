/**
 * Everything under the pick (design section 5.3): the two alternates, "See
 * all that fit" as a native <details> on the same page (works with JavaScript
 * off), with the maker-silent group under its own heading. Alternates and the
 * list use the staggered Reveal; nothing here spends coral.
 *
 * The list is capped by the loader (LUBE_LIST_PAGE rows, plus `more`). The
 * count shown is the real total, and "Show N more" is a plain link that adds
 * `more` to the URL, so paging works with JavaScript off.
 */
import { Link } from 'react-router'
import { FIXED_LINES, LUBE_PAGE_DRAFT_LINES, fillLine } from '~/lib/lube-lines'
import type { LubeResultProduct } from '~/lib/lube-types'
import type { LubeCopy } from '~/lib/lube-config.server'
import type { LubeFullListData } from '~/lib/lube-page.server'
import { trackPickerSeeAll, trackSelectItem, type PickerEntry } from '~/lib/analytics.client'
import { Reveal } from '~/components/motion/Reveal'
import { BaseTintTile } from './BaseTintTile'
import { formatPrice, toListItem, type LubeListItem } from './lube-ui'

function trackRowPeek(item: LubeListItem, index: number) {
  trackSelectItem('lube_picker', 'Lube picker', {
    item_id: item.id,
    item_name: item.title,
    item_brand: item.brand,
    price: Number(item.price),
  }, index)
}

export function LubeProductRow({ item, cta, index }: { item: LubeListItem; cta: string; index: number }) {
  const price = formatPrice(item.price)
  return (
    <div className="flex gap-4 border-t border-line py-4">
      <BaseTintTile
        imageUrl={item.imageUrl}
        title={item.title}
        base={item.base}
        kind={item.kind}
        caption={false}
        sizes="80px"
        widths={[120, 160, 240]}
        className="w-[80px] shrink-0"
      />
      <div className="min-w-0 flex-1 font-body">
        {item.brand && <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-ink-4">{item.brand}</p>}
        <p className="mt-0.5 font-display text-[1.05rem] leading-snug text-ink">{item.title}</p>
        <p className="mt-1 line-clamp-2 text-[13px] leading-snug text-ink-3">{item.factLine}</p>
        <p className="mt-0.5 flex flex-wrap items-center justify-between gap-x-4">
          <span className="text-[15px] font-semibold text-ink">
            {item.priceFrom ? fillLine(LUBE_PAGE_DRAFT_LINES.fromPrice, { price }) : price}
          </span>
          <Link
            to={`/products/${item.handle}`}
            onClick={() => trackRowPeek(item, index)}
            className="inline-flex min-h-[44px] items-center text-[14px] font-medium text-ink underline decoration-ink/40 underline-offset-4 hover:decoration-ink"
          >
            {cta}
          </Link>
        </p>
      </div>
    </div>
  )
}

export function LubeAlternates({ items, copy }: { items: LubeResultProduct[]; copy: LubeCopy }) {
  if (items.length === 0) return null
  return (
    <section aria-labelledby="lube-also-fits">
      <h2 id="lube-also-fits" className="kicker mb-1">{copy.alsoFits}</h2>
      {items.slice(0, 2).map((item, i) => (
        <Reveal key={item.product.handle} variant="up" index={i}>
          <LubeProductRow item={toListItem(item)} cta={copy.ctas.alternate} index={i + 1} />
        </Reveal>
      ))}
    </section>
  )
}

interface LubeFullListProps {
  data: LubeFullListData
  copy: LubeCopy
  entry: PickerEntry
  answersKey: string
  /** Open by default, used when the maker-silent group is the whole answer. */
  open?: boolean
  /** Show the exclusion line at the top of the list. */
  showExclusion: boolean
}

export function LubeFullList({ data, copy, entry, answersKey, open = false, showExclusion }: LubeFullListProps) {
  const { items, silentItems, total } = data
  if (total === 0) return null
  return (
    <details
      id="lube-all"
      className="group scroll-mt-24 border-t border-line"
      {...(open || data.open ? { open: true } : {})}
      onToggle={(e) => {
        if ((e.currentTarget as HTMLDetailsElement).open) trackPickerSeeAll({ entry, count: total, answersKey })
      }}
    >
      <summary className="flex min-h-[56px] cursor-pointer list-none items-center justify-between gap-4 py-3 font-body [&::-webkit-details-marker]:hidden">
        <span className="text-[16px] text-ink">
          {copy.seeAllHeading} <span className="font-mono text-[12px] text-ink-4">{total}</span>
        </span>
        <span className="text-[14px] font-medium text-ink underline decoration-ink/40 underline-offset-4 group-open:no-underline">
          {copy.ctas.seeAll}
        </span>
      </summary>

      <div className="pb-4">
        {showExclusion && <p className="mb-2 font-body text-[13px] text-ink-3">{FIXED_LINES.exclusion}</p>}
        {items.map((item, i) => (
          <Reveal key={item.handle} variant="up" index={i}>
            <LubeProductRow item={item} cta={copy.ctas.alternate} index={i} />
          </Reveal>
        ))}
        {silentItems.length > 0 && (
          <div className="mt-4">
            <h3 className="kicker mb-1">{FIXED_LINES.makerSilentHeading}</h3>
            {silentItems.map((item, i) => (
              <Reveal key={item.handle} variant="up" index={i}>
                <LubeProductRow item={item} cta={copy.ctas.alternate} index={items.length + i} />
              </Reveal>
            ))}
          </div>
        )}
        {data.moreHref && data.nextCount > 0 && (
          <p className="mt-4 font-body text-[15px]">
            <Link
              to={data.moreHref}
              preventScrollReset
              rel="nofollow"
              className="inline-flex min-h-[44px] items-center font-medium text-ink underline decoration-ink/40 underline-offset-4 hover:decoration-ink"
            >
              {fillLine(LUBE_PAGE_DRAFT_LINES.showMore, { count: String(data.nextCount) })}
            </Link>
          </p>
        )}
      </div>
    </details>
  )
}
