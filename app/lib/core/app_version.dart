import 'package:package_info_plus/package_info_plus.dart';

/// This build's version («1.0.256+256»), read once — sent with the shift follow-up's readings so the server can show
/// which version each phone runs (the devices list). null when the platform does not report it.
class AppVersion {
  AppVersion._();

  static String? _v;
  static bool _read = false;

  static Future<String?> get() async {
    if (_read) return _v;
    try {
      final info = await PackageInfo.fromPlatform();
      _v = info.buildNumber.isEmpty ? info.version : '${info.version}+${info.buildNumber}';
    } catch (_) {
      _v = null;
    }
    _read = true;
    return _v;
  }
}
