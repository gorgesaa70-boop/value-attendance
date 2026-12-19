import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/material.dart' hide Text;
import 'package:flutter/services.dart' show rootBundle;
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';
import 'package:pdf/pdf.dart';
import 'package:pdf/widgets.dart' as pw;
import 'package:printing/printing.dart';
import 'package:jph_real_estate_hr/jph/widgets/app_pdf_preview.dart';
import 'package:provider/provider.dart';

import '../services/app_controller.dart';
import '../widgets/app_background.dart';
import '../pages/doc_templates/doc_print.dart';
import '../widgets/doc_logos.dart';
import '../widgets/glass_dialog.dart';
import '../widgets/glass_ui.dart';
import '../widgets/jph_form_ui.dart';

/// «عرض سعر» of any property: a unit of a project (the print button on each unit in «وحدات المشروع»), or a listed
/// resale / rental property (إعادة بيع / إيجار). Its own data is filled in, and everything is editable before printing:
///  - a project unit / a resale: المقدم ٪, a second payment after N months ٪, the years and how often an installment is
///    due — or cash (the whole price at once);
///  - a rental: the monthly rent, paid every N months, the insurance (months of rent) and the contract's years.
class UnitQuote {
  /// unit (a project's unit) · resale · rental
  String kind;
  String unitName, project, address, finishing;
  num area, meterPrice, total, downPct, secondPct, years;
  int secondMonths, everyMonths;
  /// a resale (or unit) paid all at once
  bool cash;
  /// rental: insurance in months of rent, the rent paid every N months, the contract's years
  num insuranceMonths, contractYears;
  int rentEveryMonths;
  String? developerId;
  Object? developerLogoAt;

  UnitQuote({required this.unitName, required this.project, required this.area, required this.meterPrice, required this.total,
      this.kind = 'unit', this.address = '', this.finishing = '', this.cash = false,
      this.downPct = 10, this.secondPct = 10, this.secondMonths = 3, this.years = 3, this.everyMonths = 3,
      this.insuranceMonths = 1, this.rentEveryMonths = 1, this.contractYears = 1, this.developerId, this.developerLogoAt});

  bool get rental => kind == 'rental';
  bool get resale => kind == 'resale';

  /// from a unit of the project's inventory (and the project it belongs to)
  factory UnitQuote.of(Map<String, dynamic> u, Map<String, dynamic> project) {
    num n(Object? v) => v is num ? v : num.tryParse('${v ?? ''}') ?? 0;
    final area = n(u['areaM2']) > 0 ? n(u['areaM2']) : n(u['netAreaM2']);
    final meter = n(u['meterPrice']);
    final total = n(u['unitPrice']) > 0 ? n(u['unitPrice']) : (area > 0 && meter > 0 ? (area * meter).round() : 0);
    final floor = '${u['floor'] ?? ''}'.trim();
    final name = [
      '${u['unitType'] ?? ''}'.trim(),
      if (floor.isNotEmpty) (floor.startsWith('دور') ? floor : 'دور $floor'),
      '${u['unitNo'] ?? ''}'.trim(),
    ].where((x) => x.isNotEmpty).join(' ');
    return UnitQuote(unitName: name, project: '${project['name'] ?? ''}', area: area, meterPrice: meter, total: total,
        developerId: project['developerId']?.toString(), developerLogoAt: project['developerLogoAt']);
  }

  /// from a listed resale / rental property (إعادة بيع / إيجار): a resale is cash unless a plan is set
  factory UnitQuote.listing(Map<String, dynamic> l) {
    num n(Object? v) => v is num ? v : num.tryParse('${v ?? ''}') ?? 0;
    final rental = l['kind'] == 'rental';
    final area = n(l['area']), price = n(l['price']);
    return UnitQuote(
      kind: rental ? 'rental' : 'resale', unitName: '${l['title'] ?? ''}'.trim(), project: '', address: '${l['address'] ?? ''}'.trim(),
      finishing: '${l['finishingAr'] ?? ''}'.trim(), area: area, total: price,
      meterPrice: !rental && area > 0 ? (price / area).round() : 0, cash: !rental,
    );
  }

  bool get installments => !rental && !cash;
  num get down => cash ? total : total * downPct / 100;
  num get second => cash ? 0 : total * secondPct / 100;
  num get remaining => total - down - second;
  int get count => !installments || everyMonths <= 0 ? 0 : (years * 12 / everyMonths).round();
  num get installment => count <= 0 ? 0 : remaining / count;
  num get monthly => everyMonths <= 0 ? 0 : installment / everyMonths;
  // rental
  num get rentPayment => total * rentEveryMonths;
  num get insurance => total * insuranceMonths;
  num get firstRentPayment => rentPayment + insurance;
  num get yearlyRent => total * 12;

  /// What the built-in quote prints, for its template (قوالب مستندات التطبيق → unit_quote): every figure computed here
  /// and written exactly as the built-in PDF writes it («6,739,200 مليون»). Only the chosen plan's values are sent; the
  /// template shows its other parts only when their value exists. [company] / [logo]: the header's name and logo.
  Map<String, dynamic> templateValues({required String company, String? logo}) {
    String a(num v) => '${quoteGroup(v)} ${quoteUnitWord(v)}';
    final sub = rental ? 'إيجار' : resale ? 'إعادة بيع' : project;
    return {
      'company_name': company, 'company_logo': logo, 'quote_subtitle': sub, 'unit_name': unitName,
      'unit_label': kind == 'unit' ? 'بيان الوحدة' : 'بيان العقار',
      'area': area > 0 ? '${_num(area)} متر' : '', 'finishing': finishing,
      'meter_price': !rental && meterPrice > 0 ? a(meterPrice) : '',
      'price_label': rental ? 'إيجار شهري' : kind == 'unit' ? 'إجمالي سعر الوحدة' : 'السعر', 'price': a(total),
      'address': address,
      if (rental) ...{
        'plan_rental': '1', 'monthly_rent': a(total), 'rent_every_label': 'الدفع ${_everyAr(rentEveryMonths)}', 'rent_payment': a(rentPayment),
        'insurance_label': insuranceMonths > 0 ? 'التأمين (${_monthsAr(insuranceMonths)})' : '', 'insurance': insuranceMonths > 0 ? a(insurance) : '',
        'first_payment': a(firstRentPayment), 'contract_years': _yearsAr(contractYears), 'yearly_rent': a(yearlyRent),
      } else if (cash) ...{
        'plan_cash': '1', 'cash_total': a(total),
      } else ...{
        'plan_installments': '1', 'down_label': 'المقدم (${_pct(downPct)})', 'down': a(down),
        'second_label': secondPct > 0 ? 'بعد $secondMonths شهور (${_pct(secondPct)})' : '', 'second': secondPct > 0 ? a(second) : '',
        'remaining': a(remaining), 'plan_title': 'خطة التقسيط (على ${_yearsAr(years)} - عدد $count قسط)', 'plan_years': _yearsAr(years),
        'plan_count': '$count قسط', 'installment_label': 'القسط ${_everyAr(everyMonths)}${everyMonths == 3 ? ' (قسط ربع سنوي)' : ''}',
        'installment': a(installment), 'monthly': a(monthly),
      },
    };
  }

  /// the figures make a printable quote
  bool get valid => total > 0 && (rental ? rentEveryMonths > 0 && insuranceMonths >= 0 : cash || (count > 0 && remaining >= 0));
}

/// 6739200 → «6,739,200»
String quoteGroup(num v) {
  final i = v.round().abs().toString();
  final b = StringBuffer();
  for (var k = 0; k < i.length; k++) {
    if (k > 0 && (i.length - k) % 3 == 0) b.write(',');
    b.write(i[k]);
  }
  return (v < 0 ? '-' : '') + b.toString();
}

/// the word the office writes after an amount: «مليون» from a million, «ألف» from a thousand
String quoteUnitWord(num v) => v.abs() >= 1000000 ? 'مليون' : v.abs() >= 1000 ? 'ألف' : 'جنيه';
String _pct(num v) => v == v.roundToDouble() ? '${v.toInt()}%' : '$v%';
String _num(num v) => v == v.roundToDouble() ? '${v.toInt()}' : v.toStringAsFixed(3).replaceFirst(RegExp(r'0+$'), '').replaceFirst(RegExp(r'\.$'), '');
String _everyAr(int m) => m == 1 ? 'كل شهر' : m == 2 ? 'كل شهرين' : m <= 10 ? 'كل $m شهور' : 'كل $m شهراً';
String _monthsAr(num m) => m == 1 ? 'شهر' : m == 2 ? 'شهرين' : m <= 10 ? '${_num(m)} شهور' : '${_num(m)} شهراً';
String _yearsAr(num y) => y == 1 ? 'سنة' : y == 2 ? 'سنتين' : y <= 10 ? '${_num(y)} سنوات' : '${_num(y)} سنة';

class UnitQuotePdf {
  // NOTE (PDF only): the `pdf` package's Arabic shaper matches its «الله» ligature greedily, so any word starting with
  // «ال» + an alef (الإ / الأ / الآ / الا) loses its lam-alef ligature and the letters print on top of each other.
  // Labels printed here avoid that spelling (إيجار شهري, شروط التأجير, خطة التقسيط, عدد الدفعات); the screens are unaffected.
  /// [loadLogos] false: no network (tests) — the header falls back to the company's name
  static Future<Uint8List> build(UnitQuote q, {bool loadLogos = true}) async {
    final bold = pw.Font.ttf(await rootBundle.load('assets/fonts/Cairo-Bold.ttf'));
    final regular = pw.Font.ttf(await rootBundle.load('assets/fonts/Cairo-Regular.ttf'));
    // top right: the company's logo (the owner's choice); a document without one shows the developer's, else the name
    Uint8List? logoBytes;
    String company = 'VALUNIVO';
    if (loadLogos) {
      try {
        logoBytes = await DocLogos.company();
        if (logoBytes == null && q.developerId != null) logoBytes = await DocLogos.developer(q.developerId!, at: q.developerLogoAt);
        company = await DocLogos.companyName();
      } catch (_) {}
    }
    final logo = logoBytes == null ? null : pw.MemoryImage(logoBytes);
    final sub = q.rental ? 'إيجار' : q.resale ? 'إعادة بيع' : q.project;

    const orange = PdfColor.fromInt(0xFFD97706), ink = PdfColor.fromInt(0xFF111827), muted = PdfColor.fromInt(0xFF6B7280);
    const line = PdfColor.fromInt(0xFFE5E7EB), soft = PdfColor.fromInt(0xFFF8FAFC), purple = PdfColor.fromInt(0xFF7E22CE);
    const purpleSoft = PdfColor.fromInt(0xFFFAF5FF), red = PdfColor.fromInt(0xFFDC2626), green = PdfColor.fromInt(0xFF16A34A);
    pw.TextStyle t(double size, {PdfColor color = ink, bool b = true}) => pw.TextStyle(font: b ? bold : regular, fontSize: size, color: color);
    pw.Widget txt(String s, pw.TextStyle st, {pw.TextAlign align = pw.TextAlign.right}) =>
        pw.Text(s, style: st, textDirection: pw.TextDirection.rtl, textAlign: align);
    pw.Widget amount(num v, {PdfColor color = ink, double size = 15}) => pw.Row(mainAxisSize: pw.MainAxisSize.min, children: [
          txt(quoteGroup(v), t(size, color: color)),
          pw.SizedBox(width: 4),
          txt(quoteUnitWord(v), t(size * 0.7, color: color)),
        ]);
    pw.Widget section(String title) => pw.Container(
          margin: const pw.EdgeInsets.only(top: 18, bottom: 8),
          child: pw.Row(mainAxisAlignment: pw.MainAxisAlignment.start, children: [
            pw.Container(width: 3, height: 16, color: orange),
            pw.SizedBox(width: 6),
            txt(title, t(12.5)),
          ]),
        );
    pw.Widget cell(String label, pw.Widget value) => pw.Expanded(
          child: pw.Column(crossAxisAlignment: pw.CrossAxisAlignment.center, children: [
            txt(label, t(9, color: muted, b: false), align: pw.TextAlign.center),
            pw.SizedBox(height: 4),
            value,
          ]),
        );
    pw.TableRow row(String label, pw.Widget value, {bool head = false}) => pw.TableRow(
          decoration: head ? const pw.BoxDecoration(color: soft) : null,
          children: [
            pw.Padding(padding: const pw.EdgeInsets.symmetric(horizontal: 10, vertical: 9), child: pw.Align(alignment: pw.Alignment.centerLeft, child: value)),
            pw.Padding(padding: const pw.EdgeInsets.symmetric(horizontal: 10, vertical: 9), child: txt(label, t(11))),
          ],
        );

    final doc = pw.Document(title: 'عرض سعر ${q.unitName}', author: company);
    doc.addPage(pw.Page(
      pageFormat: PdfPageFormat.a4,
      margin: const pw.EdgeInsets.fromLTRB(36, 34, 36, 28),
      textDirection: pw.TextDirection.rtl,
      build: (_) => pw.Column(crossAxisAlignment: pw.CrossAxisAlignment.stretch, children: [
        // ---- header: the company's logo · the title and the project (or resale / rental) · the property
        pw.Row(crossAxisAlignment: pw.CrossAxisAlignment.center, children: [
          pw.SizedBox(width: 140, child: pw.Align(alignment: pw.Alignment.centerRight,
              child: logo == null ? txt(company, t(13, color: ink)) : pw.Image(logo, height: 40, fit: pw.BoxFit.contain))),
          pw.Expanded(
            child: pw.Column(children: [
              txt('عرض سعر', t(18), align: pw.TextAlign.center),
              if (sub.isNotEmpty) txt(sub, t(11.5, color: orange), align: pw.TextAlign.center),
            ]),
          ),
          pw.SizedBox(
            width: 140,
            child: pw.Align(
              alignment: pw.Alignment.centerLeft,
              child: pw.Container(
                padding: const pw.EdgeInsets.symmetric(horizontal: 12, vertical: 5),
                decoration: pw.BoxDecoration(color: const PdfColor.fromInt(0xFFFEF3C7), borderRadius: pw.BorderRadius.circular(12),
                    border: pw.Border.all(color: const PdfColor.fromInt(0xFFFCD34D))),
                child: txt(q.unitName, t(9.5, color: const PdfColor.fromInt(0xFFB45309)), align: pw.TextAlign.center),
              ),
            ),
          ),
        ]),
        pw.SizedBox(height: 10),
        pw.Container(height: 2.5, color: orange),
        pw.SizedBox(height: 16),
        // ---- the property at a glance
        pw.Container(
          padding: const pw.EdgeInsets.symmetric(vertical: 12, horizontal: 8),
          decoration: pw.BoxDecoration(color: soft, borderRadius: pw.BorderRadius.circular(8), border: pw.Border.all(color: line)),
          child: pw.Row(children: [
            cell(q.kind == 'unit' ? 'بيان الوحدة' : 'بيان العقار', txt(q.unitName, t(12.5), align: pw.TextAlign.center)),
            if (q.area > 0) cell('إجمالي المساحة', txt('${_num(q.area)} متر', t(14), align: pw.TextAlign.center)),
            if (q.finishing.isNotEmpty) cell('التشطيب', txt(q.finishing, t(12.5), align: pw.TextAlign.center)),
            if (!q.rental && q.meterPrice > 0) cell('سعر المتر', amount(q.meterPrice, color: const PdfColor.fromInt(0xFFB45309), size: 14)),
            cell(q.rental ? 'إيجار شهري' : q.kind == 'unit' ? 'إجمالي سعر الوحدة' : 'السعر',
                amount(q.total, color: const PdfColor.fromInt(0xFFB45309), size: 14)),
          ]),
        ),
        if (q.address.isNotEmpty) ...[
          pw.SizedBox(height: 6),
          txt('العنوان: ${q.address}', t(10, color: muted, b: false)),
        ],
        if (q.rental) ...[
          // ---- a rental: the rent, how often it's paid, the insurance, the first payment
          section('شروط التأجير'),
          pw.Table(
            border: pw.TableBorder.all(color: line),
            columnWidths: const {0: pw.FlexColumnWidth(1), 1: pw.FlexColumnWidth(1)},
            children: [
              row('البيان', txt('القيمة', t(10, color: muted)), head: true),
              row('إيجار شهري', amount(q.total, size: 12.5)),
              row('الدفع ${_everyAr(q.rentEveryMonths)}', amount(q.rentPayment, size: 12.5)),
              if (q.insuranceMonths > 0) row('التأمين (${_monthsAr(q.insuranceMonths)})', amount(q.insurance, size: 12.5)),
              row('أول دفعة عند التعاقد', amount(q.firstRentPayment, color: red, size: 12.5)),
              row('مدة العقد', txt(_yearsAr(q.contractYears), t(12.5))),
              row('إجمالي إيجار السنة', amount(q.yearlyRent, color: green, size: 12.5)),
            ],
          ),
        ] else if (q.cash) ...[
          section('طريقة السداد'),
          pw.Table(
            border: pw.TableBorder.all(color: line),
            columnWidths: const {0: pw.FlexColumnWidth(1), 1: pw.FlexColumnWidth(1)},
            children: [
              row('البيان', txt('القيمة المدفوعة', t(10, color: muted)), head: true),
              row('كاش — السعر بالكامل', amount(q.total, color: green, size: 12.5)),
            ],
          ),
        ] else ...[
        // ---- the payments
        section('تفاصيل الدفعات والمقدم'),
        pw.Table(
          border: pw.TableBorder.all(color: line),
          columnWidths: const {0: pw.FlexColumnWidth(1), 1: pw.FlexColumnWidth(1)},
          children: [
            row('البيان', txt('القيمة المدفوعة', t(10, color: muted)), head: true),
            row('المقدم (${_pct(q.downPct)})', amount(q.down, size: 12.5)),
            if (q.secondPct > 0) row('بعد ${q.secondMonths} شهور (${_pct(q.secondPct)})', amount(q.second, size: 12.5)),
            row('المبلغ المتبقي', amount(q.remaining, color: red, size: 12.5)),
          ],
        ),
        // ---- the installments
        pw.SizedBox(height: 16),
        pw.Container(
          padding: const pw.EdgeInsets.all(12),
          decoration: pw.BoxDecoration(color: purpleSoft, borderRadius: pw.BorderRadius.circular(8),
              border: pw.Border.all(color: const PdfColor.fromInt(0xFFE9D5FF))),
          child: pw.Column(crossAxisAlignment: pw.CrossAxisAlignment.stretch, children: [
            txt('خطة التقسيط (على ${_yearsAr(q.years)} - عدد ${q.count} قسط)', t(12, color: purple)),
            pw.SizedBox(height: 8),
            pw.Row(children: [
              pw.Expanded(child: _box(txt, t, 'مدة التقسيط', txt(_yearsAr(q.years), t(13, color: purple)))),
              pw.SizedBox(width: 8),
              pw.Expanded(child: _box(txt, t, 'عدد الدفعات', txt('${q.count} قسط', t(13, color: purple)))),
            ]),
            pw.SizedBox(height: 8),
            _box(txt, t, 'القسط ${_everyAr(q.everyMonths)}${q.everyMonths == 3 ? ' (قسط ربع سنوي)' : ''}', amount(q.installment, color: purple, size: 17)),
          ]),
        ),
        // ---- monthly
        section('القسط الشهري'),
        pw.Table(
          border: pw.TableBorder.all(color: line),
          columnWidths: const {0: pw.FlexColumnWidth(1), 1: pw.FlexColumnWidth(1)},
          children: [row('كل شهر', amount(q.monthly, color: green, size: 14))],
        ),
        ],
        pw.Spacer(),
        pw.Container(height: 0.8, color: line),
        pw.SizedBox(height: 6),
        pw.Row(mainAxisAlignment: pw.MainAxisAlignment.spaceBetween, children: [
          txt('عرض سعر ${q.unitName}', t(8.5, color: muted, b: false)),
          txt('صفحة 1 من 1', t(8.5, color: muted, b: false)),
        ]),
      ]),
    ));
    return doc.save();
  }

  static pw.Widget _box(pw.Widget Function(String, pw.TextStyle, {pw.TextAlign align}) txt, pw.TextStyle Function(double, {PdfColor color, bool b}) t,
          String label, pw.Widget value) =>
      pw.Container(
        padding: const pw.EdgeInsets.symmetric(horizontal: 12, vertical: 8),
        decoration: pw.BoxDecoration(color: PdfColors.white, borderRadius: pw.BorderRadius.circular(6),
            border: pw.Border.all(color: const PdfColor.fromInt(0xFFF3E8FF))),
        child: pw.Column(crossAxisAlignment: pw.CrossAxisAlignment.start, children: [
          txt(label, t(9, color: const PdfColor.fromInt(0xFF7E22CE), b: false)),
          pw.SizedBox(height: 3),
          value,
        ]),
      );
}

/// the print button of a project's unit: the plan (filled from the unit, every figure editable) → the A4 preview
Future<void> printUnitQuote(BuildContext context, bool isDark, Map<String, dynamic> unit, Map<String, dynamic> project) =>
    _editAndPrint(context, isDark, UnitQuote.of(unit, project));

/// «عرض سعر» of a listed resale / rental property
Future<void> printListingQuote(BuildContext context, bool isDark, Map<String, dynamic> listing) =>
    _editAndPrint(context, isDark, UnitQuote.listing(listing));

Future<void> _editAndPrint(BuildContext context, bool isDark, UnitQuote q) async {
  String s(num v) => v == 0 ? '' : _num(v);
  final name = TextEditingController(text: q.unitName), area = TextEditingController(text: s(q.area)),
      meter = TextEditingController(text: s(q.meterPrice)), total = TextEditingController(text: s(q.total)),
      down = TextEditingController(text: s(q.downPct)), second = TextEditingController(text: s(q.secondPct)),
      secondM = TextEditingController(text: '${q.secondMonths}'), years = TextEditingController(text: s(q.years)),
      every = TextEditingController(text: '${q.everyMonths}'), address = TextEditingController(text: q.address),
      insurance = TextEditingController(text: s(q.insuranceMonths)), rentEvery = TextEditingController(text: '${q.rentEveryMonths}'),
      contract = TextEditingController(text: s(q.contractYears));
  num n(TextEditingController c) => num.tryParse(c.text.trim().replaceAll(',', '')) ?? 0;
  void apply() {
    q
      ..unitName = name.text.trim()
      ..address = address.text.trim()
      ..area = n(area)
      ..meterPrice = n(meter)
      ..total = n(total)
      ..downPct = n(down)
      ..secondPct = n(second)
      ..secondMonths = n(secondM).toInt()
      ..years = n(years)
      ..everyMonths = n(every).toInt()
      ..insuranceMonths = n(insurance)
      ..rentEveryMonths = n(rentEvery).toInt()
      ..contractYears = n(contract);
  }

  final ok = await showDialog<bool>(
    context: context,
    builder: (ctx) => StatefulBuilder(builder: (ctx, set) {
      apply();
      void recalc() => set(() {
            // المساحة × سعر المتر = إجمالي السعر (it can still be typed in by hand)
            if (n(area) > 0 && n(meter) > 0) total.text = '${(n(area) * n(meter)).round()}';
          });
      Widget f(String label, TextEditingController c, {bool number = true, VoidCallback? onChange, String? suffix}) => Padding(
            padding: const EdgeInsets.only(bottom: 10),
            child: JphUi.input(isDark: isDark, label: label, controller: c, number: number, suffix: suffix, big: false,
                onChanged: (_) => onChange == null ? set(() {}) : onChange()),
          );
      Widget line(String k, num v, {Color? color}) => Padding(
            padding: const EdgeInsets.symmetric(vertical: 3),
            child: Row(children: [
              Expanded(child: Text(k, style: TextStyle(color: JphUi.sub(isDark)))),
              Text('${quoteGroup(v)} ${quoteUnitWord(v)}', style: TextStyle(fontWeight: FontWeight.w800, color: color ?? JphUi.text(isDark))),
            ]),
          );
      return GlassAlertDialog(
        icon: Icon(Icons.print_rounded, color: Ar.accent, size: 32),
        title: const Text('عرض سعر'),
        content: SizedBox(
          width: 460,
          child: SingleChildScrollView(
            child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
              f(q.kind == 'unit' ? 'اسم الوحدة' : 'العقار', name, number: false),
              if (q.kind != 'unit') f('العنوان', address, number: false),
              f('إجمالي المساحة', area, onChange: q.rental ? null : recalc, suffix: 'م'),
              if (q.rental) ...[
                f('الإيجار الشهري', total),
                Row(children: [
                  Expanded(child: f('الدفع كل (شهور)', rentEvery)),
                  const SizedBox(width: 8),
                  Expanded(child: f('التأمين (شهور)', insurance)),
                  const SizedBox(width: 8),
                  Expanded(child: f('مدة العقد (سنين)', contract)),
                ]),
                const Divider(),
                line('الدفع ${_everyAr(q.rentEveryMonths)}', q.rentPayment),
                if (q.insuranceMonths > 0) line('التأمين', q.insurance),
                line('أول دفعة عند التعاقد', q.firstRentPayment, color: Ar.red),
                line('إجمالي إيجار السنة', q.yearlyRent, color: Ar.green),
              ] else ...[
                f('سعر المتر', meter, onChange: recalc),
                f(q.kind == 'unit' ? 'إجمالي سعر الوحدة' : 'السعر', total),
                SegmentedButton<bool>(
                  segments: const [
                    ButtonSegment(value: true, label: Text('كاش'), icon: Icon(Icons.payments_rounded)),
                    ButtonSegment(value: false, label: Text('تقسيط'), icon: Icon(Icons.event_repeat_rounded)),
                  ],
                  selected: {q.cash},
                  onSelectionChanged: (v) => set(() => q.cash = v.first),
                ),
                const SizedBox(height: 10),
                if (!q.cash) ...[
                  Row(children: [
                    Expanded(child: f('المقدم', down, suffix: '%')),
                    const SizedBox(width: 8),
                    Expanded(child: f('دفعة تانية', second, suffix: '%')),
                    const SizedBox(width: 8),
                    Expanded(child: f('بعد (شهور)', secondM)),
                  ]),
                  Row(children: [
                    Expanded(child: f('مدة التقسيط (سنين)', years)),
                    const SizedBox(width: 8),
                    Expanded(child: f('قسط كل (شهور)', every)),
                  ]),
                ],
                const Divider(),
                if (q.cash)
                  line('كاش — السعر بالكامل', q.total, color: Ar.green)
                else ...[
                  line('المقدم ${_pct(q.downPct)}', q.down),
                  if (q.secondPct > 0) line('بعد ${q.secondMonths} شهور ${_pct(q.secondPct)}', q.second),
                  line('المبلغ المتبقي', q.remaining, color: Ar.red),
                  line('القسط ${_everyAr(q.everyMonths)} (${q.count} قسط)', q.installment),
                  line('كل شهر', q.monthly, color: Ar.green),
                ],
              ],
            ]),
          ),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('إلغاء')),
          FilledButton.icon(
            onPressed: q.valid ? () => Navigator.pop(ctx, true) : null,
            icon: const Icon(Icons.print_rounded),
            label: const Text('معاينة وطباعة'),
          ),
        ],
      );
    }),
  );
  if (ok != true || !context.mounted) return;
  apply();
  // its published template (قوالب مستندات التطبيق → عرض سعر), else the built-in quote exactly as before
  if (docTemplatesPrintHere) {
    var done = false;
    try {
      Uint8List? logoBytes = await DocLogos.company();
      if (logoBytes == null && q.developerId != null) logoBytes = await DocLogos.developer(q.developerId!, at: q.developerLogoAt);
      final company = await DocLogos.companyName();
      if (!context.mounted) return;
      done = await printWithTemplate(context, 'unit_quote', sourceKey: 'unit_quote:${q.kind}:${q.project}:${q.unitName}'.characters.take(200).toString(),
          title: 'عرض سعر ${q.unitName}', values: q.templateValues(company: company, logo: imageDataUrl(logoBytes)));
    } catch (_) {
      done = false; // the built-in quote
    }
    if (done || !context.mounted) return;
  }
  await Navigator.of(context).push(MaterialPageRoute(builder: (_) => UnitQuotePage(quote: q)));
}

class UnitQuotePage extends StatelessWidget {
  final UnitQuote quote;
  const UnitQuotePage({super.key, required this.quote});

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    return AppBackground(
      child: Directionality(
        textDirection: ui.TextDirection.rtl,
        child: Scaffold(
          backgroundColor: Colors.transparent,
          body: SafeArea(
            child: Column(children: [
              JphUi.header(context, isDark: isDark, isRTL: true, title: 'عرض سعر'),
              Expanded(
                child: AppPdfPreview(
                  build: (_) => UnitQuotePdf.build(quote),
                  initialPageFormat: PdfPageFormat.a4,
                  canChangePageFormat: false,
                  canChangeOrientation: false,
                  canDebug: false,
                  allowSharing: true,
                  allowPrinting: true,
                  pdfFileName: 'عرض سعر ${quote.unitName}.pdf',
                  dynamicLayout: false,
                  actionBarTheme: PdfActionBarTheme(backgroundColor: JphUi.primary(isDark), iconColor: Colors.white),
                ),
              ),
            ]),
          ),
        ),
      ),
    );
  }
}
