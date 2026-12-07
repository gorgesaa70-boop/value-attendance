import 'dart:async';
import 'dart:convert';
import 'package:flutter/foundation.dart';
import 'package:geolocator/geolocator.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'api.dart';
import 'app_version.dart';
import 'office_geofence.dart';
import 'exit_alarm.dart';
import 'office_wifi.dart';
import 'ring_alert.dart';
import 'shift_service.dart';

/// Value HR "متابعة أثناء الشيفت": while the employee is checked in, the app sends its position
/// every N minutes. On Android it runs as a foreground service (visible notification) so it keeps
/// going with the app in the background; on the web it only runs while the page is open.
/// It stops by itself at check-out (the server refuses pings outside the shift).
class ShiftTracker {
  ShiftTracker._();
  static final ShiftTracker instance = ShiftTracker._();

  ApiClient? _api;
  StreamSubscription<Position>? _sub;
  Timer? _timer;
  DateTime? _lastSent;
  int _intervalMin = 5;
  bool _background = false; // Android: the background service does the work (keeps going with the app closed)
  // checked in before the shift: the server refuses tracking until the shift starts; while the app is alive it re-checks
  // once the shift begins (with the app closed it starts at the next app start — Android gives no guaranteed wake-up)
  Timer? _startAt;
  bool get running => _sub != null || _timer != null || _background;

  // ---- leaving the office is detected on the phone itself (rings even with no internet)
  List<Map<String, dynamic>> _offices = [];
  double _marginM = 0;
  double _weakFixM = defaultWeakFixM;
  List<Map<String, dynamic>> _echoes = []; // 2026-12-06: the office's network echo points (/tracking/config networkEchoes)
  bool _sending = false; // 2026-12-06: one reading at a time (overlapping readings could ring twice)

  /// The approved permission / visit right now (kept on the phone so it also works offline).
  Future<bool> _allowedOut(DateTime runStart) async {
    try {
      final t = await _api?.get('/outings/today');
      final a = (t?['active'] as Map?);
      final until = DateTime.tryParse('${a?['expected_return_at']}');
      final p = await SharedPreferences.getInstance();
      await p.setString('outing_until', until?.toIso8601String() ?? '');
      return outingCovers(until, runStart);
    } catch (_) {
      final p = await SharedPreferences.getInstance();
      final until = DateTime.tryParse(p.getString('outing_until') ?? '');
      return outingCovers(until, runStart);
    }
  }

  /// true when the phone just rang for leaving the office (the server is told at once, not at the next interval).
  List<String> _recent = const [];
  ({double lat, double lng, DateTime at})? _trusted;
  bool _urgent = false;
  // 2026-12-07 (2): a departure confirmed by this reading is asked to the server before it rings (exit_alarm.dart)
  DateTime? _claimRunStart;
  bool _radioOff = false;
  ({String bssid, String? ssid})? _wifi;
  List<WifiSighting> _seen = const [];
  ScanStatus? _scanStatus;
  GnssFix? _gnss;

  Future<bool> _checkOffice(Position pos) async {
    // the server's rule (office_geofence.dart): the saved outline when there is one, else the circle; a weak reading
    // or one whose accuracy circle still touches the office + margin is never an exit
    // + the Confidence Engine: frozen network points and impossible jumps say nothing; an exit needs one strong
    // reading or two a minute apart
    final now = DateTime.now();
    final frozen = seenBefore(_recent, pos.latitude, pos.longitude);
    _recent = remember(_recent, pos.latitude, pos.longitude);
    // + the office Wi-Fi (connected, or heard in a scan): loud = in the office whatever the GPS says indoors; faint =
    // near it, so only a strong GPS reading is an exit; not heard = the GPS decides (a fake location never counts)
    // + 2026-12-06: a reading on the office's network echo point says nothing (pure: officeExitEvidence)
    final o = officeExitEvidence(pos.latitude, pos.longitude, pos.accuracy, _offices, marginM: _marginM, frozen: frozen,
        prev: _trusted, at: now, mocked: pos.isMocked, connected: _wifi?.bssid, seen: _seen, scan: _scanStatus,
        gnss: _gnss, echoes: _echoes);
    final ev = o.evidence;
    if (ev != Evidence.none) _trusted = (lat: pos.latitude, lng: pos.longitude, at: now);
    // 2026-12-07 — the employee's ring is decided Wi-Fi FIRST (office_wifi.dart wifiDepartureStep), as in the background
    // service; the run of «absent» readings is kept where the service keeps it, so the two never count it twice
    final p0 = await SharedPreferences.getInstance();
    final rr = ringReading(connected: _wifi?.bssid, seen: _seen, scan: _scanStatus, offices: _offices, gnss: _gnss,
        echoes: _echoes, gpsEvidence: ev, mocked: pos.isMocked, radioOff: _radioOff);
    final sinceMs = p0.getInt(wifiAbsentSinceKey);
    final step = wifiDepartureStep(rr.wifi, at: now, gpsOutside: rr.gpsOutside, breaksRun: rr.breaksRun,
        absentSince: sinceMs == null ? null : DateTime.fromMillisecondsSinceEpoch(sinceMs));
    if (step.absentSince == null) {
      await p0.remove(wifiAbsentSinceKey);
    } else {
      await p0.setInt(wifiAbsentSinceKey, step.absentSince!.millisecondsSinceEpoch);
    }
    if (rr.wifi == WifiRing.present) {
      // the office Wi-Fi is heard again: the return is confirmed, a new exit rings again (told to the server soon)
      await p0.setInt(wifiPresentAtKey, now.millisecondsSinceEpoch);
      if (ExitAlarm.latched(p0, now)) _urgent = true;
      await ExitAlarm.clear(p0);
      await RingAlert.endExitCall();
      return false;
    }
    if (step.confirmed == null) {
      if (rr.wifi == WifiRing.absent || ev == Evidence.outside) _urgent = true;
      return false;
    }
    if (ExitAlarm.latched(p0, now) || await _allowedOut(step.absentSince ?? now)) return false;
    // «تتبع أثناء العمل» / «حضور وانصراف» switched off since the shift started: no ring, stop
    // (asked at the moment of leaving; with no internet the phone rings on its last known settings)
    Map<String, dynamic>? cfg;
    try {
      cfg = await _api?.get('/tracking/config');
      if (cfg != null && cfg['enabled'] != true) {
        final p = await SharedPreferences.getInstance();
        await p.setBool('tracking_enabled', false);
        await stop();
        return false;
      }
    } catch (_) {
      cfg = null;
    }
    // 104: after the shift (automatic check-out) leaving is no violation — no ring; the server checks him out
    final p = await SharedPreferences.getInstance();
    if (pastShiftEnd(cfg, p.getInt('shift_end_ms'), DateTime.now(), (ms) => p.setInt('shift_end_ms', ms))) {
      _urgent = true; // tell the server now: his exit is his check-out
      return false;
    }
    // 2026-12-07 (2): not rung here yet — the server is asked first (one ring for the employee across all phones)
    _claimRunStart = step.absentSince ?? now;
    return true;
  }

  Future<void> _loadOffices(Map<String, dynamic>? cfg) async {
    final p = await SharedPreferences.getInstance();
    if (cfg != null && cfg['offices'] is List) {
      _offices = (cfg['offices'] as List).whereType<Map>().map((m) => m.cast<String, dynamic>()).toList();
      _marginM = ((cfg['awayMarginM'] ?? 0) as num).toDouble();
      _weakFixM = ((cfg['weakFixM'] ?? defaultWeakFixM) as num).toDouble();
      _echoes = echoesOf(cfg['networkEchoes']);
      await p.setString('offices_cache',
          jsonEncode({'offices': _offices, 'margin': _marginM, 'weakFixM': _weakFixM, 'networkEchoes': _echoes}));
    } else {
      final c = p.getString('offices_cache');
      if (c != null) {
        final j = jsonDecode(c) as Map<String, dynamic>;
        _offices = ((j['offices'] as List?) ?? const []).whereType<Map>().map((m) => m.cast<String, dynamic>()).toList();
        _marginM = ((j['margin'] ?? 0) as num).toDouble();
        _weakFixM = ((j['weakFixM'] ?? defaultWeakFixM) as num).toDouble();
        _echoes = echoesOf(j['networkEchoes']);
      }
    }
  }

  /// Starts if the company turned tracking on. Safe to call repeatedly.
  Future<void> start(ApiClient api, {required String notifTitle, required String notifText}) async {
    // 2026-12-02: the follow-up runs on the Android app only — a computer or a browser gives a location from the IP /
    // nearby networks (100–400 m) that was read as «left the office» (the server ignores it too)
    if (kIsWeb || defaultTargetPlatform != TargetPlatform.android) return;
    _api = api;
    // the background service may have stopped by itself (e.g. the phone killed it): start it again
    if (_background && !await ShiftService.running()) _background = false;
    if (running) return;
    try {
      Map<String, dynamic>? cfg;
      try {
        cfg = await api.get('/tracking/config');
      } catch (_) {
        cfg = null; // offline: use the last known settings
      }
      await _loadOffices(cfg);
      final p0 = await SharedPreferences.getInstance();
      if (cfg != null) await p0.setBool('tracking_enabled', cfg['enabled'] == true);
      if (cfg != null && cfg['enabled'] != true && cfg['reason'] == 'before_shift' && cfg['startsInMinutes'] is num) {
        _startAt?.cancel();
        final m = (cfg['startsInMinutes'] as num).toInt();
        _startAt = Timer(Duration(minutes: m, seconds: 30), () {
          _startAt = null;
          start(api, notifTitle: notifTitle, notifText: notifText);
        });
      }
      if ((cfg?['enabled'] ?? p0.getBool('tracking_enabled')) != true) return;
      _intervalMin = ((cfg?['intervalMinutes'] ?? 5) as num).toInt();
      if (!await Geolocator.isLocationServiceEnabled()) return;
      var p = await Geolocator.checkPermission();
      if (p == LocationPermission.denied) p = await Geolocator.requestPermission();
      if (p == LocationPermission.denied || p == LocationPermission.deniedForever) return;

      if (!kIsWeb && defaultTargetPlatform == TargetPlatform.android) {
        // from check-in to check-out, even with the app closed / swiped away: its own background service
        if (await ShiftService.start(title: notifTitle, text: notifText, intervalMinutes: _intervalMin)) {
          _background = true;
          return;
        }
        // could not start it: follow while the app is alive (as before)
        final settings = AndroidSettings(
          accuracy: LocationAccuracy.high,
          distanceFilter: 0,
          intervalDuration: const Duration(minutes: 1), // office check every minute; server pings stay at the company interval
          foregroundNotificationConfig: ForegroundNotificationConfig(
            notificationTitle: notifTitle,
            notificationText: notifText,
            enableWakeLock: true,
            setOngoing: true,
          ),
        );
        _sub = Geolocator.getPositionStream(locationSettings: settings).listen(_send, onError: (_) {});
      } else {
        await _tick();
        _timer = Timer.periodic(Duration(minutes: _intervalMin), (_) => _tick());
      }
    } catch (_) {
      // tracking is best-effort; attendance itself never depends on it
    }
  }

  Future<void> _tick() async {
    try {
      final pos = await Geolocator.getCurrentPosition(
          locationSettings: const LocationSettings(accuracy: LocationAccuracy.high, timeLimit: Duration(seconds: 25)));
      await _send(pos);
    } catch (_) {}
  }

  Future<void> _send(Position pos) async {
    if (_sending) return;
    _sending = true;
    try {
      await _sendOne(pos);
    } finally {
      _sending = false;
    }
  }

  Future<void> _sendOne(Position pos) async {
    _wifi = await OfficeWifi.current();
    final scan = await OfficeWifi.scan();
    _seen = scan.seen;
    _scanStatus = scan.status;
    _radioOff = scan.radioOff;
    // 2026-12-05: only a GPS-provider fix can contradict the office Wi-Fi (the fused one indoors comes from the Wi-Fi)
    _gnss = await OfficeWifi.gnss();
    _claimRunStart = null;
    final claiming = await _checkOffice(pos); // a departure confirmed now: asked to the server at once
    if (!running) return; // switched off for this employee: stopped, nothing sent
    final now = DateTime.now();
    // a departure the phone just saw goes to the server right away (it alerts the managers), not at the next interval
    final soon = _urgent && (_lastSent == null || now.difference(_lastSent!) >= const Duration(seconds: 50));
    _urgent = false;
    if (!claiming && !soon && _lastSent != null && now.difference(_lastSent!) < Duration(minutes: _intervalMin) - const Duration(seconds: 20)) return;
    _lastSent = now;
    try {
      // send anything recorded offline first (e.g. the check-in) so the order is kept
      await _api?.flushQueue();
      final ver = await AppVersion.get();
      // no internet: the point is kept with its time and sent later (offline tracking)
      final p = await SharedPreferences.getInstance();
      final r = await _api?.postOrQueue('/tracking/ping',
          {'lat': pos.latitude, 'lng': pos.longitude, 'accuracyM': pos.accuracy, 'exitClaim': claiming,
            if (claiming) ...claimFields(p, DateTime.now(), runStart: _claimRunStart), if (pos.isMocked) 'mocked': true,
            'platform': 'android', if (ver != null) 'app': ver,
            if (_wifi != null) 'wifiBssid': _wifi!.bssid,
            if (OfficeWifi.officeSightings(_seen, _offices).isNotEmpty)
              'wifiSeen': [for (final s in OfficeWifi.officeSightings(_seen, _offices)) s.toJson()],
            'wifiScan': scanSummary(_seen, status: _scanStatus, radioOff: _radioOff), if (_gnss != null) 'gnss': _gnss!.toJson()}, label: 'موقع');
      if (claiming) await _afterClaim(p, claimOutcome(r));
      // following was turned off for this employee (or the company): stop
      if (r != null && r['tracking'] == false) {
        final p = await SharedPreferences.getInstance();
        await p.setBool('tracking_enabled', false);
        await stop();
      }
    } on ApiException catch (e) {
      // 409 = not in a shift any more (checked out) → stop
      if (e.status == 409 && ApiClient.pending.value == 0) await stop();
      if (claiming) await _afterClaim(await SharedPreferences.getInstance(), claimOutcome(null, status: e.status));
    } catch (_) {
      if (claiming) await _afterClaim(await SharedPreferences.getInstance(), ClaimOutcome.ring);
    }
  }

  /// the answer to this phone's departure claim: ring here once, or stay silent (another phone already rang it)
  Future<void> _afterClaim(SharedPreferences p, ClaimOutcome o) => ringForClaim(p, o);


  Future<void> stop() async {
    _startAt?.cancel();
    _startAt = null;
    if (_background || ShiftService.supported) await ShiftService.stop();
    _background = false;
    await _sub?.cancel();
    _sub = null;
    _timer?.cancel();
    _timer = null;
    _lastSent = null;
  }
}
