-- Owner 2026-12-15: a campaign runs on more than one channel (فيسبوك + إنستجرام + تيك توك …).
-- channel_ids: every channel of the campaign, in the order chosen; channel_id stays the first one (what a lead from the
-- campaign takes by default, and what every older reader uses). Empty = the single channel_id.
ALTER TABLE lead_campaigns ADD COLUMN IF NOT EXISTS channel_ids uuid[] NOT NULL DEFAULT '{}';
