# Phase 1 burn-down — what the split router would refuse today

Measured by running the whole API suite (824 tests) with `TEST_DOMAIN_TRACE` (api/src/lib/domain-trace.ts).
Each row is one place in the code that, with the 4 databases split, hits a statement or a transaction spanning two
databases (after the identity and project/unit catalogue replicas). Phase 1 is done when this list is empty.
Re-measure: `TEST_DOMAIN_TRACE=/tmp/t.jsonl npm test`, then summarise the `refused-*` lines.

Total: 37 places (was 109 before the catalogue replicas, 274 before the router).

| kind | where | databases | times seen in tests |
| --- | --- | --- | --- |
| refused-stmt | `src/modules/exclusive.ts:51` | crm+finance+realestate | 324 |
| refused-tx | `src/modules/notify.ts:38` | tx:finance+core | 186 |
| refused-tx | `src/modules/notify.ts:38` | tx:crm+core | 83 |
| refused-tx | `src/modules/exclusive.ts:51` | stmt:crm+finance+realestate | 43 |
| refused-tx | `src/modules/exclusive.ts:789` | tx:crm+realestate | 37 |
| refused-tx | `src/modules/sales.ts:405` | tx:crm+finance | 20 |
| refused-tx | `src/modules/brokerage.ts:448` | tx:crm+realestate | 16 |
| refused-stmt | `src/modules/finance-dashboard.ts:107` | crm+finance | 16 |
| refused-tx | `src/auth/throttle.ts:72` | tx:crm+core | 15 |
| refused-tx | `src/modules/attendance-calc.ts:121` | tx:finance+core | 14 |
| refused-tx | `src/modules/notify.ts:24` | tx:finance+core | 10 |
| refused-tx | `src/modules/leads.ts:1417` | tx:realestate+crm | 10 |
| refused-tx | `src/modules/brokerage.ts:158` | tx:finance+realestate | 9 |
| refused-tx | `src/modules/leads.ts:1398` | tx:realestate+crm | 7 |
| refused-tx | `src/modules/data-reset.ts:121` | tx:finance+core | 6 |
| refused-tx | `src/modules/brokerage.ts:190` | tx:finance+realestate | 5 |
| refused-tx | `src/modules/cash.ts:1047` | tx:crm+finance | 4 |
| refused-tx | `src/modules/payroll-calc.ts:79` | tx:core+finance | 4 |
| refused-tx | `src/modules/lead_routing.ts:31` | tx:crm+core | 4 |
| refused-stmt | `src/modules/exclusive.ts:1596` | crm+finance | 4 |
| refused-tx | `src/modules/brokerage.ts:588` | tx:finance+realestate | 3 |
| refused-tx | `src/modules/company-payouts.ts:230` | tx:finance+crm | 3 |
| refused-tx | `src/modules/brokerage.ts:149` | tx:realestate+finance | 2 |
| refused-tx | `src/modules/leads.ts:223` | tx:crm+realestate | 2 |
| refused-tx | `src/modules/cash.ts:583` | tx:core+finance | 1 |
| refused-tx | `src/modules/brokerage.ts:134` | tx:finance+realestate | 1 |
| refused-tx | `src/modules/company-payouts.ts:56` | tx:crm+finance | 1 |
| refused-tx | `src/modules/company-payouts.ts:65` | tx:crm+finance | 1 |
| refused-tx | `src/modules/company-payouts.ts:48` | tx:finance+crm | 1 |
| refused-tx | `src/modules/data-reset.ts:275` | tx:finance+crm | 1 |
| refused-tx | `src/modules/employees.ts:300` | tx:core+finance | 1 |
| refused-tx | `src/modules/notify.ts:38` | tx:realestate+core | 1 |
| refused-tx | `src/modules/exclusive.ts:1127` | tx:realestate+finance | 1 |
| refused-tx | `src/modules/exclusive.ts:951` | tx:finance+realestate | 1 |
| refused-tx | `src/modules/leads.ts:693` | tx:crm+realestate | 1 |
| refused-tx | `src/modules/finance.ts:85` | tx:finance+core | 1 |
| refused-tx | `src/modules/exit-incidents.ts:133` | tx:core+finance | 1 |
