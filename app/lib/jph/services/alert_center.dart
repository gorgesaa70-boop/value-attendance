import '../widgets/payment_code.dart';
import 'dart:async';
import '../pages/leads/lead_page.dart';
import '../pages/leads/tasks_page.dart';
import '../widgets/side_sheet.dart';
import 'package:audioplayers/audioplayers.dart';
import 'package:flutter/material.dart' hide Text;
import '../widgets/employee_devices.dart';
import 'package:shared_preferences/shared_preferences.dart';
import '../pages/notifications/notifications_page.dart';
import '../widgets/outing_dialogs.dart';
import '../widgets/notification_targets.dart';
import '../pages/attendance/attendance_report_page.dart';
import '../../core/web_push.dart';
import '../../core/bell.dart';
import 'api_service.dart';
import '../../core/api.dart';
import 'jph_bridge.dart';
import 'notification_service.dart';
import '../../core/push.dart';
import '../widgets/glass_dialog.dart';
import '../widgets/glass_ui.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';
import '../widgets/top_banner.dart';
import '../widgets/incoming_call.dart';
import '../../core/exit_alarm.dart';
import '../../core/ring_alert.dart';
import '../pages/leave_summary.dart';
import '../pages/advance_request_page.dart';
import '../pages/commissions/commissions_page.dart';
import '../pages/exclusive/exclusive_projects_page.dart' show SalesHubPage;
import '../pages/multi_company/kpi_page.dart';
import '../pages/cash/cashbox_hub_page.dart';
import '../pages/leads/leads_dashboard_page.dart';
import '../pages/wallet/wallet_lists.dart' show openWalletNotification;
import '../pages/custody/custody_assets_page.dart';
import '../pages/projects/projects_hub.dart' show ProjectsPage;

/// In-app notification center with an audible ring (no push service on the free plan):
/// polls the API while the app runs (Android keeps running in the background during a shift),
/// rings once per new actionable notification, shows it, opens the related request,
/// and stops ringing as soon as it is acknowledged (marked read).
class AlertCenter with WidgetsBindingObserver {
  AlertCenter._();
  static final AlertCenter instance = AlertCenter._();

  /// These open their dialog / call screen at once while the app is open. 2026-12-07 (owner): of them, only
  /// [RingAlert.rings] play the ring tone (the employee's own unauthorized exit; the approver's alerts) — the answer to
  /// the employee's request and their overdue-return reminder open quietly.
  /// 2026-12-07 (2): the employee's own departure (`unauthorized_exit_self`) is NOT here — its one ring belongs to the
  /// phone the server chose (the tracker's claim, or a push to that phone only); in the list it is a quiet banner, so a
  /// second phone of the account (or this one, reopened) never rings it again.
  static const _ringing = {
    'outing_awaiting', 'outing_extension_awaiting', 'outing_overdue', 'outing_overdue_watch',
    'outing_approved', 'outing_rejected', 'unauthorized_exit',
    // 2026-12-08: a manager rang this employee on purpose — the call screen with his message, on the open app too
    RingAlert.managerCall,
  };

  /// notification id → related record id (filled when the notifications list loads)
  static final Map<String, String> entityOf = {};

  /// A tapped local notification («type|entityId», or the type alone from older builds): open what it is about.
  /// Calls («Valunivo Call») have their own screen and are left to IncomingCall.
  void openPayload(String payload) {
    final parts = payload.split('|');
    final type = parts.first;
    if (type.isEmpty || RingAlert.callKind(type) != null) return;
    final id = parts.length > 1 && parts[1].isNotEmpty ? parts[1] : null;
    final c = _nav?.currentContext;
    if (c != null) openFor(c, type, id);
  }

  /// Tap on a notification in the list: open the related request when there is one to act on.
  Future<void> openRelated(BuildContext ctx, String notificationId, String type) =>
      openFor(ctx, type, entityOf[notificationId], fromList: true);

  /// the icon and colour of a notification's banner, by its kind
  static (IconData, Color) _look(String type) {
    if (type.startsWith('lead_')) return (Icons.leaderboard_rounded, Glass.blue);
    if (type.startsWith('task_')) return (Icons.task_alt_rounded, Ar.info.shade700);
    if (type.startsWith('request_')) return (Icons.beach_access_rounded, Ar.green.shade700);
    if (type.startsWith('advance_') || type.startsWith('cash') || type.startsWith('payout') || type.startsWith('finance') ||
        type.startsWith('payroll')) {
      return (Icons.account_balance_wallet_rounded, Ar.amber.shade700);
    }
    if (type.startsWith('commission_')) return (Icons.workspace_premium_rounded, Ar.amber.shade700);
    if (type.startsWith('wallet_')) return (Icons.savings_rounded, Ar.green.shade700);
    if (type.startsWith('exclusive_') || type.startsWith('sale_')) return (Icons.apartment_rounded, Ar.tan.shade700);
    if (type.contains('unauthorized') || type.contains('overdue')) return (Icons.warning_amber_rounded, Ar.red.shade600);
    if (type.startsWith('checkin') || type.startsWith('checkout') || type.startsWith('attendance')) {
      return (Icons.fingerprint_rounded, Ar.info.shade700);
    }
    return (Icons.notifications_active_rounded, Glass.blue);
  }

  /// Opens what a notification is about: a lead on the sales board, the leave requests, the financial requests, the
  /// commissions, the sales, the tasks … — else the notifications page. [fromList]: tapped in the notifications page
  /// itself (nothing to open → stay there).
  Future<void> openFor(BuildContext ctx, String type, String? id, {bool fromList = false}) async {
    final s = JphBridge.session;
    final uid = s.me?['code']?.toString() ?? '', name = s.name, role = s.me?['role_name_ar']?.toString() ?? '';
    Future<void> go(Widget page) => Navigator.of(ctx).push(MaterialPageRoute(builder: (_) => page));
    // المحفظة الداخلية: the debt or the shared bill the notification is about (never another screen)
    if (type.startsWith('wallet_')) return openWalletNotification(ctx, type, id);
    if (type.startsWith('request_')) return go(LeaveSummaryPage(uid: uid, name: name, role: role));
    if (type.startsWith('advance_') || type == 'finance_awaiting') return go(AdvanceRequestPage(uid: uid, name: name, role: role));
    if (type.startsWith('commission_')) return go(const CommissionsPage(requestsOnly: true));
    if (type.startsWith('exclusive_') || type == 'sale_awaiting') return go(const SalesHubPage());
    if (type == 'evaluation_published') return go(const KpiPage());
    if ((type.startsWith('cash') || type.startsWith('payout') || type == 'payroll_batch') && CashboxHubPage.canCash) {
      return go(CashboxHubPage(uid: uid, name: name, role: role));
    }
    if (type.startsWith('lead_') && id == null) return go(const LeadsDashboardPage());
    // 2026-12-21: kinds that used to fall through to the notifications page
    if (type == 'custody_assigned' && CustodyAssetsPage.visible) return go(const CustodyAssetsPage());
    if (type == 'brokerage_handover' || type == 'brokerage_sale') return go(const ProjectsPage());
    if (_myAttendanceRecord.contains(type)) return go(AttendanceReportPage(uid: uid, name: name, role: role));
    if (await _openSpecial(ctx, type, id)) return;
    if (!ctx.mounted) return;
    final me = JphBridge.myId;
    // an alert about one employee's day (exit without permission, back in the office, tracking stopped / weak GPS,
    // late back from a permission, not checked in / out): that employee's day, then his attendance report
    if (_employeeAlerts.contains(type) && id != null && id != me) return showEmployeeDaySheet(ctx, id, type);
    // my own attendance reminders / alerts: the home screen with the check-in / check-out button
    if (_myAttendance.contains(type) && (id == null || id == me)) {
      Navigator.of(ctx).popUntil((r) => r.isFirst);
      return;
    }
    if (type == 'attendance_corrected') return go(AttendanceReportPage(uid: uid, name: name, role: role));
    if (!fromList && ctx.mounted) {
      await go(NotificationsPage(uid: uid, name: name, role: role));
    }
  }

  static const _employeeAlerts = {
    'unauthorized_exit', 'back_in_office', 'tracking_stopped', 'tracking_weak_gps', 'tracking_phone_off',
    'outing_overdue_watch', 'not_checked_in', 'not_checked_out', 'offline_attendance',
  };
  /// about my own attendance record (an automatic check-out, a deduction for an exit without permission or its reversal)
  static const _myAttendanceRecord = {'auto_check_out', 'unauthorized_exit_deduction', 'unauthorized_exit_deduction_reversed'};
  static const _myAttendance = {
    'checkin_reminder', 'checkout_reminder', 'unauthorized_exit_self', 'tracking_stopped', 'tracking_weak_gps',
    'tracking_phone_off', 'not_checked_in', 'not_checked_out',
  };

  /// the leads / tasks / a new phone / a permission waiting for a decision — true when it handled the tap
  Future<bool> _openSpecial(BuildContext ctx, String type, String? id) async {
    // نظام الليدز: a lead's notification opens the lead, a task's opens the tasks
    if (type.startsWith('task_')) {
      await pushSide(ctx, const TasksPage());
      return true;
    }
    if ((type.startsWith('lead_') || type == 'valueaqar_lead') && id != null) {
      await openLead(ctx, id);
      return true;
    }
    // a new phone waiting for approval: its employee's phones, with approve / refuse
    if ((type == 'device_request' || type == 'partner_device_request') && id != null) {
      await showModalBottomSheet<void>(
        context: ctx,
        isScrollControlled: true,
        builder: (c) => SafeArea(
          child: Directionality(
            textDirection: TextDirection.rtl,
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: SingleChildScrollView(
                  child: EmployeeDevicesBox(employeeId: id, isDark: Theme.of(c).brightness == Brightness.dark,
                      basePath: type == 'partner_device_request' ? '/marketing-companies/$id' : null)),
            ),
          ),
        ),
      );
      return true;
    }
    // a permission / visit: decide it when it waits for me, else its details (approved, refused, late back …)
    if (id == null || !type.startsWith('outing_') || type == 'outing_overdue_watch') return false;
    final o = await ApiService.post({'action': 'outing_get', 'id': id});
    if (!ctx.mounted) return true;
    if (o['success'] != true) return false;
    final m = (o['outing'] as Map).cast<String, dynamic>();
    if (m['canDecide'] == true) {
      await showOutingDecision(ctx, m, (approve, comment) => ApiService.post({'action': 'outing_decide', 'id': id, 'approve': approve, 'comment': comment}));
    } else {
      await showOutingDetails(ctx, m);
    }
    return true;
  }

  GlobalKey<NavigatorState>? _nav;
  Timer? _timer;
  final AudioPlayer _player = AudioPlayer();
  final Set<String> _seen = {};
  bool _busy = false;
  bool _showing = false;
  bool _foreground = true;
  /// the newest notification there was when this app started watching (the server's own time — not the phone's
  /// clock); null = none yet. Anything up to it is history: never rung or shown again.
  DateTime? _floor;
  bool _primed = false;
  String? _who; // whose notifications: another sign-in starts again from its own first look

  /// how recent a notification must be, on the first look after the app starts, to be alerted
  static const freshWindow = Duration(minutes: 10);

  /// 2026-12-09 (owner: «لوحة التحكم بتعلق عند المالك والمدير العام»): which unread notifications to alert now, oldest
  /// first — never the unread history.
  ///
  /// Before, the first poll skipped the old ones but did not remember the ringing kinds (an employee's exit without
  /// permission …), so the next poll, 20 s later, opened a ringing dialog for EVERY old unread one, one after the other,
  /// over the dashboard (the owner had 243 unread). And the list holds only the newest 100 unread: each one read let an
  /// older one in, shown again as «new». The old ones stay in the notifications page, unread, as they are.
  ///
  /// [first]: the first look after start — only the last [freshWindow] (by [now]). After it: only what is newer than
  /// [floor], the newest one the first look saw (server time, so a wrong phone clock never hides a new alert).
  static List<Map<String, dynamic>> freshOf(List<Map<String, dynamic>> unread, Set<String> seen,
      {required bool first, DateTime? floor, required DateTime now}) {
    return unread.where((n) {
      if (seen.contains('${n['id']}')) return false;
      final at = DateTime.tryParse('${n['created_at']}');
      if (at == null) return false;
      if (first) return now.difference(at) <= freshWindow;
      return floor == null || at.isAfter(floor);
    }).toList().reversed.toList();
  }

  /// 2026-12-09 (owner): the follow-up alerts about the staff (an exit without permission, back in the office, tracking
  /// stopped / weak GPS, not checked in / out, late back from a permission). For the owner, the general manager and the
  /// admin officer they show at the top of the screen for a few seconds and go by themselves — never a dialog in the
  /// middle with «تمام» (a new exit / late return still sounds its tone once). The financial ones stay as they were.
  static const trackingTypes = {
    'unauthorized_exit', 'back_in_office', 'tracking_stopped', 'tracking_weak_gps', 'not_checked_in', 'not_checked_out',
    'outing_overdue_watch',
  };
  static const trackingBannerFor = Duration(seconds: 5);

  /// The first look after start: the follow-up alerts that came BEFORE the app was opened (unread, not shown yet,
  /// older than [freshWindow]) — told in one banner at the top instead of one dialog each.
  static List<Map<String, dynamic>> trackingHistoryOf(List<Map<String, dynamic>> unread, Set<String> seen, DateTime now) =>
      unread.where((n) {
        if (!trackingTypes.contains(n['type']) || seen.contains('${n['id']}')) return false;
        final at = DateTime.tryParse('${n['created_at']}');
        return at != null && now.difference(at) > freshWindow;
      }).toList();

  /// the newest `created_at` of a list (null for an empty one)
  static DateTime? newestOf(List<Map<String, dynamic>> list, [DateTime? than]) {
    var best = than;
    for (final n in list) {
      final at = DateTime.tryParse('${n['created_at']}');
      if (at != null && (best == null || at.isAfter(best))) best = at;
    }
    return best;
  }
  int _ticks = 0;
  /// quiet hours: asks the bell, not the database, until something comes
  static final bell = Bell();
  /// the unread list changed: a card that waits for something reads it again (instead of asking every few seconds)
  static final news = ValueNotifier<String>('');
  bool _wifiBusy = false;

  /// The phone joined the office Wi-Fi while the employee is out on a permission / visit: «تم العودة» by itself, and
  /// the check-in if he hasn't checked in today (the server checks the Wi-Fi and the location like a check-in). While
  /// the app is open; with it closed, the shift's background follow-up returns him once he is checked in.
  Future<void> wifiReturn() async {
    if (_wifiBusy || !_foreground || bell.asleep() || !JphBridge.session.signedIn) return;
    _wifiBusy = true;
    try {
      final r = await ApiService.post({'action': 'outing_wifi_return'});
      if (r['success'] != true || r['returned'] != true) return;
      final ctx = _nav?.currentContext;
      if (ctx != null && ctx.mounted) {
        ScaffoldMessenger.maybeOf(ctx)?.showSnackBar(SnackBar(content: Text('${r['message'] ?? ''}'), backgroundColor: Ar.green));
      }
    } catch (_) {
      // not on a permission, offline, refused by the location policy: try again next minute
    } finally {
      _wifiBusy = false;
    }
  }

  /// A popup error (e.g. a repeated request while another one is still waiting).
  Future<void> popupError(String title, String message) async {
    final ctx = _nav?.currentContext;
    if (ctx == null) return;
    await showDialog<void>(
      context: ctx,
      builder: (c) => Directionality(
        textDirection: TextDirection.rtl,
        child: GlassAlertDialog(
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(22)),
          icon: const Icon(Icons.error_outline_rounded, color: Ar.red, size: 46),
          title: Text(title, textAlign: TextAlign.center, style: const TextStyle(fontWeight: FontWeight.w800)),
          content: Text(message, textAlign: TextAlign.center, style: const TextStyle(fontSize: 16)),
          actions: [
            SizedBox(
              width: double.infinity,
              child: ElevatedButton(
                onPressed: () => Navigator.pop(c),
                style: ElevatedButton.styleFrom(backgroundColor: Ar.red, foregroundColor: Colors.white,
                    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14))),
                child: const Text('حاضر'),
              ),
            ),
          ],
        ),
      ),
    );
  }

  void start(GlobalKey<NavigatorState> nav) {
    _nav = nav;
    if (_timer != null) return;
    WidgetsBinding.instance.addObserver(this);
    _restoreSeen();
    _timer = Timer.periodic(const Duration(seconds: 20), (_) {
      poll(tick: true);
      if (++_ticks % 3 == 0) wifiReturn(); // every minute: back on the office Wi-Fi during a permission / visit
    });
    Push.onMessage = poll; // a phone push while the app is open → ring + dialog now
    // a tapped phone notification opens its own screen (the leave requests, the lead, the permission …)
    Push.onOpen = (type, id) {
      final c = nav.currentContext;
      if (c != null) openFor(c, type, id);
    };
    // a tapped web notification (browser / iPhone Home Screen app): the same
    WebPush.listenOpen((type, id) {
      final c = nav.currentContext;
      if (c != null) openFor(c, type, id);
    });
    Future.delayed(const Duration(milliseconds: 800), Push.flushPending);
    // «Valunivo Call»: rung while the app is open → its call screen now; rung before (opened the app / screen locked) → on start
    RingAlert.onCall = (kind) => IncomingCall.show(nav, kind);
    // the manager's call answered on its screen: it is read (never rung again by the next poll)
    IncomingCall.onAnswered = (id) async {
      try { await JphBridge.api.post('/notifications/$id/read', {}); } catch (_) {}
    };
    Future.delayed(const Duration(milliseconds: 600), () => IncomingCall.check(nav));
    RingAlert.silence(); // opened the app: nothing keeps ringing in the background
    Future.delayed(const Duration(seconds: 3), poll);
    // a payment waiting for my disbursement code (opened from its push, or waiting since before): its code now
    Future.delayed(const Duration(seconds: 2), () => PaymentCode.check(nav));
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _foreground = state == AppLifecycleState.resumed;
    if (_foreground) {
      // opened: the alerts ringing in the background stop now (2026-12-03 — they kept ringing after the request was answered)
      RingAlert.silence();
      stopRinging();
      // brought up by a ringing «Valunivo Call» (over the lock screen): its call screen
      final nav = _nav;
      if (nav != null) IncomingCall.check(nav);
      PaymentCode.resumed();
      if (nav != null) PaymentCode.check(nav);
      poll();
      wifiReturn();
    }
  }

  Future<void> _restoreSeen() async {
    try {
      final p = await SharedPreferences.getInstance();
      _seen.addAll(p.getStringList('rung_notification_ids') ?? const []);
    } catch (_) {}
  }

  Future<void> _remember(String id) async {
    _seen.add(id);
    try {
      final p = await SharedPreferences.getInstance();
      final list = _seen.toList();
      await p.setStringList('rung_notification_ids', list.length > 300 ? list.sublist(list.length - 300) : list);
    } catch (_) {}
  }

  /// [tick]: the 20-second timer — in the quiet hours it goes to the server only when the bell rang
  Future<void> poll({bool tick = false}) async {
    if (_busy || !JphBridge.session.signedIn) return;
    _busy = true;
    if (!tick) bell.wake(); // opened, or a push came: the open screens look too
    try {
      await _flushOffline();
      await Push.sync(JphBridge.api);
      if (JphBridge.myId != _who) bell.forget();
      if (tick && !await bell.shouldAsk()) return;
      final r = await JphBridge.api.get('/notifications', {'unread': '1', 'bell': '3'}); // 3: this app may watch the bell for 3 hours
      bell.learn(r['_offline'] == true ? null : r['bell']); // (a remembered answer's bell is an old one)
      final list = ((r['notifications'] as List?) ?? const []).whereType<Map>().map((m) => m.cast<String, dynamic>()).toList();
      news.value = '${list.length}|${list.isEmpty ? '' : list.first['id']}';
      // only what came after the app started (not the unread history): see [freshOf]
      if (JphBridge.myId != _who) {
        _who = JphBridge.myId;
        _primed = false;
        _floor = null;
      }
      final first = !_primed;
      final fresh = freshOf(list, _seen, first: first, floor: _floor, now: DateTime.now());
      // the follow-up alerts that came while the app was closed: one banner at the top (count + the latest), not a dialog each
      final missed = first ? trackingHistoryOf(list, _seen, DateTime.now()) : const <Map<String, dynamic>>[];
      if (!_primed) _floor = newestOf(list);
      _primed = true;
      if (missed.isNotEmpty && _foreground) {
        final latest = missed.first; // newest first
        _queueBanner(
          title: missed.length == 1 ? '${latest['title']}' : 'وصلك ${missed.length} تنبيه متابعة قبل ما تفتح',
          body: missed.length == 1 ? '${latest['body'] ?? ''}' : 'آخرهم: ${latest['title']} — اضغط تشوفهم',
          type: '${latest['type']}',
          duration: trackingBannerFor,
          onTap: (c) => missed.length == 1 ? openFor(c, '${latest['type']}', latest['entity_id']?.toString()) : _openList(c),
        );
      }
      for (final n in list) {
        if (!_ringing.contains(n['type'])) _seen.add('${n['id']}');
      }
      for (final n in fresh) {
        // «المتابعة مش شغالة على الموبايل ده»: rung by push on the one phone of the account that sends no location —
        // never shown on the phone that is open (that one is followed already)
        if (n['type'] == 'tracking_phone_off' || n['type'] == 'checkin_other_phone') continue;
        // a payment waits for my code: the code dialog itself (not a banner) — the notification never holds the code
        if (n['type'] == 'payout_otp' || n['type'] == 'payment_otp') {
          final nav = _nav;
          if (_foreground && nav != null) await PaymentCode.check(nav);
          continue;
        }
        final type = '${n['type']}';
        // a follow-up alert about the staff: at the top for a few seconds, gone by itself (no dialog, no «تمام»);
        // a new exit / late return sounds its tone once (app open) — in the background it stays the phone's notification
        if (trackingTypes.contains(type) && _foreground) {
          await _remember('${n['id']}');
          if (RingAlert.rings(type)) unawaited(_ring());
          _queueBanner(title: '${n['title']}', body: '${n['body'] ?? ''}', type: type, duration: trackingBannerFor,
              onTap: (c) => _readAndOpen(c, n));
          continue;
        }
        if (!_ringing.contains(type)) {
          // normal notification: the app's own banner at the top — swipe it away, or tap it to open what it's about
          if (_foreground) _queueBanner(title: '${n['title']}', body: '${n['body'] ?? ''}', type: type, onTap: (c) => _readAndOpen(c, n));
          continue;
        }
        await _remember('${n['id']}');
        await _alert(n);
      }
    } catch (_) {
      // offline / signed out: try again on the next tick
    } finally {
      _busy = false;
    }
  }

  Future<void> _readAndOpen(BuildContext c, Map<String, dynamic> n) async {
    try { await JphBridge.api.post('/notifications/${n['id']}/read', {}); } catch (_) {}
    if (c.mounted) await openFor(c, '${n['type']}', n['entity_id']?.toString());
  }

  Future<void> _openList(BuildContext c) async {
    final s = JphBridge.session;
    await Navigator.of(c).push(MaterialPageRoute(builder: (_) => NotificationsPage(
        uid: s.me?['code']?.toString() ?? '', name: s.name, role: s.me?['role_name_ar']?.toString() ?? '')));
  }

  /// the banners at the top, one after the other (several in one poll no longer replace each other at once)
  final List<({String title, String body, String type, Duration duration, Future<void> Function(BuildContext) onTap})> _banners = [];
  bool _bannerRunning = false;

  void _queueBanner({required String title, String body = '', required String type, Duration duration = const Duration(seconds: 6),
      required Future<void> Function(BuildContext) onTap}) {
    _banners.add((title: title, body: body, type: type, duration: duration, onTap: onTap));
    if (!_bannerRunning) unawaited(_runBanners());
  }

  Future<void> _runBanners() async {
    _bannerRunning = true;
    try {
      while (_banners.isNotEmpty) {
        final b = _banners.removeAt(0);
        final overlay = _nav?.currentState?.overlay;
        if (!_foreground || overlay == null || !overlay.mounted) continue;
        final look = _look(b.type);
        TopBanner.show(overlay, title: b.title, body: b.body, icon: look.$1, color: look.$2, duration: b.duration, onTap: () {
          final c = _nav?.currentContext;
          if (c != null && c.mounted) b.onTap(c);
        });
        await Future<void>.delayed(b.duration + const Duration(milliseconds: 500));
      }
    } finally {
      _bannerRunning = false;
    }
  }

  /// Send what was recorded with no internet; tell the user what went through or was refused.
  Future<void> _flushOffline() async {
    final r = await JphBridge.api.flushQueue();
    final held = ApiClient.lastHeld;
    final ctx = _nav?.currentContext;
    if (ctx == null || !ctx.mounted) return;
    if (held.isNotEmpty) {
      // attendance saved with no internet by an older version: never sent later — the person registers again now
      await showDialog<void>(
        context: ctx,
        builder: (d) => GlassAlertDialog(
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(24)),
          title: const Text('تسجيل حضور من غير نت مااتبعتش'),
          content: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
            const Text('الحضور والانصراف لازم يتسجلوا وإنت متصل بالنت. اللي اتسجل على الموبايل من غير نت مش بيتحسب — سجّل تاني دلوقتي.'),
            const SizedBox(height: 8),
            for (final h in held) Text('• ${h['label'] ?? 'تسجيل حضور'} — ${_heldTime(h['body'])}'),
          ]),
          actions: [TextButton(onPressed: () => Navigator.pop(d), child: const Text('تمام'))],
        ),
      );
      if (!ctx.mounted) return;
    }
    if (r.failed.isNotEmpty) {
      await showDialog<void>(
        context: ctx,
        builder: (d) => GlassAlertDialog(
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(24)),
          title: const Text('حاجات اتسجلت أوفلاين ومااتقبلتش'),
          content: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
            for (final f in r.failed) Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: Text('• ${f['label']}: ${f['error']}'),
            ),
          ]),
          actions: [TextButton(onPressed: () => Navigator.pop(d), child: const Text('تمام'))],
        ),
      );
    } else if (r.important > 0) {
      ScaffoldMessenger.maybeOf(ctx)?.showSnackBar(const SnackBar(
          content: Text('النت رجع ✅ — اتبعت كل اللي اتسجل وإنت أوفلاين'), backgroundColor: Ar.green));
    }
  }

  /// the time an attendance step was saved on the phone (its offlineAt), as HH:MM local, for the held-items dialog
  static String _heldTime(Object? body) {
    final v = body is Map ? body['offlineAt'] : null;
    final t = v is String ? DateTime.tryParse(v)?.toLocal() : null;
    if (t == null) return 'وقت غير معروف';
    String two(int x) => x.toString().padLeft(2, '0');
    return '${t.year}-${two(t.month)}-${two(t.day)} ${two(t.hour)}:${two(t.minute)}';
  }

  Future<void> _ring() async {
    final s = await NotificationService().getNotificationSettings();
    if (s['soundEnabled'] == false) return;
    try {
      await _player.stop();
      await _player.play(AssetSource(RingAlert.ringAsset)); // the ringing tone (ringing alerts only reach here)
    } catch (_) {}
  }

  Future<void> stopRinging() async {
    try { await _player.stop(); } catch (_) {}
  }

  Future<void> _alert(Map<String, dynamic> n) async {
    // 2026-12-06: an exit this phone already rang for (its own tracker or the push) sounds no second time (one exit,
    // one ring: exit_alarm.dart). Claimed only where THIS code sounds — never on a path that leaves it to the push.
    final call = RingAlert.callKind('${n['type']}');
    Future<bool> rungAlready() async {
      if (call != 'exit' || await ExitAlarm.claim(await SharedPreferences.getInstance(), DateTime.now())) return false;
      try { await JphBridge.api.post('/notifications/${n['id']}/read', {}); } catch (_) {}
      return true;
    }
    if (!_foreground) {
      if (Push.active) return; // the phone push already rang for this one
      if (await rungAlready()) return;
      // app in the background (Android shift service keeps it alive): system notification with sound
      await NotificationService().showCustomNotification(title: '${n['title']}', body: '${n['body'] ?? ''}', type: '${n['type']}');
      return;
    }
    // left the office with no permission, app open: the «Valunivo Call» screen («خرجت بدون إذن»)
    final nav = _nav;
    if (call != null && nav != null) {
      if (await rungAlready()) return;
      if (n['type'] == RingAlert.managerCall) {
        await RingAlert.rememberCall(await SharedPreferences.getInstance(),
            id: '${n['id']}', from: '${n['title'] ?? ''}', message: '${n['body'] ?? ''}');
      }
      await IncomingCall.show(nav, call);
      try { await JphBridge.api.post('/notifications/${n['id']}/read', {}); } catch (_) {}
      return;
    }
    if (RingAlert.rings('${n['type']}')) await _ring();
    final ctx = _nav?.currentContext;
    if (ctx == null || _showing) return;
    _showing = true;
    try {
      final type = '${n['type']}';
      if (type == 'outing_overdue') {
        await _overdue(ctx);
      } else if ((type == 'outing_awaiting' || type == 'outing_extension_awaiting') && n['entity_id'] != null) {
        final o = await ApiService.post({'action': 'outing_get', 'id': n['entity_id']});
        if (o['success'] == true && (o['outing'] as Map)['canDecide'] == true && ctx.mounted) {
          await showOutingDecision(ctx, (o['outing'] as Map).cast<String, dynamic>(),
              (approve, comment) => ApiService.post({'action': 'outing_decide', 'id': n['entity_id'], 'approve': approve, 'comment': comment}));
        }
      } else if (ctx.mounted) {
        await _showGeneric(ctx, n);
      }
    } finally {
      _showing = false;
      await stopRinging();
      // acknowledged → read (stops it from ringing again on any device)
      try { await JphBridge.api.post('/notifications/${n['id']}/read', {}); } catch (_) {}
    }
  }

  /// The return time passed: "I'm back" (checked against the office location) or ask for more time.
  Future<void> _overdue(BuildContext ctx) async {
    final t = await ApiService.post({'action': 'outing_today'});
    final active = (t['active'] as Map?)?.cast<String, dynamic>();
    final back = DateTime.tryParse('${active?['expected_return_at']}')?.toLocal();
    if (active == null || back == null || !ctx.mounted) return;
    final choice = await showOutingActions(ctx, kind: '${active['kind']}', expectedReturn: back, overdue: true);
    await stopRinging();
    if (!ctx.mounted || choice == null) return;
    if (choice == 'return') {
      final r = await ApiService.post({'action': 'outing_return'});
      if (ctx.mounted) {
        ScaffoldMessenger.maybeOf(ctx)?.showSnackBar(SnackBar(
            content: Text('${r['message'] ?? ''}'), backgroundColor: r['success'] == true ? Ar.green : Ar.red));
      }
    } else if (choice == 'extend' || choice == 'new') {
      if (choice == 'new') await ApiService.post({'action': 'outing_return'});
      final kind = choice == 'new' ? await showOutingKindPicker(ctx) : '${active['kind']}';
      if (kind == null || !ctx.mounted) return;
      final form = await showOutingForm(ctx, kind: kind, extension: choice == 'extend',
          currentReturn: choice == 'extend' ? (back.isAfter(DateTime.now()) ? back : DateTime.now()) : null);
      if (form == null || !ctx.mounted) return;
      final r = await ApiService.post({'action': 'outing_submit', 'kind': kind, ...form, if (choice == 'extend') 'parentId': active['id']});
      if (ctx.mounted) {
        ScaffoldMessenger.maybeOf(ctx)?.showSnackBar(SnackBar(
            content: Text('${r['message'] ?? ''}'), backgroundColor: r['success'] == true ? Ar.green : Ar.red));
      }
    }
  }

  Future<void> _showGeneric(BuildContext ctx, Map<String, dynamic> n) async {
    final dark = Theme.of(ctx).brightness == Brightness.dark;
    final warn = '${n['type']}'.contains('unauthorized') || '${n['type']}'.contains('overdue') || '${n['type']}'.contains('stopped');
    await showDialog<void>(
      context: ctx,
      builder: (d) => GlassDialogPanel(
        insetPadding: const EdgeInsets.all(16),
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            Icon(warn ? Icons.warning_amber_rounded : Icons.notifications_active_rounded, size: 52, color: warn ? Ar.amber : const Color(0xFFE2501F)),
            const SizedBox(height: 14),
            Text('${n['title']}', textAlign: TextAlign.center, style: TextStyle(fontSize: 19, fontWeight: FontWeight.bold, color: dark ? Colors.white : Colors.black)),
            if ('${n['body'] ?? ''}'.isNotEmpty) ...[
              const SizedBox(height: 8),
              Text('${n['body']}', textAlign: TextAlign.center, style: TextStyle(color: dark ? Colors.white70 : Ar.grey.shade700)),
            ],
            const SizedBox(height: 18),
            SizedBox(height: 50, child: ElevatedButton(
              style: ElevatedButton.styleFrom(backgroundColor: const Color(0xFFE2501F), shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16))),
              onPressed: () {
                Navigator.pop(d);
                final s = JphBridge.session;
                Navigator.of(ctx).push(MaterialPageRoute(builder: (_) => NotificationsPage(
                    uid: s.me?['code']?.toString() ?? '', name: s.name, role: s.me?['role_name_ar']?.toString() ?? '')));
              },
              child: const Text('فتح الإشعارات', style: TextStyle(color: Colors.white, fontWeight: FontWeight.w600)),
            )),
            const SizedBox(height: 8),
            SizedBox(height: 46, child: OutlinedButton(
              style: OutlinedButton.styleFrom(shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16))),
              onPressed: () => Navigator.pop(d),
              child: const Text('تمام'),
            )),
          ]),
        ),
      ),
    );
  }
}
