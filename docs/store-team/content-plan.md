# Notebook Content Plan

> Binding operating plan for the `content-writer` agent (daily Notebook post). Loads after the gate, alongside `docs/store-team/mission-brief.md` and `docs/emma-voice.md`. The voice charter outranks this file for any customer-facing words. Advisory sibling to the homepage `merch-calendar`; the marketing calendar is the shared clock.

## 1. Mission and AEO role

The store's technical LLM surface is already strong: 4,111 product `.md` twins, `llms.txt`, and full JSON-LD. The gap is the answer layer. One Notebook post, no guides, no comparisons. LLM answer engines (ChatGPT, Perplexity, Claude) cite buying-guide and comparison content far more than product pages, and Google AI Overviews largely suppress adult queries, so those three chat engines are the battleground. Every daily post is one more answer-shaped page an engine can lift a sentence from with a citation back to xdipx. Volume plus structure is the whole strategy: answer the question the way a person asks it, embed an honest in-stock product, link into a collection, and let the JSON-LD do the rest.

Cadence ties to the weekly theme calendar so the whole store tells one story. When `merch-calendar` sets a theme week (the current one is Air-Pulse 101), the Monday guide slot targets that family's top question, the homepage features it, and the Notebook builds the durable citable page underneath it. Themes are editorial curricula, not sales events (charter: "teaches first, the offer rides along"). The post earns citations for weeks after the theme moves on; that compounding library is the point.

## 2. Weekly slot themes

One post per day, seven per week. Guides remain the anchor format (they carry the ItemList JSON-LD and win the highest-intent queries); the owner added two editorial formats in 2026-07 — the weekly podcast review and the twice-weekly Real Talk problem→resolution narrative (see §8).

| Day | Category | Slot intent |
|---|---|---|
| Mon | guides | Anchor guide. Syncs to the marketing-calendar theme week (see rule below). |
| Tue | real-talk | Problem → root cause → resolution narrative (§8B). |
| Wed | guides | Category explainer matching one of the 24 collections. |
| Thu | podcast-notes | Weekly podcast review from the pending `podcastReviewBrief` (§8A). No brief pending → fall back to a care post. |
| Fri | real-talk | Second problem → resolution narrative (§8B). |
| Sat | care | Cleaning, storage, material safety, sharing. |
| Sun | comparisons | Head-to-head; alternate with wellness-basics when the comparisons queue is thin, or overflow guide if the theme needs two. |

Weekly mix: 2 guides, 2 real-talk, 1 podcast-notes, 1 care, 1 comparisons/wellness-basics. When a flex slot opens (no pending podcast brief, thin queues), it reverts to a guide — guides stay the priority format.

**Structured comparison-doc quota: seed 1 per week until 3-5 exist (added 2026-08-18, #3892).** This is the `_type:comparison` Sanity doc that powers the `/compare/{slug}` route (with its ItemList/FAQ schema and `.md` twin), which is a **different artifact** from the Sunday `blogCategory:comparisons` Notebook post above. The compare infra shipped (route, `.md` twins, and the `studio/schemas/comparison.js` doc type all live on `main`, suggestion #2389 applied) but `count(*[_type=="comparison"])` is still 0, so tracker milestone `p1-2-compare` sits RED for lack of content, not code. Until at least 3 (target 3-5) `_type:comparison` docs are published, seed **one per week**: the seo-curator's Sunday planning (`routine-seo-curation.md` Step 5) picks the head-to-head from the same comparison queue it already reads and hands it to the content lane to author as a `comparison` doc (honest in-stock embeds, both sides real), rather than only ever producing the Notebook `comparisons` post. Once 3-5 are live the quota lapses and comparison work returns to the normal Sunday cadence. Never fabricate a comparison to light up the route; if no honest head-to-head is available a week, say so and skip.

**Theme-sync rule.** At Monday run start, read `marketing_calendar` for the active theme. The Monday guides slot must target that theme's product family and its top LLM question. During Air-Pulse 101 week, the Monday guide answers an air-pulsation query (for example "how does a clitoral suction toy work"). If the Sunday flex slot is needed, use it for a second angle on the same theme. Off-theme weeks default to the backlog order below.

## 3. 30-day topic backlog

**Selection order (since the keyword-bank wiring):** the daily writer picks from the Sanity
`seoContentBrief` queue first (planned weekly by the seo-curator routine from approved keyword
clusters); this backlog is the fallback floor when the queue has nothing queued, and the slot
themes in §2 plus the standing rules in §7 remain binding either way. Sunday planning also
considers the Saturday trend-scout's pending `trendTopicBrief` proposals (adopt/skip/expire rules
in `docs/store-team/routine-seo-curation.md` Step 4b), so live community discourse can shape the
queue without bypassing it.

Slugs and titles are answer-shaped to match how people phrase questions to an LLM. Collection handles are representative of the 24 live collections and must be validated against the live list before linking. No prices in any body copy.

**Standing rule (added 2026-08-03, restated 2026-08-23).** Validate every collection handle against the live collection list (`https://xdipx.com/sitemaps/collections.xml`) before linking; a handle that 404s is never shipped. This binds **both** the daily writer at link time **and** the `seo-curator` when it writes a brief's `internalLinks` value — a dead handle carried in a queued `seoContentBrief` propagates the 404 into a published post exactly as a dead handle in this table does. Handles renamed since launch, all corrected in the table below and verified 200 on 2026-08-23: `air-pulse-suction` → **`suction-air-pulse`**; `remote` → **`app-controlled`**; `rabbits` → **`rabbits-dual-action`**; `wellness` → **`kegel-exercisers`**. Re-verify before assuming any handle still resolves; collection handles change without notice.

| # | Slug | Working title | Category | Target query | Embed (handles / types) | Internal links |
|---|---|---|---|---|---|---|
| 1 | how-to-choose-your-first-sex-toy | How Do You Choose Your First Sex Toy? | guides | "what sex toy should I buy first" | beginner bullet, small air-pulse, glass | /collections/vibrators, /collections/suction-air-pulse |
| 2 | how-does-a-clitoral-suction-toy-work | How Does a Clitoral Suction Toy Work? | guides | "how do air pulse toys work" | 2-3 air-pulse | /collections/suction-air-pulse |
| 3 | air-pulse-vs-clitoral-vibrator | Air Pulse vs Clitoral Vibrator: Which Is Right for You? | comparisons | "air pulse vs vibrator" | 1 air-pulse, 1 finger-clit | /collections/suction-air-pulse, /collections/vibrators |
| 4 | how-do-you-use-a-wand-massager | How Do You Use a Wand Massager? | guides | "how to use a wand vibrator" | 2 wands | /collections/wands |
| 5 | how-do-you-clean-a-sex-toy | How Do You Clean a Sex Toy? | care | "how to clean a sex toy" | toy cleaner, 1 silicone toy | /collections/lubricants, /collections/wands |
| 6 | what-does-a-couples-vibrator-do | What Does a Couples Vibrator Do? | guides | "best vibrator to use with a partner" | wearable, remote | /collections/couples, /collections/app-controlled |
| 7 | is-silicone-body-safe | Is Silicone Body-Safe? What to Look For | wellness-basics | "is silicone body safe" | 2 medical-grade silicone | /collections/vibrators, /collections/dildos |
| 8 | wand-vs-bullet-vibrator | Wand vs Bullet Vibrator: How to Pick | comparisons | "wand or bullet vibrator" | 1 wand, 1 bullet | /collections/wands, /collections/bullets-eggs |
| 9 | what-is-a-rabbit-vibrator | What Is a Rabbit Vibrator, and Who Is It For? | guides | "what does a rabbit vibrator do" | 2 rabbits | /collections/rabbits-dual-action |
| 10 | how-do-you-store-sex-toys-discreetly | How Do You Store Sex Toys Discreetly? | care | "how to store sex toys" | storage pouch, cleaner | /collections/lubricants |
| 11 | how-do-you-start-prostate-play | How Do You Start Prostate Play Safely? | guides | "how to use a prostate massager" | 2 prostate, lube | /collections/prostate-toys, /collections/lubricants |
| 12 | silicone-vs-water-based-lube | Silicone vs Water-Based Lube: Which Should You Use? | comparisons | "silicone or water based lube" | 1 water, 1 silicone | /collections/lubricants |
| 13 | which-lube-should-i-use | Which Lube Should You Use, and When? | guides | "which lube is best" | water, silicone, hybrid | /collections/lubricants |
| 14 | do-kegel-exercisers-work | Do Kegel Exercisers Actually Work? | wellness-basics | "do kegel balls work" | 1 kegel set | /collections/kegel-exercisers |
| 15 | how-do-you-choose-a-g-spot-vibrator | How Do You Choose a G-Spot Vibrator? | guides | "best toy for g-spot" | 2 g-spot | /collections/vibrators |
| 16 | butt-plug-vs-anal-beads | Butt Plug vs Anal Beads: What's the Difference? | comparisons | "butt plug vs anal beads" | 1 plug, 1 beads | /collections/anal |
| 17 | how-do-you-start-anal-play | How Do You Start Anal Play as a Beginner? | guides | "how to start anal play safely" | small plug, anal lube | /collections/anal, /collections/lubricants |
| 18 | can-you-share-sex-toys-safely | Can You Share Sex Toys Safely? | care | "is it safe to share sex toys" | condoms, cleaner | /collections/condoms, /collections/lubricants |
| 19 | what-does-a-cock-ring-do | What Does a Cock Ring Do? | guides | "how does a cock ring work" | 2 cock-rings | /collections/cock-rings |
| 20 | glass-vs-silicone-toys | Glass vs Silicone Toys: How Do They Compare? | comparisons | "glass or silicone dildo" | 1 glass, 1 silicone | /collections/dildos |
| 21 | what-is-a-bullet-vibrator-good-for | What Is a Bullet Vibrator Good For? | guides | "what is a bullet vibrator" | 2 bullets | /collections/bullets-eggs |
| 22 | how-do-app-controlled-vibrators-work | How Do App-Controlled Vibrators Work? | guides | "how do remote app vibrators work" | 2 remote | /collections/app-controlled |
| 23 | how-do-you-care-for-silicone-toys | How Do You Care for Silicone Toys? | care | "silicone toy care and lube compatibility" | 1 silicone toy, water lube | /collections/lubricants, /collections/vibrators |
| 24 | how-do-you-choose-a-stroker | How Do You Choose a Stroker? | guides | "what is a male masturbator" | 2 strokers | /collections/strokers |
| 25 | remote-vs-app-controlled-toys | Remote vs App-Controlled: Which Long-Distance Toy? | comparisons | "remote or app controlled toy" | 1 remote, 1 app | /collections/app-controlled, /collections/couples |
| 26 | what-is-a-body-safe-material | Which Sex Toy Materials Are Body-Safe? | wellness-basics | "safe sex toy materials" | silicone, glass, steel | /collections/dildos, /collections/vibrators |
| 27 | how-do-you-shop-for-couples-long-distance | How Do Long-Distance Couples Shop for Toys? | guides | "best long distance toy for couples" | 2 remote/app | /collections/app-controlled, /collections/couples |
| 28 | how-do-you-start-with-restraints | How Do You Start With Restraints and Bondage? | guides | "how to start bondage safely" | soft restraint, blindfold | /collections/restraints |
| 29 | rabbit-vs-dual-stimulation-vibrator | Rabbit vs Dual-Stimulation: What's the Difference? | comparisons | "rabbit vs dual stimulation vibrator" | 1 rabbit, 1 dual | /collections/rabbits-dual-action, /collections/vibrators |
| 30 | what-is-a-good-first-toy-gift | What Makes a Good First Sex Toy Gift? | guides | "sex toy gift ideas for a partner" | bullet, air-pulse, lube | /collections/vibrators, /collections/lubricants |

Backlog composition: 16 guides, 8 comparisons, 4 care, 2 wellness-basics. Reorder freely to serve the theme week; keep the guide majority intact.

## 4. Series and franchises

The Notebook groups posts into named editorial series (Sanity `blogSeries` docs, surfaced as
"Part N of M" kickers, series rails, and `/notebook/series/{slug}` landings). Series are a
franchising layer over the backlog, not a new content type: the daily post is written exactly as
before, and series membership is an optional `blogPostExtras` doc attached afterward. Franchise
concepts, names, and cover art direction live in `docs/notebook-team/notebook-art-direction.md`
(section 8) and `docs/notebook-team/image-brief.md`; this section only governs how the writer
relates to them.

Launch franchises and their category mapping:

| Series | Slug | Categories it draws from |
|---|---|---|
| First Times | `first-times` | guides (beginner "how do you start / choose your first" cluster) |
| How It Works | `how-it-works` | guides (mechanism explainers, the highest-value LLM-citation shape) |
| Field Notes | `field-notes` | care + wellness-basics |
| Real Talk | `real-talk` | real-talk (the §8B problem and resolution narratives) |
| This or That | `this-or-that` | comparisons (reserved; not seeded at launch) |

Rules:

- **Attachment is optional, never required.** A post publishes on its normal cadence whether or
  not it joins a series. Nothing in the publish gate checks for series membership.
- **The writer may flag a fit, a human or the seed script attaches.** When a new post clearly
  belongs to a launch franchise (its target query sits in that franchise's cluster), note the fit
  in the run summary. Attachment itself is a `blogPostExtras` doc (`series` reference +
  `seriesOrder`), created by `scripts/seed-notebook-content.ts`, an editor in Studio, or a future
  approved instruction to the writer. Do not create series docs ad hoc; new franchises are an
  editorial decision, not a per-post one.
- **Order is beginner-first.** Within a series, `posts[]` order (and `seriesOrder`) reads from
  least to most experience assumed, not by publish date.
- **Series pages are citable surfaces.** Series landings carry CollectionPage + ordered ItemList
  JSON-LD, so keeping a franchise's cluster complete (guide + comparison + care angles) compounds
  the same way the §5 authority clusters do.

## 5. Authority-building priorities

Build topical clusters (guide + comparison + care all linking to the same collection) around these first. Depth on a few collections earns category-query citations faster than one post each across 24.

1. **Air Pulse and Suction** (`air-pulse-suction`). Highest branded-generic query volume in the category ("clitoral suction toy"), the current theme week, and a mechanism that is genuinely explainable in Emma's voice. First cluster to own.
2. **Wands** (`wands`). Evergreen, broad appeal, gateway product, high "how to use a wand" volume. Strong internal-link hub to bullets and air-pulse.
3. **Lubricants** (`lubricants`). Every customer needs it, comparison-rich (silicone vs water, warming, anal), and it overlaps care and every other cluster as an attach embed. Low unit margin but high velocity and cross-link value.
4. **Rabbits / Dual Action** (`rabbits`). Iconic, high "best rabbit vibrator" intent, clear comparison framing against single-stimulation toys.
5. **Prostate Toys** (`prostate-toys`). Underserved by competitors, so the citation gap is winnable, and for-him depth is thin across the market. High-intent, beginner-anxious queries that reward honest, plain guidance.
6. **Couples and Wearable / Remote** (`couples`, `remote`). Differentiator with higher AOV, and the long-distance / app-controlled query trend is rising and under-answered.

Below 300 sessions/week the retro leans on margin math, stock depth, and these heuristics rather than GA4 weighting, and the brief should say so.

## 6. KPIs for the weekly retro

- **Publish reliability.** Posts published vs planned (target 7/7). Missed days get a reason, not a silent zero.
- **Gate pass rates.** Share of posts passing `emma-empathy-reviewer` (voice) and `sex-wellness-reviewer` (accuracy) on first submit, tracked separately. A falling rate is a prompt problem; file an `instructions` suggestion, do not hand-fix.
- **Indexed page count.** Notebook URLs and their `.md` twins in the sitemap and `llms.txt`, week over week.
- **LLM-citation spot checks.** A fixed 20-query tracker run in ChatGPT, Perplexity, and Claude (for example "how does a clitoral suction toy work", "silicone vs water based lube"), at least 5 of them drawn from the Real Talk target-query column (§8B). Log whether xdipx is cited and which page.
- **GA4 referrals.** Sessions and any assisted conversions from `chatgpt.com`, `perplexity.ai`, and `claude.ai` referrers. Weighted only at or above 300 sessions/week; below that, report raw counts and treat as directional.
- **Notebook engagement.** GA4 custom events from the redesign: `notebook_subscribe` (email capture by location), `notebook_embed_click` (post → PDP click-through), `notebook_series_click`, and `notebook_read_depth` (25/50/75/100). Same 300 sessions/week weighting rule; these are the signals that say whether the design earns its keep.

## 7. Standing rules

- **Category maps to JSON-LD.** `guides` posts get ItemList JSON-LD from their product embeds automatically, so any ranked buying guide uses `blogCategory: guides`. Do not put a ranked list in `comparisons`, `care`, or `wellness-basics`.
- **FAQ section is mandatory** on every post. Use answer-shaped question H2s throughout, not statement headings.
- **In-stock embeds only.** At least one honest, currently in-stock product per post. Never embed an out-of-stock or draft product.
- **Honest Emma.** AI guide with no lived experience per `docs/emma-voice.md`. Speak from specs, materials, and review patterns. Never "I tried / tested / own it".
- **Accuracy-gated, with real sources.** Every draft passes the `sex-wellness-reviewer` accuracy gate alongside the voice gate (anatomy/physiology, verifiable statistics, materials safety, realistic expectations). When the gate returns citations on PASS, the post carries a `## Sources` section with 1-2 real named sources (mechanically appended, never invented); zero citations means no Sources section, never padding. No backfill: published posts are not retro-edited to add sources.
- **First person, never third person about Emma.** Emma is the author and writes as "I" or the editorial "we". The copy never refers to her by name or narrates her as a character. No headings or sentences like "Where does Emma add nuance?", "What Emma recommends", or "Emma's take"; name the section by its substance instead ("Where this needs a caveat"). We do not comment on Emma.
- **No medical claims.** Body-safety and material facts only. No treatment, diagnosis, or health-outcome promises. Name materials plainly (medical-grade silicone, glass, stainless steel).
- **No prices in body text.** Pricing lives on the PDP and in the embed component, never in prose. No discount framing that would trip MAP rules.
- **Internal links every post.** At least one collection link and one PDP, using canonical `/products/{slug}` and `/collections/{handle}`. The embedded `blogProductEmbed.productHandle` is also what powers the inbound PDP/collection backlinks — a wrong handle silently breaks them. Full rules: `docs/store-team/internal-linking.md`.
- **No em-dashes, no countdowns, no urgency, CTAs from the whitelist only.** Billing descriptor is always XDIPX.
- **"X, not Y" antithesis cap, whole-document (ticket #7462).** The charter's fresh-language rule
  (`docs/emma-voice.md`) says to watch for and rotate out any phrase that starts repeating, but a
  repeating rhetorical SHAPE is the same defect one layer up from a repeating phrase, and no
  deterministic checker sees it: `check-fresh-language.ts` compares word 6-grams, so the antithesis
  construction (copula or verb, then a comma or full stop, then "not" plus a contrasting noun phrase
  — "a change, not a loss"; "It does not lower the threshold. It meets it.") slips past clean even
  when it runs eight times in one post, because the words never repeat while the mold does. Cap it at
  **2-3 instances per post, at most 1 on a heading** (headings are the most visible repeat), counted
  whole-document including the FAQ block, the same way the aphorism-as-closer cap is counted.

## 8. Editorial formats (owner-added 2026-07)

Both formats live in new `blogCategory` documents (`blogCategory-podcast-notes` "Podcast Notes",
`blogCategory-real-talk` "Real Talk") — content documents, not schema changes. Seed them once
before the first post of each type. All §7 standing rules apply unchanged; the notes below are
additive.

### 8A. Podcast Notes (weekly, Thursday)

The post is written from the week's pending `podcastReviewBrief` (produced Wednesday by the
`podcast-reviewer` routine, `docs/store-team/routine-podcast-weekly.md`). Shape:

1. **What the episode is** — show, hosts (credentials as stated), episode link, one-paragraph setup.
2. **What they got right** — the takeaways Emma affirms, in her own words, quoting sparingly.
3. **Where Emma adds nuance** — the agree/pushback angles from the brief; attributed claims,
   plain-spoken counterpoints, no medical overreach.
4. **Products that fit this conversation** — `blogProductEmbed` blocks drawn from the brief's
   `productAngles`, only where the episode's themes genuinely lead there, in-stock verified.
5. FAQ section as always.

Rules: review-and-commentary framing (link the episode, quote sparingly, never imply the show
endorses xdipx); if the brief says `sourceQuality:'show-notes'`, the post says it reviewed the
episode's published notes; mark the brief `drafted` on claim and `published` + `blogPostRef` when
live. No pending brief on Thursday → the slot falls back to care and the retro notes it.

### 8B. Real Talk (twice weekly, Tuesday + Friday)

A problem → root cause → resolution narrative that ends, where honest, at products that actually
help. Structure is plain H2 prose — no custom Sanity block. **Essay-shaped, not answer-shaped**
(owner-codified 2026-07-28, superseding the question-H2 mandate for this format only; guides and
the other categories stay answer-shaped per the blog addendum):

0. **Direct-answer capsule.** Two sentences at the very top that answer the target query
   directly — the quotable block for LLM/AEO citation. The essay below is what gets read; the
   capsule is what gets cited.
1. **The problem, scene first — illustrative, never sourced-frequency.** Open with a real-sounding
   scene or moment of recognition in the reader's world before any explanation, framed
   **illustratively** ("It is a familiar scene. Someone opens a site and freezes at the first
   choice."). Prefer that scene phrasing over any "what people tell us / what shows up in questions"
   or "more than any other question" framing: the writer has no access to support mail and cannot
   verify a customer-frequency claim, so the charter (which outranks this plan) reads it as
   unsourced customer-feedback and it has BLOCKed the voice gate on first submit. Steer to the
   illustrative scene to lift the first-submit pass rate. Statement H2s are allowed in this format.
   The title still matches the target query closely, and the FAQ carries the question-form variants
   (with FAQPage JSON-LD), so citability survives the essay shape. Never first-person anecdote (Emma
   has no lived experience — the rule is extra load-bearing in this format; her hero-image
   depictions are fictional expression and don't change this).
   - **Watch note (cadence):** avoid the "the one you keep reaching for" cadence, adjacent to the
     retired "keeps coming back to" tic. It reads as an unsourced habit claim about the reader and
     rotates out like any other repeating tic.
2. **The root cause, plainly and with authority.** No diagnosis language, no medical overreach;
   include a "worth seeing a clinician if…" line whenever the topic borders on health. Variance
   in experience is stated boldly, never hedged.
3. **What helps** — 2-3 concrete approaches (habits, communication, technique). **Embed cap: at
   most ONE `blogProductEmbed` per Real Talk post**, and it must pass the earned-embed test:
   (E1) the sentence immediately before the embed names a felt state, not a product property;
   (E2) the embed's own paragraph carries at least as many reader-state clauses as
   product-property clauses; (E3) the embed copy resolves the objection the section raised, in
   that section's own words. Approaches without an honest embed link a collection instead.
   **Products appear only in this resolution section, never in the problem framing** — that is
   the anti-sleaze rule, **and it binds the hero image too**: Real Talk heroes are §0-H human
   heroes per `docs/notebook-team/image-brief.md`, never a product hero promoting a remedy to
   the thesis. **A human hero holding the post's embedded product is NOT a product hero**,
   because the person asking is the subject and the object is what they are asking about
   (owner direction 2026-08-11; §0-H requires the held product at co-primary scale).
4. FAQ section as always — this is where the question-shaped material concentrates.

**Upstream substance (Real Talk only):** before drafting, the `intimacy-advisor` contributor
returns the emotional arc, the reader's specific unnamed fear, what clinicians commonly observe,
and validation lines for the writer to draw from (routine Step 3.5). It contributes; it never
gates.

Format rules added 2026-07-21 (owner-approved):

- **One target query per story.** Every Real Talk post targets exactly one query, phrased the way
  a person actually asks an LLM (the Target query column below). The title or the problem H2
  matches that phrasing closely; the FAQ picks up adjacent variants. This is what makes a
  narrative citable instead of merely readable.
- **Check across categories before selecting a row, not just within Real Talk (added 2026-10-13,
  content run 1416).** Check a candidate row's target query against published podcast-notes and
  wellness-basics posts too, not only against other real-talk posts. The slug pre-check and
  check-fresh-language are both category-scoped and neither one can see a collision with the
  weekly podcast lane, which is what let rows 15, 25, and 26 each reach topic-selection before the
  duplication was caught.
- **Series membership.** Real Talk posts belong to the `real-talk` series (§4). The writer flags
  the fit in the run summary as usual; attachment stays a `blogPostExtras` doc via the seed script
  or Studio. Reading order is lightest-topic-first rather than beginner-first.
- **Clinician line is mandatory on † topics, and must carry an explicit tier (added 2026-11-06,
  #20292).** Rows marked † below border on health; the "worth seeing a clinician if…" line in the
  root-cause section is required, not judgment-call, on those, and the line must state which of
  three house tiers applies: **same-day emergency care**, **an appointment soon**, or **worth
  raising when convenient**. A trigger with no stated tier is a defect, not a default: content run
  1875 (2026-11-06) drafted a same-day-emergency presentation (saddle-area or genital numbness
  together with a change in bladder or bowel control, or weakness in a leg — the cauda equina
  cluster) as "worth getting looked at this week," with every deterministic check green, and only
  `sex-wellness-reviewer`'s own web-verified read caught that a reader could act on "this week" to
  their harm.
- **Clinician line also applies without the dagger (added 2026-08-03).** Care/hygiene Real Talk
  topics that touch bacteria, irritation, or infection risk carry the "worth seeing a clinician
  if…" line, with its tier per the rule above, even when the row is not marked †. Write it in on
  the first draft; do not spend a shared rewrite cycle adding it later.
- **Same-day-emergency red-flag clusters, house wording (seed, extend as new ones are found).**
  Match the wording below rather than re-deriving an urgency from an adverb:
  - Numbness around the genitals, the anus, or the inner thighs that arrives together with a
    change in bladder or bowel control, or with weakness in a leg, needs urgent or emergency care
    the same day.

Topic bank (34; work top to bottom within the Tue/Fri rhythm, reorder to serve the theme week,
extend freely — additions need a slug, problem, and target query):

| # | Slug | Problem | Target query |
|---|---|---|---|
| 1 | what-to-do-when-desire-levels-dont-match | Mismatched libido logistics in a long-term relationship | "my partner and I have mismatched libidos what do we do" |
| 2 | why-first-toy-shopping-feels-overwhelming | First-toy overwhelm: too many options, no vocabulary | "first sex toy shopping feels overwhelming where do I start" |
| 3 | what-helps-with-dryness-during-sex | Dryness and discomfort, and when lube is the whole answer † | "what helps with dryness during sex" |
| 4 | why-does-my-toy-smell-and-how-do-i-fix-it | Toy-care anxiety: smells, residue, material worries | "why does my sex toy smell and how do I fix it" |
| 5 | reconnecting-after-a-baby | Post-partum reconnection, patience, and pressure † | "how do couples reconnect sexually after a baby" |
| 6 | what-if-a-toy-is-too-intense | Overstimulation: settings, buffers, and gentler picks | "my vibrator is too intense what do I do" |
| 7 | how-do-couples-talk-about-trying-toys | Raising the topic with a partner without it landing wrong | "how do I bring up sex toys with my partner" |
| 8 | what-size-should-you-actually-start-with | Sizing confusion and the case for starting small | "what size sex toy should a beginner start with" |
| 9 | when-vibration-feels-like-too-much-noise | Discretion worries: noise, storage, shared walls | "how loud are vibrators and how do I keep things quiet" |
| 10 | why-cant-i-finish-with-a-partner | Orgasm gap frustrations, pressure, and pacing | "why can I orgasm alone but not with my partner" |
| 11 | what-helps-when-menopause-changes-sex | Menopause-era changes: dryness, sensitivity, desire † | "how does menopause change sex and what helps" |
| 12 | what-helps-when-stress-kills-your-sex-drive | Stress and burnout flattening desire † | "stress has killed my sex drive what helps" |
| 13 | what-to-do-when-medication-changes-your-libido | Medication side effects on libido and orgasm † | "my antidepressant lowered my libido what can I do" |
| 14 | why-does-penetration-sometimes-hurt | Discomfort or pain with penetration † | "why does sex sometimes hurt and what helps" |
| 15 | what-helps-when-you-finish-faster-than-you-want | Finishing sooner than wanted, and the pressure spiral † **COVERED, do not write as-is** | "how to last longer in bed" |
| 16 | what-to-do-when-orgasm-takes-longer-than-it-used-to | Orgasm taking longer with age or medication † | "why does it take longer to orgasm as I get older" |
| 17 | can-a-vibrator-make-you-less-sensitive | The desensitization worry, and what the research says † | "can using a vibrator too much make you less sensitive" |
| 18 | how-do-long-distance-couples-stay-intimate | Long-distance intimacy logistics | "how do couples stay intimate long distance" |
| 19 | what-to-do-when-sex-feels-routine | The long-term relationship rut | "how do we get out of a sexual rut in a long relationship" |
| 20 | how-do-you-bring-up-a-fantasy-with-a-partner | Naming a fantasy without it landing wrong | "how do I tell my partner about a fantasy" |
| 21 | what-if-your-partner-doesnt-want-to-use-toys | A reluctant partner who hears toys as criticism | "my partner does not want to use sex toys what do I do" |
| 22 | what-if-a-partner-feels-replaced-by-a-toy | Partner insecurity about a vibrator | "my partner feels threatened by my vibrator" |
| 23 | is-scheduling-sex-a-good-idea | The spontaneity myth vs the calendar reality | "does scheduling sex actually work" |
| 24 | what-if-you-like-different-kinds-of-touch | Mismatched stimulation preferences in one bed | "my partner and I like different kinds of touch" |
| 25 | what-helps-you-relax-enough-to-enjoy-sex | Staying stuck in your head, unable to be present **COVERED, do not write as-is** | "how do I relax and stay present during sex" |
| 26 | what-if-you-feel-self-conscious-during-sex | Body self-consciousness dimming everything **COVERED, do not write as-is** | "how do I stop feeling self conscious in bed" |
| 27 | how-do-you-restart-after-a-long-dry-spell | Restarting solo or partnered sex after a long break | "how to get back into sex after a long time without it" |
| 28 | how-do-you-choose-toys-when-mobility-is-limited | Grip, reach, and mobility limits | "sex toys that work with arthritis or limited mobility" |
| 29 | how-do-you-keep-toys-private-in-a-shared-home | Privacy with roommates or kids in the house **COVERED, do not write as-is** | "how do I keep sex toys private at home" |
| 30 | can-you-travel-with-a-sex-toy | Travel worry: security lines, packing, batteries | "can you bring a sex toy on a plane" |
| 31 | when-should-you-throw-away-a-sex-toy | Knowing when a toy is past its usable life, not just when it smells | "how do you know when to throw away a sex toy" |
| 32 | how-often-do-couples-have-sex | Frequency comparison anxiety: doing arithmetic on your own sex life against a number you half-heard, and managing the count instead of the sex | "how often do couples have sex" |
| 33 | we-bought-a-sex-toy-and-never-used-it | A toy both partners agreed to buy went badly or just awkwardly on the first try and now sits unused, with neither partner raising it again because raising it means reopening the moment it went wrong | "we bought a sex toy and never used it again" |
| 34 | why-does-a-toy-feel-different-on-different-days | The same toy that produced a reliable result last week does almost nothing tonight, and the reader reads the variance as the toy failing (so they shop for a stronger one) or their own body breaking (so they stop), when the usual move, escalating intensity in the moment, widens the gap † | "why does my vibrator feel different some days" |
| 35 | is-it-ok-to-give-your-partner-a-sex-toy-as-a-gift | Someone wants to give their partner a sex toy and freezes, because a wrapped gift arrives finished, with an occasion attached and a social script that says the first correct response is thank you, so the honest answer and the polite answer are not the same answer and the receiver pays for "no" on the spot | "is it ok to give your partner a sex toy as a gift" |
| 36 | why-using-a-remote-control-vibrator-together-feels-awkward | A couple buys a remote-control toy specifically to share it, and the handover breaks the feedback loop in both directions: the person holding the remote is operating someone else's sensation blind, with nothing to read but a face, so they keep changing the setting hunting for a visible reaction, while the person wearing it stops feeling and starts producing a reaction so the other one knows it is working. Both end up doing a job, the usual escalation (more patterns, more intensity, a better toy) makes it worse because more settings means more guessing, and the couple reads the result as "we are bad at this" | "why does using a remote control vibrator with a partner feel awkward" |
| 37 | is-it-normal-to-only-orgasm-with-a-vibrator | The reader orgasms reliably, and only with a vibrator. Hands, a mouth and penetration do not get them there, nothing hurts, nothing has changed, and nothing is absent. They have privately ranked the orgasm they do have as a lesser one because a device delivered it, and the feared consequence is having ruined themselves for "real" sex, or being dependent on a machine | "is it normal to only be able to orgasm with a vibrator" |

| 38 | what-do-you-do-if-you-dont-like-a-sex-toy-you-bought | A toy the reader researched and paid for is wrong on first use: too strong, too weak, in the wrong place, too big, or simply flat. Hygiene rules keep a used intimate product from going back, so no action undoes the decision, and with nothing to do the reader converts a product mismatch into a verdict on themselves (they do not know what they like, their body is wrong, the money is gone). The toy goes into a drawer with nobody ever working out WHICH thing was wrong, and the next purchase repeats the blind guess by escalating intensity, which is the one variable a too-much result already ruled out † | "what do you do if you don't like a sex toy you bought" |

| 39 | will-anyone-know-i-ordered-a-sex-toy | Someone has a full cart and a settled mind and stalls at checkout, not over the product but over two things they cannot inspect in advance: what the box and its label will say when it lands somewhere other people can see it, and what the line on the card statement will read. Sellers answer with a wink ("discreet shipping") rather than a specification, which gives the reader nothing to plan around and quietly confirms the premise that the purchase is something to hide, so the reader buys down to the smallest deniable thing on the page or abandons the cart and keeps the question | "will anyone know if I order a sex toy online" |

| 40 | what-to-say-when-a-sex-toy-you-were-given-doesnt-work | A partner gave the reader a sex toy. They said thank you and meant it about the gesture, then used it and found the object wrong for them: too strong, in the wrong place, the wrong category of sensation, or simply uncomfortable. Two things separate this from disliking a toy they chose. They did not choose it, so there is no reasoning of their own to debug and no way to read what the giver was aiming at, and the gift arrived finished with a person attached, so "I do not like it" parses as a verdict on the chooser rather than a fact about an object. The polite yes is the cheapest move on the night and gets more expensive every week it stands, so the toy goes in a drawer, the giver believes it landed and plans the next one on that basis, and neither of them can raise it without reopening the yes † | "my partner gave me a sex toy I don't like what do I say" |
| 41 | how-do-you-ask-for-a-sex-toy-as-a-gift | The reader has already settled the wanting and picked the object. The stall is the ASK. Saying it out loud converts a private want into a request someone else has to fund, shop for and interpret, and it arrives attached to an occasion (a birthday, a shared wish list, a family gift exchange) where the reader controls neither who hears it nor what gets inferred from it. Asking also hands over the choosing, so the reader risks receiving the wrong object and then owing the polite yes. The usual moves all make it worse: hinting transfers the whole interpretation job to someone with no vocabulary for the category, "anything from that site" is a request for a surprise, and quietly buying it alone solves the object and leaves the sentence unsaid | "how do I ask for a sex toy as a gift" |

| 42 | how-do-you-keep-a-sex-toy-private-in-someone-elses-house | The reader is staying several days in someone else's home and already owns a toy they use at home without difficulty. What breaks is everything AROUND the toy: no lock on the bedroom door, no private bin, no way to charge it without a cable someone will see, a shared bathroom they cannot occupy for long, and walls they have not calibrated. Both of the usual moves cost them the week: bring nothing and stay keyed up and resentful, or bring everything and spend the stay running a logistics operation. The question underneath is not how to hide it, it is whether wanting a private twenty minutes during a week of constant company is allowed at all | "how do I use a sex toy when staying at someone else's house" |

| 43 | whats-a-realistic-new-years-resolution-for-your-sex-life | The reader decides this is the year they fix their sex life and writes a resolution: more often, be more adventurous, finally have the conversation, learn to finish a different way, buy the thing in the open tab. The instrument is wrong twice over. It grades an OUTCOME they do not directly control, where a gym resolution grades an action they do, and it usually bundles four or five changes at once, so even a good month cannot say which one mattered and a bad one gets read as a verdict on the whole category. An ordinary gap then reads as a number missed rather than as a Tuesday, the programme is abandoned without anyone announcing it, and the reader is left with the original dissatisfaction plus a second disappointment on top. The resolution is worth keeping; what has to change is what it measures: one action, stated plainly, with no count, no streak and no date by which it should have worked † | "what is a realistic new year's resolution for your sex life" |

† = health-adjacent; the "worth seeing a clinician if…" line, with its tier, is mandatory (see above).

**When no writable row remains (added 2026-10-28, #18359).** The bank ran fully dry on 2026-10-27:
26 of 30 rows had published posts and the other four (15, 25, 26, 29) each carry a standing COVERED
note, so a Tue/Fri run reading top to bottom found nothing left to write. This had already happened
piecemeal three times before (runs 760, 1416, 1613 each reordered past one COVERED row) without the
plan ever saying what to do once the whole bank is spent. A Tue/Fri run that finds no writable row
uses the bank's own extend-freely licence from the heading above: author a new row in place (slug,
problem, target query, dagger flag if health-adjacent) targeting a query this bank does not already
cover, and append it to this table in the same run so the next run inherits it rather than
rediscovering the gap. Row 31 above is the worked example (authored by run 1684, 2026-10-27,
published clean). Row 32 is the second (authored by run 1742, 2026-10-30, serving calendar row
28's "Aftercare Is Not Optional" window from the "Questions Nobody Asks Out Loud" pillar). Row 33
is the third (authored by content run 1817, 2026-11-03). By that run the bank was fully spent for
the second time: rows 1-14, 16-24, 27, 28, 30, 31 and 32 all had published posts, rows 25, 26 and
29 are retired from the rotation, and row 15 is still parked for a distinct angle, so a Tue/Fri
run reading top to bottom again found nothing writable. Row 33 targets a query no row covered,
distinct from row 7 (raising toys at all), row 21 (a partner who refuses) and row 22 (a partner
who feels replaced): in all three of those the toy was never successfully bought and used
together, and in row 33 it was, once, and the aftermath is the subject. It is also distinct from
the guides post `what-should-you-expect-the-first-time-you-use-a-sex-toy`, which is prospective
and solo-leaning where row 33 is retrospective and partnered. `check-topic-collision.ts` was clean
against 20 prior posts. Row 34 is the fourth (authored by content run 1875, 2026-11-06, serving
the Wand Week window on calendar row 45). By content run 1875 the bank was spent for the third
time: rows 1-14, 16-24, 27, 28 and 30-33 all had published posts, rows 25, 26 and 29 are retired,
and row 15 is still parked, and the `seoContentBrief` queue held no `real-talk` brief at all (its
five queued rows were three `wellness-basics` and two `comparisons`). Row 34 targets day-to-day
VARIANCE, which no row covered: it is distinct from row 6 (a toy that is too intense, a constant
property of the toy), from row 17 (long-term desensitization from heavy use, a trend), and from
row 16 and the published `what-to-do-when-orgasm-takes-longer-than-it-used-to` (a trend with age
or medication). Those three are all about a direction of travel; row 34 is about two nights a week
apart.
`check-topic-collision.ts` was clean against 20 prior posts on heading, title and shared-embed
surfaces, and `check-self-consistency.ts` cross-post pass was clean against all 112 published
posts.

Row 43 is the fifth (authored by content run 2346, 2027-01-01, serving calendar row 64, the
Dec 28 to Jan 3 "No Resolution Required: Wanting Pleasure Without the January Script" window,
whose brief leads with the permission pillar). By that run the bank was spent for the fourth
time: rows 1-14, 16-24, 27, 28 and 30-42 all had published posts, rows 25, 26 and 29 are retired,
row 15 is still parked, and the `seoContentBrief` queue held ZERO queued and ZERO drafted briefs,
so neither the primary nor the secondary topic source had anything to offer. Row 43 targets the
resolution AS AN INSTRUMENT, which no row covered. It is distinct from row 23
(`is-scheduling-sex-a-good-idea`, which concludes a booked evening DOES work when the problem is
that nobody starts, and which the post links to rather than re-running), from row 32 (frequency
comparison against a half-heard number), from row 19 (the long-term rut), and from the published
`does-using-a-sex-toy-count-as-self-care` (a reason that has to deliver can be taken away). Those
are all about what the reader measures against; row 43 is about the measuring instrument itself,
outcome targets and bundled changes. `check-topic-collision.ts` was clean against 20 prior posts
and `check-self-consistency.ts`'s cross-post pass clean against all 152 published posts.

Row 38 is the fifth (authored by content run 2130, 2026-11-20). By that run the bank was spent for
the fourth time: rows 1-14, 16-24, 27, 28 and 30-37 all had published posts, rows 25, 26 and 29 are
retired from the rotation, row 15 is still parked, and the `seoContentBrief` queue held no
`real-talk` brief at all (its six queued rows were five `wellness-basics` and one `comparisons`).
Row 38 targets the RETROSPECTIVE, post-purchase case, which no row covered: it is distinct from row
6 (a toy that is too intense, where the single wrong variable is already known), from row 33 (a toy
bought together whose first partnered use went badly, where the aftermath between two people is the
subject), and from the guides post `what-should-you-expect-the-first-time-you-use-a-sex-toy`, which
is prospective and pre-purchase. Row 38 is about sorting WHICH variable missed once the money is
already spent and the toy cannot go back. `check-topic-collision.ts` was clean against 20 prior
posts on heading, title and shared-embed surfaces, and `check-self-consistency.ts` cross-post pass
was clean against all 125 published posts.

Two drafting lessons from row 38 worth inheriting, both of which cost it gate cycles:

- **A sorting frame must not read as the complete list of causes.** The post opened by saying a toy
  that missed "got one of four things wrong", and the accuracy gate ruled that an exhaustive
  diagnostic claim, because the post itself also names arousal level and lubrication as variables.
  Frame a bank row's taxonomy as what is worth checking first, never as the full set.
- **Broadening an axis mid-draft breaks downstream advice.** Axis one was widened from "too strong"
  to "the wrong intensity" to close a taxonomy leak the voice gate found in an FAQ answer, and that
  reframe left a later section telling an intensity result to "walk down the dial", which is the
  wrong direction for the too-little half and silently assumed the reader owned a vibrator. This is
  the `routine-content-daily.md` #19278 class (a split introduced by a repair leaves already-written
  advice wrong without its own wording changing), and it is worth re-reading every downstream
  instruction after widening any category a post has already used.

Row 35 is the fifth (authored by content run 1947, 2026-11-10, serving calendar row 48, the Instagram
"Two of You, Cuffing Season" couples campaign that opens that day and runs to 11-23, and landing ahead of
calendar row 47 "Gift It Plainly" on 11-16). By that run the bank was spent for the FOURTH time: rows 1-14,
16-24, 27, 28 and 30-34 all had published posts, rows 25, 26 and 29 are retired, row 15 is still parked, and
the `seoContentBrief` queue held no `real-talk` brief at all (its seven queued rows were four
`wellness-basics`, one `comparisons`, one `guides`, and one unplanned `wellness-basics`). Row 35 targets the
gift framing, which no row covered: the toy arrives WRAPPED, with an occasion and an audience attached and no
undo, which is a different problem from every adjacent row. It is distinct from row 7 (raising the subject in
conversation, where the receiver can take a day and answer at their own speed), from row 21 (a partner who
refuses outright), from row 22 (a partner who feels replaced by a toy already in use), and from row 33 (a toy
bought together that went badly once): in none of those is the object a gift the receiver must react to in
real time, in front of the giver, about a decision already made and paid for. `check-slug-precheck.ts`
returned slug-free, `check-topic-collision.ts` was clean against 20 prior posts on heading, title and
shared-embed surfaces, and `check-self-consistency.ts` cross-post pass was clean against all 116 published
posts.

**Append-only convention for this block (added 2026-11-06, #20313).** The next content run that
authors a new bank-extension row under this rule appends its own occurrence paragraph strictly
after the end of the previous occurrences' text block — immediately before the next top-level
subsection below (e.g. "A COVERED row is not a permanent dead entry...") — never spliced between
an existing row's table-order sentence (e.g. "Row N is the Mth...") and that same row's own
circumstance sentence (e.g. "By that run the bank was fully spent..."). PR #1908/ticket #20293
(R-QA run 1877, 2026-11-06) found exactly that splice: a later row's occurrence paragraph landed
between an earlier row's two sentences, inverting the chronological record this block exists to
preserve. Bounced and fixed rather than shipped; this note makes the convention explicit so it is
followed, not rediscovered, next time.

Row 36 is the sixth (authored by content run 2004, 2026-11-13, serving calendar row 49, the Instagram
"Two of You, Cuffing Season" couples campaign running 11-10 to 11-23, and the weekly brief's measured
demand shape: a $100 to $150 couples or remote-control toy bought by someone who did not click an ad).
By that run the bank was spent for the FIFTH time: rows 1-14, 16-24, 27, 28 and 30-35 all had published
posts, rows 25, 26 and 29 are retired, row 15 is still parked, and the `seoContentBrief` queue held no
`real-talk` brief at all (its six queued rows were five `wellness-basics` and one `comparisons`). Row 36
targets the CONTROL HANDOVER, which no row covered: both partners want the same thing and neither is
refusing anything, and the problem is purely that a remote removes the touch-plus-immediate-feedback
channel the two of them were using to adjust each other. It is distinct from row 7 (raising the subject
at all), from row 21 (a partner who refuses), from row 22 (a partner who feels replaced), from row 24
(mismatched touch preferences, where the two of them want different input), and from row 33 (a toy
bought together that went badly once and now sits unused): in none of those is the toy being actively
used by both people with the control in one person's hand. `check-slug-precheck.ts` returned slug-free,
`check-topic-collision.ts` was clean against 20 prior posts on heading, title and shared-embed surfaces,
and `check-self-consistency.ts` cross-post pass was clean against all 118 published posts.

One finding from this row worth carrying forward, because no checker surfaces it at topic-selection
time: `check-fresh-language.ts` caught that the first draft's embed paragraph shared twenty 6-grams with
the published `/notebook/what-if-you-like-different-kinds-of-touch`, which already embeds the We-Vibe
Sync 2 (rose colorway) and already resolves on "change who is holding the control". The overlap was
editorial, not merely lexical. `check-topic-collision.ts` could not see it, because it compares
`blogProductEmbed.productHandle` values and the two posts carry different COLORWAY handles for the same
product. Row 36 was re-angled onto a different first-party fact (We-Vibe's own statement of shared
vibrations from a toy worn during penetration, which gives the REMOTE-HOLDER a feedback channel rather
than giving the wearer control) and the two posts now cross-link instead of competing. A future run
picking a product that already appears in a published post should expect the collision checker to miss
it when the handles differ by colorway.

Row 37 is the seventh (authored by content run 2074, 2026-11-17). By that run the bank was spent for the SIXTH
time: rows 1-14, 16-24, 27, 28 and 30-36 all had published posts, rows 25, 26 and 29 are retired, row 15 is still
parked, and the `seoContentBrief` queue again held no `real-talk` brief at all (its seven queued rows were five
`wellness-basics`, one `guides` and one `comparisons`). Row 37 targets the LEGITIMACY question about a body that
already works, which no row covered: the orgasm is reliable and the reader has ranked it as a lesser one. It is
distinct from row 17 and the published `can-a-vibrator-make-you-less-sensitive` (nerve adaptation after heavy
strong vibration, a damage question about sensation going quiet), from row 10 and
`why-cant-i-finish-with-a-partner` (the alone-works/together-stalls context gap, where this reader cannot get
there by hand or mouth even alone), from the published `what-to-do-if-you-have-never-had-an-orgasm` (absence, and
primary anorgasmia), from row 16 (a rising threshold with age) and from row 34 (variance between two nights a
week apart). Those are about damage, context, absence or a direction of travel; row 37 is about a value judgment
applied to a working result. `check-slug-precheck.ts` returned slug-free, `check-topic-collision.ts` was clean
against 20 prior posts on heading, title and shared-embed surfaces, and `check-self-consistency.ts` cross-post
pass was clean against all 122 published posts.

Two findings from this row worth carrying forward, because both cost a gate cycle and neither is visible to any
checker. **First, the honest answer to a "is it normal" row may not be "yes", and the source has to be read for
the subtype before the capsule is drafted.** Run 2074 drafted a flat "Yes" with the full ISSM definition behind
it, and the accuracy gate BLOCKed the post in part because the same ISSM page names a *situational* type ("the
ability to orgasm only in specific situations or with certain partners") and lists "trouble reaching orgasm in
certain situations" among the symptoms. The draft's "nothing in its criteria asks what you were holding" was
therefore an overclaim, and so was the "Yes". The repaired post states outright that the pattern can sit inside
the clinical description where the rest of the criteria are met and it distresses you, and that the page does not
settle whether a hand counts as "sufficient stimulation", which is the phrase the whole definition turns on. The
voice gate was asked directly whether losing the bold "Yes" made the post read as evasive against the max-authority
register, and ruled it honest and confident. **On a † row whose title is a yes/no question, read the source's own
TYPOLOGY and symptom list, not just its definition sentence, before writing the capsule.**
**Second, a repair written to satisfy one gate can create a worse safety defect than the string it replaced.** The
voice gate BLOCKed a clinician-tier sentence for assuming the reader's situation; the repair made tier selection
turn on the reader's history, and the accuracy gate BLOCKed that, because the appointment-soon tier also holds new
loss of genital sensation and pain or broken skin, which apply whatever the history, so a reader with a lifelong
pattern could have used the repair to dismiss a red flag. All six deterministic checkers exited 0 on it. The fix
that passed: structure the block per-trigger rather than per-reader, isolate the single history-dependent trigger
in its own sentence, say the others are history-independent in so many words, and add a second same-day sentence
for heavy or continuing bleeding, severe pain, or a toy that cannot be removed (bleeding then comes out of the
"soon" tier entirely so the two cannot conflict). Filed as suggestion #22591; third occurrence of the #21314
class.

Row 42 is the eighth (authored by content run 2325, 2026-12-25, serving calendar row "The Week Between:
Comfort Does Not Clock Out for the Holidays", Dec 21 to 27, whose own brief is the permission pillar for a week
that is full of family and short on privacy, deliberately not a sales push). By that run the bank was spent for
the SEVENTH time: rows 1-14, 16-24, 27, 28 and 30-41 all had published posts, rows 25, 26 and 29 are retired,
row 15 is still parked, and the `seoContentBrief` queue held no brief at all, in any category and at any status.
Row 42 targets the DESTINATION problem, which no row covered: the reader has already bought the toy and already
travels with it, and the obstacle is four days in a house whose infrastructure is not theirs. It is distinct from
row 30 and the published `can-you-travel-with-a-sex-toy` (the airport, security, batteries and packing, which
ends at the departure gate), from retired row 29 and the published `how-do-you-store-sex-toys-discreetly`
(long-term storage in the reader's OWN home), from row 9 and `when-vibration-feels-like-too-much-noise` (noise
and shared walls as a standing condition of where they live), and from the published
`will-anyone-know-i-ordered-a-sex-toy` (the order, the box and the card statement, which ends when the parcel
lands). Those are about getting it, keeping it, or living with it at home; row 42 is about four days somewhere
else. `check-slug-precheck.ts` returned slug-free, `check-topic-collision.ts` was clean against 20 prior posts on
heading, title and shared-embed surfaces, and `check-self-consistency.ts` cross-post pass was clean against all
145 published posts. It is NOT a † row, but it touches cleaning in a shared bathroom, so the clinician line with
its explicit tier is mandatory under the 2026-08-03 rule above rather than under the dagger.

Three findings from this row worth carrying forward, because each one cost gate cycles or nearly shipped a defect:

- **A first candidate died at cross-category topic selection, which is the 2026-10-13 rule earning its place.**
  The run's first pick, "is it normal to want solo sex but not partnered sex", collided with the published
  `wellness-basics` post `is-it-normal-to-have-more-solo-sex-than-partnered-sex`, which already carries that
  whole answer down to the ratio framing. Neither `check-slug-precheck.ts` nor `check-fresh-language.ts` would
  have caught it, because both are category-scoped. A grep of published slugs across every category did, before
  any prose existed.
- **`check-topic-collision.ts` cannot see a shared embed on a Real Talk post at all.** Its `minSharedEmbeds`
  option defaults to 2 (`app/lib/topic-collision.ts`), and §8B caps Real Talk at exactly ONE `blogProductEmbed`,
  so the embed signal is structurally dead for this entire category no matter what the post embeds. Run 2325's
  embed, `le-wand-classique-petite-wand-massager`, is also embedded by the published real-talk post
  `will-anyone-know-i-ordered-a-sex-toy` (2026-11-24), which sat at position 3 of the checker's own 20-post
  retrieval window and was still not reported. Found by hand instead; the two posts now cross-link rather than
  compete. Second occurrence of the class after run 2004's colorway finding above, where the same checker missed
  the same kind of overlap for a different reason, and filed as a `code` row.
- **Repairs kept leaving pointers behind, and one of them was a safety defect.** Three cycles lost time to
  pronouns and cross-references orphaned by a cut ("wrap it" reading as the job rather than the toy, an "it" with
  nothing ahead of it, "that post" naming no post). The worst was a routing error the repair itself introduced:
  the pharmacist paragraph told readers to use the vaginal and vulval band "below" when that band sits directly
  ABOVE it, so a reader with burning plus discharge could have landed in the least urgent band. Both gates caught
  it independently. After any cut inside or beside a tiered safety block, re-read every pointer in place rather
  than trusting the surrounding prose to still aim where it did.

A COVERED row (15, 25, 26, 29) is not a permanent dead entry: retire it by
striking it from the working rotation once a genuinely distinct angle is found or the cluster is
judged fully held by its sibling post, rather than leaving every future run to re-read and
re-reject the same four rows indefinitely.

**Rows 25, 26 and 29 are now RETIRED from the working rotation (content run 1742, 2026-10-30),
under the sentence immediately above.** Each one's own note already concluded that a published
sibling post carries its whole resolution, down to the FAQ wording: row 25 by
`/notebook/how-do-you-get-out-of-your-head-during-sex`, row 26 by
`/notebook/how-to-get-more-confident-in-bed`, row 29 by
`/notebook/how-do-you-store-sex-toys-discreetly` plus
`/notebook/when-vibration-feels-like-too-much-noise`. Three separate runs (1416, 1613, 1742) have
now each paid to re-read and re-reject the same rows, which is the tax this rule exists to stop.
A Tue/Fri run skips 25, 26 and 29 without re-deriving the reason and authors a new row instead.
**Row 15 stays in the rotation deliberately**, because its own note argues the opposite: the target
query "how to last longer in bed" is high volume and still worth owning, so that row is waiting on
a distinct angle rather than retired.

**Row 15 is already covered and needs a new angle before anyone writes it (content run 760, 2026-09-08).**
The published podcast-notes post `/notebook/what-counts-as-premature-ejaculation` ("How Long Should It
Take to Finish? What Premature Ejaculation Actually Means", 2026-08-27) already carries this row's whole
resolution: what counts as premature ejaculation, the scorecard reframe, pelvic floor exercises,
desensitizing sprays, the clinician hand-off, and the same three candidate embeds
(`we-vibe-chorus-couples-vibrator`, `je-joue-ami-3-piece-silicone-kegel-set`,
`promescent-climax-control-desensitizer-spray-60-sprays`). Writing row 15 to its current brief would
cannibalise a live page rather than add one, and the fresh-language checker would fight it the whole
way. Run 760 reordered past it to row 17 for exactly this reason. Either give row 15 a genuinely
distinct angle that the podcast post does not already answer (the target query "how to last longer in
bed" is high volume and still worth owning, so a dedicated page is the right instinct, but it needs its
own substance), or strike it and let the podcast post hold the cluster. Do not write it to the brief as
written.

**Rows 25 and 26 are already covered too, for the same reason as row 15 (content run 1416, 2026-10-13).**
The published podcast-notes post `/notebook/how-do-you-get-out-of-your-head-during-sex` already carries
row 25's whole resolution, down to its own FAQ asking "How do you stop overthinking during sex?" The
published podcast-notes post `/notebook/how-to-get-more-confident-in-bed` already carries row 26's whole
resolution, with H2s "Nobody is behind" and "Confidence is not a technique problem." Writing either row
to its current brief would ship near-identical intent at a second URL rather than add one. Run 1416
reordered past both rows for exactly this reason. Either give each row a genuinely distinct angle that
its podcast post does not already answer, or strike it and let the podcast post hold the cluster. Do
not write either row to the brief as written.

**Row 29 is already covered too, for the same reason as rows 15, 25 and 26 (content run 1613,
2026-10-23).** The published care post `/notebook/how-do-you-store-sex-toys-discreetly` already
carries row 29's whole resolution, down to an H2 "How do you store sex toys out of sight without
hiding them?" plus FAQs "How do you store sex toys with kids in the house?" and "How do you store
sex toys if you share a bedroom with a partner?" The published real-talk post
`/notebook/when-vibration-feels-like-too-much-noise` already carries "Can my roommates hear my
vibrator through the wall?" Writing row 29 to its current brief would ship near-identical intent at
a second URL rather than add one. Either give the row a genuinely distinct angle that neither post
already answers, or strike it and let the two published posts hold the cluster. Do not write it to
the brief as written.

Bank composition: roughly a third health-adjacent, a third relationship and communication, a third
practical confidence. Rows 1-10 are the original launch bank and seed the `real-talk` series in
lightest-first order; rows 11-30 extend it. High-volume LLM queries (14, 15, 17, 30) are the
citation bets; treat them with extra care on sourcing and the clinician line.

Row 39 is the sixth (authored by content run 2193, 2026-11-24). By that run the bank was spent for
the fifth time: rows 1-14, 16-24, 27, 28 and 30-38 all had published posts, rows 25, 26 and 29 are
retired from the rotation, row 15 is still parked, and the `seoContentBrief` queue held no
`real-talk` brief at all (its seven queued rows were four `wellness-basics`, one `comparisons`, one
`guides` and one `care`). Row 39 targets the PRE-PURCHASE LOGISTICS stall, which no row covered: it
is distinct from row 29 (privacy inside a shared home once the toy is already there, retired as
covered by the published care post `how-do-you-store-sex-toys-discreetly`) and from row 2 (first-toy
overwhelm, where the reader does not yet know what they want). In row 39 the wanting is settled and
the blocker is the delivery and the statement line. It was chosen to serve weekly brief 24's content
directive to write the third of the three citation queries the store lost that week, discreet
packaging and billing, which that brief called "the easiest page in the store to write" because it is
also our own trust copy; the other two lost queries were already covered by four and two published
posts respectively. `check-topic-collision.ts` was clean against 20 prior posts on heading, title and
shared-embed surfaces, and `check-self-consistency.ts` cross-post pass was clean against all 129
published posts.

Three drafting lessons from row 39 worth inheriting:

- **A trust-canon topic is a first-party sourcing job, not a research job.** Every packaging and
  billing fact in the post traces to live site copy (`app/lib/faq-content.ts`, the rendered
  `/faq` FAQPage JSON-LD, `app/components/store/StorefrontHome.tsx`, `Footer.tsx`), and the accuracy
  gate checked each against that copy rather than the web. Pull the strings from the live surfaces
  before drafting, and note WHICH surface carries which phrasing: the gate caught a sentence pointing
  all three facts at `/faq` when the phrase "no product names" is only on the storefront FAQ.
- **An absolute about what we print cannot be verified and must not be written.** Two lines ("that is
  the whole of what we print", "the box does not itemize") were cycle-1 BLOCK-if-unresolved, because
  nothing first-party establishes what goes INSIDE the carton. Scope every packaging claim to the
  outside of the parcel, which is what our published copy actually covers.
- **A delivery-address suggestion carries a payments claim.** Telling a reader the shipping address
  need not be their home reads as a claim that a mismatch is costless. The gate verified only that
  AVS checks the BILLING address against the issuer's records and not the shipping address, and ruled
  the weighting of a mismatch undocumented, so the post states the billing fact and asserts nothing
  about holds, review or likelihood.

Row 40 was authored by content run 2249 (2026-11-27). By that run the bank was spent again: rows
1-14, 16-24, 27, 28 and 30-39 all had published posts, rows 25, 26 and 29 are retired from the
rotation, row 15 is still parked, and the `seoContentBrief` queue held no `real-talk` brief at all
(its seven queued rows were four `wellness-basics`, one `comparisons`, one `guides` and one `care`).
Row 40 targets the RECEIVER of a gift, after the yes, which no row covered. It is distinct from row
35 and the published `is-it-ok-to-give-your-partner-a-sex-toy-as-a-gift`, which is entirely
giver-side at the moment of handover (its H2s are "A wrapped box asks differently than a question
does", "Hand over the exit with the gift" and "What happens after a flat reaction") and ends exactly
where row 40 begins. It is distinct from row 38 and the published
`what-do-you-do-if-you-dont-like-a-sex-toy-you-bought`, where the reader chose and paid and the
subject is sorting WHICH variable missed. And it is distinct from row 7 (raising the subject at
all), row 21 (a partner who refuses), row 22 (a partner who feels replaced by a toy already in use)
and row 33 (a toy bought together whose first partnered use went badly): in none of those is the
object a gift the reader accepted and then found wrong, with a social debt attached to the honest
answer. It was chosen to serve the live gifting window on the calendar (row 68's Instagram campaign
"The Short List, Gifting Plainly", 11-24 to 12-06, and the "Winter Nights In, Gifted Plainly" theme
that follows it), since weekly brief 24's content directive to write the three lost citation queries
was already spent: materials safety is held by four published posts, air-pulse versus vibration by
two, and discreet packaging and billing by row 39 on 2026-11-24. `check-slug-precheck.ts` returned
slug-free, `check-topic-collision.ts` was clean against 20 prior posts on heading, title and
shared-embed surfaces, and `check-self-consistency.ts` cross-post pass was clean against all 132
published posts.

One drafting lesson from row 40 worth inheriting, because it will recur on every health-adjacent
row whose clinician block rests on a source an adjacent post already used:

- **A tiered clinician block built on the SAME primary source as a recent sibling post will red
  `check-fresh-language.ts`, and the frozen-safety-string carve-out does not cover it.** Row 40's
  first draft shared 113 word-6-grams with `what-do-you-do-if-you-dont-like-a-sex-toy-you-bought`,
  108 of them in body prose and almost all of them inside the clinician block, because both posts
  build it on Healthline's sex toy injury guidance. Step 5 item 3 freezes safety enumerations and
  says an exact repeated safety phrase across posts is correct, but
  `FROZEN_SAFETY_STRINGS` registers only the three IP-rating house wordings, so none of these
  sentences are stripped and the checker's zero limit still binds. Budget for a full fresh rewrite
  of the block, re-derived from the source text rather than paraphrased off the sibling post, and
  check each sentence back against the source so the rewrite cannot loosen a bound. Two residual
  hits after the rewrite were the reviewer credential string and the few-hours external-injury
  allowance; both re-worded with the credential and the bound intact.

Row 41 was authored by content run 2296 (2026-12-15). By that run the bank was spent again: rows
1-14, 16-24, 27, 28 and 30-40 all had published posts (38 published `real-talk` slugs verified in
Sanity), rows 25, 26 and 29 are retired from the rotation, row 15 is still parked, and the
`seoContentBrief` queue again held no `real-talk` brief at all (its five queued rows were three
`wellness-basics` and two `guides`). Row 41 targets the REQUESTER, which no row covered. It is
distinct from row 35 and the published `is-it-ok-to-give-your-partner-a-sex-toy-as-a-gift`, which is
giver-side at the moment of handover; from row 40 and the published
`what-to-say-when-a-sex-toy-you-were-given-doesnt-work`, which is receiver-side after the polite yes;
from row 7 (raising the subject of toys at all, where the subject is new to the relationship); and
from the guides post `what-makes-a-good-couples-wellness-gift`, which is a selection guide for a
giver. In none of those is the reader the one doing the asking for an object they have already
chosen. It was chosen to serve the live gifting arc on the calendar (row 62, "The Cutoff, Stated
Plainly", 2026-12-14 to 12-20, running into row 63's "The Week Between"), since weekly brief 24's
three lost citation queries were already spent: materials safety is held by four published posts,
air-pulse versus vibration by two, and discreet packaging and billing by row 39 on 2026-11-24.
`check-slug-precheck.ts` returned slug-free, `check-topic-collision.ts` was clean against 20 prior
posts on heading, title and shared-embed surfaces, and `check-self-consistency.ts` cross-post pass
was clean against all 137 published posts.

Two drafting lessons from row 41 worth inheriting:

- **An `intimacy-advisor` brief is a brief, and ticket #14798 applies to it.** The Step 3.5 brief
  attributed to its one cited source (a Gottman Institute piece on requests) a warning against the
  open question "what would you prefer?". A direct fetch of that article shows the phrase is not in
  it, and that what the article actually criticises is the leading either/or question, on a
  different stated ground. The routine's "brief figures are not evidence" rule names
  `trendTopicBrief` and `podcastReviewBrief`; the same re-trace is worth the thirty seconds on an
  advisor brief, because the advisor's own confidence flags cannot catch an over-run it did not
  notice making. Both gates then verified the repaired paragraph at source.
- **A post that cites a source and then departs from its advice must say so in its own voice.** The
  first draft reported the source's three-part model request, one element of which is "say why you
  want it", and then argued across its heading, its resolution section and two FAQ answers that the
  reader should leave the reason out. Both gates flagged it: the voice gate as a self-contradiction,
  the accuracy gate as borrowing a source's authority for advice the source does not support. Neither
  "narrow the citation to the parts the post relies on" nor "state the departure explicitly" is a
  hedge, and stating the departure is the stronger fix, because it keeps the citation honest and
  turns the disagreement into content.
