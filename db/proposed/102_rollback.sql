-- Rollback of 102_internal_wallet.sql (the Internal Wallet / المحفظة الداخلية). NEVER run by tests or a deploy.
-- Refuses (changes nothing) once any wallet record exists: those are the employees' own records of who owes whom, and a
-- rollback would erase them. Export them first if the module must really be removed. Nothing outside 102 is touched.
BEGIN;
DO $$ BEGIN
  IF to_regclass('public.wallet_transactions') IS NOT NULL AND (
       EXISTS (SELECT 1 FROM wallet_transactions) OR EXISTS (SELECT 1 FROM wallet_shared_expenses)) THEN
    RAISE EXCEPTION '102 rollback refused: the internal wallet already holds records';
  END IF;
END $$;
DROP TRIGGER IF EXISTS wallet_participants_guard ON wallet_shared_expense_participants;
DROP TRIGGER IF EXISTS wallet_shared_sum_check ON wallet_shared_expense_participants;
DROP TRIGGER IF EXISTS wallet_repayments_guard ON wallet_repayments;
DROP TRIGGER IF EXISTS wallet_transactions_guard ON wallet_transactions;
DROP TRIGGER IF EXISTS wallet_attachments_append_only ON wallet_attachments;
DROP TRIGGER IF EXISTS wallet_events_no_truncate ON wallet_transaction_events;
DROP TRIGGER IF EXISTS wallet_events_append_only ON wallet_transaction_events;
DROP TABLE IF EXISTS wallet_attachments;
DROP TABLE IF EXISTS wallet_transaction_events;
DROP TABLE IF EXISTS wallet_repayments;
DROP TABLE IF EXISTS wallet_shared_expense_participants;
DROP TABLE IF EXISTS wallet_transactions;
DROP TABLE IF EXISTS wallet_shared_expenses;
DROP FUNCTION IF EXISTS wallet_participants_guard();
DROP FUNCTION IF EXISTS wallet_shared_sum_check();
DROP FUNCTION IF EXISTS wallet_repayments_guard();
DROP FUNCTION IF EXISTS wallet_transactions_guard();
DROP FUNCTION IF EXISTS wallet_append_only();
DELETE FROM schema_migrations WHERE name = '102_internal_wallet.sql';
COMMIT;
