// Opens a database backup downloaded from R2 (backups/<label>/…-dump) into a pg_dump file for pg_restore.
// On the owner's computer only:
//   set BACKUP_ENCRYPTION_KEY=<the same base64 key as in the GitHub secret>
//   node tools/split/backup-open.mjs 20261130-031700-dump finance.dump
//   pg_restore --no-owner --dbname <an EMPTY database> finance.dump
import { createDecipheriv } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const MAGIC = Buffer.from('VALUNIVO-DB-BACKUP-1\n', 'utf8');
const [, , input, output] = process.argv;
if (!input || !output) { console.error('usage: node backup-open.mjs <downloaded-dump> <output.dump>'); process.exit(2); }
const key = Buffer.from(process.env.BACKUP_ENCRYPTION_KEY ?? '', 'base64');
if (key.length !== 32) { console.error('BACKUP_ENCRYPTION_KEY (32 bytes, base64) is required'); process.exit(2); }
const sealed = readFileSync(input);
if (!sealed.subarray(0, MAGIC.length).equals(MAGIC)) { console.error('not a VALUNIVO database backup'); process.exit(1); }
const b = sealed.subarray(MAGIC.length);
const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
d.setAuthTag(b.subarray(12, 28));
writeFileSync(output, Buffer.concat([d.update(b.subarray(28)), d.final()]));
console.log(`opened: ${output}`);
