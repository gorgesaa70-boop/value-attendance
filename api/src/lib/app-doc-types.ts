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
  sample: Record<string, string | number | string[][]>;
  html: string;
  page: PageSettings;
}

const D = (group: string, key: string, labelAr: string, format: FieldFormat, source: string, description: string) =>
  ({ key, group, labelAr, format, source, description });
/** a 'table' field: rows of text under [columns] (a list whose length varies) */
const T = (group: string, key: string, labelAr: string, columns: string[], source: string, description: string) =>
  ({ key, group, labelAr, format: 'table' as FieldFormat, source, description, columns });
// a merge-field image's placeholder src (html-images.ts FIELD_SRC): filled when printed; no image is ever embedded
const PH = 'va-field:image';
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

// ------------------------------------------------------------------ price quote (app/lib/jph/forms/unit_quote_pdf.dart)
// One A4 page: the logo · «عرض سعر» and the project (or إعادة بيع / إيجار) · the property's badge, an orange rule, the
// property at a glance, then ONE of three plans — installments (المقدم، الدفعة التانية، المتبقي، خطة التقسيط، القسط
// الشهري), cash (السعر بالكامل) or a rental (شروط التأجير) — and the footer. Every figure is computed on the phone by
// UnitQuote from what the person typed in the quote dialog (exactly what the built-in quote prints) and handed over
// already written («6,739,200 مليون»): the template places them, it never computes or changes one.
const QUOTE_ORANGE = '#d97706', QUOTE_MUTED = '#6b7280', QUOTE_LINE = '#e5e7eb', QUOTE_SOFT = '#f8fafc', QUOTE_PURPLE = '#7e22ce';
const qSection = (title: string) =>
  `<p style="margin:18px 0 8px 0;font-size:12.5px;font-weight:bold;border-right:3px solid ${QUOTE_ORANGE};padding-right:6px">${title}</p>`;
const qTable = (rows: [string, string, string?, string?][], head?: string) =>
  `<table style="width:100%;border-collapse:collapse;table-layout:fixed"><tbody>` +
  (head ? `<tr style="background-color:${QUOTE_SOFT}"><td style="border:1px solid ${QUOTE_LINE};padding:9px 10px;font-size:11px;font-weight:bold">البيان</td>` +
    `<td style="border:1px solid ${QUOTE_LINE};padding:9px 10px;text-align:left;font-size:10px;color:${QUOTE_MUTED};font-weight:bold">${head}</td></tr>` : '') +
  rows.map(([k, v, color, cond]) => `<tr${cond ? ` class="va-if" data-if="${cond}"` : ''}><td style="border:1px solid ${QUOTE_LINE};padding:9px 10px;font-size:11px;font-weight:bold">${k}</td>` +
    `<td style="border:1px solid ${QUOTE_LINE};padding:9px 10px;text-align:left;font-size:12.5px;font-weight:bold${color ? `;color:${color}` : ''}">${v}</td></tr>`).join('') +
  `</tbody></table>`;
const qGlance = (label: string, value: string, cond?: string) =>
  `<td${cond ? ` class="va-if" data-if="${cond}"` : ''} style="text-align:center;vertical-align:top;padding:0 4px">` +
  `<span style="font-size:9px;color:${QUOTE_MUTED}">${label}</span><br><b style="font-size:13px">${value}</b></td>`;
const qBox = (label: string, value: string, size = 13) =>
  `<td style="background-color:#ffffff;border:1px solid #f3e8ff;padding:8px 12px;vertical-align:top"><span style="font-size:9px;color:${QUOTE_PURPLE}">${label}</span><br>` +
  `<b style="font-size:${size}px;color:${QUOTE_PURPLE}">${value}</b></td>`;
const QUOTE_HTML =
  `<table style="width:100%;border-collapse:collapse"><tbody><tr>` +
  `<td style="width:140px;vertical-align:middle"><img class="va-field-img" data-field="company_logo" alt="لوجو الشركة" style="height:40px;object-fit:contain" src="${PH}"><br>` +
  `<b style="font-size:11px">${f('company_name', 'اسم الشركة')}</b></td>` +
  `<td style="text-align:center;vertical-align:middle"><b style="font-size:18px">عرض سعر</b><br><b class="va-if" data-if="quote_subtitle" style="font-size:11.5px;color:${QUOTE_ORANGE}">${f('quote_subtitle', 'المشروع / إعادة بيع / إيجار')}</b></td>` +
  `<td style="width:140px;text-align:left;vertical-align:middle"><span style="display:inline-block;background-color:#fef3c7;border:1px solid #fcd34d;border-radius:12px;padding:5px 12px;font-size:9.5px;font-weight:bold;color:#b45309">${f('unit_name', 'الوحدة / العقار')}</span></td>` +
  `</tr></tbody></table>` +
  `<div style="height:2.5px;background-color:${QUOTE_ORANGE};margin:10px 0 16px 0"></div>` +
  `<table style="width:100%;border-collapse:collapse;background-color:${QUOTE_SOFT};border:1px solid ${QUOTE_LINE}"><tbody><tr>` +
  qGlance(f('unit_label', 'بيان الوحدة / العقار'), f('unit_name', 'الوحدة / العقار')) +
  qGlance('إجمالي المساحة', f('area', 'المساحة'), 'area') + qGlance('التشطيب', f('finishing', 'التشطيب'), 'finishing') +
  qGlance('سعر المتر', `<span style="color:#b45309">${f('meter_price', 'سعر المتر')}</span>`, 'meter_price') +
  qGlance(f('price_label', 'عنوان السعر'), `<span style="color:#b45309">${f('price', 'السعر')}</span>`) +
  `</tr></tbody></table>` +
  `<p class="va-if" data-if="address" style="margin:6px 0 0 0;font-size:10px;color:${QUOTE_MUTED}">العنوان: ${f('address', 'العنوان')}</p>` +
  // a rental
  `<div class="va-if" data-if="plan_rental">` + qSection('شروط التأجير') + qTable([
    ['إيجار شهري', f('monthly_rent', 'الإيجار الشهري')],
    [f('rent_every_label', 'الدفع كل …'), f('rent_payment', 'قيمة الدفعة')],
    [f('insurance_label', 'التأمين (… شهور)'), f('insurance', 'التأمين'), undefined, 'insurance'],
    ['أول دفعة عند التعاقد', f('first_payment', 'أول دفعة'), '#dc2626'],
    ['مدة العقد', f('contract_years', 'مدة العقد')],
    ['إجمالي إيجار السنة', f('yearly_rent', 'إيجار السنة'), '#16a34a'],
  ], 'القيمة') + `</div>` +
  // cash
  `<div class="va-if" data-if="plan_cash">` + qSection('طريقة السداد') +
  qTable([['كاش — السعر بالكامل', f('cash_total', 'السعر بالكامل'), '#16a34a']], 'القيمة المدفوعة') + `</div>` +
  // installments
  `<div class="va-if" data-if="plan_installments">` + qSection('تفاصيل الدفعات والمقدم') + qTable([
    [f('down_label', 'المقدم (…%)'), f('down', 'المقدم')],
    [f('second_label', 'بعد … شهور (…%)'), f('second', 'الدفعة التانية'), undefined, 'second'],
    ['المبلغ المتبقي', f('remaining', 'المبلغ المتبقي'), '#dc2626'],
  ], 'القيمة المدفوعة') +
  `<div style="background-color:#faf5ff;border:1px solid #e9d5ff;padding:12px;margin-top:16px">` +
  `<p style="margin:0 0 8px 0;font-size:12px;font-weight:bold;color:${QUOTE_PURPLE}">${f('plan_title', 'خطة التقسيط (على … - عدد … قسط)')}</p>` +
  `<table style="width:100%;border-collapse:separate;border-spacing:8px 0"><tbody><tr>${qBox('مدة التقسيط', f('plan_years', 'مدة التقسيط'))}${qBox('عدد الدفعات', f('plan_count', 'عدد الدفعات'))}</tr></tbody></table>` +
  `<table style="width:100%;border-collapse:separate;border-spacing:8px 8px"><tbody><tr>${qBox(f('installment_label', 'القسط كل …'), f('installment', 'قيمة القسط'), 17)}</tr></tbody></table></div>` +
  qSection('القسط الشهري') + qTable([['كل شهر', f('monthly', 'القسط الشهري'), '#16a34a']]) + `</div>` +
  `<table style="width:100%;border-collapse:collapse;margin-top:40px;border-top:0.8px solid ${QUOTE_LINE}"><tbody><tr>` +
  `<td style="padding-top:6px;font-size:8.5px;color:${QUOTE_MUTED}">عرض سعر ${f('unit_name', 'الوحدة / العقار')}</td>` +
  `<td style="padding-top:6px;font-size:8.5px;color:${QUOTE_MUTED};text-align:left">صفحة 1 من 1</td></tr></tbody></table>`;
const Q = (group: string, key: string, labelAr: string, description: string, format: FieldFormat = 'text') =>
  D(group, key, labelAr, format, 'نافذة عرض السعر (UnitQuote)', description);

// ------------------------------------------------------------------ custody receipts / client introduction
// app/lib/jph/forms/custody_receipt_pdf.dart prints these on the approved original itself (an image of the Word file,
// assets/forms/<form>/v1/template.png) with the entered data on its dotted lines. Their default layout here is the
// approved original's own text, taken word for word from assets/forms/<form>/v1/original.docx (word/document.xml) —
// not retyped from the image; the dotted lines are the fields. A tick box is a field holding ☑ or ☐, decided on the
// phone from the saved receipt (the same choice the built-in ticks).
const tick = (k: string, label: string) => `${f(k, '☐')} ${label}`;
const line = (label: string, v: string) => `<p style="margin:2px 0">- ${label}: ${v}</p>`;
const list = (items: string[]) => items.map((x, i) => `<p style="margin:2px 0">${i + 1}. ${x}</p>`).join('');
const sec = (t: string) => `<p style="margin:10px 0 4px 0;font-weight:bold">${t}</p>`;
const custodyHtml = (laptop: boolean) => {
  const dev = laptop ? 'الكمبيوتر المحمول' : 'الهاتف المحمول';
  const devShort = laptop ? 'الكمبيوتر محمول' : 'الهاتف';
  return `<p style="text-align:center;font-size:15px;font-weight:bold;margin:0 0 10px 0">استمارة تسليم واستلام عهدة ${laptop ? 'كمبيوتر محمول' : 'هاتف محمول'}</p>` +
  sec('أولًا: بيانات الموظف') +
  line('اسم الموظف', f('employee_name', 'اسم الموظف')) +
  `<p style="margin:2px 0">- الرقم الوظيفي: ${f('employee_code', 'الرقم الوظيفي')} &nbsp;&nbsp;&nbsp; - المسمى الوظيفي: ${f('job_title', 'المسمى الوظيفي')}</p>` +
  line('القسم / الإدارة', f('department', 'القسم / الإدارة')) + line('المدير المباشر', f('direct_manager', 'المدير المباشر')) +
  line('تاريخ استلام العهدة', f('receipt_date', 'تاريخ الاستلام')) +
  sec(laptop ? 'ثانيًا: بيانات كمبيوتر محمول' : 'ثانيًا: بيانات الهاتف المحمول') +
  (laptop
    ? `<p style="margin:2px 0">- نوع / الماركة: ${f('brand', 'الماركة')} &nbsp;&nbsp;&nbsp; - سريل الجهاز / SN: ${f('serial_no', 'السريل')}</p>`
    : `<p style="margin:2px 0">- نوع / الماركة: ${f('brand', 'الماركة')} &nbsp;&nbsp;&nbsp; - رقم الجهاز / IMEI: ${f('imei', 'IMEI')}</p>` + line('رقم الخط', f('line_number', 'رقم الخط'))) +
  `<p style="margin:2px 0">- حالة الجهاز عند التسليم: ${tick('cond_new', 'جديد')} ${tick('cond_used_good', 'مستعمل بحالة جيدة')} ${tick('cond_other', 'أخرى')}: ${f('condition_other', 'أخرى')}</p>` +
  `<p style="margin:2px 0">- الملحقات المسلمة:</p>` +
  `<p style="margin:2px 0 2px 0;padding-right:14px">- ${tick('acc_charger', 'الشاحن')} &nbsp;&nbsp;&nbsp; - ${tick('acc_cable', 'كابل الشحن')}</p>` +
  (laptop ? '' : `<p style="margin:2px 0;padding-right:14px">- ${tick('acc_case', 'جراب')} &nbsp;&nbsp;&nbsp; - ${tick('acc_headset', 'سماعة')}</p>`) +
  `<p style="margin:2px 0;padding-right:14px">- ${tick('acc_other', 'أخرى')}: ${f('accessories_other', 'ملحقات أخرى')}</p>` +
  sec('ثالثًا: الغرض من التسليم') +
  `<p style="margin:2px 0">تم تسليم ${laptop ? 'كمبيوتر محمول' : 'الهاتف المحمول'} للموظف لاستخدامه في أغراض العمل والمهام الوظيفية، بما يساعده على أداء مهامه والتواصل مع العملاء والزملاء والجهات المتعلقة بالعمل، وفقًا لطبيعة وظيفته وسياسات الشركة.</p>` +
  sec('رابعًا: التزامات الموظف') + `<p style="margin:2px 0">يلتزم الموظف بما يلي:</p>` +
  list([`المحافظة على ${dev} والعناية به واستخدامه بطريقة سليمة.`,
    `استخدام ${laptop ? 'الكمبيوتر المحمول' : 'الهاتف'} في إطار أغراض العمل المصرح بها.`,
    `عدم تسليم ${devShort} أو السماح باستخدامه من قِبل أي شخص آخر دون موافقة الشركة.`,
    'المحافظة على بيانات ومعلومات الشركة الموجودة على الجهاز وعدم مشاركتها مع أي جهة غير مصرح لها.',
    'عدم تحميل أو تثبيت برامج أو تطبيقات قد تعرض الجهاز أو بيانات الشركة للخطر، وفقًا لسياسات الشركة.',
    `إبلاغ المسؤول المختص فورًا في حالة فقد ${devShort} أو سرقته أو تعرضه للتلف أو العطل.`,
    'عدم إجراء أي تعديل جوهري على الجهاز أو أنظمة الحماية الخاصة به دون موافقة الشركة.',
    `رد ${laptop ? 'الكمبيوتر المحمول' : 'الهاتف'} وجميع ملحقاته عند طلب الشركة أو عند انتهاء علاقة العمل، وفقًا لإجراءات التسليم والاستلام المعمول بها.`]) +
  sec('خامسًا: الأحكام العامة') +
  list([`تظل ملكية ${dev} وجميع ملحقاته للشركة، ولا تنتقل ملكيتها إلى الموظف.`,
    'يقر الموظف بأنه استلم العهدة الموضحة أعلاه بالحالة المبينة في الاستمارة.',
    'يلتزم الموظف بالمحافظة على سرية أي بيانات أو معلومات تخص الشركة تكون موجودة على الجهاز.',
    'يعتبر هذا العقد بمثابة إقرار باستلام عهدة شخصية ، ويعمل به من تاريخ التوقيع .']) +
  sec('سادسًا: الإقرار والتوقيعات') +
  `<p style="margin:2px 0">أقر أنا الموقع أدناه بأنني استلمت العهدة الموضحة في هذه الاستمارة، وأتعهد بالمحافظة عليها واستخدامها وفقًا لسياسات الشركة، وردها عند طلبها أو عند انتهاء علاقة العمل.</p>` +
  `<p style="margin:6px 0 2px 0">اسم الموظف: ${f('sign_employee_name', 'اسم الموظف (التوقيع)')}</p>` +
  `<p class="va-signature" style="margin:2px 0">توقيع الموظف: ....................................................</p>` +
  `<p style="margin:2px 0">التاريخ: ${f('sign_date', 'تاريخ التوقيع')}</p>` +
  `<p style="margin:8px 0 2px 0">مسؤول العهدة / IT: ${f('custodian_name', 'مسؤول العهدة')}</p>` +
  `<p class="va-signature" style="margin:2px 0">التوقيع: ...........................................................</p>` +
  `<p style="margin:8px 0 2px 0">HR: ${f('hr_name', 'HR')}</p>` +
  `<p class="va-signature" style="margin:2px 0">التوقيع: ...........................................................</p>`;
};
const C = (group: string, key: string, labelAr: string, description: string, format: FieldFormat = 'text') =>
  D(group, key, labelAr, format, 'الاستمارة المحفوظة', description);
const TICK = (group: string, key: string, labelAr: string) => C(group, key, labelAr, `☑ لو متعلم عليها في الاستمارة، وإلا ☐`);
const custodyFields = (laptop: boolean) => [
  C('employee', 'employee_name', 'اسم الموظف', 'الموظف اللي استلم العهدة'),
  C('employee', 'employee_code', 'الرقم الوظيفي', 'الرقم الوظيفي'),
  C('employee', 'job_title', 'المسمى الوظيفي', 'المسمى الوظيفي'),
  C('employee', 'department', 'القسم / الإدارة', 'القسم / الإدارة'),
  C('employee', 'direct_manager', 'المدير المباشر', 'المدير المباشر'),
  C('employee', 'receipt_date', 'تاريخ استلام العهدة', 'تاريخ الاستلام', 'date'),
  C('device', 'brand', 'نوع / الماركة', 'نوع الجهاز / الماركة'),
  ...(laptop ? [C('device', 'serial_no', 'سريل الجهاز / SN', 'سريل الجهاز')]
    : [C('device', 'imei', 'رقم الجهاز / IMEI', 'IMEI'), C('device', 'line_number', 'رقم الخط', 'رقم الخط')]),
  TICK('device', 'cond_new', 'حالة الجهاز: جديد'), TICK('device', 'cond_used_good', 'حالة الجهاز: مستعمل بحالة جيدة'),
  TICK('device', 'cond_other', 'حالة الجهاز: أخرى'), C('device', 'condition_other', 'حالة أخرى', 'وصف الحالة لو «أخرى»'),
  TICK('device', 'acc_charger', 'الشاحن'), TICK('device', 'acc_cable', 'كابل الشحن'),
  ...(laptop ? [] : [TICK('device', 'acc_case', 'جراب'), TICK('device', 'acc_headset', 'سماعة')]),
  TICK('device', 'acc_other', 'ملحقات أخرى'), C('device', 'accessories_other', 'ملحقات أخرى', 'الملحقات الأخرى لو موجودة'),
  C('signatures', 'sign_employee_name', 'اسم الموظف (الإقرار)', 'الاسم في خانة الإقرار'),
  C('signatures', 'sign_date', 'تاريخ التوقيع', 'تاريخ التوقيع', 'date'),
  C('signatures', 'custodian_name', 'مسؤول العهدة / IT', 'مسؤول العهدة'),
  C('signatures', 'hr_name', 'HR', 'الموارد البشرية'),
];
const CUSTODY_GROUPS = [{ key: 'employee', nameAr: 'بيانات الموظف' }, { key: 'device', nameAr: 'بيانات الجهاز' }, { key: 'signatures', nameAr: 'الإقرار والتوقيعات' }];
const CUSTODY_SAMPLE = { employee_name: 'أحمد عبد الله', employee_code: '1024', job_title: 'مسؤول مبيعات', department: 'المبيعات', direct_manager: 'سامي حسن',
  receipt_date: '2026-12-01', brand: 'Samsung A55', cond_new: '☑', cond_used_good: '☐', cond_other: '☐', acc_charger: '☑', acc_cable: '☑', acc_other: '☐',
  sign_employee_name: 'أحمد عبد الله', sign_date: '2026-12-01', custodian_name: 'منى علي', hr_name: 'هبة محمود' };
// assets/forms/client_intro/v1/original.docx, word for word (the date and phone samples «00\00\0000» / «00000000000» are the fields;
// the original's repeated «☐سكني» box is kept as it is printed — an empty box, the tick goes on the first one)
const CLIENT_INTRO_HTML =
  `<p style="margin:0 0 10px 0">التاريخ: ${f('date', 'التاريخ')} &nbsp;&nbsp;&nbsp;&nbsp; اسم مسؤول المبيعات: ${f('sales_name', 'مسؤول المبيعات')}</p>` +
  `<p style="margin:10px 0 4px 0;font-weight:bold;text-decoration:underline">بيانات العميل :</p>` +
  `<p style="margin:2px 0;padding-right:36px">اسم العميل : ${f('client_name', 'اسم العميل')}</p>` +
  `<p style="margin:2px 0;padding-right:36px">رقم الهاتف : ${f('phone', 'رقم الهاتف')}</p>` +
  `<p style="margin:2px 0;padding-right:36px">رقم الواتساب : ${f('whatsapp', 'رقم الواتساب')}</p>` +
  `<p style="margin:2px 0;padding-right:36px">الوظيفة \\ مجال العمل: ${f('job', 'الوظيفة')}</p>` +
  `<p style="margin:2px 0;padding-right:36px">محل الإقامة : ${f('residence', 'محل الإقامة')}</p>` +
  `<p style="margin:10px 0 4px 0;font-weight:bold;text-decoration:underline">ما نوع العقار الذي تبحث عنه والغرض منه ؟</p>` +
  `<p style="margin:2px 0;padding-right:36px">${tick('pt_residential', 'سكني')} &nbsp; ${tick('pt_commercial', 'تجاري')} &nbsp; ☐سكني</p>` +
  `<p style="margin:2px 0;padding-right:36px">${tick('pt_administrative', 'إداري')} &nbsp; ${tick('pt_medical', 'طبي')} &nbsp; ${tick('pt_operational', 'تشغيل')}</p>` +
  `<p style="margin:2px 0;padding-right:36px">${tick('pt_other', 'أخري')}: ${f('property_other', 'نوع آخر')}</p>`;

// assets/forms/confidentiality/v1/original.docx (إقرار وتعهد سرية المعلومات), word for word (word/document.xml): the dotted
// lines are the fields; the signatures, the fingerprint and the company's stamp stay for the paper.
const CONFIDENTIALITY_HTML =
  `<p style="text-align:center;font-size:15px;font-weight:bold;margin:0 0 10px 0">إقرار وتعهد نهائي بالمحافظة على سرية المعلومات والبيانات<br>وأسرار العمل وعدم الإفشاء أو الاستغلال</p>` +
  `<p style="margin:10px 0 4px 0;font-weight:bold">أولاً: بيانات الموظف</p>` +
  `<p style="margin:2px 0">الاسم بالكامل: ${f('employee_name', 'الاسم بالكامل')}</p>` +
  `<p style="margin:2px 0">الرقم القومي: ${f('national_id', 'الرقم القومي')}</p>` +
  `<p style="margin:2px 0">الوظيفة: ${f('job_title', 'الوظيفة')}</p>` +
  `<p style="margin:2px 0">الإدارة / القسم: ${f('department', 'الإدارة / القسم')}</p>` +
  `<p style="margin:2px 0">تاريخ بدء العمل: ${f('start_date', 'تاريخ بدء العمل')}</p>` +
  `<p style="margin:2px 0">كود الموظف: ${f('employee_code', 'كود الموظف')}</p>` +
  `<p style="margin:2px 0">أقر أنا الموقع أدناه، بكامل إرادتي وأهليتي القانونية، بأنني قد اطلعت أو سأطلع بحكم عملي لدى شركة Value Square للتسويق العقاري (ويشار إليها فيما بعد بـ«الشركة») على معلومات وبيانات ومستندات وأسرار تجارية وإدارية ومالية وفنية تخص الشركة وعملاءها ومشروعاتها وشركاءها، وأتعهد وألتزم التزاماً صريحاً ونهائياً بما يلي:</p>` +
  `<p style="margin:10px 0 4px 0;font-weight:bold">البند الأول: الالتزام المطلق بالسرية</p>` +
  `<p style="margin:2px 0">أتعهد بالمحافظة على السرية التامة والمطلقة لجميع المعلومات والبيانات والمستندات التي تخص الشركة، سواء وصلت إليّ بصورة مباشرة أو غير مباشرة، وسواء كانت مكتوبة أو شفهية أو ورقية أو إلكترونية أو مرئية أو مسجلة أو محفوظة على أي وسيط.</p>` +
  `<p style="margin:2px 0">ويُحظر عليّ إفشاء أو نشر أو نقل أو تداول أو تسريب أو إتاحة أي معلومات تخص الشركة لأي شخص أو جهة خارج نطاق العمل المصرح به، دون موافقة كتابية مسبقة من الإدارة المختصة.</p>` +
  `<p style="margin:10px 0 4px 0;font-weight:bold">البند الثاني: نطاق المعلومات السرية</p>` +
  `<p style="margin:2px 0">يشمل هذا التعهد، على سبيل المثال لا الحصر:</p>` +
  `<p style="margin:2px 0">1. بيانات العملاء وأسماؤهم وأرقام هواتفهم وعناوينهم وبيانات التواصل معهم واحتياجاتهم.</p>` +
  `<p style="margin:2px 0">2. قواعد بيانات العملاء والعملاء المحتملين والعملاء السابقين.</p>` +
  `<p style="margin:2px 0">3. أسعار العقارات والوحدات وأسعار البيع والشراء والخصومات والعمولات.</p>` +
  `<p style="margin:2px 0">4. العقود والاتفاقيات والمفاوضات والعروض المقدمة للعملاء والموردين والشركاء.</p>` +
  `<p style="margin:2px 0">5. بيانات المبيعات والحجوزات والتحصيلات والإيرادات والمصروفات والأرباح.</p>` +
  `<p style="margin:2px 0">6. الخطط التسويقية والإعلانية والحملات الحالية والمستقبلية ونتائجها.</p>` +
  `<p style="margin:2px 0">7. بيانات الموظفين والرواتب والعمولات والحوافز والتقييمات.</p>` +
  `<p style="margin:2px 0">8. الخطط الإدارية والتشغيلية والاستراتيجيات التجارية.</p>` +
  `<p style="margin:2px 0">9. بيانات المشروعات والمخططات والتصميمات والمعلومات الفنية.</p>` +
  `<p style="margin:2px 0">10. كلمات المرور وأكواد الدخول وحسابات البريد الإلكتروني والأنظمة والبرامج.</p>` +
  `<p style="margin:2px 0">11. التقارير الداخلية والمراسلات ومحاضر الاجتماعات والقرارات الإدارية.</p>` +
  `<p style="margin:2px 0">12. أي معلومات تخص الشركة أو عملاءها أو شركاءها لم يتم الإعلان عنها رسمياً.</p>` +
  `<p style="margin:2px 0">وتظل المعلومات سرية حتى لو لم تحمل عبارة «سري» أو «خاص»، متى كانت طبيعتها أو ظروف تداولها تقتضي الحفاظ على سريتها.</p>` +
  `<p style="margin:10px 0 4px 0;font-weight:bold">البند الثالث: حظر التسريب والنسخ والتصوير</p>` +
  `<p style="margin:2px 0">أتعهد بعدم القيام، بصورة مباشرة أو غير مباشرة، بأي من الأفعال التالية دون تصريح كتابي:</p>` +
  `<p style="margin:2px 0">1. تصوير أو نسخ أو تحميل أو استخراج أي بيانات أو مستندات تخص الشركة.</p>` +
  `<p style="margin:2px 0">2. إرسال ملفات أو بيانات الشركة إلى البريد الشخصي أو الهاتف الشخصي أو أي حساب خارجي.</p>` +
  `<p style="margin:2px 0">3. نقل بيانات العملاء أو أرقامهم إلى أي جهاز أو تطبيق أو وسيط تخزين غير مصرح به.</p>` +
  `<p style="margin:2px 0">4. الاحتفاظ بنسخ من قواعد البيانات أو المستندات بعد انتهاء الحاجة الوظيفية إليها.</p>` +
  `<p style="margin:2px 0">5. مشاركة المعلومات عبر WhatsApp أو Telegram أو Facebook أو أي منصة تواصل أو تخزين سحابي خارج الأنظمة المعتمدة.</p>` +
  `<p style="margin:2px 0">6. تسجيل المحادثات أو الاجتماعات أو تصوير شاشات العمل بقصد الاحتفاظ بمعلومات الشركة أو نقلها دون تصريح.</p>` +
  `<p style="margin:2px 0">7. تمكين أي شخص آخر من الدخول إلى حساباتي أو أجهزة الشركة باستخدام صلاحياتي.</p>` +
  `<p style="margin:2px 0">8. حذف أو تعديل أو إخفاء أو إتلاف أي بيانات أو مستندات تخص الشركة بقصد الإضرار بها أو إخفاء واقعة تسريب.</p>` +
  `<p style="margin:10px 0 4px 0;font-weight:bold">البند الرابع: حظر الاستغلال الشخصي والتجاري</p>` +
  `<p style="margin:2px 0">أتعهد بعدم استخدام أي معلومة أو بيانات حصلت عليها من خلال عملي لتحقيق منفعة شخصية أو تجارية، سواء لنفسي أو للغير. ويشمل ذلك:</p>` +
  `<p style="margin:2px 0">1. استغلال بيانات العملاء للتواصل معهم لحسابي الشخصي أو لحساب جهة أخرى.</p>` +
  `<p style="margin:2px 0">2. تحويل العملاء أو توجيههم إلى منافسين أو شركات أخرى.</p>` +
  `<p style="margin:2px 0">3. استخدام أسعار الشركة أو عروضها أو عمولاتها لتحقيق مكاسب خارج إطار عملي.</p>` +
  `<p style="margin:2px 0">4. استغلال علاقات الشركة أو بيانات مشروعاتها أو فرصها التجارية لمصلحتي أو لمصلحة الغير.</p>` +
  `<p style="margin:2px 0">5. تقديم أو بيع أو تبادل قواعد بيانات العملاء أو المعلومات الداخلية مع أي جهة.</p>` +
  `<p style="margin:2px 0">6. استخدام المعلومات السرية لتأسيس أو دعم نشاط منافس أو مساعدة أي منافس للشركة.</p>` +
  `<p style="margin:2px 0">ويُعد أي استخدام غير مصرح به للمعلومات السرية مخالفة مستقلة لهذا التعهد، حتى لو لم يثبت حدوث تسريب علني للمعلومات.</p>` +
  `<p style="margin:10px 0 4px 0;font-weight:bold">البند الخامس: عدم الإفشاء بعد انتهاء علاقة العمل</p>` +
  `<p style="margin:2px 0">أقر بأن التزامي بالمحافظة على أسرار الشركة لا ينتهي بانتهاء عملي أو استقالتي أو فصلي أو انتهاء عقدي لأي سبب.</p>` +
  `<p style="margin:2px 0">وأتعهد بعدم إفشاء أو استغلال المعلومات السرية بعد انتهاء العلاقة الوظيفية، ويظل هذا الالتزام سارياً دون حد زمني بالنسبة للأسرار التجارية والمعلومات التي تظل سرية بطبيعتها، وبالنسبة لباقي المعلومات طالما لم تصبح متاحة للجمهور بطريقة مشروعة.</p>` +
  `<p style="margin:2px 0">كما أتعهد بعدم الاحتفاظ بأي مستندات أو بيانات أو نسخ إلكترونية تخص الشركة بعد انتهاء عملي، وتسليم جميع ما بحوزتي منها فور طلب الشركة.</p>` +
  `<p style="margin:10px 0 4px 0;font-weight:bold">البند السادس: الإبلاغ الفوري عن أي تسريب</p>` +
  `<p style="margin:2px 0">أتعهد بإبلاغ الإدارة فور علمي بأي واقعة أو محاولة تسريب أو فقدان أو اختراق أو وصول غير مصرح به إلى معلومات الشركة، سواء صدرت مني أو من أي موظف آخر أو طرف خارجي.</p>` +
  `<p style="margin:2px 0">وألتزم بالتعاون الكامل في التحقيقات الداخلية وتقديم المعلومات اللازمة لتحديد مصدر الواقعة وحصر الأضرار، وعدم إخفاء أي دليل أو التلاعب به أو إتلافه.</p>` +
  `<p style="margin:2px 0">ويُعد الامتناع المتعمد عن الإبلاغ عن واقعة تسريب معلومة جوهرية مخالفة مستقلة متى ثبتت المسؤولية عنها وفقاً للقانون.</p>` +
  `<p style="margin:10px 0 4px 0;font-weight:bold">البند السابع: مسؤولية المحافظة على الأجهزة والحسابات</p>` +
  `<p style="margin:2px 0">أتعهد بالمحافظة على جميع الأجهزة والحسابات والبرامج ووسائل الدخول التي تسلمها لي الشركة، وعدم مشاركة كلمات المرور أو أكواد التحقق أو صلاحيات الدخول مع أي شخص.</p>` +
  `<p style="margin:2px 0">كما ألتزم باستخدام أنظمة الشركة للأغراض الوظيفية المصرح بها فقط، وعدم محاولة تجاوز صلاحيات الوصول أو استخراج بيانات لا تدخل ضمن اختصاصاتي.</p>` +
  `<p style="margin:10px 0 4px 0;font-weight:bold">البند الثامن: المخالفات الجسيمة والمسؤولية القانونية</p>` +
  `<p style="margin:2px 0">أقر بعلمي الكامل بأن الإخلال بأي من الالتزامات الواردة بهذا الإقرار يُعد مخالفة جسيمة، ويمنح الشركة الحق في اتخاذ جميع الإجراءات القانونية المتاحة، بحسب طبيعة المخالفة وثبوتها، بما في ذلك:</p>` +
  `<p style="margin:2px 0">1. إجراء التحقيق الإداري واتخاذ الجزاءات التأديبية المقررة قانوناً ولائحة الشركة.</p>` +
  `<p style="margin:2px 0">2. المطالبة بإنهاء علاقة العمل أو الفصل متى توافرت شروطه وإجراءاته القانونية.</p>` +
  `<p style="margin:2px 0">3. المطالبة بالتعويض عن جميع الأضرار المادية والتجارية التي تثبت علاقتها بالمخالفة.</p>` +
  `<p style="margin:2px 0">4. المطالبة بالتعويض عن الأضرار المعنوية متى توافرت شروطه القانونية.</p>` +
  `<p style="margin:2px 0">5. اتخاذ الإجراءات المدنية والجنائية اللازمة أمام الجهات المختصة متى شكل الفعل جريمة يعاقب عليها القانون.</p>` +
  `<p style="margin:2px 0">6. اتخاذ الإجراءات القانونية اللازمة لوقف استمرار الإفشاء أو الاستغلال أو تداول البيانات.</p>` +
  `<p style="margin:2px 0">ولا يخل ذلك بأي مسؤولية أخرى مقررة بموجب القوانين المصرية السارية، بما فيها قانون العمل رقم 14 لسنة 2025 وقانون حماية البيانات الشخصية رقم 151 لسنة 2020، بحسب نطاق انطباق كل منهما.</p>` +
  `<p style="margin:10px 0 4px 0;font-weight:bold">البند التاسع: التعويض عن الأضرار</p>` +
  `<p style="margin:2px 0">أقر بأن أي تسريب أو إفشاء أو استغلال غير مشروع لمعلومات الشركة قد يترتب عليه أضرار مالية وتجارية جسيمة، وفقدان عملاء وفرص تعاقدية والإضرار بسمعة الشركة ومركزها التنافسي.</p>` +
  `<p style="margin:2px 0">وألتزم بتحمل المسؤولية القانونية عن الأضرار التي يثبت أن فعلي أو امتناعي المخالف لهذا التعهد قد تسبب فيها، مع حق الشركة في المطالبة بالتعويض القضائي المناسب، وفقاً للقانون.</p>` +
  `<p style="margin:2px 0">ولا يُعد هذا البند إعفاءً من إثبات المخالفة والضرر وعلاقة السببية حيث يتطلب القانون ذلك.</p>` +
  `<p style="margin:10px 0 4px 0;font-weight:bold">البند العاشر: رد جميع ممتلكات ومعلومات الشركة</p>` +
  `<p style="margin:2px 0">أتعهد فور انتهاء عملي أو عند طلب الشركة بما يلي:</p>` +
  `<p style="margin:2px 0">1. تسليم جميع الملفات والمستندات والأجهزة والوسائط التي تخص الشركة.</p>` +
  `<p style="margin:2px 0">2. إعادة أي نسخ ورقية أو إلكترونية من بيانات الشركة.</p>` +
  `<p style="margin:2px 0">3. عدم الاحتفاظ بأي نسخة شخصية من قواعد بيانات العملاء أو المستندات الداخلية.</p>` +
  `<p style="margin:2px 0">4. تسليم جميع كلمات المرور ووسائل الدخول المملوكة للشركة وفق إجراءاتها الأمنية.</p>` +
  `<p style="margin:2px 0">5. التعاون في إلغاء صلاحياتي على أنظمة الشركة وتسليم العهدة وإثبات ذلك كتابة.</p>` +
  `<p style="margin:10px 0 4px 0;font-weight:bold">البند الحادي عشر: الإقرار النهائي</p>` +
  `<p style="margin:2px 0">أقر بأنني قرأت جميع بنود هذا الإقرار وفهمت مضمونها وآثارها القانونية، وأنني أوقع عليه بإرادتي الحرة دون إكراه، وأتعهد بالالتزام الكامل بجميع ما ورد فيه طوال فترة عملي وبعد انتهائها وفقاً للمدد والأحكام الموضحة أعلاه.</p>` +
  `<p style="margin:2px 0">كما أقر بأن عدم علمي بكون إحدى المعلومات سرية لا يعفيني من المسؤولية متى كانت طبيعتها أو التعليمات المعلنة تقتضي الحفاظ على سريتها، وثبت توافر أركان المسؤولية القانونية.</p>` +
  `<p style="margin:2px 0">ويُحرر هذا الإقرار من نسختين، بيد كل طرف نسخة للعمل بموجبها.</p>` +
  `<hr style="border:0;border-top:1px solid #000;margin:10px 0">` +
  `<p style="margin:10px 0 4px 0;font-weight:bold">بيانات التوقيع والاعتماد</p>` +
  `<p style="margin:10px 0 4px 0;font-weight:bold">أولاً: إقرار الموظف</p>` +
  `<p style="margin:2px 0">اسم الموظف: ${f('sign_employee_name', 'اسم الموظف')}</p>` +
  `<p class="va-signature" style="margin:2px 0">التوقيع: ...............................................................</p>` +
  `<p class="va-signature" style="margin:2px 0">البصمة: [                         ]</p>` +
  `<p style="margin:2px 0">التاريخ: ${f('sign_date', 'التاريخ')}</p>` +
  `<p style="margin:10px 0 4px 0;font-weight:bold">ثانياً: اعتماد الشركة</p>` +
  `<p style="margin:2px 0">اسم المسؤول المختص: ${f('official_name', 'اسم المسؤول المختص')}</p>` +
  `<p style="margin:2px 0">الصفة الوظيفية: ${f('official_title', 'الصفة الوظيفية')}</p>` +
  `<p class="va-signature" style="margin:2px 0">التوقيع: ...............................................................</p>` +
  `<p class="va-signature" style="margin:2px 0">ختم الشركة الرسمي: [                         ]</p>`;


// ------------------------------------------------------------------ the lead's price quote (app/lib/jph/pages/leads/quote_pdf.dart)
// «عرض سعر» in orange with the day, the logo, an orange rule, «label | value» rows, the installment schedule (المقدم عند
// الحجز, then every installment), the salesperson, and the footer. Every figure is computed on the phone (Quote) from
// what was typed in the quote dialog and handed over written — the template places them.
const LQ_ORANGE = '#F26A1B';
const lqRow = (k: string, v: string, cond?: string) =>
  `<tr${cond ? ` class="va-if" data-if="${cond}"` : ''}><td style="width:150px;padding:6px 8px;border-bottom:0.5px solid #bbb;font-weight:bold">${k}</td>` +
  `<td style="padding:6px 8px;border-bottom:0.5px solid #bbb">${v}</td></tr>`;
const LEAD_QUOTE_HTML =
  `<table style="width:100%;border-collapse:collapse"><tbody><tr>` +
  `<td style="vertical-align:top"><span style="font-size:20px;font-weight:bold;color:${LQ_ORANGE}">عرض سعر</span><br>${f('date', 'التاريخ')}</td>` +
  `<td style="text-align:left;vertical-align:top"><img class="va-field-img" data-field="company_logo" alt="لوجو الشركة" style="width:110px;height:52px;object-fit:contain" src="${PH}"></td>` +
  `</tr></tbody></table><hr style="border:0;border-top:1.2px solid ${LQ_ORANGE}">` +
  `<table style="width:100%;border-collapse:collapse"><tbody>` +
  lqRow('السيد / ة', f('client_name', 'اسم العميل')) + lqRow('المشروع', f('project_name', 'المشروع')) + lqRow('الوحدة', f('unit_desc', 'الوحدة')) +
  lqRow('سعر الوحدة', `${f('price', 'سعر الوحدة')} جنيه`) + lqRow('الخصم', f('discount_line', 'الخصم'), 'discount_line') +
  lqRow('المقدم', f('down_line', 'المقدم')) + lqRow('الأقساط', f('installments_line', 'الأقساط'), 'installments_line') +
  `</tbody></table><div class="va-if" data-if="schedule" style="margin-top:14px">${f('schedule', 'جدول الأقساط')}</div>` +
  `<p style="margin-top:16px;font-weight:bold">السيلز: ${f('sales_name', 'السيلز')}</p>` +
  `<p style="font-size:8.5px;color:#757575;margin-top:18px">${f('company_name', 'اسم الشركة')} — العرض ده استرشادي وبيتأكد عند الحجز</p>`;

// ------------------------------------------------------------------ the year's report (year_closing_page.dart → pdf)
const YEAR_REPORT_HTML =
  `<p style="font-size:15px;font-weight:bold;margin:0 0 8px 0">التقرير السنوي — السنة المالية ${f('year', 'السنة')} (${f('status', 'حالة السنة')})</p>` +
  f('rows', 'بنود التقرير');

// ------------------------------------------------------------------ an employee's monthly report (reports_page.dart printEmployeeReport)
const mrSection = (title: string, key: string) =>
  `<div class="va-if" data-if="${key}"><p style="margin:12px 0 4px 0;font-size:13px;font-weight:bold;color:#4F46E5">${title}</p>${f(key, title)}</div>`;
const MONTHLY_REPORT_HTML =
  `<p style="font-size:11px;color:#64748B;margin:0">${f('app_name', 'اسم التطبيق')}</p>` +
  `<p style="font-size:20px;font-weight:bold;margin:0">التقرير الشهري — ${f('employee_name', 'اسم الموظف')}</p>` +
  `<p style="margin:0">${f('month', 'الشهر')}<span class="va-if" data-if="incomplete_note"> — ${f('incomplete_note', 'الفترة لسه ما خلصتش')}</span></p>` +
  `<hr style="border:0;border-top:1px solid #4F46E5">` +
  `<table style="width:100%;border-collapse:collapse"><tbody>` +
  `<tr><td style="width:150px;padding:4px 6px;font-weight:bold">كود الموظف</td><td style="padding:4px 6px">${f('employee_code', 'كود الموظف')}</td></tr>` +
  `<tr><td style="padding:4px 6px;font-weight:bold">الوظيفة</td><td style="padding:4px 6px">${f('job_title', 'الوظيفة')}</td></tr>` +
  `<tr><td style="padding:4px 6px;font-weight:bold">الفريق</td><td style="padding:4px 6px">${f('team', 'الفريق')}</td></tr>` +
  `</tbody></table>` +
  mrSection('الحضور', 'attendance') + mrSection('الطلبات', 'requests') + mrSection('مؤشرات الأداء', 'kpi') +
  mrSection('التقييم', 'evaluation') + mrSection('الملخص', 'summary');
const KV = ['البند', 'القيمة'];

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
    key: 'unit_quote', nameAr: 'عرض سعر وحدة / عقار (مشروع · إعادة بيع · إيجار)', nameEn: 'Unit / listing price quote',
    categoryAr: 'المبيعات', categoryEn: 'Sales',
    printedFrom: 'المشاريع الحصرية ← الوحدات ← عرض سعر · الوساطة ← العقار ← عرض سعر', printPerm: null,
    groups: [{ key: 'company', nameAr: 'الشركة' }, { key: 'property', nameAr: 'الوحدة / العقار' }, { key: 'plan', nameAr: 'نوع العرض' },
      { key: 'installments', nameAr: 'التقسيط' }, { key: 'cash', nameAr: 'الكاش' }, { key: 'rental', nameAr: 'الإيجار' }],
    fields: [...COMPANY,
      Q('property', 'quote_subtitle', 'تحت العنوان', 'اسم المشروع، أو «إعادة بيع» / «إيجار»'),
      Q('property', 'unit_name', 'الوحدة / العقار', 'اسم الوحدة (النوع والدور والرقم) أو عنوان العقار'),
      Q('property', 'unit_label', 'عنوان خانة الوحدة', '«بيان الوحدة» أو «بيان العقار»'),
      Q('property', 'area', 'إجمالي المساحة', 'المساحة بالمتر (لو موجودة)'),
      Q('property', 'finishing', 'التشطيب', 'التشطيب (عقار إعادة بيع / إيجار — لو موجود)'),
      Q('property', 'meter_price', 'سعر المتر', 'سعر المتر مكتوب بالفواصل والكلمة (مش في الإيجار)'),
      Q('property', 'price_label', 'عنوان السعر', '«إجمالي سعر الوحدة» / «السعر» / «إيجار شهري»'),
      Q('property', 'price', 'السعر', 'السعر الإجمالي (أو الإيجار الشهري) مكتوب بالفواصل والكلمة'),
      Q('property', 'address', 'العنوان', 'عنوان العقار (إعادة بيع / إيجار — لو موجود)'),
      Q('plan', 'plan_installments', 'عرض تقسيط', 'فيه قيمة لما العرض تقسيط — الأجزاء الخاصة بالتقسيط بتظهر بيه'),
      Q('plan', 'plan_cash', 'عرض كاش', 'فيه قيمة لما العرض كاش'),
      Q('plan', 'plan_rental', 'عرض إيجار', 'فيه قيمة لما العرض إيجار'),
      Q('installments', 'down_label', 'عنوان المقدم', '«المقدم (10%)»'),
      Q('installments', 'down', 'المقدم', 'قيمة المقدم'),
      Q('installments', 'second_label', 'عنوان الدفعة التانية', '«بعد 3 شهور (10%)»'),
      Q('installments', 'second', 'الدفعة التانية', 'قيمة الدفعة التانية (لو موجودة)'),
      Q('installments', 'remaining', 'المبلغ المتبقي', 'الباقي بعد المقدم والدفعة التانية'),
      Q('installments', 'plan_title', 'عنوان خطة التقسيط', '«خطة التقسيط (على 3 سنوات - عدد 12 قسط)»'),
      Q('installments', 'plan_years', 'مدة التقسيط', 'مدة التقسيط بالسنين'),
      Q('installments', 'plan_count', 'عدد الدفعات', 'عدد الأقساط'),
      Q('installments', 'installment_label', 'عنوان القسط', '«القسط كل 3 شهور (قسط ربع سنوي)»'),
      Q('installments', 'installment', 'قيمة القسط', 'قيمة القسط الواحد'),
      Q('installments', 'monthly', 'القسط الشهري', 'القسط مقسوم على الشهور'),
      Q('cash', 'cash_total', 'السعر بالكامل', 'السعر كله مرة واحدة'),
      Q('rental', 'monthly_rent', 'الإيجار الشهري', 'الإيجار الشهري'),
      Q('rental', 'rent_every_label', 'عنوان الدفعة', '«الدفع كل 3 شهور»'),
      Q('rental', 'rent_payment', 'قيمة الدفعة', 'الإيجار × عدد شهور الدفعة'),
      Q('rental', 'insurance_label', 'عنوان التأمين', '«التأمين (شهرين)»'),
      Q('rental', 'insurance', 'التأمين', 'التأمين (لو موجود)'),
      Q('rental', 'first_payment', 'أول دفعة عند التعاقد', 'أول دفعة + التأمين'),
      Q('rental', 'contract_years', 'مدة العقد', 'مدة العقد'),
      Q('rental', 'yearly_rent', 'إجمالي إيجار السنة', 'الإيجار الشهري × 12')],
    derived: {},
    sample: { company_name: SAMPLE_COMPANY.company_name, quote_subtitle: 'مشروع النخيل', unit_name: 'شقة دور 3 A12', unit_label: 'بيان الوحدة',
      area: '120 متر', meter_price: '45,000 ألف', price_label: 'إجمالي سعر الوحدة', price: '5,400,000 مليون', plan_installments: '1',
      down_label: 'المقدم (10%)', down: '540,000 ألف', second_label: 'بعد 3 شهور (10%)', second: '540,000 ألف', remaining: '4,320,000 مليون',
      plan_title: 'خطة التقسيط (على 3 سنوات - عدد 12 قسط)', plan_years: '3 سنوات', plan_count: '12 قسط',
      installment_label: 'القسط كل 3 شهور (قسط ربع سنوي)', installment: '360,000 ألف', monthly: '120,000 ألف' },
    html: QUOTE_HTML,
    page: { ...PAGE(12, 13), fontSize: 11 },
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
  {
    key: 'custody_mobile', nameAr: 'استمارة تسليم واستلام عهدة هاتف محمول', nameEn: 'Mobile phone custody receipt',
    categoryAr: 'الموارد البشرية', categoryEn: 'HR',
    printedFrom: 'الاستمارات ← عهدة موبايل ← طباعة', printPerm: null,
    groups: CUSTODY_GROUPS, fields: custodyFields(false), derived: {},
    sample: { ...CUSTODY_SAMPLE, imei: '356789012345678', line_number: '01000000000', acc_case: '☐', acc_headset: '☐' },
    html: custodyHtml(false), page: { ...PAGE(14, 16), fontSize: 10.5, lineHeight: 1.45 },
  },
  {
    key: 'custody_laptop', nameAr: 'استمارة تسليم واستلام عهدة كمبيوتر محمول', nameEn: 'Laptop custody receipt',
    categoryAr: 'الموارد البشرية', categoryEn: 'HR',
    printedFrom: 'الاستمارات ← عهدة كمبيوتر محمول ← طباعة', printPerm: null,
    groups: CUSTODY_GROUPS, fields: custodyFields(true), derived: {},
    sample: { ...CUSTODY_SAMPLE, brand: 'Dell Latitude 5440', serial_no: 'SN-4F2K9' },
    html: custodyHtml(true), page: { ...PAGE(14, 16), fontSize: 10.5, lineHeight: 1.45 },
  },
  {
    key: 'client_intro', nameAr: 'استمارة بيانات وتعارف العميل', nameEn: 'Client introduction form',
    categoryAr: 'المبيعات', categoryEn: 'Sales',
    printedFrom: 'الاستمارات ← استمارة تعارف ← طباعة', printPerm: null,
    groups: [{ key: 'form', nameAr: 'الاستمارة' }, { key: 'client', nameAr: 'بيانات العميل' }, { key: 'property', nameAr: 'نوع العقار' }],
    fields: [
      C('form', 'date', 'التاريخ', 'تاريخ الاستمارة', 'date'), C('form', 'sales_name', 'اسم مسؤول المبيعات', 'مسؤول المبيعات'),
      C('client', 'client_name', 'اسم العميل', 'اسم العميل'), C('client', 'phone', 'رقم الهاتف', 'رقم الهاتف'),
      C('client', 'whatsapp', 'رقم الواتساب', 'رقم الواتساب'), C('client', 'job', 'الوظيفة \\ مجال العمل', 'الوظيفة'),
      C('client', 'residence', 'محل الإقامة', 'محل الإقامة'),
      TICK('property', 'pt_residential', 'سكني'), TICK('property', 'pt_commercial', 'تجاري'), TICK('property', 'pt_administrative', 'إداري'),
      TICK('property', 'pt_medical', 'طبي'), TICK('property', 'pt_operational', 'تشغيل'), TICK('property', 'pt_other', 'أخرى'),
      C('property', 'property_other', 'نوع آخر', 'النوع لو «أخرى»')],
    derived: {},
    sample: { date: '2026-12-01', sales_name: 'محمود السيد', client_name: 'خالد إبراهيم', phone: '01000000000', whatsapp: '01000000000', job: 'مهندس',
      residence: 'التجمع الخامس', pt_residential: '☑', pt_commercial: '☐', pt_administrative: '☐', pt_medical: '☐', pt_operational: '☐', pt_other: '☐' },
    html: CLIENT_INTRO_HTML, page: { ...PAGE(18, 18), fontSize: 14, lineHeight: 1.7 },
  },
  {
    key: 'confidentiality', nameAr: 'إقرار وتعهد بالمحافظة على سرية المعلومات', nameEn: 'Confidentiality agreement',
    categoryAr: 'الموارد البشرية', categoryEn: 'HR',
    printedFrom: 'الاستمارات ← سرية المعلومات ← طباعة', printPerm: null,
    groups: [{ key: 'employee', nameAr: 'بيانات الموظف' }, { key: 'signatures', nameAr: 'بيانات التوقيع والاعتماد' }],
    fields: [
      C('employee', 'employee_name', 'الاسم بالكامل', 'الموظف اللي بيوقع الإقرار'),
      C('employee', 'national_id', 'الرقم القومي', 'الرقم القومي (بيتكتب في الاستمارة)'),
      C('employee', 'job_title', 'الوظيفة', 'المسمى الوظيفي'),
      C('employee', 'department', 'الإدارة / القسم', 'الإدارة / القسم'),
      C('employee', 'start_date', 'تاريخ بدء العمل', 'تاريخ التعيين', 'date'),
      C('employee', 'employee_code', 'كود الموظف', 'كود الموظف'),
      C('signatures', 'sign_employee_name', 'اسم الموظف (الإقرار)', 'الاسم في خانة إقرار الموظف'),
      C('signatures', 'sign_date', 'التاريخ', 'تاريخ التوقيع', 'date'),
      C('signatures', 'official_name', 'اسم المسؤول المختص', 'المسؤول اللي بيعتمد عن الشركة'),
      C('signatures', 'official_title', 'الصفة الوظيفية', 'وظيفة المسؤول المختص')],
    derived: {},
    sample: { employee_name: 'أحمد عبد الله', national_id: '29001011234567', job_title: 'مستشار عقاري', department: 'المبيعات',
      start_date: '2026-01-15', employee_code: '1024', sign_employee_name: 'أحمد عبد الله', sign_date: '2026-12-01',
      official_name: 'هبة محمود', official_title: 'مدير الموارد البشرية' },
    html: CONFIDENTIALITY_HTML, page: { ...PAGE(14, 16), fontSize: 10.5, lineHeight: 1.45 },
  },
  {
    key: 'lead_quote', nameAr: 'عرض سعر لعميل (جدول الأقساط)', nameEn: 'Lead price quote',
    categoryAr: 'المبيعات', categoryEn: 'Sales',
    printedFrom: 'العميل المحتمل ← عرض سعر', printPerm: null,
    groups: [{ key: 'company', nameAr: 'الشركة' }, { key: 'quote', nameAr: 'العرض' }, { key: 'plan', nameAr: 'الدفع والأقساط' }],
    fields: [...COMPANY,
      D('quote', 'date', 'التاريخ', 'text', 'يوم عمل العرض', 'اليوم اللي اتعمل فيه العرض'),
      D('quote', 'client_name', 'اسم العميل', 'text', 'العميل المحتمل', 'اسم العميل المحتمل'),
      D('quote', 'project_name', 'المشروع', 'text', 'الوحدة ← المشروع', 'مشروع الوحدة'),
      D('quote', 'unit_desc', 'الوحدة', 'text', 'الوحدة', 'رقم الوحدة — النوع — الدور — المساحة'),
      D('quote', 'sales_name', 'السيلز', 'text', 'العميل المحتمل ← المسؤول', 'السيلز المسؤول عن العميل'),
      D('plan', 'price', 'سعر الوحدة', 'text', 'الوحدة ← السعر', 'سعر الوحدة مكتوب بالأرقام'),
      D('plan', 'discount_line', 'الخصم', 'text', 'نافذة عرض السعر', 'نسبة الخصم والسعر بعده (بيختفي لو مفيش خصم)'),
      D('plan', 'down_line', 'المقدم', 'text', 'نافذة عرض السعر', 'نسبة المقدم = المبلغ'),
      D('plan', 'installments_line', 'الأقساط', 'text', 'نافذة عرض السعر', 'عدد الأقساط وكل قد إيه وقيمة القسط (بيختفي لو كاش)'),
      T('plan', 'schedule', 'جدول الأقساط', ['القسط', 'التاريخ', 'المبلغ'], 'بيتحسب في نافذة عرض السعر', 'المقدم عند الحجز وبعده كل قسط بتاريخه ومبلغه')],
    derived: {},
    sample: { company_name: 'فاليو جروب للتطوير العقاري', date: '1/12/2026', client_name: 'خالد إبراهيم', project_name: 'مشروع النخيل',
      unit_desc: 'A12 — شقة — دور 3 — 120 م²', sales_name: 'محمود السيد', price: '5,400,000', discount_line: '5% — السعر بعد الخصم 5,130,000 جنيه',
      down_line: '10% = 513,000 جنيه', installments_line: '4 قسط كل 3 شهور — القسط 1,154,250 جنيه على 1 سنين',
      schedule: [['المقدم', 'عند الحجز', '513,000'], ['1', '3/2027', '1,154,250'], ['2', '6/2027', '1,154,250'], ['3', '9/2027', '1,154,250'], ['4', '12/2027', '1,154,250']] },
    html: LEAD_QUOTE_HTML, page: PAGE(10, 11),
  },
  {
    key: 'year_closing_report', nameAr: 'التقرير السنوي (تقفيل السنة)', nameEn: 'Year closing report',
    categoryAr: 'الحسابات', categoryEn: 'Accounts',
    printedFrom: 'الحسابات ← تقفيل السنة ← PDF', printPerm: null,
    groups: [{ key: 'year', nameAr: 'السنة المالية' }, { key: 'report', nameAr: 'التقرير' }],
    fields: [
      D('year', 'year', 'السنة', 'text', 'تقفيل السنة', 'السنة المالية'),
      D('year', 'status', 'حالة السنة', 'text', 'تقفيل السنة', 'مفتوحة / بتتقفل / مقفولة …'),
      T('report', 'rows', 'بنود التقرير', ['القسم', 'البند', 'القيمة (جنيه)'], 'تقفيل السنة', 'كل بنود التقرير: الإيرادات والمصروفات والأرصدة والمشاكل والتسويات …')],
    derived: {},
    sample: { year: '2026', status: 'مقفولة', rows: [['الإيرادات', 'عمولات', '1250000'], ['المصروفات', 'إيجار', '240000'], ['الأرصدة المرحّلة', 'الخزنة الرئيسية', '85000']] },
    html: YEAR_REPORT_HTML, page: PAGE(10, 11),
  },
  {
    key: 'employee_monthly_report', nameAr: 'تقرير الموظف الشهري', nameEn: 'Employee monthly report',
    categoryAr: 'الموارد البشرية والرواتب', categoryEn: 'HR & payroll',
    printedFrom: 'التقارير ← تقرير موظف ← طباعة', printPerm: null,
    groups: [{ key: 'employee', nameAr: 'الموظف والشهر' }, { key: 'report', nameAr: 'أقسام التقرير' }],
    fields: [
      D('employee', 'app_name', 'اسم التطبيق', 'text', 'التطبيق', 'اسم التطبيق فوق التقرير'),
      D('employee', 'employee_name', 'اسم الموظف', 'text', 'التقرير ← الموظف', 'الموظف'),
      D('employee', 'month', 'الشهر', 'text', 'التقرير ← الشهر', 'الشهر والسنة'),
      D('employee', 'incomplete_note', 'الفترة لسه ما خلصتش', 'text', 'التقرير', 'بيظهر لو الشهر لسه ما خلصش'),
      D('employee', 'employee_code', 'كود الموظف', 'text', 'التقرير ← الموظف', 'كود الموظف'),
      D('employee', 'job_title', 'الوظيفة', 'text', 'التقرير ← الموظف', 'المسمى الوظيفي'),
      D('employee', 'team', 'الفريق', 'text', 'التقرير ← الموظف', 'الفريق'),
      T('report', 'attendance', 'الحضور', KV, 'التقرير ← الحضور', 'أيام العمل والحضور والغياب والتأخير والساعات'),
      T('report', 'requests', 'الطلبات', KV, 'التقرير ← الطلبات', 'الطلبات المقبولة والمرفوضة والمعلقة'),
      T('report', 'kpi', 'مؤشرات الأداء', KV, 'التقرير ← مؤشرات الأداء', 'الهدف والمحقق والنسبة وكل مؤشر'),
      T('report', 'evaluation', 'التقييم', KV, 'التقرير ← التقييم', 'تقييم المدير والموارد البشرية والملاحظات'),
      T('report', 'summary', 'الملخص', KV, 'التقرير ← الملخص', 'الأداء العام وحالة كل قسم')],
    derived: {},
    sample: { app_name: 'VALUNIVO', employee_name: 'أحمد عبد الله', month: 'نوفمبر 2026', employee_code: '1024', job_title: 'مستشار عقاري', team: 'المبيعات',
      attendance: [['أيام العمل', '24'], ['أيام الحضور', '23'], ['التأخير', '2']], requests: [['الإجمالي', '3'], ['مقبول', '2']],
      kpi: [['الإنجاز', '87%']], evaluation: [['تقييم المدير', '90%']], summary: [['الأداء العام', '88%']] },
    html: MONTHLY_REPORT_HTML, page: PAGE(10, 11),
  },
];

export const APP_DOC_BY_KEY = new Map(APP_DOC_TYPES.map((t) => [t.key, t]));

/**
 * Documents the app prints that are NOT in the library yet, and why (shown in the library, so nothing is hidden).
 */
export const NOT_IN_LIBRARY: { nameAr: string; nameEn: string; categoryAr: string; printedFrom: string; reasonAr: string; open?: string }[] = [
  { nameAr: 'استمارة حجز / استمارة تعاقد', nameEn: 'Booking / contract form', categoryAr: 'المشاريع', printedFrom: 'الوحدات الحصرية',
    reasonAr: 'قوالبها لكل مشروع في «استمارات مشاريع» — اضغط عشان تعدّلها هناك.', open: 'project_forms' },
]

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
    case 'table': { try { const r = JSON.parse(String(v)); return Array.isArray(r) ? `${r.length} صف` : BLANK; } catch { return BLANK; } }
    case 'number': case 'percent': return Number.isFinite(n) ? plainNum(n) : String(v);
    default: return String(v);
  }
}

export function catalogOf(t: AppDocType): FieldCatalog {
  return { byKey: new Map(t.fields.map((x) => [x.key, x])), format: formatAppValue };
}

/** the values for a document: only the type's fields; the derived ones computed here (never taken from the client) */
/** a table's rows as sent (string[][]) → JSON, at most 500 rows of [cols] cells of 300 characters; no row → null */
function tableValue(v: unknown, cols: number): string | null {
  if (!Array.isArray(v)) return null;
  const rows = v.filter(Array.isArray).slice(0, 500)
    .map((r) => Array.from({ length: cols || (r as unknown[]).length }, (_, i) => String((r as unknown[])[i] ?? '').slice(0, 300)));
  return rows.length ? JSON.stringify(rows) : null;
}

export function valuesOf(t: AppDocType, raw: Record<string, unknown>): Record<string, string | number | null> {
  const out: Record<string, string | number | null> = {};
  for (const fd of t.fields) {
    if (t.derived[fd.key]) continue;
    const v = raw[fd.key];
    if (v === undefined || v === null || v === '') { out[fd.key] = null; continue; }
    if (fd.format === 'table') { out[fd.key] = tableValue(v, fd.columns?.length ?? 0); continue; }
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
