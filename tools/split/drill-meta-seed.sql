-- SYNTHETIC Meta rows for the production-equivalent split drill (2026-12-14), on the drill SOURCE branch only (a Neon
-- test branch, never production). One row chain through all 15 tables of 122–124, attached to the source's first
-- marketing company. Every Meta id is made up (9xxxxxxxx), no token, no secret: nothing here reaches or names a real
-- Meta account. Idempotent (fixed ids, ON CONFLICT DO NOTHING).
DO $$
DECLARE
  co uuid := (SELECT id FROM marketing_companies ORDER BY created_at, id LIMIT 1);
  co2 uuid := (SELECT id FROM marketing_companies ORDER BY created_at DESC, id DESC LIMIT 1);
  prj uuid := (SELECT id FROM commission_projects ORDER BY created_at, id LIMIT 1);
  lc uuid := (SELECT id FROM lead_campaigns ORDER BY created_at, id LIMIT 1);
BEGIN
  IF co IS NULL THEN RAISE EXCEPTION 'no marketing company on the drill source'; END IF;
  INSERT INTO meta_connections (id, company_id, status) VALUES ('d0000000-0000-4000-8000-000000000001', co, 'disconnected') ON CONFLICT DO NOTHING;
  INSERT INTO meta_oauth_states (nonce_hash, company_id, expires_at)
    VALUES (repeat('d1', 32), co, now() - interval '1 day') ON CONFLICT DO NOTHING;
  INSERT INTO meta_businesses (id, company_id, connection_id, business_id, name, access)
    VALUES ('d0000000-0000-4000-8000-000000000002', co, 'd0000000-0000-4000-8000-000000000001', '900000001', 'Drill business', 'OWNED') ON CONFLICT DO NOTHING;
  INSERT INTO meta_assets (id, company_id, connection_id, kind, external_id, name, access, currency) VALUES
    ('d0000000-0000-4000-8000-000000000003', co, 'd0000000-0000-4000-8000-000000000001', 'ad_account', '900000002', 'Drill ad account', 'OWNED', 'EGP'),
    ('d0000000-0000-4000-8000-000000000004', co, 'd0000000-0000-4000-8000-000000000001', 'page', '900000003', 'Drill page', 'OWNED', NULL)
    ON CONFLICT DO NOTHING;
  IF prj IS NOT NULL THEN
    INSERT INTO meta_project_assets (id, company_id, project_id, asset_id)
      VALUES ('d0000000-0000-4000-8000-000000000005', co, prj, 'd0000000-0000-4000-8000-000000000004') ON CONFLICT DO NOTHING;
  END IF;
  INSERT INTO meta_ad_campaigns (id, company_id, ad_account_id, project_id, lead_campaign_id, meta_campaign_id, origin, lifecycle, name, daily_budget)
    VALUES ('d0000000-0000-4000-8000-000000000006', co, 'd0000000-0000-4000-8000-000000000003', prj, lc, '900000004', 'imported', 'PAUSED', 'Drill campaign', 50000)
    ON CONFLICT DO NOTHING;
  INSERT INTO meta_ad_sets (id, company_id, campaign_id, meta_adset_id, name)
    VALUES ('d0000000-0000-4000-8000-000000000007', co, 'd0000000-0000-4000-8000-000000000006', '900000005', 'Drill ad set') ON CONFLICT DO NOTHING;
  INSERT INTO meta_ad_creatives (id, company_id, ad_account_id, page_id, meta_creative_id, name)
    VALUES ('d0000000-0000-4000-8000-000000000008', co, 'd0000000-0000-4000-8000-000000000003', 'd0000000-0000-4000-8000-000000000004', '900000006', 'Drill creative')
    ON CONFLICT DO NOTHING;
  INSERT INTO meta_ads (id, company_id, ad_set_id, creative_id, meta_ad_id, name)
    VALUES ('d0000000-0000-4000-8000-000000000009', co, 'd0000000-0000-4000-8000-000000000007', 'd0000000-0000-4000-8000-000000000008', '900000007', 'Drill ad')
    ON CONFLICT DO NOTHING;
  INSERT INTO meta_agency_insights_daily (company_id, level, meta_object_id, meta_campaign_id, day, fetched_at, impressions, clicks, spend, leads, currency)
    SELECT co, 'campaign', '900000004', '900000004', d::date, now(), 1000, 20, 150.5, 3, 'EGP'
    FROM generate_series(date '2026-12-01', date '2026-12-07', interval '1 day') d ON CONFLICT DO NOTHING;
  INSERT INTO meta_sync_jobs (company_id, kind, status) SELECT co, 'leads', 'succeeded'
    WHERE NOT EXISTS (SELECT 1 FROM meta_sync_jobs WHERE company_id = co AND kind = 'leads' AND status = 'succeeded');
  INSERT INTO meta_ownership_conflicts (kind, external_id, claimant_company_id, holder_company_id)
    SELECT 'ad_account_claim', '900000002', co2, co
    WHERE NOT EXISTS (SELECT 1 FROM meta_ownership_conflicts WHERE external_id = '900000002');
  INSERT INTO meta_brand_pages (page_id, name, brand) VALUES ('900000003', 'Drill page', 'Drill') ON CONFLICT DO NOTHING;
  INSERT INTO meta_company_portfolios (company_id, business_id) VALUES (co, '900000001') ON CONFLICT DO NOTHING;
  INSERT INTO meta_campaign_runs (company_id, campaign_id, started_at, start_basis, last_seen_running_at, stopped_at, stop_basis)
    SELECT co, 'd0000000-0000-4000-8000-000000000006', timestamptz '2026-12-01 08:00+02', 'observed', timestamptz '2026-12-07 20:00+02', timestamptz '2026-12-07 21:00+02', 'observed'
    WHERE NOT EXISTS (SELECT 1 FROM meta_campaign_runs WHERE campaign_id = 'd0000000-0000-4000-8000-000000000006');
END $$;
