# VALUNIVO: proposal for the accounting architecture (2026-12-11)

> **Status: proposal only.** Nothing in this document is implemented. No migration is added to `db/migrations`.
> Any schema change below goes to `db/proposed/` first and needs the owner's approval (repository rule).
> Companion documents: `docs/ACCOUNTING_AUDIT_2026-12-11.md` (the audit) and
> `docs/ACCOUNTING_REMEDIATION_2026-12-11.md` (what was fixed in code).

## 1. Where the system stands today

VALUNIVO keeps a **single-entry treasury**, not a general ledger:

| Concept | Today | Accounting equivalent |
|---|---|---|
| `cash_ledger` view (029/033) | every receipt, expense, received payout, transfer, bank move and adjustment, signed | The cash and bank accounts only |
| `profitParts` (cash.ts) | commission receipts + exclusive commission transfers − office expenses − received payouts (+F5 advance recovery) | A **cash-basis** income statement, with no accruals |
| `ownerBalancesAt` / `ownerAccounts` | injections + share of each month's net − approved draws | Owner equity, cash-basis |
| `ex_*` tables, `projectStats` | the exclusive owner's money (collected − refunded − transferred − paid) | A trust liability, computed rather than posted |
| `commission_entitlements`, `payouts` | owed / paid to staff | Payables, outside any ledger |
| `fy_closings` (083) | a frozen snapshot plus an INSERT guard | Period close (partial: no posting-period lock on reversals before the F-01 fix) |

**What is missing:** a chart of accounts, journals, double entry, a trial balance, a balance sheet, a cash-flow statement,
accruals (revenue earned / commission incurred before cash moves), bank reconciliation, and a period lock that covers
every posting. The audit findings F-01, F-03, F-04, F-07 and F-12 are all symptoms of this gap. The code fixes in the
remediation report contain them, but each fix re-derives an accounting rule in SQL that a ledger would enforce by construction.

## 2. Target design: a sub-ledger-to-GL posting layer (additive, not a rewrite)

The operational tables stay exactly as they are; they are the **sub-ledgers / source documents**. A new posting layer
turns each document event into a balanced journal entry. Nothing that already works changes.

### 2.1 Schema (proposed: `db/proposed/1xx_general_ledger.sql`)

```sql
CREATE TABLE gl_accounts (
  code        text PRIMARY KEY,                 -- '1110' …
  name_ar     text NOT NULL, name_en text NOT NULL,
  type        text NOT NULL CHECK (type IN ('asset','liability','equity','revenue','expense')),
  parent_code text REFERENCES gl_accounts(code),
  cashbox     text CHECK (cashbox IN ('office','hr')),  -- cash accounts map to the boxes
  is_bank     boolean NOT NULL DEFAULT false,
  active      boolean NOT NULL DEFAULT true
);
CREATE TABLE gl_periods (                         -- one row per month; closing locks it
  period date PRIMARY KEY CHECK (extract(day FROM period) = 1),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  closed_by uuid REFERENCES employees(id), closed_at timestamptz
);
CREATE TABLE gl_entries (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_no    bigint NOT NULL UNIQUE DEFAULT nextval('cash_ref_seq'),
  posted_on   date NOT NULL,                      -- the accounting date (Cairo day)
  source      text NOT NULL,                      -- 'cash_receipts' | 'cash_expenses' | 'payouts' | 'commission_entitlements' …
  source_id   uuid NOT NULL,
  event       text NOT NULL,                      -- 'post' | 'reverse' | 'approve' | 'cancel' …
  memo        text NOT NULL DEFAULT '',
  reverses_id uuid REFERENCES gl_entries(id),
  created_by  uuid REFERENCES employees(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source, source_id, event)               -- idempotent posting: one entry per document event
);
CREATE TABLE gl_lines (
  entry_id   uuid NOT NULL REFERENCES gl_entries(id),
  line_no    int  NOT NULL,
  account    text NOT NULL REFERENCES gl_accounts(code),
  debit      numeric(16,2) NOT NULL DEFAULT 0 CHECK (debit  >= 0),
  credit     numeric(16,2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  project_id uuid, unit_id uuid, sale_id uuid, employee_id uuid, company_id uuid,  -- analytic dimensions
  PRIMARY KEY (entry_id, line_no),
  CHECK ((debit = 0) <> (credit = 0))
);
-- balanced entries: a DEFERRABLE constraint trigger checks sum(debit) = sum(credit) per entry at commit
-- immutable: gl_entries / gl_lines refuse UPDATE and DELETE (same pattern as ex_no_change in 040)
-- period lock: a BEFORE INSERT trigger refuses posted_on inside a closed gl_period, for EVERY source including reversals
```

### 2.2 Chart of accounts (starting point for a brokerage and exclusive-project office)

| Code | Account | Type | Fed by |
|---|---|---|---|
| 1110 / 1120 | Cash: office box / HR box | asset | receipts, expenses, payouts, transfers |
| 1130 | Bank (per bank account later) | asset | non-cash receipts, bank expenses, bank moves |
| 1210 | Commissions receivable (developers) | asset | accrual of commission earned at the contract |
| 1220 | Staff advances | asset | advance payouts, recovered through payroll |
| 2110 | Customer deposits: marketing sales (due to developer / client) | liability | sale receipts, sale refunds (**F-03**) |
| 2120 | Exclusive owners' trust | liability | exclusive receipts, refunds, owner payouts, commission transfers |
| 2210 | Staff commissions payable | liability | entitlement approval (accrual), payout, void (**F-04/F-05**) |
| 2220 | Salaries payable | liability | payroll batch approval, payout |
| 2230 | Marketing companies payable | liability | fee accrual at month end, commission earned, payment (**F-02**) |
| 3100 | Owner capital (per owner) | equity | injections |
| 3200 | Owner drawings (per owner) | equity | approved draws |
| 3300 | Retained earnings | equity | year close |
| 4100 | Commission revenue: marketing projects | revenue | commission receipts or accrual |
| 4200 | Commission revenue: exclusive projects | revenue | `ex_commission_transfers` |
| 4900 | Other income / cash-count surplus | revenue | adjustments (**F-07**) |
| 5100 | Staff commission expense | expense | entitlement approval |
| 5200 | Salaries expense | expense | payroll |
| 5300 | Marketing expense (companies, campaigns) | expense | company fees and commissions, campaign spend |
| 5400 | Office operating expenses (rent, utilities …) | expense | office expenses by classification (086) |
| 5900 | Cash-count shortage | expense | adjustments (**F-07**) |

### 2.3 Posting rules (examples)

| Document event | Debit | Credit |
|---|---|---|
| Commission receipt posted | 1110/1130 | 4100 (or 1210 if accrued) |
| Sale receipt (reservation / down payment / installment) | 1110/1130 | 2110 Customer deposits |
| Sale refund | 2110 | 1110/1130 |
| Exclusive receipt / refund / owner payout | 1110 ↔ 2120 | |
| Exclusive commission transfer | 2120 | 4200 |
| Commission entitlement approved | 5100 | 2210 |
| Commission payout received | 2210 | 1120 |
| Entitlement cancelled or voided (F-05) | 2210 | 5100 (posted on the void date) |
| Owner draw approved | 3200 | 1110/1130 |
| Cash-count adjustment −X / +X | 5900 / 1110 | 1110 / 4900 |
| **Any reversal** | the mirror of the original entry, **posted on the reversal date** | |

Reversal is always a new entry dated the reversal day (`reverses_id` → original). That makes **F-01 structurally
impossible**: a closed period's lines are never touched, and the period lock refuses back-dated entries.

### 2.4 Reports that come for free

- **Trial balance**: `SELECT account, sum(debit), sum(credit) FROM gl_lines JOIN gl_entries … WHERE posted_on <= :d GROUP BY account`.
- **Income statement**: revenue and expense accounts for a period; accrual basis by construction.
- **Balance sheet**: asset, liability and equity accounts at a date. The "distributable" figure of F-04 becomes
  `cash − 2110 − 2120 − 2210 − 2220 − 2230` instead of a hand-written query.
- **Cash-flow statement** (direct method): lines on 11xx accounts grouped by the counter-account's type.
- **Owner statement**: 3100/3200 per owner plus the allocated share of 3300.
- **Project P&L**: any account filtered by the `project_id` dimension.

### 2.5 Controls the ledger enables

- **Period close**: `gl_periods.status = 'closed'` plus the insert trigger. This replaces the INSERT-only `fy_closed_year_guard`.
- **Maker-checker for adjustments (F-07, F-10)**: `cash_adjustments` gets `status` (`pending` / `posted` / `rejected`) and `approved_by`;
  it posts to the GL only on approval by a different person.
- **Bank reconciliation (F-12)**: `bank_statement_lines` (imported CSV) matched to `gl_lines` on 1130; a "cleared" flag;
  an unreconciled-items report.
- **Document immutability (F-13)**: once posted, accounting-relevant columns (`kind`, `payment_method`, `ex_kind`, `sale_id`,
  `owner_draw_id`, `amount_egp`, `cashbox`) are frozen by trigger. A correction is a reversal plus a new document.

## 3. Migration path (no big bang)

| Phase | Content | Risk control |
|---|---|---|
| **P0: Shadow** | Create the GL tables and the posting functions. A back-fill script replays all history into `gl_entries` (reversals dated `reversed_at`). Nothing reads it yet. | Read-only for users. A nightly **reconciliation job** asserts `GL 11xx balance = cash_ledger balance` per box and per day, and `GL 2120 = Σ projectStats.trust`. Every difference is logged. |
| **P1: Dual write** | Each document route posts its GL entry **inside the same transaction** (one helper, `postEntry(q, source, id, event)`). | The reconciliation job must stay green for a full month-end. |
| **P2: Read switch** | Owner dashboard, cash overview, owner accounts and year closing read from the GL (trial balance and balance sheet). `profitParts` is kept as a cross-check for one year. | A side-by-side "old vs new" report for the owner, with every difference explained (the expected ones are accrual timing). |
| **P3: Accruals** | Commission revenue accrues at the contract (1210), staff commissions at approval (2210), company fees at month end (2230). | Owner decision required. This changes **when** profit is recognised (cash → accrual), so last year's comparatives are restated in the report only, never in closed periods. |
| **P4: Controls** | Period lock, adjustment approval, bank reconciliation, immutability triggers. | Each control has its own migration, approval and tests. |

## 4. Business value, complexity, implications

| Item | Business value | Complexity | Implications |
|---|---|---|---|
| GL plus double entry (P0–P2) | One source of truth. Errors like F-01/F-03/F-04 become structurally impossible. Auditor-ready statements. | **High**: ~6–10 engineer-weeks including back-fill, reconciliation job and tests | New tables only; no change to the existing ones. Storage ≈ 2–4 lines per document. |
| Accrual basis (P3) | True monthly profit (commission earned vs paid), correct owner distributions | **Medium**: posting rules plus owner policy decisions | Profit timing changes; owners must accept the new definition. Closed years keep their snapshot. |
| Trial balance / BS / IS / CF reports | Statutory-style reporting, bank and tax readiness | **Low** once the GL exists | New report endpoints and Flutter screens |
| Period lock (gl_periods) | Closed months and years are truly frozen | **Low** | Back-dated corrections go to the open period (standard practice) |
| Maker-checker on adjustments | Removes the single-person cash-count write-off (F-07) | **Low**: one column plus an approval route | UX: a second person confirms each count |
| Bank reconciliation | Catches a bank receipt recorded but never cleared (F-12) | **Medium**: statement import and matching UI | Needs the bank's statement format |
| Immutability triggers (F-13) | Tamper-evidence on posted documents | **Low** | Some admin "fix a typo" flows must become reverse-and-repost |

## 5. Recommendation

1. Approve **P0 (shadow GL plus reconciliation job)** first. It is invisible to users, proves the posting rules against
   real history, and gives a daily reconciliation the business does not have today.
2. In parallel, approve the three low-cost controls: adjustment approval, document-column immutability, and a period lock
   on reversals. These close the remaining risks listed in the remediation report.
3. Decide on accrual-basis profit (P3) as a business policy before any engineering starts.
