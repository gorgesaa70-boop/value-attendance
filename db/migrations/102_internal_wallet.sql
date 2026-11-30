-- 102 — المحفظة الداخلية (Internal Wallet): a personal ledger of small debts between coworkers (food, coffee, a personal
-- loan, a shared bill) and their repayments.
--
-- It is NOT the company's accounting, treasury, payroll or a real-money wallet: nothing here touches cashboxes, payouts,
-- salaries or any finance table, and no balance is stored anywhere — every figure is computed from the confirmed
-- records below (transactions minus confirmed repayments). Rows reference employees only.
--
-- Integrity is enforced here as well as in the API:
--   * a debt becomes an obligation only when BOTH sides confirmed it (creditor_confirmed_at + debtor_confirmed_at);
--   * the allowed status moves (pending → active / rejected / cancelled, active → settled / cancelled) and a closed
--     record is frozen;
--   * confirmed (+ still pending) repayments never exceed the debt; a debt with confirmed repayments is never cancelled;
--   * a shared bill's allocations add up exactly to its total, one obligation per participant;
--   * the event history and the attachments are append-only.
-- Additive only (new tables, functions, triggers); rollback: db/proposed/102_rollback.sql.

CREATE TABLE IF NOT EXISTS wallet_shared_expenses (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  creator_id         uuid NOT NULL REFERENCES employees(id),
  payer_id           uuid NOT NULL REFERENCES employees(id),
  total_amount       numeric(12,2) NOT NULL CHECK (total_amount > 0 AND total_amount <= 1000000),
  currency           text NOT NULL DEFAULT 'EGP' CHECK (currency = 'EGP'),
  category           text NOT NULL CHECK (category IN ('food', 'drinks', 'personal_loan', 'shared_purchase', 'transport', 'other')),
  description        text NOT NULL DEFAULT '' CHECK (length(description) <= 1000),
  split_mode         text NOT NULL CHECK (split_mode IN ('equal', 'custom')),
  expense_date       date NOT NULL,
  status             text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'rejected', 'cancelled')),
  payer_confirmed_at timestamptz,
  rejected_at        timestamptz,
  rejected_by        uuid REFERENCES employees(id),
  rejection_reason   text,
  cancelled_at       timestamptz,
  cancelled_by       uuid REFERENCES employees(id),
  cancel_reason      text,
  client_ref         uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT wallet_shared_client_ref UNIQUE (creator_id, client_ref),
  CONSTRAINT wallet_shared_rejected CHECK (status <> 'rejected' OR (rejected_at IS NOT NULL AND length(trim(COALESCE(rejection_reason, ''))) >= 3)),
  CONSTRAINT wallet_shared_cancelled CHECK (status <> 'cancelled' OR (cancelled_at IS NOT NULL AND length(trim(COALESCE(cancel_reason, ''))) >= 3))
);
CREATE INDEX IF NOT EXISTS wallet_shared_creator ON wallet_shared_expenses (creator_id, created_at DESC);
CREATE INDEX IF NOT EXISTS wallet_shared_payer ON wallet_shared_expenses (payer_id, created_at DESC);

CREATE TABLE IF NOT EXISTS wallet_transactions (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind                  text NOT NULL CHECK (kind IN ('loan_request', 'debt_record', 'shared_expense')),
  category              text NOT NULL CHECK (category IN ('food', 'drinks', 'personal_loan', 'shared_purchase', 'transport', 'other')),
  creator_id            uuid NOT NULL REFERENCES employees(id),
  creditor_id           uuid NOT NULL REFERENCES employees(id),
  debtor_id             uuid NOT NULL REFERENCES employees(id),
  original_amount       numeric(12,2) NOT NULL CHECK (original_amount > 0 AND original_amount <= 1000000),
  amount                numeric(12,2) NOT NULL CHECK (amount > 0),
  currency              text NOT NULL DEFAULT 'EGP' CHECK (currency = 'EGP'),
  description           text NOT NULL DEFAULT '' CHECK (length(description) <= 1000),
  expense_date          date NOT NULL,
  due_date              date,
  status                text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'settled', 'rejected', 'cancelled')),
  creditor_confirmed_at timestamptz,
  debtor_confirmed_at   timestamptz,
  accepted_at           timestamptz,
  accepted_by           uuid REFERENCES employees(id),
  rejected_at           timestamptz,
  rejected_by           uuid REFERENCES employees(id),
  rejection_reason      text,
  settled_at            timestamptz,
  settled_by            uuid REFERENCES employees(id),
  settlement_note       text,
  cancelled_at          timestamptz,
  cancelled_by          uuid REFERENCES employees(id),
  cancel_reason         text,
  shared_expense_id     uuid REFERENCES wallet_shared_expenses(id),
  remind_creditor       boolean NOT NULL DEFAULT true,
  client_ref            uuid,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT wallet_tx_parties CHECK (creditor_id <> debtor_id),
  CONSTRAINT wallet_tx_amount CHECK (amount <= original_amount),
  CONSTRAINT wallet_tx_shared CHECK ((kind = 'shared_expense') = (shared_expense_id IS NOT NULL)),
  CONSTRAINT wallet_tx_creator CHECK (kind = 'shared_expense' OR creator_id IN (creditor_id, debtor_id)),
  CONSTRAINT wallet_tx_due CHECK (due_date IS NULL OR due_date >= expense_date),
  CONSTRAINT wallet_tx_active CHECK (status NOT IN ('active', 'settled')
    OR (creditor_confirmed_at IS NOT NULL AND debtor_confirmed_at IS NOT NULL AND accepted_at IS NOT NULL AND accepted_by IS NOT NULL)),
  CONSTRAINT wallet_tx_settled CHECK (status <> 'settled' OR settled_at IS NOT NULL),
  CONSTRAINT wallet_tx_rejected CHECK (status <> 'rejected' OR (rejected_at IS NOT NULL AND rejected_by IS NOT NULL)),
  CONSTRAINT wallet_tx_cancelled CHECK (status <> 'cancelled'
    OR (cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL AND length(trim(COALESCE(cancel_reason, ''))) >= 3)),
  CONSTRAINT wallet_tx_client_ref UNIQUE (creator_id, client_ref),
  -- one obligation per participant of a shared bill
  CONSTRAINT wallet_tx_shared_once UNIQUE (shared_expense_id, debtor_id)
);
CREATE INDEX IF NOT EXISTS wallet_tx_creditor ON wallet_transactions (creditor_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS wallet_tx_debtor ON wallet_transactions (debtor_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS wallet_tx_due ON wallet_transactions (due_date) WHERE status = 'active' AND due_date IS NOT NULL;

CREATE TABLE IF NOT EXISTS wallet_shared_expense_participants (
  shared_expense_id   uuid NOT NULL REFERENCES wallet_shared_expenses(id),
  employee_id         uuid NOT NULL REFERENCES employees(id),
  allocated_amount    numeric(12,2) NOT NULL CHECK (allocated_amount >= 0),
  confirmation_status text NOT NULL DEFAULT 'pending' CHECK (confirmation_status IN ('pending', 'confirmed', 'rejected', 'cancelled')),
  confirmed_at        timestamptz,
  rejected_at         timestamptz,
  rejection_reason    text,
  transaction_id      uuid UNIQUE REFERENCES wallet_transactions(id),
  PRIMARY KEY (shared_expense_id, employee_id)
);
CREATE INDEX IF NOT EXISTS wallet_shared_participant ON wallet_shared_expense_participants (employee_id);

CREATE TABLE IF NOT EXISTS wallet_repayments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id   uuid NOT NULL REFERENCES wallet_transactions(id),
  debtor_id        uuid NOT NULL REFERENCES employees(id),
  creditor_id      uuid NOT NULL REFERENCES employees(id),
  amount           numeric(12,2) NOT NULL CHECK (amount > 0),
  currency         text NOT NULL DEFAULT 'EGP' CHECK (currency = 'EGP'),
  description      text NOT NULL DEFAULT '' CHECK (length(description) <= 1000),
  paid_on          date NOT NULL,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'rejected', 'cancelled')),
  recorded_by      uuid NOT NULL REFERENCES employees(id),
  initiated_at     timestamptz NOT NULL DEFAULT now(),
  confirmed_at     timestamptz,
  confirmed_by     uuid REFERENCES employees(id),
  rejected_at      timestamptz,
  rejected_by      uuid REFERENCES employees(id),
  rejection_reason text,
  cancelled_at     timestamptz,
  cancel_reason    text,
  client_ref       uuid,
  CONSTRAINT wallet_rp_client_ref UNIQUE (recorded_by, client_ref),
  CONSTRAINT wallet_rp_recorder CHECK (recorded_by IN (debtor_id, creditor_id)),
  CONSTRAINT wallet_rp_confirmed CHECK (status <> 'confirmed' OR (confirmed_at IS NOT NULL AND confirmed_by = creditor_id)),
  CONSTRAINT wallet_rp_rejected CHECK (status <> 'rejected'
    OR (rejected_at IS NOT NULL AND rejected_by = creditor_id AND length(trim(COALESCE(rejection_reason, ''))) >= 3)),
  CONSTRAINT wallet_rp_cancelled CHECK (status <> 'cancelled' OR cancelled_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS wallet_rp_tx ON wallet_repayments (transaction_id, status);
CREATE INDEX IF NOT EXISTS wallet_rp_creditor_pending ON wallet_repayments (creditor_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS wallet_transaction_events (
  id                bigserial PRIMARY KEY,
  transaction_id    uuid REFERENCES wallet_transactions(id),
  shared_expense_id uuid REFERENCES wallet_shared_expenses(id),
  repayment_id      uuid REFERENCES wallet_repayments(id),
  actor_id          uuid REFERENCES employees(id),
  event_type        text NOT NULL CHECK (event_type IN ('created', 'confirmed', 'accepted', 'rejected', 'cancelled',
                      'repayment_initiated', 'repayment_recorded', 'repayment_confirmed', 'repayment_rejected', 'repayment_cancelled',
                      'settled', 'waived', 'amount_corrected', 'due_date_changed', 'comment', 'attachment_added',
                      'payer_confirmed', 'participant_confirmed', 'participant_rejected')),
  details           jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT wallet_event_subject CHECK (transaction_id IS NOT NULL OR shared_expense_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS wallet_event_tx ON wallet_transaction_events (transaction_id, id);
CREATE INDEX IF NOT EXISTS wallet_event_shared ON wallet_transaction_events (shared_expense_id, id);

-- receipts: the bytes live in their own table (no listing ever reads them); a row points at exactly one record
CREATE TABLE IF NOT EXISTS wallet_attachments (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id    uuid REFERENCES wallet_transactions(id),
  repayment_id      uuid REFERENCES wallet_repayments(id),
  shared_expense_id uuid REFERENCES wallet_shared_expenses(id),
  uploaded_by       uuid NOT NULL REFERENCES employees(id),
  file_name         text NOT NULL DEFAULT 'receipt' CHECK (length(file_name) BETWEEN 1 AND 200),
  mime              text NOT NULL CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp', 'application/pdf')),
  size_bytes        integer NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 5242880),
  content           bytea NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT wallet_attachment_subject CHECK (num_nonnulls(transaction_id, repayment_id, shared_expense_id) = 1)
);
CREATE INDEX IF NOT EXISTS wallet_attachment_tx ON wallet_attachments (transaction_id) WHERE transaction_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS wallet_attachment_rp ON wallet_attachments (repayment_id) WHERE repayment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS wallet_attachment_shared ON wallet_attachments (shared_expense_id) WHERE shared_expense_id IS NOT NULL;

-- ------------------------------------------------------------------ append-only history and receipts
CREATE OR REPLACE FUNCTION wallet_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'سجل المحفظة مينفعش يتعدّل أو يتمسح' USING ERRCODE = '42501';
END $$;
DROP TRIGGER IF EXISTS wallet_events_append_only ON wallet_transaction_events;
CREATE TRIGGER wallet_events_append_only BEFORE UPDATE OR DELETE ON wallet_transaction_events
  FOR EACH ROW EXECUTE FUNCTION wallet_append_only();
DROP TRIGGER IF EXISTS wallet_events_no_truncate ON wallet_transaction_events;
CREATE TRIGGER wallet_events_no_truncate BEFORE TRUNCATE ON wallet_transaction_events
  FOR EACH STATEMENT EXECUTE FUNCTION wallet_append_only();
DROP TRIGGER IF EXISTS wallet_attachments_append_only ON wallet_attachments;
CREATE TRIGGER wallet_attachments_append_only BEFORE UPDATE OR DELETE ON wallet_attachments
  FOR EACH ROW EXECUTE FUNCTION wallet_append_only();

-- ------------------------------------------------------------------ the debt's status moves
CREATE OR REPLACE FUNCTION wallet_transactions_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE used numeric;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'سجل المحفظة مينفعش يتمسح' USING ERRCODE = '42501';
  END IF;
  IF NEW.kind <> OLD.kind OR NEW.creator_id <> OLD.creator_id OR NEW.creditor_id <> OLD.creditor_id
     OR NEW.debtor_id <> OLD.debtor_id OR NEW.original_amount <> OLD.original_amount OR NEW.created_at <> OLD.created_at
     OR NEW.shared_expense_id IS DISTINCT FROM OLD.shared_expense_id OR NEW.client_ref IS DISTINCT FROM OLD.client_ref THEN
    RAISE EXCEPTION 'أطراف المديونية ومبلغها الأصلي مينفعش يتغيروا' USING ERRCODE = '42501';
  END IF;
  IF OLD.status IN ('settled', 'rejected', 'cancelled') THEN
    RAISE EXCEPTION 'المديونية دي اتقفلت — مينفعش تتعدّل' USING ERRCODE = '42501';
  END IF;
  IF NOT ((OLD.status = 'pending' AND NEW.status IN ('pending', 'active', 'rejected', 'cancelled'))
       OR (OLD.status = 'active' AND NEW.status IN ('active', 'settled', 'cancelled'))) THEN
    RAISE EXCEPTION 'انتقال حالة غير مسموح (% → %)', OLD.status, NEW.status USING ERRCODE = '42501';
  END IF;
  IF NEW.amount <> OLD.amount AND OLD.status <> 'active' THEN
    RAISE EXCEPTION 'المبلغ يتعدّل بس في مديونية شغالة' USING ERRCODE = '42501';
  END IF;
  SELECT COALESCE(sum(amount), 0) INTO used FROM wallet_repayments
   WHERE transaction_id = NEW.id AND status IN ('pending', 'confirmed');
  IF NEW.amount < used AND NEW.status = 'active' THEN
    RAISE EXCEPTION 'المبلغ أقل من اللي اتسدد أو مستني تأكيد' USING ERRCODE = '42501';
  END IF;
  IF NEW.status = 'cancelled' AND EXISTS (SELECT 1 FROM wallet_repayments WHERE transaction_id = NEW.id AND status = 'confirmed') THEN
    RAISE EXCEPTION 'عليها سداد متأكد — مينفعش تتلغي، اعمل تسوية للباقي' USING ERRCODE = '42501';
  END IF;
  IF NEW.status = 'settled' AND OLD.status <> 'settled' AND NEW.settlement_note IS NULL
     AND (SELECT COALESCE(sum(amount), 0) FROM wallet_repayments WHERE transaction_id = NEW.id AND status = 'confirmed') < NEW.amount THEN
    RAISE EXCEPTION 'المديونية لسه عليها باقي' USING ERRCODE = '42501';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS wallet_transactions_guard ON wallet_transactions;
CREATE TRIGGER wallet_transactions_guard BEFORE UPDATE OR DELETE ON wallet_transactions
  FOR EACH ROW EXECUTE FUNCTION wallet_transactions_guard();

-- ------------------------------------------------------------------ repayments: never more than the debt
CREATE OR REPLACE FUNCTION wallet_repayments_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t wallet_transactions%ROWTYPE; used numeric;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'سجل السداد مينفعش يتمسح' USING ERRCODE = '42501';
  END IF;
  -- the debt row is locked: two repayments of the same debt are checked one after the other
  SELECT * INTO t FROM wallet_transactions WHERE id = NEW.transaction_id FOR UPDATE;
  IF NEW.debtor_id <> t.debtor_id OR NEW.creditor_id <> t.creditor_id THEN
    RAISE EXCEPTION 'السداد لازم يكون بين نفس أطراف المديونية' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.transaction_id <> OLD.transaction_id OR NEW.amount <> OLD.amount OR NEW.recorded_by <> OLD.recorded_by
       OR NEW.initiated_at <> OLD.initiated_at OR NEW.paid_on <> OLD.paid_on THEN
      RAISE EXCEPTION 'بيانات السداد مينفعش تتغير' USING ERRCODE = '42501';
    END IF;
    IF OLD.status <> 'pending' THEN
      RAISE EXCEPTION 'السداد ده اتقفل — مينفعش يتعدّل' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF NEW.status IN ('pending', 'confirmed') THEN
    IF t.status <> 'active' THEN
      RAISE EXCEPTION 'المديونية مش شغالة — مينفعش سداد عليها' USING ERRCODE = '42501';
    END IF;
    SELECT COALESCE(sum(amount), 0) INTO used FROM wallet_repayments
     WHERE transaction_id = NEW.transaction_id AND status IN ('pending', 'confirmed') AND id <> NEW.id;
    IF used + NEW.amount > t.amount THEN
      RAISE EXCEPTION 'السداد أكبر من الباقي على المديونية' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS wallet_repayments_guard ON wallet_repayments;
CREATE TRIGGER wallet_repayments_guard BEFORE INSERT OR UPDATE OR DELETE ON wallet_repayments
  FOR EACH ROW EXECUTE FUNCTION wallet_repayments_guard();

-- ------------------------------------------------------------------ a shared bill adds up exactly (checked at COMMIT)
CREATE OR REPLACE FUNCTION wallet_shared_sum_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE total numeric; got numeric;
BEGIN
  SELECT total_amount INTO total FROM wallet_shared_expenses WHERE id = NEW.shared_expense_id;
  SELECT COALESCE(sum(allocated_amount), 0) INTO got FROM wallet_shared_expense_participants WHERE shared_expense_id = NEW.shared_expense_id;
  IF got <> total THEN
    RAISE EXCEPTION 'مجموع الأنصبة (%) لازم يساوي إجمالي الفاتورة (%)', got, total USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS wallet_shared_sum_check ON wallet_shared_expense_participants;
CREATE CONSTRAINT TRIGGER wallet_shared_sum_check AFTER INSERT OR UPDATE ON wallet_shared_expense_participants
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION wallet_shared_sum_check();

CREATE OR REPLACE FUNCTION wallet_participants_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'المشاركين في الفاتورة مينفعش يتمسحوا' USING ERRCODE = '42501';
  END IF;
  IF NEW.shared_expense_id <> OLD.shared_expense_id OR NEW.employee_id <> OLD.employee_id
     OR NEW.allocated_amount <> OLD.allocated_amount OR NEW.transaction_id IS DISTINCT FROM OLD.transaction_id THEN
    RAISE EXCEPTION 'نصيب المشارك مينفعش يتغير' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS wallet_participants_guard ON wallet_shared_expense_participants;
CREATE TRIGGER wallet_participants_guard BEFORE UPDATE OR DELETE ON wallet_shared_expense_participants
  FOR EACH ROW EXECUTE FUNCTION wallet_participants_guard();
