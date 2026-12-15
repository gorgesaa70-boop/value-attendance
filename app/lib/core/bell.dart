import 'package:http/http.dart' as http;

/// The notification bell (2026-12-15): in the quiet hours an open app asks the bell (a tiny Cloudflare address that
/// never touches the database) instead of asking the server for its notifications every 20 seconds, so the free database
/// sleeps until something really comes (api/src/lib/bell.ts). The server hands the bell out with the notifications, for
/// three hours at most; with no bell, or a bell that does not answer, the app asks the server exactly as before.
class Bell {
  Bell({Future<String?> Function(String url)? read}) : _read = read ?? _http;
  final Future<String?> Function(String url) _read;
  String? _url, _last;
  DateTime _until = DateTime(0), _awakeUntil = DateTime(0);

  /// after a ring (or coming back to the app) the server is asked as usual for this long: the screens' own timers catch
  /// up, and a notification whose change was still being saved when the bell rang is not missed
  static const awakeFor = Duration(minutes: 2);

  /// the repeating requests of the open screens wait: quiet hours, and nothing rang
  bool asleep([DateTime? now]) {
    final n = now ?? DateTime.now();
    return _url != null && n.isBefore(_until) && !n.isBefore(_awakeUntil);
  }

  void wake([DateTime? now]) => _awakeUntil = (now ?? DateTime.now()).add(awakeFor);

  /// another person signed in: his bell is not known yet
  void forget() {
    _url = _last = null;
  }

  /// the server's answer to GET /notifications
  void learn(Object? bell, [DateTime? now]) {
    final url = bell is Map ? bell['url'] : null, s = bell is Map ? bell['seconds'] : null;
    if (url is! String || s is! num) return forget();
    if (url != _url) _last = null;
    _url = url;
    _until = (now ?? DateTime.now()).add(Duration(seconds: s.toInt().clamp(0, 3 * 3600)));
  }

  /// whether this tick asks the server
  Future<bool> shouldAsk([DateTime? now]) async {
    if (!asleep(now)) return true;
    final v = await _read(_url!);
    if (v == null) return true; // the bell does not answer: as before
    final rang = v != '0' && v != _last;
    _last = v;
    if (rang) wake(now);
    return rang;
  }

  static Future<String?> _http(String url) async {
    try {
      final r = await http.get(Uri.parse(url)).timeout(const Duration(seconds: 8));
      return r.statusCode == 200 && RegExp(r'^\d{1,16}$').hasMatch(r.body) ? r.body : null;
    } catch (_) {
      return null;
    }
  }
}
