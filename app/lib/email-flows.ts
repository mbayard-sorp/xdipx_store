/**
 * In-house email flows, phase 2 (owner direction 2026-12-12): the triggered
 * emails Klaviyo used to send, defined once here and run by
 * email-flows.server.ts on the phase 1 sender.
 *
 * Pure: no DB, no network. Every step renders from the templates that already
 * shipped to Klaviyo (klaviyo-flow-templates.ts, klaviyo-welcome-templates.ts,
 * and the exit-offer email as it was live in Klaviyo on 2026-12-12), so the
 * reader gets the same email from the new sender. The only change on the way
 * through is utm_source, which now names us (`xdipx`) instead of Klaviyo.
 *
 * Each flow has its own switch, `email_flow_<id>_enabled` in pipeline_settings,
 * default OFF. Turn the Klaviyo flow to manual first, then the switch on, so
 * nobody gets both.
 */
import { FLOW_EMAILS, renderFlowEmail, type FlowEmailSpec } from './klaviyo-flow-templates'
import { WELCOME_EMAILS, renderWelcomeEmail, type WelcomeEmailSpec } from './klaviyo-welcome-templates'

export const FLOW_IDS = [
  'paid-leads-welcome',
  'email-list-welcome',
  'exit-offer',
  'cart-abandonment',
  'post-purchase',
  'back-in-stock',
  'review-invite',
  'review-reminder',
] as const
export type FlowId = (typeof FLOW_IDS)[number]

export function isFlowId(v: unknown): v is FlowId {
  return typeof v === 'string' && (FLOW_IDS as readonly string[]).includes(v)
}

export function flowValveKey(id: FlowId): string {
  return `email_flow_${id.replace(/-/g, '_')}_enabled`
}

/** What one step sends. Subject, preview, html and text may hold template tags; the sender renders them per recipient. */
export interface FlowContent {
  subject: string
  preview: string
  html: string
  text: string
}

export interface FlowStep {
  key: string
  /** Hours from the trigger to this email, cumulative like Klaviyo's flow timeline. */
  delayHours: number
  /**
   * Klaviyo's smart sending: skip this email when the reader got any
   * marketing email from us in the last SMART_SENDING_HOURS. Off for emails
   * the reader is waiting on (the first welcome, the exit-offer code).
   */
  smartSending: boolean
  content: () => FlowContent
}

export interface FlowDef {
  id: FlowId
  name: string
  /** Marketing needs a subscribed contact at start and at every send. Transactional only needs the address unsuppressed. */
  kind: 'marketing' | 'transactional'
  /** Klaviyo's "zero Placed Order" filter: a placed order ends the run. */
  exitOnOrder: boolean
  /** Plain words for the admin page. */
  trigger: string
  /** The Klaviyo flow this replaces, to set to manual at cutover. Null when Klaviyo never had one. */
  klaviyoFlowId: string | null
  steps: FlowStep[]
}

export const SMART_SENDING_HOURS = 16
/** A step this far past due is dropped, not sent: "still in your cart" a week late reads as broken. */
export const STALE_AFTER_HOURS = 48

/** Tags our own sends as ours in GA4 and order attribution. */
export function inhouseUtm(s: string): string {
  return s.replace(/utm_source=klaviyo/g, 'utm_source=xdipx')
}

function fromFlowSpec(spec: FlowEmailSpec): FlowContent {
  const r = renderFlowEmail(spec)
  return { subject: spec.subjects[0], preview: spec.previews[0], html: inhouseUtm(r.html), text: inhouseUtm(r.text) }
}

function fromWelcomeSpec(spec: WelcomeEmailSpec): FlowContent {
  const r = renderWelcomeEmail(spec)
  return { subject: spec.subject, preview: spec.preview, html: inhouseUtm(r.html), text: inhouseUtm(r.text) }
}

function flowSpec(key: string): FlowEmailSpec {
  const spec = FLOW_EMAILS.find((s) => s.key === key) ?? INHOUSE_FLOW_EMAILS.find((s) => s.key === key)
  if (!spec) throw new Error(`no flow email spec ${key}`)
  return spec
}

function welcomeSpec(key: string): WelcomeEmailSpec {
  const spec = WELCOME_EMAILS.find((s) => s.key === key)
  if (!spec) throw new Error(`no welcome email spec ${key}`)
  return spec
}

const fromSpecStep = (key: string, smartSending: boolean): FlowStep => {
  const spec = flowSpec(key)
  return { key, delayHours: spec.delayHours, smartSending, content: () => fromFlowSpec(spec) }
}

const fromWelcomeStep = (key: string, smartSending: boolean): FlowStep => {
  const spec = welcomeSpec(key)
  return { key, delayHours: spec.delayHours, smartSending, content: () => fromWelcomeSpec(spec) }
}

// ─── Emails Klaviyo never had ───────────────────────────────────────────────

const N = '{{ event.ProductName|default:"your pick" }}'

/**
 * Back in stock and review requests. Klaviyo had no flow for any of them, so
 * the waitlist and the review invites went unanswered. Same design as the
 * other flow emails. Every string went through the humanizer pass and has no
 * em-dashes; the review emails sit at the support register, not register 9.
 */
export const INHOUSE_FLOW_EMAILS: FlowEmailSpec[] = [
  {
    key: 'restock',
    flow: 'back-in-stock',
    step: 'restock',
    delayHours: 0,
    subjects: [`${N} is back`, `Back on the shelf: ${N}`, `You asked about ${N}. It's here.`],
    previews: ['You asked us to say when. This is when.', 'Right where you left it.', 'The one you were waiting on.'],
    headline: 'Back on the shelf, and yours if you want it.',
    emphasis: 'yours',
    lead: 'You asked us to tell you when it came back. It did.',
    closer: 'The evening you had in mind for it is still open.',
    discreetLine: 'Plain box, plain label, XDIPX on your statement.',
    cta: "I'll take it ♥",
  },
  {
    key: 'review-invite',
    flow: 'review-invite',
    step: 'invite',
    delayHours: 0,
    subjects: [`How is ${N} treating you?`, `A minute on ${N}?`, `Your take on ${N}`],
    previews: ['A few honest lines help the next person choose.', 'Two minutes, in your own words.', 'Good, bad, or in between.'],
    headline: 'Tell the next person how it went.',
    emphasis: 'next',
    lead: 'Your order arrived a little while ago. A few honest lines help someone else pick the right one.',
    closer: 'Good, bad, or somewhere in between, all of it counts. It takes about two minutes.',
    discreetLine: 'A person reads every review before it goes up.',
    cta: 'Show me',
    ctaHref: '{{ event.ReviewURL|default:"https://xdipx.com/" }}',
    actBlock: false,
  },
  {
    key: 'review-reminder',
    flow: 'review-reminder',
    step: 'reminder',
    delayHours: 0,
    subjects: [`Still thinking about ${N}?`, `Your review link for ${N}`, `${N}, in a few words`],
    previews: ['The link still works whenever you are ready.', 'No rush, it keeps.', 'A few lines is plenty.'],
    headline: 'Still open, whenever you are ready.',
    emphasis: 'open',
    lead: 'Your review link for this one still works.',
    closer: 'A few honest lines, and the next person picks better because of them.',
    discreetLine: 'A person reads every review before it goes up.',
    cta: 'Show me',
    ctaHref: '{{ event.ReviewURL|default:"https://xdipx.com/" }}',
    actBlock: false,
  },
]

// ─── Exit offer, ported from the live Klaviyo email ─────────────────────────

const EXIT_URL = 'https://curious.xdipx.com/gawk-gawk-3000?utm_source=xdipx&amp;utm_medium=email&amp;utm_campaign=exit-offer'

/**
 * The exit offer's email as it was live in Klaviyo flow T4JM4G on 2026-12-12
 * (the free-lube version from 2026-11-22). scripts/klaviyo-exit-offer-setup.ts
 * still holds the older GAWK10 copy; this is the one readers were getting.
 */
export function exitOfferContent(): FlowContent {
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"/><meta content="width=device-width, initial-scale=1" name="viewport"/><title>Your free lube, as promised</title></head>
<body style="margin:0;padding:0;background-color:#F2EFEB;">
<table border="0" cellpadding="0" cellspacing="0" role="presentation" width="100%"><tr><td align="center" style="padding:24px 12px;">
<table border="0" cellpadding="0" cellspacing="0" role="presentation" style="max-width:560px;background-color:#FFFFFF;border-top:3px solid #C2350F;" width="100%">
<tr><td style="padding:32px 28px 8px 28px;font-family:Georgia,'Times New Roman',serif;font-size:32px;line-height:38px;color:#1A1616;">Your lube is on us.</td></tr>
<tr><td style="padding:12px 28px 0 28px;font-family:Arial,Helvetica,sans-serif;font-size:17px;line-height:26px;color:#3E3732;">Soft lips, a full spin, your hand doing nothing but holding on. It's yours whenever you want to come back for it.</td></tr>
<tr><td style="padding:20px 28px 0 28px;"><table border="0" cellpadding="0" cellspacing="0" role="presentation" width="100%"><tr><td align="center" style="border:2px dashed #C2350F;padding:14px;font-family:Menlo,Consolas,monospace;font-size:28px;letter-spacing:1px;color:#1A1616;">FREE LUBE</td></tr></table></td></tr>
<tr><td style="padding:12px 28px 0 28px;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:21px;color:#3E3732;">A free 4 oz bottle of JO H2O water-based lube comes with your Gawk Gawk 3000. No code to enter. It goes in the cart with your Gawk from any buy button on the page. Standard US shipping stays free.</td></tr>
<tr><td align="center" style="padding:24px 28px 8px 28px;"><a href="${EXIT_URL}" style="display:block;background-color:#C2350F;color:#FFFFFF;font-family:Arial,Helvetica,sans-serif;font-size:18px;font-weight:bold;line-height:24px;padding:15px 24px;text-decoration:none;">I'll take it ♥</a></td></tr>
<tr><td style="padding:16px 28px 28px 28px;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:18px;color:#5E5650;">Plain box. Your statement reads XDIPX. For adults, 18 and over.<br/>xdipx, {{ organization.full_address }}<br/>{% unsubscribe 'Unsubscribe' %}</td></tr>
</table></td></tr></table></body></html>`
  const text = [
    'Your lube is on us.',
    '',
    'A free 4 oz bottle of JO H2O water-based lube comes with your Gawk Gawk 3000. No code to enter. It goes in the cart with your Gawk from any buy button on the page. Standard US shipping stays free.',
    '',
    EXIT_URL.replace(/&amp;/g, '&'),
    '',
    'Plain box. Your statement reads XDIPX. For adults, 18 and over.',
    'xdipx, {{ organization.full_address }}',
    "{% unsubscribe 'Unsubscribe' %}",
  ].join('\n')
  return { subject: 'Your free lube, as promised', preview: 'It comes with your Gawk whenever you are ready.', html, text }
}

// ─── The flows ──────────────────────────────────────────────────────────────

export const FLOWS: Record<FlowId, FlowDef> = {
  'paid-leads-welcome': {
    id: 'paid-leads-welcome',
    name: 'Paid leads welcome (CURIOUS15)',
    kind: 'marketing',
    exitOnOrder: true,
    trigger: 'Signs up on curious.xdipx.com (paid-leads list)',
    klaviyoFlowId: 'SCL5eV',
    steps: [fromWelcomeStep('welcome-0h', false), fromWelcomeStep('welcome-3d', true)],
  },
  'email-list-welcome': {
    id: 'email-list-welcome',
    name: 'Email list welcome',
    kind: 'marketing',
    exitOnOrder: true,
    trigger: 'Subscribes on the site (daily email list)',
    klaviyoFlowId: 'XpAtS7',
    steps: [fromWelcomeStep('hello-0h', false), fromWelcomeStep('hello-3d', true), fromWelcomeStep('hello-7d', true)],
  },
  'exit-offer': {
    id: 'exit-offer',
    name: 'Exit offer (Gawk free lube)',
    kind: 'marketing',
    exitOnOrder: false,
    trigger: 'Leaves an email in the Gawk exit offer',
    klaviyoFlowId: 'T4JM4G',
    steps: [{ key: 'exit-0h', delayHours: 0, smartSending: false, content: exitOfferContent }],
  },
  'cart-abandonment': {
    id: 'cart-abandonment',
    name: 'Cart abandonment',
    kind: 'marketing',
    exitOnOrder: true,
    trigger: 'A signed-in subscriber adds to cart and does not order',
    klaviyoFlowId: 'TvzW5L',
    steps: [fromSpecStep('cart-1h', true), fromSpecStep('cart-24h', true)],
  },
  'post-purchase': {
    id: 'post-purchase',
    name: 'Post-purchase',
    kind: 'marketing',
    exitOnOrder: false,
    trigger: 'A subscriber places an order (needs the order email, which Shopify often redacts)',
    klaviyoFlowId: 'XCPvmX',
    steps: [fromSpecStep('post-3d', true), fromSpecStep('post-14d', true)],
  },
  'back-in-stock': {
    id: 'back-in-stock',
    name: 'Back in stock',
    kind: 'marketing',
    exitOnOrder: false,
    trigger: 'A sold-out product someone joined the waitlist for comes back',
    klaviyoFlowId: null,
    steps: [fromSpecStep('restock', false)],
  },
  'review-invite': {
    id: 'review-invite',
    name: 'Review invite',
    kind: 'transactional',
    exitOnOrder: false,
    trigger: 'A fulfilled order item reaches its review date (review-reminders cron)',
    klaviyoFlowId: null,
    steps: [fromSpecStep('review-invite', false)],
  },
  'review-reminder': {
    id: 'review-reminder',
    name: 'Review reminder',
    kind: 'transactional',
    exitOnOrder: false,
    trigger: 'Five days after an unanswered review invite (review-reminders cron)',
    klaviyoFlowId: null,
    steps: [fromSpecStep('review-reminder', false)],
  },
}

/** Where the run goes after step `i`: the next step's due time, or null when the flow is done. */
export function nextStepAt(def: FlowDef, i: number, startedAt: Date): Date | null {
  const next = def.steps[i + 1]
  return next ? new Date(startedAt.getTime() + next.delayHours * 3_600_000) : null
}

/** Sample event for test sends, so every template branch has something to show. */
export const SAMPLE_FLOW_EVENT: Record<string, unknown> = {
  ProductName: 'Sample product',
  ProductURL: 'https://xdipx.com/',
  ProductType: 'wand',
  ReviewerName: 'Sam',
  ReviewURL: 'https://xdipx.com/',
}
