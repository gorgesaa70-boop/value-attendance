// Summarises a TEST_DOMAIN_TRACE file into the phase 1 burn-down table (docs/db-split/phase1-burndown.md):
//   TEST_EXTRA_MIGRATIONS=123_split_outbox.sql TEST_DOMAIN_TRACE=/tmp/t.jsonl npm test
//   node scripts/split-burndown.mjs /tmp/t.jsonl
import { readFileSync } from 'node:fs';
const lines = readFileSync(process.argv[2], 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const rows = new Map();
for (const o of lines) {
  if (o.kind !== 'refused-stmt' && o.kind !== 'refused-tx') continue;
  const where = (o.kind === 'refused-tx' ? o.at || o.where : o.where).replace(/:\d+$/, '');
  const dbs = o.kind === 'refused-tx' ? o.why : o.domains.join('+');
  const k = `${o.kind}|${where}|${dbs}`;
  rows.set(k, (rows.get(k) ?? 0) + 1);
}
const list = [...rows].sort((a, b) => b[1] - a[1]);
const files = new Set(list.map(([k]) => k.split('|')[1].replace(/:\d+$/, '')));
console.log(`Total: ${list.length} places in ${files.size} files; outbox failures: ${lines.filter((o) => o.kind === 'outbox-failed').length}\n`);
console.log('| kind | where | databases | times seen in tests |\n| --- | --- | --- | --- |');
for (const [k, n] of list) { const [kind, where, d] = k.split('|'); console.log(`| ${kind} | \`${where}\` | ${d} | ${n} |`); }
