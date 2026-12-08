-- 111 — «حجز جديد»: under «إجمالي المقدم المتفق عليه» the reservation is either تقسيط (as before) or كاش, and a cash
-- reservation can carry a cash discount (a % of the unit's price or an amount).
-- With a cash discount the unit's price (ex_units.unit_price) is the price AFTER the discount — so every commission
-- (sales, sales manager, marketing company, office) and what is left to collect follow the discounted price — and the
-- price before it is kept in list_price.
-- Additive only: four nullable / defaulted columns. Existing rows are untouched (no type, no discount: as before).
-- Safe to re-run. PostgreSQL 16 and 18.
-- Rollback:
--   ALTER TABLE ex_units DROP COLUMN IF EXISTS planned_payment_type, DROP COLUMN IF EXISTS list_price,
--     DROP COLUMN IF EXISTS cash_discount_pct, DROP COLUMN IF EXISTS cash_discount_amount;

-- كاش / تقسيط as agreed on the reservation form (NULL: not said — the older reservations)
ALTER TABLE ex_units ADD COLUMN IF NOT EXISTS planned_payment_type text
  CHECK (planned_payment_type IS NULL OR planned_payment_type IN ('cash', 'installments'));
-- the unit's price before the cash discount (NULL: no discount — unit_price is the whole price)
ALTER TABLE ex_units ADD COLUMN IF NOT EXISTS list_price numeric(16,2) CHECK (list_price IS NULL OR list_price > 0);
-- the cash discount as given: a % of the price (then cash_discount_amount is its amount), or an amount
ALTER TABLE ex_units ADD COLUMN IF NOT EXISTS cash_discount_pct numeric(7,4)
  CHECK (cash_discount_pct IS NULL OR (cash_discount_pct >= 0 AND cash_discount_pct < 100));
ALTER TABLE ex_units ADD COLUMN IF NOT EXISTS cash_discount_amount numeric(16,2) NOT NULL DEFAULT 0 CHECK (cash_discount_amount >= 0);
