-- Rollback of 137_cash_doc_immutability.sql. NEVER run by tests or a deploy. Removes only the two triggers and the
-- function 137 added; no data is touched (137 changed none).
BEGIN;
DROP TRIGGER IF EXISTS cash_receipts_meaning_guard ON cash_receipts;
DROP TRIGGER IF EXISTS cash_expenses_meaning_guard ON cash_expenses;
DROP FUNCTION IF EXISTS cash_doc_meaning_guard();
COMMIT;
