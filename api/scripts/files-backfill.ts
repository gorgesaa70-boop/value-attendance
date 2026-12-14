/**
 * The files still stored in PostgreSQL → R2 (src/lib/files-backfill.ts, proposed migration 124). Never changes a
 * business row; the originals stay until the owner approves the switch after a clean verify.
 *   DATABASE_URL=… R2_…=… npx tsx scripts/files-backfill.ts plan
 *   …                     npx tsx scripts/files-backfill.ts copy [--only employees,cash_expenses] [--limit 500]
 *   …                     npx tsx scripts/files-backfill.ts verify [--only …]
 *   …                     npx tsx scripts/files-backfill.ts switch-dry
 * Output: JSON. Exit code 1 when verify finds any problem.
 */
import { createDb } from '../src/db.ts';
import { plan, copy, verify, switchDry } from '../src/lib/files-backfill.ts';

const [mode, ...rest] = process.argv.slice(2);
const arg = (k: string) => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : undefined; };
const only = arg('--only')?.split(',').map((s) => s.trim()).filter(Boolean);
const limit = arg('--limit') ? Number(arg('--limit')) : undefined;
const url = process.env.DATABASE_URL;
if (!url) { console.error('set DATABASE_URL (the single database, before the split)'); process.exit(2); }
const db = createDb(url, 2);
let code = 0;
try {
  if (mode === 'plan') console.log(JSON.stringify(await plan(db), null, 2));
  else if (mode === 'copy') console.log(JSON.stringify(await copy(db, { only, limit }), null, 2));
  else if (mode === 'verify') { const r = await verify(db, { only }); console.log(JSON.stringify(r, null, 2)); if (r.problems.length) code = 1; }
  else if (mode === 'switch-dry') console.log(JSON.stringify(await switchDry(db), null, 2));
  else { console.error('mode: plan | copy | verify | switch-dry'); code = 2; }
} finally { await db.end(); }
process.exit(code);
