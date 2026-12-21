-- PROPOSED (audit 2026-12-11, finding F-13) — NOT applied by any deploy. Needs the owner's approval, then a copy into
-- db/migrations. Additive: one function and two triggers; no table, column or row is changed.
--
-- 029's cash_doc_guard freezes only amount / cashbox / date / author / number. A posted (or reversed / rejected)
-- receipt or expense could still have its accounting meaning changed in place — its kind, payment method, the sale /
-- unit / project / owner draw / marketing company it belongs to — which moves money between profit, trust, client
-- funds and owner draws without any trace. From this migration on, once a document leaves its waiting state, only the
-- columns the application legitimately writes afterwards may change, and its status only moves forward:
--   receipts: posted → reversed
--   expenses: pending_approval / awaiting_otp → posted / rejected ; posted → reversed
-- A correction is, as always, a reversal plus a new document.
CREATE FUNCTION cash_doc_meaning_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  -- what the API writes on a document after it is recorded (approval, review, reversal, attachment, classification,
  -- campaign / fee-month tagging in the same transaction as the insert)
  allowed text[] := ARRAY['status','approved_by','approved_at','reviewed_by','reviewed_at','reject_reason',
                          'reversed_by','reversed_at','reverse_reason','attachment','attachment_file_id',
                          'expense_group_id','expense_category_id','campaign_id','campaign_item','mk_period','updated_at'];
  o jsonb := to_jsonb(OLD);
  n jsonb := to_jsonb(NEW);
  k text;
BEGIN
  IF TG_OP <> 'UPDATE' THEN RETURN NEW; END IF;
  -- the status only moves forward
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'posted' AND NEW.status = 'reversed')
    OR (TG_TABLE_NAME = 'cash_expenses' AND OLD.status IN ('pending_approval','awaiting_otp') AND NEW.status IN ('posted','rejected'))
    OR (TG_TABLE_NAME = 'cash_expenses' AND OLD.status = 'awaiting_otp' AND NEW.status = 'pending_approval')) THEN
    RAISE EXCEPTION 'a cash document''s status cannot go from % to % (record a reversal instead)', OLD.status, NEW.status;
  END IF;
  -- a document still waiting may be corrected; one that is posted / reversed / rejected keeps its meaning
  IF OLD.status IN ('pending_approval','awaiting_otp') THEN RETURN NEW; END IF;
  FOR k IN SELECT jsonb_object_keys(o) LOOP
    IF k = ANY (allowed) THEN
      -- a tag may be set once (NULL → value, as the insert's own transaction does), never changed afterwards
      IF k IN ('campaign_id','campaign_item','mk_period') AND o->k <> 'null'::jsonb AND (n->k) IS DISTINCT FROM (o->k) THEN
        RAISE EXCEPTION 'cash document: % cannot be changed once set', k;
      END IF;
      CONTINUE;
    END IF;
    IF (n->k) IS DISTINCT FROM (o->k) THEN
      RAISE EXCEPTION 'cash document: % cannot be changed once posted (record a reversal instead)', k;
    END IF;
  END LOOP;
  RETURN NEW;
END $$;

CREATE TRIGGER cash_receipts_meaning_guard BEFORE UPDATE ON cash_receipts FOR EACH ROW EXECUTE FUNCTION cash_doc_meaning_guard();
CREATE TRIGGER cash_expenses_meaning_guard BEFORE UPDATE ON cash_expenses FOR EACH ROW EXECUTE FUNCTION cash_doc_meaning_guard();
