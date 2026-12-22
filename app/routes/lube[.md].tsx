/**
 * /lube.md: markdown twin of the lube picker.
 *
 * Says what the picker asks and how it decides, in sentences taken from
 * app/lib/lube-lines.ts and the picker's copy config, and names the current
 * no-answer pick when there is one. It makes no compatibility claim beyond the
 * lines file. Reads through the same page loader as /lube, so it makes zero
 * Neon queries and never triggers a rebuild.
 */
import { loadLubePage } from '~/lib/lube-page.server'
import { lubeToMarkdown } from '~/lib/markdown-page.server'
import { LUBE_PAGE_DRAFT_LINES, RULE_LINES } from '~/lib/lube-lines'
import { MATERIAL_ANSWERS, WITH_ANSWERS } from '~/lib/lube-types'
import { displayTitle } from '~/components/lube/lube-ui'

const BASE_URL = 'https://xdipx.com'

export async function loader() {
  const data = await loadLubePage(new URL(`${BASE_URL}/lube`))
  const { copy } = data
  const t = LUBE_PAGE_DRAFT_LINES

  const questions: Array<{ text: string; answers: string[] }> = []
  if (data.branches.length > 0) {
    questions.push({ text: copy.questions.for.text, answers: data.branches.map((b) => copy.questions.for.answers[b]) })
  }
  questions.push({ text: copy.questions.with.text, answers: WITH_ANSWERS.map((w) => copy.questions.with.answers[w]) })
  questions.push({
    text: copy.questions.material.text,
    answers: MATERIAL_ANSWERS.map((m) => copy.questions.material.answers[m]),
  })

  const pick = data.result?.pick?.product ?? null
  const body = lubeToMarkdown({
    h1: copy.h1,
    intro: copy.intro,
    questions,
    rules: Object.values(RULE_LINES),
    defaultPick: pick
      ? { handle: pick.handle, title: displayTitle(pick), brand: pick.brand, price: pick.price, factLine: pick.factLine }
      : null,
    // Capped by the loader at LUBE_LIST_PAGE; the total says how many more.
    list: {
      items: [...data.fullList.items, ...data.fullList.silentItems],
      more: data.fullList.total - data.fullList.shown,
    },
    text: {
      asksHeading: t.mdAsksHeading,
      skippable: t.mdSkippable,
      decidesHeading: t.mdDecidesHeading,
      decides: t.mdDecides,
      unknown: t.mdUnknown,
      rulesHeading: t.mdRulesHeading,
      defaultHeading: t.mdDefaultHeading,
      interactive: t.mdInteractive,
      listHeading: t.mdListHeading,
      listMore: t.mdListMore,
      fromPrice: t.fromPrice,
    },
  })

  return new Response(body, {
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      Link: `<${BASE_URL}/lube>; rel="canonical"`,
      'Cache-Control': `public, max-age=${pick ? 3600 : 300}`,
    },
  })
}
