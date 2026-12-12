-- 139: in-house email sending, phase 1 (owner direction 2026-12-12: stop
-- paying for Klaviyo, keep the ability to email customers).
--
-- email_contacts: one row per address we may email. consent_status is the
-- marketing consent (subscribed|unsubscribed). properties holds per-contact
-- template values (the daily email's add-on slots), the role Klaviyo profile
-- properties played.
-- email_list_members: which lists a contact is on. list_id keeps the Klaviyo
-- list id for imported lists so the daily program's audienceListId resolves
-- unchanged.
-- email_suppressions: addresses we must never send marketing to again
-- (unsubscribe, hard bounce, spam complaint, manual). Checked at enqueue and
-- again at send.
-- email_messages: one row per (campaign_key, recipient). It is the send queue
-- (status queued), the delivery ledger (sent|failed|skipped) and the tracking
-- record (first open/click, counts). UNIQUE(campaign_key, email) makes a
-- double enqueue a no-op, so nobody ever gets the same campaign twice.
--
-- FULLY ADDITIVE: CREATE TABLE IF NOT EXISTS and CREATE INDEX IF NOT EXISTS
-- only. Idempotent: safe to re-run.
--
-- Apply: DATABASE_URL=<prod> npx tsx scripts/apply-migrations.ts --from 139

CREATE TABLE IF NOT EXISTS email_contacts (
  id                 serial PRIMARY KEY,
  email              text UNIQUE NOT NULL,
  first_name         text,
  consent_status     text NOT NULL DEFAULT 'subscribed',
  consent_source     text,
  consented_at       timestamptz,
  unsubscribed_at    timestamptz,
  klaviyo_profile_id text,
  properties         jsonb NOT NULL DEFAULT '{}',
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS email_list_members (
  list_id    text NOT NULL,
  contact_id integer NOT NULL,
  added_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (list_id, contact_id)
);

CREATE TABLE IF NOT EXISTS email_suppressions (
  email      text PRIMARY KEY,
  reason     text NOT NULL,
  detail     text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS email_messages (
  id                  serial PRIMARY KEY,
  campaign_key        text NOT NULL,
  contact_id          integer,
  email               text NOT NULL,
  status              text NOT NULL DEFAULT 'queued',
  attempts            integer NOT NULL DEFAULT 0,
  provider_message_id text,
  error               text,
  queued_at           timestamptz NOT NULL DEFAULT now(),
  claimed_at          timestamptz,
  sent_at             timestamptz,
  first_opened_at     timestamptz,
  open_count          integer NOT NULL DEFAULT 0,
  first_clicked_at    timestamptz,
  click_count         integer NOT NULL DEFAULT 0,
  bounced_at          timestamptz,
  complained_at       timestamptz,
  UNIQUE (campaign_key, email)
);

CREATE INDEX IF NOT EXISTS idx_email_messages_status ON email_messages (status, id);
CREATE INDEX IF NOT EXISTS idx_email_messages_provider_id ON email_messages (provider_message_id);
CREATE INDEX IF NOT EXISTS idx_email_list_members_contact ON email_list_members (contact_id);
