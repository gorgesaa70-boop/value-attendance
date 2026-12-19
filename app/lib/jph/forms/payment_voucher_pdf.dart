import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart' show rootBundle;
import 'package:pdf/pdf.dart';
import 'package:pdf/widgets.dart' as pw;
import 'package:printing/printing.dart';
import 'package:jph_real_estate_hr/jph/widgets/app_pdf_preview.dart';
import 'package:provider/provider.dart';

import '../services/app_controller.dart';
import '../widgets/app_background.dart';
import '../widgets/jph_form_ui.dart';
import 'reservation_form_pdf.dart' show arabicWords;
import '../widgets/doc_logos.dart';
import '../pages/doc_templates/doc_print.dart';

/// «إيصال صرف نقدية» of an expense (الإيجار، الأوفيس بوي، الفواتير …): printed, signed by whoever received the money,
/// then its photo is added to the expense. The same voucher prints a transfer between the boxes or a payout (سلفة / قبض …)
/// when [x] carries its own 'voucherTitle', 'rows' [[label, value]…] and 'signers'. Every voucher has the company's logo and name.
class PaymentVoucher {
  /// a transfer between خزنة المكتب and خزنة المحاسب
  static Map<String, dynamic> transfer(Map<String, dynamic> t) {
    final toHr = t['direction'] == 'office_to_hr';
    final amount = t['amountExecuted'] ?? t['amountRequested'] ?? t['amount'];
    return {
      'voucherTitle': 'إيصال تحويل نقدية', 'refNo': t['refNo'], 'occurredAt': t['executedAt'] ?? t['receivedAt'] ?? t['requestedAt'] ?? t['at'],
      'amount': (amount is num ? amount : num.tryParse('$amount') ?? 0).abs(),
      'rows': [
        ['من', toHr ? 'خزنة المكتب' : 'خزنة المحاسب'],
        ['إلى', toHr ? 'خزنة المحاسب' : 'خزنة المكتب'],
        ['__amount', ''],
        ['وذلك عن', '${t['reason'] ?? t['label'] ?? ''}'],
        if (t['executedByName'] != null) ['سلّمها', '${t['executedByName']}'],
        if (t['receivedByName'] != null) ['استلمها', '${t['receivedByName']}'],
      ],
      'signers': ['المسلِّم', 'المستلم', 'المدير'],
      'fileName': 'إيصال تحويل ${t['refNo'] ?? ''}',
      // the same values for its template (قوالب مستندات التطبيق → voucher_transfer)
      'docType': 'voucher_transfer', 'docSource': 'transfer:${t['id'] ?? t['refNo'] ?? ''}',
      'docValues': {
        'from_box': toHr ? 'خزنة المكتب' : 'خزنة المحاسب', 'to_box': toHr ? 'خزنة المحاسب' : 'خزنة المكتب',
        'reason': '${t['reason'] ?? t['label'] ?? ''}', 'executed_by': t['executedByName'], 'received_by': t['receivedByName'],
      },
    };
  }

  /// a payout out of خزنة المحاسب: سلفة / قبض / عمولة / مصاريف عمل
  static Map<String, dynamic> payout(Map<String, dynamic> e) {
    const kinds = {'advance': 'سلفة', 'salary': 'مرتب', 'commission': 'عمولة', 'work_expense': 'مصاريف عمل'};
    final kind = kinds['${e['payoutKind'] ?? ''}'] ?? 'صرف';
    final amount = e['amount'] is num ? e['amount'] as num : num.tryParse('${e['amount']}') ?? 0;
    final period = '${e['period'] ?? ''}';
    final month = period.length >= 7 ? period.substring(0, 7) : '';
    // the payout's own note, unless it only repeats the kind and the month («مرتب 2026-12»)
    final note = '${e['label'] ?? ''}'.trim();
    final extra = note.isEmpty || note == '$kind $month' || (month.isNotEmpty && note.contains(month) && note.contains(kind)) ? '' : ' — $note';
    return {
      'voucherTitle': 'إيصال صرف $kind', 'refNo': e['refNo'], 'occurredAt': e['at'], 'amount': amount.abs(),
      'rows': [
        ['صرفنا للسيد / ة', '${e['toName'] ?? ''}'],
        ['__amount', ''],
        ['وذلك عن', '$kind${month.isNotEmpty ? ' — شهر $month' : ''}$extra'],
        ['طريقة الصرف', 'نقداً — من خزنة المحاسب'],
      ],
      'signers': ['المستلم', 'المحاسب', 'المدير'],
      'fileName': 'إيصال صرف $kind - ${e['toName'] ?? ''}',
      'docType': 'voucher_payout', 'docSource': 'payout:${e['id'] ?? e['refNo'] ?? ''}',
      'docValues': {'payout_kind': kind, 'recipient_name': '${e['toName'] ?? ''}', 'purpose': '$kind${month.isNotEmpty ? ' — شهر $month' : ''}$extra'},
    };
  }

  /// 2026-12-14 (owner): «إيصال استلام نقدية» of a collection (التحصيلات) — like an expense's «إيصال صرف», signed by
  /// whoever paid and whoever received the money. Its own template type (a customized expense voucher never prints it).
  static Map<String, dynamic> receipt(Map<String, dynamic> r) {
    final amount = r['amount'] is num ? r['amount'] as num : num.tryParse('${r['amount']}') ?? 0;
    final purpose = '${r['purpose'] ?? ''}'.trim();
    final kind = '${r['kindAr'] ?? ''}'.trim();
    const methods = {'cash': 'نقداً', 'bank_transfer': 'تحويل بنكي', 'cheque': 'شيك', 'card': 'كارت', 'wallet': 'محفظة'};
    final method = methods['${r['paymentMethod'] ?? 'cash'}'] ?? 'نقداً';
    return {
      'voucherTitle': 'إيصال استلام نقدية', 'refNo': r['receiptNo'] ?? r['refNo'], 'occurredAt': r['occurredAt'], 'amount': amount.abs(),
      'rows': [
        ['استلمنا من السيد / ة', '${r['payerName'] ?? ''}'],
        if ('${r['payerPhone'] ?? ''}'.trim().isNotEmpty) ['موبايل', '${r['payerPhone']}'],
        ['__amount', ''],
        ['وذلك عن', [kind, purpose].where((x) => x.isNotEmpty).join(' — ')],
        ['طريقة الدفع', method],
        if (r['actualRecipientName'] != null) ['استلمها', '${r['actualRecipientName']}'],
      ],
      'signers': ['الدافع', 'المستلم', 'المحاسب'],
      'fileName': 'إيصال استلام ${r['receiptNo'] ?? ''} - ${r['payerName'] ?? ''}',
      'docType': 'voucher_receipt', 'docSource': 'receipt:${r['id'] ?? r['receiptNo'] ?? ''}',
      'docValues': {'payer_name': '${r['payerName'] ?? ''}', 'purpose': [kind, purpose].where((x) => x.isNotEmpty).join(' — '), 'payment_method': method},
    };
  }

  /// 2026-12-03 (owner): a marketing company's monthly fee («راتب ثابت») — printed BEFORE paying it, signed on handing over
  static Map<String, dynamic> company(Map<String, dynamic> c, String month) {
    final fixed = c['kind'] != 'commission';
    final amount = (c['left'] is num ? c['left'] as num : num.tryParse('${c['left']}') ?? 0);
    final what = fixed ? 'راتب شركة تسويق' : 'عمولة شركة تسويق';
    return {
      'voucherTitle': 'إيصال صرف $what', 'refNo': '', 'occurredAt': DateTime.now().toIso8601String(), 'amount': amount.abs(),
      'rows': [
        ['صرفنا للسادة', '${c['name'] ?? ''}'],
        ['__amount', ''],
        ['وذلك عن', fixed ? 'الراتب الثابت — شهر $month' : 'العمولة المستحقة${month.isEmpty ? '' : ' — حتى شهر $month'}'],
        ['طريقة الصرف', 'نقداً'],
      ],
      'signers': ['المستلم عن الشركة', 'المحاسب', 'المدير'],
      'fileName': 'إيصال صرف $what - ${c['name'] ?? ''} - $month',
      'docType': 'voucher_company', 'docSource': 'marketing_company:${c['id'] ?? ''}:$month',
      'docValues': {
        'what': what, 'payee_company': '${c['name'] ?? ''}',
        'purpose': fixed ? 'الراتب الثابت — شهر $month' : 'العمولة المستحقة${month.isEmpty ? '' : ' — حتى شهر $month'}',
      },
    };
  }

  /// The voucher [x] for its template (قوالب مستندات التطبيق): its type, its record and the values it shows — the same
  /// ones the built-in voucher prints (number, day, amount, names, reason). The words of the amount are the server's.
  static Future<({String type, String source, Map<String, dynamic> values})> templateOf(Map<String, dynamic> x) async {
    final amount = (x['amount'] as num?) ?? num.tryParse('${x['amount']}') ?? 0;
    final common = <String, dynamic>{
      'company_name': await DocLogos.companyName(),
      'company_logo': await companyLogoDataUrl(fallbackAsset: 'assets/forms/reservation/value_group_logo.png'),
      'ref_no': '${x['refNo'] ?? ''}',
      // the day the built-in voucher prints (its moment in local time, else today)
      'date': localDay(x['occurredAt']).isEmpty ? localDay(DateTime.now().toIso8601String()) : localDay(x['occurredAt']),
      'amount': amount,
    };
    if (x['docType'] != null) {
      final v = {...common, ...((x['docValues'] as Map?) ?? const {}).cast<String, dynamic>()};
      if (x['docType'] == 'voucher_company') v.remove('ref_no'); // printed before paying: no number yet
      return (type: '${x['docType']}', source: '${x['docSource'] ?? x['docType']}', values: v);
    }
    // an expense (المصروفات): the voucher's own rows
    return (
      type: 'voucher_expense',
      source: 'expense:${x['id'] ?? x['refNo'] ?? x['beneficiary'] ?? ''}',
      values: {
        ...common,
        'beneficiary': '${x['beneficiary'] ?? ''}', 'category': '${x['category'] ?? ''}', 'reason': '${x['reason'] ?? ''}',
        'payment_method': x['paymentMethod'] == 'bank' ? 'تحويل بنكي' : 'نقداً', 'cashbox': x['cashbox'] == 'hr' ? 'خزنة المحاسب' : 'خزنة المكتب',
        'notes': '${x['notes'] ?? ''}'.trim(),
      },
    );
  }

  static Future<Uint8List> build(Map<String, dynamic> x) async {
    final bold = pw.Font.ttf(await rootBundle.load('assets/fonts/Cairo-Bold.ttf'));
    final regular = pw.Font.ttf(await rootBundle.load('assets/fonts/Cairo-Regular.ttf'));
    // the company's logo (company settings), else the built-in one
    final logo = pw.MemoryImage(await DocLogos.company() ?? (await rootBundle.load('assets/forms/reservation/value_group_logo.png')).buffer.asUint8List());
    final companyName = await DocLogos.companyName();
    final title = '${x['voucherTitle'] ?? 'إيصال صرف نقدية'}';
    final rows = (x['rows'] as List?)?.map((r) => (r as List).map((v) => '$v').toList()).toList();
    final signers = ((x['signers'] as List?) ?? const ['المستلم', 'المحاسب', 'المدير']).map((v) => '$v').toList();
    final amount = (x['amount'] as num?) ?? num.tryParse('${x['amount']}') ?? 0;
    final d = DateTime.tryParse('${x['occurredAt'] ?? ''}')?.toLocal() ?? DateTime.now();
    final day = '${d.day.toString().padLeft(2, '0')}/${d.month.toString().padLeft(2, '0')}/${d.year}';
    final box = x['cashbox'] == 'hr' ? 'خزنة المحاسب' : 'خزنة المكتب';
    final method = x['paymentMethod'] == 'bank' ? 'تحويل بنكي' : 'نقداً';
    final t = pw.TextStyle(font: bold, fontSize: 13);
    final r = pw.TextStyle(font: regular, fontSize: 12.5);

    pw.Widget row(String k, String v) => pw.Container(
          padding: const pw.EdgeInsets.symmetric(vertical: 9, horizontal: 10),
          decoration: const pw.BoxDecoration(border: pw.Border(bottom: pw.BorderSide(width: 0.6, color: PdfColors.grey500))),
          child: pw.Row(children: [
            pw.SizedBox(width: 120, child: pw.Text(k, textDirection: pw.TextDirection.rtl, style: t)),
            pw.Expanded(child: pw.Text(v, textDirection: pw.TextDirection.rtl, style: r)),
          ]),
        );
    pw.Widget sign(String who) => pw.Expanded(
          child: pw.Column(children: [
            pw.Text(who, textDirection: pw.TextDirection.rtl, style: t),
            pw.SizedBox(height: 34),
            pw.Container(height: 0.8, color: PdfColors.black, margin: const pw.EdgeInsets.symmetric(horizontal: 14)),
            pw.SizedBox(height: 4),
            pw.Text('الاسم / التوقيع', textDirection: pw.TextDirection.rtl, style: pw.TextStyle(font: regular, fontSize: 10, color: PdfColors.grey700)),
          ]),
        );
    pw.Widget voucher(String copy) => pw.Container(
          padding: const pw.EdgeInsets.all(18),
          decoration: pw.BoxDecoration(border: pw.Border.all(width: 1.2)),
          child: pw.Column(crossAxisAlignment: pw.CrossAxisAlignment.stretch, children: [
            pw.Row(mainAxisAlignment: pw.MainAxisAlignment.spaceBetween, crossAxisAlignment: pw.CrossAxisAlignment.center, children: [
              pw.Container(
                padding: const pw.EdgeInsets.symmetric(horizontal: 14, vertical: 6),
                decoration: pw.BoxDecoration(border: pw.Border.all(width: 1)),
                child: pw.Text(title, textDirection: pw.TextDirection.rtl, style: pw.TextStyle(font: bold, fontSize: 16)),
              ),
              pw.Column(crossAxisAlignment: pw.CrossAxisAlignment.center, children: [
                pw.Image(logo, width: 120, height: 56, fit: pw.BoxFit.contain),
                pw.SizedBox(height: 2),
                pw.Text(companyName, textDirection: pw.TextDirection.rtl, style: pw.TextStyle(font: bold, fontSize: 10.5)),
              ]),
            ]),
            pw.SizedBox(height: 10),
            pw.Row(mainAxisAlignment: pw.MainAxisAlignment.spaceBetween, children: [
              pw.Text('رقم: ${x['refNo'] ?? ''}', textDirection: pw.TextDirection.rtl, style: t),
              pw.Text(copy, textDirection: pw.TextDirection.rtl, style: pw.TextStyle(font: bold, fontSize: 11, color: PdfColors.grey700)),
              pw.Text('التاريخ: $day', textDirection: pw.TextDirection.rtl, style: t),
            ]),
            pw.SizedBox(height: 8),
            if (rows != null)
              for (final r0 in rows)
                r0[0] == '__amount' ? row('مبلغ وقدره', '${_group(amount)} جنيه (${arabicWords(amount)} جنيهاً مصرياً فقط لا غير)') : row(r0[0], r0[1])
            else ...[
              row('صرفنا للسيد / ة', '${x['beneficiary'] ?? ''}'),
              row('مبلغ وقدره', '${_group(amount)} جنيه (${arabicWords(amount)} جنيهاً مصرياً فقط لا غير)'),
              row('وذلك عن', '${x['category'] ?? ''} — ${x['reason'] ?? ''}'),
              row('طريقة الصرف', '$method — من $box'),
              if ('${x['notes'] ?? ''}'.trim().isNotEmpty) row('ملاحظات', '${x['notes']}'),
            ],
            pw.SizedBox(height: 16),
            pw.Row(children: [for (final w in signers) sign(w)]),
            pw.SizedBox(height: 8),
            pw.Text(companyName, textAlign: pw.TextAlign.center, textDirection: pw.TextDirection.rtl,
                style: pw.TextStyle(font: regular, fontSize: 10, color: PdfColors.grey700)),
          ]),
        );

    final doc = pw.Document(title: '$title ${x['refNo'] ?? ''}', author: companyName);
    const page = PdfPageFormat.a4;
    const margin = pw.EdgeInsets.fromLTRB(30, 24, 30, 24);
    // each copy takes half of the A4 page and is shrunk to fit it when its text is long (notes, long names): the two
    // copies ALWAYS stay on one page
    pw.Widget half(String copy) => pw.Expanded(
          child: pw.FittedBox(
            fit: pw.BoxFit.scaleDown,
            alignment: pw.Alignment.topCenter,
            child: pw.SizedBox(width: page.width - margin.horizontal, child: voucher(copy)),
          ),
        );
    doc.addPage(pw.Page(
      pageFormat: page,
      margin: margin,
      textDirection: pw.TextDirection.rtl,
      // two copies on one page: one for the beneficiary, one for the company
      build: (_) => pw.Column(children: [
        half('نسخة المستلم'),
        pw.Padding(
          padding: const pw.EdgeInsets.symmetric(vertical: 14),
          child: pw.Row(children: [
            pw.Expanded(child: pw.Divider(borderStyle: pw.BorderStyle.dashed)),
            pw.Padding(padding: const pw.EdgeInsets.symmetric(horizontal: 6),
                child: pw.Text('قص هنا', textDirection: pw.TextDirection.rtl, style: pw.TextStyle(font: regular, fontSize: 9, color: PdfColors.grey600))),
            pw.Expanded(child: pw.Divider(borderStyle: pw.BorderStyle.dashed)),
          ]),
        ),
        half('نسخة الشركة'),
      ]),
    ));
    return doc.save();
  }
}

String _group(num v) {
  final i = v.round().abs().toString();
  final b = StringBuffer();
  for (var k = 0; k < i.length; k++) {
    if (k > 0 && (i.length - k) % 3 == 0) b.write(',');
    b.write(i[k]);
  }
  return b.toString();
}

/// The voucher's preview / print / share screen. When its type has a published template (قوالب مستندات التطبيق) it is
/// printed with it; otherwise — and on any problem reaching it — the built-in voucher below, exactly as before.
class PaymentVoucherPage extends StatefulWidget {
  final Map<String, dynamic> expense;
  const PaymentVoucherPage({super.key, required this.expense});

  @override
  State<PaymentVoucherPage> createState() => _PaymentVoucherPageState();
}

class _PaymentVoucherPageState extends State<PaymentVoucherPage> {
  Map<String, dynamic> get expense => widget.expense;
  bool _checking = docTemplatesPrintHere;
  IssuedDoc? _issued;
  ({String type, String source, Map<String, dynamic> values})? _t;

  @override
  void initState() {
    super.initState();
    if (_checking) _check();
  }

  Future<void> _check() async {
    IssuedDoc? d;
    try {
      _t = await PaymentVoucher.templateOf(expense);
      d = await issueIfCustomized(_t!.type, sourceKey: _t!.source, values: _t!.values, title: _title);
    } catch (_) {
      d = null; // the built-in voucher
    }
    if (mounted) setState(() { _issued = d; _checking = false; });
  }

  String get _title => '${expense['voucherTitle'] ?? 'إيصال صرف'}';

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    if (_checking) {
      return AppBackground(child: Scaffold(backgroundColor: Colors.transparent, body: SafeArea(child: Column(children: [
        JphUi.header(context, isDark: isDark, isRTL: true, title: _title),
        const Expanded(child: Center(child: CircularProgressIndicator())),
      ]))));
    }
    final d = _issued, t = _t;
    if (d != null && t != null) {
      return issuedPreview(d, title: _title, again: () => issueIfCustomized(t.type, sourceKey: t.source, values: t.values, title: _title));
    }
    return AppBackground(
      child: Directionality(
        textDirection: ui.TextDirection.rtl,
        child: Scaffold(
          backgroundColor: Colors.transparent,
          body: SafeArea(
            child: Column(children: [
              JphUi.header(context, isDark: isDark, isRTL: true, title: '${expense['voucherTitle'] ?? 'إيصال صرف'}'),
              Expanded(
                child: AppPdfPreview(
                  build: (_) => PaymentVoucher.build(expense),
                  initialPageFormat: PdfPageFormat.a4,
                  canChangePageFormat: false,
                  canChangeOrientation: false,
                  canDebug: false,
                  allowSharing: true,
                  allowPrinting: true,
                  pdfFileName: '${expense['fileName'] ?? 'إيصال صرف ${expense['refNo'] ?? ''} - ${expense['beneficiary'] ?? ''}'}.pdf',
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
