import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/core/office_geofence.dart';

void main() {
  final now = DateTime(2026, 3, 11, 18, 10);
  test('the server says «after the shift»: past it, and the moment is kept', () {
    int? saved;
    expect(pastShiftEnd({'afterShift': true}, null, now, (ms) => saved = ms), isTrue);
    expect(saved, now.millisecondsSinceEpoch);
  });
  test('in the shift: not past it; its end is kept for an offline moment', () {
    int? saved;
    expect(pastShiftEnd({'afterShift': false, 'shiftEndsInMinutes': 30}, null, now, (ms) => saved = ms), isFalse);
    expect(saved, now.add(const Duration(minutes: 30)).millisecondsSinceEpoch);
  });
  test('no answer (offline): the kept shift end decides', () {
    final end = now.subtract(const Duration(minutes: 5)).millisecondsSinceEpoch;
    expect(pastShiftEnd(null, end, now, (_) {}), isTrue);
    expect(pastShiftEnd(null, now.add(const Duration(minutes: 5)).millisecondsSinceEpoch, now, (_) {}), isFalse);
    expect(pastShiftEnd(null, null, now, (_) {}), isFalse);
  });
}
