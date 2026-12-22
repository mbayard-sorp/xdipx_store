/**
 * The product image tile (design section 11): 4:5, on a ground tinted by
 * kind, with the packshot blended into the tint. Paper for water-based,
 * plum-soft for silicone and hybrid, coral-soft for oils and massage. The base
 * is always written as text too; with no usable image the base word is the
 * tile. Fixed aspect ratio, so the image never shifts layout.
 */
import type { LubeBase, LubeKind } from '~/lib/lube-facts'
import { BASE_TILE_WORDS } from '~/lib/lube-lines'
import { OptimizedImage } from '~/components/store/OptimizedImage'
import { tileGround } from './lube-ui'

interface BaseTintTileProps {
  imageUrl: string | null
  title: string
  base: LubeBase | null | undefined
  kind?: LubeKind | 'toy' | null | undefined
  /** The pick's image is the LCP: eager, high priority. */
  priority?: boolean
  sizes?: string
  widths?: number[]
  /** Show the base word as a caption on the tile. Off for tiny tiles. */
  caption?: boolean
  className?: string
}

export function BaseTintTile({
  imageUrl,
  title,
  base,
  kind,
  priority = false,
  sizes = '(min-width: 768px) 240px, 40vw',
  widths = [160, 240, 320, 480],
  caption = true,
  className = '',
}: BaseTintTileProps) {
  const word = base ? BASE_TILE_WORDS[base] : null
  return (
    <div
      className={`relative aspect-[4/5] overflow-hidden rounded-[var(--radius)] border border-line ${tileGround(kind ?? null, base)} ${className}`}
    >
      {imageUrl ? (
        <OptimizedImage
          src={imageUrl}
          alt={title}
          priority={priority}
          sizes={sizes}
          widths={widths}
          fallbackWidth={widths[widths.length - 1] ?? 480}
          className="absolute inset-0 h-full w-full object-contain p-3 mix-blend-multiply"
        />
      ) : (
        word && (
          <span className="absolute inset-0 grid place-items-center font-display text-[1.5rem] italic text-ink-3">
            {word}
          </span>
        )
      )}
      {imageUrl && caption && word && (
        <span className="absolute bottom-2 left-2 font-mono text-[10px] uppercase tracking-[0.18em] text-ink-3">
          {word}
        </span>
      )}
    </div>
  )
}
