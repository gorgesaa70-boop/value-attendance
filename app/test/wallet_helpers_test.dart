import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/jph/pages/wallet/wallet_common.dart';
import 'package:jph_real_estate_hr/jph/widgets/glass_ui.dart' show Ar;

/// المحفظة الداخلية: the amount the person types, dates and the state labels the screens show
void main() {
  test('amounts: Arabic or English digits, separators, at most two decimals, never zero or negative', () {
    expect(wParseAmount('250'), 250);
    expect(wParseAmount('٢٥٠'), 250);
    expect(wParseAmount('1,250.5'), 1250.5);
    expect(wParseAmount('١٢٫٧٥'), 12.75);
    expect(wParseAmount('33.336'), 33.34);
    expect(wParseAmount('0'), isNull);
    expect(wParseAmount('-5'), isNull);
    expect(wParseAmount('abc'), isNull);
    expect(wParseAmount(''), isNull);
  });

  test('dates: a day stays the same day; ISO dates are shown day/month/year', () {
    expect(wDate('2026-03-05'), '5/3/2026');
    expect(wDate(null), '—');
    expect(wIsoDate(DateTime(2026, 1, 9)), '2026-01-09');
  });

  test('every state the API returns has a label and a colour', () {
    for (final s in ['awaiting_me', 'awaiting_other', 'active', 'partially_repaid', 'overdue', 'settled', 'rejected', 'cancelled', 'confirmed', 'pending']) {
      expect(walletStatus(s).$1, isNotEmpty);
    }
    expect(walletStatus('overdue').$2, Ar.red);
    expect(walletStatus('settled').$1, 'مسدد');
    expect(repaymentStatus('pending').$1, 'انتظار التأكيد');
  });

  test('every category has its Arabic name and its icon', () {
    expect(walletCategories.keys.toSet(), walletCategoryIcons.keys.toSet());
    expect(walletCategories.keys.toSet(), {'food', 'drinks', 'personal_loan', 'shared_purchase', 'transport', 'other'});
  });
}
