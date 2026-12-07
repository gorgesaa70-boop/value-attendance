import 'dart:async';
import 'dart:convert';
import 'dart:ui';

import 'package:flutter/foundation.dart';
import 'package:flutter_background_service/flutter_background_service.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:geolocator/geolocator.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'api.dart';
import 'app_version.dart';
import 'office_geofence.dart';
import 'exit_alarm.dart';
import 'office_wifi.dart';
import 'ring_alert.dart';
import 'token_store.dart';

/// «متابعة أثناء الشيفت» in the background (Android): a foreground service with its own engine, so it keeps
/// following the employee from check-in to check-out even when the app is closed or swiped away from the recent
/// apps. It reads the location every minute, rings by itself when the phone leaves the office (no internet
/// needed), and sends the position to the server at the company's interval. It stops at check-out (the server
/// refuses pings outside the shift), at sign-out, or when the company turns tracking off.
class ShiftService {
  ShiftService._();
  static const channelId = 'shift_tracking';
  static const notificationId = 7100;
  static bool _configured = false;

  static bool get supported => !kIsWeb && defaultTargetPlatform == TargetPlatform.android;

  static Future<void> _configure(String title, String text) async {
    if (_configured) return;
    // the service's own (quiet) notification channel must exist before it starts
    await FlutterLocalNotificationsPlugin()
        .resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>()
        ?.createNotificationChannel(const AndroidNotificationChannel(channelId, 'متابعة الشيفت',
            description: 'بيظهر طول ما الحضور شغال، وبيقف لوحده بعد الانصراف', importance: Importance.low));
    await FlutterBackgroundService().configure(
      androidConfiguration: AndroidConfiguration(
        onStart: shiftServiceMain,
        autoStart: false,
        autoStartOnBoot: false,
        isForegroundMode: true,
        notificationChannelId: channelId,
        initialNotificationTitle: title,
        initialNotificationContent: text,
        foregroundServiceNotificationId: notificationId,
        foregroundServiceTypes: [AndroidForegroundType.location],
      ),
      iosConfiguration: IosConfiguration(autoStart: false),
    );
    _configured = true;
  }

  /// Starts the background follow-up (safe to call again). Returns false when it could not start, so the
  /// caller falls back to following in the app only.
  static Future<bool> start({required String title, required String text, required int intervalMinutes}) async {
    if (!supported) return false;
    try {
      final p = await SharedPreferences.getInstance();
      await p.setBool('bg_tracking_on', true);
      await p.setInt('bg_tracking_interval', intervalMinutes);
      await p.setString('bg_tracking_title', title);
      await _configure(title, text);
      final s = FlutterBackgroundService();
      if (await s.isRunning()) return true;
      return await s.startService();
    } catch (e) {
      debugPrint('shift service: $e');
      return false;
    }
  }

  static Future<void> stop() async {
    if (!supported) return;
    try {
      final p = await SharedPreferences.getInstance();
      await p.setBool('bg_tracking_on', false);
      await ExitAlarm.clear(p); // the follow-up ends: so does any exit episode
      final s = FlutterBackgroundService();
      if (await s.isRunning()) s.invoke('stop');
    } catch (_) {}
  }

  static Future<bool> running() async {
    if (!supported) return false;
    try {
      return await FlutterBackgroundService().isRunning();
    } catch (_) {
      return false;
    }
  }
}

/// Entry point of the background engine.
@pragma('vm:entry-point')
Future<void> shiftServiceMain(ServiceInstance service) async {
  DartPluginRegistrant.ensureInitialized();
  final w = _Worker(service);
  service.on('stop').listen((_) => w.finish());
  await w.begin();
}

/// The location points kept offline that were recorded with this session token (see `_Worker._flush`).
@visibleForTesting
List<Map<String, dynamic>> pingsOfSession(List<Map<String, dynamic>> q, String? token) {
  final tag = ApiClient.tokenTag(token);
  return tag == null ? [] : q.where((x) => x['tt'] == tag).toList();
}

class _Worker {
  _Worker(this.service);
  final ServiceInstance service;
  final ApiClient api = ApiClient();
  StreamSubscription<Position>? _sub;
  Timer? _watch;
  DateTime? _lastSent;
  DateTime? _lastFix;
  bool _done = false;
  bool _urgent = false;
  // 2026-12-06: one fix at a time — the position stream and the 2-minute watchdog could run two at once (two rings)
  bool _inFix = false;
  // 2026-12-07 (2): this fix confirmed a departure — the reading goes to the server at once as a claim, and the phone
  // rings only on its answer (one ring for the employee across all phones: exit_alarm.dart claimOutcome)
  bool _claimNow = false;
  DateTime? _claimRunStart;
  bool _radioOff = false; // the scan was made with the Wi-Fi switched off
  DateTime? _recheckAt;
  ({String bssid, String? ssid})? _wifi;
  List<WifiSighting> _seen = const [];
  ScanStatus? _scanStatus;
  GnssFix? _gnss;
  List<Map<String, dynamic>> _offices = const [];

  static const _queueKey = 'bg_ping_queue';

  Future<SharedPreferences> _prefs() async {
    final p = await SharedPreferences.getInstance();
    await p.reload(); // the app (another isolate) may have changed the token / settings
    return p;
  }

  Future<void> begin() async {
    try {
      await RingAlert.init(background: true);
    } catch (_) {}
    final settings = AndroidSettings(accuracy: LocationAccuracy.high, distanceFilter: 0, intervalDuration: const Duration(minutes: 1));
    _sub = Geolocator.getPositionStream(locationSettings: settings).listen(_onFix, onError: (_) {});
    // a fix is asked for directly when the stream goes quiet (some phones pause it)
    _watch = Timer.periodic(const Duration(minutes: 2), (_) async {
      final p = await _prefs();
      if (p.getBool('bg_tracking_on') != true || ((await TokenStore.read()) ?? '').isEmpty) return finish();
      if (_lastFix == null || DateTime.now().difference(_lastFix!) > const Duration(minutes: 3)) {
        try {
          final pos = await Geolocator.getCurrentPosition(
              locationSettings: const LocationSettings(accuracy: LocationAccuracy.high, timeLimit: Duration(seconds: 40)));
          await _onFix(pos);
        } catch (_) {}
      }
    });
  }

  Future<void> finish() async {
    if (_done) return;
    _done = true;
    await _sub?.cancel();
    _watch?.cancel();
    try {
      final p = await SharedPreferences.getInstance();
      await p.setBool('bg_tracking_on', false);
    } catch (_) {}
    await service.stopSelf();
  }

  Future<void> _onFix(Position pos) async {
    if (_done || _inFix) return; // a fix already being handled: this one is dropped (the next comes within a minute)
    _inFix = true;
    try {
      await _handleFix(pos);
    } finally {
      _inFix = false;
    }
  }

  Future<void> _handleFix(Position pos) async {
    _lastFix = DateTime.now();
    final p = await _prefs();
    final token = await TokenStore.read(); // the secure storage on Android (VA-04), the legacy copy while it migrates
    if (p.getBool('bg_tracking_on') != true || token == null || token.isEmpty) return finish();
    api.token = token;
    _wifi = await OfficeWifi.current();
    final scan = await OfficeWifi.scan();
    _seen = scan.seen;
    _scanStatus = scan.status;
    _radioOff = scan.radioOff;
    // 2026-12-05: only a GPS-provider fix can contradict the office Wi-Fi (the fused one indoors comes from the Wi-Fi)
    _gnss = await OfficeWifi.gnss();
    _claimNow = false;
    final outside = await _checkOffice(p, pos);
    if (_done) return; // switched off for this employee: stopped, nothing sent
    // a departure confirmed just now: the server is asked at once (it decides which phone rings), not at the next interval
    final claiming = _claimNow;
    _status(outside);
    final every = Duration(minutes: p.getInt('bg_tracking_interval') ?? 5) - const Duration(seconds: 20);
    // an unconfirmed outside reading, or the server asked for the next reading soon: sent now (at most every 50 s)
    final soon = (_urgent || (_recheckAt != null && !DateTime.now().isBefore(_recheckAt!))) &&
        (_lastSent == null || DateTime.now().difference(_lastSent!) >= const Duration(seconds: 50));
    _urgent = false;
    if (!claiming && !soon && _lastSent != null && DateTime.now().difference(_lastSent!) < every) return;
    _recheckAt = null;
    _lastSent = DateTime.now();
    await _flush(p);
    final ver = await AppVersion.get();
    final body = {'lat': pos.latitude, 'lng': pos.longitude, 'accuracyM': pos.accuracy, 'exitClaim': claiming,
      if (claiming) ...claimFields(p, DateTime.now(), runStart: _claimRunStart), if (pos.isMocked) 'mocked': true,
      'platform': 'android', if (ver != null) 'app': ver,
      if (_wifi != null) 'wifiBssid': _wifi!.bssid,
      if (OfficeWifi.officeSightings(_seen, _offices).isNotEmpty)
        'wifiSeen': [for (final s in OfficeWifi.officeSightings(_seen, _offices)) s.toJson()],
      'wifiScan': scanSummary(_seen, status: _scanStatus, radioOff: _radioOff), if (_gnss != null) 'gnss': _gnss!.toJson()};
    try {
      final r = await api.post('/tracking/ping', body);
      if (claiming) await _afterClaim(p, claimOutcome(r));
      if (r['recheckSeconds'] is num) _recheckAt = DateTime.now().add(Duration(seconds: (r['recheckSeconds'] as num).toInt()));
      // following was turned off for this employee (or the company): the service stops
      if (r['tracking'] == false) {
        await p.setBool('tracking_enabled', false);
        await finish();
      }
    } on ApiException catch (e) {
      if (e.isNetwork) {
        // no internet: kept with its time and sent later (offline tracking)
        // (a departure claim that could not be asked rings here — the queued reading says so: localAlarm)
        final q = _read(p)..add({...body, if (claiming) 'localAlarm': true, 'offlineAt': DateTime.now().toUtc().toIso8601String(), 'tt': ApiClient.tokenTag(api.token)});
        await p.setString(_queueKey, jsonEncode(q.length > 300 ? q.sublist(q.length - 300) : q));
      } else if (e.status == 409 || e.status == 401) {
        // 409 = not in a shift any more (checked out); 401 = signed out → stop
        await finish();
      }
      if (claiming) await _afterClaim(p, claimOutcome(null, status: e.status));
    } catch (_) {
      if (claiming) await _afterClaim(p, ClaimOutcome.ring);
    }
  }

  /// the answer to this phone's departure claim: ring here (once — [ExitAlarm.claim]), or stay silent because another
  /// phone of the account already rang it (the episode is kept open here too, so nothing rings it later)
  Future<void> _afterClaim(SharedPreferences p, ClaimOutcome o) => ringForClaim(p, o);


  List<Map<String, dynamic>> _read(SharedPreferences p) {
    try {
      return (jsonDecode(p.getString(_queueKey) ?? '[]') as List).whereType<Map>().map((m) => m.cast<String, dynamic>()).toList();
    } catch (_) {
      return [];
    }
  }

  Future<void> _flush(SharedPreferences p) async {
    // a point kept offline is sent only with the session that recorded it: after a sign-out / expiry / another
    // sign-in on this phone, the previous person's points are dropped, never sent as the new person's
    var q = _read(p);
    final mine = pingsOfSession(q, api.token);
    if (mine.length != q.length) {
      q = mine;
      await p.setString(_queueKey, jsonEncode(q));
    }
    while (q.isNotEmpty) {
      try {
        await api.post('/tracking/ping', Map.of(q.first)..remove('tt'));
      } on ApiException catch (e) {
        if (e.isNetwork) return;
      } catch (_) {
        return;
      }
      q = q.sublist(1);
      await p.setString(_queueKey, jsonEncode(q));
    }
  }

  /// Leaving the office is detected on the phone itself: rings even with no internet. Returns null when there is
  /// no office / the fix is too weak to say.
  Future<bool?> _checkOffice(SharedPreferences p, Position pos) async {
    List<Map<String, dynamic>> offices = [];
    double margin = 0, weakFixM = defaultWeakFixM;
    List<Map<String, dynamic>> echoes = [];
    try {
      final j = jsonDecode(p.getString('offices_cache') ?? '{}') as Map<String, dynamic>;
      offices = ((j['offices'] as List?) ?? const []).whereType<Map>().map((m) => m.cast<String, dynamic>()).toList();
      margin = ((j['margin'] ?? 0) as num).toDouble();
      weakFixM = ((j['weakFixM'] ?? defaultWeakFixM) as num).toDouble();
      echoes = echoesOf(j['networkEchoes']);
    } catch (_) {}
    _offices = offices;
    // the server's Confidence Engine (office_geofence.dart): outline or circle; a weak, edge, frozen-network or
    // impossible-jump reading is evidence of nothing; an exit needs one strong reading or two a minute apart
    final recent = p.getStringList('bg_recent_coords') ?? const <String>[];
    final frozen = seenBefore(recent, pos.latitude, pos.longitude);
    await p.setStringList('bg_recent_coords', remember(recent, pos.latitude, pos.longitude));
    final lastLat = p.getDouble('bg_trusted_lat'), lastLng = p.getDouble('bg_trusted_lng'), lastAt = p.getInt('bg_trusted_at');
    final prev = lastLat == null || lastLng == null || lastAt == null
        ? null
        : (lat: lastLat, lng: lastLng, at: DateTime.fromMillisecondsSinceEpoch(lastAt));
    final now = DateTime.now();
    // the office Wi-Fi (connected, or heard in a scan): loud = in the office whatever the GPS says indoors; faint = near
    // it, so only a strong GPS reading is an exit; not heard = the GPS decides (a fake location never counts)
    // + 2026-12-06: a reading on the office's network echo point says nothing (pure: officeExitEvidence)
    final o = officeExitEvidence(pos.latitude, pos.longitude, pos.accuracy, offices, marginM: margin, frozen: frozen,
        prev: prev, at: now, mocked: pos.isMocked, connected: _wifi?.bssid, seen: _seen, scan: _scanStatus,
        gnss: _gnss, echoes: echoes);
    final ev = o.evidence;
    if (ev != Evidence.none) {
      await p.setDouble('bg_trusted_lat', pos.latitude);
      await p.setDouble('bg_trusted_lng', pos.longitude);
      await p.setInt('bg_trusted_at', now.millisecondsSinceEpoch);
    }
    // 2026-12-07 — the employee's ring is decided Wi-Fi FIRST (office_wifi.dart wifiDepartureStep): the registered office
    // access points missing from two fresh, successful scans a minute apart, or from one with the location outside. A
    // failed / stale / missing scan, Wi-Fi off, no permission or an office with no registered access point never rings.
    final rr = ringReading(connected: _wifi?.bssid, seen: _seen, scan: _scanStatus, offices: offices, gnss: _gnss,
        echoes: echoes, gpsEvidence: ev, mocked: pos.isMocked, radioOff: _radioOff);
    final sinceMs = p.getInt(wifiAbsentSinceKey);
    final step = wifiDepartureStep(rr.wifi, at: now, gpsOutside: rr.gpsOutside, breaksRun: rr.breaksRun,
        absentSince: sinceMs == null ? null : DateTime.fromMillisecondsSinceEpoch(sinceMs));
    if (step.absentSince == null) {
      await p.remove(wifiAbsentSinceKey);
    } else {
      await p.setInt(wifiAbsentSinceKey, step.absentSince!.millisecondsSinceEpoch);
    }
    await p.remove('bg_out_pending'); // the GPS-only confirmation of older versions: no longer used for the ring
    if (rr.wifi == WifiRing.present) {
      // the office Wi-Fi is heard again: the return is confirmed — the episode is over and the exit call stops ringing
      // (2026-12-07 (2): kept as «heard at», and a return from a departure is told to the server soon — it ends the
      // employee's departure there too, so the next departure rings again)
      await p.setInt(wifiPresentAtKey, now.millisecondsSinceEpoch);
      if (ExitAlarm.latched(p, now)) _urgent = true;
      await ExitAlarm.clear(p);
      await RingAlert.endExitCall();
      return false;
    }
    if (step.confirmed == null) {
      // an «absent» or outside reading not confirmed yet: tell the server now (it asks for the next one soon), no ring
      if (rr.wifi == WifiRing.absent || ev == Evidence.outside) _urgent = true;
      return ev == Evidence.none ? null : ev == Evidence.outside;
    }
    final runStart = step.absentSince ?? now;
    if (ExitAlarm.latched(p, now) || await _allowedOut(p, runStart)) return true;
    // «تتبع أثناء العمل» / «حضور وانصراف» switched off since the shift started: no ring, the service stops
    // (asked at the moment of leaving; with no internet the phone rings on its last known settings)
    if (!await _stillFollowed(p)) {
      await finish();
      return null;
    }
    // 104: after the shift (automatic check-out) leaving is no violation — no ring; the server checks him out
    if (_pastShift) {
      _urgent = true; // tell the server now: his exit is his check-out
      return true;
    }
    // 2026-12-07 (2): not rung here yet — the server is asked first (one ring for the employee across all phones);
    // the episode is opened on this phone by the answer ([_afterClaim])
    _claimNow = true;
    _claimRunStart = runStart;
    return true;
  }

  /// past the shift end (104), from the last config read in [_stillFollowed]
  bool _pastShift = false;

  Future<bool> _stillFollowed(SharedPreferences p) async {
    Map<String, dynamic>? c;
    try {
      c = await api.get('/tracking/config');
    } catch (_) {
      c = null;
    }
    _pastShift = pastShiftEnd(c, p.getInt('shift_end_ms'), DateTime.now(), (ms) => p.setInt('shift_end_ms', ms));
    if (c == null) return true;
    await p.setBool('tracking_enabled', c['enabled'] == true);
    return c['enabled'] == true;
  }

  /// An approved permission / visit right now (asked from the server, else the last answer kept on the phone).
  Future<bool> _allowedOut(SharedPreferences p, DateTime runStart) async {
    DateTime? until;
    try {
      final t = await api.get('/outings/today');
      until = DateTime.tryParse('${(t['active'] as Map?)?['expected_return_at']}');
      await p.setString('outing_until', until?.toIso8601String() ?? '');
    } catch (_) {
      until = DateTime.tryParse(p.getString('outing_until') ?? '');
    }
    return outingCovers(until, runStart);
  }

  void _status(bool? outside) {
    final s = service;
    if (s is! AndroidServiceInstance) return;
    // the pinned notification says only that the shift is running (no time, no location) — the owner's wording
    s.setForegroundNotificationInfo(
      title: 'فاليو نيفو — الحضور شغال',
      content: 'انت في وقت العمل',
    );
  }
}
