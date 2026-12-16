-- 132 — WhatsApp Business Cloud API → leads (owner 2026-12-16).
-- Several business numbers (one row each in whatsapp_numbers); a message of a number becomes / joins a lead, with the
-- Click-to-WhatsApp ad it came from when Meta sends one. Reuses leads, lead_whatsapp, lead_attachments and file_objects.
-- Additive: new tables, nullable columns, and three CHECKs widened (never narrowed). Safe to re-run. PostgreSQL 16 and 18.
-- All of it is crm (api/src/db-domains.ts).
-- Rollback (only while no WhatsApp data is worth keeping):
--   DROP TABLE IF EXISTS whatsapp_media, lead_touches, whatsapp_events CASCADE;
--   ALTER TABLE lead_whatsapp DROP COLUMN IF EXISTS conversation_id, DROP COLUMN IF EXISTS msg_type, DROP COLUMN IF EXISTS wa_status, DROP COLUMN IF EXISTS extra;
--   DROP TABLE IF EXISTS whatsapp_conversations, whatsapp_numbers;
--   ALTER TABLE leads DROP COLUMN IF EXISTS lead_source, DROP COLUMN IF EXISTS acquisition_source;

-- 1. the business numbers. The company is told apart by phone_number_id (the number that received the message).
CREATE TABLE IF NOT EXISTS whatsapp_numbers (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_number_id text NOT NULL UNIQUE CHECK (phone_number_id ~ '^[0-9]{3,30}$'),
  waba_id         text NOT NULL CHECK (waba_id ~ '^[0-9]{3,30}$'),
  company_name    text NOT NULL CHECK (length(btrim(company_name)) BETWEEN 2 AND 120),
  display_phone   text NOT NULL DEFAULT '' CHECK (length(display_phone) <= 40),
  access_token    text,                                   -- sealed (lib/secretbox.ts); NULL = WHATSAPP_ACCESS_TOKEN of the host
  active          boolean NOT NULL DEFAULT true,
  project_id      uuid REFERENCES commission_projects(id),
  channel_id      uuid REFERENCES lead_channels(id),
  assign_mode     text NOT NULL DEFAULT 'turn' CHECK (assign_mode IN ('one', 'online', 'turn')),
  assignees       uuid[] NOT NULL DEFAULT '{}',
  welcome_on      boolean NOT NULL DEFAULT false,
  welcome_text    text NOT NULL DEFAULT '' CHECK (length(welcome_text) <= 1000),
  last_in_at      timestamptz,
  last_error      text NOT NULL DEFAULT '',
  created_by      uuid REFERENCES employees(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- 2. what Meta delivered, kept before it is answered 200 (the queue; 'dead' = the dead letters)
CREATE TABLE IF NOT EXISTS whatsapp_events (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  dedupe_key      text NOT NULL UNIQUE CHECK (length(dedupe_key) BETWEEN 3 AND 400),
  kind            text NOT NULL CHECK (kind IN ('message', 'status')),
  phone_number_id text NOT NULL,
  payload         jsonb NOT NULL,
  state           text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'done', 'ignored', 'no_number', 'dead')),
  attempts        int NOT NULL DEFAULT 0,
  next_at         timestamptz NOT NULL,
  last_error      text NOT NULL DEFAULT '',
  created_at      timestamptz NOT NULL DEFAULT now(),
  done_at         timestamptz
);
CREATE INDEX IF NOT EXISTS whatsapp_events_due ON whatsapp_events (next_at, id) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS whatsapp_events_number ON whatsapp_events (phone_number_id) WHERE state = 'no_number';

-- 3. one conversation per client and business number. wa_key: his WhatsApp id (digits), or his business-scoped user id
--    when Meta sends no number (WhatsApp usernames)
CREATE TABLE IF NOT EXISTS whatsapp_conversations (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number_id    uuid NOT NULL REFERENCES whatsapp_numbers(id),
  lead_id      uuid NOT NULL REFERENCES leads(id),
  wa_key       text NOT NULL CHECK (length(wa_key) BETWEEN 1 AND 200),
  wa_user_id   text CHECK (wa_user_id IS NULL OR length(wa_user_id) BETWEEN 1 AND 200),
  profile_name text NOT NULL DEFAULT '',
  first_at     timestamptz NOT NULL,
  last_at      timestamptz NOT NULL,
  last_in_at   timestamptz,
  last_type    text NOT NULL DEFAULT 'text',
  last_body    text NOT NULL DEFAULT '',
  welcomed_at  timestamptz,
  last_error   text NOT NULL DEFAULT '',
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (number_id, wa_key)
);
CREATE INDEX IF NOT EXISTS whatsapp_conversations_lead ON whatsapp_conversations (lead_id);
CREATE INDEX IF NOT EXISTS whatsapp_conversations_user ON whatsapp_conversations (number_id, wa_user_id) WHERE wa_user_id IS NOT NULL;

-- 4. the messages stay in lead_whatsapp (external_id = Meta's wamid, unique since 110)
ALTER TABLE lead_whatsapp ADD COLUMN IF NOT EXISTS conversation_id uuid REFERENCES whatsapp_conversations(id);
ALTER TABLE lead_whatsapp ADD COLUMN IF NOT EXISTS msg_type text CHECK (msg_type IS NULL OR length(msg_type) BETWEEN 1 AND 40);
ALTER TABLE lead_whatsapp ADD COLUMN IF NOT EXISTS wa_status text CHECK (wa_status IS NULL OR wa_status IN ('sent', 'delivered', 'read', 'failed'));
ALTER TABLE lead_whatsapp ADD COLUMN IF NOT EXISTS extra jsonb;
CREATE INDEX IF NOT EXISTS lead_whatsapp_conversation ON lead_whatsapp (conversation_id, created_at) WHERE conversation_id IS NOT NULL;

-- 5. a message's file: its bytes go to R2 (lead_attachments.data_file_id → file_objects), never into PostgreSQL
CREATE TABLE IF NOT EXISTS whatsapp_media (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id    uuid NOT NULL UNIQUE REFERENCES lead_whatsapp(id) ON DELETE CASCADE,
  number_id     uuid NOT NULL REFERENCES whatsapp_numbers(id),
  media_id      text NOT NULL CHECK (length(media_id) BETWEEN 1 AND 200),
  mime          text NOT NULL DEFAULT '',
  file_name     text NOT NULL DEFAULT '',
  size_bytes    bigint,
  sha256        text NOT NULL DEFAULT '',
  state         text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'stored', 'failed')),
  attempts      int NOT NULL DEFAULT 0,
  next_at       timestamptz NOT NULL,
  last_error    text NOT NULL DEFAULT '',
  attachment_id uuid REFERENCES lead_attachments(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  stored_at     timestamptz
);
CREATE INDEX IF NOT EXISTS whatsapp_media_due ON whatsapp_media (next_at) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS whatsapp_media_attachment ON whatsapp_media (attachment_id) WHERE attachment_id IS NOT NULL;

-- 6. every ad a lead wrote from, exactly as Meta sent it (the first one also sets the lead's own attribution, once)
CREATE TABLE IF NOT EXISTS lead_touches (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id          uuid NOT NULL REFERENCES leads(id),
  external_id      text NOT NULL UNIQUE,                  -- the message's wamid
  number_id        uuid REFERENCES whatsapp_numbers(id),
  is_first         boolean NOT NULL DEFAULT false,
  platform         text NOT NULL DEFAULT 'meta' CHECK (platform IN ('facebook', 'instagram', 'meta')),
  source_type      text, source_id text, source_url text, headline text, body text, media_type text, ctwa_clid text,
  meta_ad_id       text, meta_adset_id text, meta_campaign_id text,
  campaign_id      uuid REFERENCES lead_campaigns(id),    -- our campaign it matched; NULL = no match (never made up)
  at               timestamptz NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lead_touches_lead ON lead_touches (lead_id, at);

-- 7. where the client wrote (lead_source) is not where we got him from (acquisition_source). NULL = a lead from before / other ways in
ALTER TABLE leads ADD COLUMN IF NOT EXISTS lead_source text;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS acquisition_source text;
DO $$ BEGIN
  ALTER TABLE leads ADD CONSTRAINT leads_lead_source CHECK (lead_source IS NULL OR lead_source IN ('whatsapp'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE leads ADD CONSTRAINT leads_acquisition_source CHECK (acquisition_source IS NULL OR acquisition_source IN ('facebook', 'instagram', 'meta', 'whatsapp_organic'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS leads_lead_source ON leads (lead_source, acquisition_source) WHERE lead_source IS NOT NULL;

-- (a database without 092 / 091 — older releases the test suite rebuilds — has nothing to widen)
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'attribution_source') THEN
    ALTER TABLE leads DROP CONSTRAINT IF EXISTS leads_attribution_source;
    ALTER TABLE leads ADD CONSTRAINT leads_attribution_source
      CHECK (attribution_source IS NULL OR attribution_source IN ('meta_webhook', 'meta_sync', 'manual', 'whatsapp_referral'));
  END IF;
END $$;

-- 8. voice notes, videos and larger documents: the file registry's own limit (20 MB) is the limit
ALTER TABLE lead_attachments DROP CONSTRAINT IF EXISTS lead_attachments_size_bytes_check;
ALTER TABLE lead_attachments ADD CONSTRAINT lead_attachments_size_bytes_check CHECK (size_bytes BETWEEN 1 AND 20971520);
DO $$ BEGIN
  IF to_regclass('public.file_objects') IS NOT NULL THEN
    ALTER TABLE file_objects DROP CONSTRAINT IF EXISTS file_objects_mime_check;
    ALTER TABLE file_objects ADD CONSTRAINT file_objects_mime_check CHECK (mime IN (
      'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf', 'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'application/vnd.ms-excel', 'application/vnd.ms-powerpoint', 'text/plain',
      'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/amr', 'video/mp4', 'video/3gpp'));
  END IF;
END $$;
