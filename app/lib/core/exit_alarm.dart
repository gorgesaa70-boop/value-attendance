import 'package:shared_preferences/shared_preferences.dart';

/// 2026-12-06 — ONE confirmed exit rings ONCE on this phone, whoever learns of it first: the phone's own tracker (background
/// service or in-app), the server's push (data-only, background isolate) or the in-app poll of the same notification.
///
/// The identity of an exit is its EPISODE on this phone: it opens at the first ring and closes only when the phone's own
/// evidence says it is back inside ([clear]), or at the start / end of the follow-up. So:
///  - repeated outside readings, overlapping fixes, the local ring + the server push of the same exit → one ring;
///  - a genuine new exit after a confirmed return → rings again (the return closed the episode) — no time-based cooldown;
///  - other alerts (permission requests, overdue returns, check-in calls) are never touched by this gate.
///
/// Kept in SharedPreferences (the background service, the push isolate and the app share it) under the key the
/// background service always used, plus the local day it was set (an episode never carries over to another day).
class ExitAlarm {
  ExitAlarm._();
  static const latchKey = 'bg_ringed_outside', dayKey = 'bg_ringed_day';

  static String day(DateTime t) =>
      '${t.year}-${t.month.toString().padLeft(2, '0')}-${t.day.toString().padLeft(2, '0')}';

  /// an exit of today already rang on this phone (an older app version wrote no day: counted as today's)
  static bool latched(SharedPreferences p, DateTime now) {
    if (p.getBool(latchKey) != true) return false;
    final d = p.getString(dayKey);
    return d == null || d == day(now);
  }

  // claims in this isolate run one after the other (two fixes / a push and a poll cannot both win)
  static Future<void> _chain = Future.value();

  /// true = this caller rings for the exit (and the episode is now open); false = it already rang. Re-reads what the
  /// other isolates wrote first.
  static Future<bool> claim(SharedPreferences p, DateTime now) {
    final run = _chain.then((_) async {
      try {
        await p.reload();
      } catch (_) {}
      if (latched(p, now)) return false;
      await p.setBool(latchKey, true);
      await p.setString(dayKey, day(now));
      return true;
    });
    _chain = run.then((_) {}, onError: (_) {});
    return run;
  }

  /// back inside (the phone's own evidence), or the follow-up starts / ends: the episode is over
  static Future<void> clear(SharedPreferences p) async {
    await p.remove(latchKey);
    await p.remove(dayKey);
  }
}
