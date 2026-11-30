import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/core/office_geofence.dart';
import 'package:jph_real_estate_hr/core/office_wifi.dart';

void main() {
  // office: circle of 100 m, margin 50 m; ~111 m per 0.001° of latitude
  const offices = [{'lat': 30.0286, 'lng': 31.4085, 'radiusM': 100}];
  final t0 = DateTime(2026, 3, 10, 11);

  test('a network fix (weak, or a frozen point) and an edge reading are evidence of nothing', () {
    expect(exitEvidence(30.031051, 31.4085, 98, offices, marginM: 50), Evidence.none, reason: '98 m accuracy');
    expect(exitEvidence(30.031051, 31.4085, 40, offices, marginM: 50, frozen: true), Evidence.none, reason: 'frozen point');
    expect(exitEvidence(30.031051, 31.4085, 40, offices, marginM: 50), Evidence.outside);
    expect(exitEvidence(30.0301, 31.4085, 10, offices, marginM: 50), Evidence.none, reason: '~67 m beyond: inside the band');
    expect(exitEvidence(30.0286, 31.4085, 8, offices, marginM: 50), Evidence.inside);
    expect(exitEvidence(30.0286, 31.4085, 250, offices, marginM: 50), Evidence.none, reason: 'too weak to prove anything');
  });

  test('an impossible jump says nothing', () {
    final prev = (lat: 30.0286, lng: 31.4085, at: t0);
    expect(exitEvidence(30.0786, 31.4085, 10, offices, marginM: 50, prev: prev, at: t0.add(const Duration(minutes: 1))), Evidence.none);
    expect(exitEvidence(30.0786, 31.4085, 10, offices, marginM: 50, prev: prev, at: t0.add(const Duration(hours: 1))), Evidence.outside);
  });

  test('hysteresis: one strong reading, or two outside readings a minute apart; an inside reading resets', () {
    var c = confirmExit(Evidence.outside, t0, null, strong: false);
    expect([c.confirmed, c.pendingSince], [false, t0]);
    c = confirmExit(Evidence.outside, t0.add(const Duration(seconds: 30)), c.pendingSince, strong: false);
    expect(c.confirmed, isFalse);
    c = confirmExit(Evidence.outside, t0.add(const Duration(seconds: 70)), c.pendingSince, strong: false);
    expect([c.confirmed, c.pendingSince], [true, t0], reason: 'confirmed, dated from the first reading');
    expect(confirmExit(Evidence.inside, t0, t0, strong: false).pendingSince, isNull);
    expect(confirmExit(Evidence.none, t0.add(const Duration(minutes: 2)), t0, strong: false).pendingSince, t0, reason: 'nothing changes');
    expect(confirmExit(Evidence.outside, t0, null, strong: true).confirmed, isTrue);
    expect(strongOutside(30.0386, 31.4085, 10, offices, marginM: 50), isTrue);
    expect(strongOutside(30.0386, 31.4085, 30, offices, marginM: 50), isFalse);
  });

  test('frozen points are remembered', () {
    var r = remember(const [], 30.876924, 29.585112);
    expect(seenBefore(r, 30.876924, 29.585112), isTrue);
    expect(seenBefore(r, 30.876925, 29.585112), isFalse);
    for (var i = 0; i < 100; i++) {
      r = remember(r, 30 + i / 1e5, 29);
    }
    expect(r.length, 60);
  });

  test('the office Wi-Fi: matched by access point, the «no permission» placeholder never matches', () {
    final offices = [
      {'lat': 30.0286, 'lng': 31.4085, 'radiusM': 100, 'wifi': ['a4:2b:b0:11:22:33']},
    ];
    expect(OfficeWifi.onOffice('A4-2B-B0-11-22-33', offices), isTrue);
    expect(OfficeWifi.onOffice('11:22:33:44:55:66', offices), isFalse);
    expect(OfficeWifi.onOffice('02:00:00:00:00:00', [{'wifi': ['02:00:00:00:00:00']}]), isFalse);
    expect(OfficeWifi.onOffice(null, offices), isFalse);
  });
}
