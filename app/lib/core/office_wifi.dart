import 'package:flutter/foundation.dart';
import 'package:geolocator/geolocator.dart';
import 'package:valunivo_wifi/valunivo_wifi.dart';

import 'office_geofence.dart';

/// One access point the phone heard in a Wi-Fi scan.
class WifiSighting {
  final String bssid;
  final String? ssid;
  final int rssi; // dBm: -40 very close … -90 barely heard
  final int ageSec; // how old Android's reading is
  const WifiSighting(this.bssid, this.ssid, this.rssi, this.ageSec);

  Map<String, dynamic> toJson() => {'bssid': bssid, 'rssi': rssi, 'ageSec': ageSec};
}

/// What the office Wi-Fi says about where the phone is (next to the GPS):
///  - strong: connected to an office access point, or hears one loudly (≥ [strongRssi]) = in the office;
///  - weak: hears an office access point faintly = near the office (not a proof of being in, but no exit on a
///    moderate GPS reading either);
///  - absent: hears none (or the office has no Wi-Fi registered) = the GPS decides, as before.
enum WifiPresence { strong, weak, absent }

/// a signal at least this loud = the phone is inside (a wall or two from the router); the server uses the same value
const int strongRssi = -75;

/// a scan older than this says nothing (Android's results can be minutes old with the screen off)
const int maxScanAgeSec = 180;

/// 2026-12-03 (the server's rule, lib/office-wifi.ts): a GPS fix this precise (m) and this far from every office (m,
/// beyond its accuracy) contradicts the Wi-Fi — an office access point that travels (a phone hotspot) was heard 1.9 km
/// away in production. The Wi-Fi does not count for that reading.
const double wifiConflictAccM = 50, wifiConflictFarM = 300;
bool gpsContradictsWifi(double lat, double lng, double? accuracyM, List<Map<String, dynamic>> offices) {
  if (accuracyM == null || !accuracyM.isFinite || accuracyM > wifiConflictAccM || offices.isEmpty) return false;
  final d = offices.map((o) => officeSignedDistanceM(lat, lng, o)).reduce((a, b) => a < b ? a : b);
  return d >= wifiConflictFarM + accuracyM;
}

/// 2026-12-05: the phone's latest GPS-provider fix (Android GPS_PROVIDER, mock fixes excluded), next to the fused location
/// it sends. Indoors the fused location is computed from the Wi-Fi around (production 12-05: the office routers are
/// placed 1.9 km away by it), so it can never contradict the office Wi-Fi — only a fresh, precise GPS-provider fix can
/// (the server applies the same rule). NOTE: GPS_PROVIDER does not prove a satellite origin (no satellite count is
/// read; some devices / assisted modes feed it): it is secondary evidence — enough to send a punch to review, never to
/// confirm one on its own.
class GnssFix {
  final double lat, lng, accuracyM;
  final int ageSec;
  const GnssFix(this.lat, this.lng, this.accuracyM, this.ageSec);
  Map<String, dynamic> toJson() => {'lat': lat, 'lng': lng, 'accuracyM': accuracyM, 'ageSec': ageSec};
}

/// a GPS-provider fix older than this says nothing about where the phone is now (the server uses the same value)
const int gnssMaxAgeSec = 60;

/// the office Wi-Fi is contradicted only by a fresh, precise GPS-provider fix far from every office (pure — unit tested)
bool gnssContradictsWifi(GnssFix? g, List<Map<String, dynamic>> offices) =>
    g != null && g.ageSec <= gnssMaxAgeSec && gpsContradictsWifi(g.lat, g.lng, g.accuracyM, offices);

/// What happened to the phone's Wi-Fi scan — kept apart, never turned into «outside»:
///  ok = a usable scan (whatever it heard) · stale = only old results (throttled / screen off) · failed = Android refused
///  · wifiOff = Wi-Fi off and scanning not allowed with it off · noPermission / locationOff = what Android needs for
///  scans · unavailable = not an Android phone.
enum ScanStatus {
  ok('ok'), stale('stale'), failed('failed'), wifiOff('wifi_off'), noPermission('no_permission'), locationOff('location_off'),
  unavailable('unavailable');

  final String wire;
  const ScanStatus(this.wire);
}

/// the status of one scan (pure — unit tested). [raw] null = Android gave no list.
ScanStatus scanStatusOf({required bool android, required bool locationPermitted, required bool locationOn,
    required bool? wifiOn, required bool scanAlways, required List<WifiSighting>? raw}) {
  if (!android) return ScanStatus.unavailable;
  if (!locationPermitted) return ScanStatus.noPermission;
  if (!locationOn) return ScanStatus.locationOff;
  if (wifiOn == false && !scanAlways) return ScanStatus.wifiOff;
  if (raw == null) return ScanStatus.failed;
  if (raw.isNotEmpty && raw.every((s) => s.ageSec > maxScanAgeSec)) return ScanStatus.stale;
  return ScanStatus.ok;
}

/// How many access points a fresh scan heard (any network — only the count is sent, never the neighbours' names /
/// addresses): lets the server tell «the office is not heard» from «no scan» (Wi-Fi off / throttled). + [status]
/// (2026-12-05): why there is no usable scan, when there is none.
Map<String, dynamic> scanSummary(List<WifiSighting> seen, {ScanStatus? status, bool radioOff = false}) {
  final fresh = seen.where((s) => s.ageSec <= maxScanAgeSec).toList();
  // + the age of the newest reading the phone had at all (how fresh the scan was) — a number, never a network
  final newest = seen.isEmpty ? null : seen.map((s) => s.ageSec).reduce((a, b) => a < b ? a : b);
  // + 2026-12-07: the scan was made with the Wi-Fi switched off («scanning always available») — never a departure proof
  return {if (status != null) 'status': status.wire, 'fresh': fresh.length, if (newest != null) 'ageSec': newest, if (radioOff) 'radioOff': true};
}

/// [scanSummary] [late] seconds later (a report reused after the selfie): its newest reading aged with it — once that is
/// past [maxScanAgeSec] nothing in it is fresh any more, so a usable scan becomes «stale» (pure — unit tested)
Map<String, dynamic> reagedScan(Map<String, dynamic> scan, int late) {
  final age = scan['ageSec'];
  if (late <= 0 || age is! int) return scan;
  final aged = age + late;
  return {
    ...scan, 'ageSec': aged,
    if (aged > maxScanAgeSec) 'fresh': 0,
    if (aged > maxScanAgeSec && scan['status'] == ScanStatus.ok.wire) 'status': ScanStatus.stale.wire,
  };
}

/// The Wi-Fi this phone is connected to / hears (Android): the access point's address (BSSID) and the network name.
/// Null / empty on web / desktop / iPhone, without the location permission, or with the location turned off. Used
/// NEXT TO the GPS: an access point registered for an office (company page → office → «واي فاي المكتب») = in that office.
class OfficeWifi {
  OfficeWifi._();

  static String? norm(String? v) {
    if (v == null) return null;
    final s = v.trim().toLowerCase().replaceAll('-', ':');
    if (!RegExp(r'^([0-9a-f]{2}:){5}[0-9a-f]{2}$').hasMatch(s)) return null;
    if (s == '02:00:00:00:00:00' || s == '00:00:00:00:00:00' || s == 'ff:ff:ff:ff:ff:ff') return null; // placeholders
    return s;
  }

  static bool get _android => !kIsWeb && defaultTargetPlatform == TargetPlatform.android;

  static Future<({String bssid, String? ssid})?> current() async {
    if (!_android) return null;
    try {
      final info = await ValunivoWifi.current();
      final bssid = norm(info?['bssid'] as String?);
      if (bssid == null) return null;
      return (bssid: bssid, ssid: cleanSsid(info?['ssid'] as String?));
    } catch (_) {
      return null;
    }
  }

  static String? cleanSsid(String? v) {
    final s = v?.replaceAll('"', '').trim();
    return s == null || s.isEmpty || s == '<unknown ssid>' ? null : s;
  }

  /// The access points around the phone, loudest first ([request]: ask Android for a fresh scan — throttled by it).
  static Future<List<WifiSighting>> nearby({bool request = true}) async => (await scan(request: request)).seen;

  /// The access points around the phone AND what happened to the scan (2026-12-05): a failed scan, Wi-Fi off, no
  /// permission or stale results are reported as such — never as «the office is not heard».
  static Future<({ScanStatus status, List<WifiSighting> seen, bool radioOff})> scan({bool request = true}) async {
    if (!_android) return (status: ScanStatus.unavailable, seen: const <WifiSighting>[], radioOff: false);
    List<WifiSighting>? out;
    try {
      final raw = await ValunivoWifi.scan(request: request);
      if (raw != null) {
        out = <WifiSighting>[];
        for (final m in raw) {
          final b = norm(m['bssid'] as String?);
          final rssi = m['rssi'], age = m['ageSec'];
          if (b == null || rssi is! num) continue;
          out.add(WifiSighting(b, cleanSsid(m['ssid'] as String?), rssi.toInt(), age is num ? age.toInt() : 0));
        }
        out.sort((a, b) => b.rssi.compareTo(a.rssi));
      }
    } catch (_) {
      out = null;
    }
    var permitted = true, locationOn = true, scanAlways = false;
    bool? wifiOn;
    try {
      final perm = await Geolocator.checkPermission();
      permitted = perm == LocationPermission.always || perm == LocationPermission.whileInUse;
      locationOn = await Geolocator.isLocationServiceEnabled();
    } catch (_) {}
    try {
      final w = await ValunivoWifi.wifiState();
      wifiOn = w?['enabled'] as bool?;
      scanAlways = w?['scanAlways'] == true;
    } catch (_) {}
    final status = scanStatusOf(android: true, locationPermitted: permitted, locationOn: locationOn, wifiOn: wifiOn,
        scanAlways: scanAlways, raw: out);
    return (status: status, seen: out ?? const <WifiSighting>[], radioOff: wifiOn == false);
  }

  /// The phone's latest GPS-provider fix (not proven satellite) while it is fresh enough to judge with, else null (Android only).
  static Future<GnssFix?> gnss() async {
    if (!_android) return null;
    try {
      final m = await ValunivoWifi.gnss();
      final lat = m?['lat'], lng = m?['lng'], acc = m?['accuracyM'], age = m?['ageSec'];
      if (lat is! num || lng is! num || acc is! num || age is! num || age > gnssMaxAgeSec) return null;
      return GnssFix(lat.toDouble(), lng.toDouble(), acc.toDouble(), age.toInt());
    } catch (_) {
      return null;
    }
  }

  /// every access point registered for the offices (offices as /tracking/config gives them: `wifi` = [bssid])
  static Set<String> officeAps(List<Map<String, dynamic>> offices) =>
      {for (final o in offices) for (final x in (o['wifi'] as List?) ?? const []) '$x'.toLowerCase()};

  /// connected to one of these offices' access points
  static bool onOffice(String? bssid, List<Map<String, dynamic>> offices) {
    final b = norm(bssid);
    return b != null && officeAps(offices).contains(b);
  }

  /// the office access points heard in a fresh scan (what is sent to the server — never the neighbours' networks)
  static List<WifiSighting> officeSightings(List<WifiSighting> seen, List<Map<String, dynamic>> offices) {
    final aps = officeAps(offices);
    if (aps.isEmpty) return const [];
    return seen.where((s) => s.ageSec <= maxScanAgeSec && aps.contains(s.bssid)).take(10).toList();
  }

  /// what the office Wi-Fi says (pure — unit tested)
  static WifiPresence presence(String? connected, List<WifiSighting> seen, List<Map<String, dynamic>> offices) {
    if (onOffice(connected, offices)) return WifiPresence.strong;
    final mine = officeSightings(seen, offices);
    if (mine.isEmpty) return WifiPresence.absent;
    return mine.any((s) => s.rssi >= strongRssi) ? WifiPresence.strong : WifiPresence.weak;
  }

  /// The GPS evidence corrected by the office Wi-Fi (pure — unit tested; the server applies the same rule):
  ///  - a fake location: the Wi-Fi never helps (it stays what the GPS check said);
  ///  - the office Wi-Fi heard loudly / connected: inside, whatever the GPS says indoors;
  ///  - heard faintly: an outside reading counts only when it is a strong one (precise and clearly far);
  ///  - not heard: the GPS decides.
  static Evidence withWifi(Evidence gps, WifiPresence wifi, {required bool mocked, required bool strongGpsOutside, bool gpsConflict = false}) {
    if (mocked || gpsConflict) return gps;
    if (wifi == WifiPresence.strong) return Evidence.inside;
    if (wifi == WifiPresence.weak && gps == Evidence.outside && !strongGpsOutside) return Evidence.none;
    return gps;
  }
}

// ------------------------------------------------------------------------------------------------ 2026-12-06
// The office's NETWORK ECHO (the server learns it: api/src/lib/office-wifi.ts officeEchoes): the remote point where the
// phones' Wi-Fi-derived location puts the office routers. A reading there — fused, or a GPS_PROVIDER fix fed by it — is
// the office's own Wi-Fi seen through a wrong database: it never rings «outside», unless a fresh, working scan did not
// hear the office at that reading.

/// the same radius as the server (ECHO_RADIUS_M)
const double echoRadiusM = 150;

/// is this point one of the office's echo points? (pure — unit tested)
bool atEcho(double lat, double lng, List<Map<String, dynamic>> echoes, {double radiusM = echoRadiusM}) => echoes.any((e) {
      final la = (e['lat'] as num?)?.toDouble(), lo = (e['lng'] as num?)?.toDouble();
      return la != null && lo != null && haversineM(lat, lng, la, lo) <= radiusM;
    });

/// the GPS-provider fix only when it is independent of the network location (not on an echo point)
GnssFix? independentGnss(GnssFix? g, List<Map<String, dynamic>> echoes) =>
    g == null || atEcho(g.lat, g.lng, echoes) ? null : g;

/// an «outside» reading on an echo point says nothing — unless the scan worked, fresh, and did not hear the office
Evidence echoGuard(Evidence ev, {required bool onEcho, required ScanStatus? scan, required WifiPresence presence}) =>
    ev == Evidence.outside && onEcho && !(scan == ScanStatus.ok && presence == WifiPresence.absent) ? Evidence.none : ev;

/// the echo points as /tracking/config gives them (`networkEchoes`) or as the offline cache keeps them
List<Map<String, dynamic>> echoesOf(Object? raw) => raw is List
    ? [for (final e in raw.whereType<Map>()) if (e['lat'] is num && e['lng'] is num) {'lat': e['lat'], 'lng': e['lng']}]
    : [];

/// The phone's office evidence for one reading — the same chain in the background service and the in-app tracker
/// (pure — unit tested): the GPS check (office_geofence.dart) → corrected by the office Wi-Fi (a GPS-provider fix
/// counts against the Wi-Fi only when it is independent of the network location) → the echo guard.
/// [strong] = a strong outside reading that may confirm an exit at once (never on an echo point).
({Evidence evidence, bool strong}) officeExitEvidence(double lat, double lng, double? accuracyM,
    List<Map<String, dynamic>> offices,
    {required double marginM, bool frozen = false, ({double lat, double lng, DateTime at})? prev, DateTime? at,
    required bool mocked, String? connected, List<WifiSighting> seen = const [], ScanStatus? scan, GnssFix? gnss,
    List<Map<String, dynamic>> echoes = const []}) {
  final strong0 = strongOutside(lat, lng, accuracyM, offices, marginM: marginM);
  final presence = OfficeWifi.presence(connected, seen, offices);
  var ev = OfficeWifi.withWifi(
      exitEvidence(lat, lng, accuracyM, offices, marginM: marginM, frozen: frozen, prev: prev, at: at),
      presence, mocked: mocked, strongGpsOutside: strong0,
      gpsConflict: gnssContradictsWifi(independentGnss(gnss, echoes), offices));
  if (!mocked) ev = echoGuard(ev, onEcho: atEcho(lat, lng, echoes), scan: scan, presence: presence);
  return (evidence: ev, strong: strong0 && ev == Evidence.outside);
}

// ------------------------------------------------------------------------------------------------ 2026-12-07
// THE EMPLOYEE'S RING (owner, 2026-12-07): the phone rings ONLY for an unauthorized departure, established Wi-Fi FIRST —
// the same rules as the server (api/src/lib/office-wifi.ts wifiRingSide / wifiFirstDeparture). Per reading:
//  • present     — connected to a registered office access point, or a fresh scan heard one (loud or faint);
//  • absent      — a fresh, SUCCESSFUL scan (status ok, it heard other networks) heard none of the registered ones;
//  • unavailable — a failed / stale / missing scan, Wi-Fi off, no permission, location off, no registered office access
//                  point at all: NEVER a disappearance.
// A fresh GPS-provider fix that contradicts the office Wi-Fi (a travelling access point, heard far from the office)
// makes the reading say nothing either way, and ends a run of «absent» readings (the office access point WAS heard).
// The departure is confirmed by two «absent» readings at least [wifiDepartureGap] apart with no «present» between them,
// or by one «absent» reading with the location outside (GPS supports, never decides alone).

enum WifiRing { present, absent, unavailable }

const Duration wifiDepartureGap = Duration(seconds: 60), wifiDepartureRunMax = Duration(minutes: 20);

/// the office Wi-Fi at one reading, for the ring (pure — unit tested). [conflict]: the office Wi-Fi was heard but a
/// fresh, independent GPS-provider fix far away contradicts it.
WifiRing wifiRingOf({String? connected, required List<WifiSighting> seen, required ScanStatus? scan,
    required List<Map<String, dynamic>> offices, bool conflict = false, bool radioOff = false}) {
  if (OfficeWifi.officeAps(offices).isEmpty || conflict) return WifiRing.unavailable;
  if (OfficeWifi.onOffice(connected, offices)) return WifiRing.present;
  if (scan != ScanStatus.ok) return WifiRing.unavailable;
  if (OfficeWifi.officeSightings(seen, offices).isNotEmpty) return WifiRing.present;
  // 2026-12-07 (2): a scan made with the Wi-Fi switched off («scanning always available») proves the office is heard,
  // never that it is gone — Wi-Fi off is no departure evidence
  if (radioOff) return WifiRing.unavailable;
  return seen.any((s) => s.ageSec <= maxScanAgeSec) ? WifiRing.absent : WifiRing.unavailable;
}

/// One reading through the departure rules (pure — unit tested). [absentSince]: the first «absent» reading of the
/// current run (null = none); [breaksRun]: the office access point was heard (present, or a contradicted reading).
/// Returns the run's new start and, when the departure is confirmed now, why ('wifi_absent_twice' / 'wifi_absent_gps').
({DateTime? absentSince, String? confirmed}) wifiDepartureStep(WifiRing w,
    {required DateTime at, DateTime? absentSince, required bool gpsOutside, bool breaksRun = false}) {
  if (w == WifiRing.present || breaksRun) return (absentSince: null, confirmed: null);
  if (w == WifiRing.unavailable) return (absentSince: absentSince, confirmed: null);
  final since = absentSince != null && !at.isBefore(absentSince) && at.difference(absentSince) <= wifiDepartureRunMax ? absentSince : null;
  if (gpsOutside) return (absentSince: since ?? at, confirmed: 'wifi_absent_gps');
  if (since != null && at.difference(since) >= wifiDepartureGap) return (absentSince: since, confirmed: 'wifi_absent_twice');
  return (absentSince: since ?? at, confirmed: null);
}

/// The phone's reading for the ring, from what the trackers already hold (pure — unit tested): the Wi-Fi side, whether
/// it ends a run, and whether the location supports a departure (outside, not a fake location — officeExitEvidence).
({WifiRing wifi, bool breaksRun, bool gpsOutside}) ringReading({String? connected, required List<WifiSighting> seen,
    required ScanStatus? scan, required List<Map<String, dynamic>> offices, GnssFix? gnss,
    List<Map<String, dynamic>> echoes = const [], required Evidence gpsEvidence, required bool mocked, bool radioOff = false}) {
  final heard = OfficeWifi.presence(connected, seen, offices) != WifiPresence.absent;
  final conflict = heard && gnssContradictsWifi(independentGnss(gnss, echoes), offices);
  final w = wifiRingOf(connected: connected, seen: seen, scan: scan, offices: offices, conflict: conflict, radioOff: radioOff);
  return (wifi: w, breaksRun: conflict, gpsOutside: !mocked && gpsEvidence == Evidence.outside);
}

/// An approved permission / visit covers the departure when its expected return is not before the run's first «absent»
/// reading (the same rule as the server's departureAuthorized): leaving on a permission never rings, even once it runs
/// late (the managers' overdue alert handles that, not the employee's ring).
bool outingCovers(DateTime? until, DateTime runStart) => until != null && !runStart.isAfter(until);

/// where the trackers keep the first «absent» reading of the current run (the background service and the app share it)
const wifiAbsentSinceKey = 'bg_wifi_absent_since';
