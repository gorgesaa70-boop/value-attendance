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

  test('2026-12-05: only a fresh satellite fix contradicts the office Wi-Fi — never the fused (Wi-Fi-derived) location', () {
    // production: three phones in the office, router heard at −59 dBm, fused location at the same point 1.9 km away
    const phantom = (lat: 30.0457, lng: 31.4085);
    expect(gnssContradictsWifi(null, offices), false, reason: 'no satellite fix: the fused location alone never contradicts');
    expect(gnssContradictsWifi(const GnssFix(30.0457, 31.4085, 12, 3), offices), true, reason: 'a fresh precise satellite fix far away');
    expect(gnssContradictsWifi(const GnssFix(30.0457, 31.4085, 12, gnssMaxAgeSec + 1), offices), false, reason: 'stale');
    expect(gnssContradictsWifi(const GnssFix(30.0457, 31.4085, 120, 3), offices), false, reason: 'imprecise');
    expect(gnssContradictsWifi(const GnssFix(30.0287, 31.4085, 8, 3), offices), false, reason: 'the satellite puts him in the office');
    // the check-in decision the phone makes: loud office router + no satellite contradiction = inside (Wi-Fi first)
    final presence = OfficeWifi.presence(null, const [WifiSighting(ap, 'VALUE GROUP', -59, 0)], offices);
    expect(presence, WifiPresence.strong);
    final gps = exitEvidence(phantom.lat, phantom.lng, 20, offices, marginM: 50);
    expect(gps, Evidence.outside, reason: 'the fused location alone says outside');
    expect(OfficeWifi.withWifi(gps, presence, mocked: false, strongGpsOutside: true, gpsConflict: gnssContradictsWifi(null, offices)),
        Evidence.inside);
    expect(const GnssFix(30.1, 31.2, 9.5, 4).toJson(), {'lat': 30.1, 'lng': 31.2, 'accuracyM': 9.5, 'ageSec': 4});
  });

  test('2026-12-05: a scan failure, Wi-Fi off, no permission and stale results are told apart (never «outside»)', () {
    ScanStatus st({bool android = true, bool perm = true, bool loc = true, bool? wifi = true, bool always = false, List<WifiSighting>? raw = const []}) =>
        scanStatusOf(android: android, locationPermitted: perm, locationOn: loc, wifiOn: wifi, scanAlways: always, raw: raw);
    expect(st(android: false), ScanStatus.unavailable);
    expect(st(perm: false), ScanStatus.noPermission);
    expect(st(loc: false), ScanStatus.locationOff);
    expect(st(wifi: false), ScanStatus.wifiOff);
    expect(st(wifi: false, always: true), ScanStatus.ok, reason: 'scanning allowed with Wi-Fi off');
    expect(st(raw: null), ScanStatus.failed);
    expect(st(raw: const [WifiSighting(ap, null, -50, maxScanAgeSec + 1)]), ScanStatus.stale);
    expect(st(raw: const [WifiSighting(ap, null, -50, 3)]), ScanStatus.ok);
    expect(st(raw: const []), ScanStatus.ok, reason: 'a successful scan that heard nothing');
    expect(scanSummary(const [WifiSighting(ap, 'Office', -60, 2)], status: ScanStatus.ok), {'status': 'ok', 'fresh': 1, 'ageSec': 2});
    expect(scanSummary(const [], status: ScanStatus.failed), {'status': 'failed', 'fresh': 0});
  });
}
