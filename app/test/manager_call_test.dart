// 2026-12-08 (owner): «ابدأ عملك الآن» rings only when the general manager / admin officer / sales manager sends it on
// purpose (`manager_call`), with the message they chose. Drives the real pushBackgroundHandler / RingAlert against a fake
// Android notification shade (the flutter_local_notifications method channel).
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/services.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/core/api.dart';
import 'package:jph_real_estate_hr/core/push.dart';
import 'package:jph_real_estate_hr/core/ring_alert.dart';
import 'package:jph_real_estate_hr/jph/widgets/call_employee_sheet.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('dexterous.com/flutter/local_notifications');
  final shown = <Map>[];

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    AndroidFlutterLocalNotificationsPlugin.registerWith();
    shown.clear();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(channel, (call) async {
      if (call.method == 'show') shown.add(call.arguments as Map);
      if (call.method == 'getActiveNotifications') return const [];
      if (call.method == 'initialize') return true;
      return null;
    });
  });

  RemoteMessage push(String type, {String title = 'المدير العام', String body = 'تعالى المكتب حالاً'}) =>
      RemoteMessage(data: {'ring': '1', 'type': type, 'id': 'n-77', 'title': title, 'body': body, 'entityId': 'gm'});

  test('a manager\'s call rings as «Valunivo Call» with HIS message, and the call screen gets who / what', () async {
    expect(RingAlert.rings('manager_call'), isTrue);
    expect(RingAlert.callKind('manager_call|gm'), 'checkin');
    await pushBackgroundHandler(push('manager_call'));
    expect(shown.length, 1);
    expect(shown.single['id'], RingAlert.callCheckIn);
    expect(shown.single['title'], 'Valunivo Call');
    expect(shown.single['body'], 'تعالى المكتب حالاً', reason: 'never the fixed text');
    expect(shown.single['payload'], 'manager_call|gm');
    final c = RingAlert.lastCall(await SharedPreferences.getInstance());
    expect(c, {'id': 'n-77', 'from': 'المدير العام', 'message': 'تعالى المكتب حالاً'});
  });

  test('no message → «ابدأ عملك الآن»', () async {
    await pushBackgroundHandler(push('manager_call', body: '  '));
    expect(shown.single['body'], 'ابدأ عملك الآن');
    expect(RingAlert.lastCall(await SharedPreferences.getInstance())['message'], 'ابدأ عملك الآن');
    expect(RingAlert.lastCall(await SharedPreferences.getInstance()..remove('manager_call_v1'))['message'], 'ابدأ عملك الآن');
  });

  test('never automatic: the old check-in / silent-phone types neither ring nor open the call screen', () async {
    for (final t in ['checkin_other_phone', 'tracking_phone_off']) {
      expect(RingAlert.rings(t), isFalse, reason: t);
      expect(RingAlert.callKind(t), isNull, reason: t);
      await pushBackgroundHandler(push(t, body: 'ابدأ عملك الآن'));
    }
    expect(shown, isEmpty);
  });

  test('the sender\'s sheet: a typed message wins over the preset; errors read plainly', () {
    expect(CallEmployeeSheet.presets.first, 'ابدأ عملك الآن');
    expect(CallEmployeeSheet.messageOf('ابدأ عملك الآن', ''), 'ابدأ عملك الآن');
    expect(CallEmployeeSheet.messageOf('ابدأ عملك الآن', '  كلمني   دلوقتي '), 'كلمني دلوقتي');
    expect(CallEmployeeSheet.maxLength, 120, reason: 'the server\'s CALL_MESSAGE_MAX');
    expect(CallEmployeeSheet.errorText(ApiException(429, 'rate_limited', 'x')), contains('استنى دقيقة'));
    expect(CallEmployeeSheet.errorText(ApiException(403, 'forbidden', 'x')), contains('مش مسموحلك'));
  });
}
