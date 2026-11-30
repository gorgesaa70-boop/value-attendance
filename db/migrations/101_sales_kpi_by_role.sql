-- 101 — sales KPIs by role (approved by the owner in chat, 2026-11-30)
--
-- * «تحقيق التارجت» is no longer a fixed amount: it is the achievement of the monthly targets of the sales dashboard
--   (lead_targets: calls/actions, meetings, reservations, contracts, contract value) — a percent, target 100.
-- * A sales manager is measured on his team: team target = the sum of his team members' targets
--   (= the employee target × the team size).
-- * New KPI: «تحويل العملاء المؤهلين لفرص حقيقية».
-- * The sales manager set gets a new version with the approved weights (past months keep their snapshots; the old
--   version is retired, never edited). The sales employee set already has the approved weights and is not touched.
-- Idempotent, and a no-op on a database without the sales sets (tests, a fresh install).

DO $$
DECLARE prev kpi_sets%ROWTYPE; sid uuid;
BEGIN
  -- only where the company runs the sales sets (production): a test / fresh database is left as it is
  IF NOT EXISTS (SELECT 1 FROM kpi_sets WHERE active AND scope_type = 'position' AND position_key IN ('sales_manager', 'sales_employee')) THEN
    RETURN;
  END IF;

  INSERT INTO kpi_definitions (key, name_ar, name_en, measurement_type, higher_is_better, active) VALUES
    ('team_sales_target',        'تحقيق تارجت الفريق',                 'Team target achievement',                         'percent', true, true),
    ('team_deals_target',        'تعاقدات الفريق من التارجت',          'Team contracts vs target',                        'percent', true, true),
    ('qualified_to_opportunity', 'تحويل العملاء المؤهلين لفرص حقيقية',  'Qualified leads turned into real opportunities',  'percent', true, true)
  ON CONFLICT (key) DO NOTHING;

  -- the same KPI, now measured as the percent of the month's targets (its targets were already 100 = 100 %)
  UPDATE kpi_definitions SET measurement_type = 'percent', name_en = 'Monthly target achievement'
   WHERE key = 'sales_target' AND measurement_type <> 'percent';

  -- the calculators the owner approved for these KPIs (marketing.ts KPI_CALCULATORS)
  UPDATE kpi_definitions d SET calc_source = c.src, calc_approved_at = now(),
         calc_approved_by = (SELECT id FROM employees WHERE role_key = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1)
    FROM (VALUES ('sales_target', 'sales_target_achievement'), ('team_sales_target', 'team_sales_target_achievement'),
                 ('team_deals_target', 'team_deals_target'), ('qualified_to_opportunity', 'qualified_to_opportunity')) AS c(key, src)
   WHERE d.key = c.key AND d.calc_source IS DISTINCT FROM c.src;

  SELECT * INTO prev FROM kpi_sets WHERE active AND scope_type = 'position' AND position_key = 'sales_manager' FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  -- already on the approved distribution: nothing to do
  IF EXISTS (SELECT 1 FROM kpi_set_items i JOIN kpi_definitions d ON d.id = i.kpi_id
              WHERE i.set_id = prev.id AND d.key = 'qualified_to_opportunity') THEN RETURN; END IF;

  UPDATE kpi_sets SET active = false, retired_at = now() WHERE id = prev.id;
  INSERT INTO kpi_sets (name, scope_type, position_key, version, created_by)
       VALUES (prev.name, 'position', 'sales_manager', prev.version + 1, prev.created_by) RETURNING id INTO sid;

  -- weight, and target: the old version's target where the KPI was there already, else the approved one
  INSERT INTO kpi_set_items (set_id, kpi_id, weight, target)
  SELECT sid, d.id, w.weight, COALESCE(w.target, old.target, 100)
    FROM (VALUES ('attendance_commit', 5, 100), ('punctuality', 5, 95), ('team_deals_target', 20, 100), ('offers', 5, NULL),
                 ('qualified_leads', 5, NULL), ('qualified_to_opportunity', 5, 100), ('team_sales_target', 25, 100),
                 ('manager_rating', 5, 9), ('follow_up_quality', 10, 9), ('meetings', 5, NULL), ('follow_ups', 3, NULL),
                 ('calls', 2, NULL), ('viewings', 5, NULL)) AS w(key, weight, target)
    JOIN kpi_definitions d ON d.key = w.key
    LEFT JOIN kpi_set_items old ON old.set_id = prev.id AND old.kpi_id = d.id;

  INSERT INTO audit_log (actor_id, action, entity, entity_id, before, after)
  VALUES (NULL, 'kpi.set_new_version', 'kpi_set', sid, jsonb_build_object('previous', prev.id),
          jsonb_build_object('migration', '101_sales_kpi_by_role', 'approved', 'owner in chat 2026-11-30'));
END $$;
