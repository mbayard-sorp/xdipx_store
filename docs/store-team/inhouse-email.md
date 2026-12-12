# In-house email (replacing Klaviyo as the sender)

Owner direction 2026-12-12: Klaviyo's free tier is nearly full and we will not
pay for it. We only need to email our customers, so we send that email
ourselves. Amazon SES is the delivery relay, at about $0.10 per 1,000 emails.

This page covers phases 0 to 2. Phase 1 moves the daily promo campaigns
(Tue/Thu/Sat) off Klaviyo. Phase 2 moves the triggered flows (welcome series,
exit offer, cart abandonment, post-purchase) and adds the ones Klaviyo never
sent (back in stock, review invites and reminders). Phase 3 stops writing to
Klaviyo at all.

## How a send works

1. The daily routine drafts the email, and you review it on `/admin/email`.
   Nothing about that changes.
2. Click **Send test** to get your own copy. Then **Approve**, then **Send to
   list**. Send to list is only ever a click from you. No routine or cron
   can start a send.
3. Send to list first re-reads the audience list in Klaviyo. Anyone who
   unsubscribed there is suppressed here too. Then it queues one
   `email_messages` row per subscribed, unsuppressed contact.
4. `/cron/email-queue` runs every 5 minutes. It sends through SMTP at
   `EMAIL_SEND_RATE_PER_SEC`, one copy per reader, each with its own
   unsubscribe link and the one-click `List-Unsubscribe` headers Gmail and
   Yahoo require.
5. SES reports bounces and complaints to SNS, and SNS posts them to
   `/api/webhooks/ses`. A permanent bounce or a complaint suppresses the
   address for good.
6. Opens and clicks are recorded at `/email/o/*` and `/email/c/*`. The
   nightly `/cron/email-metrics-pull` writes them into
   `email_campaign_metrics`, the same table Klaviyo stats go into.

The kill switch is the `email_inhouse_send_enabled` valve. It is off by
default. With it off, Send to list refuses and the queue sends nothing.
Test sends still work.

## Why SES, and the risk

Nothing in AWS's acceptable use policy or the SES service terms bans
marketing email for adult or sexual-wellness products. The adult-content ban
nearby (Service Terms §11.6) covers SNS **SMS**, not SES email. The risk is
production-access review: AWS looks at the website and can deny without
giving a reason.

Resend and Postmark both ban sexually explicit content, and their wording
about adult products is left to their own discretion. The sender speaks
plain SMTP, so if SES says no, any other relay drops in by changing the
`EMAIL_SMTP_*` settings. No code changes.

## Owner setup checklist

Each step needs your AWS account or your DNS, so none of it is automated.

1. **Create the SES identity.** In SES (us-east-1), verify the domain
   `mail.xdipx.com`. Use a subdomain so marketing reputation stays separate
   from `hello@` on Zoho. Turn on Easy DKIM and add the three CNAME records
   it gives you.
2. **Add the DNS records for `mail.xdipx.com`:**
   - The three DKIM CNAMEs from step 1.
   - A custom MAIL FROM domain such as `bounce.mail.xdipx.com`. This needs
     the MX record and the SPF TXT record SES shows you
     (`v=spf1 include:amazonses.com ~all`).
   - DMARC: `_dmarc.mail.xdipx.com TXT "v=DMARC1; p=none; rua=mailto:hello@xdipx.com"`.
     Tighten it to `quarantine` after a few clean weeks.
3. **Request production access.** Until you do, SES only sends to verified
   addresses, at most 200 a day and 1 per second. On the form:
   - Mail type: Marketing.
   - Website: https://xdipx.com.
   - Describe the opt-in: signup forms with explicit consent, existing
     subscribers imported from Klaviyo with their consent, one-click
     unsubscribe, and automatic suppression of bounces and complaints
     through SNS.
4. **Create the SNS feedback topic.** Make an SNS topic `ses-feedback`. Under
   the SES identity's notifications, send Bounce and Complaint
   notifications to it. Subscribe
   `https://xdipx.com/api/webhooks/ses` (HTTPS) to the topic. The endpoint
   confirms the subscription by itself.
5. **Create SMTP credentials** in SES (SMTP settings, then Create SMTP
   credentials).
6. **Set the Vercel env vars** (production):

   | Var | Value |
   |---|---|
   | `EMAIL_SMTP_HOST` | `email-smtp.us-east-1.amazonaws.com` |
   | `EMAIL_SMTP_PORT` | `587` |
   | `EMAIL_SMTP_USER` / `EMAIL_SMTP_PASS` | from step 5 |
   | `EMAIL_MARKETING_FROM` | `xdipx <hello@mail.xdipx.com>` |
   | `EMAIL_REPLY_TO` | `hello@xdipx.com` (the default) |
   | `EMAIL_PHYSICAL_ADDRESS` | the postal address Klaviyo shows in the footer (CAN-SPAM requires one) |
   | `EMAIL_TOKEN_SECRET` | a random 32+ character string. Never rotate it casually: rotating breaks every unsubscribe link already in inboxes |
   | `EMAIL_SNS_TOPIC_ARN` | the topic ARN from step 4 |
   | `EMAIL_SEND_RATE_PER_SEC` | `1` in the sandbox. After production access, set it to SES's limit (usually 14) |
   | `EMAIL_SES_CONFIGURATION_SET` | optional |

7. **Apply migration 139** (additive only):
   `DATABASE_URL=<prod> npx tsx scripts/apply-migrations.ts --from 139`.
8. **Import subscribers from Klaviyo.** Do a dry run first:
   `npx tsx scripts/email-import-klaviyo.ts`, then add `--apply`. Only
   profiles Klaviyo says can receive marketing email are imported. Bounced
   and complained addresses go on our suppression list.
9. **Run a test.** On `/admin/email`, click Send test on a draft. Check the
   unsubscribe link and the inbox's own unsubscribe button. Check that it
   lands in the inbox, not spam.
10. **Flip `email_inhouse_send_enabled` on** and use Send to list for the
    next approved daily email. From then on, stop pressing send in Klaviyo
    for daily emails.

## Phase 2: the flows

Each flow has its own switch on `/admin/email` under Automated flows, stored
as `email_flow_<id>_enabled` and off by default. A flow starts and sends only
while its switch and `email_inhouse_send_enabled` are both on.

| Flow | Trigger | Emails | Replaces Klaviyo flow |
|---|---|---|---|
| Paid leads welcome | Signup on curious.xdipx.com | right away, day 3 | SCL5eV (live) |
| Email list welcome | Signup to the daily email list | right away, day 3, day 7 | XpAtS7 (manual, never ran) |
| Exit offer | Email left in the Gawk exit offer | right away | T4JM4G (live) |
| Cart abandonment | Signed-in subscriber adds to cart | 1 hour, 24 hours | TvzW5L (live) |
| Post-purchase | Subscriber places an order | day 3, day 14 | XCPvmX (live, has never sent) |
| Back in stock | A waitlisted product comes back | right away | none |
| Review invite | A review invite comes due (review-reminders cron) | right away | none |
| Review reminder | Five days after an unanswered invite | right away | none |

How it behaves:

- **Same emails.** Every step renders from the templates that went to
  Klaviyo (`klaviyo-flow-templates.ts`, `klaviyo-welcome-templates.ts`). The
  exit offer is ported from the live Klaviyo email, which is the free-lube
  version, not the GAWK10 copy in `scripts/klaviyo-exit-offer-setup.ts`.
  Links say `utm_source=xdipx`.
- **Klaviyo's filters, kept.** A placed order ends the welcome and cart runs
  and cancels anything of theirs still queued. Smart sending skips a step
  when the reader got any marketing email from us in the last 16 hours,
  except the first welcome email, the exit offer and back in stock, which the
  reader is waiting on.
- **Consent.** Marketing flows only reach a contact that is subscribed in
  `email_contacts` and not suppressed, checked when the run starts and before
  every step. A flow never creates consent. Review emails are transactional,
  so they skip the consent check, but they still carry an unsubscribe link
  and honor it.
- **Late steps are dropped.** A step more than 48 hours past due (the sender
  was off, say) ends the run instead of sending a stale "still in your cart".
- **One run per trigger.** A second add to the same cart, or a retried
  webhook, does not start a second run.
- **Back in stock** works from waitlist signups made after this ships: the
  waitlist lived only as a Klaviyo event before, so earlier signups are not
  in our tables. After the notice goes out the person leaves that product's
  waitlist.

Cutover, one flow at a time:

1. Apply migration `140_inhouse_email_flows.sql`.
2. Re-run `scripts/email-import-klaviyo.ts --apply` so recent Klaviyo
   subscribers are in `email_contacts`. Cart abandonment and post-purchase
   only reach people who are there.
3. On `/admin/email`, use the flow's Send test and read every email.
4. In Klaviyo, set the flow to manual (the table names it).
5. Turn the flow's switch on. The page asks you to confirm step 4 first.

Klaviyo still sends nothing for back in stock or reviews, so those three can
be switched on whenever you like.

## While Klaviyo still runs

- New signups keep going to Klaviyo and are also written to our
  `email_contacts` (`mirrorInhouse` in `klaviyo.server.ts`).
- The preferences page's unsubscribe-all, and our own unsubscribe link, take
  effect in both systems.
- An unsubscribe made in a Klaviyo flow email reaches us when the next Send
  to list re-reads the audience. If that read fails, the send refuses to run
  rather than guess.
- Klaviyo still counts signups as profiles. Phase 3 stops the Klaviyo writes
  entirely.

## Code map

- `app/lib/email-sender.server.ts`: contacts, suppression, enqueue, drain,
  test send, stats.
- `app/lib/email-template.ts`: renders the Klaviyo tag subset the daily
  blocks use. An unknown tag fails the send.
- `app/lib/email-tokens.server.ts`: signed unsubscribe, open and click
  tokens.
- `app/lib/email-sns.server.ts` and `app/routes/api.webhooks.ses.tsx`: SNS
  verification (signature plus pinned topic ARN), and bounce and complaint
  suppression.
- `app/lib/email-klaviyo-import.server.ts` and
  `scripts/email-import-klaviyo.ts`: reads Klaviyo consent.
- `app/routes/email.unsubscribe.tsx`, `email.o.$token.tsx`,
  `email.c.$token.tsx`: the public link routes.
- Migration `139_inhouse_email.sql`: `email_contacts`,
  `email_list_members`, `email_suppressions`, `email_messages`.
- `app/lib/email-flows.ts`: the flow definitions, the new back-in-stock and
  review emails, and the ported exit-offer email.
- `app/lib/email-flows.server.ts`: start, exit on order, advance (run by
  `/cron/email-queue` before it drains), back-in-stock fan-out, admin stats.
- Flow triggers: `inhouseFlowHook` in `klaviyo.server.ts` (signups, add to
  cart, placed order, waitlist, restock) and `startReviewFlow` in
  `server/cron.ts`.
- Migration `140_inhouse_email_flows.sql`: `email_flow_runs`, plus the
  `content`, `flow_key` and `flow_run_id` columns on `email_messages`.
