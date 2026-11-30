import 'package:flutter/foundation.dart';
import 'package:valunivo_wifi/valunivo_wifi.dart';

/// The Wi-Fi this phone is connected to (Android): the access point's address (BSSID) and the network name. Null on
/// web / desktop / iPhone, without the location permission, or when not on Wi-Fi. Used NEXT TO the GPS: connected to an
/// access point registered for an office (company page → office → «واي فاي المكتب») = in that office.
class OfficeWifi {
  OfficeWifi._();

  static String? _norm(String? v) {
    if (v == null) return null;
    final s = v.trim().toLowerCase().replaceAll('-', ':');
    if (!RegExp(r'^([0-9a-f]{2}:){5}[0-9a-f]{2}$').hasMatch(s)) return null;
    if (s == '02:00:00:00:00:00' || s == '00:00:00:00:00:00') return null; // «no permission» placeholder
    return s;
  }

  static Future<({String bssid, String? ssid})?> current() async {
    if (kIsWeb || defaultTargetPlatform != TargetPlatform.android) return null;
    try {
      final info = await ValunivoWifi.current();
      final bssid = _norm(info?['bssid'] as String?);
      if (bssid == null) return null;
      final ssid = (info?['ssid'] as String?)?.replaceAll('"', '').trim();
      return (bssid: bssid, ssid: ssid == null || ssid.isEmpty || ssid == '<unknown ssid>' ? null : ssid);
    } catch (_) {
      return null;
    }
  }

  /// connected to one of these offices' access points (offices as /tracking/config gives them: `wifi` = [bssid])
  static bool onOffice(String? bssid, List<Map<String, dynamic>> offices) {
    final b = _norm(bssid);
    if (b == null) return false;
    return offices.any((o) => ((o['wifi'] as List?) ?? const []).map((x) => '$x'.toLowerCase()).contains(b));
  }
}
