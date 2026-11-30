# المحفظة الداخلية — Internal Wallet (migration 102)

A personal ledger of small debts between coworkers (food, coffee, a personal loan, a shared bill) and their repayments.
**Not** the company's accounting, treasury, payroll or a real-money wallet: it never touches a cashbox, payout, salary or
any finance table, and no balance is stored anywhere. Every figure is computed from the records:

- owed to me = Σ (amount − confirmed repayments) of **active** debts where I am the creditor
- I owe = the same where I am the debtor
- net = owed to me − I owe

## Rules (enforced by the API and again by database triggers)

| Rule | Where |
|---|---|
| A debt counts only after **both** sides confirmed it (creator's side is confirmed at creation) | `wallet_tx_active` CHECK, accept route |
| Status moves: pending → active / rejected / cancelled; active → settled / cancelled; closed rows are frozen | `wallet_transactions_guard` |
| Parties, kind, original amount never change; a correction only **lowers** `amount`, never below confirmed + pending repayments | guard trigger + PATCH route |
| Confirmed + pending repayments never exceed the debt (row lock on the debt) | `wallet_repayments_guard` |
| A debtor's repayment waits for the creditor; a creditor-recorded receipt is confirmed at once; settled only when confirmed repayments reach the amount | repayments routes, `settleIfPaid` |
| A debt with a confirmed repayment is never cancelled — the creditor closes the rest with «تسوية» (repayments kept) | guard trigger + cancel / settle routes |
| Shared bill: allocations add up exactly to the total (piastres, deferred constraint); one obligation per participant; none for the payer | `wallet_shared_sum_check`, `wallet_tx_shared_once` |
| History and receipts are append-only | `wallet_append_only` |
| Repeated submissions: optional `clientRef` (unique per creator / recorder) returns the first record | unique keys + routes |

Equal split: every participant gets ⌊total / n⌋ piastres; the leftover piastres (< n) go one each to the first people of
the list (600 / 4 = 150 each; 100 / 3 = 33.34 + 33.33 + 33.33).

## Privacy

A person reaches only debts where he is the creditor or the debtor, shared bills he created / paid / shares, receipts of
those, and his own wallet notifications. **No role or permission widens this** — managers, HR and owners see nothing of
other people's wallets; anything else answers 404. Inside a shared bill, a participant sees the others' shares and states
but only his own remaining balance (the payer sees all, as their creditor). Settled («تم التصفيه») accounts and marketing
company tokens are refused. The coworker picker (`GET /wallet/people`) returns id + name only — the same exception as
`GET /brokerage/people`, recorded in `zero-permission-sweep.test.ts`.

## API (`api/src/modules/wallet.ts`)

| Method | Path | |
|---|---|---|
| GET | `/wallet/summary` | dashboard: totals, counts, awaiting me, repayments to confirm, overdue, recent |
| GET | `/wallet/balances` | per person: owed to me / I owe |
| GET | `/wallet/people?q=` | coworker picker (id, name) |
| GET | `/wallet/transactions?filter=&category=&personId=&from=&to=&q=&limit=&offset=` | history; filter: all, owed_to_me, i_owe, pending, awaiting_me, active, overdue, settled, rejected, cancelled, shared |
| GET | `/wallet/transactions/:id` | details, repayments, receipts, history, allowed `actions` |
| POST | `/wallet/transactions` | `kind`: loan_request (I borrow) / debt_record (`myRole` creditor or debtor) |
| POST | `/wallet/transactions/:id/accept` · `/reject` | the side that has not confirmed |
| POST | `/wallet/transactions/:id/cancel` | pending: its creator; active: the creditor, nothing repaid |
| POST | `/wallet/transactions/:id/settle` | «تسوية»: the creditor closes the rest (reason) |
| PATCH | `/wallet/transactions/:id` | `dueDate` (creditor; creator while pending) · `amount` lower + `reason` (creditor) |
| POST | `/wallet/transactions/:id/comments` · `/attachments` | clarification / receipt |
| POST | `/wallet/transactions/:id/repayments` | debtor → pending; creditor → confirmed receipt |
| POST | `/wallet/repayments/:id/confirm` · `/reject` · `/cancel` | creditor decides; debtor withdraws his pending one |
| POST | `/wallet/shared-expenses/preview` | the split the server will make |
| POST · GET | `/wallet/shared-expenses` | create (equal / custom) · list mine |
| GET | `/wallet/shared-expenses/:id` | participants and states |
| POST | `/wallet/shared-expenses/:id/confirm` · `/reject` · `/cancel` | participant / payer / creator |
| GET | `/wallet/attachments/:id` | receipt bytes (parties only) |
| GET | `/wallet/notifications` | my `wallet_*` notifications |

## Notifications

Types (all `wallet_*`, routed by the app to the record named in `entity_id`): `wallet_debt_request`, `wallet_debt_accepted`,
`wallet_debt_rejected`, `wallet_shared_invite`, `wallet_shared_payer_confirm`, `wallet_shared_confirmed`,
`wallet_shared_rejected`, `wallet_shared_cancelled`, `wallet_repayment_requested`, `wallet_repayment_recorded`,
`wallet_repayment_confirmed`, `wallet_repayment_rejected`, `wallet_settled`, `wallet_cancelled`, `wallet_corrected`,
`wallet_comment`, `wallet_due_soon`, `wallet_overdue`, `wallet_overdue_creditor`.
`wallet_shared_*` → the shared bill (`entity = wallet_shared_expense`); every other one → the debt (`wallet_transaction`).
Each is sent once (dedupe key per event). Reminders run in the existing minute sweep (`tracking.sweep` → `walletSweep`):
the day before / the day of the due date, then once on the first overdue day (debtor; creditor unless turned off on that
debt). A new due date is a new reminder. Wallet types are outside the notification-preference categories (always delivered).

## App (`app/lib/jph/pages/wallet/`)

Menu «الأعمال» → «المحفظة الداخلية». Screens: محفظتي (dashboard), طلب سلفة, تسجيل مديونية, مصاريف مشتركة, سجل
المعاملات (filters, search, category, dates, a person), لي عند الآخرين / عليّ للآخرين, طلبات مستنية ردّك, تأكيد السداد,
تفاصيل المديونية, تفاصيل الفاتورة المشتركة, الفواتير المشتركة, إشعارات المحفظة. English via `l10n/ui_en.dart`.

## Storage

Receipts (photo or PDF by their own bytes, ≤ 5 MB) are kept in `wallet_attachments.content` — a table no listing reads,
one row per receipt pointing at one debt / repayment / shared bill. They are not routed to R2 (migration 091's category
list and link triggers would have to be extended first).

## Deploy / rollback

Additive migration `db/migrations/102_internal_wallet.sql` (copy in `db/proposed/`). Rollback `db/proposed/102_rollback.sql`
refuses once any wallet record exists. A company data reset (`/admin/data-reset`) does not touch the wallet tables.
