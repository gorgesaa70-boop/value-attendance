import { AsyncLocalStorage } from 'node:async_hooks';
import { hasTable, one, type Q } from '../db.ts';
import { splitMark } from './outbox.ts';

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

/** due at the next beat, whatever the clock */
export async function markDue(core: Q, name: string): Promise<void> {
  await core.query(`INSERT INTO job_runs (name, due_at) VALUES ($1, '-infinity') ON CONFLICT (name) DO UPDATE SET due_at = '-infinity'
                     WHERE job_runs.due_at > '-infinity'`, [name]);
}
/** nothing waits any more: the safety look only */
export async function settleDue(core: Q, name: string, at: Date): Promise<void> {
  await core.query(`UPDATE job_runs SET due_at = $2 WHERE name = $1`, [name, at]);
}
