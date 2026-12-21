import type { Q } from '../db.ts';
import type { Domain } from '../db-domains.ts';
import { splitMark } from './outbox.ts';

/**
 * Follow-up writes that belong to ANOTHER database (plan: «الصفقة تتقفل … ← حدث في الـ outbox ← … مرة واحدة»).
 *
 * A money operation commits whole inside finance; what it changes elsewhere — the lead marked won in crm, the listing
 * shown as sold in realestate, a marketing company's notification — is a named command:
 *   single database (today): runs right there, in the same transaction — behaviour unchanged;
 *   split, already on the target database: the same;
 *   split, on another database: an outbox event of THIS transaction (so it exists only if this commits), applied in
 *     the target database right after the commit, exactly once (inbox_processed), retried until it succeeds.
 * A command must therefore be a CONSEQUENCE that may not refuse: no permission or business check that could fail
 * after the money already committed (those run before, in the transaction that decides). It is written to converge
 * (guards such as «only if still open»), since it may run a moment after the commit.
 */
type Run<A> = (q: Q, args: A) => Promise<void>;
const REGISTRY = new Map<string, { target: Domain; run: Run<any> }>();

export function defineCommand<A extends Record<string, unknown>>(name: string, target: Domain, run: Run<A>) {
  if (REGISTRY.has(name)) throw new Error(`command ${name} defined twice`);
  REGISTRY.set(name, { target, run });
  return async (q: Q, args: A): Promise<void> => {
    const mark = splitMark(q);
    if (!mark || mark.domain() === target) return run(q, args);
    await q.query(`INSERT INTO outbox (kind, payload, pending) VALUES ('command', $1::jsonb, $2::text[])`,
      [JSON.stringify({ name, args }), [target]]);
  };
}

/** the relay, in the target database's transaction */
export async function runCommand(q: Q, target: Domain, payload: { name: string; args: Record<string, unknown> }) {
  const c = REGISTRY.get(payload.name);
  if (!c) throw new Error(`unknown command ${payload.name}`);
  if (c.target !== target) throw new Error(`command ${payload.name} belongs to ${c.target}, not ${target}`);
  await c.run(q, payload.args);
}

export function commandNames() { return [...REGISTRY.keys()].sort(); }
