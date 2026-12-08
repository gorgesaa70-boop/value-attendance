import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart' show Color;
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// Two kinds of alerts:
///  • ring  — permission / visit requests and an overdue return: full-screen, alarm sound, keeps ringing
///            until it is opened, shows even when the phone is locked or the app is closed.
///  • normal — everything else: an ordinary notification (shown by the system from the push).
class RingAlert {
  RingAlert._();
  // v2 (2026-12-06): the owner's ringing tone. Android fixes a channel's sound when it is created, so a new tone needs a
  // new channel id; the old channel (v1, the previous tone) is removed so it does not linger in the phone's settings.
  static const ringChannel = 'ring_channel_v2';
  static const _oldRingChannel = 'ring_channel_v1';
  /// the ringing tone: res/raw/ring_work.mp3 (system notification) and assets/sounds/ring_work.mp3 (the app's own player)
  static const ringTone = 'ring_work';
  static const ringAsset = 'sounds/ring_work.mp3';
  static const generalChannel = 'general_channel';

  /// 2026-12-07 (owner): the ONLY alert that rings the employee's own phone — their unauthorized departure (confirmed
  /// Wi-Fi first: office_wifi.dart wifiDepartureStep, and the server's lib/office-wifi.ts wifiFirstDeparture).
  /// 2026-12-08 (owner): + `manager_call` — the general manager / admin officer / sales manager rang this employee on
  /// purpose («ابدأ عملك الآن» or their own words). «ابدأ عملك الآن» is never rung automatically any more.
  static const selfRingTypes = {'unauthorized_exit_self', managerCall};
  static const managerCall = 'manager_call';
  static const defaultCallMessage = 'ابدأ عملك الآن';
  /// the approver's alerts about their staff keep ringing (owner's choice): a request waiting for them, an overdue
  /// return, a staff member's unauthorized exit
  static const managerRingTypes = {'outing_awaiting', 'outing_extension_awaiting', 'outing_overdue_watch', 'unauthorized_exit'};
  /// what may ring at all (the server's RING_TYPES, lib/fcm.ts) — everything else is a normal notification
  static bool rings(String? type) => selfRingTypes.contains(type) || managerRingTypes.contains(type);
  static final FlutterLocalNotificationsPlugin _plugin = FlutterLocalNotificationsPlugin();
  static bool _channels = false;

  static AndroidFlutterLocalNotificationsPlugin? get _android =>
      _plugin.resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>();

  /// [background]: called from the push isolate (app closed) — the plugin must be initialised there.
  static Future<void> init({bool background = false}) async {
    if (kIsWeb || defaultTargetPlatform != TargetPlatform.android) return;
    if (background) {
      await _plugin.initialize(settings: const InitializationSettings(android: AndroidInitializationSettings('@mipmap/ic_launcher')));
    }
    if (_channels) return;
    try { await _android?.deleteNotificationChannel(channelId: _oldRingChannel); } catch (_) {}
    await _android?.createNotificationChannel(const AndroidNotificationChannel(
      ringChannel, 'رنين التنبيهات المهمة',
      description: 'طلبات الإذن والمعاينة وميعاد الرجوع',
      importance: Importance.max,
      playSound: true,
      sound: RawResourceAndroidNotificationSound(ringTone),
      audioAttributesUsage: AudioAttributesUsage.alarm,
      enableVibration: true,
    ));
    await _android?.createNotificationChannel(const AndroidNotificationChannel(
      generalChannel, 'الإشعارات',
      description: 'إشعارات عادية',
      importance: Importance.defaultImportance,
    ));
    _channels = true;
  }

  /// Android 14+: showing over the lock screen needs the user's OK once.
  static Future<void> requestFullScreen() async {
    try { await _android?.requestFullScreenIntentPermission(); } catch (_) {}
  }

  // ---------------------------------------------------------------- «Valunivo Call»
  /// Alerts shown as an incoming call (the app's own call screen over the lock screen): a manager ringing the employee
  /// (`manager_call`: «ابدأ عملك الآن» or the manager's own message — 2026-12-08, it used to ring automatically at
  /// check-in on the account's other phones), and leaving the office with no approved permission («خرجت بدون إذن»).
  /// 2026-12-08: the check-in call had id 7100 — the SAME id as the shift service's own pinned notification
  /// («الحضور شغال», ShiftService.notificationId), which shows the whole shift: every time the app was opened during the
  /// shift, [pendingCall] found «7100» showing and opened the ringing «ابدأ عملك الآن» screen (and answering it
  /// cancelled the shift notification). The calls now have their own ids, and only a call on the ringing channel counts.
  static const callCheckIn = 7002, callExit = 7001;

  /// the call screen a notification type opens: 'checkin' / 'exit', or null (a normal ringing alert)
  static String? callKind(String? payload) => switch (payload?.split('|').first) {
        managerCall => 'checkin',
        'unauthorized_exit_self' => 'exit',
        _ => null,
      };

  /// set by the running app: a call rung while the app is open shows its screen at once (null in the background isolates)
  static void Function(String kind)? onCall;

  /// a call ringing (or that opened the app) and not answered yet: 'checkin' / 'exit' / null
  static Future<String?> pendingCall() async {
    if (kIsWeb || defaultTargetPlatform != TargetPlatform.android) return null;
    try {
      final launch = await _plugin.getNotificationAppLaunchDetails();
      if (launch?.didNotificationLaunchApp == true) {
        final k = callKind(launch?.notificationResponse?.payload);
        if (k != null && !_answeredLaunch) {
          _answeredLaunch = true;
          return k;
        }
      }
      final active = (await _android?.getActiveNotifications() ?? const []).where((n) => n.channelId == ringChannel);
      if (active.any((n) => n.id == callExit)) return 'exit';
      if (active.any((n) => n.id == callCheckIn)) return 'checkin';
    } catch (_) {}
    return null;
  }

  static bool _answeredLaunch = false;

  // ---------------------------------------------------------------- the manager's call: who rang and what he said
  static const _callKey = 'manager_call_v1';

  /// kept on the phone when the call arrives (the push isolate or the open app) so the call screen shows the manager's
  /// own message; [id] is the notification row (marked read when the call is answered)
  static Future<void> rememberCall(SharedPreferences p, {String? id, required String from, required String message, DateTime? at}) =>
      p.setString(_callKey, jsonEncode({'id': id, 'from': from, 'message': message, 'at': (at ?? DateTime.now()).toIso8601String()}));

  /// the last manager call: {id, from, message}; the message is «ابدأ عملك الآن» when none was kept (or it is blank)
  static Map<String, String?> lastCall(SharedPreferences p) {
    Map<String, dynamic> j = const {};
    try {
      final raw = p.getString(_callKey);
      if (raw != null) j = (jsonDecode(raw) as Map).cast<String, dynamic>();
    } catch (_) {}
    final msg = '${j['message'] ?? ''}'.trim();
    final from = '${j['from'] ?? ''}'.trim();
    return {
      'id': j['id']?.toString(),
      'from': from.isEmpty || from == 'Valunivo Call' ? null : from,
      'message': msg.isEmpty ? defaultCallMessage : msg,
    };
  }

  /// 2026-12-07: back in the office (confirmed by the office Wi-Fi) — the exit call stops ringing
  static Future<void> endExitCall() async {
    if (kIsWeb || defaultTargetPlatform != TargetPlatform.android) return;
    try {
      await _plugin.cancel(id: callExit);
    } catch (_) {}
  }

  /// the call was answered: its notification (and its ringing) goes
  static Future<void> endCalls() async {
    try {
      await _plugin.cancel(id: callCheckIn);
      await _plugin.cancel(id: callExit);
    } catch (_) {}
  }

  /// 2026-12-03 (owner): the app was opened — every ringing alert (a permission / visit request, its answer, an overdue
  /// return …) stops at once; what it was about is in the app now. The «Valunivo Call» screens are left to their own
  /// screen (answered there).
  static Future<void> silence() async {
    if (kIsWeb || defaultTargetPlatform != TargetPlatform.android) return;
    try {
      final active = await _android?.getActiveNotifications() ?? const [];
      for (final n in active) {
        if (n.channelId != ringChannel || n.id == null || n.id == callExit || n.id == callCheckIn) continue;
        await _plugin.cancel(id: n.id!, tag: n.tag);
      }
    } catch (_) {}
  }

  /// a notification with this id is still showing (Android 6+; false when it cannot be told)
  static Future<bool> ringing(int id) async {
    try {
      final active = await _android?.getActiveNotifications() ?? const [];
      return active.any((n) => n.id == id);
    } catch (_) {
      return false;
    }
  }

  static Future<void> show({required int id, required String title, required String body, String? payload}) async {
    if (kIsWeb || defaultTargetPlatform != TargetPlatform.android) return;
    final call = callKind(payload);
    if (call != null) {
      // one call at a time per kind; the text of the call screen
      id = call == 'exit' ? callExit : callCheckIn;
      // 2026-12-06: the same call still ringing is not posted again (re-posting restarts its insistent sound)
      if (await ringing(id)) return;
      title = 'Valunivo Call';
      // the manager's call shows his own message (never a fixed text)
      body = call == 'exit' ? 'خرجت بدون إذن' : (body.trim().isEmpty ? defaultCallMessage : body.trim());
    }
    final details = AndroidNotificationDetails(
      ringChannel, 'رنين التنبيهات المهمة',
      channelDescription: 'طلبات الإذن والمعاينة وميعاد الرجوع',
      importance: Importance.max,
      priority: Priority.max,
      fullScreenIntent: true,
      category: call != null ? AndroidNotificationCategory.call : AndroidNotificationCategory.alarm,
      playSound: true,
      sound: const RawResourceAndroidNotificationSound(ringTone),
      audioAttributesUsage: AudioAttributesUsage.alarm,
      enableVibration: true,
      vibrationPattern: Int64List.fromList([0, 800, 400, 800, 400, 800]),
      additionalFlags: Int32List.fromList([4]), // FLAG_INSISTENT: keeps ringing until opened
      visibility: NotificationVisibility.public,
      autoCancel: true,
      timeoutAfter: 120000,
      color: const Color(0xFF4F46E5),
      styleInformation: BigTextStyleInformation(body),
    );
    await _plugin.show(id: id, title: title, body: body, notificationDetails: NotificationDetails(android: details), payload: payload);
    // the app is open: its call screen right away
    if (call != null) onCall?.call(call);
  }
}
