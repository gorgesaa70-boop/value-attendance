/**
 * استيراد ليدز (Excel / CSV, sent by the app as JSON rows) — POST /leads/import.
 *
 * Why it was rewritten (2026-12-06): every row of a file was rejected with «المشروع مش معروف» when the file had no
 * project column (or a project the system does not know) and no project was picked for the whole file — and the import
 * had no «هيتحدد بعد المكالمة», the very choice the add-a-lead form offers. The reasons were shown only after the fact,
 * a retry after a lost connection imported the file twice (the numbers came back as «مكرر»), and an unknown project
 * name silently became the file's default project.
 *
 * Now:
 *  - dryRun: true → the preview: every row's outcome (new / duplicate / skipped / rejected + why) and the project
 *    values the system does not know, WITHOUT writing anything (no lead number is used up);
 *  - the project of a row: its own column (a project's name, or «هيتحدد بعد المكالمة» / later / TBD), else the
 *    file's default (a project or «هيتحدد بعد المكالمة»); a value the system does not know is rejected unless the user
 *    maps it (projectMap) — never silently replaced;
 *  - importKey: one key per request, made by the app before the first try; a retry with the same key returns the stored
 *    result and adds nothing (lead_imports, 108). The app sends a big file in chunks, each with its own key.
 *  - inside one request, each row is its own savepoint: a bad row never undoes the good ones and is reported with its
 *    reason; an error of the request itself undoes the whole request (and its key), so it can simply be retried.
 *  - the business rules of a lead are the existing ones (insertLead): a number that is already a lead goes to its
 *    salesman as «مكرر»; the importer who may not distribute cannot import an existing number (as when adding by hand).
 */
import { one, type Q } from '../db.ts';
import { conflict, forbidden, invalid } from '../http/errors.ts';
import { isUuid, obj, oneOf } from '../http/validate.ts';
import { audit, has, type Actor } from '../auth/context.ts';
import { notify } from './notify.ts';
import { canDistribute, canTeam, findDuplicate, insertLead, phoneNorm, pickAssignees, readLead, ref, rotation } from './leads.ts';

export const MAX_IMPORT_ROWS = 1000;          // per request (the app sends bigger files in chunks)
export const LATER = 'later';
/** what a file may write in its project column for «هيتحدد بعد المكالمة» */
const LATER_WORDS = ['هيتحدد بعد المكالمة', 'يتحدد بعد المكالمة', 'سيتحدد بعد المكالمة', 'بعد المكالمة', 'لم يحدد', 'غير محدد',
  'later', 'tbd', 'to be determined', 'to be determined after the call', 'to be set after the call'];

/** a project / channel name as typed in a sheet: case, spaces, tatweel and the usual Arabic letter forms ignored */
export function nameKey(v: unknown): string {
  return String(v ?? '').toLowerCase().replace(/ـ/g, '').replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .replace(/[ً-ْ]/g, '').replace(/\s+/g, ' ').trim();
}
const LATER_KEYS = new Set(LATER_WORDS.map(nameKey));

type RowStatus = 'new' | 'duplicate' | 'skipped' | 'rejected';
export interface RowResult { row: number; status: RowStatus; reason?: string; project?: string | null }

const text = (v: unknown) => (v === undefined || v === null ? '' : String(v).trim());

export async function importLeads(db: { tx: <T>(fn: (q: Q) => Promise<T>) => Promise<T> } & Q, a: Actor, body: unknown, now: Date) {
  if (!has(a, 'leads.import')) throw forbidden('مش مسموح لك تستورد ليدز');
  const b = obj(body);
  const rows = Array.isArray(b.rows) ? b.rows : [];
  if (!rows.length) throw invalid('الملف فاضي', { field: 'rows' });
  if (rows.length > MAX_IMPORT_ROWS) throw invalid(`أقصى عدد ${MAX_IMPORT_ROWS} ليد في المرة`, { field: 'rows' });
  const dryRun = b.dryRun === true;
  const importKey = typeof b.importKey === 'string' && isUuid(b.importKey) ? b.importKey : null;
  // an app version from before this change sends neither a key nor a preview: its import works as it did (no retry
  // protection; a project name the system does not know falls back to the file's project, as that version expects)
  const legacy = !dryRun && !importKey;
  const kind = oneOf(b, 'kind', ['fresh', 'cold'] as const, true) ?? 'fresh';
  const fileName = text(b.fileName).slice(0, 200);
  const rowOffset = Number.isInteger(b.rowOffset) && (b.rowOffset as number) >= 0 ? b.rowOffset as number : 0;
  const defaultLater = b.projectLater === true || b.projectId === LATER;
  const rawMap = b.projectMap && typeof b.projectMap === 'object' && !Array.isArray(b.projectMap) ? b.projectMap as Record<string, unknown> : {};

  const run = async (q: Q) => {
    const defProject = defaultLater ? null : await ref(q, 'commission_projects', b.projectId, 'projectId', 'اختار المشروع');
    const defChannel = await ref(q, 'lead_channels', b.channelId, 'channelId', 'اختار القناة');
    const defCampaign = await ref(q, 'lead_campaigns', b.campaignId, 'campaignId', 'اختار الحملة');
    const ids = await pickAssignees(q, a, b);
    const turn = ids.length ? await rotation(q, ids) : [];
    const active = (await q.query(`SELECT id, name FROM commission_projects WHERE status = 'active'`)).rows;
    const projects = new Map(active.map((p) => [nameKey(p.name), p.id as string]));
    const projectName = new Map(active.map((p) => [p.id as string, p.name as string]));
    const channels = new Map((await q.query(`SELECT id, name FROM lead_channels WHERE active`)).rows.map((p) => [nameKey(p.name), p.id as string]));
    // the user's answers for the project values the system did not know: a project of the list, or «later»
    const mapped = new Map<string, string>();
    for (const [k, v] of Object.entries(rawMap)) {
      if (v === LATER) mapped.set(nameKey(k), LATER);
      else if (typeof v === 'string' && projectName.has(v)) mapped.set(nameKey(k), v);
      else if (v !== null && v !== undefined && v !== '') throw invalid(`اختيار المشروع لـ «${k}» مش صحيح`, { field: 'projectMap' });
    }
    const distributes = canDistribute(a) || canTeam(a);
    const seen = new Map<string, number>();
    const out: RowResult[] = [];
    const unknown = new Map<string, { value: string; rows: number }>();
    let k = 0;
    const perPerson = new Map<string, number>();

    for (let i = 0; i < rows.length; i++) {
      const raw = rows[i] && typeof rows[i] === 'object' && !Array.isArray(rows[i]) ? rows[i] as Record<string, unknown> : {};
      const rowNo = Number.isInteger(raw.rowNo) && (raw.rowNo as number) > 0 ? raw.rowNo as number : rowOffset + i + 1;
      const reject = (reason: string) => { out.push({ row: rowNo, status: 'rejected', reason }); };
      const fullName = text(raw.fullName), phone = text(raw.phone);
      if (fullName.length < 2) { reject(fullName ? 'الاسم قصير (حرفين على الأقل)' : 'الاسم فاضي'); continue; }
      if (fullName.length > 120) { reject('الاسم أطول من 120 حرف'); continue; }
      const norm = phoneNorm(phone);
      if (!phone) { reject('رقم الموبايل فاضي'); continue; }
      if (norm.length < 7) { reject(`رقم الموبايل «${phone}» ناقص أو مش رقم`); continue; }
      if (norm.length > 15) { reject(`رقم الموبايل «${phone}» أطول من رقم واحد (لو فيه رقمين حط التاني في «موبايل 2»)`); continue; }
      const budgetText = text(raw.budget);
      const budget = budgetText ? Number(budgetText.replace(/[٠-٩]/g, (c) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(c))).replace(/[,\s،]/g, '')) : NaN;
      if (budgetText && (!Number.isFinite(budget) || budget < 0)) { reject(`الميزانية «${budgetText}» مش رقم`); continue; }
      let x;
      try {
        x = readLead({ fullName, phone, email: text(raw.email), notes: text(raw.notes), kind,
          budget: budgetText ? budget : undefined, extraPhones: text(raw.phone2) ? [text(raw.phone2)] : [] });
      } catch (e: any) { reject(e?.message ?? 'بيانات الصف مش صحيحة'); continue; }
      const first = seen.get(norm);
      if (first !== undefined) { out.push({ row: rowNo, status: 'skipped', reason: `الرقم متكرر في الملف (زي صف ${first})` }); continue; }
      seen.set(norm, rowNo);

      // the project
      const pText = text(raw.project), pKey = nameKey(pText);
      let projectId: string | null = null, later = false;
      if (pText) {
        const m = mapped.get(pKey);
        if (LATER_KEYS.has(pKey) || m === LATER) later = true;
        else if (m) projectId = m;
        else if (projects.has(pKey)) projectId = projects.get(pKey)!;
        else if (legacy && defProject) projectId = defProject;
        else {
          const u = unknown.get(pKey) ?? { value: pText, rows: 0 };
          u.rows++; unknown.set(pKey, u);
          reject(`المشروع «${pText}» مش موجود في المشاريع — اختار له مشروع أو «هيتحدد بعد المكالمة»`);
          continue;
        }
      } else if (defProject) projectId = defProject;
      else if (defaultLater) later = true;
      else { reject('من غير مشروع — اختار مشروع للملف أو «هيتحدد بعد المكالمة»'); continue; }
      x.projectId = projectId;
      const cKey = nameKey(raw.channel);
      x.channelId = (cKey && channels.get(cKey)) || defChannel;
      x.campaignId = defCampaign;

      const dup = await findDuplicate(q, [x.phone, ...x.extraPhones]);
      if (dup && !distributes) { reject('الرقم ده موجود قبل كده كليد — الإضافة للي بيوزّع الليدز'); continue; }
      const projectLabel = later ? LATER : projectId ? projectName.get(projectId) ?? null : null;
      if (dryRun) { out.push({ row: rowNo, status: dup ? 'duplicate' : 'new', project: projectLabel }); continue; }

      await q.query('SAVEPOINT imp');
      try {
        const to = turn.length ? turn[k % turn.length] : null;
        const res = await insertLead(q, a, { ...x, projectPending: later }, to, now, 'import', ids);
        await q.query('RELEASE SAVEPOINT imp');
        if (res.to === to) k++;
        out.push({ row: rowNo, status: res.duplicate ? 'duplicate' : 'new', project: projectLabel });
        if (res.to && res.to !== a.id) perPerson.set(res.to, (perPerson.get(res.to) ?? 0) + 1);
      } catch (e: any) {
        await q.query('ROLLBACK TO SAVEPOINT imp');
        await q.query('RELEASE SAVEPOINT imp');
        reject(e?.message ?? 'خطأ');
      }
    }
    const count = (s: RowStatus) => out.filter((r) => r.status === s).length;
    const summary = {
      total: rows.length, created: count('new') + count('duplicate'), newLeads: count('new'), duplicates: count('duplicate'),
      skipped: count('skipped'), rejected: count('rejected'),
    };
    if (!dryRun) {
      for (const [to, n] of perPerson) {
        await notify(q, { to, type: 'lead_assigned', title: `اتوزع عليك ${n} ليد ${kind === 'cold' ? 'كولد' : 'فريش'}`, body: 'ابدأ كلّمهم',
          entity: 'lead', dedupeKey: `lead:import:${to}:${importKey ?? now.getTime()}` });
      }
    }
    return { ...summary, rows: out, unknownProjects: [...unknown.values()] };
  };

  if (dryRun) {
    // validation only — no lead is written (the preview never uses up a lead number)
    const r = await db.tx(run);
    return { status: 200, body: { dryRun: true, ...r, failed: r.rows.filter((x) => x.status !== 'new' && x.status !== 'duplicate').map((x) => ({ row: x.row, error: x.reason })) } };
  }

  if (legacy) {
    return db.tx(async (q) => {
      const r = await run(q);
      await audit(q, a.id, 'lead.import', 'lead', null, undefined, {
        legacy: true, total: r.total, created: r.created, duplicates: r.duplicates, skipped: r.skipped, rejected: r.rejected, failed: r.skipped + r.rejected });
      return { status: 201, body: { dryRun: false, ...r, failed: r.rows.filter((x) => x.status === 'rejected' || x.status === 'skipped').map((x) => ({ row: x.row, error: x.reason })) } };
    });
  }

  return db.tx(async (q) => {
    // the key first: a second request with it waits here until the first one ends, then reads its result
    const claimed = await one(q, `INSERT INTO lead_imports (import_key, actor_id, file_name, row_count, result, created_at)
        VALUES ($1, $2, $3, $4, '{}'::jsonb, $5) ON CONFLICT (import_key) DO NOTHING RETURNING import_key`, [importKey, a.id, fileName, rows.length, now]);
    if (!claimed) {
      const prev = await one(q, `SELECT actor_id, result FROM lead_imports WHERE import_key = $1`, [importKey]);
      if (!prev || prev.actor_id !== a.id) throw conflict('مفتاح الاستيراد ده مستخدم قبل كده');
      return { status: 200, body: { ...prev.result, replayed: true } };
    }
    const r = await run(q);
    const answer = { dryRun: false, ...r, failed: r.rows.filter((x) => x.status === 'rejected' || x.status === 'skipped').map((x) => ({ row: x.row, error: x.reason })) };
    // the stored copy (returned to a retry) keeps row numbers, outcomes and reasons — without the quoted cell values
    // (a phone number, a name …): no personal data is kept in lead_imports
    const bare = (t?: string) => t?.replace(/«[^»]*»/g, '«…»');
    const stored = { ...answer, rows: r.rows.map((x) => ({ ...x, reason: bare(x.reason) })), failed: answer.failed.map((f) => ({ ...f, error: bare(f.error) })),
      unknownProjects: r.unknownProjects };
    await q.query(`UPDATE lead_imports SET result = $2 WHERE import_key = $1`, [importKey, JSON.stringify(stored)]);
    await audit(q, a.id, 'lead.import', 'lead', null, undefined, {
      importKey, fileName, total: r.total, created: r.created, duplicates: r.duplicates, skipped: r.skipped, rejected: r.rejected, failed: r.skipped + r.rejected,
    });
    return { status: 201, body: answer };
  });
}
