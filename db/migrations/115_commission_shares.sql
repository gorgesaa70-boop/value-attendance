-- 115 — owner decision 2026-12-10: the staff and marketing commissions are a share OF THE COMMISSION, not of the unit's price.
--   حصري:  total 5% · at the contract 3% · with the installments 0.5% (all of it the office's) — the split is of the 3%:
--   تسويق: total 3% — the split is of the whole commission (the defaults of a new project):
--     السيلز 20% · مدير المبيعات 5% · شركة التسويق (ليد من الكامبين بتاعها) 5% · شركة التسويق الشريكة في المشروع 1% (على كل مبيعاته)
--   A marketing company is paid only when it works by commission (kind 'commission'); a salaried one gets nothing.
--   Each lead channel can add / take points from the salesperson's and the sales manager's share (default 0); the
--   difference stays with the office.
-- The price-% columns every screen and report already reads (sales_pct, manager_pct, marketing_pct, company_pct on the
-- project; sales_pct, manager_pct, mk_pct on the unit) stay; an edit works them out from the shares: base × share ÷ 100
-- (base = contract_pct of a حصري project, total_pct of a تسويق one). The existing projects and units keep their values.
-- Rollback: ALTER TABLE ... DROP COLUMN for the columns below (the derived % keep their last values).

ALTER TABLE commission_projects
  ADD COLUMN IF NOT EXISTS sales_share       numeric(7,4) NOT NULL DEFAULT 20 CHECK (sales_share BETWEEN 0 AND 100),
  ADD COLUMN IF NOT EXISTS manager_share     numeric(7,4) NOT NULL DEFAULT 5 CHECK (manager_share BETWEEN 0 AND 100),
  ADD COLUMN IF NOT EXISTS mk_campaign_share numeric(7,4) NOT NULL DEFAULT 5 CHECK (mk_campaign_share BETWEEN 0 AND 100),
  ADD COLUMN IF NOT EXISTS mk_partner_share  numeric(7,4) NOT NULL DEFAULT 1 CHECK (mk_partner_share BETWEEN 0 AND 100),
  ADD COLUMN IF NOT EXISTS partner_company_id uuid REFERENCES marketing_companies(id);

ALTER TABLE lead_channels
  ADD COLUMN IF NOT EXISTS sales_adj   numeric(7,4) NOT NULL DEFAULT 0 CHECK (sales_adj BETWEEN -100 AND 100),
  ADD COLUMN IF NOT EXISTS manager_adj numeric(7,4) NOT NULL DEFAULT 0 CHECK (manager_adj BETWEEN -100 AND 100);

-- the project's marketing partner (1% of all its sales), frozen on the unit like the other shares
ALTER TABLE ex_units
  ADD COLUMN IF NOT EXISTS partner_company_id uuid REFERENCES marketing_companies(id),
  ADD COLUMN IF NOT EXISTS partner_pct numeric(7,4) NOT NULL DEFAULT 0 CHECK (partner_pct >= 0);

-- the owner (2026-12-10): the existing projects keep their percentages exactly as they are — only the way they are written
-- changes: each one's share of the commission is worked out from its current % of the price (e.g. السيلز 0.2% of a 3%
-- contract commission = 6.6667% of it). 20 / 5 / 5 / 1 are the defaults of a NEW project. No unit is touched.
UPDATE commission_projects p SET
    sales_share       = CASE WHEN x.b > 0 THEN LEAST(round(p.sales_pct * 100 / x.b, 4), 100) ELSE p.sales_share END,
    manager_share     = CASE WHEN x.b > 0 THEN LEAST(round(p.manager_pct * 100 / x.b, 4), 100) ELSE p.manager_share END,
    mk_campaign_share = CASE WHEN x.b > 0 THEN LEAST(round(p.marketing_pct * 100 / x.b, 4), 100) ELSE p.mk_campaign_share END
  FROM (SELECT id, CASE WHEN kind = 'exclusive' THEN COALESCE(contract_pct, total_pct) ELSE total_pct END AS b FROM commission_projects) x
 WHERE x.id = p.id;
