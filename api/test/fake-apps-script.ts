import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

/**
 * Runs the REAL backup/drive-db-backup.gs in a sandbox with in-memory stand-ins for the Google services it uses (Drive,
 * Utilities, properties, lock, mail, triggers), and gives a fetch that reaches its doPost the way the web app does.
 * Bytes are Java-style signed bytes on the Apps Script side, as in Google's own runtime.
 */
const signed = (b: Uint8Array) => Array.from(b, (x) => (x > 127 ? x - 256 : x));
const unsigned = (a: number[]) => Uint8Array.from(a, (x) => x & 0xff);

class FakeFile {
  trashed = false;
  constructor(public name: string, public bytes: Uint8Array, public mime: string) {}
  getName() { return this.name; }
  getSize() { return this.bytes.byteLength; }
  getBlob() { return { getBytes: () => signed(this.bytes) }; }
  setTrashed(v: boolean) { this.trashed = v; }
  isTrashed() { return this.trashed; }
}
const iter = <T>(xs: T[]) => { let i = 0; return { hasNext: () => i < xs.length, next: () => xs[i++] }; };

export class FakeFolder {
  folders: FakeFolder[] = []; files: FakeFile[] = []; trashed = false;
  constructor(public name: string, public id = randomUUID()) {}
  getId() { return this.id; }
  getName() { return this.name; }
  isTrashed() { return this.trashed; }
  createFolder(n: string) { const f = new FakeFolder(n); this.folders.push(f); return f; }
  getFoldersByName(n: string) { return iter(this.folders.filter((f) => f.name === n)); }
  getFilesByName(n: string) { return iter(this.files.filter((f) => f.name === n)); }
  getFiles() { return iter(this.files.slice()); }
  getFolders() { return iter(this.folders.slice()); }
  createFile(blob: { bytes: Uint8Array; mime: string; name: string }) { const f = new FakeFile(blob.name, blob.bytes, blob.mime); this.files.push(f); return f; }
  /** the file at a/b/c under this folder (not trashed), for assertions */
  at(path: string): FakeFile | null {
    const parts = path.split('/'); const name = parts.pop()!;
    let d: FakeFolder | undefined = this;
    for (const p of parts) { d = d!.folders.find((f) => f.name === p); if (!d) return null; }
    return d.files.find((f) => f.name === name && !f.trashed) ?? null;
  }
}

export interface FakeGoogle {
  fetch: typeof fetch;
  run: (fn: string) => unknown;
  myDrive: FakeFolder;
  props: Map<string, string>;
  mails: { to: string; subject: string; body: string }[];
  logs: string[];
  /** the backup folder the script made («VALUNIVO DB Backups») */
  root: () => FakeFolder;
  setNow: (iso: string) => void;
}

export function fakeAppsScript(scriptPath: URL): FakeGoogle {
  const myDrive = new FakeFolder('My Drive');
  const byId = new Map<string, FakeFolder>();
  const props = new Map<string, string>();
  const mails: FakeGoogle['mails'] = [];
  const logs: string[] = [];
  let now: number | null = null;
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...a: any[]) { if (a.length) super(...(a as [])); else super(now ?? RealDate.now()); }
    static now() { return now ?? RealDate.now(); }
  }
  const track = (f: FakeFolder) => {
    byId.set(f.id, f);
    const orig = f.createFolder.bind(f);
    f.createFolder = (n: string) => track(orig(n));
    return f;
  };
  track(myDrive);
  const sandbox: Record<string, unknown> = {
    Date: FakeDate,
    JSON, Math, String, Number, RegExp, Error, Array, Object,
    Logger: { log: (s: string) => { logs.push(String(s)); } },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k: string) => props.get(k) ?? null, setProperty: (k: string, v: string) => { props.set(k, v); } }) },
    LockService: { getScriptLock: () => ({ waitLock: () => undefined, releaseLock: () => undefined }) },
    ContentService: { MimeType: { JSON: 'application/json' }, createTextOutput: (s: string) => ({ content: s, setMimeType() { return this; } }) },
    MailApp: { sendEmail: (to: string, subject: string, body: string) => { mails.push({ to, subject, body }); } },
    Session: { getEffectiveUser: () => ({ getEmail: () => 'owner@example.com' }) },
    ScriptApp: {
      getProjectTriggers: () => [], deleteTrigger: () => undefined,
      newTrigger: () => { const b: any = { timeBased: () => b, everyDays: () => b, atHour: () => b, inTimezone: () => b, create: () => ({}) }; return b; },
    },
    DriveApp: {
      getRootFolder: () => myDrive,
      getFolderById: (id: string) => { const f = byId.get(id); if (!f) throw new Error('No item with the given ID could be found'); return f; },
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'SHA_256' },
      getUuid: () => randomUUID(),
      base64Decode: (s: string) => signed(Buffer.from(s, 'base64')),
      base64Encode: (a: number[]) => Buffer.from(unsigned(a)).toString('base64'),
      computeDigest: (_alg: string, a: number[]) => signed(createHash('sha256').update(unsigned(a)).digest()),
      newBlob: (a: number[], mime: string, name: string) => ({ bytes: unsigned(a), mime, name }),
      formatDate: (d: Date, tz: string, fmt: string) => {
        if (tz !== 'UTC' || fmt !== 'yyyy/MM/yyyyMMdd') throw new Error('formatDate: unexpected use ' + tz + ' ' + fmt);
        const iso = new RealDate(d.getTime()).toISOString();
        return `${iso.slice(0, 4)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
      },
    },
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(readFileSync(scriptPath, 'utf8'), ctx, { filename: 'drive-db-backup.gs' });
  const run = (fn: string) => vm.runInContext(`${fn}()`, ctx);
  const fakeFetch = (async (_url: string, init: RequestInit) => {
    const out = vm.runInContext('doPost', ctx)({ postData: { contents: String(init.body), type: 'text/plain' } }) as { content: string };
    return new Response(out.content, { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return {
    fetch: fakeFetch, run, myDrive, props, mails, logs,
    root: () => byId.get(props.get('ROOT_FOLDER_ID')!)!,
    setNow: (iso: string) => { now = new RealDate(iso).getTime(); },
  };
}
