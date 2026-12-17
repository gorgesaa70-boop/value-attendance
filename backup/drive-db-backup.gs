/**
 * VALUNIVO — the nightly database backups, kept in YOUR Google Drive (owner, 2026-12-17).
 *
 * What it does: GitHub (.github/workflows/db-backup-drive.yml) dumps each of the four databases every night, ENCRYPTS the
 * dump (AES-256-GCM, BACKUP_ENCRYPTION_KEY) and sends it here; this script only stores the encrypted file in a private
 * Drive folder of this account, hands it back for the restore drill, trashes old copies, and e-mails you when a night was
 * missed. It never sees a database password, the encryption key or a single row.
 *
 * Setup (once, about 5 minutes):
 *  1. script.google.com → New project → name it «VALUNIVO DB backup» → paste this whole file (replace everything).
 *  2. Run `setup` (choose it in the list at the top → Run) and allow access to Drive and e-mail.
 *     The execution log shows the TOKEN: copy it.
 *  3. Deploy → New deployment → type «Web app» → Execute as: Me → Who has access: Anyone → Deploy.
 *     Copy the «Web app URL» (it ends in /exec).
 *  4. GitHub → the repository → Settings → Secrets and variables → Actions → New repository secret:
 *       DRIVE_BACKUP_URL   = the Web app URL
 *       DRIVE_BACKUP_TOKEN = the TOKEN
 *  «Anyone» only means the address answers: without the token every call is refused, and what it stores is encrypted.
 *  After pasting a newer version of this file: Deploy → Manage deployments → edit → Version: New version (same URL).
 *
 * Folder: «VALUNIVO DB Backups» in My Drive → backups/daily/<database>/<yyyy>/<mm>/<yyyymmdd>-dump (+ -manifest)
 *                                          → backups/monthly/<database>/<yyyy-mm>-dump (+ -manifest)
 * Kept: daily copies 35 days, monthly copies 400 days (older ones go to the Drive trash, recoverable for 30 days).
 * To open a backup: download the -dump file, then on a computer with the key: node tools/split/backup-open.mjs <file> <out.dump>
 */
var ROOT_NAME = 'VALUNIVO DB Backups';
var DATABASES = ['core', 'crm', 'finance', 'realestate'];
var KEEP_DAILY_DAYS = 35;
var KEEP_MONTHLY_DAYS = 400;
var KEY = /^backups\/(daily|monthly)\/[a-z]+\/[0-9\/-]+-(dump|manifest)$/;

function setup() {
  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('BACKUP_DRIVE_TOKEN')) {
    props.setProperty('BACKUP_DRIVE_TOKEN', (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ''));
  }
  root_();
  ScriptApp.getProjectTriggers()
    .filter(function (t) { return t.getHandlerFunction() === 'daily'; })
    .forEach(function (t) { ScriptApp.deleteTrigger(t); });
  // after the night's runs (03:17, 06:17, 09:17 Cairo): check that every database arrived, then trash old copies
  ScriptApp.newTrigger('daily').timeBased().everyDays(1).atHour(12).inTimezone('Africa/Cairo').create();
  Logger.log('Folder: ' + ROOT_NAME + ' (My Drive)');
  Logger.log('TOKEN (GitHub secret DRIVE_BACKUP_TOKEN): ' + props.getProperty('BACKUP_DRIVE_TOKEN'));
  Logger.log('Now: Deploy → New deployment → Web app → Execute as: Me → Who has access: Anyone.');
}

// ------------------------------------------------------------------ the web app (called by GitHub only)

function doPost(e) {
  var req;
  try { req = JSON.parse(e && e.postData ? e.postData.contents : ''); } catch (err) { return out_({ ok: false, error: 'bad request' }); }
  if (!authorized_(req && req.token)) return out_({ ok: false, error: 'unauthorized' });
  var key = String(req.key || '');
  if (!KEY.test(key) || key.indexOf('..') >= 0 || key.indexOf('//') >= 0) return out_({ ok: false, error: 'bad key' });
  try {
    if (req.op === 'head') return out_(head_(key));
    if (req.op === 'get') return out_(get_(key));
    if (req.op === 'put') {
      var lock = LockService.getScriptLock();
      lock.waitLock(60000);
      try { return out_(put_(key, String(req.data || ''), String(req.sha256 || ''))); } finally { lock.releaseLock(); }
    }
    return out_({ ok: false, error: 'bad op' });
  } catch (err) {
    return out_({ ok: false, error: String(err && err.message || err).slice(0, 120) });
  }
}

function doGet() {
  return out_({ ok: true, service: 'VALUNIVO DB backup' });   // nothing to read without the token
}

function authorized_(token) {
  var want = PropertiesService.getScriptProperties().getProperty('BACKUP_DRIVE_TOKEN') || '';
  var got = String(token || '');
  if (want.length < 32 || got.length !== want.length) return false;
  var diff = 0;
  for (var i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

function head_(key) {
  var f = find_(key);
  if (!f) return { ok: true, exists: false };
  return { ok: true, exists: true, size: f.getSize(), sha256: hex_(f.getBlob().getBytes()) };
}

function get_(key) {
  var f = find_(key);
  if (!f) return { ok: true, exists: false };
  var bytes = f.getBlob().getBytes();
  return { ok: true, exists: true, size: bytes.length, sha256: hex_(bytes), data: Utilities.base64Encode(bytes) };
}

/** written once: an existing key is refused, never replaced */
function put_(key, data, sha256) {
  if (!/^[a-f0-9]{64}$/.test(sha256)) return { ok: false, error: 'bad sha256' };
  if (find_(key)) return { ok: false, error: 'exists' };
  var bytes = Utilities.base64Decode(data);
  if (hex_(bytes) !== sha256) return { ok: false, error: 'sha256 mismatch' };
  var parts = key.split('/');
  var name = parts.pop();
  var dir = folderPath_(parts, true);
  var f = dir.createFile(Utilities.newBlob(bytes, /-manifest$/.test(name) ? 'application/json' : 'application/octet-stream', name));
  var back = f.getBlob().getBytes();
  return { ok: true, size: back.length, sha256: hex_(back) };
}

// ------------------------------------------------------------------ daily: missed-night e-mail + retention

function daily() {
  var missing = [];
  var d = Utilities.formatDate(new Date(), 'UTC', 'yyyy/MM/yyyyMMdd');
  DATABASES.forEach(function (db) {
    if (!find_('backups/daily/' + db + '/' + d.slice(0, 7) + '/' + d.slice(8) + '-dump')) missing.push(db);
  });
  if (missing.length) {
    MailApp.sendEmail(Session.getEffectiveUser().getEmail(), 'VALUNIVO: no database backup today for ' + missing.join(', '),
      'The nightly backup did not reach Google Drive today for: ' + missing.join(', ') + '.\n\n' +
      'Open GitHub → Actions → «Database backup to Google Drive (daily)» and read the failed run (or run it by hand).\n' +
      'Folder: ' + ROOT_NAME + ' in My Drive.');
  }
  prune_();
}

function prune_() {
  var now = Date.now();
  var root = root_();
  ['daily', 'monthly'].forEach(function (kind) {
    var keep = (kind === 'daily' ? KEEP_DAILY_DAYS : KEEP_MONTHLY_DAYS) * 86400000;
    var base = folderPath_(['backups', kind], false, root);
    if (base) walk_(base, function (f) {
      var m = /^(\d{4})-?(\d{2})-?(\d{2})?-(dump|manifest)$/.exec(f.getName());
      if (!m) return;
      var t = Date.UTC(+m[1], +m[2] - 1, m[3] ? +m[3] : 1);
      if (now - t > keep) f.setTrashed(true);
    });
  });
}

function walk_(folder, fn) {
  var files = folder.getFiles();
  while (files.hasNext()) fn(files.next());
  var subs = folder.getFolders();
  while (subs.hasNext()) walk_(subs.next(), fn);
}

// ------------------------------------------------------------------ helpers

function out_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function hex_(bytes) {
  var d = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes);
  var s = '';
  for (var i = 0; i < d.length; i++) s += ('0' + (d[i] & 0xff).toString(16)).slice(-2);
  return s;
}

/** the backup folder, found by its id (a folder of the same name elsewhere is never used) */
function root_() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('ROOT_FOLDER_ID');
  if (id) {
    try { var f = DriveApp.getFolderById(id); if (!f.isTrashed()) return f; } catch (err) { /* deleted: make a new one */ }
  }
  var made = DriveApp.getRootFolder().createFolder(ROOT_NAME);
  props.setProperty('ROOT_FOLDER_ID', made.getId());
  return made;
}

function folderPath_(parts, create, from) {
  var dir = from || root_();
  for (var i = 0; i < parts.length; i++) {
    var it = dir.getFoldersByName(parts[i]);
    if (it.hasNext()) dir = it.next();
    else if (create) dir = dir.createFolder(parts[i]);
    else return null;
  }
  return dir;
}

function find_(key) {
  var parts = key.split('/');
  var name = parts.pop();
  var dir = folderPath_(parts, false);
  if (!dir) return null;
  var it = dir.getFilesByName(name);
  while (it.hasNext()) { var f = it.next(); if (!f.isTrashed()) return f; }
  return null;
}
