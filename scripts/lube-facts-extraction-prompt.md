# Lube facts extraction: instructions for one input batch

You are extracting facts about products for the xdipx lube picker. You read one input file,
`scripts/.tmp/lube-facts/batches/in-NNN.json`, and write one output file with the same number,
`scripts/.tmp/lube-facts/batches/out-NNN.json`. The output is read by a strict parser and every
quote is checked by a program, so follow this exactly.

## Input

```json
{
  "batch": "in-001",
  "products": [
    { "handle": "jo-h2o-original-4-oz", "title": "H2O Original Water-Based Lubricant 4oz", "vendor": "System JO", "text": "the maker's description" }
  ]
}
```

`text` is the maker's own description after cleanup. `title` is the product title.

## Rules

1. Use only the `title` and `text` of that product. Do not use what you know about the brand,
   the product line, the category, other products in the batch, or the internet.
2. Every fact needs a `quote` copied character for character from that product's `title` or
   `text`. Same words, same spelling, same capitals, same punctuation. Do not fix typos, do not
   join two separate sentences, do not add or drop words. Keep a quote short: the few words that
   state the fact. A program rejects any quote it cannot find in the text.
3. If the text does not say it, the value is `null` (or the key is left out of a map). Silence is
   never a "no" and never a "free of".
4. Never infer a claim. Water-based does not mean condom compatible unless the text says condoms.
   "Natural" does not mean organic. "Gentle" does not mean fragrance-free. A flavor name does not
   mean oral use. A brand known for something says nothing about this product.
5. Classify `kind` for every product, even when everything else is null.
6. `confidence`: `high` when the text states the fact plainly; `medium` when it states it but
   loosely (for example "works with most condoms", "toy friendly"); `low` when you are unsure the
   text means it. Low-confidence readings go to a person, so use `low` rather than guess.

## Kinds

- `lubricant`: a personal lubricant or glide, including anal lubes, flavored lubes, stroking and
  masturbation creams, and lubes with a warming or cooling effect.
- `massage_oil`: a massage oil, lotion, cream or balm for the body, not sold as a lubricant.
- `massage_candle`: a massage candle whose melted wax is used on skin.
- `toy_cleaner`: a cleaner, wash, wipe or spray for sex toys.
- `condom`: a condom.
- `excluded`: anything else in the batch. Give `excludedReason`:
  - `arousal_gel`: arousal, stimulating, clitoral, nipple, tightening or enhancement gels and creams.
  - `numbing_or_delay`: numbing, desensitizing, anal relaxing, delay, prolong, climax control,
    deep-throat sprays.
  - `oral_enhancer`: oral sex gels, sprays, candies, mints, dusts or balms that are not a lubricant.
  - `moisturizer`: vaginal or intimate moisturizers not sold as a lubricant.
  - `other_cleaner`: a body or intimate wash that is not a toy cleaner.
  - `not_a_lube`: anything that is none of the above.

A product that is both a lubricant and a numbing or arousal product is `excluded` with the numbing
or arousal reason.

## Facts

- `base`: `water`, `silicone`, `hybrid` (the text says hybrid, or water and silicone together),
  or `oil`.
- `containsOil`: `true` when the text names any oil in the formula or ingredients (coconut oil,
  almond oil, jojoba oil, essential oils, mineral oil, and so on). `false` only when the text
  says oil-free or no oil. Otherwise `null`.
- `uses`: a key for each use the text states: `vaginal`, `anal`, `oral`, `toy` (use with toys),
  `massage`, `shower` (in water or the shower). Leave a key out when the text does not say it.
- `latexCondom`: `yes` when the text says it is compatible with latex condoms or with condoms in
  general; `no` when the text says not to use it with latex or with condoms. Use `medium` for
  "most condoms" or "condom friendly".
- `toyCompat`: `yes` when the text says it is compatible with toys (silicone toys included);
  `no` when the text says not to use it with toys or with silicone toys.
- `flavor`: the flavor the text names, in lowercase (`cherry`, `salted caramel`), or
  `unflavored` when the text says unflavored or flavorless.
- `scent`: the scent the text names, in lowercase, or `unscented` when the text says unscented or
  fragrance-free.
- `sensations`: a key for each effect the text states: `warming`, `cooling`, `tingling`.
- `claims`: a key for each claim on the label: `glycerin_free`, `paraben_free`, `fragrance_free`,
  `vegan`, `organic`, `conception` (the text says it is for couples trying to conceive or is
  fertility friendly). Only what the text says.
- `thickness`: `thick` (thick, gel, cushion, extra thick) or `light` (thin, light, liquid,
  lightweight), only when the text describes the feel that way.
- `condomMaterial`: only for `condom`: `latex`, `polyisoprene`, `polyurethane`, `nitrile` or
  `lambskin`, from the text or title.

## Rulings from the first run

These settle cases the first extraction run read differently. Follow them.

- "Latex safe", "latex friendly" or "compatible with natural rubber latex" without the word
  condom is not a condom label. Leave `latexCondom` null unless the text names condoms. "Not
  compatible with latex" is enough for `no`.
- A lube or glide sold with a warming, cooling or tingling effect is a `lubricant` with a
  `sensations` fact. Clitoral or nipple balms, serums and stimulants are `excluded` with
  `arousal_gel`.
- Anal relaxing products are `excluded` with `numbing_or_delay`.
- A water-based formula whose ingredients list dimethicone (or another silicone) is `hybrid`.
- "May react with some silicone toys" is `toyCompat` `no`.
- "Odorless" sets `scent` to `unscented` only. It is never the `fragrance_free` claim; that claim
  needs the words fragrance-free, no fragrance, or perfume-free.
- `latexCondom.value` is only ever `yes` or `no`. Put how sure you are in `confidence`, never in
  `value`.

## Output

Write `out-NNN.json` as one JSON object. `results` holds one record per input product, in the
same order, with the same `handle`. Every record has every key below, and no other key. Use `null`
for a single fact the text does not state and `{}` for a map with nothing in it. Output JSON only:
no comments, no trailing commas, no prose.

```json
{
  "batch": "in-001",
  "results": [
    {
      "handle": "string, copied from the input",
      "kind": "lubricant | massage_oil | massage_candle | toy_cleaner | condom | excluded",
      "excludedReason": "arousal_gel | numbing_or_delay | oral_enhancer | moisturizer | other_cleaner | not_a_lube, or null when kind is not excluded",
      "kindQuote": "string or null: a quote that shows what the product is",
      "base": { "value": "water | silicone | hybrid | oil", "quote": "string", "confidence": "high | medium | low" },
      "containsOil": { "value": true, "quote": "string", "confidence": "high | medium | low" },
      "uses": { "anal": { "quote": "string", "confidence": "high | medium | low" } },
      "latexCondom": { "value": "yes | no", "quote": "string", "confidence": "high | medium | low" },
      "toyCompat": { "value": "yes | no", "quote": "string", "confidence": "high | medium | low" },
      "flavor": { "value": "string", "quote": "string", "confidence": "high | medium | low" },
      "scent": { "value": "string", "quote": "string", "confidence": "high | medium | low" },
      "sensations": { "warming": { "quote": "string", "confidence": "high | medium | low" } },
      "claims": { "paraben_free": { "quote": "string", "confidence": "high | medium | low" } },
      "thickness": { "value": "thick | light", "quote": "string", "confidence": "high | medium | low" },
      "condomMaterial": { "value": "latex | polyisoprene | polyurethane | nitrile | lambskin", "quote": "string", "confidence": "high | medium | low" }
    }
  ]
}
```

Any of `base`, `containsOil`, `latexCondom`, `toyCompat`, `flavor`, `scent`, `thickness` and
`condomMaterial` may be `null`. `uses`, `sensations` and `claims` are objects that may be empty.

## Example

Input product:

```json
{ "handle": "example-glide", "title": "Example Silicone Glide 2oz", "vendor": "Example", "text": "A long-lasting silicone formula that stays slick in the shower. Compatible with latex condoms. Not for use with silicone toys. Unscented and paraben free." }
```

Record:

```json
{
  "handle": "example-glide",
  "kind": "lubricant",
  "excludedReason": null,
  "kindQuote": "Example Silicone Glide",
  "base": { "value": "silicone", "quote": "silicone formula", "confidence": "high" },
  "containsOil": null,
  "uses": { "shower": { "quote": "stays slick in the shower", "confidence": "high" } },
  "latexCondom": { "value": "yes", "quote": "Compatible with latex condoms", "confidence": "high" },
  "toyCompat": { "value": "no", "quote": "Not for use with silicone toys", "confidence": "high" },
  "flavor": null,
  "scent": { "value": "unscented", "quote": "Unscented", "confidence": "high" },
  "sensations": {},
  "claims": { "paraben_free": { "quote": "paraben free", "confidence": "high" } },
  "thickness": null,
  "condomMaterial": null
}
```

Note what is null: the text never says vaginal or anal, so those uses are absent, and it never
describes thickness, so `thickness` is null even though silicone glides are often thin.
