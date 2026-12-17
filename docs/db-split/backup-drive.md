# Nightly database backup to Google Drive

Owner's decision (2026-12-17): the backups of the four databases live in his Google Drive.

| Database | Where it runs | Database name |
|---|---|---|
| core (attendance, employees, …) | Supabase `valunivo-core` | `valunivo_core` |
| crm | Neon `valunivo-crm-eu` | `valunivo_crm` |
| finance | Neon `valunivo-finance-eu` | `valunivo_finance` |
| realestate | Neon `valunivo-realestate-eu` | `valunivo_realestate` |

## How it works

`.github/workflows/db-backup-drive.yml`, every night at 03:17 Cairo (again at 06:17 and 09:17 in case GitHub skipped a run;
a later run the same day reuses that day's backup and only checks it again). One job per database:

1. **Backup.** A read-only login (`valunivo_backup_ro`) takes one consistent snapshot: `pg_dump` of it, plus the exact row
   count and a content digest of every table in that same snapshot. The dump is encrypted (AES-256-GCM,
   `BACKUP_ENCRYPTION_KEY`) **before** it leaves GitHub, sent to the owner's Apps Script (`backup/drive-db-backup.gs`), stored
   once (an existing file is never replaced), read back and compared (SHA-256). A small manifest next to it holds sizes,
   checksums, counts and digests — never a row.
2. **Restore drill.** The backup is downloaded **from Drive**, opened with the key, restored into an empty throw-away
   PostgreSQL that exists only inside that job, and every table and sequence must equal the manifest.

The job is red if either step fails **or if a secret is missing** — a green run always means a backup that was restored
and checked.

Drive keeps (folder **VALUNIVO DB Backups** in My Drive):

- `backups/daily/<database>/<yyyy>/<mm>/<yyyymmdd>-dump` (+ `-manifest`) — 35 days
- `backups/monthly/<database>/<yyyy-mm>-dump` (+ `-manifest`) — the month's first backup, 400 days

Older copies go to the Drive trash (recoverable for 30 days). Every day at 12:00 Cairo the script e-mails the account
owner if any of the four databases has no backup for that day.

Size: today about 30 MB of data in all (≈ a few MB encrypted and compressed per night). Apps Script accepts a file up to
35 MB here; past that the backup fails clearly (`too big for the Drive script`) and needs another store.

## Setup (once — every value is typed by the owner; none passes through Claude or the repository)

### 1. The Drive script

1. In the Google account whose Drive should hold the backups: <https://script.google.com> → **New project** → name it
   `VALUNIVO DB backup` → replace everything with `backup/drive-db-backup.gs`.
2. Choose `setup` at the top → **Run** → allow Drive and e-mail. The log shows **TOKEN: …** — copy it.
3. **Deploy → New deployment** → type **Web app** → *Execute as*: **Me** → *Who has access*: **Anyone** → **Deploy** →
   copy the **Web app URL** (ends in `/exec`).

### 2. The encryption key

`BACKUP_ENCRYPTION_KEY`: 32 random bytes, base64. If you kept the copy of the key set on Vercel, use it; otherwise make a new
one (it only has to be the same in GitHub and in your safe copy):

```powershell
$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b)
```

**Keep a copy outside Google and GitHub** (a password manager, or on paper). Without it no backup can ever be opened.

### 3. The read-only logins

Each block creates (or resets) the login `valunivo_backup_ro` — it can read every table and change nothing — and prints
its connection string **once**. Run each block on its own and copy the result into the GitHub secret named in its last line.

**Supabase** → project `valunivo-core` → SQL Editor:

```sql
CREATE TEMP TABLE bk_pw AS SELECT replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '') AS p;
DO $$ DECLARE pw text := (SELECT p FROM bk_pw); BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'valunivo_backup_ro') THEN CREATE ROLE valunivo_backup_ro; END IF;
  EXECUTE format('ALTER ROLE valunivo_backup_ro LOGIN PASSWORD %L CONNECTION LIMIT 3', pw);
END $$;
GRANT pg_read_all_data TO valunivo_backup_ro;
ALTER ROLE valunivo_backup_ro SET default_transaction_read_only = on;
ALTER ROLE valunivo_backup_ro SET statement_timeout = '15min';
SELECT 'postgresql://valunivo_backup_ro.qutpgxvdkbynjnttaury:' || p
       || '@aws-0-eu-central-1.pooler.supabase.com:5432/valunivo_core' AS "BACKUP_DB_URL_CORE" FROM bk_pw;
```

(Port 5432 on the pooler is its *session* mode — the backup needs it; 6543, the app's transaction mode, cannot be used.)

**Neon** → each project → SQL Editor (database: the one named in the table above). The login already exists there without
a password; this gives it one:

```sql
CREATE TEMP TABLE bk_pw AS SELECT replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '') AS p;
DO $$ DECLARE pw text := (SELECT p FROM bk_pw); BEGIN
  EXECUTE format('ALTER ROLE valunivo_backup_ro LOGIN PASSWORD %L CONNECTION LIMIT 3', pw);
END $$;
SELECT 'postgresql://valunivo_backup_ro:' || p || '@<HOST>/<DATABASE>?sslmode=require' AS "<SECRET>" FROM bk_pw;
```

| Project | `<HOST>` | `<DATABASE>` | `<SECRET>` |
|---|---|---|---|
| `valunivo-crm-eu` | `ep-wild-hall-bggjg2g5.c-9.eu-central-1.aws.neon.tech` | `valunivo_crm` | `BACKUP_DB_URL_CRM` |
| `valunivo-finance-eu` | `ep-dawn-mountain-bgayi5j3.c-9.eu-central-1.aws.neon.tech` | `valunivo_finance` | `BACKUP_DB_URL_FINANCE` |
| `valunivo-realestate-eu` | `ep-cool-wind-bgama24j.c-9.eu-central-1.aws.neon.tech` | `valunivo_realestate` | `BACKUP_DB_URL_REALESTATE` |

(The direct host, not `-pooler`: the backup shares one snapshot between two connections.)

### 4. GitHub secrets

Repository → **Settings → Secrets and variables → Actions → New repository secret**, seven of them:

| Secret | Value |
|---|---|
| `DRIVE_BACKUP_URL` | the Web app URL from step 1 |
| `DRIVE_BACKUP_TOKEN` | the TOKEN from step 1 |
| `BACKUP_ENCRYPTION_KEY` | the key from step 2 |
| `BACKUP_DB_URL_CORE`, `_CRM`, `_FINANCE`, `_REALESTATE` | the four results from step 3 |

Then **Actions → Database backup to Google Drive (daily) → Run workflow**. Four green jobs = four backups in Drive, each
restored and checked. The folder appears in My Drive.

## Restoring

1. Drive → **VALUNIVO DB Backups** → `backups/daily/<database>/…` → download the `-dump` file of the day you need.
2. On a computer with this repository and PostgreSQL 18 tools:

```powershell
$env:BACKUP_ENCRYPTION_KEY = '<the key>'
node tools/split/backup-open.mjs 20261217-dump core.dump
pg_restore --no-owner --no-privileges --dbname "<an EMPTY database>" core.dump
```

Restore into an empty database first and check it; replacing a live database is a separate, approved step.

## Changing things later

- New version of the script: paste it, then **Deploy → Manage deployments → edit → Version: New version** (the URL stays).
- New token: delete `BACKUP_DRIVE_TOKEN` in the script's **Project Settings → Script properties**, run `setup`, put the new
  TOKEN in GitHub.
- A database moves: only its `BACKUP_DB_URL_*` secret changes.
