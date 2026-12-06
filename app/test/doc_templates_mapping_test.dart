import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/jph/forms/payment_voucher_pdf.dart';
import 'package:jph_real_estate_hr/jph/pages/doc_templates/doc_print.dart';

/// قوالب مستندات التطبيق: a voucher's template gets exactly the values the built-in voucher prints (from the same
/// record), keyed as the registry's fields (api/src/lib/app-doc-types.ts) — nothing invented.
void main() {
  test('transfer voucher → voucher_transfer with the built-in rows', () {
    final x = PaymentVoucher.transfer({'id': 't1', 'refNo': 'TR-9', 'direction': 'office_to_hr', 'amountExecuted': -15000, 'reason': 'تمويل',
      'executedByName': 'سامي', 'receivedByName': null, 'executedAt': '2026-12-01T10:00:00Z'});
    expect(x['docType'], 'voucher_transfer');
    expect(x['docSource'], 'transfer:t1');
    expect(x['docValues'], {'from_box': 'خزنة المكتب', 'to_box': 'خزنة المحاسب', 'reason': 'تمويل', 'executed_by': 'سامي', 'received_by': null});
    expect(x['amount'], 15000, reason: 'the same amount the built-in voucher shows');
  });

  test('payout voucher → voucher_payout: kind, recipient, purpose as printed', () {
    final x = PaymentVoucher.payout({'id': 'p1', 'payoutKind': 'advance', 'toName': 'أحمد', 'amount': 2000, 'period': '2026-12-01', 'label': 'سلفة 2026-12'});
    expect(x['docType'], 'voucher_payout');
    expect(x['docValues'], {'payout_kind': 'سلفة', 'recipient_name': 'أحمد', 'purpose': 'سلفة — شهر 2026-12'});
    expect((x['rows'] as List).firstWhere((r) => r[0] == 'وذلك عن')[1], 'سلفة — شهر 2026-12', reason: 'the same text as the built-in row');
  });

  test('marketing company voucher → voucher_company (fixed fee / commission)', () {
    final f = PaymentVoucher.company({'id': 'c1', 'name': 'شركة النجاح', 'kind': 'fixed', 'left': 30000}, '2026-11');
    expect(f['docType'], 'voucher_company');
    expect(f['docSource'], 'marketing_company:c1:2026-11');
    expect(f['docValues'], {'what': 'راتب شركة تسويق', 'payee_company': 'شركة النجاح', 'purpose': 'الراتب الثابت — شهر 2026-11'});
    final c = PaymentVoucher.company({'id': 'c1', 'name': 'شركة النجاح', 'kind': 'commission', 'left': 500}, '');
    expect((c['docValues'] as Map)['purpose'], 'العمولة المستحقة');
  });

  test('helpers: a picture as a data: URL by its bytes; the local day', () {
    expect(imageDataUrl(Uint8List.fromList([0x89, 0x50, 0x4E, 0x47, 0, 0, 0, 0, 1])), startsWith('data:image/png;base64,'));
    expect(imageDataUrl(Uint8List.fromList([0xFF, 0xD8, 0xFF, 0, 0, 0, 0, 0, 1])), startsWith('data:image/jpeg;base64,'));
    expect(imageDataUrl(Uint8List.fromList([1, 2, 3, 4, 5, 6, 7, 8, 9])), isNull, reason: 'not a picture: nothing');
    expect(imageDataUrl(null), isNull);
    final d = DateTime(2026, 12, 5, 23, 30);
    expect(localDay(d.toIso8601String()), '2026-12-05');
    expect(localDay(d.toUtc().toIso8601String()), '2026-12-05', reason: 'the phone\'s own day, as the built-in voucher prints it');
    expect(localDay(''), '');
    expect(localDay(null), '');
  });
}
