import 'package:flutter/services.dart';

/// The Wi-Fi access point this phone is connected to (Android only): {bssid, ssid, rssi} or null. Android gives the
/// real address only with the precise location permission and the location turned on (else 02:00:00:00:00:00).
class ValunivoWifi {
  static const _channel = MethodChannel('valunivo/wifi');

  static Future<Map<String, dynamic>?> current() async {
    final r = await _channel.invokeMethod<Map<Object?, Object?>>('current');
    return r?.map((k, v) => MapEntry('$k', v));
  }
}
