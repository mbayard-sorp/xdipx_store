/**
 * The /lube page body (design sections 5, 11 and 13). Pure render of the
 * loader's LubePageData; every answer is a link, so it works with JavaScript
 * off. The only effects fire analytics (view and result) and never fetch.
 *
 * Layout, mobile first at 375px:
 *  - Cold arrival: question one fills the first screen, the default pick
 *    directly below.
 *  - Any answer, a carried toy, or Skip on question one: the result is the
 *    first screen, with the add-to-cart above y 600 at 375 by 667 (acceptance
 *    test 12). The open question follows the pick as one row of chips, and
 *    the full questions follow further down as the "Edit" target.
 *  - Desktop: questions left, pick right, from first load.
 */
import { useEffect } from 'react'
import { Link, useNavigation } from 'react-router'
import {
  EMPTY_CAUSE_LABELS,
  FIXED_LINES,
  ruleLine,
  clinicianLine,
  LUBE_PAGE_DRAFT_LINES,
  emptyStateLine,
  fillLine,
} from '~/lib/lube-lines'
import type { LubePageData } from '~/lib/lube-page.server'
import { trackPickerResult, trackPickerView } from '~/lib/analytics.client'
import { BreadcrumbStructuredData } from '~/components/seo/BreadcrumbStructuredData'
import { AnswerStrip } from './AnswerStrip'
import { CarriedToyRow } from './CarriedToyRow'
import { LubeAlternates, LubeFullList } from './LubeMore'
import { LubePairings } from './LubePairings'
import { LubePickCard } from './LubePickCard'
import { NextQuestionChips, PickerStep, skipTarget } from './PickerStep'
import { RefineChips } from './RefineChips'
import { LUBE_CANONICAL, LUBE_COLLECTION_PATH, dropHref, entryOf, splitEmphasis } from './lube-ui'

function Heading({ h1, emphasis, compact }: { h1: string; emphasis: string; compact: boolean }) {
  const parts = splitEmphasis(h1, emphasis)
  return (
    <h1
      className={`font-display text-ink tracking-[-0.015em] ${
        compact ? 'text-[1.05rem] leading-tight md:text-[1.6rem]' : 'text-[2.2rem] leading-[1.04] md:text-[3.2rem]'
      }`}
      style={{ fontWeight: 450 }}
    >
      {parts ? (
        <>
          {parts.before && `${parts.before} `}
          <em className="em">{parts.em}</em>
          {parts.after && ` ${parts.after}`}
        </>
      ) : (
        h1
      )}
    </h1>
  )
}

function WebPageStructuredData({ title, description }: { title: string; description: string }) {
  const schema = {
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    name: title,
    description,
    url: LUBE_CANONICAL,
  }
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(schema) }} />
}

function linkClass() {
  return 'inline-flex min-h-[44px] items-center font-medium text-ink underline decoration-ink/40 underline-offset-4 hover:decoration-ink'
}

export function LubePickerPage({ data }: { data: LubePageData }) {
  const { copy, answers, result, state, steps, currentStep, resultFirst } = data
  const entry = entryOf(answers)
  const navigation = useNavigation()
  const pending = navigation.state === 'loading' && navigation.location?.pathname === '/lube'

  useEffect(() => {
    trackPickerView({
      entry,
      screen: state === 'fallback' ? 'fallback' : resultFirst ? 'result' : 'question',
      answersKey: data.answersKey,
    })
    if (result) {
      trackPickerResult({
        entry,
        answersKey: data.answersKey,
        pickHandle: result.pick?.product.handle ?? '',
        listCount: data.fullList.total,
        emptyCause: result.emptyCause,
      })
    }
    // One view and one result per state; the answers key identifies the state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.answersKey, state])

  const pick = result?.pick ?? null
  const clinician = result?.showClinicianLine && answers.need ? clinicianLine(answers.need) : null
  const fallbackItem = result?.alternates[0] ?? null
  const showFirstQuestion = !resultFirst && currentStep !== null
  // Massage with condoms: nothing fits, by rule. Say why and offer to drop either answer.
  const massageCondoms = !pick && !!result?.emptyCause && result.rules.includes('massage-external-only')

  const questions = (
    <div id="lube-questions" className="flex flex-col gap-10 scroll-mt-24">
      {showFirstQuestion && currentStep ? (
        <PickerStep
          step={currentStep}
          steps={steps}
          answers={answers}
          branches={data.branches}
          copy={copy}
          primary
          skipHref={skipTarget(currentStep, steps, answers)}
        />
      ) : (
        steps.map((s) => (
          <PickerStep key={s} step={s} steps={steps} answers={answers} branches={data.branches} copy={copy} />
        ))
      )}
    </div>
  )

  const resultBlock = (
    <div id="lube-pick" className="flex flex-col gap-6 scroll-mt-24 md:gap-8">
      {state === 'fallback' || !result ? (
        <div className="font-body text-[16px] leading-relaxed text-ink-3">
          <p>{LUBE_PAGE_DRAFT_LINES.fallback}</p>
          <p className="mt-3">
            <Link to={LUBE_COLLECTION_PATH} className={linkClass()}>{FIXED_LINES.collectionFallback}</Link>
          </p>
        </div>
      ) : pick && data.buy ? (
        <>
          <LubePickCard
            pick={pick}
            buyItem={data.buy.item}
            pickSoldOut={data.buy.pickSoldOut}
            fallbackItem={fallbackItem}
            copy={copy}
            redirectTo={data.url}
            entry={entry}
            answersKey={data.answersKey}
            ruleId={data.ruleId}
            clinicianText={clinician}
            showShowerNote={result.showShowerNote}
          />
          {resultFirst && currentStep && (
            <NextQuestionChips step={currentStep} answers={answers} branches={data.branches} copy={copy} />
          )}
          {resultFirst && <RefineChips answers={answers} refinements={result.refinements} copy={copy} />}
          <LubeAlternates items={result.alternates} copy={copy} />
          <LubeFullList
            data={data.fullList}
            copy={copy}
            entry={entry}
            answersKey={data.answersKey}
            showExclusion={data.answered && result.rules.length > 0}
          />
          <LubePairings
            pairings={result.pairings}
            copy={copy}
            redirectTo={data.url}
            entry={entry}
            pickHandle={pick.product.handle}
          />
        </>
      ) : (
        <div className="flex flex-col gap-6">
          <div className="font-body text-[16px] leading-relaxed text-ink">
            {data.nothingLabeled && data.fullList.silentItems.length > 0 ? (
              <p>{FIXED_LINES.nothingLabeled}</p>
            ) : massageCondoms ? (
              <>
                <p>{ruleLine('massage-external-only')}</p>
                <p className="mt-1 flex flex-wrap gap-x-5">
                  {(['with', 'for'] as const).map((k) => (
                    <Link key={k} to={dropHref(answers, k)} preventScrollReset className={linkClass()}>
                      {fillLine(FIXED_LINES.emptyStateAction, { answer: EMPTY_CAUSE_LABELS[k] })}
                    </Link>
                  ))}
                </p>
              </>
            ) : result.emptyCause ? (
              <>
                <p>{emptyStateLine(result.emptyCause)}</p>
                <p className="mt-3">
                  <Link to={dropHref(answers, result.emptyCause)} preventScrollReset className={linkClass()}>
                    {fillLine(FIXED_LINES.emptyStateAction, { answer: EMPTY_CAUSE_LABELS[result.emptyCause] })}
                  </Link>
                </p>
              </>
            ) : null}
            <p className="mt-3">
              <Link to={LUBE_COLLECTION_PATH} className={linkClass()}>{FIXED_LINES.collectionFallback}</Link>
            </p>
          </div>
          {data.ruleId && !massageCondoms && <p className="font-body text-[13px] text-ink-3">{FIXED_LINES.exclusion}</p>}
          <LubeFullList
            data={data.fullList}
            copy={copy}
            entry={entry}
            answersKey={data.answersKey}
            open={data.nothingLabeled}
            showExclusion={false}
          />
          {clinician && <p className="font-body text-[14px] text-ink-3">{clinician}</p>}
        </div>
      )}
    </div>
  )

  return (
    <>
      <WebPageStructuredData title={copy.title} description={copy.metaDescription} />
      <BreadcrumbStructuredData
        items={[
          { name: LUBE_PAGE_DRAFT_LINES.breadcrumbHome, url: 'https://xdipx.com/' },
          { name: copy.h1, url: LUBE_CANONICAL },
        ]}
      />
      <div
        className={`mx-auto w-full max-w-[1320px] px-6 pb-16 ${resultFirst ? 'pt-3' : 'pt-5'} transition-opacity duration-[var(--duration-fast)] md:px-16 md:pb-20 ${resultFirst ? 'md:pt-6' : 'md:pt-12'} ${
          pending ? 'opacity-60' : 'opacity-100'
        }`}
      >
        <header className={resultFirst ? 'mb-2 md:mb-4' : 'mb-6 md:mb-10'}>
          {!resultFirst && <p className="kicker mb-3">{copy.kicker}</p>}
          <Heading h1={copy.h1} emphasis={copy.h1Emphasis} compact={resultFirst} />
          {!resultFirst && <p className="mt-3 max-w-[46ch] font-body text-[16px] leading-relaxed text-ink-3">{copy.intro}</p>}
        </header>

        {(resultFirst || data.carried) && (
          <div className="mb-3 flex flex-col gap-1 md:mb-6">
            {resultFirst && (
              <div className="-mx-6 overflow-x-auto px-6 [scrollbar-width:none] md:mx-0 md:overflow-visible md:px-0">
                <div className="w-max md:w-auto">
                  <AnswerStrip answers={answers} copy={copy} />
                </div>
              </div>
            )}
            {data.carried && <CarriedToyRow carried={data.carried} answers={answers} copy={copy} />}
          </div>
        )}

        {state === 'fallback' ? (
          resultBlock
        ) : (
          <div className="grid grid-cols-1 gap-12 md:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] md:gap-12 lg:gap-16">
            <div className={resultFirst ? 'order-2 md:order-1' : 'order-1'}>{questions}</div>
            <div className={resultFirst ? 'order-1 md:order-2' : 'order-2'}>{resultBlock}</div>
          </div>
        )}
      </div>
    </>
  )
}
