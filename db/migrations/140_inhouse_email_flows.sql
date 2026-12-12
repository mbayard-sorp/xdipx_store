-- 140: in-house email, phase 2. The triggered flows (welcome series, exit
-- offer, cart abandonment, post-purchase, back in stock, review requests)
-- move off Klaviyo onto the phase 1 sender.
--
-- email_flow_runs: one row per person per trigger. `step` is the index of the
-- next email to send and `next_at` is when it is due. /cron/email-queue
-- advances due runs: it renders the step into email_messages and moves the
-- run on, or ends it (completed, or exited with a reason such as ordered,
-- suppressed or stale). UNIQUE(flow, email, trigger_key) makes a repeated
-- trigger (a retried webhook, a second click on the same cart) a no-op.
--
-- email_messages gains three columns for flow sends. A campaign message
-- renders from its email_sends row; a flow message carries its own content
-- (subject, preview, html, text and the trigger's event properties) because
-- every recipient's event differs. flow_key is "<flow>/<step>" for reporting;
-- it stays null on campaign messages.
--
-- FULLY ADDITIVE: CREATE TABLE IF NOT EXISTS, ADD COLUMN IF NOT EXISTS and
-- CREATE INDEX IF NOT EXISTS only. Idempotent: safe to re-run.
--
-- Apply: DATABASE_URL=<prod> npx tsx scripts/apply-migrations.ts --from 140

CREATE TABLE IF NOT EXISTS email_flow_runs (
  id           serial PRIMARY KEY,
  flow         text NOT NULL,
  email        text NOT NULL,
  contact_id   integer,
  trigger_key  text NOT NULL,
  event        jsonb NOT NULL DEFAULT '{}',
  step         integer NOT NULL DEFAULT 0,
  status       text NOT NULL DEFAULT 'active',
  next_at      timestamptz NOT NULL,
  exit_reason  text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (flow, email, trigger_key)
);

CREATE INDEX IF NOT EXISTS idx_email_flow_runs_due ON email_flow_runs (status, next_at);
CREATE INDEX IF NOT EXISTS idx_email_flow_runs_email ON email_flow_runs (email);

ALTER TABLE email_messages ADD COLUMN IF NOT EXISTS content jsonb;
ALTER TABLE email_messages ADD COLUMN IF NOT EXISTS flow_key text;
ALTER TABLE email_messages ADD COLUMN IF NOT EXISTS flow_run_id integer;

CREATE INDEX IF NOT EXISTS idx_email_messages_flow_key ON email_messages (flow_key);
CREATE INDEX IF NOT EXISTS idx_email_messages_email_sent ON email_messages (email, sent_at);
