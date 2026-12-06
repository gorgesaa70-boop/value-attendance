// 2026-12-06 — one confirmed exit = ONE audible ring on the phone, whichever path learns of it first: the phone's own
// tracker (local ring), the server's data-only push (background isolate), a retried push, overlapping callbacks. A new
// genuine exit after a confirmed return rings again; other critical alerts are untouched.
// Drives the real pushBackgroundHandler / RingAlert.show / ExitAlarm against a fake Android notification shade (the
// flutter_local_notifications method channel), counting every posted ringing notification.
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/services.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/core/exit_alarm.dart';
import 'package:jph_real_estate_hr/core/push.dart';
import 'package:jph_real_estate_hr/core/ring_alert.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('dexterous.com/flutter/local_notifications');
  final shade = <int, String>{}; // id → payload: what is showing (and ringing) now
  var posts = <int>[]; // every `show` = the sound (re)starts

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

  final day = DateTime.now(); // the push handler reads the real clock
  RemoteMessage push(String type, String id) =>
      RemoteMessage(data: {'ring': '1', 'type': type, 'id': id, 'title': 't', 'body': 'b', 'entityId': 'e'});

  /// the phone's own tracker at a confirmed exit (ShiftService/ShiftTracker._checkOffice: claim, then ring)
  Future<void> localRing() async {
    if (!await ExitAlarm.claim(await SharedPreferences.getInstance(), day)) return;
    await RingAlert.show(id: RingAlert.callExit, title: 'x', body: 'y', payload: 'unauthorized_exit_self');
  }

  Future<void> backInside() async => ExitAlarm.clear(await SharedPreferences.getInstance());

  test('one genuine exit: the local ring, then the server push of the same exit → one ring', () async {
    await localRing();
    await pushBackgroundHandler(push('unauthorized_exit_self', 'n1'));
    expect(posts, [RingAlert.callExit]);
  });

  test('the push first, then the local ring → one ring', () async {
    await pushBackgroundHandler(push('unauthorized_exit_self', 'n1'));
    await localRing();
    expect(posts.length, 1);
  });

  test('repeated outside readings and a retried push, even after the call was dismissed → still one ring', () async {
    await localRing();
    shade.clear(); // the employee swiped the call away; he is still outside
    for (var i = 0; i < 5; i++) {
      await localRing();
    }
    await pushBackgroundHandler(push('unauthorized_exit_self', 'n1'));
    await pushBackgroundHandler(push('unauthorized_exit_self', 'n1'));
    expect(posts.length, 1);
  });

  test('overlapping callbacks (two fixes + the push at the same moment) → one ring', () async {
    await Future.wait([localRing(), localRing(), pushBackgroundHandler(push('unauthorized_exit_self', 'n1'))]);
    expect(posts.length, 1);
  });

  test('exit → confirmed return → a new genuine exit → two rings', () async {
    await localRing();
    await pushBackgroundHandler(push('unauthorized_exit_self', 'n1'));
    await backInside();
    shade.clear();
    await pushBackgroundHandler(push('unauthorized_exit_self', 'n2'));
    await localRing();
    expect(posts.length, 2);
  });

  test('the same exit call still ringing is never re-posted (that would restart its sound)', () async {
    await RingAlert.show(id: RingAlert.callExit, title: 'x', body: 'y', payload: 'unauthorized_exit_self');
    await RingAlert.show(id: RingAlert.callExit, title: 'x', body: 'y', payload: 'unauthorized_exit_self');
    expect(posts.length, 1);
  });

  test('other critical alerts are not suppressed by an exit episode', () async {
    await localRing();
    await pushBackgroundHandler(push('outing_overdue', 'n3'));
    await pushBackgroundHandler(push('unauthorized_exit', 'n4')); // a manager's alert about someone else
    await pushBackgroundHandler(push('checkin_other_phone', 'n5'));
    expect(posts.length, 4);
  });

  test('an episode never carries over to the next day; one from an older app (no day) counts as today\'s', () async {
    final p = await SharedPreferences.getInstance();
    await p.setBool(ExitAlarm.latchKey, true);
    expect(ExitAlarm.latched(p, day), isTrue);
    await p.setString(ExitAlarm.dayKey, ExitAlarm.day(day.subtract(const Duration(days: 1))));
    expect(ExitAlarm.latched(p, day), isFalse);
    expect(await ExitAlarm.claim(p, day), isTrue);
  });
}
