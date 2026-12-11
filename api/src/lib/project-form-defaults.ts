/**
 * The two default templates every project gets (استمارة حجز / استمارة تعاقد).
 *
 * Booking: the company's approved reservation form, word for word as the app already prints it
 * (app/lib/jph/forms/reservation_form_pdf.dart), with each written-in value replaced by its merge field. The parts that
 * form shows only when a value exists (the maintenance deposit sentence, an amount's words) carry data-if, so they are
 * left out the same way.
 *
 * Cancellation (114, owner 2026-12-10): «إيصال استلام مبلغ نقدي وإقرار بإلغاء حجز ومخالصة نهائية» — the wording and layout of the
 * receipt the owner sent (Value Square), with the client's / unit's / amounts written in replaced by merge fields; the
 * company's own name and registration numbers are written as on that receipt (editable in the template).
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

// ------------------------------------------------------------------ «استمارة إلغاء حجز» (114)
const NAVY = '#13294b';
const LBL = 'border:1px solid #c9d3df;padding:5px 10px;background-color:#eef3f8;font-weight:bold;width:22%;white-space:nowrap';
const VAL = 'border:1px solid #c9d3df;padding:5px 10px';
const cell = (t: string, extra = '') => `<td style="${VAL};${extra}">${t}</td>`;
const lbl = (t: string) => `<td style="${LBL}">${t}</td>`;
const box = (rows: string[]) => `<table style="width:100%;border-collapse:collapse;margin-top:4px"><tbody>${rows.map((r) => `<tr>${r}</tr>`).join('')}</tbody></table>`;
const sec = (t: string) => `<p style="margin:10px 0 2px 0;font-weight:bold;font-size:12pt;border-bottom:1px solid #c9d3df;padding-bottom:3px">${t}</p>`;
const COMPANY = 'فاليو اسكوير';
const line = '<span style="letter-spacing:1px">______________________</span>';
const dashed = (t: string) => `<div style="border:1px dashed #9aa7b6;height:38px;margin-top:8px;text-align:center;color:#9aa7b6;padding-top:10px">${t}</div>`;

export const CANCELLATION_HTML = [
  `<table class="va-noborder" style="width:100%;border-collapse:collapse;border-bottom:3px solid ${NAVY}"><tbody><tr>`,
  `<td style="width:38%;text-align:right;vertical-align:middle;border:none;padding-bottom:6px"><span style="font-size:16pt;font-weight:bold;color:${NAVY}">شركة ${COMPANY}</span><br><span style="font-size:9.5pt;color:#555">س.ت: 26121 &nbsp;|&nbsp; ب.ض: 593-902-772</span></td>`,
  `<td style="width:24%;text-align:center;vertical-align:middle;border:none"><img data-field="office_logo" class="va-field-img" alt="لوجو الشركة" style="max-width:170px;max-height:60px" src="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw=="></td>`,
  `<td style="width:38%;text-align:left;vertical-align:middle;border:none;font-size:10pt"><b>التاريخ:</b> ${f('refund_paid_on', 'تاريخ صرف المبلغ')} م<br><b>المرجع:</b> استمارة حجز رقم ${f('unit_no', 'رقم الوحدة')}</td>`,
  `</tr></tbody></table>`,
  `<div style="margin:12px 0 4px 0;border:1px solid #c9d3df;border-right:6px solid ${NAVY};border-left:6px solid ${NAVY};background-color:#f5f7fa;padding:10px;text-align:center;font-size:15pt;font-weight:bold;color:${NAVY}">إيصال استلام مبلغ نقدي وإقرار بإلغاء حجز ومخالصة نهائية</div>`,
  sec('أولاً: بيانات العميل (المُقر والمستلم)'),
  box([
    `${lbl('الاسم بالكامل')}<td colspan="3" style="${VAL};font-weight:bold">${f('client_name', 'اسم العميل')}</td>`,
    `${lbl('الرقم القومي')}${cell(f('client_national_id', 'الرقم القومي'))}${lbl('رقم الهاتف')}${cell(f('client_phone', 'تليفون العميل'))}`,
    `${lbl('العنوان')}<td colspan="3" style="${VAL}">${f('client_address', 'عنوان العميل')}</td>`,
  ]),
  sec('ثانياً: بيانات الوحدة محل الإلغاء'),
  box([
    `${lbl('نوع الوحدة')}${cell(f('unit_type', 'نوع الوحدة'))}${lbl('رقم الوحدة')}${cell(f('unit_no', 'رقم الوحدة'), 'font-weight:bold')}`,
    `${lbl('مساحة الوحدة')}${cell(`${f('area_m2', 'المساحة')} م²`)}${lbl('إجمالي ثمن الوحدة')}${cell(`${f('unit_price', 'سعر الوحدة')} جنيه مصري`)}`,
    `${lbl('تاريخ استمارة الحجز')}${cell(f('reserved_on', 'تاريخ الحجز'))}${lbl('مبلغ جدية الحجز')}${cell(`${f('deposit_amount', 'مبلغ الحجز')} جنيه مصري`, 'font-weight:bold')}`,
  ]),
  sec('ثالثاً: نص الإقرار والاستلام'),
  p(`أقر أنا الموقع أدناه / <b>${f('client_name', 'اسم العميل')}</b>، بكامل أهليتي القانونية والمعتبرة شرعاً وقانوناً، بأنني قد استلمت اليوم من السادة / <b>شركة ${COMPANY}</b> مبلغاً وقدره <b>${f('refund_amount', 'المبلغ المسترد')} جنيه مصري</b> (فقط ${f('refund_amount_words', 'المبلغ المسترد تفقيط')} جنيه مصري لا غير) <b>${f('refund_method', 'طريقة صرف المبلغ')}</b>، وذلك قيمة <b>استرداد كامل مبلغ جدية الحجز</b> المدفوع مني بموجب استمارة الحجز المؤرخة في <b>${f('reserved_on', 'تاريخ الحجز')}</b> والخاصة بالوحدة رقم (<b>${f('unit_no', 'رقم الوحدة')}</b>).`, 'text-align:justify;line-height:1.8'),
  sec('رابعاً: بنود الإلغاء والمخالصة النهائية'),
  `<ol style="margin:6px 0 0 0;padding-right:22px">`,
  `<li>أقر برغبتي التامة والنهائية في <b>إلغاء حجز</b> الوحدة الموضحة بياناتها أعلاه بناءً على طلبي ورضاي التام ودون أدنى إكراه.</li>`,
  `<li>يُعد هذا الإيصال بمثابة <b>مخالصة نهائية وشاملة</b> تبرئ ذمة <b>شركة ${COMPANY}</b> من أي التزامات مالية أو قانونية أو تعاقدية تتعلق باستمارة الحجز المشار إليها أو بالوحدة المذكورة، وليس لي الحق في المطالبة بأي مبالغ أو تعويضات أخرى حالياً أو مستقبلاً.</li>`,
  `<li>أقر بتسليم أصل استمارة الحجز الخاصة بي إلى إدارة الشركة لإلغائها والتأشير عليها بما يفيد الإلغاء.</li>`,
  `</ol>`,
  p(`<b>وهذا إقرار مني بالاستلام وإلغاء الحجز والمخالصة النهائية،،،</b>`, 'text-align:center;margin-top:10px'),
  `<table style="width:100%;border-collapse:collapse;margin-top:12px"><tbody>`,
  `<tr><td style="width:50%;background-color:${NAVY};color:#ffffff;font-weight:bold;text-align:center;padding:7px;border:1px solid ${NAVY}">بيانات وتوقيع المستلم (العميل)</td>`,
  `<td style="width:50%;background-color:${NAVY};color:#ffffff;font-weight:bold;text-align:center;padding:7px;border:1px solid ${NAVY}">اعتماد إدارة الشركة</td></tr>`,
  `<tr><td class="va-signature" style="border:1px solid #c9d3df;padding:10px;vertical-align:top">`,
  `<p style="margin:0 0 6px 0"><b>الاسم:</b> ${f('client_name', 'اسم العميل')}</p><p style="margin:0 0 6px 0"><b>الرقم القومي:</b> ${f('client_national_id', 'الرقم القومي')}</p>`,
  `<p style="margin:0"><b>التوقيع:</b> ${line}</p>${dashed('بصمة الإبهام (اختياري)')}</td>`,
  `<td class="va-signature" style="border:1px solid #c9d3df;padding:10px;vertical-align:top">`,
  `<p style="margin:0 0 6px 0"><b>الإدارة المالية:</b> ${line}</p><p style="margin:0 0 6px 0"><b>مدير المبيعات:</b> ${line}</p>`,
  `<p style="margin:0"><b>التاريخ:</b> ${f('refund_paid_on', 'تاريخ صرف المبلغ')} م</p>${dashed('ختم الشركة الرسمي')}</td></tr>`,
  `</tbody></table>`,
].join('');

export const CANCELLATION_PAGE: PageSettings = { ...DEFAULT_PAGE, margins: { top: 12, right: 16, bottom: 14, left: 16 }, fontSize: 10.5, lineHeight: 1.55,
  footer: `<p style="font-size:8.5pt;color:#777;border-top:1px solid #c9d3df;padding-top:3px">شركة ${COMPANY} — إيصال استلام وإلغاء حجز</p>`,
  pageNumbers: { enabled: true, position: 'left', format: 'n/N' } };

export const DEFAULTS = {
  booking: { name: 'استمارة حجز', html: BOOKING_HTML, page: BOOKING_PAGE },
  contract: { name: 'استمارة تعاقد', html: CONTRACT_HTML, page: CONTRACT_PAGE },
  cancellation: { name: 'استمارة إلغاء حجز', html: CANCELLATION_HTML, page: CANCELLATION_PAGE },
} as const;
