// One database's daily backup to the owner's Google Drive (.github/workflows/db-backup-drive.yml, one job per database).
// Run from api/:
//   BACKUP_LABEL=core BACKUP_DB_URL=<read-only, direct host or session pooler> npx tsx ../tools/split/backup.mts
// Drive: DRIVE_BACKUP_URL (the Apps Script web app, backup/drive-db-backup.gs) and DRIVE_BACKUP_TOKEN.
// Encryption: BACKUP_ENCRYPTION_KEY (32 bytes, base64) — keep a copy offline: without it no backup can be opened.
// Prints file keys, sizes, checksums and counts only — never a connection string, a credential or a row.
// With GITHUB_OUTPUT set, writes key=<the dump's key> for the restore drill that follows.
import { appendFileSync } from 'node:fs';
import { DriveBackupStore, driveConfigFromEnv } from '../../api/src/lib/drive-backup.ts';
import { backupDatabase, backupKey, LABELS, type Label } from '../../api/src/split/backup.ts';

const label = (process.env.BACKUP_LABEL ?? '') as Label;
if (!LABELS.includes(label)) { console.error(`BACKUP_LABEL must be one of ${LABELS.join(', ')}`); process.exit(2); }
const url = process.env.BACKUP_DB_URL ?? '';
if (!url) { console.error(`::error title=Backup not configured::${label}: no read-only connection string (secret BACKUP_DB_URL_${label.toUpperCase()})`); process.exit(2); }
let cfg;
try { cfg = driveConfigFromEnv(); } catch (e: any) { console.error(`::error title=Backup not configured::${e.message}`); process.exit(2); }
if (!cfg) { console.error('::error title=Backup not configured::DRIVE_BACKUP_URL and DRIVE_BACKUP_TOKEN are not set'); process.exit(2); }
try {
  const r = await backupDatabase({ label, url, store: new DriveBackupStore(cfg), key: backupKey() });
  console.log(`${label}: ${r.key} — ${r.bytes} bytes, sha256 ${r.sha256}, ${r.tables} tables, ${r.rows} rows${r.reused ? ' (today\'s backup already existed: reused)' : ''}${r.monthly ? `, monthly copy ${r.monthly}` : ''}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `key=${r.key}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY,
    `### Backup ${label} → Google Drive\n- \`${r.key}\` (${r.reused ? 'reused' : 'new'})\n- ${r.bytes} bytes, sha256 \`${r.sha256}\`\n- ${r.tables} tables, ${r.rows} rows${r.monthly ? `\n- monthly copy \`${r.monthly}\`` : ''}\n`);
} catch (e: any) {
  console.error(`::error title=Backup failed::${label}: ${String(e?.message ?? e).replace(/postgres(ql)?:\/\/\S+/g, '<url>')}`);
  process.exit(1);
}
