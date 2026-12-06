// 2026-12-06: false «outside» rings from the office's network echo point. Synthetic coordinates / addresses only.
import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/core/office_geofence.dart';
import 'package:jph_real_estate_hr/core/office_wifi.dart';

void main() {
  const ap = '02:aa:bb:cc:dd:01';
  const office = {'lat': 10.0, 'lng': 20.0, 'radiusM': 100, 'wifi': [ap]};
  const offices = [office];
  // the echo: ~1.9 km north of the synthetic office; a street ~450 m away for a genuine exit
  const echoLat = 10.0171, echoLng = 20.0;
  const streetLat = 10.0041, streetLng = 20.0;
  final echoes = [
    {'lat': echoLat, 'lng': echoLng}
  ];
  final t0 = DateTime.utc(2026, 1, 1, 15);

  ({Evidence evidence, bool strong}) at(double lat, double lng, double acc,
          {ScanStatus? scan, List<WifiSighting> seen = const [], GnssFix? gnss, bool mocked = false, List<Map<String, dynamic>>? e}) =>
      officeExitEvidence(lat, lng, acc, offices, marginM: 50, at: t0, mocked: mocked, seen: seen, scan: scan, gnss: gnss,
          echoes: e ?? echoes);

  test('echoesOf keeps only points with numeric coordinates', () {
    expect(echoesOf(null), isEmpty);
    expect(echoesOf([{'lat': 1, 'lng': 2}, {'lat': 'x'}, 3]), [{'lat': 1, 'lng': 2}]);
  });

  test('a fused reading on the echo with a stale or failed scan is no exit (not even a strong one)', () {
    for (final s in [ScanStatus.stale, ScanStatus.failed, ScanStatus.wifiOff, null]) {
      final r = at(echoLat, echoLng, 14, scan: s, seen: const [WifiSighting(ap, 'O', -50, maxScanAgeSec + 100)]);
      expect(r.evidence, Evidence.none, reason: '$s');
      expect(r.strong, isFalse);
    }
  });

  test('missing GNSS is no evidence of being outside: the echo reading alone says nothing', () {
    expect(at(echoLat, echoLng, 20, scan: ScanStatus.stale).evidence, Evidence.none);
  });

  test('a GPS-provider fix on the echo point is not independent: it never overrules the office Wi-Fi', () {
    const g = GnssFix(echoLat, echoLng, 8, 3);
    expect(independentGnss(g, echoes), isNull);
    // the office router heard loudly + a GPS-provider fix sitting on the echo → inside, as the Wi-Fi says
    expect(at(echoLat, echoLng, 20, scan: ScanStatus.ok, seen: const [WifiSighting(ap, 'O', -50, 5)], gnss: g).evidence,
        Evidence.inside);
    // without the echo knowledge the same fix would have contradicted the Wi-Fi (the old false ring)
    expect(at(echoLat, echoLng, 20, scan: ScanStatus.ok, seen: const [WifiSighting(ap, 'O', -50, 5)], gnss: g, e: const []).evidence,
        Evidence.outside);
  });

  test('a fresh working scan that does not hear the office still lets an echo reading count (genuine exit)', () {
    final r = at(echoLat, echoLng, 14, scan: ScanStatus.ok, seen: const [WifiSighting('02:00:00:00:99:01', 'X', -60, 5)]);
    expect(r.evidence, Evidence.outside);
    expect(r.strong, isTrue);
  });

  test('a genuine exit away from the echo is unchanged, with or without a scan', () {
    expect(at(streetLat, streetLng, 10, scan: ScanStatus.stale).evidence, Evidence.outside);
    expect(at(streetLat, streetLng, 10, scan: ScanStatus.ok).strong, isTrue);
    // an independent GPS-provider fix away from the echo still contradicts a travelling office access point
    const g = GnssFix(streetLat, streetLng, 8, 3);
    expect(independentGnss(g, echoes), g);
  });

  test('a fake location is never helped by the echo guard', () {
    expect(at(echoLat, echoLng, 10, scan: ScanStatus.stale, mocked: true).evidence, Evidence.outside);
  });

  test('two echo readings a minute apart never confirm an exit', () {
    final a = at(echoLat, echoLng, 30, scan: ScanStatus.stale), b = at(echoLat, echoLng, 30, scan: ScanStatus.stale);
    final pending = confirmExit(a.evidence, t0, null, strong: a.strong).pendingSince;
    final c = confirmExit(b.evidence, t0.add(const Duration(minutes: 2)), pending, strong: b.strong);
    expect(c.confirmed, isFalse);
  });
}
