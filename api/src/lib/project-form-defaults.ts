/**
 * The two default templates every project gets (استمارة حجز / استمارة تعاقد).
 *
 * Booking: the company's approved reservation form, word for word as the app already prints it
 * (app/lib/jph/forms/reservation_form_pdf.dart), with each written-in value replaced by its merge field. The parts that
 * form shows only when a value exists (the maintenance deposit sentence, an amount's words) carry data-if, so they are
 * left out the same way.
 *
 * Contract: no approved contract wording exists anywhere in the system, so NONE is invented here: the default holds
 * the structure (parties, unit, price and payment, signatures) filled from the records, and one clearly marked box where
 * the legally approved clauses are to be pasted by the people who own them.
 */

/** a merge field; `blank` = what the approved form prints when the value is not recorded (default «……») */
const f = (key: string, label: string, blank?: string) =>
  `<span class="va-field" data-field="${key}"${blank ? ` data-blank="${blank}"` : ''} contenteditable="false">${label}</span>`;
const p = (body: string, style = '') => `<p style="margin:7px 0 0 0;${style}">${body}</p>`;

export interface PageSettings {
  size: 'A4' | 'A5' | 'Letter' | 'Legal' | 'custom';
  width: number; // mm (portrait)
  height: number; // mm (portrait)
  orientation: 'portrait' | 'landscape';
  margins: { top: number; right: number; bottom: number; left: number }; // mm
  header: string; // html
  footer: string; // html
  pageNumbers: { enabled: boolean; position: 'center' | 'left' | 'right'; format: 'n' | 'n/N' };
  fontFamily: string;
  fontSize: number; // pt
  lineHeight: number;
}

export const DEFAULT_PAGE: PageSettings = {
  size: 'A4', width: 210, height: 297, orientation: 'portrait',
  margins: { top: 13, right: 20, bottom: 14, left: 20 },
  header: '', footer: '',
  pageNumbers: { enabled: false, position: 'center', format: 'n/N' },
  fontFamily: 'Cairo', fontSize: 11.5, lineHeight: 1.6,
};

const LOGO = `<img data-field="developer_logo" class="va-field-img" alt="لوجو المطور" style="max-width:140px;max-height:70px" src="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==">`;

export const BOOKING_HTML = [
  `<table class="va-noborder" style="width:100%;border-collapse:collapse"><tbody><tr>`,
  `<td style="text-align:right;vertical-align:middle;border:none"><span style="display:inline-block;border:1px solid #000;padding:6px 14px;font-size:16pt;font-weight:bold">استمارة حجز</span></td>`,
  `<td style="text-align:left;vertical-align:middle;border:none">${LOGO}</td>`,
  `</tr></tbody></table>`,
  `<p style="text-align:center;margin:14px 0 6px 0;font-size:14pt;font-weight:bold;text-decoration:underline">استمارة حجز وحدة بمشروع "${f('project_name', 'اسم المشروع')}"</p>`,
  p(`السادة / ${f('company_name', 'اسم الشركة')}`),
  p(`برجاء قبول مبلغ وقدره: (${f('deposit_amount', 'مبلغ الحجز')}) جنيه (${f('deposit_amount_words', 'مبلغ الحجز تفقيط')}) جنيهاً مصرياً فقط.`),
  p(`والمسدد ${f('deposit_method', 'طريقة السداد', 'نقداً او بتحويل بنكي')} بتاريخ : ${f('deposit_paid_on', 'تاريخ سداد الحجز')} م`),
  p(`كدفعة حجز للوحدة (${f('unit_type', 'نوع الوحدة', 'تجاري – اداري')}) - (${f('floor', 'الدور', 'ارضي – اول علوي – ثاني علوي')})`),
  p(`رقم (${f('unit_no', 'رقم الوحدة')}) بإجمالي مساحة (${f('area_m2', 'المساحة')} متراً) تحت العجز والزيادة على أن تكون المساحة الفعلية وقت كتابة العقد في ${f('project_name', 'اسم المشروع')} بنشاط (${f('activity', 'النشاط', '\u00a0'.repeat(20))})`),
  p(`بإجمالي مبلغ قدره : (${f('unit_price', 'سعر الوحدة')} جنيه (${f('unit_price_words', 'سعر الوحدة تفقيط')}) جنيه مصري فقط.<span data-if="maintenance_deposit"> وذلك بخلاف وديعة الصيانة البالغة : (${f('maintenance_deposit', 'وديعة الصيانة')}) جنيه (${f('maintenance_deposit_words', 'وديعة الصيانة تفقيط')}) جنيهاً مصرياً فقط</span>`),
  p(`قيمة مقدم الوحدة ${f('down_payment_pct', 'نسبة المقدم')}% من الإجمالي بقيمة (${f('down_payment', 'قيمة المقدم')}) جنيه <span data-if="down_payment">(${f('down_payment_words', 'قيمة المقدم تفقيط')}) </span>جنيهاً مصرياً. ويتم استكمال الباقي من المقدم للوحدة وقدره: (${f('down_payment_rest', 'باقي المقدم')}) جنيه مصري <span data-if="down_payment">(${f('down_payment_rest_words', 'باقي المقدم تفقيط')}) </span>وذلك في موعد أقصاه : ${f('down_payment_due', 'موعد استكمال المقدم')} م`),
  p(`وتبقى بعد سداد المقدم من إجمالي ثمن الوحدة مبلغ وقدره: (${f('after_down', 'المتبقي بعد المقدم')}) جنيه مصري <span data-if="down_payment">(${f('after_down_words', 'المتبقي تفقيط')}) </span>جنيهاً مصرياً ويتم استكمال المتبقي على (${f('installments_count', 'عدد الأقساط')}) قسط<span data-if="installments_every"> ${f('installments_every', 'دورية القسط')}</span>`),
  p(`سعر المتر : (${f('meter_price', 'سعر المتر')}) <span data-if="meter_price">(${f('meter_price_words', 'سعر المتر تفقيط')}) </span>جنيه مصري فقط.`),
  p(`وفي حالة عدم الوفاء بسداد باقي دفعة التعاقد في الموعد المحدد أعلاه يعتبر الحجز لاغياً، ويحق للشركة رد قيمة دفعة الحجز بعد خصم 1% من إجمالي قيمة الوحدة مقابل مصاريف إدارية وإضرار حجب الوحدة عن البيع خلال فترة الحجز، وذلك دون حاجة لتنبيه أو إنذار أو حكم قضائي.`, 'margin-top:2px'),
  p(`وعلى هذا تم التوقيع والإقرار  بما ورد أعلاه.`, 'text-align:center;margin-top:12px'),
  p(`اسم العميل :  ${f('client_name', 'اسم العميل')}`, 'margin-top:12px'),
  p(`الرقم القومي: ${f('client_national_id', 'الرقم القومي')}`, 'margin-top:10px'),
  p(`العنوان: ${f('client_address', 'عنوان العميل')}`, 'margin-top:10px'),
  p(`رقم التليفون : ${f('client_phone', 'تليفون العميل')}`, 'margin-top:10px'),
  p(`توقيع العميل :`, 'margin-top:12px;font-size:13pt'),
  p(`بالشروط أعلاه`, 'margin-top:12px'),
  p(`يتم قبول دفعة الحجز من العميل \\<br>لحين إتمام دفعة التعاقد واستلام العقد الابتدائي مع تطبيق شروط الإلغاء في حال عدم الوفاء في الموعد المحدد .`, 'margin-top:12px'),
  `<table class="va-noborder" style="width:100%;border-collapse:collapse;margin-top:28px"><tbody><tr>`,
  `<td style="width:50%;vertical-align:top;border:none">شركة ${f('company_name', 'اسم الشركة')}</td>`,
  `<td style="width:50%;vertical-align:top;border:none;font-size:10.5pt">تحريراً في: ${f('reserved_on', 'تاريخ الحجز')} وحررت هذه الاستمارة من نسختين مكونة من ورقة واحدة - نسخة تسلم ليد العميل ونسخة تسلم للشركة .</td>`,
  `</tr></tbody></table>`,
].join('');

export const BOOKING_PAGE: PageSettings = { ...DEFAULT_PAGE };

const row = (label: string, value: string) =>
  `<tr><td style="width:34%;border:1px solid #444;padding:4px 8px;background-color:#f2f2f2;font-weight:bold">${label}</td><td style="border:1px solid #444;padding:4px 8px">${value}</td></tr>`;
const table = (rows: string[]) => `<table style="width:100%;border-collapse:collapse;margin-top:6px"><tbody>${rows.join('')}</tbody></table>`;
const h = (t: string) => `<h3 style="margin:14px 0 4px 0;font-size:13pt">${t}</h3>`;

export const CONTRACT_HTML = [
  `<table class="va-noborder" style="width:100%;border-collapse:collapse"><tbody><tr>`,
  `<td style="text-align:right;vertical-align:middle;border:none"><span style="display:inline-block;border:1px solid #000;padding:6px 14px;font-size:16pt;font-weight:bold">استمارة تعاقد</span></td>`,
  `<td style="text-align:left;vertical-align:middle;border:none">${LOGO}</td>`,
  `</tr></tbody></table>`,
  `<p style="text-align:center;margin:14px 0 6px 0;font-size:14pt;font-weight:bold;text-decoration:underline">${f('project_name', 'اسم المشروع')} — وحدة رقم ${f('unit_no', 'رقم الوحدة')}</p>`,
  h('الطرف الأول'),
  table([row('الشركة', f('company_name', 'اسم الشركة'))]),
  h('الطرف الثاني'),
  table([row('الاسم', f('client_name', 'اسم العميل')), row('الرقم القومي', f('client_national_id', 'الرقم القومي')),
    row('العنوان', f('client_address', 'عنوان العميل')), row('رقم التليفون', f('client_phone', 'تليفون العميل'))]),
  h('بيانات الوحدة'),
  table([row('المشروع', f('project_name', 'اسم المشروع')), row('رقم الوحدة', f('unit_no', 'رقم الوحدة')), row('نوع الوحدة', f('unit_type', 'نوع الوحدة')),
    row('الدور', f('floor', 'الدور')), row('المساحة (م²)', f('area_m2', 'المساحة')), row('النشاط', f('activity', 'النشاط'))]),
  h('الثمن وطريقة السداد'),
  table([row('إجمالي ثمن الوحدة', `${f('unit_price', 'سعر الوحدة')} جنيه (${f('unit_price_words', 'سعر الوحدة تفقيط')}) جنيهاً مصرياً`),
    row('نظام السداد', f('payment_type', 'نظام السداد')),
    row('مقدم التعاقد', `${f('contract_down_payment', 'مقدم التعاقد')} جنيه <span data-if="contract_down_payment">(${f('contract_down_payment_words', 'مقدم التعاقد تفقيط')}) جنيهاً مصرياً</span>`),
    row('عدد الأقساط', `${f('installments_count', 'عدد الأقساط')} <span data-if="installments_every">— ${f('installments_every', 'دورية القسط')}</span>`),
    row('تاريخ أول قسط', f('first_due_date', 'تاريخ أول قسط')),
    row('وديعة الصيانة', `${f('maintenance_deposit', 'وديعة الصيانة')} جنيه`)]),
  h('بنود التعاقد'),
  `<div class="va-placeholder" style="border:2px dashed #c77700;background-color:#fff4e0;padding:12px;margin-top:6px;text-align:center">[ تُلصق هنا بنود التعاقد المعتمدة من الشركة / الإدارة القانونية — لا يوجد نص بنود معتمد محفوظ في النظام، ولم يُكتب أي بند تلقائياً ]</div>`,
  `<table style="width:100%;border-collapse:collapse;margin-top:28px"><tbody>`,
  `<tr><td style="width:50%;border:1px solid #444;padding:8px;text-align:center;font-weight:bold">الطرف الأول</td><td style="width:50%;border:1px solid #444;padding:8px;text-align:center;font-weight:bold">الطرف الثاني</td></tr>`,
  `<tr><td style="border:1px solid #444;padding:8px">الاسم: ${f('company_name', 'اسم الشركة')}</td><td style="border:1px solid #444;padding:8px">الاسم: ${f('client_name', 'اسم العميل')}</td></tr>`,
  `<tr><td class="va-signature" style="border:1px solid #444;padding:8px;height:70px;vertical-align:top">التوقيع:</td><td class="va-signature" style="border:1px solid #444;padding:8px;height:70px;vertical-align:top">التوقيع:</td></tr>`,
  `</tbody></table>`,
  p(`تحريراً في: ${f('today', 'تاريخ اليوم')}`, 'margin-top:14px'),
].join('');

export const CONTRACT_PAGE: PageSettings = { ...DEFAULT_PAGE, margins: { top: 15, right: 20, bottom: 18, left: 20 },
  pageNumbers: { enabled: true, position: 'center', format: 'n/N' } };

export const DEFAULTS = {
  booking: { name: 'استمارة حجز', html: BOOKING_HTML, page: BOOKING_PAGE },
  contract: { name: 'استمارة تعاقد', html: CONTRACT_HTML, page: CONTRACT_PAGE },
} as const;
