import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:geolocator/geolocator.dart';

import 'office_geofence.dart';
import 'office_wifi.dart';

/// The attendance location system (one pipeline, used by check-in and check-out):
///  1. fresh fix + high accuracy: a live GPS stream, never a cached / last-known position;
///  2. several readings, outliers dropped (a reading far from the others' median, or much weaker than the best);
///  3. stabilization: the latest readings must agree with each other before the place is judged;
///  4. geofence confidence: the WHOLE accuracy circle inside the office = verified, crossing the edge = uncertain
///     (the server's strict rule, api/src/lib/geo.ts strictPlace);
///  5. adaptive retry: while the accuracy is still improving the phone keeps listening (up to a limit);
///  7. mock / spoofing signals: the phone's mock flag, and readings that never move at all (a fake GPS app);
///  8. diagnostics: everything measured is kept for the «فحص الـ GPS» screen;
///  9. one Arabic message per state.
/// Server-side timestamp validation (6) and the refusal of offline / replayed punches (10) stay on the server: the
/// phone only sends the evidence (fix time, sample count, spread) and the server decides.

/// One GPS reading.
class FixSample {
  final double lat, lng, accuracyM;
  final DateTime at;
  final bool mocked;
  const FixSample(this.lat, this.lng, this.accuracyM, this.at, {this.mocked = false});

  factory FixSample.of(Position p) =>
      FixSample(p.latitude, p.longitude, p.accuracy, p.timestamp.toUtc(), mocked: p.isMocked);
}

/// The readings after filtering, and the one fix they agree on.
class FusedFix {
  final double lat, lng;

  /// the accuracy claimed for the fused point: the best reading's, never better than how much the readings disagree
  final double accuracyM;

  /// how far apart the kept readings are (m): the largest distance of a kept reading from the fused point
  final double spreadM;
  final int samples, dropped;
  final DateTime fixAt;
  final bool mocked;

  /// every reading identical to the last digit (a real GPS always jitters): a sign of a fake-location app
  final bool frozen;
  const FusedFix({required this.lat, required this.lng, required this.accuracyM, required this.spreadM, required this.samples,
      required this.dropped, required this.fixAt, required this.mocked, required this.frozen});
}

double _medianOf(List<double> v) {
  final s = [...v]..sort();
  final n = s.length;
  return n.isOdd ? s[n ~/ 2] : (s[n ~/ 2 - 1] + s[n ~/ 2]) / 2;
}

/// Filters the readings and fuses them (pure — unit tested). Null when nothing usable is left.
///  - a reading more than 3× weaker than the best one (and weaker than 30 m) is dropped;
///  - a reading farther from the median point than max(2 × its accuracy, 25 m) is an outlier and is dropped;
///  - the rest are averaged, each weighted by 1 / accuracy².
FusedFix? fuse(List<FixSample> all) {
  if (all.isEmpty) return null;
  final mocked = all.any((s) => s.mocked);
  final best = all.map((s) => s.accuracyM).reduce(math.min);
  var kept = all.where((s) => s.accuracyM <= math.max(best * 3, 30)).toList();
  final mLat = _medianOf(kept.map((s) => s.lat).toList()), mLng = _medianOf(kept.map((s) => s.lng).toList());
  final near = kept.where((s) => haversineM(s.lat, s.lng, mLat, mLng) <= math.max(2 * s.accuracyM, 25)).toList();
  if (near.isNotEmpty) kept = near;
  var wSum = 0.0, lat = 0.0, lng = 0.0;
  for (final s in kept) {
    final w = 1 / math.pow(math.max(s.accuracyM, 1), 2);
    wSum += w;
    lat += s.lat * w;
    lng += s.lng * w;
  }
  lat /= wSum;
  lng /= wSum;
  final spread = kept.map((s) => haversineM(s.lat, s.lng, lat, lng)).fold<double>(0, math.max);
  final bestKept = kept.map((s) => s.accuracyM).reduce(math.min);
  final frozen = all.length >= 4 &&
      all.every((s) => s.lat == all.first.lat && s.lng == all.first.lng && s.accuracyM == all.first.accuracyM);
  return FusedFix(
    lat: lat, lng: lng, accuracyM: math.max(bestKept, spread), spreadM: spread, samples: kept.length,
    dropped: all.length - kept.length, fixAt: kept.map((s) => s.at).reduce((a, b) => a.isAfter(b) ? a : b),
    mocked: mocked, frozen: frozen,
  );
}

/// Have the latest readings settled? The last [n] readings (after the outlier filter) lie within [maxSpreadM] of
/// each other's centre and the best of them is within [targetM].
bool isStable(List<FixSample> all, {required double targetM, int n = 3, double? maxSpreadM}) {
  if (all.length < n) return false;
  final last = fuse(all.sublist(all.length - n));
  if (last == null || last.samples < n) return false;
  final limit = maxSpreadM ?? math.max(8, targetM / 2);
  return last.spreadM <= limit && all.sublist(all.length - n).map((s) => s.accuracyM).reduce(math.min) <= targetM;
}

/// The state of the location check, each with its Arabic message.
enum FixState {
  gpsOff('GPS غير مفعل — شغّل الموقع (Location) من إعدادات الموبايل'),
  denied('التطبيق مش مسموحله يوصل للموقع — اسمحله من الإعدادات'),
  approximate('موقع تقريبي فقط — فعّل «الموقع الدقيق» (Precise location) للتطبيق'),
  improving('جاري تحسين الموقع…'),
  noFix('مش قادرين ناخد قراءة GPS — اطلع جنب شباك أو مكان مفتوح وجرّب تاني'),
  weak('دقة الموقع ضعيفة'),
  unstable('الموقع غير مستقر — استنى ثواني من غير ما تتحرك وجرّب تاني'),
  mocked('الموبايل بيقول إن الموقع جاي من برنامج تغيير موقع — اقفل البرنامج ده'),
  suspicious('القراءات ثابتة بشكل مش طبيعي — اقفل أي برنامج بيغيّر الموقع وجرّب تاني'),
  outside('الموقع خارج المكتب'),
  uncertain('مش متأكدين إنك جوه المكتب — قرّب من نص المكتب واستنى ثواني'),
  verified('تم التحقق ✅'),
  noOffice('تم أخذ الموقع ✅'),
  wifi('واي فاي المكتب ✅');

  final String message;
  const FixState(this.message);

  /// states that end the check with nothing sent (the phone itself can't give a reading worth sending)
  bool get blocking => this == gpsOff || this == denied || this == noFix;
}

/// The company's rules the phone checks against (from /attendance/today → locationPolicy).
class FixPolicy {
  final String mode; // monitor | enforce
  final double maxAccuracyM, boundaryToleranceM;
  final bool gpsRequired;
  final List<Map<String, dynamic>> offices;
  const FixPolicy({this.mode = 'monitor', this.maxAccuracyM = 50, this.boundaryToleranceM = 0, this.gpsRequired = true,
      this.offices = const []});

  factory FixPolicy.from(Object? raw) {
    final m = raw is Map ? raw.cast<String, dynamic>() : const <String, dynamic>{};
    double n(Object? v, double d) => v is num ? v.toDouble() : d;
    return FixPolicy(
      mode: m['mode'] == 'enforce' ? 'enforce' : 'monitor',
      maxAccuracyM: n(m['maxAccuracyM'], 50),
      boundaryToleranceM: n(m['boundaryToleranceM'], 0),
      gpsRequired: m['gpsRequired'] != false,
      offices: [for (final o in (m['offices'] as List? ?? const [])) if (o is Map) o.cast<String, dynamic>()],
    );
  }
}

/// The verdict on a fused fix (pure — unit tested): the same geometry as the server's strict rule.
({FixState state, double? distanceM, double? confidence}) judgeFix(FusedFix f, FixPolicy p, {required bool stable}) {
  if (f.mocked) return (state: FixState.mocked, distanceM: null, confidence: null);
  if (f.frozen) return (state: FixState.suspicious, distanceM: null, confidence: null);
  if (p.offices.isEmpty) return (state: FixState.noOffice, distanceM: null, confidence: null);
  final d = p.offices.map((o) => officeSignedDistanceM(f.lat, f.lng, o)).reduce(math.min);
  // confidence that the person is inside: how much of the accuracy circle is inside the office (1 = all of it)
  final conf = d >= f.accuracyM ? 0.0 : d <= -f.accuracyM ? 1.0 : ((f.accuracyM - d) / (2 * f.accuracyM)).clamp(0.0, 1.0);
  if (d > 0 && d >= f.accuracyM) return (state: FixState.outside, distanceM: d, confidence: 0);
  if (f.accuracyM > p.maxAccuracyM) return (state: FixState.weak, distanceM: d, confidence: conf);
  if (!stable) return (state: FixState.unstable, distanceM: d, confidence: conf);
  if (d <= 0 && f.accuracyM + d <= p.boundaryToleranceM) return (state: FixState.verified, distanceM: d, confidence: 1);
  return (state: FixState.uncertain, distanceM: d, confidence: conf);
}

/// Everything one check measured (the «فحص الـ GPS» screen shows it).
class FixReport {
  final FixState state;
  final FusedFix? fix;
  final List<FixSample> samples;
  final double? distanceM, confidence;
  final bool stable, precise;
  final Duration took;
  final int rounds;
  final FixPolicy policy;
  final DateTime finishedAt;

  /// the Wi-Fi access point the phone was connected to at the check (sent next to the location)
  final String? wifiBssid, wifiSsid;

  /// the office access points the phone heard in its scan at the check (sent next to the location; never the
  /// neighbours' networks) and what the office Wi-Fi says (2026-12-02)
  final List<WifiSighting> wifiSeen;
  final WifiPresence wifiPresence;

  /// 2026-12-05: what happened to the scan (status, how many fresh readings, the newest age — no network), and the
  /// phone's latest GPS-provider fix (the only location that can contradict the office Wi-Fi)
  final Map<String, dynamic>? wifiScan;
  final GnssFix? gnss;
  FixReport({this.wifiBssid, this.wifiSsid, this.wifiSeen = const [], this.wifiPresence = WifiPresence.absent, this.wifiScan, this.gnss, required this.state, required this.fix, required this.samples, required this.distanceM, required this.confidence,
      required this.stable, required this.precise, required this.took, required this.rounds, required this.policy})
      : finishedAt = DateTime.now().toUtc();

  /// the fields the server reads (api/src/modules/attendance-location.ts readingOf); locationSchema 3 = with the
  /// stability evidence
  Map<String, dynamic> body({DateTime? now}) {
    final f = fix;
    if (f == null) return {};
    // 2026-12-05: a report reused for the punch (after the selfie step) is older than when it was taken — the scan's
    // and the GPS-provider fix's ages grow with it, so a reading that went stale is never sent as fresh
    final late = math.max(0, (now ?? DateTime.now().toUtc()).difference(finishedAt).inSeconds);
    return {
      'lat': f.lat, 'lng': f.lng, 'accuracyM': double.parse(f.accuracyM.toStringAsFixed(1)),
      if (f.mocked) 'mocked': true,
      'fixAt': f.fixAt.toIso8601String(),
      'mockDetection': f.mocked ? 'mocked' : (defaultTargetPlatform == TargetPlatform.android && !kIsWeb ? 'clean' : 'unavailable'),
      'locationSchema': 3,
      'fixSamples': f.samples, 'fixSpreadM': double.parse(f.spreadM.toStringAsFixed(1)), 'fixStable': stable,
      if (!precise) 'approximate': true,
      if (f.frozen) 'fixFrozen': true,
      if (wifiBssid != null) 'wifiBssid': wifiBssid,
      if (wifiSeen.isNotEmpty) 'wifiSeen': [for (final s in wifiSeen) {...s.toJson(), 'ageSec': s.ageSec + late}],
      if (wifiScan != null) 'wifiScan': reagedScan(wifiScan!, late),
      if (gnss != null) 'gnss': {...gnss!.toJson(), 'ageSec': gnss!.ageSec + late},
    };
  }

  /// still good for a punch (the fix is recent enough to send)
  bool freshFor(Duration max) => fix != null && DateTime.now().toUtc().difference(fix!.fixAt) <= max;
}

/// Live acquisition.
class LocationFix {
  LocationFix._();

  /// the latest finished check (reused by the punch when recent: the dialog already measured it)
  static FixReport? last;

  /// the check in progress: state + readings so far (the dialog listens)
  static final progress = ValueNotifier<({FixState state, int samples, double? bestM})?>(null);

  /// Takes readings until they are stable and precise, or the time runs out. [minWait] / [maxWait]: adaptive — after
  /// [minWait] the phone keeps listening only while the accuracy is still improving, up to [maxWait].
  static Future<FixReport> acquire(FixPolicy policy,
      {Duration minWait = const Duration(seconds: 12), Duration maxWait = const Duration(seconds: 30)}) async {
    final started = DateTime.now();
    FixReport done(FixState s, {List<FixSample> samples = const [], bool precise = true, int rounds = 0}) {
      final r = FixReport(state: s, fix: null, samples: samples, distanceM: null, confidence: null, stable: false,
          precise: precise, took: DateTime.now().difference(started), rounds: rounds, policy: policy);
      progress.value = null;
      return last = r;
    }

    if (!await Geolocator.isLocationServiceEnabled()) return done(FixState.gpsOff);
    var perm = await Geolocator.checkPermission();
    if (perm == LocationPermission.denied) perm = await Geolocator.requestPermission();
    if (perm == LocationPermission.denied || perm == LocationPermission.deniedForever) return done(FixState.denied);
    var precise = true;
    if (!kIsWeb) {
      try {
        precise = await Geolocator.getLocationAccuracy() != LocationAccuracyStatus.reduced;
      } catch (_) {/* not reported on this platform */}
    }

    // 2026-12-02 (owner): the office Wi-Fi FIRST — heard loudly (or connected), it settles the punch at once instead of
    // waiting for the GPS to settle indoors. One quick fresh reading is still taken: the server needs a real, recent
    // location, and a fake or approximate one is never covered by the Wi-Fi (the server applies the same rule).
    if (precise) {
      final wifi0 = await OfficeWifi.current();
      final scan0 = await OfficeWifi.scan();
      final seen0 = OfficeWifi.officeSightings(scan0.seen, policy.offices);
      if (OfficeWifi.presence(wifi0?.bssid, seen0, policy.offices) == WifiPresence.strong) {
        progress.value = (state: FixState.improving, samples: 0, bestM: null);
        Position? p;
        try {
          p = await Geolocator.getCurrentPosition(
              locationSettings: const LocationSettings(accuracy: LocationAccuracy.high, timeLimit: Duration(seconds: 8)));
        } catch (_) {
          try {
            p = await Geolocator.getLastKnownPosition();
          } catch (_) {}
        }
        if (p != null) {
          final s0 = FixSample.of(p);
          if (DateTime.now().toUtc().difference(s0.at).inSeconds <= 60) {
            final fix = fuse([s0])!;
            final j = judgeFix(fix, policy, stable: true);
            // (a precise GPS-provider fix far from every office contradicts the Wi-Fi: it decides nothing then — the normal
            // check below. 2026-12-05: never the fused fix, which indoors is computed from this very Wi-Fi)
            final gnss0 = await OfficeWifi.gnss();
            final bad = j.state == FixState.mocked || j.state == FixState.suspicious || gnssContradictsWifi(gnss0, policy.offices);
            final r = FixReport(state: bad ? j.state : FixState.wifi, fix: fix, samples: [s0], distanceM: j.distanceM,
                confidence: bad ? j.confidence : 1, stable: true, precise: precise, took: DateTime.now().difference(started),
                rounds: 1, policy: policy, wifiBssid: wifi0?.bssid, wifiSsid: wifi0?.ssid, wifiSeen: seen0,
                wifiPresence: WifiPresence.strong, wifiScan: scanSummary(scan0.seen, status: scan0.status), gnss: gnss0);
            progress.value = null;
            return last = r;
          }
        }
        // no fresh reading in time: the normal GPS check below (the Wi-Fi still covers it at the end)
      }
    }

    final target = policy.maxAccuracyM;
    final samples = <FixSample>[];
    progress.value = (state: FixState.improving, samples: 0, bestM: null);
    final settings = defaultTargetPlatform == TargetPlatform.android && !kIsWeb
        ? AndroidSettings(accuracy: LocationAccuracy.best, distanceFilter: 0, intervalDuration: const Duration(seconds: 1))
        : const LocationSettings(accuracy: LocationAccuracy.best, distanceFilter: 0);
    final finished = Completer<void>();
    double? bestAt(int fromEnd) {
      if (samples.length <= fromEnd) return null;
      return samples.sublist(0, samples.length - fromEnd).map((s) => s.accuracyM).reduce(math.min);
    }

    late final StreamSubscription<Position> sub;
    var rounds = 1;
    sub = Geolocator.getPositionStream(locationSettings: settings).listen((p) {
      final s = FixSample.of(p);
      // a fix the phone had cached (older than 10 s) is not a fresh reading
      if (DateTime.now().toUtc().difference(s.at).inSeconds > 10) return;
      samples.add(s);
      final best = samples.map((x) => x.accuracyM).reduce(math.min);
      progress.value = (state: FixState.improving, samples: samples.length, bestM: best);
      if (s.mocked || isStable(samples, targetM: target)) {
        if (!finished.isCompleted) finished.complete();
      }
    }, onError: (_) {
      if (!finished.isCompleted) finished.complete();
    });

    // adaptive: wait the minimum, then keep going while the accuracy improves, up to the maximum
    await Future.any([finished.future, Future.delayed(minWait)]);
    while (!finished.isCompleted && DateTime.now().difference(started) < maxWait) {
      final before = bestAt(0);
      await Future.any([finished.future, Future.delayed(const Duration(seconds: 3))]);
      final after = bestAt(0);
      rounds++;
      final improving = before == null ? samples.isEmpty : (after != null && after < before - 1);
      final goodEnough = after != null && after <= target;
      if (!improving && goodEnough) break; // precise but not settling: judge what we have
      if (!improving && samples.length >= 3) break; // no longer getting better
    }
    await sub.cancel();

    if (samples.isEmpty) {
      // the stream gave nothing: one direct attempt before giving up
      try {
        final p = await Geolocator.getCurrentPosition(
            locationSettings: const LocationSettings(accuracy: LocationAccuracy.best, timeLimit: Duration(seconds: 10)));
        samples.add(FixSample.of(p));
      } catch (_) {
        return done(FixState.noFix, precise: precise, rounds: rounds);
      }
    }
    final fix = fuse(samples)!;
    final stable = samples.length >= 3 ? isStable(samples, targetM: math.max(target, fix.accuracyM)) : false;
    var j = judgeFix(fix, policy, stable: stable);
    // the office Wi-Fi — connected, or heard loudly in a fresh scan (2026-12-02, the shift follow-up's rule): it stands in
    // for a GPS fix that is weak / unsettled / on the edge / bounced outside indoors (the server applies the same rule)
    // — never for a fake or approximate location
    final wifi = await OfficeWifi.current();
    final scan = await OfficeWifi.scan();
    final seen = OfficeWifi.officeSightings(scan.seen, policy.offices);
    final presence = OfficeWifi.presence(wifi?.bssid, seen, policy.offices);
    final gnss = await OfficeWifi.gnss();
    if (presence == WifiPresence.strong && !gnssContradictsWifi(gnss, policy.offices) &&
        const [FixState.weak, FixState.unstable, FixState.uncertain, FixState.outside].contains(j.state)) {
      j = (state: FixState.wifi, distanceM: j.distanceM, confidence: 1);
    }
    // a reduced-accuracy (approximate) location can never prove presence
    if (!precise && j.state != FixState.mocked) j = (state: FixState.approximate, distanceM: j.distanceM, confidence: j.confidence);
    final r = FixReport(state: j.state, fix: fix, samples: samples, distanceM: j.distanceM, confidence: j.confidence,
        stable: stable, precise: precise, took: DateTime.now().difference(started), rounds: rounds, policy: policy,
        wifiBssid: wifi?.bssid, wifiSsid: wifi?.ssid, wifiSeen: seen, wifiPresence: presence,
        wifiScan: scanSummary(scan.seen, status: scan.status), gnss: gnss);
    progress.value = null;
    return last = r;
  }
}
