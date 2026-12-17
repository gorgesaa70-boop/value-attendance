import { AsyncLocalStorage } from 'node:async_hooks';
import { hasTable, one, type Q } from '../db.ts';
import { splitMark } from './outbox.ts';
import { ringBeat } from '../lib/bell.ts';

/**
 * Timed work under the 4-database split (2026-12-15): the free databases sleep after 5 idle minutes, so a timer may wake
 * one only when it has something to do there. Core keeps, per job, when it is next due (job_runs, 131). A change that may
 * bring it forward marks it due (the router after a crm commit, the relay before it delivers). One database: every job
 * runs at every beat, exactly as before.
 */
const passes = new AsyncLocalStorage<string>();
/** the job whose own writes are running now (they never mark it due again) */
export const currentJob = () => passes.getStore();

const installed = new WeakSet<object>();
export async function jobsInstalled(q: Q): Promise<boolean> {
  if (installed.has(q)) return true;
  const ok = await hasTable(q, 'job_runs');
  if (ok) installed.add(q);
  return ok;
}

const minutes = (now: Date, n: number) => new Date(now.getTime() + n * 60_000);

/** runs `job` when it is due; then it is due again at next() — at the latest after `cap` minutes, in case a mark was lost */
export async function runDue(q: Q, name: string, now: Date, cap: number, job: () => Promise<unknown>, next?: () => Promise<Date | null>): Promise<boolean> {
  if (!splitMark(q) || !(await jobsInstalled(q))) { await job(); return true; }
  if (!(await claimDue(q, name, now, cap))) return false;
  try {
    await passes.run(name, job);
    const at = next ? await next() : null;
    if (at) await bringForward(q, name, at);
  } catch (e) {
    await bringForward(q, name, minutes(now, 1)).catch(() => undefined);
    throw e;
  }
  return true;
}

/** takes the job when it is due (one beat at a time) and puts it `cap` minutes away */
export async function claimDue(q: Q, name: string, now: Date, cap: number): Promise<boolean> {
  return !!(await one(q, `INSERT INTO job_runs (name, ran_at, due_at) VALUES ($1, $2, $3)
      ON CONFLICT (name) DO UPDATE SET ran_at = $2, due_at = $3 WHERE job_runs.due_at <= $2 RETURNING 1 AS ok`, [name, now, minutes(now, cap)]));
}

/** due at `at` unless it already is earlier (a mark made while the job ran is kept) */
export async function bringForward(q: Q, name: string, at: Date): Promise<void> {
  await q.query(`UPDATE job_runs SET due_at = LEAST(due_at, $2) WHERE name = $1`, [name, at]);
}

/** due at the next beat, whatever the clock; true when it was not already */
export async function markDue(core: Q, name: string): Promise<boolean> {
  const r = await core.query(`INSERT INTO job_runs (name, due_at) VALUES ($1, '-infinity') ON CONFLICT (name) DO UPDATE SET due_at = '-infinity'
                     WHERE job_runs.due_at > '-infinity'`, [name]);
  return !!r.rowCount;
}
/** nothing waits any more: the safety look only */
export async function settleDue(core: Q, name: string, at: Date): Promise<void> {
  await core.query(`UPDATE job_runs SET due_at = $2 WHERE name = $1`, [name, at]);
}

/** a lead waits for the first of its salesmen who comes online (lead_routing.ts): remembered in core, where they sign in */
export async function leadsWaiting(q: Q, yes: boolean): Promise<void> {
  if (!splitMark(q) || !(await jobsInstalled(q))) return;
  await q.query(`INSERT INTO job_runs (name, due_at) VALUES ('leads-waiting', $1) ON CONFLICT (name) DO UPDATE SET due_at = $1
                  WHERE job_runs.due_at <> $1`, [yes ? '-infinity' : 'infinity']);
}
/** someone came online: while a lead waits, the leads' pass looks at the next beat (core only; crm is not touched here) */
export async function cameOnline(q: Q): Promise<void> {
  if (!splitMark(q) || !(await jobsInstalled(q))) return;
  const r = await q.query(`UPDATE job_runs SET due_at = '-infinity' WHERE name = 'crm' AND due_at > '-infinity'
                  AND EXISTS (SELECT 1 FROM job_runs w WHERE w.name = 'leads-waiting' AND w.due_at = '-infinity')`);
  if (r.rowCount) await ringBeat();
}
