// The restore drill: one backup, read back FROM GOOGLE DRIVE → an EMPTY throw-away PostgreSQL (the workflow's own service
// container, never production) → every table and sequence compared with the backup's manifest. Run from api/:
//   BACKUP_OBJECT_KEY=backups/daily/core/2026/12/20261217-dump RESTORE_TARGET_URL=<empty database> npx tsx ../tools/split/restore-drill.mts
// Needs the same DRIVE_BACKUP_URL, DRIVE_BACKUP_TOKEN and BACKUP_ENCRYPTION_KEY as the backup. Prints names, counts and digests only.
import { appendFileSync } from 'node:fs';
import { DriveBackupStore, driveConfigFromEnv } from '../../api/src/lib/drive-backup.ts';
import { backupKey, restoreAndVerify } from '../../api/src/split/backup.ts';

const dumpKey = process.env.BACKUP_OBJECT_KEY ?? '';
const targetUrl = process.env.RESTORE_TARGET_URL ?? '';
if (!/^backups\/(daily|monthly)\/[a-z]+\/[0-9/-]+-dump$/.test(dumpKey)) { console.error('BACKUP_OBJECT_KEY is not a backup key'); process.exit(2); }
if (!targetUrl) { console.error('RESTORE_TARGET_URL is not set'); process.exit(2); }
let cfg;
try { cfg = driveConfigFromEnv(); } catch (e: any) { console.error(e.message); process.exit(2); }
if (!cfg) { console.error('DRIVE_BACKUP_URL and DRIVE_BACKUP_TOKEN are not set'); process.exit(2); }
try {
  const r = await restoreAndVerify({ store: new DriveBackupStore(cfg), key: backupKey(), dumpKey, targetUrl });
  const ok = r.diffs.length === 0;
  console.log(`${dumpKey}: restored ${r.tables} tables, ${r.rows} rows, ${r.sequences} sequences — ${ok ? 'EVERY table and sequence equal to the manifest' : `${r.diffs.length} DIFFERENCE(S)`}`);
  for (const d of r.diffs.slice(0, 20)) console.log(`  ${d.kind} ${d.name}: expected ${d.expected}, got ${d.actual}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY,
    `### Restore drill\n- \`${dumpKey}\` read back from Google Drive → empty throw-away PostgreSQL\n- ${r.tables} tables, ${r.rows} rows, ${r.sequences} sequences\n- ${ok ? '✅ every table and sequence equal to the manifest' : `❌ ${r.diffs.length} difference(s)`}\n`);
  process.exit(ok ? 0 : 1);
} catch (e: any) {
  console.error(`::error title=Restore drill failed::${String(e?.message ?? e).replace(/postgres(ql)?:\/\/\S+/g, '<url>')}`);
  process.exit(1);
}
