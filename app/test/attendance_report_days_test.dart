import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/jph/pages/attendance/attendance_expandable_cards.dart';
import 'package:jph_real_estate_hr/jph/services/api_service.dart';

void main() {
  test('a leave / holiday / absence day is shown, not hidden', () {
    expect(JphRouter.calendarDayLabel({'status': 'approved_absence'}), 'إجازة');
    expect(JphRouter.calendarDayLabel({'status': 'approved_absence', 'absenceType': 'sick'}), 'إجازة مرضية');
    expect(JphRouter.calendarDayLabel({'status': 'unpaid_absence'}), 'إجازة بدون راتب');
    expect(JphRouter.calendarDayLabel({'status': 'holiday', 'holidayName': 'عيد'}), 'عطلة رسمية — عيد');
    expect(JphRouter.calendarDayLabel({'status': 'absent'}), 'غياب');
    expect(JphRouter.calendarDayLabel({'status': 'future'}), isNull);
  });

  test('a late day with an approved permission is «متأخر بإذن»', () {
    expect(JphRouter.lateWithPermission({'isLate': true}, {'hourlyPermissionMinutes': 60}), isTrue);
    expect(JphRouter.lateWithPermission({'isLate': true, 'outings': [{'kind': 'permission'}]}, null), isTrue);
    expect(JphRouter.lateWithPermission({'isLate': true, 'outings': [{'kind': 'visit'}]}, {'hourlyPermissionMinutes': 0}), isFalse);
    expect(JphRouter.lateWithPermission({'isLate': false}, {'hourlyPermissionMinutes': 60}), isFalse);
  });

  test('each monthly box opens its own days', () {
    expect(dayMatches('work', 'متأخر بإذن'), isTrue);
    expect(dayMatches('work', 'إجازة'), isFalse);
    expect(dayMatches('late', 'متأخر بإذن'), isTrue);
    expect(dayMatches('leave', 'عطلة رسمية — عيد'), isTrue);
    expect(dayMatches('sick', 'إجازة مرضية'), isTrue);
    expect(dayMatches('absent', 'غياب'), isTrue);
    expect(dayMatches('unpaid', 'إجازة'), isFalse);
    expect(dayMatches('work', 'مأمورية'), isTrue);
    expect(dayMatches('leave', 'إجازة أسبوعية'), isTrue);
    expect(dayMatches('leave', 'مأمورية'), isFalse);
    expect(dayMatches('late', 'بدون انصراف', lateMinutes: 20), isTrue);
    expect(dayMatches('late', 'بدون انصراف'), isFalse);
    expect(dayMatches('late_deduction', 'متأخر', lateMinutes: 25, lateDeduction: 15.63), isTrue);
    expect(dayMatches('late_deduction', 'متأخر', lateMinutes: 10), isFalse, reason: 'late but not deducted');
    expect(dayMatches('late_deduction', 'متأخر بإذن'), isFalse);
    expect(dayFilterLabel('late_deduction'), 'أيام خصم التأخير');
    expect(dayFilterLabel('work'), 'أيام العمل');
  });
}
