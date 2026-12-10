-- 113 — owner request 2026-12-10: «مسؤول إداري» edits the project form templates (قوالب الاستمارات), not only the owner /
-- the general manager. 107 gave the role view only; this adds editing the template and approving its version (an edit
-- that is never approved does not reach the forms generated from it). Archiving a template stays with the owner / manager.
-- Additive only: two role_permissions rows for the stable role key `admin_officer` (no role → nothing inserted).
-- An employee's own exceptions (employee_permissions) still apply. Safe to re-run. PostgreSQL 16 and 18.
-- Rollback:
--   DELETE FROM role_permissions WHERE role_key = 'admin_officer'
--     AND perm_key IN ('forms.templates.edit', 'forms.templates.versions');

INSERT INTO role_permissions (role_key, perm_key)
SELECT r.key, p.key
  FROM roles r
  JOIN permissions p ON p.key IN ('forms.templates.edit', 'forms.templates.versions')
 WHERE r.key = 'admin_officer'
ON CONFLICT DO NOTHING;
