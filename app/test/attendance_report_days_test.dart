import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/jph/pages/attendance/attendance_expandable_cards.dart';
import 'package:jph_real_estate_hr/jph/services/api_service.dart';

void main() {
  test('a leave / holiday / absence day is shown, not hidden', () {
    expect(ApiService.calendarDayLabel({'status': 'approved_absence'}), 'إجازة');
    expect(ApiService.calendarDayLabel({'status': 'approved_absence', 'absenceType': 'sick'}), 'إجازة مرضية');
    expect(ApiService.calendarDayLabel({'status': 'unpaid_absence'}), 'إجازة بدون راتب');
    expect(ApiService.calendarDayLabel({'status': 'holiday', 'holidayName': 'عيد'}), 'عطلة رسمية — عيد');
    expect(ApiService.calendarDayLabel({'status': 'absent'}), 'غياب');
    expect(ApiService.calendarDayLabel({'status': 'future'}), isNull);
  });

  test('a late day with an approved permission is «متأخر بإذن»', () {
    expect(ApiService.lateWithPermission({'isLate': true}, {'hourlyPermissionMinutes': 60}), isTrue);
    expect(ApiService.lateWithPermission({'isLate': true, 'outings': [{'kind': 'permission'}]}, null), isTrue);
    expect(ApiService.lateWithPermission({'isLate': true, 'outings': [{'kind': 'visit'}]}, {'hourlyPermissionMinutes': 0}), isFalse);
    expect(ApiService.lateWithPermission({'isLate': false}, {'hourlyPermissionMinutes': 60}), isFalse);
  });

  test('each monthly box opens its own days', () {
    expect(dayMatches('work', 'متأخر بإذن'), isTrue);
    expect(dayMatches('work', 'إجازة'), isFalse);
    expect(dayMatches('late', 'متأخر بإذن'), isTrue);
    expect(dayMatches('leave', 'عطلة رسمية — عيد'), isTrue);
    expect(dayMatches('sick', 'إجازة مرضية'), isTrue);
    expect(dayMatches('absent', 'غياب'), isTrue);
    expect(dayMatches('unpaid', 'إجازة'), isFalse);
    expect(dayFilterLabel('work'), 'أيام العمل');
  });
}
