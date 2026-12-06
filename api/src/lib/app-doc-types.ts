/**
 * قوالب مستندات التطبيق — the registry of the application's own printed documents whose layout an authorized person
 * may customize (migration 109, app-doc-templates.ts).
 *
 * Every entry was taken from a document the app already prints (app/lib/jph/...): its fields are exactly the values
 * that document already shows, from the same records, and its default layout repeats the built-in document's own
 * wording and order (nothing added: no clause, no figure). Until someone publishes a version of a type, the app keeps
 * printing the built-in document exactly as before.
 *
 * Values are not taken from the template or typed by the editor: the screen that prints the document hands over the
 * values it already shows (from the API's records), the server writes them in with the type's formats, and the words of
 * an amount (تفقيط) are computed here from the amount — never sent.
 *
 * To add a document type: add an entry here (key, names, category, the screen that prints it, its fields, a default
 * layout built from the document's current wording, samples for the preview) and, in the app, hand its values to
 * DocTemplates.print(...) where the document is printed (app/lib/jph/pages/doc_templates/doc_templates_api.dart).
 */
import { arabicWords, type FieldDef, type FieldFormat } from './project-form-fields.ts';
import type { FieldCatalog } from './project-form-html.ts';
import type { PageSettings } from './project-form-defaults.ts';

export const BLANK = '……';

export interface AppDocType {
  key: string;
  nameAr: string;
  nameEn: string;
  categoryAr: string;
  categoryEn: string;
  /** where the app prints it */
  printedFrom: string;
  /** the existing permission that lets someone print it (null: whoever can open that screen) */
  printPerm: string | null;
  groups: { key: string; nameAr: string }[];
  fields: (FieldDef & { description: string })[];
  /** fields computed on the server from another field (the words of an amount) */
  derived: Record<string, { from: string; how: 'words' }>;
  sample: Record<string, string | number>;
  html: string;
  page: PageSettings;
}

const D = (group: string, key: string, labelAr: string, format: FieldFormat, source: string, description: string) =>
  ({ key, group, labelAr, format, source, description });
/** a transparent pixel: an image field's place in the template until the value is written in */
const PH = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
const f = (key: string, label: string) => `<span class="va-field" data-field="${key}" contenteditable="false">${label}</span>`;

const PAGE = (top = 9, side = 11): PageSettings => ({
  size: 'A4', width: 210, height: 297, orientation: 'portrait', margins: { top, right: side, bottom: top, left: side },
  header: '', footer: '', pageNumbers: { enabled: false, position: 'center', format: 'n/N' }, fontFamily: 'Cairo', fontSize: 12.5, lineHeight: 1.5,
});

// ------------------------------------------------------------------ the parts the built-in vouchers share
// app/lib/jph/forms/payment_voucher_pdf.dart: a bordered voucher — the title in a box, the company's logo and name, the
// number / copy / date line, «label | value» rows with a line under each, three signatures («الاسم / التوقيع»), the
// company's name at the bottom; two copies on one A4 page («نسخة المستلم» / «نسخة الشركة») with «قص هنا» between them.
const COMPANY = [
  D('company', 'company_name', 'اسم الشركة', 'text', 'إعدادات الشركة', 'اسم الشركة كما في إعدادات الشركة'),
  D('company', 'company_logo', 'لوجو الشركة', 'image', 'إعدادات الشركة ← اللوجو', 'لوجو الشركة (أو اللوجو الأساسي لو مفيش)'),
];
const VOUCHER_COMMON = [
  D('voucher', 'ref_no', 'رقم الإيصال', 'text', 'رقم الحركة في الخزنة', 'رقم الحركة المسجل في الخزنة (نفس الرقم في السجل)'),
  D('voucher', 'date', 'التاريخ', 'date', 'تاريخ الحركة', 'تاريخ تنفيذ الحركة'),
  D('voucher', 'amount', 'المبلغ', 'money', 'مبلغ الحركة', 'المبلغ المسجل للحركة بالجنيه'),
  D('voucher', 'amount_words', 'المبلغ (تفقيط)', 'words', 'يُحسب من المبلغ', 'المبلغ بالحروف — يتحسب تلقائياً من المبلغ'),
];
const row = (k: string, v: string, cond?: string) =>
  `<tr${cond ? ` class="va-if" data-if="${cond}"` : ''}><td style="width:120px;padding:7px 8px;border-bottom:0.6px solid #888;font-weight:bold">${k}</td>` +
  `<td style="padding:7px 8px;border-bottom:0.6px solid #888">${v}</td></tr>`;
const AMOUNT_ROW = row('مبلغ وقدره', `${f('amount', 'المبلغ')} جنيه (${f('amount_words', 'المبلغ بالحروف')} جنيهاً مصرياً فقط لا غير)`);
const signers = (names: string[]) =>
  `<table style="width:100%;border-collapse:collapse;margin-top:14px"><tbody><tr>${names.map((n) =>
    `<td class="va-signature" style="text-align:center;vertical-align:top;padding:4px 10px"><b>${n}</b><br><br><br>` +
    `<div style="border-top:0.8px solid #000;margin:0 12px"></div><span style="font-size:10px;color:#555">الاسم / التوقيع</span></td>`).join('')}</tr></tbody></table>`;
const voucherCopy = (title: string, copy: string, rows: string, signNames: string[]) =>
  `<div style="border:1.2px solid #000;padding:14px">` +
  `<table style="width:100%;border-collapse:collapse"><tbody><tr>` +
  `<td style="vertical-align:middle"><span style="border:1px solid #000;padding:5px 14px;font-size:16px;font-weight:bold">${title}</span></td>` +
  `<td style="text-align:left;vertical-align:middle"><div style="text-align:center;display:inline-block"><img class="va-field-img" data-field="company_logo" alt="لوجو الشركة" style="width:120px;height:56px;object-fit:contain" src="${PH}"><br><b style="font-size:10.5px">${f('company_name', 'اسم الشركة')}</b></div></td>` +
  `</tr></tbody></table>` +
  `<table style="width:100%;border-collapse:collapse;margin-top:8px"><tbody><tr>` +
  `<td style="font-weight:bold">رقم: ${f('ref_no', 'رقم الإيصال')}</td><td style="text-align:center;font-weight:bold;font-size:11px;color:#555">${copy}</td>` +
  `<td style="text-align:left;font-weight:bold">التاريخ: ${f('date', 'التاريخ')}</td></tr></tbody></table>` +
  `<table style="width:100%;border-collapse:collapse;margin-top:6px"><tbody>${rows}</tbody></table>` +
  signers(signNames) +
  `<p style="text-align:center;font-size:10px;color:#555;margin:6px 0 0 0">${f('company_name', 'اسم الشركة')}</p></div>`;
const CUT = `<table style="width:100%;border-collapse:collapse;margin:12px 0"><tbody><tr><td style="border-top:1px dashed #777"></td>` +
  `<td style="width:50px;text-align:center;font-size:9px;color:#666">قص هنا</td><td style="border-top:1px dashed #777"></td></tr></tbody></table>`;
const twoCopies = (title: string, rows: string, signNames: string[]) =>
  voucherCopy(title, 'نسخة المستلم', rows, signNames) + CUT + voucherCopy(title, 'نسخة الشركة', rows, signNames);

const VOUCHER_GROUPS = [{ key: 'company', nameAr: 'الشركة' }, { key: 'voucher', nameAr: 'الإيصال' }, { key: 'parties', nameAr: 'الأطراف والسبب' }];
const SAMPLE_COMPANY = { company_name: 'فاليو جروب للتطوير العقاري', ref_no: '1042', date: '2026-12-01', amount: 2500 };

// ------------------------------------------------------------------ payslip (app/lib/jph/widgets/payslip_pdf.dart)
const EARN: [string, string, FieldFormat][] = [
  ['work_days', 'أيام الحضور', 'number'], ['absent_days', 'الغياب', 'number'], ['holidays', 'إجازات', 'number'], ['sick_days', 'مرضي', 'number'],
  ['late_hours', 'ساعات التأخير', 'number'], ['attend_salary', 'راتب الحضور', 'number'], ['commissions', 'عمولة المبيعات', 'number'],
  ['bonus', 'علاوة إضافية', 'number'],
];
const DEDUCT: [string, string, FieldFormat][] = [
  ['work_expenses', 'مصاريف العمل', 'number'], ['late_amount', 'خصم التأخير', 'number'], ['absent_deduction', 'خصم الغياب', 'number'],
  ['deduction', 'خصومات', 'number'], ['advance', 'السلف', 'number'], ['received', 'المبلغ المستلم', 'number'], ['arrears', 'المتأخرات', 'number'],
  ['due_salary', 'صافي الراتب المستحق', 'number'],
];
const slipTable = (cols: [string, string, FieldFormat][], strongLast: boolean) =>
  `<table style="width:100%;border-collapse:collapse;margin-top:8px;table-layout:fixed"><tbody>` +
  `<tr>${cols.map(([, l]) => `<td style="border:0.8px solid #666;background-color:#e6f4f1;color:#0f766e;font-weight:bold;font-size:9px;text-align:center;padding:5px 2px">${l}</td>`).join('')}</tr>` +
  `<tr>${cols.map(([k, l], i) => `<td style="border:0.8px solid #666;text-align:center;font-weight:bold;padding:6px 2px;${strongLast && i === cols.length - 1 ? 'background-color:#fff7e6;font-size:12px' : 'font-size:11px'}">${f(k, l)}</td>`).join('')}</tr>` +
  `</tbody></table>`;
const slip = (title: string, signatures: boolean) =>
  `<table style="width:100%;border-collapse:collapse"><tbody><tr><td style="font-size:18px;font-weight:bold;color:#0f766e">${title}</td>` +
  `<td style="text-align:left"><b style="font-size:13px">${f('company_name', 'اسم الشركة')}</b> <img class="va-field-img" data-field="company_logo" alt="لوجو الشركة" style="height:34px" src="${PH}"></td></tr>` +
  `<tr><td style="font-size:11px">الموظف: ${f('employee_name', 'اسم الموظف')}</td><td style="font-size:11px;text-align:left">عن شهر: ${f('month', 'الشهر')}</td></tr></tbody></table>` +
  `<hr style="border:0;border-top:1px solid #999">` + slipTable(EARN, false) + slipTable(DEDUCT, true) +
  `<p style="font-size:8px;color:#555;margin:4px 0 0 0">المبالغ بالجنيه المصري</p>` +
  (signatures ? `<table style="width:100%;border-collapse:collapse;margin-top:30px"><tbody><tr>${['توقيع الموظف', 'الموارد البشرية', 'الحسابات'].map((s) =>
    `<td class="va-signature" style="text-align:center;padding:0 10px"><div style="border-top:0.8px solid #555;margin:0 20px"></div><span style="font-size:10px">${s}</span></td>`).join('')}</tr></tbody></table>` : '');

export const APP_DOC_TYPES: AppDocType[] = [
  {
    key: 'voucher_expense', nameAr: 'إيصال صرف نقدية (مصروف)', nameEn: 'Cash payment voucher (expense)',
    categoryAr: 'الخزنة والحسابات', categoryEn: 'Treasury & accounting',
    printedFrom: 'الخزنة ← المصروفات ← طباعة الإيصال', printPerm: 'cash.receipt_print',
    groups: VOUCHER_GROUPS,
    fields: [...COMPANY, ...VOUCHER_COMMON,
      D('parties', 'beneficiary', 'صرفنا للسيد / ة', 'text', 'المصروف ← المستفيد', 'اسم اللي استلم الفلوس'),
      D('parties', 'category', 'بند المصروف', 'text', 'المصروف ← البند', 'بند المصروف (إيجار، فواتير …)'),
      D('parties', 'reason', 'السبب', 'text', 'المصروف ← السبب', 'سبب الصرف كما اتكتب في المصروف'),
      D('parties', 'payment_method', 'طريقة الصرف', 'text', 'المصروف ← الطريقة', 'نقداً أو تحويل بنكي'),
      D('parties', 'cashbox', 'الخزنة', 'text', 'المصروف ← الخزنة', 'خزنة المكتب أو خزنة المحاسب'),
      D('parties', 'notes', 'ملاحظات', 'text', 'المصروف ← ملاحظات', 'ملاحظات المصروف (لو موجودة)')],
    derived: { amount_words: { from: 'amount', how: 'words' } },
    sample: { ...SAMPLE_COMPANY, beneficiary: 'محمود السيد', category: 'إيجار', reason: 'إيجار شهر ديسمبر', payment_method: 'نقداً', cashbox: 'خزنة المكتب', notes: '' },
    html: twoCopies('إيصال صرف نقدية', row('صرفنا للسيد / ة', f('beneficiary', 'المستفيد')) + AMOUNT_ROW +
      row('وذلك عن', `${f('category', 'البند')} — ${f('reason', 'السبب')}`) + row('طريقة الصرف', `${f('payment_method', 'الطريقة')} — من ${f('cashbox', 'الخزنة')}`) +
      row('ملاحظات', f('notes', 'ملاحظات'), 'notes'), ['المستلم', 'المحاسب', 'المدير']),
    page: PAGE(),
  },
  {
    key: 'voucher_payout', nameAr: 'إيصال صرف (سلفة / مرتب / عمولة / مصاريف عمل)', nameEn: 'Payout voucher (advance / salary / commission / work expenses)',
    categoryAr: 'الخزنة والحسابات', categoryEn: 'Treasury & accounting',
    printedFrom: 'الخزنة ← حركة صرف لموظف ← طباعة الإيصال', printPerm: 'cash.receipt_print',
    groups: VOUCHER_GROUPS,
    fields: [...COMPANY, ...VOUCHER_COMMON,
      D('parties', 'payout_kind', 'نوع الصرف', 'text', 'حركة الصرف ← النوع', 'سلفة / مرتب / عمولة / مصاريف عمل'),
      D('parties', 'recipient_name', 'صرفنا للسيد / ة', 'text', 'حركة الصرف ← الموظف', 'اسم الموظف اللي استلم'),
      D('parties', 'purpose', 'وذلك عن', 'text', 'حركة الصرف ← النوع والشهر والملاحظة', 'النوع والشهر وملاحظة الحركة')],
    derived: { amount_words: { from: 'amount', how: 'words' } },
    sample: { ...SAMPLE_COMPANY, payout_kind: 'سلفة', recipient_name: 'أحمد عبد الله', purpose: 'سلفة — شهر 2026-12' },
    html: twoCopies(`إيصال صرف ${f('payout_kind', 'النوع')}`, row('صرفنا للسيد / ة', f('recipient_name', 'الموظف')) + AMOUNT_ROW +
      row('وذلك عن', f('purpose', 'وذلك عن')) + row('طريقة الصرف', 'نقداً — من خزنة المحاسب'), ['المستلم', 'المحاسب', 'المدير']),
    page: PAGE(),
  },
  {
    key: 'voucher_transfer', nameAr: 'إيصال تحويل نقدية بين الخزن', nameEn: 'Cash transfer voucher (between cashboxes)',
    categoryAr: 'الخزنة والحسابات', categoryEn: 'Treasury & accounting',
    printedFrom: 'الخزنة ← التحويلات ← طباعة الإيصال', printPerm: 'cash.receipt_print',
    groups: VOUCHER_GROUPS,
    fields: [...COMPANY, ...VOUCHER_COMMON,
      D('parties', 'from_box', 'من', 'text', 'التحويل ← من خزنة', 'الخزنة اللي خرجت منها الفلوس'),
      D('parties', 'to_box', 'إلى', 'text', 'التحويل ← إلى خزنة', 'الخزنة اللي دخلت فيها'),
      D('parties', 'reason', 'وذلك عن', 'text', 'التحويل ← السبب', 'سبب التحويل'),
      D('parties', 'executed_by', 'سلّمها', 'text', 'التحويل ← نفّذه', 'اللي سلّم الفلوس (لو مسجل)'),
      D('parties', 'received_by', 'استلمها', 'text', 'التحويل ← استلمه', 'اللي استلم الفلوس (لو مسجل)')],
    derived: { amount_words: { from: 'amount', how: 'words' } },
    sample: { ...SAMPLE_COMPANY, amount: 15000, from_box: 'خزنة المكتب', to_box: 'خزنة المحاسب', reason: 'تمويل خزنة المحاسب', executed_by: 'سامي حسن', received_by: 'منى علي' },
    html: twoCopies('إيصال تحويل نقدية', row('من', f('from_box', 'من')) + row('إلى', f('to_box', 'إلى')) + AMOUNT_ROW +
      row('وذلك عن', f('reason', 'السبب')) + row('سلّمها', f('executed_by', 'سلّمها'), 'executed_by') + row('استلمها', f('received_by', 'استلمها'), 'received_by'),
      ['المسلِّم', 'المستلم', 'المدير']),
    page: PAGE(),
  },
  {
    key: 'voucher_company', nameAr: 'إيصال صرف لشركة تسويق', nameEn: 'Marketing company payment voucher',
    categoryAr: 'الخزنة والحسابات', categoryEn: 'Treasury & accounting',
    printedFrom: 'المدفوعات ← شركات التسويق ← طباعة الإيصال', printPerm: 'finance.disburse',
    groups: VOUCHER_GROUPS,
    fields: [...COMPANY,
      D('voucher', 'date', 'التاريخ', 'date', 'يوم الطباعة', 'تاريخ الطباعة (الإيصال بيتطبع قبل الدفع)'),
      D('voucher', 'amount', 'المبلغ', 'money', 'المستحق للشركة', 'المبلغ المستحق للشركة عن الشهر'),
      D('voucher', 'amount_words', 'المبلغ (تفقيط)', 'words', 'يُحسب من المبلغ', 'المبلغ بالحروف — يتحسب تلقائياً من المبلغ'),
      D('parties', 'what', 'نوع المستحق', 'text', 'شركة التسويق ← نظام المحاسبة', 'راتب شركة تسويق / عمولة شركة تسويق'),
      D('parties', 'payee_company', 'صرفنا للسادة', 'text', 'شركة التسويق ← الاسم', 'اسم شركة التسويق'),
      D('parties', 'purpose', 'وذلك عن', 'text', 'الشهر ونوع المستحق', 'الراتب الثابت أو العمولة المستحقة والشهر')],
    derived: { amount_words: { from: 'amount', how: 'words' } },
    sample: { company_name: SAMPLE_COMPANY.company_name, date: '2026-12-01', amount: 30000, what: 'راتب شركة تسويق', payee_company: 'شركة النجاح للتسويق', purpose: 'الراتب الثابت — شهر 2026-11' },
    html: twoCopies(`إيصال صرف ${f('what', 'النوع')}`, row('صرفنا للسادة', f('payee_company', 'الشركة')) + AMOUNT_ROW +
      row('وذلك عن', f('purpose', 'وذلك عن')) + row('طريقة الصرف', 'نقداً'), ['المستلم عن الشركة', 'المحاسب', 'المدير']).replace(/رقم: <span[^>]*>رقم الإيصال<\/span>/g, 'رقم: '),
    page: PAGE(),
  },
  {
    key: 'payslip', nameAr: 'بيان راتب', nameEn: 'Salary statement (payslip)',
    categoryAr: 'الموارد البشرية والرواتب', categoryEn: 'HR & payroll',
    printedFrom: 'تقرير الحضور الشهري ← طباعة بيان الراتب', printPerm: 'employee.salary_read',
    groups: [{ key: 'company', nameAr: 'الشركة' }, { key: 'employee', nameAr: 'الموظف والشهر' }, { key: 'earn', nameAr: 'الحضور والمستحقات' }, { key: 'deduct', nameAr: 'الخصومات والصافي' }],
    fields: [...COMPANY,
      D('employee', 'employee_name', 'اسم الموظف', 'text', 'تقرير الحضور ← الموظف', 'الموظف اللي التقرير بتاعه'),
      D('employee', 'month', 'الشهر', 'text', 'تقرير الحضور ← الشهر', 'الشهر والسنة'),
      ...EARN.map(([k, l, fm]) => D('earn', k, l, fm, `تقرير الحضور الشهري ← ${l}`, `${l} كما في تقرير الحضور الشهري`)),
      ...DEDUCT.map(([k, l, fm]) => D('deduct', k, l, fm, `تقرير الحضور الشهري ← ${l}`, `${l} كما في تقرير الحضور الشهري`))],
    derived: {},
    sample: { company_name: SAMPLE_COMPANY.company_name, employee_name: 'أحمد عبد الله', month: 'نوفمبر 2026', work_days: 24, absent_days: 1, holidays: 4,
      sick_days: 0, late_hours: 2, attend_salary: 9600, commissions: 1500, bonus: 0, work_expenses: 200, late_amount: 80, absent_deduction: 400,
      deduction: 0, advance: 1000, received: 0, arrears: 0, due_salary: 9820 },
    html: slip('بيان راتب — نسخة الشركة', true) +
      `<table style="width:100%;border-collapse:collapse;margin:24px 0"><tbody><tr><td style="border-top:1px dashed #777"></td>` +
      `<td style="width:230px;text-align:center;font-size:9px;color:#555">قص هنا — الجزء ده يتحط في ظرف الراتب</td><td style="border-top:1px dashed #777"></td></tr></tbody></table>` +
      slip('بيان راتب — نسخة الموظف', false),
    page: PAGE(8, 8),
  },
];

export const APP_DOC_BY_KEY = new Map(APP_DOC_TYPES.map((t) => [t.key, t]));

/**
 * Documents the app prints that are NOT in the library yet, and why (shown in the library, so nothing is hidden).
 */
export const NOT_IN_LIBRARY: { nameAr: string; nameEn: string; categoryAr: string; printedFrom: string; reasonAr: string }[] = [
  { nameAr: 'استمارة حجز / استمارة تعاقد', nameEn: 'Booking / contract form', categoryAr: 'المشاريع', printedFrom: 'الوحدات الحصرية',
    reasonAr: 'لها قوالب لكل مشروع في «استمارات مشاريع» (والطباعة القديمة للحجز باقية زي ما هي).' },
  { nameAr: 'استمارة استلام عهدة', nameEn: 'Custody receipt', categoryAr: 'الموارد البشرية', printedFrom: 'الاستمارات ← استلام عهدة',
    reasonAr: 'بتتطبع على الأصل المعتمد نفسه (صورة من ملف الوورد الأصلي) وكل إيصال فاكر نسخة القالب بتاعه؛ تحويلها لقالب قابل للتعديل محتاج النص المعتمد مكتوب — مش هيتكتب من الصورة عشان مايتغيرش حرف.' },
  { nameAr: 'استمارة تعارف عميل', nameEn: 'Client introduction form', categoryAr: 'المبيعات', printedFrom: 'الاستمارات ← استمارة تعارف',
    reasonAr: 'بتتطبع على الأصل المعتمد نفسه (صورة) — نفس السبب.' },
  { nameAr: 'عرض سعر وحدة / عقار (إعادة بيع / إيجار)', nameEn: 'Unit / listing price quote', categoryAr: 'المبيعات', printedFrom: 'المشاريع الحصرية / الوساطة',
    reasonAr: 'أرقامه بتتحسب وتتعدل قبل الطباعة مباشرة (مقدم، دفعات، أقساط، إيجار وتأمين) — لسه ماتحولش لحقول.' },
  { nameAr: 'عرض سعر لعميل', nameEn: 'Lead price quote', categoryAr: 'المبيعات', printedFrom: 'العميل المحتمل ← عرض سعر',
    reasonAr: 'جدول أقساط بيتحسب على الموبايل — لسه ماتحولش لحقول.' },
  { nameAr: 'التقرير السنوي (تقفيل السنة)', nameEn: 'Year closing report', categoryAr: 'الحسابات', printedFrom: 'الحسابات ← تقفيل السنة',
    reasonAr: 'تقرير جداول بيانات متغيرة الطول، مش مستند بقالب ثابت.' },
  { nameAr: 'تقرير الموظف الشهري', nameEn: 'Employee monthly report', categoryAr: 'الموارد البشرية', printedFrom: 'التقارير',
    reasonAr: 'تقرير جداول بيانات متغيرة الطول، مش مستند بقالب ثابت.' },
];

// ------------------------------------------------------------------ writing the values
const group = (n: number) => {
  const i = Math.round(Math.abs(n)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (n < 0 ? '-' : '') + i;
};
const plainNum = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2));
/** dd/mm/yyyy, as the vouchers print it */
const slashDay = (v: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? v : `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
};

export function formatAppValue(def: FieldDef, v: string | number | null): string {
  if (v == null || v === '') return BLANK;
  const n = Number(v);
  switch (def.format) {
    case 'money': return Number.isFinite(n) ? group(n) : String(v);
    case 'words': return Number.isFinite(n) ? arabicWords(n) : String(v);
    case 'date': return slashDay(String(v));
    case 'number': case 'percent': return Number.isFinite(n) ? plainNum(n) : String(v);
    default: return String(v);
  }
}

export function catalogOf(t: AppDocType): FieldCatalog {
  return { byKey: new Map(t.fields.map((x) => [x.key, x])), format: formatAppValue };
}

/** the values for a document: only the type's fields; the derived ones computed here (never taken from the client) */
export function valuesOf(t: AppDocType, raw: Record<string, unknown>): Record<string, string | number | null> {
  const out: Record<string, string | number | null> = {};
  for (const fd of t.fields) {
    if (t.derived[fd.key]) continue;
    const v = raw[fd.key];
    if (v === undefined || v === null || v === '') { out[fd.key] = null; continue; }
    if (fd.format === 'image') { out[fd.key] = typeof v === 'string' && /^data:image\/(png|jpeg|gif|webp);base64,/.test(v) && v.length < 2_000_000 ? v : null; continue; }
    if (fd.format === 'money' || fd.format === 'number' || fd.format === 'percent') {
      const n = typeof v === 'number' ? v : Number(String(v).replace(/,/g, ''));
      out[fd.key] = Number.isFinite(n) ? n : null;
      continue;
    }
    out[fd.key] = String(v).slice(0, 1000);
  }
  for (const [k, d] of Object.entries(t.derived)) out[k] = out[d.from] == null ? null : Number(out[d.from]);
  return out;
}
