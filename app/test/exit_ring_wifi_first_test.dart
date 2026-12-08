// 2026-12-07 — the employee's phone rings ONLY for their own unauthorized departure, established Wi-Fi FIRST:
//  • fresh, successful scans that hear a registered office access point = still inside (no ring; the return stops it);
//  • two fresh, successful scans a minute apart without any registered access point = the departure (rings once);
//  • one such scan + the location outside (GPS supports) = the departure at once;
//  • a failed / stale / missing scan, Wi-Fi off, no permission, location off, a fake location, an office with no
//    registered access point = never a disappearance (silent);
//  • an approved permission / visit = no ring;
//  • only the departure types ring (push guard + in-app poll allowlist).
import 'dart:io';

import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/services.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/core/exit_alarm.dart';
import 'package:jph_real_estate_hr/core/office_geofence.dart';
import 'package:jph_real_estate_hr/core/office_wifi.dart';
import 'package:jph_real_estate_hr/core/push.dart';
import 'package:jph_real_estate_hr/core/ring_alert.dart';
import 'package:shared_preferences/shared_preferences.dart';

const ap = 'aa:bb:cc:dd:ee:01';
final offices = <Map<String, dynamic>>[
  {'lat': 30.0286, 'lng': 31.4085, 'radiusM': 100, 'wifi': [ap]},
];
final noWifiOffices = <Map<String, dynamic>>[
  {'lat': 30.0286, 'lng': 31.4085, 'radiusM': 100},
];
const neighbour = WifiSighting('11:22:33:44:55:66', 'cafe', -60, 5);
const officeLoud = WifiSighting(ap, 'office', -55, 5);
const officeFaint = WifiSighting(ap, 'office', -88, 5);
const officeStale = WifiSighting(ap, 'office', -55, 600);
const neighbourStale = WifiSighting('11:22:33:44:55:66', 'cafe', -60, 600);

WifiRing ring(List<WifiSighting> seen, ScanStatus? scan, {String? connected, List<Map<String, dynamic>>? o, bool conflict = false}) =>
    wifiRingOf(connected: connected, seen: seen, scan: scan, offices: o ?? offices, conflict: conflict);

/// a sequence of readings through the departure rules: (seconds, wifi, gpsOutside) → the reasons confirmed, in order
List<String?> run(List<(int, WifiRing, bool)> readings, {bool Function(int)? breaks}) {
  final t0 = DateTime(2026, 12, 7, 10);
  DateTime? since;
  final out = <String?>[];
  for (final (s, w, gps) in readings) {
    final step = wifiDepartureStep(w, at: t0.add(Duration(seconds: s)), absentSince: since, gpsOutside: gps,
        breaksRun: breaks?.call(s) ?? false);
    since = step.absentSince;
    out.add(step.confirmed);
  }
  return out;
}

void main() {
  group('the office Wi-Fi at one reading', () {
    test('fresh, successful scans that hear a registered office access point → present (loud or faint)', () {
      expect(ring([officeLoud, neighbour], ScanStatus.ok), WifiRing.present);
      expect(ring([officeFaint], ScanStatus.ok), WifiRing.present);
      expect(ring(const [], ScanStatus.failed, connected: ap), WifiRing.present, reason: 'connected to the office AP');
    });

    test('a fresh, successful scan with other networks but no registered access point → absent', () {
      expect(ring([neighbour], ScanStatus.ok), WifiRing.absent);
      expect(ring([neighbour, officeStale], ScanStatus.ok), WifiRing.absent, reason: 'the office heard only long ago');
    });

    test('failed / stale / missing scans, Wi-Fi off, no permission, location off → never absent', () {
      for (final st in [ScanStatus.failed, ScanStatus.stale, ScanStatus.unavailable, ScanStatus.wifiOff,
        ScanStatus.noPermission, ScanStatus.locationOff, null]) {
        expect(ring([neighbour], st), WifiRing.unavailable, reason: '$st');
      }
      expect(ring(const [], ScanStatus.ok), WifiRing.unavailable, reason: 'an empty scan hears nothing at all');
      expect(ring([neighbourStale], ScanStatus.ok), WifiRing.unavailable, reason: 'nothing fresh');
    });

    test('an office with no registered access point → unavailable (never rings there)', () {
      expect(ring([neighbour], ScanStatus.ok, o: noWifiOffices), WifiRing.unavailable);
    });

    test('the office access point heard but contradicted by a fresh GPS-provider fix far away → says nothing', () {
      expect(ring([officeLoud], ScanStatus.ok, conflict: true), WifiRing.unavailable);
    });
  });

  group('the departure rules', () {
    const a = WifiRing.absent, pr = WifiRing.present, u = WifiRing.unavailable;

    test('consecutive successful scans without the office (≥ 60 s apart) confirm the departure', () {
      expect(run([(0, a, false), (30, a, false), (61, a, false)]), [null, null, 'wifi_absent_twice']);
    });

    test('GPS outside supports: one absent scan + the location outside confirms at once', () {
      expect(run([(0, a, true)]), ['wifi_absent_gps']);
    });

    test('GPS outside alone (the Wi-Fi present or unavailable) never confirms', () {
      expect(run([(0, pr, true), (90, pr, true)]), [null, null]);
      expect(run([(0, u, true), (90, u, true), (200, u, true)]), [null, null, null]);
    });

    test('failed / stale scans never count, nor break the run', () {
      expect(run([(0, u, false), (70, u, false), (140, a, false)]), [null, null, null]);
      expect(run([(0, a, false), (30, u, false), (70, a, false)]), [null, null, 'wifi_absent_twice']);
    });

    test('the office heard again breaks the run (a new run must start over)', () {
      expect(run([(0, a, false), (30, pr, false), (70, a, false), (100, a, false), (140, a, false)]),
          [null, null, null, null, 'wifi_absent_twice']);
      // a contradicted reading (the office AP heard far away) breaks it too
      expect(run([(0, a, false), (30, u, false), (70, a, false)], breaks: (s) => s == 30), [null, null, null]);
    });

    test('a run older than 20 minutes starts over', () {
      expect(run([(0, a, false), (1300, a, false), (1330, a, false), (1370, a, false)]), [null, null, null, 'wifi_absent_twice']);
    });

    test('the run start is kept for the dedupe / authorization (the first absent reading)', () {
      final t0 = DateTime(2026, 12, 7, 10);
      var s = wifiDepartureStep(WifiRing.absent, at: t0, gpsOutside: false);
      s = wifiDepartureStep(WifiRing.absent, at: t0.add(const Duration(seconds: 75)), absentSince: s.absentSince, gpsOutside: false);
      expect(s.absentSince, t0);
      expect(s.confirmed, 'wifi_absent_twice');
    });
  });

  group('the phone reading (ringReading)', () {
    test('GPS supports only when outside and not a fake location', () {
      final r = ringReading(seen: [neighbour], scan: ScanStatus.ok, offices: offices, gpsEvidence: Evidence.outside, mocked: false);
      expect([r.wifi, r.gpsOutside, r.breaksRun], [WifiRing.absent, true, false]);
      final fake = ringReading(seen: [neighbour], scan: ScanStatus.ok, offices: offices, gpsEvidence: Evidence.outside, mocked: true);
      expect(fake.gpsOutside, isFalse);
      final inaccurate = ringReading(seen: [neighbour], scan: ScanStatus.ok, offices: offices, gpsEvidence: Evidence.none, mocked: false);
      expect(inaccurate.gpsOutside, isFalse);
    });

    test('the office AP heard with a fresh GPS-provider fix far away: unavailable and it ends the run', () {
      final r = ringReading(seen: [officeLoud], scan: ScanStatus.ok, offices: offices, gnss: const GnssFix(30.0886, 31.4085, 8, 3),
          gpsEvidence: Evidence.none, mocked: false);
      expect([r.wifi, r.breaksRun], [WifiRing.unavailable, true]);
    });

    test('GPS far but the office Wi-Fi off / no permission: silent', () {
      for (final st in [ScanStatus.wifiOff, ScanStatus.noPermission]) {
        final r = ringReading(seen: const [], scan: st, offices: offices, gpsEvidence: Evidence.outside, mocked: false);
        expect(run([(0, r.wifi, r.gpsOutside), (120, r.wifi, r.gpsOutside)]), [null, null]);
      }
    });
  });

  group('authorization', () {
    final start = DateTime(2026, 12, 7, 10);
    test('an approved permission / visit covering the departure → no ring', () {
      expect(outingCovers(start.add(const Duration(hours: 1)), start), isTrue);
      expect(outingCovers(start, start), isTrue);
    });
    test('none, or one that ended before the departure → rings', () {
      expect(outingCovers(null, start), isFalse);
      expect(outingCovers(start.subtract(const Duration(minutes: 1)), start), isFalse);
    });
    test('both trackers ask with the run start (not the current time)', () {
      for (final f in ['lib/core/shift_service.dart', 'lib/core/shift_tracker.dart']) {
        final src = File(f).readAsStringSync();
        expect(src, contains('outingCovers(until, runStart)'), reason: f);
        expect(src, contains('wifiDepartureStep('), reason: f);
        expect(src, isNot(contains('confirmExit(')), reason: '$f: GPS alone no longer confirms the ring');
      }
    });
  });

  group('one ring, stopped by the return, never for other events', () {
    TestWidgetsFlutterBinding.ensureInitialized();
    const channel = MethodChannel('dexterous.com/flutter/local_notifications');
    final shade = <int, String>{};
    var posts = <int>[];
    setUp(() {
      SharedPreferences.setMockInitialValues({});
      AndroidFlutterLocalNotificationsPlugin.registerWith();
      shade.clear();
      posts = [];
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(channel, (call) async {
        final a = call.arguments;
        switch (call.method) {
          case 'show':
            posts.add(a['id'] as int);
            shade[a['id'] as int] = '${a['payload']}';
            return null;
          case 'cancel':
            shade.remove(a is Map ? a['id'] : a);
            return null;
          case 'getActiveNotifications':
            return [for (final e in shade.entries) {'id': e.key, 'channelId': RingAlert.ringChannel, 'payload': e.value}];
          case 'initialize':
            return true;
          default:
            return null;
        }
      });
    });

    RemoteMessage push(String type, String id) =>
        RemoteMessage(data: {'ring': '1', 'type': type, 'id': id, 'title': 't', 'body': 'b', 'entityId': 'e'});

    /// what both trackers do at a reading: the step, then the return / the claim + local ring
    Future<void> reading(WifiRing w, int s, {bool gps = false}) async {
      final p = await SharedPreferences.getInstance();
      final now = DateTime.now().add(Duration(seconds: s));
      final ms = p.getInt(wifiAbsentSinceKey);
      final step = wifiDepartureStep(w, at: now, gpsOutside: gps, absentSince: ms == null ? null : DateTime.fromMillisecondsSinceEpoch(ms));
      if (step.absentSince == null) {
        await p.remove(wifiAbsentSinceKey);
      } else {
        await p.setInt(wifiAbsentSinceKey, step.absentSince!.millisecondsSinceEpoch);
      }
      if (w == WifiRing.present) {
        await ExitAlarm.clear(p);
        await RingAlert.endExitCall();
        return;
      }
      if (step.confirmed == null || ExitAlarm.latched(p, now)) return;
      if (!await ExitAlarm.claim(p, now)) return;
      await RingAlert.show(id: RingAlert.callExit, title: 'x', body: 'y', payload: 'unauthorized_exit_self');
    }

    test('one confirmed unauthorized departure → one ring, however many readings and pushes follow', () async {
      await reading(WifiRing.absent, 0);
      expect(posts, isEmpty, reason: 'one absent scan alone does not ring');
      await reading(WifiRing.absent, 65);
      for (var i = 2; i < 8; i++) {
        await reading(WifiRing.absent, 65 * i);
      }
      await pushBackgroundHandler(push('unauthorized_exit_self', 'n1')); // the server's ring of the same departure
      expect(posts, [RingAlert.callExit]);
    });

    test('the return (the office Wi-Fi heard again) stops the ringing; a new departure rings again', () async {
      await reading(WifiRing.absent, 0, gps: true);
      expect(shade.keys, [RingAlert.callExit]);
      await reading(WifiRing.unavailable, 30); // a failed scan: not a return
      expect(shade.keys, [RingAlert.callExit]);
      await reading(WifiRing.present, 60);
      expect(shade, isEmpty, reason: 'the exit call was cancelled');
      expect(ExitAlarm.latched(await SharedPreferences.getInstance(), DateTime.now()), isFalse);
      await reading(WifiRing.absent, 120);
      await reading(WifiRing.absent, 190);
      expect(posts.length, 2);
    });

    test('unavailable evidence for a long time → never rings', () async {
      for (var i = 0; i < 30; i++) {
        await reading(WifiRing.unavailable, 60 * i, gps: true);
      }
      expect(posts, isEmpty);
    });

    test('the push guard: only the departure types ring; everything else is ignored by the ring path', () async {
      for (final t in ['outing_approved', 'outing_rejected', 'outing_overdue', 'tracking_phone_off', 'checkin_other_phone',
        'checkin_reminder', 'checkout_reminder', 'tracking_stopped', 'back_in_office']) {
        expect(RingAlert.rings(t), isFalse, reason: t);
        await pushBackgroundHandler(push(t, 'x-$t'));
      }
      expect(posts, isEmpty);
      expect(RingAlert.rings('unauthorized_exit_self'), isTrue);
      // 2026-12-08: + the call a manager rings on purpose (manager_call_test.dart)
      expect(RingAlert.selfRingTypes, {'unauthorized_exit_self', 'manager_call'});
      expect(RingAlert.managerRingTypes,
          {'outing_awaiting', 'outing_extension_awaiting', 'outing_overdue_watch', 'unauthorized_exit'});
    });

    test('the exit call screen closes itself once the return is confirmed', () {
      final src = File('lib/jph/widgets/incoming_call.dart').readAsStringSync();
      expect(src, contains("if (!ExitAlarm.latched(p, DateTime.now())) await _answer();"));
    });
  });
}
