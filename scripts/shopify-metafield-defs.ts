/**
 * Creates/updates xdipx metafield definitions on Shopify Product objects
 * for the v2 (Emma) redesign.
 *
 * Idempotent: skips definitions that already exist (matched by namespace + key).
 *
 * Usage:
 *   npx tsx scripts/shopify-metafield-defs.ts
 *
 * Environment (reads from .env):
 *   SHOPIFY_STORE_DOMAIN  — e.g. xdipx.myshopify.com
 *   SHOPIFY_ADMIN_TOKEN   — private-app Admin API token (shpat_...)
 *   SHOPIFY_ADMIN_API_VERSION (optional, default: 2025-01)
 */
import 'dotenv/config'

type MetafieldDef = {
  /** Metafield namespace. Defaults to 'xdipx' when omitted. Use 'custom' for
   *  fields that should live in Shopify's reserved namespace (e.g. parent/child
   *  taxonomy fields where Shopify's UI groups namespace=custom together). */
  namespace?:  string
  key:         string
  name:        string
  description: string
  type:        string
  /** Owner resource. Defaults to PRODUCT. */
  ownerType?:  'PRODUCT' | 'PRODUCTVARIANT'
  validations?: Array<{ name: string; value: string }>
}

const DEFS: MetafieldDef[] = [
  // Phase 1 — Emma hero
  {
    key:         'map_restricted',
    name:        'MAP restricted',
    description: 'When true, UI must not advertise a discount or struck price.',
    type:        'boolean',
  },
  // Phase 7 — brand-aware title augmentation
  {
    key:         'original_title',
    name:        'Original title (manufacturer)',
    description: 'The manufacturer\'s original product title before Emma\'s SEO augmentation. Audit trail + rollback path. Empty when augmented=false.',
    type:        'single_line_text_field',
  },
  // Phase 6 — video thumbnails
  {
    key:         'hero_video',
    name:        'Hero video',
    description: 'JSON { src, poster, duration } for 9:16 hero video on cards + PDP gallery.',
    type:        'json',
  },
  // Phase 3 — Ask Emma taxonomy
  {
    key:         'mood_tags',
    name:        'Mood tags',
    description: 'Editorial mood taxonomy (e.g. slow-and-intimate, playful, adventurous).',
    type:        'list.single_line_text_field',
  },
  {
    key:         'audience_tags',
    name:        'Audience tags',
    description: 'Who it\'s for (me, us, gift).',
    type:        'list.single_line_text_field',
  },
  {
    key:         'matters_tags',
    name:        'What-matters tags',
    description: 'Surface-level concerns (quiet, soft-touch, travel-size, first-time, waterproof, rechargeable, hands-free, etc).',
    type:        'list.single_line_text_field',
  },
  // Top-level menu section — deterministic 1:1 (exactly one value per product).
  // Stored as a list for schema consistency with the other taxonomy metafields.
  {
    namespace:   'custom',
    key:         'section_tags',
    name:        'Section',
    description: 'Top-level menu section — exactly ONE of: pleasure (toys on/in a body for sensation) | play (bondage/kink/role-play/games) | body (lubes/oils/gels/hygiene/supplements) | wear (lingerie/apparel/fetishwear). Derived deterministically from product type. "Sale" is never a section.',
    type:        'list.single_line_text_field',
  },
  // Phase 2 — sensation dial + voting (Phase 1 rebuild — expanded enum)
  {
    key:         'product_type_dial',
    name:        'Product type (for dial)',
    description: 'Top-level product taxonomy. One of: vibrator | dildo | anal | bondage | cock-ring | stroker | couples | harness | extender | pump | lube | massage | enhancer | wear | condom | wellness | novelty | book-media | sex-machine. Drives careInstructions branching, Ask Emma filters, sensation dial vocabulary, and IVR product-type self-restriction. Pair with custom.product_subtype_dial for finer-grained classification.',
    type:        'single_line_text_field',
  },
  // Phase 1 rebuild — hierarchical taxonomy: subtype scoped to product_type_dial parent.
  // Lives in 'custom' namespace per plan; keeps xdipx namespace focused on editorial fields.
  {
    namespace:   'custom',
    key:         'product_subtype_dial',
    name:        'Product subtype (for dial)',
    description: [
      'Subtype scoped to xdipx.product_type_dial parent. Closed enum per parent:',
      '• vibrator → bullet-egg | rabbit | g-spot | finger-clit | wand | air-pulsation | rotating-thrusting | remote | wearable',
      '• dildo → realistic | glass-metal | silicone | dual-density | non-phallic | vibrating | packer | large',
      '• anal → plug | prostate | beads | vibrating | dilator | douche-enema',
      '• bondage → paddle-whip | restraint | blindfold | gag | collar-leash | nipple | body-harness | sensory | electrostim',
      '• cock-ring → classic | vibrating | cock-ball-sling | ball-stretcher | set',
      '• stroker → vagina | mouth | pocket | non-realistic | vibrating | doll | disposable',
      '• couples → game-romance | bedroom-accessory | positioning-aid | swing-sling | wearable',
      '• harness → fabric | leather | vegan-leather | o-ring | set-kit',
      '• extender → sling | sleeve | vibrating | strap-on',
      '• pump → penis',
      '• lube → water-based | silicone-based | hybrid | flavored | natural | anal | warming-cooling | toy-cleaner',
      '• massage → body-care | candle | perfume-pheromone | hygiene | cbd',
      '• enhancer → desensitizer-relaxer | oral | arousal-gel | male-arousal | female-arousal | gummy-edible | pill',
      '• wear → mens-underwear | panty | bra-panty-set | bodysuit-teddy | bodystocking | hosiery | pasty | apparel | sock | accessory | plus-queen',
      '• condom → glyde | trojan | lifestyles | durex',
      '• wellness → kegel | dilator | douche-enema | hygiene | aftercare',
      '• novelty → candy-edible | pin-keychain | game | plushie-pillow | novelty-gift | party-supply',
      '• book-media → book | coloring-book',
      '• sex-machine → (no subtype — leave empty)',
    ].join('\n'),
    type:        'single_line_text_field',
  },
  {
    key:         'sensation_dial',
    name:        'Sensation dial values (legacy v1)',
    description: 'DEPRECATED — read-fallback only. JSON object with per-dimension integer ratings 1-5 (e.g. { intensity: 4, quietness: 3 }). Superseded by sensation_dial_v2.',
    type:        'json',
  },
  {
    key:         'sensation_dial_v2',
    name:        'Sensation dial (v2 — free-form)',
    description: 'JSON { items: [{ label: string, value: 1-5, proposed?: boolean }] }. 5–6 items, integer values from {1,2,3,4,5} (no half-steps). Spread: values must span at least 3 distinct integers; at most one 5; at most one 1. Labels are free-form; the per-type dialRegistry in Sanity is the preferred set, but Emma can propose new ones (proposed: true) for editor triage.',
    type:        'json',
  },
  // PDP — "In the Box" tab content (orchestrator-generated)
  {
    key:         'box_contents',
    name:        'Box contents',
    description: 'JSON string[] — what ships in the box ("1x toy", "1x charging cable", "1x pouch"). Renders in PDP "In the Box" tab.',
    type:        'json',
  },
  // PDP — Specifications bullets (orchestrator-generated, JSON string[])
  // Mirrors care_instructions / box_contents shape — each item is a
  // "Label: Value" pair (e.g. "Color: Black", "Material: Nylon").
  {
    key:         'specifications',
    name:        'Specifications',
    description: 'JSON string[] — "Label: Value" spec bullets (e.g. ["Color: Black", "Material: Nylon"]). Renders in PDP Specs grid card.',
    type:        'json',
  },
  // PDP redesign — Care instructions (Emma-generated)
  {
    key:         'care_instructions',
    name:        'Care instructions',
    description: 'JSON string[] — 3–5 short imperative bullets ("Wipe with damp cloth", "No silicone-based lube"). Renders in PDP Care tab.',
    type:        'json',
  },
  // Phase 2 — pairs-with copy
  {
    key:         'pairing_why',
    name:        'Pairing why (Emma copy)',
    description: 'JSON { [accessoryProductId]: "Emma voice explanation" } — copy for the Pairs-with card on PDP.',
    type:        'json',
  },
  // PDP hero background — Imagen-generated, uploaded to Shopify Files CDN
  {
    key:         'mood_image_url',
    name:        'Mood image URL',
    description: 'Shopify Files CDN URL for the PDP hero background. Generated by the bulk-import orchestrator via Imagen.',
    type:        'single_line_text_field',
  },
  // Emma hero — Claude-generated on deal promotion
  {
    key:         'emma_hero',
    name:        'Emma hero copy',
    description: 'JSON { variant, eyebrow, headline, body, aside, pullQuote?, generatedAt, voiceHash } — generated from pipelineSettings.brandVoice on deal activation.',
    type:        'json',
  },
  // Alt-template "quiet endorsement" homepage — Haiku-generated per product
  {
    key:         'quiet_endorsement_copy',
    name:        'Quiet endorsement copy',
    description: 'JSON { eyebrow, subhead, body, bannerHeadline } — Haiku-generated Emma copy for the alt "quiet endorsement" homepage template.',
    type:        'json',
  },
  // Launch price (owner direction 2026-09-25): the sell price a variant first
  // went live at on xdipx. The strike-through and "% off" badge anchor on it
  // instead of MSRP. Written once by the pricing engine, raised only when the
  // engine itself raises the price above it, never derived from MSRP.
  {
    key:         'launch_price',
    name:        'Launch price (xdipx)',
    description: 'Sell price this variant first went live at on xdipx. Reference price for the strike-through and % off badge under compare_at_strategy=launch_price. Raised automatically when the engine prices above it; never set from MSRP.',
    type:        'number_decimal',
    ownerType:   'PRODUCTVARIANT',
  },
  // Clearance ladder: date the product was marked discontinued
  {
    key:         'discontinued_at',
    name:        'Discontinued at (date)',
    description: 'ISO date (YYYY-MM-DD) when the product was marked discontinued. Read by the v2 clearance-ladder pricing engine to compute days-discontinued and pick the correct markdown tier. Null means still active or untagged.',
    type:        'date',
  },
  // Alt-template "pair bundle" homepage — Haiku-generated per primary product
  {
    key:         'pair_bundle_copy',
    name:        'Pair bundle copy',
    description: 'JSON { eyebrow, subhead, headline, body, bannerLine, pairedHandle, generatedAt } — Haiku-generated Emma copy for the alt "pair bundle" homepage template. Tied to a specific partner product by pairedHandle.',
    type:        'json',
  },
  // Card-art doctrine gate (ticket #9675, design-critic run 905 P1)
  {
    key:         'card_art_blocked',
    name:        'Card art blocked',
    description: 'When true, this product\'s default (supplier) image is never rendered as card art on rails, grids, or carousels site-wide -- falls back to mood_image_url when set, else no image. Set by hand after a design-critic or manual finding that the packshot breaches design-doctrine.md §4.3\'s on-site imagery ceiling. Does not affect the PDP gallery.',
    type:        'boolean',
  },
  // Cast/product casting gate (ADR-015, ticket #10730)
  {
    key:         'cast_target',
    name:        'Cast target (imagery casting)',
    description: 'male | female | universal. Which cast presentation may be shown ALONE with this product in social imagery (ADR-015). Derived from product_type_dial/subtype; an explicit value here always wins. Casting metadata only, never customer-facing.',
    type:        'single_line_text_field',
  },
  // Bare-product reference gate (ticket #11474, instagram-campaigns.md §3.2c)
  {
    key:         'bare_product_reference',
    name:        'Bare product reference (social briefing)',
    description: 'JSON { url, index, reason, resolvedAt, method }. url is the confirmed bare, text-free product frame for social briefing (never carton, never AI-generated); null = no bare frame exists. Resolved ONCE by scripts/resolve-bare-product-references.ts.',
    type:        'json',
  },
  // Material (owner decision 2026-09-30): the toy category has no Shopify Material attribute
  {
    key:         'material',
    name:        'Material',
    description: 'What the product is made of, from a closed list. Filled by import enrichment when the product data names the material.',
    type:        'list.single_line_text_field',
    validations: [{
      name:  'choices',
      value: JSON.stringify(['Silicone', 'TPE', 'TPR', 'ABS Plastic', 'PVC', 'Vinyl', 'Stainless Steel', 'Aluminum', 'Glass', 'Faux Leather', 'Leather', 'Latex', 'Rubber', 'Neoprene', 'Nylon', 'Polyester', 'Spandex', 'Cotton', 'Satin', 'Silk', 'Velvet', 'Faux Fur', 'Feather', 'Wood', 'Crystal', 'Ceramic', 'Stone', 'Polyurethane', 'Acrylic', 'Polycarbonate', 'Steel', 'Metal', 'Plastic', 'Elastomer', 'Paper']),
    }],
  },
  // Lube picker facts layer (docs/store-team/lube-picker-design.md section 7)
  {
    key:         'lube_facts',
    name:        'Lube facts',
    description: 'Versioned JSON facts for the lube picker: kind, base, oil, maker-labeled uses, latex condom status, toy compatibility, flavor, scent, sensations, claims, thickness, each with its source, verbatim quote and confidence, plus open review items and a hash. Shape: app/lib/lube-facts.ts. Written by scripts/lube-facts.ts; reviewed facts are never overwritten.',
    type:        'json',
  },
]

const STORE = process.env['SHOPIFY_STORE_DOMAIN']
// Match the app's env var (SHOPIFY_ADMIN_ACCESS_TOKEN) and also accept the
// legacy SHOPIFY_ADMIN_TOKEN name so existing scripts keep working.
const TOKEN = process.env['SHOPIFY_ADMIN_ACCESS_TOKEN'] ?? process.env['SHOPIFY_ADMIN_TOKEN']
const VERSION = process.env['SHOPIFY_ADMIN_API_VERSION'] ?? '2024-10'

if (!STORE || !TOKEN) {
  console.error('ERROR: SHOPIFY_STORE_DOMAIN and SHOPIFY_ADMIN_ACCESS_TOKEN must be set in .env')
  process.exit(1)
}

const ENDPOINT = `https://${STORE}/admin/api/${VERSION}/graphql.json`

async function gql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type':           'application/json',
      'X-Shopify-Access-Token': TOKEN!,
    },
    body: JSON.stringify({ query, variables }),
  })
  if (!res.ok) {
    throw new Error(`Shopify ${res.status}: ${await res.text()}`)
  }
  const body = await res.json() as { data: T; errors?: Array<{ message: string }> }
  if (body.errors?.length) {
    throw new Error(`GraphQL errors: ${body.errors.map(e => e.message).join('; ')}`)
  }
  return body.data
}

const CHECK_QUERY = `
  query CheckDef($ns: String!, $key: String!, $ownerType: MetafieldOwnerType!) {
    metafieldDefinitions(first: 1, namespace: $ns, key: $key, ownerType: $ownerType) {
      nodes { id name access { storefront } }
    }
  }
`

const UPDATE_MUTATION = `
  mutation UpdateDef($def: MetafieldDefinitionUpdateInput!) {
    metafieldDefinitionUpdate(definition: $def) {
      updatedDefinition { id key }
      userErrors { field message }
    }
  }
`

const CREATE_MUTATION = `
  mutation CreateDef($def: MetafieldDefinitionInput!) {
    metafieldDefinitionCreate(definition: $def) {
      createdDefinition { id key name }
      userErrors { field message }
    }
  }
`

async function ensureDef(def: MetafieldDef) {
  const ns = def.namespace ?? 'xdipx'
  const existing = await gql<{
    metafieldDefinitions: {
      nodes: Array<{ id: string; name: string; access: { storefront: string | null } }>
    }
  }>(CHECK_QUERY, { ns, key: def.key, ownerType: def.ownerType ?? 'PRODUCT' })
  const node = existing.metafieldDefinitions.nodes[0]
  if (node) {
    if (node.access?.storefront !== 'PUBLIC_READ') {
      // Patch existing def to grant Storefront API access. Without this, the
      // Storefront API returns null for the metafield even when a value exists.
      const updated = await gql<{
        metafieldDefinitionUpdate: {
          updatedDefinition: { id: string } | null
          userErrors: Array<{ field: string[]; message: string }>
        }
      }>(UPDATE_MUTATION, {
        def: {
          namespace:  ns,
          key:        def.key,
          ownerType:  def.ownerType ?? 'PRODUCT',
          access:     { storefront: 'PUBLIC_READ' },
        },
      })
      const errs = updated.metafieldDefinitionUpdate.userErrors
      if (errs.length > 0) {
        console.error(`  ✗ ${ns}.${def.key} — update failed: ${errs.map(e => e.message).join('; ')}`)
      } else {
        console.log(`  ↻ ${ns}.${def.key} — granted storefront access`)
      }
    } else {
      console.log(`  ✓ ${ns}.${def.key} — already exists`)
    }
    return
  }
  const created = await gql<{
    metafieldDefinitionCreate: {
      createdDefinition: { id: string; key: string } | null
      userErrors: Array<{ field: string[]; message: string }>
    }
  }>(CREATE_MUTATION, {
    def: {
      namespace:   ns,
      key:         def.key,
      name:        def.name,
      description: def.description,
      type:        def.type,
      ownerType:   def.ownerType ?? 'PRODUCT',
      validations: def.validations ?? [],
      // Expose to Storefront API — without this, storefront queries return null
      // for the metafield even when a value is set.
      access: { storefront: 'PUBLIC_READ' },
    },
  })
  const errors = created.metafieldDefinitionCreate.userErrors
  if (errors.length > 0) {
    console.error(`  ✗ ${ns}.${def.key} — ${errors.map(e => e.message).join('; ')}`)
    return
  }
  console.log(`  + ${ns}.${def.key} — created`)
}

async function main() {
  console.log(`Ensuring ${DEFS.length} metafield definitions on ${STORE}...`)
  for (const def of DEFS) {
    await ensureDef(def)
  }
  console.log('Done.')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
