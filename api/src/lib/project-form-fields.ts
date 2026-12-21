/**
 * استمارات مشاريع — the merge fields a project form template may hold, where each value comes from, and how it is written.
 *
 * A field sits in a template as `<span class="va-field" data-field="KEY" contenteditable="false">label</span>` (or the
 * plain text `{{KEY}}`). Values are read from the real records only (ex_units and its project / developer / salesperson,
 * ex_payments for how the deposit was paid) — never invented; a value that is not there is written as «……» (the
 * approved reservation form's own blank), never as the raw code.
 *
 * Formats follow the app's existing booking form (app/lib/jph/forms/reservation_form_pdf.dart): amounts with comma
 * thousands, amounts in Arabic words, dates as dd\mm\yyyy, areas as plain numbers.
 *
 * Restricted fields (the client's phone, national ID and address) follow exclusive.view_client, exactly as the unit
 * screens do; the commission figures are not offered at all.
 */

/** 'table': rows of text (string[][]) written as a bordered table under the field's own column headings — a list whose
 *  length varies (an installment schedule, a report's lines); application documents only (app-doc-types.ts). */
export type FieldFormat = 'text' | 'money' | 'words' | 'date' | 'number' | 'percent' | 'phone' | 'image' | 'table';
export interface FieldDef {
  key: string;
  group: string;
  labelAr: string;
  format: FieldFormat;
  /** where the value comes from (shown in the «إدراج حقل» menu) */
  source: string;
  restricted?: 'client';
  /** a 'table' field: its column headings, in order */
  columns?: string[];
}

export const FIELD_GROUPS: { key: string; nameAr: string }[] = [
  { key: 'company', nameAr: 'الشركة والمشروع' },
  { key: 'unit', nameAr: 'الوحدة' },
  { key: 'client', nameAr: 'العميل' },
  { key: 'booking', nameAr: 'الحجز' },
  { key: 'price', nameAr: 'السعر وخطة السداد' },
  { key: 'contract', nameAr: 'التعاقد' },
  { key: 'cancellation', nameAr: 'إلغاء الحجز' },
  { key: 'document', nameAr: 'المستند' },
];

const F = (group: string, key: string, labelAr: string, format: FieldFormat, source: string, restricted?: 'client'): FieldDef =>
  ({ key, group, labelAr, format, source, ...(restricted ? { restricted } : {}) });

export const FIELDS: FieldDef[] = [
  F('company', 'company_name', 'اسم الشركة (المطور)', 'text', 'المطور (أو اسم الشركة الافتراضي)'),
  F('company', 'developer_logo', 'لوجو المطور', 'image', 'المطورين ← لوجو'),
  F('company', 'office_logo', 'لوجو الشركة (المكتب)', 'image', 'إعدادات الشركة ← اللوجو'),
  F('company', 'project_name', 'اسم المشروع', 'text', 'المشروع'),
  F('company', 'project_owner_name', 'مالك المشروع', 'text', 'المشروع ← المالك'),
  F('unit', 'unit_no', 'رقم الوحدة', 'text', 'الوحدة'),
  F('unit', 'unit_type', 'نوع الوحدة', 'text', 'استمارة الحجز ← النوع'),
  F('unit', 'floor', 'الدور', 'text', 'استمارة الحجز ← الدور'),
  F('unit', 'area_m2', 'المساحة (م²)', 'number', 'استمارة الحجز ← المساحة'),
  F('unit', 'net_area_m2', 'المساحة الصافية (م²)', 'number', 'استمارة الحجز ← المساحة الصافية'),
  F('unit', 'activity', 'النشاط', 'text', 'استمارة الحجز ← النشاط'),
  F('unit', 'meter_price', 'سعر المتر', 'money', 'سعر المتر (أو السعر ÷ المساحة)'),
  F('unit', 'meter_price_words', 'سعر المتر (تفقيط)', 'words', 'سعر المتر'),
  F('client', 'client_name', 'اسم العميل', 'text', 'العميل (من الليد)'),
  F('client', 'client_phone', 'تليفون العميل', 'phone', 'العميل (من الليد)', 'client'),
  F('client', 'client_national_id', 'الرقم القومي', 'text', 'استمارة الحجز ← الرقم القومي', 'client'),
  F('client', 'client_address', 'عنوان العميل', 'text', 'استمارة الحجز ← العنوان', 'client'),
  F('booking', 'deposit_amount', 'مبلغ الحجز (العربون)', 'money', 'الحجز ← العربون'),
  F('booking', 'deposit_amount_words', 'مبلغ الحجز (تفقيط)', 'words', 'الحجز ← العربون'),
  F('booking', 'deposit_method', 'طريقة سداد الحجز', 'text', 'مدفوعات الحجز ← الطريقة'),
  F('booking', 'deposit_paid_on', 'تاريخ سداد الحجز', 'date', 'استمارة الحجز ← تاريخ السداد'),
  F('booking', 'reserved_on', 'تاريخ الحجز', 'date', 'الوحدة ← تاريخ التسجيل'),
  F('booking', 'expected_contract_date', 'التاريخ المتوقع للتعاقد', 'date', 'الحجز'),
  F('booking', 'sales_name', 'اسم السيلز', 'text', 'الموظف المسؤول عن الوحدة'),
  F('price', 'unit_price', 'إجمالي سعر الوحدة', 'money', 'الوحدة ← السعر'),
  F('price', 'unit_price_words', 'إجمالي سعر الوحدة (تفقيط)', 'words', 'الوحدة ← السعر'),
  F('price', 'maintenance_deposit', 'وديعة الصيانة', 'money', 'استمارة الحجز ← وديعة الصيانة'),
  F('price', 'maintenance_deposit_words', 'وديعة الصيانة (تفقيط)', 'words', 'استمارة الحجز ← وديعة الصيانة'),
  F('price', 'down_payment', 'قيمة المقدم', 'money', 'المقدم المخطط (أو مقدم التعاقد)'),
  F('price', 'down_payment_words', 'قيمة المقدم (تفقيط)', 'words', 'المقدم'),
  F('price', 'down_payment_pct', 'نسبة المقدم %', 'percent', 'المقدم ÷ السعر'),
  F('price', 'down_payment_rest', 'باقي المقدم بعد الحجز', 'money', 'المقدم − العربون'),
  F('price', 'down_payment_rest_words', 'باقي المقدم (تفقيط)', 'words', 'المقدم − العربون'),
  F('price', 'down_payment_due', 'موعد استكمال المقدم', 'date', 'استمارة الحجز'),
  F('price', 'after_down', 'المتبقي بعد المقدم', 'money', 'السعر − المقدم'),
  F('price', 'after_down_words', 'المتبقي بعد المقدم (تفقيط)', 'words', 'السعر − المقدم'),
  F('price', 'installments_count', 'عدد الأقساط', 'number', 'خطة السداد (أو التعاقد)'),
  F('price', 'installments_every', 'دورية القسط', 'text', 'خطة السداد (أو التعاقد)'),
  F('contract', 'payment_type', 'نظام السداد', 'text', 'التعاقد'),
  F('contract', 'contract_down_payment', 'مقدم التعاقد', 'money', 'التعاقد'),
  F('contract', 'contract_down_payment_words', 'مقدم التعاقد (تفقيط)', 'words', 'التعاقد'),
  F('contract', 'first_due_date', 'تاريخ أول قسط', 'date', 'التعاقد'),
  F('contract', 'contracted_at', 'تاريخ اعتماد التعاقد', 'date', 'التعاقد'),
  // 114 (2026-12-10): «استمارة إلغاء حجز»
  F('cancellation', 'cancelled_on', 'تاريخ إلغاء الحجز', 'date', 'الحجز ← تاريخ الإلغاء'),
  F('cancellation', 'refund_amount', 'المبلغ المسترد', 'money', 'رد العربون المصروف (أو العربون لو لسه ما اتصرفش)'),
  F('cancellation', 'refund_amount_words', 'المبلغ المسترد (تفقيط)', 'words', 'المبلغ المسترد'),
  F('cancellation', 'refund_method', 'طريقة صرف المبلغ المسترد', 'text', 'رد العربون ← نقدي / بنك'),
  F('cancellation', 'refund_paid_on', 'تاريخ صرف المبلغ المسترد', 'date', 'رد العربون ← التاريخ'),
  F('document', 'today', 'تاريخ اليوم', 'date', 'تاريخ إنشاء المستند'),
];
export const FIELD_KEYS = new Set(FIELDS.map((f) => f.key));
export const FIELD_BY_KEY = new Map(FIELDS.map((f) => [f.key, f]));

export const BLANK = '……';
export const DEFAULT_COMPANY = 'فاليو جروب للتطوير العقاري';

// ------------------------------------------------------------------ formats (as reservation_form_pdf.dart)
export function group(v: number): string {
  const i = String(Math.abs(Math.round(v)));
  return (v < 0 ? '-' : '') + i.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
export const plain = (v: number) => (Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100));
export function day(iso: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? '');
  return m ? `${m[3]}\\${m[2]}\\${m[1]}` : '……\\……\\……';
}
export const every = (m: number) => (m === 1 ? 'كل شهر' : m === 2 ? 'كل شهرين' : m <= 10 ? `كل ${m} شهور` : `كل ${m} شهراً`);

/** Egyptian amount in Arabic words — the same rules as arabicWords() in the app's reservation form. */
export function arabicWords(value: number): string {
  let x = Math.round(value);
  if (x === 0) return 'صفر';
  const ones = ['', 'واحد', 'اثنان', 'ثلاثة', 'أربعة', 'خمسة', 'ستة', 'سبعة', 'ثمانية', 'تسعة', 'عشرة', 'أحد عشر', 'اثنا عشر', 'ثلاثة عشر',
    'أربعة عشر', 'خمسة عشر', 'ستة عشر', 'سبعة عشر', 'ثمانية عشر', 'تسعة عشر'];
  const tens = ['', '', 'عشرون', 'ثلاثون', 'أربعون', 'خمسون', 'ستون', 'سبعون', 'ثمانون', 'تسعون'];
  const hundreds = ['', 'مائة', 'مائتان', 'ثلاثمائة', 'أربعمائة', 'خمسمائة', 'ستمائة', 'سبعمائة', 'ثمانمائة', 'تسعمائة'];
  const below1000 = (n: number) => {
    const parts: string[] = [];
    if (n >= 100) parts.push(hundreds[Math.floor(n / 100)]);
    const r = n % 100;
    if (r > 0) {
      if (r < 20) parts.push(ones[r]);
      else { const o = r % 10; parts.push(o > 0 ? `${ones[o]} و${tens[Math.floor(r / 10)]}` : tens[Math.floor(r / 10)]); }
    }
    return parts.join(' و');
  };
  const scale = (n: number, w: string[]) => {
    if (n === 1) return w[0];
    if (n === 2) return w[1];
    const r = n % 100;
    if (r >= 3 && r <= 10) return `${below1000(n)} ${w[2]}`;
    if (r >= 11) return `${below1000(n)} ${w[3]}`;
    return `${below1000(n)} ${w[0]}`;
  };
  const parts: string[] = [];
  const billions = Math.floor(x / 1e9); x %= 1e9;
  const millions = Math.floor(x / 1e6); x %= 1e6;
  const thousands = Math.floor(x / 1000);
  const rest = x % 1000;
  if (billions > 0) parts.push(scale(billions, ['مليار', 'ملياران', 'مليارات', 'ملياراً']));
  if (millions > 0) parts.push(scale(millions, ['مليون', 'مليونان', 'ملايين', 'مليوناً']));
  if (thousands > 0) parts.push(scale(thousands, ['ألف', 'ألفان', 'آلاف', 'ألفاً']));
  if (rest > 0) parts.push(below1000(rest));
  return parts.join(' و');
}

const num = (v: unknown): number | null => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const iso = (v: unknown): string | null => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const txt = (v: unknown): string | null => {
  const s = String(v ?? '').trim();
  return s ? s : null;
};
const METHOD_AR: Record<string, string> = { cash: 'نقداً', bank_transfer: 'بتحويل بنكي', cheque: 'بشيك', card: 'ببطاقة', wallet: 'بمحفظة إلكترونية' };

/**
 * The raw values of one unit (null = not recorded). `row` is the unit joined with its project, developer, salesperson
 * and the reservation payment's method (see loadUnitRow in project-forms.ts); `today` is the local date.
 */
export function rawValues(row: any, today: string, logo: string | null, officeLogo: string | null = null): Record<string, string | number | null> {
  const price = num(row.unit_price) ?? 0;
  const deposit = num(row.deposit_amount) ?? 0;
  const area = num(row.area_m2);
  const meter = num(row.meter_price) && num(row.meter_price)! > 0 ? num(row.meter_price) : area && area > 0 && price > 0 ? Math.round(price / area) : null;
  const plannedDown = num(row.planned_down_payment);
  const contractDown = row.payment_type ? num(row.down_payment) : null;
  const down = plannedDown && plannedDown > 0 ? plannedDown : contractDown && contractDown > 0 ? contractDown : null;
  const inst = num(row.planned_installments) ?? (row.payment_type === 'installments' ? num(row.installments_count) : null);
  const ev = num(row.planned_every_months) ?? (row.payment_type === 'installments' ? num(row.every_months) : null);
  const maintenance = num(row.maintenance_deposit);
  const dev = txt(row.developer_name);
  // the money given back: what was paid out as «رد عربون حجز» for this unit; before that is paid, the deposit itself
  const refunded = num(row.refunded) ?? 0;
  const refund = refunded > 0 ? refunded : deposit > 0 ? deposit : null;
  return {
    company_name: dev ?? DEFAULT_COMPANY,
    developer_logo: logo,
    office_logo: officeLogo,
    project_name: txt(row.project_name),
    project_owner_name: txt(row.owner_name),
    unit_no: txt(row.unit_no),
    unit_type: txt(row.unit_type),
    floor: txt(row.floor),
    area_m2: area && area > 0 ? area : null,
    net_area_m2: num(row.net_area_m2) && num(row.net_area_m2)! > 0 ? num(row.net_area_m2) : null,
    activity: txt(row.activity),
    meter_price: meter,
    meter_price_words: meter,
    client_name: txt(row.client_name),
    client_phone: txt(row.client_phone),
    client_national_id: txt(row.client_national_id),
    client_address: txt(row.client_address),
    deposit_amount: deposit > 0 ? deposit : null,
    deposit_amount_words: deposit > 0 ? deposit : null,
    deposit_method: row.deposit_method ? METHOD_AR[row.deposit_method] ?? null : null,
    deposit_paid_on: iso(row.deposit_paid_on) ?? iso(row.reserved_on), // as the approved form: the reservation's day when not recorded
    reserved_on: iso(row.reserved_on),
    expected_contract_date: iso(row.expected_contract_date),
    sales_name: txt(row.sales_name),
    unit_price: price > 0 ? price : null,
    unit_price_words: price > 0 ? price : null,
    maintenance_deposit: maintenance && maintenance > 0 ? maintenance : null,
    maintenance_deposit_words: maintenance && maintenance > 0 ? maintenance : null,
    down_payment: down,
    down_payment_words: down,
    down_payment_pct: down && price > 0 ? Math.round((down * 100 / price) * 100) / 100 : null,
    down_payment_rest: down ? Math.max(down - deposit, 0) : null,
    down_payment_rest_words: down ? Math.max(down - deposit, 0) : null,
    down_payment_due: iso(row.down_payment_due),
    after_down: down ? price - down : null,
    after_down_words: down ? price - down : null,
    installments_count: inst && inst > 0 ? inst : null,
    installments_every: ev && ev > 0 ? every(ev) : null,
    payment_type: row.payment_type === 'cash' ? 'كاش' : row.payment_type === 'installments' ? 'تقسيط' : null,
    contract_down_payment: contractDown && contractDown > 0 ? contractDown : null,
    contract_down_payment_words: contractDown && contractDown > 0 ? contractDown : null,
    first_due_date: iso(row.first_due_date),
    contracted_at: row.contracted_at ? iso(row.contracted_local ?? row.contracted_at) : null,
    cancelled_on: iso(row.cancelled_local),
    refund_amount: refund,
    refund_amount_words: refund,
    refund_method: row.refund_method === 'cash' ? 'نقداً' : row.refund_method === 'bank' ? 'بتحويل بنكي' : row.refund_method === 'mixed' ? 'نقداً وبتحويل بنكي' : null,
    refund_paid_on: iso(row.refund_local),
    today,
  };
}

/** One value written as the document shows it; null → «……». */
export function formatValue(def: FieldDef, v: string | number | null): string {
  if (v == null || v === '') return def.format === 'date' ? day(null) : BLANK;
  switch (def.format) {
    case 'money': return group(Number(v));
    case 'words': return arabicWords(Number(v));
    case 'date': return day(String(v));
    case 'number': return plain(Number(v));
    case 'percent': return plain(Number(v));
    default: return String(v);
  }
}
