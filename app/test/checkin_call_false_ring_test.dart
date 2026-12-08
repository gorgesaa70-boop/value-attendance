// 2026-12-08 — «ابدأ عملك الآن» rang on the employee's phone every time the app was opened during the shift: the
// check-in call's notification id (7100) was the shift service's own pinned notification id («الحضور شغال», shown the
// whole shift), so RingAlert.pendingCall() read the service notification as a ringing check-in call and the app opened
// the ringing call screen. The calls now have their own ids and only a call on the ringing channel counts.
import 'package:flutter/services.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/core/ring_alert.dart';
import 'package:jph_real_estate_hr/core/shift_service.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('dexterous.com/flutter/local_notifications');
  var active = <Map<String, Object?>>[];
  final cancelled = <Object?>[];
  setUp(() {
    AndroidFlutterLocalNotificationsPlugin.registerWith();
    active = [];
    cancelled.clear();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(channel, (call) async {
      switch (call.method) {
        case 'getActiveNotifications':
          return active;
        case 'getNotificationAppLaunchDetails':
          return null;
        case 'cancel':
          cancelled.add(call.arguments is Map ? (call.arguments as Map)['id'] : call.arguments);
          return null;
        default:
          return null;
      }
    });
  });

  test('the call ids never collide with the shift service\'s pinned notification', () {
    expect({RingAlert.callCheckIn, RingAlert.callExit, ShiftService.notificationId}.length, 3);
  });

  test('the shift service\'s notification showing all shift is never read as a ringing «ابدأ عملك الآن» call', () async {
    active = [
      {'id': ShiftService.notificationId, 'channelId': ShiftService.channelId, 'title': 'فاليو نيفو — الحضور شغال'},
    ];
    expect(await RingAlert.pendingCall(), isNull);
  });

  test('a call id on another channel is not a call either; a real call on the ringing channel still is', () async {
    active = [{'id': RingAlert.callCheckIn, 'channelId': ShiftService.channelId}];
    expect(await RingAlert.pendingCall(), isNull);
    active = [{'id': RingAlert.callExit, 'channelId': RingAlert.ringChannel}];
    expect(await RingAlert.pendingCall(), 'exit');
  });

  test('answering a call never removes the shift service\'s notification', () async {
    await RingAlert.endCalls();
    expect(cancelled.contains(ShiftService.notificationId), isFalse);
  });
}
