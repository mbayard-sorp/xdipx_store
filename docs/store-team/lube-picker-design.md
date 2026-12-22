# Lube picker: requirements and design

Status: approved by the owner 2026-12-21, including the seven recommendations in section 18.
Nothing in this document is built yet.
Vetted by an all-hands read on 2026-12-21: tech-architect, shopify-ops, homepage-cro, homepage-ia,
homepage-designer, emma-copywriter, seo-pdp-auditor, and the sex-wellness accuracy reviewer.
Section 17 records where they disagreed and how each point was settled.

## 1. What this is and why

The owner's direction, 2026-12-21:

> "I would like to build a page that is a lube picker. We have over 400 lube products and picking
> the right one is key to a customer's success in picking the right product. [...] As customers get
> to a lube or oil they want, we should also be showing them products that would pair with it."

Follow-ups the same day: "Include massage oils" and "Build the guided picker."

Lube is the aisle where a wrong pick costs the customer something: a silicone toy gone tacky, a
condom weakened by oil, irritation from a warming gel nobody asked for. The catalog has hundreds of
near-identical bottles and no way to choose between them. The picker makes the choice for the
customer, states the reason in terms of facts from the maker's label, and shows what goes with it.

## 2. What the numbers say

Catalog (Shopify Admin read, 2026-12-21):

- 843 liquids and topicals among 6,063 active products. True lubricants: 411. Massage: 117 (about 98
  oils and 19 candles). About 80% are in stock.
- Taxonomy leaf hb-3-13 (Personal Lubricants) holds 624 active products, so it over-includes arousal
  gels and relaxers. `productType` is unsafe too (62 are typed "Discontinued", 43 of them in stock).
  Membership of the picker set has to be an explicit fact per product (section 7).
- Base is on file for 96.8% of lubricants: water 364, silicone 59, hybrid 43, oil 27.
- Everything else is partial: application 33.9%, flavor 31.6%, sensation 40.2%, condom compatibility
  46.7% of lubricants. Free-from claims, thickness, silicone-toy safety and fertility claims are not
  structured anywhere.
- The site's own lube tags are wrong. `matters:water-based` sits on 31 of 53 silicone lubes and 8 of
  14 oil-based ones, and it drives the live Water-based collection. `matters:warming` is wrong on 56
  of 110.
- Generated product copy overclaims: condom-safe on 40.9% of products where maker text supports
  22.9%; toy-safe on 49.1% against 18.7%.
- Price: median $12.95, 97.5% under $35. Free shipping starts at $59 (`app/lib/shipping.ts`).
- Existing pairing data is empty in practice. PDP "Pairs with" is dark on about 94% of products.

Traffic (GA4, last 90 days, pulled 2026-12-21):

- 1,106 sessions site-wide, 120 add-to-carts, 64 purchases.
- Every lube and massage path combined: 42 sessions, 7 add-to-carts. The Lubricants collection had 6
  sessions.
- About 8 orders contained a toy; 1 of them included a lube. About 9 orders contained a douche or
  enema; 1 included a lube.

Two consequences. Sales cannot rank products (11 lube units since 2026-08-21). And almost nobody
arrives looking for lube, so the picker pays off at the moment someone buys a toy, which makes the
toy page and the cart the entry points that matter.

## 3. Goals, non-goals, anti-goals

Goals

1. A customer reaches one recommended lube or massage oil in two answers or fewer, with a stated
   reason and an add-to-cart.
2. No recommendation ever contradicts a compatibility rule in section 6.
3. Every compatibility statement on the page traces to the maker's label or to a named rule, and
   says which.
4. A toy buyer is offered a lube that suits that toy's material, on the toy page and in the cart.
5. A lube pick is shown with up to three things that go with it.
6. The team can tell within 30 days whether it works (section 13).

Non-goals for the first release

- No live chat and no model call at request time.
- No lube discounts or multi-buy pricing. That is a margin decision the owner can open later.
- No "reorder your usual". It needs account order history.
- No condom-material question. "Condoms" is treated as latex, the strictest case.
- No top-navigation entry and no homepage billing.
- No landing paths such as `/lube/anal`. The Notebook owns those queries (section 12).
- Arousal gels, numbing and delay products, oral enhancers, moisturizers and cleaners are never
  results.

Anti-goals: things that make this a failure even if it works

- A pick that damages a toy or weakens a condom.
- The word "safe" attached to a product, or any health claim the label does not make.
- A guess shown as a fact. Unknown is a legitimate answer and the page says it.
- Badges, stars, "bestseller" labels, urgency or low-stock pressure.
- A fourth discovery front door competing with the homepage and the Compass.

## 4. Use cases

| Customer situation | What decides the pick | What the picker does |
|---|---|---|
| Vaginal sex | Base, plain formula | Water-based first; silicone as the longer-lasting alternate |
| Anal | Thickness, staying power, anal labeling | Thick silicone or hybrid first, subject to toy and condom rules; sensation products left out |
| Oral | Labeled for oral use, flavor | Only products the maker labels for oral use |
| Solo | Base, feel | Water-based first unless a toy changes it |
| Using a toy | Toy material against base | Section 6.2 table; unknown material gets water-based only |
| Using condoms | Base, maker labeling | Section 6.1; oil and unlabeled hybrids left out |
| In the shower | Staying power under water | Silicone first, with a fixed slip note; says water-based rinses away |
| Massage | Oil or candle | Massage oils and candles, external only; the "used with" question is skipped |
| Lasts longer / cleans up easily | Base | A "feel" refinement on the result |
| Warming, cooling, tingling | Maker-stated sensation | Opt-in refinement only; never a default pick |
| Sensitive or irritation-prone | Maker-labeled claims only | Labeled-claim refinements, sensation products out, clinician line shown |
| Dryness and comfort | Plain formulas | Same as sensitive; moisturizers are not picks; clinician line shown |
| Trying to conceive | Maker labels it for conception | Shows the products labeled for it (2 today) and says so; clinician line shown |
| Vegan, natural, organic | Maker-labeled claims | Refinement shown only where enough labeled products exist |
| "Just pick one for me" | An editorial default | One tap; the default pick is on screen before any answer |
| Travel, sampler, gift | Size | Size choice on the pick |
| Knows the brand already | Brand | Brand filter in the "see all" list |
| Arriving from a toy page or the cart | The toy | Toy carried in and shown; result on arrival |
| Buying a douche or enema | Anal use | Arrives with "anal" answered |

One use case from the first draft is withdrawn. "Massage that turns into sex" cannot be served:
massage oils and candles are external only and are never shown as lube or alongside condoms.

## 5. How it works for the customer

### 5.1 The questions

Two questions, each skippable. Question wording is content and goes through the voice gate; the
answer keys are fixed.

1. What it is for: vaginal sex, anal, oral, solo, massage, in the shower.
2. What it is used with: a toy, condoms, both, neither. Skipped on the massage branch.

If the answer is "a toy" and no toy was carried in, one follow-up asks what the toy is made of:
silicone; soft or jelly-like; glass, metal or hard plastic; not sure.

There is no gender question and no experience-level question.

Everything else is a refinement shown on the result, never a gate: feel (light, thick), flavor,
warming or cooling, maker-labeled claims, size, brand. A refinement chip appears only when enough
in-stock products carry that labeled fact to make it useful.

### 5.2 Arrival states

- Cold arrival at `/lube`: question one fills the first screen on mobile, with "Skip" and "Show my
  pick now". The default pick is already rendered directly below it. On desktop the questions sit on
  the left and the pick is visible on the right from first load.
- Arrival from a toy page or the cart: the toy is carried in, shown in a row at the top ("For your
  [toy], silicone. Change"), and the result is the first screen. From the cart with several toys the
  strictest rule among them applies ("For the toys in your bag").
- Arrival from a douche or enema page: "anal" is answered.
- If the carried toy's material is not on file, the page says so and applies the unknown-material
  rule.

Each answer is a plain link that changes the URL. The page works without JavaScript.

### 5.3 The result

```
MOBILE, question state (375px)
+-----------------------------------+
| FIND YOUR LUBE            1 of 2  |
| What's it for?                    |
| [For your <toy> . silicone]Change |   only when a toy was carried in
|                                   |
| ( Vaginal sex                 > ) |
| ( Anal                        > ) |
| ( Oral                        > ) |
| ( Solo                        > ) |
| ( Massage                     > ) |
| ( In the shower               > ) |
|                                   |
| Skip   .   Show my pick now       |
+-----------------------------------+

MOBILE, result state
+-----------------------------------+
| [Anal x] [Silicone toy x] [Edit]  |
| YOUR PICK                         |
| +--------+ <Brand> <Product>      |
| | tinted | Water-based, thick     |
| | tile   | <fact line>            |
| +--------+ $14.95                 |
| Latex condoms   Labeled for them  |   facts list, at most three rows
| Silicone toys   Fine, water-based |
| Flavor          Not on the label  |
| Size  (2 oz) (4 oz) (8 oz)        |
| [      I'll take it <heart>   ]   |   the only coral element
| Ships plain. Statement reads XDIPX|
| Take a peek ->                    |
+-----------------------------------+
| Also fits: [alternate] [alternate]|
| See all 23 that fit ->            |
| GOES WELL WITH   (up to three)    |
+-----------------------------------+
```

- One pick. Two alternates, each differing from the pick in base or brand so they are real
  alternatives.
- The add-to-cart is inside the first viewport at 375 by 667.
- The size selector appears when sizes are reliable (section 7.5) and defaults to the second
  smallest. Otherwise the single size is shown as text.
- "See all that fit" opens the full list on the same page, with the answers as editable filters.
  Products whose maker is silent on a fact the customer asked about sit in their own group, headed
  to say so.
- When the answers leave nothing, the page names the answer that caused it and offers to drop it.
  It never renders empty.
- When a product has no usable image, the tile shows the base as a word.

### 5.4 What goes with it

Shown below the add-to-cart, never between the pick and its button. At most three, in this order:

1. A toy cleaner.
2. Condoms, only when the customer said condoms and the pick's base allows it.
3. One toy whose material suits the pick, only when the customer arrived without a toy.

Never shown as a pairing: numbing, desensitizing or delay products; arousal gels on the anal
branch; a second lube; anything out of stock. Nothing is pre-ticked or auto-added.

Each pairing carries a one-line reason from a fixed, gated set keyed by rule.

## 6. Compatibility rules

These rules are code, held in one tested module. They are never editable as content. The accuracy
reviewer's ratings are in brackets: firm, cautious default, or labeled only.

### 6.1 Condoms

"Condoms" means latex unless the maker's label says otherwise, because the picker does not ask.

| Product | Shown when the customer says condoms |
|---|---|
| Water-based or silicone-based, maker labels it for latex condoms | Yes, and eligible to be the pick |
| Water-based or silicone-based, maker silent | In the list only, never the pick (owner decision D1) |
| Hybrid | Only when the maker labels it for latex condoms |
| Oil-based, or any oil in the ingredient list | Never [firm] |
| Massage oils and candles | Never [firm] |

Evidence: oil degrades latex and polyisoprene in lab data; field breakage data is mixed but points
the same way. Polyurethane, nitrile and lambskin compatibility could not be confirmed from
independent sources, so those materials are not modeled.

### 6.2 Toys

| Toy material | Water-based | Silicone lube | Hybrid | Oil-based |
|---|---|---|---|---|
| Silicone | Yes [firm] | No [cautious default] | No [cautious default] | Only if the maker labels it toy-compatible |
| TPE, TPR, jelly, PVC, rubber, skin-like blends | Yes [firm] | No [cautious default] | No [cautious default] | No [firm] |
| ABS plastic, glass, steel | Yes | Yes | Yes | Yes [firm] |
| Stone | Yes | Only if labeled | Only if labeled | Only if labeled |
| Unknown or not on file | Yes | No | No | No |

A toy's material counts as known only when it came from first-party text. The 3,136 toy materials
written before that gate existed (ticket #19981) are treated as unknown for this purpose until they
are rechecked. A wrong "glass" on a silicone toy would otherwise let a silicone lube through.

At launch this means most toy arrivals may get water-based picks only. That is a correct
recommendation for every material, so the entry still works; what waits is offering silicone lube
for hard-material toys. The dry run in step 1 reports how many toys have a first-party material.
A customer who answers the material question themselves gets the full table for that answer.

### 6.3 By use

- Anal: thickness and staying power decide. Warming, cooling and tingling products are left out
  unless the customer asks for them. The page never says a product prevents pain or tearing.
- Oral: only products the maker labels for oral use. A flavored product with no stated use is not
  offered for vaginal or anal use.
- Massage: oils and candles, stated as external only.
- Shower: silicone first, with a slip note. Water-based is described as rinsing away.
- Sensitive, dryness, trying to conceive: only maker-labeled claims, sensation products out, the
  clinician line shown. pH and osmolality are not shown or filtered on; pH is on file for 5
  products.
- Sensation products are never the default pick, and the fact must come from maker text, not the
  `matters:warming` tag.

### 6.4 Words the page may and may not use

- A maker-stated fact reads "labeled for latex condoms". A rule-derived fact names the base and the
  rule: "water-based, which latex condoms tolerate".
- An absent claim reads "not on the label" or "the maker doesn't say". Absence is never "free of".
- Never: "safe", "condom-safe", "hypoallergenic", "gentle" as a claim, "yeast-safe", "safe to
  swallow", "fertility-safe", "prevents", "relieves", "WHO-compliant", "bestseller", "popular".
- No general disclaimer about infection or pregnancy. The page makes no protection claim to
  disclaim.

## 7. The facts layer

This comes first. The picker reads nothing else about a lube.

### 7.1 What is stored

One JSON product metafield in the `xdipx` namespace (working name `lube_facts`), versioned, readable
by the storefront. Required facts:

- `kind`: lubricant, massage oil, massage candle, or excluded with the reason. A product is in the
  picker only when `kind` is set. This replaces any reliance on `productType` or taxonomy leaf.
- Base; whether any oil is in the ingredient list.
- Maker-labeled uses (vaginal, anal, oral, toy, massage, shower).
- Latex condom status: labeled yes, labeled no, derived from base, or unknown.
- Maker-labeled toy compatibility.
- Flavor, scent, sensation effects.
- Maker-labeled claims (glycerin-free, paraben-free, fragrance-free, vegan, organic, labeled for
  conception). Only what the label says.
- Thickness, when the maker's words support it.
- For every fact: its source (maker text, Shopify attribute, category tag, rule, reviewed), the
  verbatim quote when the source is maker text, and a confidence.
- A hash of the facts, used to invalidate stored lines when a fact changes.

Size families reuse the existing `xdipx.catalog_group` written by `scripts/lib/catalog-grouping.ts`.

### 7.2 Where facts come from

- Sources: `custom.original_description` after `cleanDescription()` (83 products still carry the
  feed encoding bug), the product title, the `shopify.*` category attributes, and `cat:` tags.
- Never from `descriptionHtml`, never from `matters:*` tags.
- Method: a batch extraction over the maker text with a strict schema and a verbatim quote per fact,
  on the existing batch-only, token-logged path. A deterministic check then rejects any fact whose
  quote is not found in the source text, and compares the result with the Shopify attributes and
  category tags.
- Agreement between sources becomes a fact. Disagreement becomes a row on the review list. Silence
  becomes "unknown".
- The 45 products with no maker text get base from attributes and tags and "unknown" for the rest.

### 7.3 Review

- The review list is an admin page (additive route, wrapped in `ResponsiveTable`). Each row shows
  the product, the conflicting sources and their quotes.
- A reviewer resolves a row from a first-party source: the maker's own page or the label image. The
  decision is written into the metafield with source "reviewed". An unresolved row stays "unknown",
  which is always the conservative outcome.
- The owner is not the reviewer. The product team owns the list.
- A reviewed fact is never overwritten by a later derivation run or by re-enrichment.

### 7.4 Collections and tags

- JSON cannot drive a Shopify smart collection. Derived tags (for example `lube-base:silicone`) are
  written only from agreed or reviewed facts, following the `shelf:<type>` precedent.
- The lube collections (Water-based, Silicone, Hybrid, Flavored, Anal) are re-pointed at those tags.
  Handles do not change. The "Hybrid Lubircants" title is corrected; its redirect already exists.
- Membership changes are staged, and a title change and a membership change never land in the same
  window, so a ranking change can be attributed.
- Enrichment stops writing base and warming `matters:` tags on lubes; those are derived from facts.

### 7.5 Sizes

Variant option names are reliable for a size choice on about 30% of products (Volume 148, Size 37
of 624). A size selector is offered when the option is named Volume or Size, when sizes parse
cleanly from variant titles, or when `catalog_group` links size-split products. The "Color" option
is never read as size.

### 7.6 New products

The import and enrich path gets a step after enrichment that derives facts for anything in the
lube or massage categories and files low-confidence results for review. It publishes no copy.

### 7.7 Pairing candidates and entry pages

The same rule that guards the picker set guards pairings: a product is a pairing candidate only
when its `kind` is set. The facts layer therefore also classifies two small groups.

- Toy cleaners (36 in the liquids set): `kind` toy cleaner.
- Condoms (taxonomy leaf hb-1-5): `kind` condom, with the condom material taken from maker text.
  A condom is paired only when its material is latex and the pick's base passes section 6.1.

Everything else in the liquids set (arousal gels, numbing and delay products, oral enhancers,
moisturizers) is written as `kind` excluded with its reason, so nothing reaches a pairing slot by
omission.

Toys are identified by the toy branch of the Shopify taxonomy (ma-1-4), which the September
category sweep filled, never by tags. Douche and enema pages are a short handle list produced and
reviewed in the dry run.

## 8. Architecture

- **Storage.** Facts on the product in Shopify, per section 7. No database table and no migration.
- **Index.** A lube-only index of its own (`lube-index.server.ts`), built from paged Admin reads of
  products whose `kind` is set, plus a compact map of toy handle to first-party material. Stored in
  KV under a versioned key. It does not extend the Compass index, which crawls the whole catalog and
  reads Neon on a miss.
- **No Neon on render.** A request for `/lube` makes zero database queries. Stock and price come
  from the index and are allowed to be up to one build old.
- **Cold start.** Read order: in-process memo, the KV index, a last-good copy of the default picks
  kept in KV with no expiry, then the questions with a link to the Lubricants collection. The page
  never renders empty and never calls `triggerDiscoveryRebuild`. The last-good copy is not a
  committed file, so it cannot drift from the catalog by more than one failed build. If a stale
  pick has sold out, the add-to-cart says so and offers the first alternate.
- **Rebuild.** On an existing hourly cron slot. If a new cron is added it gets an entry in
  `app/lib/cron-expectations.ts`.
- **Engine.** One pure module with no I/O (`app/lib/lube-engine.ts`): facts and answers in, a pick,
  alternates, a filtered list and pairings out. The rule tables in section 6 are data inside it,
  covered by unit tests. The page, the toy PDP link, the cart drawer and, later, text and phone use
  the same module.
- **Order of decisions in the engine.** Hard exclusions; then eligibility (maker-labeled before
  rule-derived); then fit to the answers; then completeness of facts; then stock depth; then a
  stable tie-break. Margin and price are not inputs.
- **Editorial pins.** A default pick per situation can be pinned as content. A pin is used only if
  it passes the hard exclusions at render time. The no-answer default must pass every rule under
  the strictest answers: water-based, maker-labeled for latex condoms, no sensation effect.
- **Page.** A new route at `/lube`. Answers live in whitelisted, normalized query parameters; the
  loader computes the result on the server. No `useEffect` data fetching, no `useFetcher` for
  results. Unknown parameters are dropped before the cache key is formed.
- **Content.** One new additive Sanity singleton (`lubePickerConfig`): question and chip wording,
  default picks, pairing reason lines, intro copy. Rules and exclusions are not in Sanity.
- **Protected paths.** None of this touches one. No PR here needs an owner merge by policy.

## 9. Entry points

In order of expected value:

1. Toy PDP: one link in the pairing zone, shown only on toys, to `/lube?toy=<handle>`, marked
   `rel="nofollow"`.
2. Cart drawer: the lube suggestion comes from the engine. This replaces the tag match in
   `app/lib/emma-cart.server.ts`, which treats any product tagged "lube" as suitable and never
   checks the toy.
3. Douche and enema PDPs: a link with "anal" answered.
4. Lubricants collection: one slim strip above the grid.
5. Footer: one link beside "Lubricants".
6. The Compass: one link out.

Text and phone Emma adopt the engine in a later change. `pickLubeFallback` returns a search query
and is pinned by tests, so its contract changes deliberately and separately.

## 10. Words

- Register: questions at 4 to 5, chips at 3 to 4, compatibility lines at 3 to 4. Desire belongs in
  the page's opening line and the pairing block, and nowhere a fact sits.
- The charter's rule against conditional language applies to sensation. Compatibility lines hedge
  honestly.
- Two lines per product:
  - A fact line, assembled by template from facts when the index is built. It is not stored on the
    product, so it cannot go stale. It carries every compatibility statement.
  - A sensory line at 5 to 6, written once at enrichment from the structured facts only and stored
    on the product with the facts hash. It may contain no compatibility claim, so prose cannot
    overclaim.
- The sensory line is shown only after it passes the voice reviewer and the accuracy gate. Without
  an approved line the page shows the fact line alone. A change to a product's facts hides the
  sensory line until it is re-gated.
- The first release ships with fact lines only.
- Emma has no lived experience: lines speak to what the reader will feel. No "I love", "my go-to",
  "known for", and no reason built by joining tags.
- Fixed lines live in one file, each gated once: the unknown-fact line, the exclusion line, the
  shower slip note, and the clinician line. Draft of the clinician line, pending both gates: "Lube
  is for comfort and doesn't treat anything. If this keeps happening, a clinician can help you work
  out why."
- CTAs from the whitelist: "I'll take it" with the heart on the pick; "Take a peek" on alternates
  and the PDP link; "Show me" on the full list; "Find your fit" on entry links. The pairing heading
  is a plain noun phrase.
- Page name and H1: "Find your lube". Massage appears as an answer, not in the name.
- A CI test scans stored lines for repeated phrases across the set.

## 11. Design

Bound by `docs/design-doctrine.md`.

- One coral element per viewport: the add-to-cart. Price, kicker and links are ink. Plum appears
  only on the H1's emphasized word.
- Compatibility facts are a plain definition list with hairline rules, at most three rows, with a
  source line beneath ("From the maker's label"). No checkmarks, shields, hearts or pill badges.
- Unknown facts render as "Not on the label" in secondary ink. They are never hidden.
- Product images sit on a tinted tile at 4:5 with the packshot blended into the tint. Ground by
  kind: paper for water-based, plum-soft for silicone and hybrid, coral-soft for oils and massage.
  The base is always written as text as well.
- Generated art only for pinned default picks.
- Motion: the pick card and its image are never wrapped in `Reveal` (the image is the LCP).
  Alternates and the list use the existing staggered reveal. A 150ms dim covers a pending
  navigation. No skeleton swap and no scroll jump on an answer.
- New components: `PickerStep`, `AnswerStrip`, `CarriedToyRow`, `LubePickCard`, `LubeFactsList`,
  `BaseTintTile`, and a `ChipLink` variant with no coral dot. Reused as they are: `Reveal`,
  `OptimizedImage`, `StorefrontProductCard`, `Rail`. `FitCard` is not reused: it spends coral three
  times and writes "Known for".
- Mobile first at 375px. Option rows are at least 56px tall.

## 12. Search and answer engines

- `/lube` is indexable, self-canonical, in the sitemap, with a markdown twin listed in `llms.txt`.
- Every answered state is canonical to `/lube`, carries `noindex, follow`, and `/lube?` is added to
  the shared disallow list in the robots route. Both are needed: `noindex` alone still costs a
  crawl.
- No landing paths for combinations. The Notebook owns "lube for silicone toys", "lube with
  condoms" and "anal lube". Content-plan row 13 ("which lube should I use") is re-scoped to point at
  the picker.
- The full rules table lives on one Notebook explainer as an HTML table with stable row IDs. The
  picker shows the single rule that applies and links to it. Unknown cells read "not stated by the
  maker".
- Structured data on `/lube`: WebPage and BreadcrumbList. No ItemList, HowTo, Product or Offer.
- Title and meta description at register 4 to 5.

## 13. Measurement

Events, each carrying the entry point: `picker_view`, `picker_answer`, `picker_result`,
`picker_pick_add`, `picker_pairing_add`, `picker_see_all`.

Read at day 30:

- Attach rate: share of toy and douche carts that end with a lube. Baseline about 1 in 8.
- Picker add rate: pick adds over picker views.
- Pairing add rate.

Success: attach rate at 25% or better, and picker add rate at 15% or better on at least 50 views.
Rework: fewer than 50 picker views in 30 days (the entries are the problem) or an add rate under
5%. No revenue claim before day 90.

## 14. Approaches considered

1. **Guided picker on its own page. Chosen by the owner.** Makes the choice for the customer and
   holds the rules in one place that the cart, the toy page and text can share. Most work.
2. **Filters on the Lubricants collection.** Cheapest. Leaves a long list, names no pick, and turns
   safety into a filter a customer can skip.
3. **A lube mode in the Compass.** The Compass index has no lube facts, scores on mood and audience
   tags that are wrong here, and hides products under $35. More work than option 1 for a worse fit.
4. **A live chat with Emma.** Dropped: answers vary on a safety topic and each use costs money.

## 15. Order of work

1. Facts, dry run. Derive facts for the whole set and produce the review list. Writes nothing.
2. Facts, written. Metafield definition, facts written for agreed products, derived tags,
   collections re-pointed in stages, and the corrections in section 16.
3. The picker. Index, engine, `/lube` with two questions, the result, the list, pairings limited to
   cleaner and condoms, the toy PDP link, the cart drawer swap, the douche link, measurement, and
   the search rules. Fact lines only.
4. After launch. Sensory lines through the gates; toy materials rechecked so toy pairings and
   silicone-lube matches widen; text and phone moved to the engine; the Notebook rules explainer.

Bulk writes to live products run as a dry run first. The session or agent that builds step 2
applies them with the script's `--apply` flag after QA and the accuracy reviewer have read the
dry-run report. No new valve: the writes are an additive metafield and tags, and the script can
remove what it wrote. Collections are re-pointed one at a time.

Launch gate between steps 2 and 3. The picker goes live when:

- a no-answer default pick exists that is water-based and maker-labeled for latex condoms;
- every "what it is for" answer has at least three eligible in-stock products with no other
  answer given (a pick and two alternates);
- every "what it is for" answer combined with condoms has at least one maker-labeled product, or
  the page's honest "nothing labeled for this" state has passed the voice gate.

A branch that misses the gate is left off the question until it passes.

Cost: the extraction in step 1 is one batch job over about 530 products. Estimated at a few
dollars on the API key; not measured. Nothing else in steps 1 to 3 spends money.

## 16. Existing copy and code this corrects

Found during the review. Each is wrong today, independent of the picker.

- `app/lib/sms-v2/templates/category-explainers.ts:35-37`: says hybrid lube means not having to
  "worry as much about toy compatibility" and calls water-based "safe with everything". Hybrids
  contain silicone.
- `app/lib/faq-content.ts:65` and `scripts/seed-category-pages.ts:182-192`: omit oils, condoms,
  hybrids and soft toy materials.
- `app/lib/emma-cart.server.ts:155,236`: lube pairing by tag, no toy check. Lines 211, 234 and 237
  contain em dashes and "trust me".
- `app/components/discovery/FitCard.tsx:46-49`: writes "Known for" against its own comment, from
  joined tags.
- `studio/schemas/kbCompatibilityRule.js`: a boolean cannot hold "depends" or "unknown" and has no
  source or condom type. Needs a new additive type that the engine's table feeds.
- `app/routes/_layout.discover.tsx`: no robots tag on `?preset=` and `?fresh=1`.
- `docs/design-doctrine.md` header says v1.4 where `CLAUDE.md` cites v1.5.

## 17. Where the team disagreed

| Point | Positions | Settled as |
|---|---|---|
| Number of questions | Draft had four; conversion wanted two with the rest as refinements; design drew a four-step stepper | Two questions, refinements on the result |
| First screen on mobile | Conversion wanted a default pick with its button above the fold before any question; design wanted the question | Contextual arrivals land on the result. Cold arrivals see question one with the default pick directly below |
| Landing paths | Page structure wanted four; search wanted none | None in the first release |
| Navigation | Page structure wanted a top-nav item; conversion wanted contextual entry only | No top-nav item. Footer and collection strip only |
| Fact storage | Architecture wanted JSON alone; Shopify wanted typed fields for collections | JSON as the evidence record, derived tags for collections |
| Standard Shopify attributes | Architecture would fill them in a separate change; Shopify would only read them | Read only in this work |
| Unknown condom compatibility | Architecture would exclude; accuracy allows a lower "derived" tier | Derived products appear in the list, never as the pick (D1) |
| Silicone lube on silicone toys | Draft called it a hard rule; accuracy rates it a cautious default and widens it to hybrids and soft materials | Enforced as section 6.2, described on the page without alarm |
| Reason line | Draft assembled it by template; voice called that a tic | Two lines: templated facts, written sensory line, gated |

## 18. Decisions for the owner

- **D1. Rule-derived condom wording.** When the maker is silent, may the list show a water-based or
  silicone-based lube with the line "water-based, which latex condoms tolerate"? Recommended: yes,
  in the list only, never as the pick. The alternative is to hide those products whenever a
  customer says condoms, which removes about half the lubricants from view.
- **D2. A named health reviewer on the page.** `docs/store-team/health-review-workflow.md` allows a
  credentialed reviewer identity. Recommended: none in the first release, because the page states
  only what labels say.
- **D3. A disclaimer about infection or pregnancy protection.** Recommended: none. The page makes
  no protection claim, never uses "safe", and pairs latex condoms only. A disclaimer would imply a
  claim the page does not make.
- **D4. The clinician line.** Recommended: approve the draft in section 10, subject to the voice and
  accuracy gates. It shows on the sensitive, dryness and trying-to-conceive refinements only.
- **D5. Multi-buy pricing on lubes** (for example 4 or more at 10% off). Recommended: not in the
  first release. The result shows the distance to free shipping as a plain fact. Reopen at the
  day-30 read if the picker adds to carts but baskets stay small.
- **D6. Spend on the one-time facts extraction.** Recommended: run it on the Max subscription
  through the from-file enricher path where that works, with a hard cap of $10 on the API key for
  the rest. The estimate is a few dollars and is not measured.
- **D7. The name.** Recommended: "Find your lube" at `/lube`. Massage appears as an answer.

Approving this document as written accepts all seven recommendations and the rule tables in
section 6.

### Calls the team made, recorded so they can be overturned

| Question | Raised by | Call |
|---|---|---|
| Toy cleaner pre-ticked or auto-added? | conversion | No. Nothing is pre-selected |
| Landing paths such as `/lube/anal` in the first release? | page structure | No. The Notebook owns those queries |
| Accept that combination queries get no page of their own? | search | Yes |
| Retire the generated `matters:` base and warming tags on lubes? | Shopify | Yes, replaced by tags derived from facts, one collection at a time |
| Top-navigation entry? | page structure, conversion | No. Footer link and a strip on the Lubricants collection |
| Margin or price as a ranking input? | session lead | No. Fit decides |
| Sensitive, dryness and trying-to-conceive in the first release? | accuracy | Yes, as label-only refinements with the clinician line |
| Sensory lines in the first release? | voice | No. Fact lines only until the gates pass |
| Fill the standard Shopify category attributes? | architecture, Shopify | Read them, do not write them, in this work |
| Toy-material recheck before launch? | builder check | No. Step 4, with the count reported in step 1 |
| Who applies bulk writes? | builder check | The building session, after QA and the accuracy reviewer read the dry run |
| Numbing and delay products in pairings? | accuracy | Never |
| Content-plan row 13 ("which lube should I use")? | search | Re-scoped to point at the picker |

## 19. Left to the builder

The exact JSON shape of the facts metafield; parameter names and their order; KV key naming and
which cron slot rebuilds the index; score weights inside the order given in section 8; the layout
of the review page; component internals; the threshold for showing a refinement chip.

## 20. Acceptance tests

1. A request for `/lube` makes zero Neon queries.
2. With KV empty, `/lube` renders a pick or a link to the collection, never an empty page.
3. No oil-based product, massage oil or candle appears in any result when the answers include
   condoms.
4. No silicone or hybrid lube appears when the toy material is silicone, soft, or unknown.
5. A toy whose material predates the first-party gate is treated as unknown.
6. The no-answer default pick passes every rule under the strictest answers.
7. A pinned pick that fails a hard exclusion is not shown.
8. Every maker-text fact in the metafield has a quote found verbatim in the cleaned source text.
9. A reviewed fact survives a derivation re-run and a re-enrichment.
10. A product with no `kind` never appears in the picker.
11. No rendered string contains "safe" as a product claim; unknown facts render as "Not on the
    label".
12. At 375 by 667 the add-to-cart on the result is in the first viewport, and the viewport has one
    coral element.
13. An answered URL returns `noindex, follow` with a canonical of `/lube`, and `/lube?` is
    disallowed in `robots.txt`.
14. An unknown query parameter does not change the response or the cache key.
15. The pairing block shows at most three items, none of them a numbing product, a second lube, or
    out of stock, and nothing is pre-selected.
16. The page works with JavaScript disabled.

## 21. Changes made during the build (2026-12-21)

The accuracy reviewer and QA read the facts dry run and the page before anything was written. These
calls came out of that and differ from, or add to, the sections above.

- A label counts as a condom label only when its quote names condoms. "Latex safe" and similar
  wording goes to the review list and the product stays in the list-only tier.
- Butters, triglycerides, mineral oil, petrolatum, lanolin and plant oils in an ingredient list set
  "contains oil". A product with oil, or with an open question about oil or base, gets no condom
  status until a reviewer clears it. PEG-n hydrogenated castor oil does not count as oil.
- A kind that comes from a catalog rule alone, with no maker text agreeing, is left out of the
  picker until reviewed.
- A lubricant with no known base is never shown, for any answer.
- The sensitive and dryness answers keep only products labeled glycerin-free or fragrance-free, and
  leave out flavored products, products with oil, products with a sensation, and products whose
  ingredients name glycerin. Paraben-free alone does not qualify.
- "Trying to conceive" is closed in this release. One product qualified, on a loose quote. The
  logic is in place behind `OPEN_NEED_ANSWERS`.
- Massage with condoms returns no product, with the line that massage oils and candles do not go
  with condoms and links to drop either answer.
- The page says "labeled for latex condoms" only when the maker's quote names latex. Otherwise it
  says the maker labels it for use with condoms.
- "Everything that fits" renders 24 products at a time behind a plain "show more" link, so the page
  stays near 120 KB.
- Entry links, the sitemap entry and the llms.txt entry appear only when the launch gate passes on
  live data. There is no separate valve.
- A candle pick carries a line about testing the wax on the wrist before pouring.
