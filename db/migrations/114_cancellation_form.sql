-- 114 — owner request 2026-12-10: a third project form, «استمارة إلغاء حجز» (إيصال استلام مبلغ نقدي وإقرار بإلغاء حجز ومخالصة
-- نهائية), next to the booking and contract forms. Every project gets it as a default template (created the first time its
-- templates or a unit's documents are opened, like the other two); a unit's cancellation form is made once its
-- cancellation is requested or done.
-- Only widens the two kind checks of 107; no row is changed. A database without 107 (no project forms) is left as it
-- is. Safe to re-run. PostgreSQL 16 and 18.
-- Rollback (only while no cancellation template / document exists):
--   ALTER TABLE project_form_templates DROP CONSTRAINT project_form_templates_kind,
--     ADD CONSTRAINT project_form_templates_kind CHECK (kind IN ('booking', 'contract'));
--   ALTER TABLE project_form_documents DROP CONSTRAINT project_form_documents_kind,
--     ADD CONSTRAINT project_form_documents_kind CHECK (kind IN ('booking', 'contract'));

DO $$
BEGIN
  IF to_regclass('public.project_form_templates') IS NOT NULL THEN
    ALTER TABLE project_form_templates DROP CONSTRAINT IF EXISTS project_form_templates_kind,
      ADD CONSTRAINT project_form_templates_kind CHECK (kind IN ('booking', 'contract', 'cancellation'));
  END IF;
  IF to_regclass('public.project_form_documents') IS NOT NULL THEN
    ALTER TABLE project_form_documents DROP CONSTRAINT IF EXISTS project_form_documents_kind,
      ADD CONSTRAINT project_form_documents_kind CHECK (kind IN ('booking', 'contract', 'cancellation'));
  END IF;
END $$;
