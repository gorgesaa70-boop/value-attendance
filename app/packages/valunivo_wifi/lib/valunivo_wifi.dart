import 'package:flutter/services.dart';

/// The office Wi-Fi next to the location (Android only). Android gives the real addresses only with the precise
/// location permission and the location turned on (else 02:00:00:00:00:00 / an empty scan).
class ValunivoWifi {
  static const _channel = MethodChannel('valunivo/wifi');

  /// The access point this phone is connected to: {bssid, ssid, rssi} or null.
  static Future<Map<String, dynamic>?> current() async {
    final r = await _channel.invokeMethod<Map<Object?, Object?>>('current');
    return r?.map((k, v) => MapEntry('$k', v));
  }

  /// The access points the phone hears around it: [{bssid, ssid, rssi, ageSec}], or null when Android refuses.
  /// [request] asks Android for a new scan first (throttled by Android; the latest system results come back anyway).
  static Future<List<Map<String, dynamic>>?> scan({bool request = false}) async {
    final r = await _channel.invokeMethod<List<Object?>>('scan', {'request': request});
    return r?.whereType<Map<Object?, Object?>>().map((m) => m.map((k, v) => MapEntry('$k', v))).toList();
  }

  /// The Wi-Fi radio: {enabled, scanAlways} (scanning allowed with Wi-Fi off), or null without Wi-Fi hardware.
  static Future<Map<String, dynamic>?> wifiState() async {
    final r = await _channel.invokeMethod<Map<Object?, Object?>>('wifiState');
    return r?.map((k, v) => MapEntry('$k', v));
  }

  /// The latest SATELLITE-only fix {lat, lng, accuracyM, ageSec} (never the fused / network location), or null.
  static Future<Map<String, dynamic>?> gnss() async {
    final r = await _channel.invokeMethod<Map<Object?, Object?>>('gnss');
    return r?.map((k, v) => MapEntry('$k', v));
  }

  /// The phone maker, lower case (e.g. «xiaomi», «samsung»).
  static Future<String> manufacturer() async => (await _channel.invokeMethod<String>('manufacturer')) ?? '';

  /// Opens the maker's autostart / background page (else the app's settings page). true = a page opened.
  static Future<bool> openBackgroundSettings() async => (await _channel.invokeMethod<bool>('openBackgroundSettings')) ?? false;
}
