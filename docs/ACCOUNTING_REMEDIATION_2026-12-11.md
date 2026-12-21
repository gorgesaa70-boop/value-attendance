# VALUNIVO: accounting remediation and verification report (2026-12-11)

Scope: the findings of `docs/ACCOUNTING_AUDIT_2026-12-11.md` (F-01 … F-17), remediated on branch
`claude/festive-galileo-9gzvd7`. **Code-only changes: no migration, no schema change, no production access.**
Everything that needs schema is in `docs/ACCOUNTING_ARCHITECTURE_PROPOSAL.md` (proposal, awaiting approval).

Evidence standard: every "fixed" finding has a regression test in
`api/test/accounting-remediation-2026-12-11.test.ts` that **fails on the unmodified code (15/15 failed) and passes after
the fix (15/15 pass)**. Both runs used a disposable local PostgreSQL 16 built from the repository's migrations.

---

## 1. Findings and verified status

| ID | Sev. | Finding | Verified by | Status after this work |
|---|---|---|---|---|
| F-01 | HIGH | Reversing a closed-year document rewrites that year's profit | reproduction A1 (closed-year net 4000 → 5000) | **FIXED** (reports) · lock on the reversal itself → proposal |
| F-02 | HIGH | Fixed-fee marketing company paid twice (generic expense + `/pay`) | A3 (1600 paid vs 800 fee) | **FIXED for declared fee payments and for commission companies** · untagged generic payments to a fixed company → owner decision (§8) |
| F-03 | HIGH | Marketing-sale client money counted in «المتاح بعد الأمانة» | A6 (+500,000) | **FIXED** |
| F-04 | HIGH | Owner profit and draw limit ignore liabilities | code reading (design) | **FIXED** (obligations + distributable + draw cap) · accrual profit → proposal |
| F-05 | MED | Cancelling a sale leaves the approved commission payable | A5 (10,000 + 5,000 active) | **FIXED** |
| F-06 | MED | Channel adjustments push staff above 100% of the commission | B1 (2.875% of 2.5%) | **FIXED** |
| F-07 | MED | Cash-count adjustments outside P&L, one person | A4 (net unchanged after −700) | **FIXED** (P&L) · maker-checker → proposal (schema) |
| F-08 | MED | `/cash/ledger` totals computed after `LIMIT 1000` | A2 (API 1998/700 vs DB 7200/1700) | **FIXED** (+ `truncated` on the 500-row lists) |
| F-09 | MED | Receipt reversal ignores refunds and trust transfers | B2 (refundDue −100,000) | **FIXED** |
| F-10 | MED | Office expenses need no second approval | code reading | **OPEN**: policy decision plus schema → proposal |
| F-11 | LOW | Float rounding in exclusive schedule | B3 (2.29 / 2.31) | **FIXED** |
| F-12 | LOW | Non-cash receipts count as bank immediately; no bank reconciliation | code reading | **OPEN** → proposal (bank reconciliation) |
| F-13 | LOW | `cash_doc_guard` leaves accounting columns mutable | code reading | **OPEN** → proposal (immutability trigger) |
| F-14 | INFO | Two profit labels on the owner dashboard | code reading | **OPEN** (UI wording) |
| F-15 | UNVERIFIED | Owner-draw race | A7 not reproduced | **HARDENED**: advisory lock; test shows exactly 1 of 2 parallel draws accepted |
| F-16 | INFO | No cancel/resale of a contracted exclusive unit | code reading | **OPEN**: missing capability |
| F-17 | INFO | Exclusive commission transfer pooled per project | code reading | **OPEN**: by design; F-09 now guards the trust |

## 2. Root causes

1. **Single-entry, status-based bookkeeping.** A document's effect is computed from its *current* status
   (`status = 'posted'`). A reversal flips the status, so the original effect disappears from its own period instead
   of a counter-entry appearing in the reversal period (F-01). Cash-count adjustments were never in the P&L query (F-07).
2. **Treasury balance used as wealth.** `available.afterTrust` subtracted only the exclusive trust. Other money that
   is not the office's (marketing-sale client deposits, F-03) and money already owed (approved commissions, pending
   payouts, company commissions, F-04) were not subtracted.
3. **Two routes to the same payable without a shared cap.** `/marketing-companies/:id/pay` caps by `feeOf` / `commissionOf`;
   the generic `POST /cash/expenses` did not (F-02).
4. **Lifecycle events not propagated.** Sale cancel did not touch the commission request (F-05). Receipt reversal did
   not check what had been paid out against the receipt (F-09).
5. **Per-component clamping instead of a total constraint.** `unitShares` clamped each share to 0–100 but not their sum (F-06).
6. **Application-side aggregation over a truncated result set** (F-08), and **binary floating point** for money (F-11).

## 3. Files, functions, tables and APIs changed

| File | Function / route | Finding |
|---|---|---|
| `api/src/modules/cash.ts` | `profitParts` (reversal-dated rows, adjustments) | F-01, F-07 |
| | `cashOverview` (receipts / expenses by `x.at` sign lateral; `available.clientFunds`, `obligations`, `pendingDraws`, `distributable`) | F-01, F-03, F-04 |
| | `firmFunds` (new, exported), `exclusiveTrust` (new), `drawWithinFirmCash` (new) | F-03, F-04 |
| | `refuseOverdrawnReversal` (new) ← `POST /cash/receipts/:id/reverse` | F-09 |
| | `POST /cash/owner-draws` (advisory lock + firm cap), `POST /cash/expenses/:id/decision` (re-check on draw approval) | F-04, F-15 |
| | `POST /cash/expenses` (company lock, `feeOf` / `commissionOf` cap, `mk_period`) | F-02 |
| | `GET /cash/ledger` (DB-side totals, `count`, `truncated`); `GET /cash/receipts`, `GET /cash/expenses` (`truncated`) | F-08 |
| `api/src/modules/sales.ts` | `stopSaleCommission` (new) ← `POST /sales/:id/cancel` (+ `commissionOnCancel` in the answer) | F-05 |
| `api/src/lib/commission-shares.ts` | `unitShares` (sum cap, bonus cut sales-first) | F-06 |
| `api/src/modules/exclusive.ts` | `schedule` (integer piasters; now exported for tests) | F-11 |
| `api/test/accounting-remediation-2026-12-11.test.ts` | 15 regression tests (new) | all |

Tables read (no schema change): `cash_receipts`, `cash_expenses`, `cash_adjustments`, `cash_ledger` (view), `payouts`,
`commission_requests`, `commission_entitlements`, `payroll_batch_lines` (via `payrollCoverage`), `marketing_companies`,
`ex_units`, `ex_commission_transfers`, `unit_sales`, `lead_channels`.
Rows written by new logic: `commission_requests.status` / `commission_entitlements.status` on sale cancel (same
statements as the existing void route); `cash_expenses.mk_period` on a declared company-fee payment.

## 4. Corrections and their rationale

- **F-01: a reversal is an event on its own date.** In `profitParts` and `cashOverview` a reversed document now
  contributes `+amount` at its original date **and** `−amount` at `reversed_at`. A period that closed before the
  reversal keeps its figures; the period of the reversal carries the correction. This is the standard
  "reverse in the current period" rule. The *reversal action itself* is still allowed on a closed-year document (the
  database guard is INSERT-only); locking it needs a trigger, which is in the proposal.
- **F-07: adjustments are P&L.** A cash-count shortage or surplus (`cash_adjustments.kind = 'adjustment'`) is now an
  expense or income of its month in `profitParts`. Opening balances (`kind = 'opening'`) remain outside P&L.
- **F-03: client funds are held, not owned.** `clientFunds = Σ posted sale receipts (reservation / down payment / installment) − Σ posted sale refunds`.
  `afterTrust = total − exclusive trust − clientFunds`. The code already states this rule in `exclusive.ts`: the money of
  a «تسويق» project "goes to the developer".
- **F-04: distributable cash.** `obligations` = active unit commissions with no payout and not settled in a payroll
  sheet (`payrollCoverage`) + payouts created and not yet received + commission companies' earned − paid − waiting +
  expenses waiting for approval or code. `distributable = afterTrust − obligations − pendingDraws`.
  An owner draw must fit **both** the owner's own balance (as before) **and** `distributable`, at the request and again at
  the second owner's approval (the books may have moved in between). Both steps take
  `pg_advisory_xact_lock('cash:owner-draws')`, so two draws never read the same room.
- **F-02: one cap whichever route pays.** `POST /cash/expenses` to a marketing company now locks the company row
  (`FOR UPDATE`, as `/pay` does). For a **commission** company every such payment is capped by `commissionOf.left`,
  consistent with how `commissionOf` already counts them as paid. For a **fixed** company a payment that declares the fee
  month (`month: 'YYYY-MM'`) is capped by `feeOf(month).left` and stamped with `mk_period`, so `/pay` sees it and refuses
  the second payment (409). A payment **without** `month` keeps the existing meaning (ad / work money to the company,
  covered by test *the general expense form to a company* in `company-payout-otp.test.ts`), so it is not counted as the fee.
- **F-05: a cancelled sale stops its commission.** Pending request → `rejected`. Approved request with no payout and not
  settled in payroll → `voided`, with its active entitlements `cancelled`. These are the same statements and the same
  guards as `POST /commissions/requests/:id/void`. If it is already paid, nothing is touched and the cancel answers
  `commissionOnCancel: 'paid'` (recorded in the audit log) for a management decision on recovery.
- **F-06: shares never exceed the commission.** After the channel's points: `sales + manager ≤ 100 − (campaign company share if a commission company) − (partner share if any)`.
  The excess comes off the channel's bonus, the salesperson's first and then the manager's, and never below 0.
- **F-08: totals in SQL.** `SUM … FILTER` with the same WHERE as the list; `count` and `truncated` added. The receipt and
  expense lists fetch 501 rows to set `truncated` honestly.
- **F-09: a reversal cannot create money that never came in.** Inside the reversal transaction (after the status flip),
  refuse with **409** if a sale's refunds (posted + pending) exceed what remains collected, if an exclusive unit's
  refunds exceed its collections, or if the project's trust (collected − refunds − commission transfers − owner payouts)
  would go negative.
- **F-11: whole piasters.** `restC = round((price − down) × 100)`, `each = floor(restC / n)`, the last instalment takes the remainder.

## 5. Before / after (numbers from the reproduction and regression runs)

| ID | Scenario | Before | After |
|---|---|---|---|
| F-01 | 2025 closed; a 2025 expense of 1,000 and a commission receipt of 5,000 reversed in 2026 | 2025 net **4,000 → 5,000** (expense reversal rewrote it) | 2025 net stays **4,000**; 2026 period shows **−4,000**; all-time net **0** |
| F-07 | Cash count −700, then +200 | net unchanged (0) | net **−700**, then **−500** |
| F-08 | 1,200 receipts plus history in the office box | API in/out **1,998 / 700** vs DB **7,200 / 1,700** | API = DB; `count`, `truncated: true` |
| F-03 | Marketing sale, 500,000 collected | `afterTrust` **+500,000** | `afterTrust` **+0**, `clientFunds` **+500,000**; after the refund, both back to the start |
| F-09 | Sale 100,000 collected → cancelled → refunded 100,000 → reverse the receipt | 200; refunded 100,000 > collected 0 (refundDue **−100,000**) | **409** `refunded_beyond_collected`; receipt stays posted |
| F-09 | Exclusive unit, 50,000 collected, 20,000 transferred as commission → reverse | 200; trust **−20,000** | **409** `trust_overdrawn` |
| F-05 | Approved commission 10,000 + 5,000, sale cancelled | entitlements **active** (payable) | request **voided**, entitlements **cancelled**, obligations −15,000 |
| F-06 | 2.5% project, shares 20/5, channel +90/+10 | staff **2.875%** (office **−0.375%**) | sales **2.125%** + manager **0.375%** = **2.5%** (office 0) |
| F-11 | rest 4.60 over 2 | **2.29 / 2.31** | **2.30 / 2.30**; any price/count sums to the exact piaster |
| F-04 | Draw requested, then 300,000+ of commissions approved | second owner approves → **200** | **422** `over_distributable`; draw stays pending; after the commission is voided → 200 |
| F-15 | Two parallel draws of 80% of the balance | 1 × 201, 1 × 400 (balance check, not a lock) | 1 × 201, 1 × 4xx **serialized** by the advisory lock |
| F-02 | Fixed fee 800, paid through the generic route with `month: 2026-03`, then `/pay` | `/pay` **201** (1,600 paid) | `/pay` **409**, a second generic payment **422**; April still payable; non-fee payment still allowed |
| F-02 | Commission company with nothing earned, generic payment of 100 | 201 | **422** `over_pay` |

## 6. Regression test results

`api/test/accounting-remediation-2026-12-11.test.ts`: 15 tests.

| Run | Result |
|---|---|
| Against the unmodified code (`5c3f1a7`, worktree) | **0 pass / 15 fail** |
| Against the remediated code | **15 pass / 0 fail** |

Two caveats on the "before" run. The F-04 concurrency test fails on old code because `distributable` does not exist
there, not because of a reproduced race (F-15 stays "hardened", not "reproduced"). The reconciliation test fails on old
code because of F-08.

## 7. Existing suite results

`node --import tsx --test --test-concurrency=4 test/*.test.ts` (all 171 existing files plus the new one, local PostgreSQL):

| Run | tests | pass | fail | skipped |
|---|---|---|---|---|
| Baseline (unmodified, `5c3f1a7`) | 1050 | 1047 | 0 | 3 |
| First run after the fixes | 1050 | 1046 | **1** | 3 |
| Final (after narrowing F-02 for fixed companies; includes the 15 new tests) | **1065** | **1062** | **0** | 3 |

The one intermediate failure (`company-payout-otp.test.ts` › *the general expense form to a company …*) showed that
untagged generic payments to a fixed company are, by design, ad / work money and not the fee. The F-02 fix was narrowed
to declared fee payments (§4). `tsc --noEmit` is clean.

## 8. Remaining risks

1. **F-02, untagged payments to a fixed company.** A user can still pay "the fee" through the generic form without
   choosing the month; it is then recorded as non-fee money and `/pay` would pay the fee again. Closing this needs an owner
   decision: either (a) the generic form asks "fee of month X / other" for a fixed company (Flutter + API), or (b) generic
   payments to a fixed company are refused outside campaigns.
2. **F-01, the reversal action on a closed year is still allowed.** Reports are now correct, but a closed year's stored
   snapshot and a reversal posted after it can be read side by side only through the period figures. A DB trigger that
   refuses (or re-dates) a reversal of a closed-year document is proposed.
3. **A year that is *approved but not closed* at deploy time.** If it contains a document reversed after its year end,
   its recomputed figures change (correctly) and the close asks for re-approval (`hashOf(f) !== approved_hash`). Closed years
   keep their frozen snapshot.
4. **Obligations are an estimate, not a ledger.** Not yet included: fixed-company fees for months that ended and are unpaid;
   unpaid salaries of the current month; brokerage (087) external shares; exclusive staff commissions not yet in an
   entitlement. The figure is conservative where it exists. A GL (2210 / 2220 / 2230) replaces it.
5. **No remittance flow to the developer** for marketing-sale money. `clientFunds` grows until a refund. If the office hands
   that money to the developer through a *generic* expense today, the expense counts as an office cost and `clientFunds` stays
   high. A "remit to developer" document (linked to the sale) is needed.
6. **F-10 / F-07 maker-checker.** Office expenses and cash-count adjustments can still be posted by one person.
7. **F-13 mutable columns.** `kind`, `payment_method`, `ex_kind`, `sale_id`, `owner_draw_id` on posted documents can still be
   changed by SQL or admin paths. They are not changed by any API route reviewed.
8. **UI.** The Flutter overview shows `afterTrust` (now net of client funds) but not yet `clientFunds`, `obligations` or
   `distributable`. The fields are additive and backwards-compatible.

## 9. Missing accounting capabilities (unchanged by this work)

Chart of accounts · general ledger and double entry · trial balance · balance sheet · income statement (accrual) ·
cash-flow statement · period lock covering every posting · bank reconciliation · accrual of commission revenue and of
staff and company commissions · remittance to developer · cancellation or resale of a contracted exclusive unit (F-16) ·
per-unit commission transfer (F-17) · aging of receivables (instalments) and payables · maker-checker on adjustments.
See `docs/ACCOUNTING_ARCHITECTURE_PROPOSAL.md` for the design, value, complexity and migration path.

## 10. Recommendations for the next stage

1. **Owner decisions** (no code needed to decide): F-02 option (a) or (b); F-10 expense approval policy; accrual basis for profit.
2. **Low-cost controls** (each its own `db/proposed` migration and tests): adjustment approval (F-07/F-10), document-column
   immutability (F-13), closed-period trigger on reversals (F-01).
3. **Flutter**: show `clientFunds`, `obligations` (with its breakdown) and `distributable` on the cash overview and the
   owner-draw screen; display `truncated` on lists; show `commissionOnCancel` after a sale cancel.
4. **"Remit to developer" document** for marketing-sale money (closes remaining risk 5).
5. **GL shadow (P0 of the proposal)** with a nightly reconciliation job: the structural fix for the whole class of findings.
6. Production read-only verification (**only with the owner's explicit approval**): count the posted documents affected by
   F-01 (reversed after their year end), F-05 (active entitlements of cancelled sales), and F-09 (sales with refunds > collections).
   This sizes any historical clean-up, which must itself be an approved, reversible operation.

---

## 11. Follow-up (same day): production check, UI, and proposed controls

### 11.1 Production sizing (read-only, owner-approved)

One `SET TRANSACTION READ ONLY` transaction on the production database (Neon project `valunivo-attendance-eu`,
default branch). Counts and sums only, no personal data, nothing written.

| Check | Result |
|---|---|
| Volume | 1 receipt, 4 expenses, 0 unit sales, 6 exclusive units, 0 commission entitlements |
| Fiscal-year closings | one: 2026, `in_review` (none closed) |
| F-01: documents reversed in a later month than their own | 0 receipts, 0 expenses |
| F-07: cash-count adjustments | none |
| F-05: active entitlements of cancelled sales | 0 |
| F-09: sales with refunds > collections · exclusive projects with negative trust | 0 · 0 |
| F-06: units whose shares exceed the commission | 0 |
| F-02: fixed-company months paid both as fee and untagged | 0 |
| F-03: client funds held | 0 |
| F-11: exclusive schedules not summing to price − down payment | 0 |

**Conclusion: no historical record was affected by any finding, so no data correction is needed.** The fixes act on new
documents only. The 2026 closing in review keeps the same figures (no cross-month reversal exists).

### 11.2 Flutter (additive; built only by CI on `main`, not compiled here)

- `cash_overview.dart`: shows «أمانات عملاء البيع» (clientFunds), «التزامات مستحقة» (obligations.total) and
  «المتاح للتوزيع على الملاك» (distributable) under «المتاح بعد الأمانة», only when the API sends them.
- F-14: the owner dashboard dial now says «فائض تشغيلي / عجز تشغيلي» (operating surplus / deficit) instead of
  «الربح / العجز», so it is not confused with «صافي المكتب». English strings were added to `ui_en.dart` (no duplicate keys).

### 11.3 Proposed migration 137 (first numbered 121): document immutability (F-13), NOT applied

`db/proposed/137_cash_doc_immutability.sql` (+ `137_rollback.sql`): an extra trigger on `cash_receipts` / `cash_expenses`.
Once a document is posted, reversed or rejected, only the columns the application writes afterwards may change
(approval, review, reversal, attachment, classification; the campaign and fee-month tags may be set once). The status only
moves forward. It changes no row and refuses nothing already stored. Test: `api/test/cash-doc-immutability-137.test.ts`
(applies the proposed file in its own test database).

**Verification of 137 against every existing flow:** the full suite was run with 137 copied temporarily into
`db/migrations` (local throw-away PostgreSQL; the copy was removed afterwards and is not committed):
**1068 tests, 1065 pass, 0 fail, 3 skipped**. No application path writes a frozen column.

### 11.4 Still open (owner decision or new design needed)

F-02 untagged payments to a fixed company (option a / b) · F-07 / F-10 second approval for adjustments and office expenses ·
F-12 bank reconciliation · F-16 cancellation / resale of a contracted exclusive unit · F-17 per-unit commission transfer ·
a "remit to developer" document · accrual-basis profit (the GL proposal).
