-- 100 — Role KPI templates and the monthly KPI closing (2026-11-29), on the approved-calculator architecture of 092.
-- PROPOSED: not in db/migrations, so no deploy applies it. Promote it only after validation on a copy and approval.
--
-- Built ON 092, never beside it: automatic values still come only from kpi_definitions.calc_source + the owner's
-- calc_approved_at, through the one calculator engine (modules/marketing.ts runAutoKpis), and kpi_results.source /
-- calculated_at / evidence (092) stay the one record of where a value came from. This migration adds NO result column,
-- NO calculator column and approves nothing.
--
--  • kpi_periods: a month is open until the owner or the administrative officer closes it. Closed = frozen: the
--    calculator skips it, no result is edited, no new snapshot row is added. Reopening (same two roles) needs a written
--    reason; every close / reopen is a row in kpi_period_events (append-only) and in the audit log.
--  • kpi_templates (+ items): DRAFT KPI lists per job position (Sales Employee, Sales Manager, HR, Accountant,
--    Administrative Officer, Manager). Nothing here is active: a template becomes a KPI set only when someone with
--    kpi.config applies it and gives every weight and target himself (the usual set rules: weights total 100, versioned,
--    past months untouched). Templates carry NO weights and NO targets — those are the owner's to set. Applying a
--    template never changes a KPI's activation (approved «preserve_inactive»).
--  • new KPI definitions the templates need, inserted INACTIVE, with no calculator mapped (calc_source NULL): each one
--    stays manual until the owner maps a calculator to it and approves it (092's flow). The ones actually created here
--    are listed in kpi_m100_owned_definitions, so the rollback can never remove a definition that existed before.
-- Existing data: no row is deleted or rewritten; existing definitions, sets, results, targets and weights are untouched.

CREATE TABLE IF NOT EXISTS kpi_periods (
  period        date PRIMARY KEY CHECK (extract(day FROM period) = 1),
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  closed_at     timestamptz,
  closed_by     uuid REFERENCES employees(id) ON DELETE SET NULL ON UPDATE CASCADE,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'closed' OR closed_at IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS kpi_period_events (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  period    date NOT NULL REFERENCES kpi_periods(period),
  action    text NOT NULL CHECK (action IN ('close', 'reopen')),
  by_id     uuid REFERENCES employees(id) ON DELETE SET NULL ON UPDATE CASCADE,
  -- who, kept as written: the history survives the employee row (by_id may become NULL, the name stays)
  by_name   text,
  at        timestamptz NOT NULL DEFAULT now(),
  reason    text,
  CHECK (action <> 'reopen' OR (reason IS NOT NULL AND length(btrim(reason)) BETWEEN 5 AND 500))
);
CREATE INDEX IF NOT EXISTS kpi_period_events_period ON kpi_period_events (period, at DESC);

ALTER TABLE kpi_period_events ADD COLUMN IF NOT EXISTS by_name text;

-- append-only. The one change allowed is the employee reference itself (ON DELETE SET NULL / ON UPDATE CASCADE from
-- employees): every other column, the snapshot name included, must stay exactly as written.
CREATE OR REPLACE FUNCTION kpi_period_events_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.id = OLD.id AND NEW.period = OLD.period AND NEW.action = OLD.action AND NEW.at = OLD.at
     AND NEW.reason IS NOT DISTINCT FROM OLD.reason AND NEW.by_name IS NOT DISTINCT FROM OLD.by_name THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'KPI period history cannot be changed' USING ERRCODE = '42501';
END $$;
DROP TRIGGER IF EXISTS kpi_period_events_immutable ON kpi_period_events;
CREATE TRIGGER kpi_period_events_immutable BEFORE UPDATE OR DELETE ON kpi_period_events
  FOR EACH ROW EXECUTE FUNCTION kpi_period_events_immutable();

-- a new event: the name is snapshotted, and the sequence must alternate (first a close; never close after close or
-- reopen after reopen) — a second, contradictory event can not be written even by a racing request
CREATE OR REPLACE FUNCTION kpi_period_events_append() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE closes int; reopens int;
BEGIN
  IF NEW.by_name IS NULL AND NEW.by_id IS NOT NULL THEN
    NEW.by_name := (SELECT full_name FROM employees WHERE id = NEW.by_id);
  END IF;
  SELECT count(*) FILTER (WHERE action = 'close'), count(*) FILTER (WHERE action = 'reopen') INTO closes, reopens
    FROM kpi_period_events WHERE period = NEW.period;
  IF (NEW.action = 'close' AND closes <> reopens) OR (NEW.action = 'reopen' AND closes <> reopens + 1) THEN
    RAISE EXCEPTION 'KPI period % is already %', NEW.period, CASE NEW.action WHEN 'close' THEN 'closed' ELSE 'open' END USING ERRCODE = '23505';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS kpi_period_events_append ON kpi_period_events;
CREATE TRIGGER kpi_period_events_append BEFORE INSERT ON kpi_period_events
  FOR EACH ROW EXECUTE FUNCTION kpi_period_events_append();

-- a closed month's results cannot be added, changed or removed, whoever writes (the API refuses first; this is the last
-- line). Row level: the owner-only data reset (TRUNCATE) keeps working.
CREATE OR REPLACE FUNCTION kpi_results_period_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM kpi_periods WHERE status = 'closed' AND period IN (
       CASE WHEN TG_OP <> 'INSERT' THEN OLD.period END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.period END)) THEN
    RAISE EXCEPTION 'This KPI month is closed — reopen it first' USING ERRCODE = '42501';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
DROP TRIGGER IF EXISTS kpi_results_period_frozen ON kpi_results;
CREATE TRIGGER kpi_results_period_frozen BEFORE INSERT OR UPDATE OR DELETE ON kpi_results
  FOR EACH ROW EXECUTE FUNCTION kpi_results_period_frozen();

CREATE TABLE IF NOT EXISTS kpi_templates (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role_key        text NOT NULL REFERENCES roles(key),
  name            text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 80),
  note            text NOT NULL DEFAULT '',
  created_at      timestamptz NOT NULL DEFAULT now(),
  applied_at      timestamptz,
  applied_by      uuid REFERENCES employees(id) ON DELETE SET NULL ON UPDATE CASCADE,
  applied_set_id  uuid REFERENCES kpi_sets(id),
  UNIQUE (role_key, name)
);
CREATE TABLE IF NOT EXISTS kpi_template_items (
  template_id  uuid NOT NULL REFERENCES kpi_templates(id),
  kpi_id       uuid NOT NULL REFERENCES kpi_definitions(id),
  sort         int  NOT NULL DEFAULT 100,
  -- the calculator this KPI could use once the owner maps and approves it (a suggestion only — nothing reads it to calculate)
  suggested_calc text,
  PRIMARY KEY (template_id, kpi_id)
);

-- who may close / reopen a month is decided in the API by role key (owner + admin_officer, approved 2026-11-29), not by
-- a permission row — so this migration adds no permission

-- which definitions THIS migration created (the rollback removes only these, never a definition that existed before)
CREATE TABLE IF NOT EXISTS kpi_m100_owned_definitions (
  kpi_id uuid PRIMARY KEY REFERENCES kpi_definitions(id) ON DELETE CASCADE
);

-- new definitions for the non-sales templates and the team view (inactive, manual until a calculator is approved);
-- a key that already exists is left exactly as it is and is not recorded as created here
WITH created AS (
INSERT INTO kpi_definitions (key, name_ar, name_en, measurement_type, higher_is_better, active) VALUES
  ('valid_closed_deals',     'الصفقات المغلقة الصحيحة',      'Valid closed deals',             'count',      true,  false),
  ('valid_sales_value',      'قيمة المبيعات الصحيحة',         'Valid sales value',              'amount_egp', true,  false),
  ('team_closed_deals',      'صفقات الفريق المغلقة',          'Team closed deals',              'count',      true,  false),
  ('team_sales_value',       'قيمة مبيعات الفريق',             'Team sales value',               'amount_egp', true,  false),
  ('tasks_on_time',          'إنجاز المهام في موعدها',        'Tasks completed on time',        'percent',    true,  false),
  ('hr_records_accuracy',    'دقة بيانات الموظفين',           'Employee records accuracy',      'percent',    true,  false),
  ('attendance_processing',  'دقة معالجة الحضور والإجازات',   'Attendance & leave processing',  'percent',    true,  false),
  ('requests_followup',      'متابعة طلبات الموظفين',         'Employee requests follow-up',    'score',      true,  false),
  ('payroll_accuracy',       'دقة المرتبات والعمليات المالية', 'Payroll & finance accuracy',     'percent',    true,  false),
  ('reporting_accuracy',     'دقة وانتظام التقارير',          'Reporting accuracy',             'score',      true,  false),
  ('procedure_compliance',   'الالتزام بالإجراءات المعتمدة',  'Procedure compliance',           'score',      true,  false),
  ('management_followup',    'المتابعة الإدارية',              'Management follow-up',           'score',      true,  false)
  ON CONFLICT (key) DO NOTHING
  RETURNING id)
INSERT INTO kpi_m100_owned_definitions (kpi_id) SELECT id FROM created ON CONFLICT DO NOTHING;

DO $$
DECLARE t uuid;
  tpl record;
BEGIN
  FOR tpl IN SELECT * FROM (VALUES
    ('sales_employee', 'موظف مبيعات', 'مؤشرات مقترحة لموظف المبيعات — الأوزان والمستهدفات يحددها المالك عند التطبيق.',
       ARRAY['attendance_commit','punctuality','calls','meetings','follow_ups','qualified_leads','viewings','offers','valid_closed_deals','valid_sales_value','follow_up_quality','manager_rating'],
       ARRAY[NULL,NULL,'lead_actions','meetings_set',NULL,'qualified_leads',NULL,NULL,'valid_closed_deals','valid_sales_value',NULL,NULL]),
    ('sales_manager', 'مدير مبيعات', 'صفقات وقيمة الفريق تُحسب من أعضاء الفريق بدون نشاط المدير الشخصي — الأوزان والمستهدفات يحددها المالك.',
       ARRAY['attendance_commit','punctuality','team_closed_deals','team_sales_value','meetings','qualified_leads','follow_up_quality','manager_rating'],
       ARRAY[NULL,NULL,'team_valid_closed_deals','team_valid_sales_value','meetings_set','qualified_leads',NULL,NULL]),
    ('hr_manager', 'الموارد البشرية', 'مقترح مؤشرات فقط — الأوزان والمستهدفات يحددها المالك.',
       ARRAY['attendance_commit','punctuality','hr_records_accuracy','attendance_processing','requests_followup','tasks_on_time','procedure_compliance','manager_rating'],
       ARRAY[NULL,NULL,NULL,NULL,NULL,'tasks_on_time',NULL,NULL]),
    ('accountant', 'المحاسب', 'مقترح مؤشرات فقط — الأوزان والمستهدفات يحددها المالك.',
       ARRAY['attendance_commit','punctuality','payroll_accuracy','reporting_accuracy','tasks_on_time','procedure_compliance','manager_rating'],
       ARRAY[NULL,NULL,NULL,NULL,'tasks_on_time',NULL,NULL]),
    ('admin_officer', 'المسؤول الإداري', 'الوظيفة تجمع الموارد البشرية والمحاسبة وتوزيع العملاء — مقترح مؤشرات فقط.',
       ARRAY['attendance_commit','punctuality','hr_records_accuracy','payroll_accuracy','attendance_processing','requests_followup','reporting_accuracy','tasks_on_time','procedure_compliance','manager_rating'],
       ARRAY[NULL,NULL,NULL,NULL,NULL,NULL,NULL,'tasks_on_time',NULL,NULL]),
    ('manager', 'المدير', 'مؤشرات إدارية عامة فقط؛ مؤشرات نتائج الشركة للمدير يحددها المالك.',
       ARRAY['management_followup','reporting_accuracy','tasks_on_time','procedure_compliance','manager_rating'],
       ARRAY[NULL,NULL,'tasks_on_time',NULL,NULL])
  ) v(role_key, name, note, keys, calcs) LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM roles WHERE key = tpl.role_key);
    INSERT INTO kpi_templates (role_key, name, note) VALUES (tpl.role_key, tpl.name, tpl.note)
      ON CONFLICT (role_key, name) DO NOTHING RETURNING id INTO t;
    CONTINUE WHEN t IS NULL;
    INSERT INTO kpi_template_items (template_id, kpi_id, sort, suggested_calc)
    SELECT t, d.id, x.n, tpl.calcs[x.n] FROM unnest(tpl.keys) WITH ORDINALITY AS x(k, n) JOIN kpi_definitions d ON d.key = x.k
      ON CONFLICT DO NOTHING;
  END LOOP;
END $$;
