import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/core/location_fix.dart';
import 'package:jph_real_estate_hr/core/office_wifi.dart';

void main() {
  final t0 = DateTime.utc(2026, 11, 30, 8);
  FixSample s(double lat, double lng, double acc, int sec, {bool mocked = false}) =>
      FixSample(lat, lng, acc, t0.add(Duration(seconds: sec)), mocked: mocked);
  // ~1 m ≈ 0.000009° of latitude
  const office = {'lat': 30.0, 'lng': 31.0, 'radiusM': 60};

  test('outliers are dropped and the rest fused, weighted by accuracy', () {
    final f = fuse([
      s(30.00000, 31.0, 8, 0), s(30.00002, 31.0, 6, 1), s(30.00001, 31.0, 5, 2),
      s(30.00300, 31.0, 7, 3), // ~330 m away: an outlier
      s(30.00001, 31.0, 90, 4), // much weaker than the best
    ])!;
    expect(f.samples, 3);
    expect(f.dropped, 2);
    expect(f.lat, closeTo(30.0000115, 0.000005));
    expect(f.accuracyM, greaterThanOrEqualTo(5));
    expect(f.spreadM, lessThan(3));
    expect(f.fixAt, t0.add(const Duration(seconds: 2)));
    expect(f.frozen, isFalse);
  });

  test('settled readings are stable; scattered ones are not', () {
    expect(isStable([s(30, 31, 9, 0), s(30.00001, 31, 8, 1), s(30.00002, 31, 7, 2)], targetM: 30), isTrue);
    expect(isStable([s(30, 31, 9, 0), s(30.0003, 31, 8, 1), s(30.0006, 31, 7, 2)], targetM: 30), isFalse);
    expect(isStable([s(30, 31, 60, 0), s(30, 31, 55, 1), s(30, 31, 50, 2)], targetM: 30), isFalse, reason: 'not precise');
    expect(isStable([s(30, 31, 9, 0), s(30, 31, 8, 1)], targetM: 30), isFalse, reason: 'too few');
  });

  test('frozen readings and the phone mock flag are spoofing signals', () {
    final frozen = fuse([for (var i = 0; i < 5; i++) s(30.1, 31.1, 5, i)])!;
    expect(frozen.frozen, isTrue);
    expect(judgeFix(frozen, const FixPolicy(offices: [office]), stable: true).state, FixState.suspicious);
    final mocked = fuse([s(30, 31, 5, 0, mocked: true)])!;
    expect(judgeFix(mocked, const FixPolicy(offices: [office]), stable: true).state, FixState.mocked);
  });

  test('geofence confidence: the whole accuracy circle inside = verified, crossing = uncertain, beyond = outside', () {
    const p = FixPolicy(maxAccuracyM: 30, offices: [office]);
    FusedFix at(double lat, double acc) =>
        FusedFix(lat: lat, lng: 31.0, accuracyM: acc, spreadM: 2, samples: 4, dropped: 0, fixAt: t0, mocked: false, frozen: false);
    final inside = judgeFix(at(30.0, 10), p, stable: true);
    expect(inside.state, FixState.verified);
    expect(inside.confidence, 1);
    expect(judgeFix(at(30.0005, 10), p, stable: true).state, FixState.uncertain); // ~56 m from the centre: the circle crosses the edge
    expect(judgeFix(at(30.0018, 10), p, stable: true).state, FixState.outside); // ~200 m
    expect(judgeFix(at(30.0, 45), p, stable: true).state, FixState.weak);
    expect(judgeFix(at(30.0, 10), p, stable: false).state, FixState.unstable);
    expect(judgeFix(at(30.0, 10), const FixPolicy(), stable: true).state, FixState.noOffice);
  });

  test('every state has its Arabic message', () {
    expect(FixState.improving.message, 'جاري تحسين الموقع…');
    expect(FixState.weak.message, 'دقة الموقع ضعيفة');
    expect(FixState.outside.message, 'الموقع خارج المكتب');
    expect(FixState.gpsOff.message, startsWith('GPS غير مفعل'));
    expect(FixState.approximate.message, startsWith('موقع تقريبي فقط'));
    expect(FixState.verified.message, startsWith('تم التحقق'));
    expect(FixState.unstable.message, startsWith('الموقع غير مستقر'));
  });

  test('the report sends the stability evidence the server reads', () {
    final f = fuse([s(30, 31, 9, 0), s(30.00001, 31, 8, 1), s(30.00002, 31, 7, 2)])!;
    final r = FixReport(state: FixState.verified, fix: f, samples: const [], distanceM: -40, confidence: 1, stable: true,
        precise: false, took: Duration.zero, rounds: 1, policy: const FixPolicy());
    final b = r.body();
    expect(b['locationSchema'], 3);
    expect(b['fixSamples'], 3);
    expect(b['fixStable'], isTrue);
    expect(b['approximate'], isTrue);
    expect(b['fixAt'], f.fixAt.toIso8601String());
  });

  test('2026-12-05: a report reused after a long selfie step sends its scan / GPS-provider fix ages grown with it', () {
    final f = fuse([s(30, 31, 9, 0), s(30.00001, 31, 8, 1), s(30.00002, 31, 7, 2)])!;
    final r = FixReport(state: FixState.wifi, fix: f, samples: const [], distanceM: 1800, confidence: 1, stable: true,
        precise: true, took: Duration.zero, rounds: 1, policy: const FixPolicy(),
        wifiSeen: const [WifiSighting('a4:2b:b0:11:22:33', 'OFFICE NET', -60, 5)],
        wifiScan: {'status': 'ok', 'fresh': 6, 'ageSec': 5}, gnss: const GnssFix(30, 31, 8, 3));
    final now = r.finishedAt;
    // sent at once: unchanged; the network name is never sent
    expect(r.body(now: now)['wifiSeen'], [{'bssid': 'a4:2b:b0:11:22:33', 'rssi': -60, 'ageSec': 5}]);
    expect(r.body(now: now)['gnss']['ageSec'], 3);
    // 50 s later: everything 50 s older, the scan still usable
    final b50 = r.body(now: now.add(const Duration(seconds: 50)));
    expect(b50['wifiSeen'][0]['ageSec'], 55);
    expect(b50['wifiScan'], {'status': 'ok', 'fresh': 6, 'ageSec': 55});
    expect(b50['gnss']['ageSec'], 53);
    // 200 s later: the scan went stale (never sent as fresh); the server then ignores the fix (> 60 s) too
    final b200 = r.body(now: now.add(const Duration(seconds: 200)));
    expect(b200['wifiScan'], {'status': 'stale', 'fresh': 0, 'ageSec': 205});
    expect(b200['wifiSeen'][0]['ageSec'], 205);
    expect(b200['gnss']['ageSec'], 203);
  });

  test('reagedScan: a failed / off scan stays what it was', () {
    expect(reagedScan({'status': 'wifi_off', 'fresh': 0}, 300), {'status': 'wifi_off', 'fresh': 0});
    expect(reagedScan({'status': 'failed', 'fresh': 0, 'ageSec': 10}, 300), {'status': 'failed', 'fresh': 0, 'ageSec': 310});
    expect(reagedScan({'status': 'ok', 'fresh': 2, 'ageSec': 10}, 0), {'status': 'ok', 'fresh': 2, 'ageSec': 10});
  });
}
