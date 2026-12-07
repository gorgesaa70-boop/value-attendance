// 2026-12-07 (2) — ONE DEPARTURE = ONE AUDIBLE RING FOR THE EMPLOYEE, HOWEVER MANY PHONES. A phone that confirms a
// departure asks the server first (its reading goes at once with `exitClaim: true`) and rings only on «ring» — every other
// phone of the account is told «already rung» and stays silent (the departure's episode kept open on it). No answer at
// all (no internet / the server down) = it rings by itself, as before. Drives the real claimOutcome / ringForClaim /
// ExitAlarm / pushBackgroundHandler against a fake Android notification shade. The server's side (one «ring» per
// departure under a per-employee lock) is tested in api/test/exit-ring-one-per-employee-2026-12-07.test.ts.
import 'dart:io';

import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/services.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/core/exit_alarm.dart';
import 'package:jph_real_estate_hr/core/office_wifi.dart';
import 'package:jph_real_estate_hr/core/push.dart';
import 'package:jph_real_estate_hr/core/ring_alert.dart';
import 'package:shared_preferences/shared_preferences.dart';

const ap = 'aa:bb:cc:dd:ee:01';
final offices = <Map<String, dynamic>>[
  {'lat': 30.0286, 'lng': 31.4085, 'radiusM': 100, 'wifi': [ap]},
];
const neighbour = WifiSighting('11:22:33:44:55:66', 'cafe', -60, 5);

void main() {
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

  group('the answer to a departure claim', () {
    test('«ring» rings this phone; «already rung» and every refusal stay silent', () {
      expect(claimOutcome({'tracking': true, 'exitRing': true, 'exitReason': 'opened'}), ClaimOutcome.ring);
      expect(claimOutcome({'tracking': true, 'exitRing': false, 'exitReason': 'rung'}), ClaimOutcome.alreadyRung);
      expect(claimOutcome({'tracking': true, 'exitRing': false, 'exitReason': 'authorized'}), ClaimOutcome.none);
      expect(claimOutcome({'tracking': true, 'exitRing': false, 'exitReason': 'not_confirmed'}), ClaimOutcome.none);
      expect(claimOutcome({'tracking': false, 'reason': 'auto_checked_out'}), ClaimOutcome.none);
      expect(claimOutcome(null, status: 409), ClaimOutcome.none, reason: 'checked out');
      expect(claimOutcome(null, status: 401), ClaimOutcome.none, reason: 'signed out');
    });

    test('no answer at all (no internet, queued, server down) or a server that does not answer claims → rings by itself', () {
      expect(claimOutcome({'queued': true}), ClaimOutcome.ring);
      expect(claimOutcome(null, status: 0), ClaimOutcome.ring);
      expect(claimOutcome(null, status: 503), ClaimOutcome.ring);
      expect(claimOutcome(null), ClaimOutcome.ring);
      expect(claimOutcome({'tracking': true, 'inside': false}), ClaimOutcome.ring, reason: 'an older server: phones rang by themselves');
    });

    test('the claim says when the departure started and when this phone last heard the office (seconds ago)', () async {
      final p = await SharedPreferences.getInstance();
      final now = DateTime(2026, 12, 7, 10);
      expect(claimFields(p, now), isEmpty);
      await p.setInt(wifiPresentAtKey, now.subtract(const Duration(minutes: 3)).millisecondsSinceEpoch);
      expect(claimFields(p, now, runStart: now.subtract(const Duration(seconds: 75))),
          {'exitRunStartAgoSec': 75, 'wifiPresentAgoSec': 180});
      expect(claimFields(p, now, runStart: now.subtract(const Duration(minutes: 30))).containsKey('exitRunStartAgoSec'), isFalse,
          reason: 'a run start older than the 20-minute window is not sent');
    });
  });

  group('one ring for the employee across phones', () {
    RemoteMessage push(String id) => RemoteMessage(data: {'ring': '1', 'type': 'unauthorized_exit_self', 'id': id, 'title': 't', 'body': 'b'});

    test('this phone is told «ring» → exactly one ring, whatever follows (replays, a late push, another answer)', () async {
      final p = await SharedPreferences.getInstance();
      expect(await ringForClaim(p, ClaimOutcome.ring), isTrue);
      expect(await ringForClaim(p, ClaimOutcome.ring), isFalse, reason: 'a replayed answer');
      await pushBackgroundHandler(push('n1')); // an older server's push of the same departure
      expect(posts, [RingAlert.callExit]);
    });

    test('another phone already rang it → silent here, and nothing rings it later on this phone (push, answers)', () async {
      final p = await SharedPreferences.getInstance();
      expect(await ringForClaim(p, ClaimOutcome.alreadyRung), isFalse);
      expect(ExitAlarm.latched(p, DateTime.now()), isTrue, reason: 'the departure is open here too');
      expect(await ringForClaim(p, ClaimOutcome.ring), isFalse);
      await pushBackgroundHandler(push('n1'));
      expect(posts, isEmpty);
    });

    test('authorized / not confirmed / checked out → no ring and nothing kept (a later real departure still rings)', () async {
      final p = await SharedPreferences.getInstance();
      expect(await ringForClaim(p, ClaimOutcome.none), isFalse);
      expect(ExitAlarm.latched(p, DateTime.now()), isFalse);
      expect(await ringForClaim(p, ClaimOutcome.ring), isTrue);
      expect(posts.length, 1);
    });

    test('the return (office Wi-Fi heard) ends it: the call stops, and a new departure rings once again', () async {
      final p = await SharedPreferences.getInstance();
      await ringForClaim(p, ClaimOutcome.ring);
      expect(shade.keys, [RingAlert.callExit]);
      // what both trackers do on an office Wi-Fi reading
      await p.setInt(wifiPresentAtKey, DateTime.now().millisecondsSinceEpoch);
      await ExitAlarm.clear(p);
      await RingAlert.endExitCall();
      expect(shade, isEmpty);
      expect(await ringForClaim(p, ClaimOutcome.ring), isTrue);
      expect(posts.length, 2);
    });
  });

  group('Wi-Fi switched off is never departure evidence', () {
    test('a scan made with the Wi-Fi off («scanning always available»): the office heard = present, not heard = unavailable', () {
      expect(wifiRingOf(seen: const [neighbour], scan: ScanStatus.ok, offices: offices, radioOff: true), WifiRing.unavailable);
      expect(wifiRingOf(seen: const [WifiSighting(ap, 'o', -60, 3)], scan: ScanStatus.ok, offices: offices, radioOff: true), WifiRing.present);
      expect(wifiRingOf(seen: const [neighbour], scan: ScanStatus.ok, offices: offices), WifiRing.absent);
    });
    test('the scan summary tells the server', () {
      expect(scanSummary(const [neighbour], status: ScanStatus.ok, radioOff: true)['radioOff'], isTrue);
      expect(scanSummary(const [neighbour], status: ScanStatus.ok).containsKey('radioOff'), isFalse);
    });
  });

  group('every ring path goes through the server\'s answer', () {
    test('both trackers ask before ringing (no direct ring in the departure check) and send whether they ask', () {
      for (final f in ['lib/core/shift_service.dart', 'lib/core/shift_tracker.dart']) {
        final src = File(f).readAsStringSync();
        final check = src.substring(src.indexOf('_checkOffice('), src.indexOf('_checkOffice(') + 9000 > src.length ? src.length : src.indexOf('_checkOffice(') + 9000);
        expect(check.contains("payload: 'unauthorized_exit_self'"), isFalse, reason: '$f: the departure check never rings by itself');
        expect(src, contains("'exitClaim': claiming"), reason: f);
        expect(src, contains('claimOutcome('), reason: f);
        expect(src, contains('ringForClaim('), reason: f);
        expect(src, contains('radioOff: _radioOff'), reason: f);
        expect(src, contains('wifiPresentAtKey'), reason: f);
      }
    });

    test('the in-app poll never rings (nor opens the call for) the employee\'s own departure', () {
      final src = File('lib/jph/services/alert_center.dart').readAsStringSync();
      final ringing = src.substring(src.indexOf('static const _ringing = {'), src.indexOf('};', src.indexOf('static const _ringing = {')));
      expect(ringing.contains("'unauthorized_exit_self'"), isFalse);
      expect(ringing.contains("'unauthorized_exit'"), isTrue, reason: 'the managers\' alert keeps ringing');
    });
  });
}
