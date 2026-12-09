import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/jph/services/api_service.dart';

/// «جميع طلبات الإجازات» → «الإجازات» / «الإذونات» (2026-12-09): a permission / visit counts in hours, never days.
void main() {
  test('hours label: «1:05 ساعة», «2 ساعة», «0:45 ساعة»', () {
    expect(JphRouter.hoursLabel(65), '1:05 ساعة');
    expect(JphRouter.hoursLabel(120), '2 ساعة');
    expect(JphRouter.hoursLabel(45), '0:45 ساعة');
    expect(JphRouter.hoursLabel(null), '0 ساعة');
  });

  test('an hourly permission\'s minutes from its from / to times', () {
    expect(JphRouter.permissionMinutes('10:00:00', '11:05:00'), 65);
    expect(JphRouter.permissionMinutes('13:30', '15:30'), 120);
    expect(JphRouter.permissionMinutes('15:00', '14:00'), 0);
    expect(JphRouter.permissionMinutes('', '14:00'), 0);
  });

  test('a visit / permission (outing) is a «الإذونات» row in hours, routed to the outing endpoints', () {
    final row = JphRouter.outingItem({
      'id': 'a1', 'kind': 'visit', 'employee_id': 'e1', 'employee_name': 'أحمد', 'employee_code': '7',
      'work_date': '2026-12-09', 'requested_at': '2026-12-09T08:00:00Z', 'starts_at': '2026-12-09T09:00:00Z',
      'expected_return_at': '2026-12-09T11:00:00Z', 'returned_at': '2026-12-09T10:05:00Z',
      'status': 'approved', 'reason': 'معاينة شقة', 'canDecide': false,
    });
    expect(row['category'], 'permission');
    expect(row['leaveType'], 'معاينة');
    expect(row['minutes'], 65);                 // until he actually came back
    expect(row['id'], 'outing:a1');
    expect(row['employeeUid'], 'e1');
    expect(row['status'], 'مقبؤل');
    expect(row['days'], 0);

    final ext = JphRouter.outingItem({
      'id': 'b2', 'kind': 'permission', 'parent_id': 'a1', 'work_date': '2026-12-09',
      'requested_at': '2026-12-09T08:00:00Z', 'expected_return_at': '2026-12-09T10:00:00Z', 'status': 'pending', 'reason': 'xyz',
    });
    expect(ext['leaveType'], 'تمديد إذن ساعات');
    expect(ext['minutes'], 120);                // not back yet → the expected return
    expect(ext['status'], 'قيد المراجعة');
    expect(JphRouter.outingItem({...ext, 'id': 'c', 'parent_id': null, 'status': 'superseded'})['status'], 'مقبؤل');
  });
}
