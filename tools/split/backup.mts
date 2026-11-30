// The daily database backup to R2 (.github/workflows/db-backup-r2.yml). Run from api/:
//   npx tsx ../tools/split/backup.mts
// Backs up every database whose variable is set (none set → nothing to do, exit 0):
//   BACKUP_DB_URL_SINGLE (today's single database), BACKUP_DB_URL_CORE, _CRM, _FINANCE, _REALESTATE
// R2: R2_BACKUP_ACCOUNT_ID, R2_BACKUP_ACCESS_KEY_ID, R2_BACKUP_SECRET_ACCESS_KEY, R2_BACKUP_BUCKET (default
// valunivo-files), R2_JURISDICTION (default eu). Encryption: BACKUP_ENCRYPTION_KEY (the same key as the Drive backup).
// Prints object keys, sizes and checksums only — never a connection string or a credential.
import { R2Client, r2ConfigFromEnv } from '../../api/src/lib/r2.ts';
import { backupDatabase, backupKey, LABELS } from '../../api/src/split/backup.ts';

const urls = LABELS.map((l) => [l, process.env[`BACKUP_DB_URL_${l.toUpperCase()}`] ?? ''] as const).filter(([, u]) => u);
if (!urls.length) { console.log('no BACKUP_DB_URL_* configured: nothing to back up'); process.exit(0); }
const cfg = r2ConfigFromEnv({
  R2_ACCOUNT_ID: process.env.R2_BACKUP_ACCOUNT_ID, R2_ACCESS_KEY_ID: process.env.R2_BACKUP_ACCESS_KEY_ID,
  R2_SECRET_ACCESS_KEY: process.env.R2_BACKUP_SECRET_ACCESS_KEY, R2_BUCKET: process.env.R2_BACKUP_BUCKET || 'valunivo-files',
  R2_JURISDICTION: process.env.R2_JURISDICTION ?? 'eu',
} as NodeJS.ProcessEnv);
if (!cfg) { console.error('R2_BACKUP_* credentials are not set'); process.exit(2); }
const r2 = new R2Client(cfg);
const key = backupKey();
let failed = 0;
for (const [label, url] of urls) {
  try {
    const r = await backupDatabase({ label, url, r2, key });
    console.log(`${label}: ${r.key} — ${r.bytes} bytes, ${r.tables} tables with data, sha256 ${r.sha256}`);
  } catch (e: any) {
    failed++;
    console.error(`${label}: FAILED — ${String(e?.message ?? e).replace(/postgres(ql)?:\/\/\S+/g, '<url>')}`);
  }
}
process.exit(failed ? 1 : 0);
