import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/jph/pages/attendance/attendance_report_page.dart';

void main() {
  const noon = TimeOfDay(hour: 12, minute: 0);
  test('a check-in far before the shift (12 AM for noon) is questioned', () {
    expect(correctionWarning(const TimeOfDay(hour: 0, minute: 0), const TimeOfDay(hour: 20, minute: 35), '12:00', '20:00'),
        contains('قبل ميعاد الشيفت'));
  });
  test('a normal correction passes', () {
    expect(correctionWarning(const TimeOfDay(hour: 15, minute: 55), const TimeOfDay(hour: 20, minute: 35), '12:00', '20:00'), isNull);
    expect(correctionWarning(const TimeOfDay(hour: 9, minute: 30), null, '12:00', '20:00'), isNull, reason: '2.5 hours early is fine');
  });
  test('a check-in after the shift end, or a check-out before the check-in, is questioned', () {
    expect(correctionWarning(const TimeOfDay(hour: 21, minute: 0), null, '12:00', '20:00'), contains('بعد نهاية الشيفت'));
    expect(correctionWarning(noon, const TimeOfDay(hour: 11, minute: 0), '12:00', '20:00'), contains('قبل وقت الحضور'));
  });
  test('no shift known: only the order of the times is checked', () {
    expect(correctionWarning(const TimeOfDay(hour: 0, minute: 0), null, '--', '--'), isNull);
  });
}
