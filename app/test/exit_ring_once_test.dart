// 2026-12-06 — one confirmed exit = ONE audible ring on the phone, whichever path learns of it first: the phone's own
// tracker (local ring), the server's data-only push (background isolate), a retried push, overlapping callbacks. A new
// genuine exit after a confirmed return rings again; other critical alerts are untouched.
// Drives the real pushBackgroundHandler / RingAlert.show / ExitAlarm against a fake Android notification shade (the
// flutter_local_notifications method channel), counting every posted ringing notification.
import 'dart:io';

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
  final calls = <MethodCall>[]; // everything the app asked of the notification plugin

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    AndroidFlutterLocalNotificationsPlugin.registerWith();
    shade.clear();
    posts = [];
    calls.clear();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(channel, (call) async {
      calls.add(call);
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

  test('ringtone: a new ringing channel with the tone; the old one removed; the general channel unchanged', () async {
    // first in this file: RingAlert creates its channels once per process
    await RingAlert.init(background: true);
    expect(calls.where((c) => c.method == 'deleteNotificationChannel').map((c) => c.arguments), ['ring_channel_v1']);
    final created = {for (final c in calls.where((c) => c.method == 'createNotificationChannel')) (c.arguments as Map)['id']: c.arguments as Map};
    expect(created['ring_channel_v2']!['sound'], 'ring_work');
    expect(created['ring_channel_v2']!['playSound'], isTrue);
    expect(created.containsKey('general_channel'), isTrue);
    expect(created['general_channel']!['sound'], isNull, reason: 'ordinary notifications keep the system sound');
  });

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

  test('a manager\'s ringing alert is not suppressed by an exit episode; non-departure alerts never ring', () async {
    await localRing();
    await pushBackgroundHandler(push('outing_overdue', 'n3')); // 2026-12-07: the employee rings only for a departure
    await pushBackgroundHandler(push('unauthorized_exit', 'n4')); // a manager's alert about someone else
    await pushBackgroundHandler(push('checkin_other_phone', 'n5'));
    expect(posts, [RingAlert.callExit, 'n4'.hashCode & 0x7fffffff]);
  });

  test('an episode never carries over to the next day; one from an older app (no day) counts as today\'s', () async {
    final p = await SharedPreferences.getInstance();
    await p.setBool(ExitAlarm.latchKey, true);
    expect(ExitAlarm.latched(p, day), isTrue);
    await p.setString(ExitAlarm.dayKey, ExitAlarm.day(day.subtract(const Duration(days: 1))));
    expect(ExitAlarm.latched(p, day), isFalse);
    expect(await ExitAlarm.claim(p, day), isTrue);
  });

  // ------------------------------------------------------------------------------------------- the ringing tone (Work.mp3)
  test('ringtone: the bundled file is the owner\'s MP3 and is listed as an asset', () {
    final f = File('assets/sounds/ring_work.mp3');
    expect(f.existsSync(), isTrue);
    final b = f.readAsBytesSync();
    expect(b.length, 139642);
    expect(String.fromCharCodes(b.sublist(0, 3)), 'ID3', reason: 'an MP3 with an ID3v2 tag');
    expect(File('pubspec.yaml').readAsStringSync(), contains('assets/sounds/ring_work.mp3'));
    // the Android build copies it into res/raw and keeps it from resource shrinking
    final patch = File('tool/patch_android.dart').readAsStringSync();
    expect(patch, contains("res/raw/ring_work.mp3"));
    expect(patch, contains('@raw/notification,@raw/ring_work'));
    expect(RingAlert.ringAsset, 'sounds/ring_work.mp3');
    expect(File('assets/${RingAlert.ringAsset}').existsSync(), isTrue);
  });

  test('ringtone: every ringing post (exit call, check-in call, other ringing alerts) uses it on the v2 channel', () async {
    await RingAlert.show(id: 1, title: 't', body: 'b', payload: 'outing_overdue|x');
    await RingAlert.show(id: 2, title: 't', body: 'b', payload: 'unauthorized_exit_self');
    await RingAlert.show(id: 3, title: 't', body: 'b', payload: 'checkin_other_phone');
    final shown = calls.where((c) => c.method == 'show').map((c) => (c.arguments as Map)['platformSpecifics'] as Map).toList();
    expect(shown.length, 3);
    for (final p in shown) {
      expect([p['channelId'], p['sound']], ['ring_channel_v2', 'ring_work']);
    }
  });

  test('ringtone: ordinary notifications keep their own sound (not the ringing tone)', () {
    final src = File('lib/jph/services/notification_service.dart').readAsStringSync();
    expect(src, contains("RawResourceAndroidNotificationSound('notification')"));
    expect(src, isNot(contains('ring_work')));
    // the in-app players: the call screen and the ringing-alert player use the tone; nothing else does
    final users = Directory('lib').listSync(recursive: true).whereType<File>().where((f) => f.path.endsWith('.dart'))
        .where((f) => f.readAsStringSync().contains('RingAlert.ringAsset')).map((f) => f.path.split('/').last).toSet();
    expect(users, {'incoming_call.dart', 'alert_center.dart'});
  });
}
