import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/core/office_geofence.dart';
import 'package:jph_real_estate_hr/core/office_wifi.dart';

void main() {
  const ap = 'a4:2b:b0:11:22:33';
  const offices = [
    {'lat': 30.0286, 'lng': 31.4085, 'radiusM': 100, 'wifi': [ap]},
  ];
  const noWifi = [
    {'lat': 30.0286, 'lng': 31.4085, 'radiusM': 100},
  ];

  test('presence: connected or heard loudly = strong; faintly = weak; a neighbour / stale scan = absent', () {
    expect(OfficeWifi.presence('A4-2B-B0-11-22-33', const [], offices), WifiPresence.strong);
    expect(OfficeWifi.presence(null, const [WifiSighting(ap, 'Office', strongRssi, 5)], offices), WifiPresence.strong);
    expect(OfficeWifi.presence(null, const [WifiSighting(ap, 'Office', strongRssi - 1, 5)], offices), WifiPresence.weak);
    expect(OfficeWifi.presence(null, const [WifiSighting('11:22:33:44:55:66', 'Cafe', -40, 5)], offices), WifiPresence.absent);
    expect(OfficeWifi.presence(null, const [WifiSighting(ap, 'Office', -40, maxScanAgeSec + 1)], offices), WifiPresence.absent,
        reason: 'a stale scan says nothing');
    expect(OfficeWifi.presence(null, const [WifiSighting(ap, 'Office', -40, 5)], noWifi), WifiPresence.absent,
        reason: 'no office Wi-Fi registered: the GPS decides');
  });

  test('only the office access points are sent to the server, never the neighbours', () {
    final sent = OfficeWifi.officeSightings(
        const [WifiSighting('11:22:33:44:55:66', 'Cafe', -40, 5), WifiSighting(ap, 'Office', -70, 5)], offices);
    expect(sent.map((s) => s.toJson()).toList(), [
      {'bssid': ap, 'rssi': -70, 'ageSec': 5},
    ]);
  });

  test('the GPS evidence corrected by the Wi-Fi', () {
    // heard loudly: inside whatever the GPS says
    expect(OfficeWifi.withWifi(Evidence.outside, WifiPresence.strong, mocked: false, strongGpsOutside: true), Evidence.inside);
    expect(OfficeWifi.withWifi(Evidence.none, WifiPresence.strong, mocked: false, strongGpsOutside: false), Evidence.inside);
    // heard faintly: a moderate outside reading says nothing; a strong one still counts
    expect(OfficeWifi.withWifi(Evidence.outside, WifiPresence.weak, mocked: false, strongGpsOutside: false), Evidence.none);
    expect(OfficeWifi.withWifi(Evidence.outside, WifiPresence.weak, mocked: false, strongGpsOutside: true), Evidence.outside);
    expect(OfficeWifi.withWifi(Evidence.inside, WifiPresence.weak, mocked: false, strongGpsOutside: false), Evidence.inside);
    // not heard: the GPS decides
    expect(OfficeWifi.withWifi(Evidence.outside, WifiPresence.absent, mocked: false, strongGpsOutside: false), Evidence.outside);
    // a fake location: the Wi-Fi never helps
    expect(OfficeWifi.withWifi(Evidence.outside, WifiPresence.strong, mocked: true, strongGpsOutside: false), Evidence.outside);
  });

  test('two moderate outside readings near a faintly heard office are no exit', () {
    final t0 = DateTime(2026, 3, 10, 11);
    DateTime? pending;
    for (final t in [t0, t0.add(const Duration(seconds: 90)), t0.add(const Duration(minutes: 3))]) {
      final ev = OfficeWifi.withWifi(exitEvidence(30.031051, 31.4085, 40, offices, marginM: 50), WifiPresence.weak,
          mocked: false, strongGpsOutside: false);
      final c = confirmExit(ev, t, pending, strong: false);
      pending = c.pendingSince;
      expect(c.confirmed, isFalse);
    }
  });

  test('2026-12-03: a precise GPS fix far from the office contradicts the Wi-Fi (an access point that travels)', () {
    // 1.9 km away at 30 m: the Wi-Fi does not count; at 150 m accuracy or 100 m away it still does
    expect(gpsContradictsWifi(30.0457, 31.4085, 30, offices), true);
    expect(gpsContradictsWifi(30.0457, 31.4085, 150, offices), false, reason: 'not precise enough to contradict anything');
    expect(gpsContradictsWifi(30.0300, 31.4085, 20, offices), false, reason: '~55 m past the edge: indoors bounce, the Wi-Fi wins');
    expect(OfficeWifi.withWifi(Evidence.outside, WifiPresence.strong, mocked: false, strongGpsOutside: true, gpsConflict: true), Evidence.outside);
    expect(OfficeWifi.withWifi(Evidence.outside, WifiPresence.strong, mocked: false, strongGpsOutside: true), Evidence.inside);
  });

  test('the scan summary sends a count only (fresh readings), never the neighbours\' networks', () {
    final s = scanSummary(const [WifiSighting('11:22:33:44:55:66', 'Cafe', -40, 5), WifiSighting(ap, 'Office', -70, maxScanAgeSec + 5)]);
    expect(s, {'fresh': 1, 'ageSec': 5});
    expect(scanSummary(const []), {'fresh': 0}, reason: 'no scan: no age');
  });
}
