// «تم العودة» words (2026-12-01): the return alone, the return that also checked in, the return with the check-in still
// to do (selfie), and the automatic return on the office Wi-Fi.
import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/jph/services/api_service.dart';

void main() {
  test('return that checked in names the check-in time', () {
    final m = JphRouter.returnReply({'checkedIn': true, 'via': 'button', 'attendance': {'checkIn': '2026-03-10T08:40:00.000Z'}});
    expect(m['message'], contains('تم العودة وتسجيل الحضور'));
    expect(m['message'], isNot(contains('واي فاي')));
  });

  test('already checked in: the return alone', () {
    expect(JphRouter.returnReply({'checkedIn': false, 'checkIn': 'already', 'via': 'button'})['message'], 'تم تسجيل رجوعك');
  });

  test('selfie required: asks for the check-in', () {
    final m = JphRouter.returnReply({'checkedIn': false, 'checkIn': 'selfie_required'});
    expect(m['needCheckIn'], true);
    expect(m['message'], contains('سجّل حضورك بالسيلفي'));
  });

  test('automatic return on the office Wi-Fi says so', () {
    expect(JphRouter.returnReply({'checkedIn': true, 'via': 'wifi', 'attendance': {'checkIn': '2026-03-10T08:40:00.000Z'}})['message'],
        startsWith('اتصلت بواي فاي المكتب'));
    expect(JphRouter.returnReply({'checkedIn': false, 'checkIn': 'already', 'via': 'wifi'})['message'], contains('تم تسجيل رجوعك'));
  });
}
