import 'package:shared_preferences/shared_preferences.dart';

import 'ring_alert.dart';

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

/// 2026-12-07 (2) — ONE DEPARTURE, ONE RING FOR THE EMPLOYEE, HOWEVER MANY PHONES: the departure is the employee's and
/// the server owns it. A phone that confirms a departure does not ring at once: it asks the server (its reading is sent
/// at once with `exitClaim: true`) and rings only when the answer says this phone rings — every other phone of the
/// account is told the departure already rang (it stays silent and keeps the episode open on itself, [ExitAlarm.claim]).
/// With no answer at all (no internet, the server unreachable) it rings by itself, as before: the alarm never depends on
/// the network. A server too old to answer claims is treated the same way (its phones always rang by themselves).
enum ClaimOutcome {
  /// this phone rings (the server's «yes», or no answer)
  ring,
  /// another phone (or an earlier reading) already rang this departure: silent, the episode kept open here
  alreadyRung,
  /// no ring: authorized, not confirmed on the server, not in a shift any more
  none,
}

/// What the phone does with the answer to its departure claim (pure — unit tested). [reply]: the server's answer
/// (`{'queued': true}` = not sent: no internet); [status]: the HTTP status of a refusal (0 = the network failed).
ClaimOutcome claimOutcome(Map<String, dynamic>? reply, {int? status}) {
  if (status != null) {
    // a refusal from the server itself (checked out 409, signed out 401, …): no ring; no answer / a server error: ring
    return status == 0 || status >= 500 ? ClaimOutcome.ring : ClaimOutcome.none;
  }
  if (reply == null || reply['queued'] == true) return ClaimOutcome.ring;
  if (reply['tracking'] == false) return ClaimOutcome.none;
  if (!reply.containsKey('exitReason')) return ClaimOutcome.ring; // a server that does not answer claims
  if (reply['exitRing'] == true) return ClaimOutcome.ring;
  return reply['exitReason'] == 'rung' ? ClaimOutcome.alreadyRung : ClaimOutcome.none;
}

/// where the trackers keep the last time this phone heard the office Wi-Fi (sent with a claim as «N seconds ago»: the
/// server then knows the phone came back even when that reading never reached it)
const wifiPresentAtKey = 'bg_wifi_present_at';

/// the claim's extra fields: [runStart] the first «absent» reading of the departure; the last office Wi-Fi heard
Map<String, dynamic> claimFields(SharedPreferences p, DateTime now, {DateTime? runStart}) {
  final presentMs = p.getInt(wifiPresentAtKey);
  final presentAgo = presentMs == null ? null : now.difference(DateTime.fromMillisecondsSinceEpoch(presentMs)).inSeconds;
  final runAgo = runStart == null ? null : now.difference(runStart).inSeconds;
  return {
    if (runAgo != null && runAgo >= 0 && runAgo <= 1200) 'exitRunStartAgoSec': runAgo,
    if (presentAgo != null && presentAgo >= 0 && presentAgo <= 86400) 'wifiPresentAgoSec': presentAgo,
  };
}

/// The answer to this phone's departure claim, acted on (both trackers): ring here ONCE ([ExitAlarm.claim] — not again if
/// this phone already rang it), or stay silent because another phone of the account already rang it (the episode is kept
/// open here too, so nothing rings it later on this phone). Returns true when this phone rang.
Future<bool> ringForClaim(SharedPreferences p, ClaimOutcome o, {DateTime? now}) async {
  if (o == ClaimOutcome.none) return false;
  if (!await ExitAlarm.claim(p, now ?? DateTime.now())) return false;
  if (o == ClaimOutcome.alreadyRung) return false;
  try {
    await RingAlert.init();
    await RingAlert.show(id: RingAlert.callExit, title: 'إنت برّه نطاق المكتب ⚠️',
        body: 'ارجع المكتب، أو اطلب إذن / معاينة من التطبيق.', payload: 'unauthorized_exit_self');
  } catch (_) {}
  return true;
}
