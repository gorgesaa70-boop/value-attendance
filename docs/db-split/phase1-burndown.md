# Phase 1 burn-down — what the split router would refuse today

Measured by running the whole API suite with the outbox of proposed 123 in the test database and the split emulated
(`TEST_DOMAIN_TRACE`, api/src/lib/domain-trace.ts): every notification and every follow-up command goes through the
outbox and the relay, exactly as in split mode. Each row is one place in the code that, with the 4 databases split,
would run a statement or a transaction spanning two databases — or would lose a lock / read another database's rows by
moving a transaction. Phase 1 is done when this list holds only the accepted exceptions below.

Re-measure:

    TEST_EXTRA_MIGRATIONS=123_split_outbox.sql TEST_DOMAIN_TRACE=/tmp/t.jsonl npm test
    node scripts/split-burndown.mjs /tmp/t.jsonl

## Result (2026-11-30): 274 → 109 → 37 → **0 to fix**, 1 accepted exception

| kind | where | databases | why it stays |
| --- | --- | --- | --- |
| refused-tx | `src/modules/data-reset.ts` (the wipe itself) | finance+core+crm | One wipe of every table cannot be one transaction across four databases. In split mode it is refused (`split_reset_unavailable`) instead of half done; the dry run still works. **Owner decision (2026-11-30): it stays refused after the split**; the agreed pre-launch clean-up runs on the single database before the switch. |

### Re-measured 2026-12-11, after merging main (107–121)

`main`'s new code brought **16** new places (projects merge / archive / kind / edit, Value Aqar listings and WhatsApp
leads, campaign links, campaign spend shares, unit delete, the reservation's channel points, the reset's dry run). All
fixed: `pinTo` the owner before a lock on a copied table, `sideRead` for finance checks from a realestate transaction,
the project merge's crm rows moved by the command `exclusive.project_merged_crm`, the reset's protected-file count summed
over the four. Result: **0 to fix**, the same 1 accepted exception (`data-reset.ts`, the wipe itself).

Owner decisions of 2026-11-30 (phase 3): `ex_units` and `brokerage_deals` stay in **finance** (confirmed); the data reset stays
refused in split mode (above).

## How each kind of crossing was removed

| what | how | where |
| --- | --- | --- |
| identity, permissions, settings, work schedules | read-only copies in every database, synced from core | `split/replicas.ts`, `split/outbox.ts` |
| projects, developers | read-only copies, synced from realestate | same |
| marketing companies | read-only copies, synced from crm | same |
| **ex_units, brokerage_deals** | **moved to finance** (they are the SALE records: client, price, deposit, plan, contract, commission) and copied to the others | `db-domains.ts` |
| notifications from crm / finance / realestate | outbox event of the same transaction → core after the commit | `notify.ts` |
| a lead / listing / company notification / login throttle / employee file / salary that follows a money operation | a named command: outbox event → applied once in its database after the commit | `split/commands.ts`; commands: `leads.unit_event`, `brokerage.sync_listing`, `brokerage.lead_from_deal`, `partners.notify`, `auth.clear_account`, `employees.add_raise`, `employees.initial_salary`, `sales.move_lead` |
| checks and display data from another database (a lead's visibility, attendance for the payroll, sessions for lead routing, a logo) | `sideRead` / `foreign(q)`: read there, outside the transaction (one database: inside, as before) | attendance-calc, exit-incidents, lead_routing, leads, exclusive, brokerage |
| a lock (FOR UPDATE, advisory) or a per-database table (action_otps, form_counters) used before the transaction knew its database | `pinTo(q, <database>)` at the start of the transaction (39 transactions) — without it the lock / the rows would have been core's | cash, payouts, exclusive, brokerage, commissions, legacy, year-closing, partners, devices, meta_sync, sales, company-payouts |
| a per-database table outside a transaction | `atDomain(db, <database>)` | payouts, brokerage, company-payouts (wrong-code counters), integrations (Meta OAuth state, verify-token code) |

## Changed behaviour in split mode (none in today's single database)

- A follow-up in another database (the lead's line, the listing's status …) lands a moment after the money commits
  (right after the commit, in the same request; the minute heartbeat retries anything that failed).
- A check read from another database (a lead's visibility from a reservation) is not locked with the transaction.
- Two sales of one brokerage listing are kept apart in finance (an advisory lock + an open-deal check), not by locking
  the listing row in realestate.
