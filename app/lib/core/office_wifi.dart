import 'package:flutter/foundation.dart';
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

/// How many access points a fresh scan heard (any network — only the count is sent, never the neighbours' names /
/// addresses): lets the server tell «the office is not heard» from «no scan» (Wi-Fi off / throttled).
Map<String, dynamic> scanSummary(List<WifiSighting> seen) {
  final fresh = seen.where((s) => s.ageSec <= maxScanAgeSec).toList();
  // + the age of the newest reading the phone had at all (how fresh the scan was) — a number, never a network
  final newest = seen.isEmpty ? null : seen.map((s) => s.ageSec).reduce((a, b) => a < b ? a : b);
  return {'fresh': fresh.length, if (newest != null) 'ageSec': newest};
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
  static Future<List<WifiSighting>> nearby({bool request = true}) async {
    if (!_android) return const [];
    try {
      final raw = await ValunivoWifi.scan(request: request) ?? const [];
      final out = <WifiSighting>[];
      for (final m in raw) {
        final b = norm(m['bssid'] as String?);
        final rssi = m['rssi'], age = m['ageSec'];
        if (b == null || rssi is! num) continue;
        out.add(WifiSighting(b, cleanSsid(m['ssid'] as String?), rssi.toInt(), age is num ? age.toInt() : 0));
      }
      out.sort((a, b) => b.rssi.compareTo(a.rssi));
      return out;
    } catch (_) {
      return const [];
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
