import 'dart:async';
import 'owner_overview.dart';
import '../exclusive/exclusive_projects_page.dart' show PendingSalesMoneyCard;
import '../../../core/web_push.dart';
import '../../../core/shift_tracker.dart';
import '../../services/jph_bridge.dart';
import 'dart:math' as math;
import 'dart:ui';
import 'package:flutter/material.dart' hide Text;
import 'package:provider/provider.dart';
import 'package:audioplayers/audioplayers.dart';
import 'package:shared_preferences/shared_preferences.dart';
import '../../services/app_controller.dart';
import '../../l10n/app_localizations.dart';
import '../../theme/app_colors.dart';
import '../../widgets/stat_cards.dart';
import '../../services/dashboard_api.dart';
import '../../services/dashboard_state.dart';
import '../../services/camera_service.dart';
import '../../services/notification_service.dart'; // ✅ إضافة الاستيراد
import '../attendance/attendance_report_page.dart';
import '../employees/employees_page.dart';
import '../selfie_preview_page.dart';
import '../../widgets/app_background.dart';
import '../../widgets/glass_bottom_nav.dart';
import '../profile/profile_page.dart';
import '../settings/settings_page.dart';
import '../id_card_page.dart';
import '../leave_request_page.dart';
import 'attendance_today_page.dart';
import 'break_alert_dialog.dart';
import 'break_page.dart';
import 'fingerprint_config.dart';
import 'top_tabs.dart';
import '../../services/alert_center.dart';
import '../../services/api_service.dart';
import '../../widgets/new_leads_box.dart';
import 'dash_mode.dart';
import '../notifications/notifications_page.dart';
import '../notifications/notification_settings.dart'; // ✅ إضافة صفحة إعدادات الإشعارات
import '../../widgets/outing_dialogs.dart';
import '../../widgets/performance_avatar.dart';
import '../../widgets/app_nav.dart';
import '../../widgets/payouts_widgets.dart';
import '../../widgets/glass_ui.dart';
import '../../widgets/location_gate.dart';
import '../../widgets/logo_orbit.dart';
import '../../widgets/windows_attendance_card.dart';
import '../../widgets/presence_box.dart';
import '../../../core/platform_info.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

class DashboardPage extends StatefulWidget {
  final String uid;
  final String name;
  final String role;
  final String photo;

  const DashboardPage({
    super.key,
    required this.uid,
    required this.name,
    required this.role,
    this.photo = "",
  });

  @override
  State<DashboardPage> createState() => _DashboardPageState();
}

class _DashboardPageState extends State<DashboardPage>
    with AutomaticKeepAliveClientMixin, WidgetsBindingObserver, SingleTickerProviderStateMixin {
  @override
  bool get wantKeepAlive => true;

  late CameraService _cameraService;
  late AudioPlayer _audioPlayer;
  bool _cameraInUse = false;
  DashMode mode = DashMode.check;
  DashboardState state = DashboardState.empty();
  Map<String, dynamic> sheetData = {};
  bool loading = true;
  bool _isRefreshing = false;
  int bottomIndex = 0;
  Timer? _updateTimer;
  /// ticks every second while checked in, so the work timer on the card runs live
  final ValueNotifier<int> _workTick = ValueNotifier(0);

  // ✅ متغيرات جديدة للكروت
  List<Map<String, dynamic>> _leaveRequests = [];
  List<Map<String, dynamic>> _loanRequests = [];
  List<Map<String, dynamic>> _attendanceByProject = [];
  // company / team totals for the admin home boxes (same look as the employee home)
  Map<String, dynamic> _overview = {};
  Map<String, dynamic> _todayStats = {
    'totalEmployees': 0,
    'presentCount': 0,
    'absentCount': 0,
  };

  // 🔥 متغيرات لحل مشكلة المؤقت
  DateTime? _localBreakStart;
  DateTime? _localWorkStart;

  // 🔥 متغيرات للمعالجة
  final Map<String, bool> _processingRequests = {};

  // أنيميشنات التحميل
  late AnimationController _loadingAnimationController;
  late Animation<double> _loadingFadeAnimation;
  late Animation<double> _loadingScaleAnimation;

  bool get onActiveBreak => state.onBreak && state.breakEndTime == "--:--";
  bool get _exempt => sheetData['attendanceExempt'] == true;

  // own permission / visit (the admin punches in like everyone unless "no attendance" is on)
  Map<String, dynamic>? _outingPending;
  Map<String, dynamic>? _outingActive;
  Future<void> _loadOuting() async {
    try {
      final r = await ApiService.post({'action': 'outing_today'});
      if (!mounted || r['success'] != true) return;
      setState(() {
        _outingPending = (r['pending'] as Map?)?.cast<String, dynamic>();
        _outingActive = (r['active'] as Map?)?.cast<String, dynamic>();
      });
    } catch (_) {}
  }

  Timer? _pendingTimer;

  @override
  void initState() {
    super.initState();
    AppNav.homeAlive++;
    AttendanceEvents.tick.addListener(_onAttendanceChanged);
    // web app (iPhone / browsers): notifications even when closed — asks once, after the home has shown
    Future.delayed(const Duration(seconds: 3), WebPush.ensure);
    _pendingTimer = Timer.periodic(const Duration(seconds: 30), (_) { if (mounted && !AlertCenter.bell.asleep()) _loadPendingOutings(); });
    _updateTimer = Timer.periodic(const Duration(seconds: 1), (_) {
      if (mounted && checkedIn && mode == DashMode.check) _workTick.value++;
    });
    WidgetsBinding.instance.addObserver(this);
    _cameraService = CameraService();
    _audioPlayer = AudioPlayer();

    WidgetsBinding.instance.addPostFrameCallback((_) async {
      final appController = Provider.of<AppController>(context, listen: false);
      if (appController.userPhoto != null) {
        setState(() {});
      }

      // ✅ إرسال التوكن عند فتح لوحة التحكم إذا لم يكن مرسلاً
      try {
        final notificationService = NotificationService();
        await notificationService.sendTokenIfNeeded(widget.uid);
      } catch (e) {
        print('⚠️ فشل إرسال التوكن في لوحة التحكم: $e');
      }
    });

    _loadingAnimationController = AnimationController(
      vsync: this,
      duration: const Duration(seconds: 2),
    )..repeat();

    _loadingFadeAnimation = Tween<double>(
      begin: 0.0,
      end: 1.0,
    ).animate(
      CurvedAnimation(
        parent: _loadingAnimationController,
        curve: const Interval(0.0, 0.6, curve: Curves.easeInOut),
      ),
    );

    _loadingScaleAnimation = Tween<double>(
      begin: 0.5,
      end: 1.0,
    ).animate(
      CurvedAnimation(
        parent: _loadingAnimationController,
        curve: const Interval(0.3, 0.9, curve: Curves.elasticOut),
      ),
    );

    _loadInitialData();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.paused ||
        state == AppLifecycleState.inactive ||
        state == AppLifecycleState.detached) {
      _forceCloseCamera();
      _audioPlayer.stop();
      _cacheTimerStates();
    }
  }

  // a return that checked in / an automatic return on the office Wi-Fi: today's card and the permission button
  void _onAttendanceChanged() {
    if (mounted) loadToday();
  }

  @override
  void dispose() {
    AttendanceEvents.tick.removeListener(_onAttendanceChanged);
    AppNav.homeAlive--;
    _pendingTimer?.cancel();
    _updateTimer?.cancel();
    _workTick.dispose();
    _forceCloseCamera();
    _audioPlayer.dispose();
    _loadingAnimationController.dispose();
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  // 🔥 دالة لحفظ حالة المؤقتات
  Future<void> _cacheTimerStates() async {
    try {
      final prefs = await SharedPreferences.getInstance();

      if (checkedIn && _localWorkStart != null) {
        await prefs.setInt(
          '${widget.uid}_work_start',
          _localWorkStart!.millisecondsSinceEpoch,
        );
      } else {
        await prefs.remove('${widget.uid}_work_start');
      }

      if (onActiveBreak && _localBreakStart != null) {
        await prefs.setInt(
          '${widget.uid}_break_start',
          _localBreakStart!.millisecondsSinceEpoch,
        );
      } else {
        await prefs.remove('${widget.uid}_break_start');
      }
    } catch (e) {
      print('❌ خطأ في حفظ حالة المؤقتات: $e');
    }
  }

  // 🔥 دالة لاستعادة حالة المؤقتات
  Future<void> _restoreTimerStates() async {
    try {
      final prefs = await SharedPreferences.getInstance();

      final workStartMillis = prefs.getInt('${widget.uid}_work_start');
      if (checkedIn && workStartMillis != null && _serverWorkStart == null) {
        _localWorkStart = DateTime.fromMillisecondsSinceEpoch(workStartMillis);
      }

      final breakStartMillis = prefs.getInt('${widget.uid}_break_start');
      if (onActiveBreak && breakStartMillis != null) {
        _localBreakStart = DateTime.fromMillisecondsSinceEpoch(breakStartMillis);
      }
    } catch (e) {
      print('❌ خطأ في استعادة حالة المؤقتات: $e');
    }
  }

  // 🔥 دالة لمسح وقت الاستراحة المحفوظ
  Future<void> _clearBreakStart() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.remove('${widget.uid}_break_start');
    } catch (e) {
      print('❌ خطأ في مسح وقت الاستراحة: $e');
    }
  }

  // 🔥 دالة لمسح وقت العمل المحفوظ
  Future<void> _clearWorkStart() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.remove('${widget.uid}_work_start');
    } catch (e) {
      print('❌ خطأ في مسح وقت العمل: $e');
    }
  }

  void onBottomTap(int index) => AppNav.go(context, index, current: 0, uid: widget.uid, name: widget.name, role: widget.role, photo: _photoUrl);

  Future<void> _loadInitialData() async {
    // today's own record and the company totals load side by side
    await Future.wait([loadToday(), _loadAdditionalData()]);
    _restoreTimerStates();
  }

  void _syncTracker() {
    if (checkedIn && !dayFinished) {
      ShiftTracker.instance.start(JphBridge.api,
          notifTitle: 'فاليو نيفو — الحضور شغال',
          notifText: 'انت في وقت العمل');
    } else {
      ShiftTracker.instance.stop();
    }
  }

  Future<void> loadToday() async {
    _loadOuting();
    try {
      _isRefreshing = true;
      if (mounted) setState(() {});

      final res = await DashboardApi.getDashboardData(widget.uid);
      if (!mounted) {
        _isRefreshing = false;
        return;
      }

      if (res["success"] == true) {
        setState(() {
          state = DashboardState.fromApi(res);
          sheetData = res;
          loading = false;
          _isRefreshing = false;
        });

        final photoUrl = (res["photo"] ?? "").toString().trim();
        if (photoUrl.isNotEmpty) {
          final appController = Provider.of<AppController>(context, listen: false);
          appController.saveUserPhoto(photoUrl);
        }

        if (dayFinished) {
          await _clearWorkStart();
          _localWorkStart = null;
        }

        if (breakFinished) {
          await _clearBreakStart();
          _localBreakStart = null;
        }

        _initializeLocalTimers();
        // location follow-up during the shift, for every role on this dashboard too (the server decides who is
        // followed: the company switch + the employee's «تتبع أثناء العمل» + «حضور وانصراف»)
        _syncTracker();
        _loadingAnimationController.stop();
      } else {
        setState(() {
          loading = false;
          _isRefreshing = false;
        });
        _loadingAnimationController.stop();
      }
    } catch (e) {
      if (mounted) {
        setState(() {
          loading = false;
          _isRefreshing = false;
        });
        _loadingAnimationController.stop();
      }
    }
  }

  // ✅ دالة جديدة لتحميل البيانات الإضافية
  // permission / visit requests waiting for me (HR or the direct manager)
  List<Map<String, dynamic>> _pendingOutings = [];
  Future<void> _loadPendingOutings() async {
    try {
      final r = await ApiService.post({'action': 'outings_awaiting'});
      if (!mounted || r['success'] != true) return;
      setState(() => _pendingOutings = ((r['outings'] as List?) ?? const [])
          .whereType<Map>().map((m) => m.cast<String, dynamic>()).where((o) => o['canDecide'] == true).toList());
    } catch (_) {}
  }

  Widget _buildPendingOutingsCard() {
    if (_pendingOutings.isEmpty) return const SizedBox.shrink();
    final isDark = Provider.of<AppController>(context).isDark;
    String hhmm(Object? iso) {
      final d = DateTime.tryParse('$iso')?.toLocal();
      return d == null ? '--:--' : '${d.hour.toString().padLeft(2, '0')}:${d.minute.toString().padLeft(2, '0')}';
    }
    return Padding(
      padding: const EdgeInsets.only(bottom: 16),
      child: Container(
        padding: const EdgeInsets.all(14),
        decoration: Glass.panel(isDark, r: 20),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Row(children: [
            const Icon(Icons.notifications_active_rounded, color: Ar.amber),
            const SizedBox(width: 8),
            Text('طلبات إذن / معاينة مستنية موافقتك (${_pendingOutings.length})',
                style: const TextStyle(fontSize: 16, fontWeight: FontWeight.bold)),
          ]),
          const SizedBox(height: 8),
          for (final o in _pendingOutings)
            ListTile(
              contentPadding: EdgeInsets.zero,
              leading: Icon(o['kind'] == 'visit' ? Icons.location_city_rounded : Icons.timelapse_rounded),
              title: Text('${o['employee_name'] ?? ''} — ${o['kind'] == 'visit' ? 'معاينة' : 'إذن ساعات'}${o['parent_id'] != null ? ' (تمديد)' : ''}'),
              subtitle: Text('من ${hhmm(o['starts_at'] ?? o['requested_at'])} لـ ${hhmm(o['expected_return_at'])} • ${o['reason'] ?? ''}',
                  maxLines: 2, overflow: TextOverflow.ellipsis),
              trailing: const Icon(Icons.chevron_left_rounded),
              onTap: () async {
                await showOutingDecision(context, o,
                    (approve, comment) => ApiService.post({'action': 'outing_decide', 'id': o['id'], 'approve': approve, 'comment': comment}));
                await _loadPendingOutings();
              },
            ),
        ]),
      ),
    );
  }

  /// Everything under the fingerprint card, all at once (they do not depend on each other) — the home shows up
  /// as soon as the slowest one answers instead of the sum of all of them.
  Future<void> _loadAdditionalData() async {
    _loadPendingOutings();
    Future<void> one(Future<Map<String, dynamic>> f, void Function(Map<String, dynamic>) use) async {
      try {
        final r = await f;
        if (r["success"] == true && mounted) setState(() => use(r));
      } catch (e) {
        print('❌ خطأ في تحميل البيانات الإضافية: $e');
      }
    }
    await Future.wait([
      one(DashboardApi.getLeaveRequests(widget.uid), (r) => _leaveRequests = List<Map<String, dynamic>>.from(r["requests"] ?? [])),
      one(DashboardApi.getLoanRequests(widget.uid), (r) => _loanRequests = List<Map<String, dynamic>>.from(r["requests"] ?? [])),
      // إجماليات اليوم والشهر (مربعات الصفحة الرئيسية)
      one(ApiService.post({'action': 'admin_overview'}), (r) => _overview = r),
      one(DashboardApi.getTodayStats(widget.uid), (r) => _todayStats = Map<String, dynamic>.from(r["stats"] ?? {})),
      one(DashboardApi.getAttendanceByProject(widget.uid),
          (r) => _attendanceByProject = List<Map<String, dynamic>>.from(r["projects"] ?? [])),
    ]);
  }


  /// The real check-in instant from the server (not the moment this page opened).
  DateTime? get _serverWorkStart => DateTime.tryParse('${sheetData['checkInAt'] ?? ''}')?.toLocal();

  void _initializeLocalTimers() {
    // مؤثر العمل
    if (checkedIn) {
      _localWorkStart = _serverWorkStart ?? _localWorkStart ?? DateTime.now();
    } else {
      _localWorkStart = null;
    }

    // مؤثر الاستراحة
    if (onActiveBreak && _localBreakStart == null) {
      _localBreakStart = DateTime.now();
    } else if (!state.onBreak) {
      _localBreakStart = null;
    }
  }

  bool get checkedIn =>
      state.checkInTime != "--:--" && state.checkOutTime == "--:--";

  bool get breakFinished =>
      state.breakStartTime != "--:--" && state.breakEndTime != "--:--";

  bool get dayFinished =>
      state.checkInTime != "--:--" && state.checkOutTime != "--:--";

  String get _photoUrl {
    final p1 = widget.photo.trim();
    if (p1.isNotEmpty) return p1;

    final p2 = (sheetData["photo"] ?? "").toString().trim();
    if (p2.isNotEmpty) return p2;

    return "";
  }

  String _getTodayLabel(BuildContext context) {
    final now = DateTime.now();
    final dayName = AppLocalizations.of(context, 'day_${now.weekday}');
    final dd = now.day.toString().padLeft(2, "0");
    final mm = now.month.toString().padLeft(2, "0");
    final yyyy = now.year.toString();
    return "${AppLocalizations.of(context, 'today')} $dayName $dd / $mm / $yyyy";
  }

  FingerUiConfig _getFingerConfig(BuildContext context) {
    final appController = Provider.of<AppController>(context, listen: false);
    final isDark = appController.isDark;

    Color getPrimaryColor() => isDark ? AppColors.primaryLight : AppColors.primary;
    Color getSecondaryColor() => isDark ? AppColors.secondaryLight : AppColors.secondary;
    Color getAccentColor() => isDark ? AppColors.accentLight : AppColors.accent;
    Color getErrorColor() => AppColors.error;

    // the fingerprint punches the signed-in person; the lists open from the "today" boxes
    if (_exempt && mode != DashMode.leave) {
      return const FingerUiConfig(
        title: 'ليس لديه حضور وانصراف',
        subtitle: 'الحساب ده مش محتاج بصمة',
        disabled: true,
        color: Ar.grey,
        iconBg: Ar.grey,
      );
    }
    switch (mode) {
      case DashMode.check:
        if (_outingActive != null) {
          return FingerUiConfig(
            title: 'تم العودة',
            subtitle: 'اضغط مطولاً لما ترجع المكتب',
            color: getSecondaryColor(),
            iconBg: getSecondaryColor(),
          );
        }
        if (dayFinished) {
          return FingerUiConfig(
            title: AppLocalizations.of(context, 'work_day_ended'),
            subtitle: "تم انتهاء يوم العمل",
            disabled: true,
            color: getPrimaryColor(),
            iconBg: getPrimaryColor(),
          );
        }
        if (checkedIn) {
          return FingerUiConfig(
            title: AppLocalizations.of(context, 'check_out'),
            subtitle: "تسجيل انتهاء العمل",
            color: getErrorColor(),
            iconBg: getErrorColor(),
          );
        }
        return FingerUiConfig(
          title: AppLocalizations.of(context, 'check_in'),
          subtitle: "تسجيل بداية العمل",
          color: getPrimaryColor(),
          iconBg: getPrimaryColor(),
        );

      case DashMode.breakTime:
        if (dayFinished) {
          return FingerUiConfig(
            title: AppLocalizations.of(context, 'work_day_ended'),
            subtitle: "تم انتهاء يوم العمل",
            disabled: true,
            color: getPrimaryColor(),
            iconBg: getPrimaryColor(),
          );
        }
        if (_outingActive != null) {
          return FingerUiConfig(
            title: 'تم العودة',
            subtitle: 'اضغط مطولاً لما ترجع المكتب',
            color: getSecondaryColor(),
            iconBg: getSecondaryColor(),
          );
        }
        return FingerUiConfig(
          title: 'إذن ساعات / معاينة',
          subtitle: _outingPending != null ? 'فيه طلب مستني الموافقة — تقدر تطلب غيره' : "اضغط مطولاً للاختيار",
          color: getAccentColor(),
          iconBg: getAccentColor(),
        );

      case DashMode.leave:
        return FingerUiConfig(
          title: AppLocalizations.of(context, 'leave_requests'),
          subtitle: "طلبات الإجازة",
          color: getPrimaryColor(),
          iconBg: getPrimaryColor(),
        );
    }
  }

  Map<String, dynamic> get _ovToday => ((_overview['today'] as Map?) ?? const {}).cast<String, dynamic>();
  Map<String, dynamic> get _ovMonth => ((_overview['month'] as Map?) ?? const {}).cast<String, dynamic>();
  String _n(Object? v) => v == null ? '--' : '$v';
  String _hm(Object? minutes) {
    final m = int.tryParse('${minutes ?? ''}');
    if (m == null) return '--:--';
    return '${(m ~/ 60).toString().padLeft(2, '0')}:${(m % 60).toString().padLeft(2, '0')}';
  }

  /// Same card as the employee home (his own check-in / permission / visit), for everyone; the company totals
  /// are in the boxes below. Leave tab keeps the month's leave totals.
  StatRightCardModel _getRightCard(BuildContext context) {
    final m = _ovMonth;
    switch (mode) {
      case DashMode.breakTime:
        final o = _outingActive ?? _outingPending;
        String hhmm(Object? iso) {
          final d = DateTime.tryParse('$iso')?.toLocal();
          return d == null ? '--:--' : '${d.hour.toString().padLeft(2, '0')}:${d.minute.toString().padLeft(2, '0')}';
        }
        return StatRightCardModel.outing(
          kind: o == null ? '--' : (o['kind'] == 'visit' ? 'معاينة' : 'إذن ساعات'),
          start: o == null ? '--:--' : hhmm(o['starts_at'] ?? o['requested_at']),
          expectedReturn: o == null ? '--:--' : hhmm(o['expected_return_at']),
          returnAt: _outingActive == null ? null : DateTime.tryParse('${_outingActive!['expected_return_at']}')?.toLocal(),
        );
      case DashMode.leave:
        return StatRightCardModel(
          line1Title: 'leave_days', line1Value: _n(m['leaveDays']), line1Icon: Icons.event_available_rounded,
          line2Title: 'without_pay', line2Value: _n(m['unpaidDays']), line2Icon: Icons.money_off_rounded,
          line3Title: 'sick_leave', line3Value: _n(m['sickDays']), line3Icon: Icons.medical_services_rounded,
        );
      case DashMode.check:
      default:
        return StatRightCardModel.check(
          checkTime: state.checkInTime,
          checkOutTime: state.checkOutTime,
          workTime: checkedIn ? _calcWorkTime() : ((sheetData['workTime'] ?? '--:--').toString()),
        );
    }
  }

  /// Same mini boxes as the employee home ("today" / "this month"), with totals.
  Widget _adminBoxes(List<List<String>> rows, {Map<String, VoidCallback> taps = const {}}) {
    final isDark = Provider.of<AppController>(context).isDark;
    Widget box(String title, String value) {
      final tap = taps[title];
      return InkWell(
        onTap: tap,
        borderRadius: BorderRadius.circular(12),
        child: Container(
          padding: const EdgeInsets.all(12),
          decoration: Glass.tile(isDark, r: 12),
          child: Column(children: [
            Text(value, style: TextStyle(fontSize: 18, fontWeight: FontWeight.bold, color: isDark ? Colors.white : Colors.black)),
            const SizedBox(height: 4),
            Text(title, textAlign: TextAlign.center, style: TextStyle(fontSize: 12, color: isDark ? Colors.white70 : Ar.grey.shade700)),
            if (tap != null) Icon(Icons.chevron_left_rounded, size: 16, color: isDark ? Colors.white54 : Ar.grey.shade600),
          ]),
        ),
      );
    }
    final out = <Widget>[];
    for (var i = 0; i < rows.length; i += 3) {
      final chunk = rows.sublist(i, math.min(i + 3, rows.length));
      if (out.isNotEmpty) out.add(const SizedBox(height: 10));
      out.add(Row(children: [
        for (var j = 0; j < chunk.length; j++) ...[
          if (j > 0) const SizedBox(width: 10),
          Expanded(child: box(chunk[j][0], chunk[j][1])),
        ],
      ]));
    }
    return Column(children: out);
  }

  String _calcWorkTime() {
    if (!checkedIn || _localWorkStart == null) {
      return "--:--:--";
    }

    final now = DateTime.now();
    final difference = now.difference(_localWorkStart!);
    final totalSeconds = difference.inSeconds;

    if (totalSeconds <= 0) return "00:00:01";

    final h = difference.inHours.toString().padLeft(2, "0");
    final m = (difference.inMinutes % 60).toString().padLeft(2, "0");
    final s = (difference.inSeconds % 60).toString().padLeft(2, "0");
    return "$h:$m:$s";
  }

  void setTab(DashMode m) => setState(() => mode = m);

  /// a swipe on the attendance box: the next / previous tab, the way the finger went (like the bar above)
  void _swipeTabs(DragEndDetails d) {
    final v = d.primaryVelocity ?? 0;
    if (v.abs() < 250) return;
    final rtl = Directionality.of(context) == TextDirection.rtl;
    const order = [DashMode.check, DashMode.breakTime, DashMode.leave];
    final i = order.indexOf(mode) + ((rtl ? v < 0 : v > 0) ? 1 : -1);
    if (i >= 0 && i < order.length) setTab(order[i]);
  }

  Future<void> onFingerSuccess() async {
    final currentContext = context;
    final config = _getFingerConfig(currentContext);

    if (_cameraInUse) return;

    if (mode == DashMode.leave) {
      await Navigator.push(
        currentContext,
        MaterialPageRoute(
          builder: (_) => LeaveRequestPage(
            uid: widget.uid,
            name: widget.name,
            role: widget.role,
          ),
        ),
      );
      return;
    }

    if (config.disabled) return;

    if (mode == DashMode.breakTime || (mode == DashMode.check && _outingActive != null)) {
      await _handleOuting();
      return;
    }

    if (mode == DashMode.check) {
      _cameraInUse = true;
      try {
        Map<String, dynamic> res;
        // the location check first (several readings, settled, judged against the office — LocationGate)
        if (!PlatformInfo.isWindows) {
          final gate = await LocationGate.run(currentContext);
          if (!gate.go || !mounted) return;
        }
        if (sheetData['selfieRequired'] == true) {
          final capture = await _cameraService.captureWithLocation(currentContext);
          if (!mounted) return;
          final approved = await Navigator.push(
            currentContext,
            MaterialPageRoute(fullscreenDialog: true, builder: (_) => SelfiePreviewPage(imageFile: capture.file)),
          );
          if (approved != true || !mounted) return;
          res = await DashboardApi.checkIn(widget.uid, widget.name, image: capture.base64, location: capture.location);
        } else {
          // selfie switch is off for this employee: fingerprint + location only, no camera
          final loc = await _cameraService.currentLocation();
          if (!mounted) return;
          res = await DashboardApi.checkIn(widget.uid, widget.name, image: '', location: loc);
        }
        if (!mounted) return;
        await Future.wait([loadToday(), _loadAdditionalData()]);
        if (!mounted) return;
        ScaffoldMessenger.of(currentContext).showSnackBar(SnackBar(
          content: Text(res["message"] ?? (res["success"] == true ? 'تم' : 'حصل خطأ')),
          backgroundColor: res["success"] == true ? Ar.green : Ar.red,
        ));
      } catch (e) {
        if (!mounted) return;
        ScaffoldMessenger.of(currentContext).showSnackBar(SnackBar(content: Text('$e'), backgroundColor: Ar.red));
      } finally {
        _cameraInUse = false;
      }
    }
  }

  Future<void> _handleOuting() async {
    if (_outingActive != null) {
      final r = await ApiService.post({'action': 'outing_return'});
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(
          content: Text('${r['message'] ?? ''}'), backgroundColor: r['success'] == true ? Ar.green : Ar.red));
      await _loadOuting();
      return;
    }
    final kind = await showOutingKindPicker(context);
    if (kind == null || !mounted) return;
    final form = await showOutingForm(context, kind: kind);
    if (form == null || !mounted) return;
    final r = await ApiService.post({'action': 'outing_submit', 'kind': kind, ...form});
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(
      content: Text('${r['message'] ?? ''}'),
      backgroundColor: r['success'] == true ? Ar.green : Ar.red,
    ));
    await _loadOuting();
  }

  void _openToday([String filter = 'present']) => Navigator.push(context, MaterialPageRoute(
      builder: (_) => AttendanceTodayPage(uid: widget.uid, name: widget.name, role: widget.role, filter: filter)));
  void _openOut() => Navigator.push(context, MaterialPageRoute(
      builder: (_) => BreakPage(uid: widget.uid, name: widget.name, role: widget.role)));

  void _forceCloseCamera() {
    if (_cameraService.isInitialized) {
      _cameraService.dispose();
    }
  }

  int _payoutsTick = 0;

  Future<void> _handleRefresh() async {
    setState(() => _payoutsTick++);
    PerformanceScore.refresh(force: true);
    await Future.wait([loadToday(), _loadAdditionalData()]);
  }

  // ✅ ويدجت لكارت طلبات الإجازة - محدث
  Widget _buildLeaveRequestsCard(BuildContext context) {
    if (_leaveRequests.isEmpty) return const SizedBox.shrink();

    final appController = Provider.of<AppController>(context);
    final isDark = appController.isDark;

    return Container(
      margin: const EdgeInsets.only(bottom: 16),
      padding: const EdgeInsets.all(16),
      decoration: Glass.panel(isDark, r: 16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              Text(
                '📄 ${AppLocalizations.of(context, 'new_leave_requests')} (${_leaveRequests.length})',
                style: TextStyle(
                  fontSize: 16,
                  fontWeight: FontWeight.bold,
                  color: isDark ? Colors.white : Ar.info[800],
                ),
              ),
              if (_leaveRequests.length > 2)
                TextButton(
                  onPressed: () {
                    Navigator.push(
                      context,
                      MaterialPageRoute(
                        builder: (_) => LeaveRequestPage(
                          uid: widget.uid,
                          name: widget.name,
                          role: widget.role,
                        ),
                      ),
                    );
                  },
                  child: Text(
                    AppLocalizations.of(context, 'view_all'),
                    style: TextStyle(
                      color: isDark ? Ar.info[300] : Ar.info,
                    ),
                  ),
                ),
            ],
          ),
          const SizedBox(height: 12),
          ..._leaveRequests.take(2).map((request) {
            // ✅ عرض بيانات الإجازة
            final startDate = request['startDate'] ?? '';
            final endDate = request['endDate'] ?? '';
            final daysCount = request['daysCount'] ?? '0';
            final leaveType = request['leaveType'] ?? '';
            final reason = request['reason'] ?? '';

            return Padding(
              padding: const EdgeInsets.only(bottom: 12),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    mainAxisAlignment: MainAxisAlignment.spaceBetween,
                    children: [
                      Text(
                        '👤 ${request['employeeName']}',
                        style: TextStyle(
                          fontWeight: FontWeight.w500,
                          color: isDark ? Colors.white : Colors.black,
                        ),
                      ),
                      Text(
                        '📅 ${request['requestDate']}',
                        style: TextStyle(
                          color: isDark ? Colors.white70 : Ar.grey[700],
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 4),
                  // ✅ عرض تفاصيل الإجازة
                  Text(
                    '🗓️ الفترة: $startDate إلى $endDate',
                    style: TextStyle(
                      fontSize: 12,
                      color: isDark ? Colors.white70 : Ar.grey[700],
                    ),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    '⏱️ عدد الأيام: $daysCount أيام',
                    style: TextStyle(
                      fontSize: 12,
                      color: isDark ? Colors.white70 : Ar.grey[700],
                    ),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    '📝 نوع الإجازة: $leaveType',
                    style: TextStyle(
                      fontSize: 12,
                      color: isDark ? Colors.white70 : Ar.grey[700],
                    ),
                  ),
                  if (reason.isNotEmpty && reason != "null") ...[
                    const SizedBox(height: 2),
                    Text(
                      '💬 السبب: $reason',
                      style: TextStyle(
                        fontSize: 12,
                        color: isDark ? Colors.white70 : Ar.grey[700],
                      ),
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                  const SizedBox(height: 8),
                  Row(
                    mainAxisAlignment: MainAxisAlignment.spaceAround,
                    children: [
                      Expanded(
                        child: ElevatedButton.icon(
                          onPressed: _processingRequests['leave_${request['id']}'] == true
                              ? null
                              : () => _approveLeaveRequest(request['id']),
                          icon: _processingRequests['leave_${request['id']}'] == true
                              ? SizedBox(
                            width: 16,
                            height: 16,
                            child: CircularProgressIndicator(
                              strokeWidth: 2,
                              valueColor: AlwaysStoppedAnimation<Color>(Colors.white),
                            ),
                          )
                              : const Icon(Icons.check, size: 18),
                          label: _processingRequests['leave_${request['id']}'] == true
                              ? Text(AppLocalizations.of(context, 'processing'))
                              : Text(AppLocalizations.of(context, 'approve')),
                          style: ElevatedButton.styleFrom(
                            backgroundColor: Ar.green,
                            foregroundColor: Colors.white,
                          ),
                        ),
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: ElevatedButton.icon(
                          onPressed: _processingRequests['leave_${request['id']}'] == true
                              ? null
                              : () => _rejectLeaveRequest(request['id']),
                          icon: _processingRequests['leave_${request['id']}'] == true
                              ? SizedBox(
                            width: 16,
                            height: 16,
                            child: CircularProgressIndicator(
                              strokeWidth: 2,
                              valueColor: AlwaysStoppedAnimation<Color>(Colors.white),
                            ),
                          )
                              : const Icon(Icons.close, size: 18),
                          label: _processingRequests['leave_${request['id']}'] == true
                              ? Text(AppLocalizations.of(context, 'processing'))
                              : Text(AppLocalizations.of(context, 'reject')),
                          style: ElevatedButton.styleFrom(
                            backgroundColor: Ar.red,
                            foregroundColor: Colors.white,
                          ),
                        ),
                      ),
                    ],
                  ),
                  if (_leaveRequests.indexOf(request) < _leaveRequests.take(2).length - 1)
                    const Divider(height: 20),
                ],
              ),
            );
          }).toList(),
        ],
      ),
    );
  }

  // ✅ ويدجت لكارت طلبات السلف - محدث
  Widget _buildLoanRequestsCard(BuildContext context) {
    if (_loanRequests.isEmpty) return const SizedBox.shrink();

    final appController = Provider.of<AppController>(context);
    final isDark = appController.isDark;

    return Container(
      margin: const EdgeInsets.only(bottom: 16),
      padding: const EdgeInsets.all(16),
      decoration: Glass.panel(isDark, r: 16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              Text(
                '💰 ${AppLocalizations.of(context, 'new_financial_requests')} (${_loanRequests.length})',
                style: TextStyle(
                  fontSize: 16,
                  fontWeight: FontWeight.bold,
                  color: isDark ? Colors.white : Ar.green[800],
                ),
              ),
              if (_loanRequests.length > 2)
                TextButton(
                  onPressed: () {
                    // يمكن إضافة صفحة لعرض جميع الطلبات المالية
                    ScaffoldMessenger.of(context).showSnackBar(
                      SnackBar(
                        content: Text('عرض جميع الطلبات المالية'),
                        backgroundColor: Ar.info,
                      ),
                    );
                  },
                  child: Text(
                    AppLocalizations.of(context, 'view_all'),
                    style: TextStyle(
                      color: isDark ? Ar.green[300] : Ar.green,
                    ),
                  ),
                ),
            ],
          ),
          const SizedBox(height: 12),
          ..._loanRequests.take(2).map((request) {
            // ✅ عرض بيانات الطلب المالي
            final amount = request['amount'] ?? '0';
            final requestType = request['requestType'] ?? '';
            final month = request['month'] ?? '';
            final notes = request['notes'] ?? '';
            final requestDate = request['requestDate'] ?? '';

            // تحديد لون حسب نوع الطلب
            Color getRequestTypeColor(String type) {
              switch (type) {
                case 'سلفه':
                  return Ar.info;
                case 'مصاريف عمل':
                  return Ar.amber;
                case 'قبض':
                  return Ar.green;
                case 'خصم':
                  return Ar.red;
                case 'بدلات':
                  return Ar.accent;
                case 'علاوة':
                  return Ar.amber;
                case 'دفع':
                  return Ar.info;
                case 'استلام':
                  return Ar.green;
                case 'زياده الراتب':
                  return Ar.amber;
                default:
                  return Ar.grey;
              }
            }

            final typeColor = getRequestTypeColor(requestType);

            return Padding(
              padding: const EdgeInsets.only(bottom: 12),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  // معلومات الموظف
                  Row(
                    mainAxisAlignment: MainAxisAlignment.spaceBetween,
                    children: [
                      Expanded(
                        child: Text(
                          '👤 ${request['employeeName']}',
                          style: TextStyle(
                            fontWeight: FontWeight.w500,
                            color: isDark ? Colors.white : Colors.black,
                          ),
                        ),
                      ),
                      Text(
                        '📅 $requestDate',
                        style: TextStyle(
                          color: isDark ? Colors.white70 : Ar.grey[700],
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 4),

                  // نوع الطلب
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                    decoration: BoxDecoration(
                      color: typeColor.withOpacity(0.1),
                      borderRadius: BorderRadius.circular(8),
                      border: Border.all(
                        color: typeColor.withOpacity(0.3),
                        width: 1,
                      ),
                    ),
                    child: Text(
                      '📝 $requestType',
                      style: TextStyle(
                        fontSize: 12,
                        fontWeight: FontWeight.bold,
                        color: typeColor,
                      ),
                    ),
                  ),
                  const SizedBox(height: 4),

                  // المبلغ
                  Text(
                    '💵 المبلغ: $amount جنيه',
                    style: TextStyle(
                      fontSize: 14,
                      fontWeight: FontWeight.w500,
                      color: isDark ? Colors.white : Ar.green[700],
                    ),
                  ),

                  // الشهر
                  if (month.isNotEmpty && month != "null")
                    Padding(
                      padding: const EdgeInsets.only(top: 2),
                      child: Text(
                        '🗓️ الشهر: $month',
                        style: TextStyle(
                          fontSize: 12,
                          color: isDark ? Colors.white70 : Ar.grey[700],
                        ),
                      ),
                    ),

                  // الملاحظات
                  if (notes.isNotEmpty && notes != "null")
                    Padding(
                      padding: const EdgeInsets.only(top: 2),
                      child: Text(
                        '📌 الملاحظات: $notes',
                        style: TextStyle(
                          fontSize: 12,
                          color: isDark ? Colors.white70 : Ar.grey[700],
                        ),
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),

                  const SizedBox(height: 8),

                  // أزرار الموافقة والرفض
                  Row(
                    mainAxisAlignment: MainAxisAlignment.spaceAround,
                    children: [
                      Expanded(
                        child: ElevatedButton.icon(
                          onPressed: _processingRequests['loan_${request['id']}'] == true
                              ? null
                              : () => _approveLoanRequest(request['id']),
                          icon: _processingRequests['loan_${request['id']}'] == true
                              ? SizedBox(
                            width: 16,
                            height: 16,
                            child: CircularProgressIndicator(
                              strokeWidth: 2,
                              valueColor: AlwaysStoppedAnimation<Color>(Colors.white),
                            ),
                          )
                              : const Icon(Icons.check, size: 18),
                          label: _processingRequests['loan_${request['id']}'] == true
                              ? Text(AppLocalizations.of(context, 'processing'))
                              : Text(AppLocalizations.of(context, 'approve')),
                          style: ElevatedButton.styleFrom(
                            backgroundColor: Ar.green,
                            foregroundColor: Colors.white,
                            padding: const EdgeInsets.symmetric(vertical: 8),
                          ),
                        ),
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: ElevatedButton.icon(
                          onPressed: _processingRequests['loan_${request['id']}'] == true
                              ? null
                              : () => _rejectLoanRequest(request['id']),
                          icon: _processingRequests['loan_${request['id']}'] == true
                              ? SizedBox(
                            width: 16,
                            height: 16,
                            child: CircularProgressIndicator(
                              strokeWidth: 2,
                              valueColor: AlwaysStoppedAnimation<Color>(Colors.white),
                            ),
                          )
                              : const Icon(Icons.close, size: 18),
                          label: _processingRequests['loan_${request['id']}'] == true
                              ? Text(AppLocalizations.of(context, 'processing'))
                              : Text(AppLocalizations.of(context, 'reject')),
                          style: ElevatedButton.styleFrom(
                            backgroundColor: Ar.red,
                            foregroundColor: Colors.white,
                            padding: const EdgeInsets.symmetric(vertical: 8),
                          ),
                        ),
                      ),
                    ],
                  ),

                  if (_loanRequests.indexOf(request) < _loanRequests.take(2).length - 1)
                    const Divider(height: 20),
                ],
              ),
            );
          }).toList(),
        ],
      ),
    );
  }

  // ✅ ويدجت لكارت إحصائيات اليوم
  Widget _buildTodayStatsCard(BuildContext context) {
    final appController = Provider.of<AppController>(context);
    final isDark = appController.isDark;

    return Container(
      margin: const EdgeInsets.only(bottom: 16),
      padding: const EdgeInsets.all(16),
      decoration: Glass.panel(isDark, r: 16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            '📊 ${AppLocalizations.of(context, 'today_stats')}',
            style: TextStyle(
              fontSize: 16,
              fontWeight: FontWeight.bold,
              color: isDark ? Colors.white : Ar.accent[800],
            ),
          ),
          const SizedBox(height: 12),
          Row(
            children: [
              Expanded(
                child: _buildStatItem(
                  context: context,
                  icon: '👥',
                  title: AppLocalizations.of(context, 'total_employees'),
                  value: _todayStats['totalEmployees'].toString(),
                  color: Ar.info,
                ),
              ),
              Expanded(
                child: _buildStatItem(
                  context: context,
                  icon: '✅',
                  title: AppLocalizations.of(context, 'present'),
                  value: _todayStats['presentCount'].toString(),
                  color: Ar.green,
                ),
              ),
              Expanded(
                child: _buildStatItem(
                  context: context,
                  icon: '❌',
                  title: AppLocalizations.of(context, 'absent'),
                  value: _todayStats['absentCount'].toString(),
                  color: Ar.red,
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }

  // ✅ ويدجت لكارت الحضور حسب المشروع
  Widget _buildProjectAttendanceCard(BuildContext context) {
    if (_attendanceByProject.isEmpty) return const SizedBox.shrink();

    final appController = Provider.of<AppController>(context);
    final isDark = appController.isDark;

    return Container(
      margin: const EdgeInsets.only(bottom: 16),
      padding: const EdgeInsets.all(16),
      decoration: Glass.panel(isDark, r: 16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            '🏗️ ${AppLocalizations.of(context, 'attendance_by_project')}',
            style: TextStyle(
              fontSize: 16,
              fontWeight: FontWeight.bold,
              color: isDark ? Colors.white : Ar.amber[800],
            ),
          ),
          const SizedBox(height: 12),
          ..._attendanceByProject.map((project) {
            return Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: [
                  Expanded(
                    child: Text(
                      project['projectName'],
                      style: TextStyle(
                        color: isDark ? Colors.white : Colors.black,
                      ),
                    ),
                  ),
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
                    decoration: BoxDecoration(
                      color: isDark ? Colors.white.withOpacity(0.2) : Ar.amber.withOpacity(0.1),
                      borderRadius: BorderRadius.circular(12),
                    ),
                    child: Text(
                      '${project['attendanceCount']} ${AppLocalizations.of(context, 'employees')}',
                      style: TextStyle(
                        fontWeight: FontWeight.bold,
                        color: isDark ? Colors.white : Ar.amber[800],
                      ),
                    ),
                  ),
                ],
              ),
            );
          }).toList(),
        ],
      ),
    );
  }

  Widget _buildStatItem({
    required BuildContext context,
    required String icon,
    required String title,
    required String value,
    required Color color,
  }) {
    final appController = Provider.of<AppController>(context);
    final isDark = appController.isDark;

    return Column(
      children: [
        Text(
          icon,
          style: const TextStyle(fontSize: 24),
        ),
        const SizedBox(height: 4),
        Text(
          value,
          style: TextStyle(
            fontSize: 20,
            fontWeight: FontWeight.bold,
            color: isDark ? Colors.white : color,
          ),
        ),
        const SizedBox(height: 4),
        Text(
          title,
          style: TextStyle(
            fontSize: 12,
            color: isDark ? Colors.white70 : Ar.grey[700],
          ),
          textAlign: TextAlign.center,
        ),
      ],
    );
  }

  // ✅ دوال للموافقة والرفض - محدثة
  // ✅ دوال للموافقة والرفض - محدثة
  Future<void> _approveLeaveRequest(String requestId) async {
    try {
      print('✅ محاولة الموافقة على طلب الإجازة: $requestId');

      // تعيين حالة المعالجة
      setState(() {
        _processingRequests['leave_$requestId'] = true;
      });

      final result = await DashboardApi.approveLeaveRequest(requestId, widget.uid);
      print('📊 نتيجة الموافقة على الإجازة: $result');

      // إزالة حالة المعالجة
      setState(() {
        _processingRequests.remove('leave_$requestId');
      });

      if (result["success"] == true) {
        // إزالة الطلب من القائمة
        setState(() {
          _leaveRequests.removeWhere((request) => request['id'] == requestId);
        });

        // عرض رسالة نجاح
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(
              content: Text(result["message"] ?? "تمت الموافقة على طلب الإجازة"),
              backgroundColor: Ar.green,
              duration: Duration(seconds: 3),
            ),
          );
        }

        // إعادة تحميل البيانات بعد 2 ثانية
        await Future.delayed(Duration(seconds: 2));
        await _loadAdditionalData();

      } else {
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(
              content: Text(result["message"] ?? "فشل في الموافقة على الطلب"),
              backgroundColor: Ar.red,
              duration: Duration(seconds: 3),
            ),
          );
        }
      }
    } catch (e) {
      print('❌ خطأ في الموافقة على طلب الإجازة: $e');
      setState(() {
        _processingRequests.remove('leave_$requestId');
      });

      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text("خطأ في الاتصال: $e"),
            backgroundColor: Ar.red,
            duration: Duration(seconds: 3),
          ),
        );
      }
    }
  }

  Future<void> _rejectLeaveRequest(String requestId) async {
    try {
      print('❌ محاولة رفض طلب الإجازة: $requestId');

      // تعيين حالة المعالجة
      setState(() {
        _processingRequests['leave_$requestId'] = true;
      });

      final result = await DashboardApi.rejectLeaveRequest(requestId, widget.uid);
      print('📊 نتيجة رفض الإجازة: $result');

      // إزالة حالة المعالجة
      setState(() {
        _processingRequests.remove('leave_$requestId');
      });

      if (result["success"] == true) {
        // إزالة الطلب من القائمة
        setState(() {
          _leaveRequests.removeWhere((request) => request['id'] == requestId);
        });

        // عرض رسالة نجاح
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(
              content: Text(result["message"] ?? "تم رفض طلب الإجازة"),
              backgroundColor: Ar.green,
              duration: Duration(seconds: 3),
            ),
          );
        }

        // إعادة تحميل البيانات بعد 2 ثانية
        await Future.delayed(Duration(seconds: 2));
        await _loadAdditionalData();

      } else {
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(
              content: Text(result["message"] ?? "فشل في رفض الطلب"),
              backgroundColor: Ar.red,
              duration: Duration(seconds: 3),
            ),
          );
        }
      }
    } catch (e) {
      print('❌ خطأ في رفض طلب الإجازة: $e');
      setState(() {
        _processingRequests.remove('leave_$requestId');
      });

      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text("خطأ في الاتصال: $e"),
            backgroundColor: Ar.red,
            duration: Duration(seconds: 3),
          ),
        );
      }
    }
  }

  Future<void> _approveLoanRequest(String requestId) async {
    try {
      print('✅ محاولة الموافقة على طلب السلف: $requestId');

      // تعيين حالة المعالجة
      setState(() {
        _processingRequests['loan_$requestId'] = true;
      });

      final result = await DashboardApi.approveLoanRequest(requestId, widget.uid);
      print('📊 نتيجة الموافقة على السلف: $result');

      // إزالة حالة المعالجة
      setState(() {
        _processingRequests.remove('loan_$requestId');
      });

      if (result["success"] == true) {
        // إزالة الطلب من القائمة
        setState(() {
          _loanRequests.removeWhere((request) => request['id'] == requestId);
        });

        // عرض رسالة نجاح
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(
              content: Text(result["message"] ?? "تمت الموافقة على طلب السلف"),
              backgroundColor: Ar.green,
              duration: Duration(seconds: 3),
            ),
          );
        }

        // إعادة تحميل البيانات بعد 2 ثانية
        await Future.delayed(Duration(seconds: 2));
        await _loadAdditionalData();

      } else {
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(
              content: Text(result["message"] ?? "فشل في الموافقة على الطلب"),
              backgroundColor: Ar.red,
              duration: Duration(seconds: 3),
            ),
          );
        }
      }
    } catch (e) {
      print('❌ خطأ في الموافقة على طلب السلف: $e');
      setState(() {
        _processingRequests.remove('loan_$requestId');
      });

      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text("خطأ في الاتصال: $e"),
            backgroundColor: Ar.red,
            duration: Duration(seconds: 3),
          ),
        );
      }
    }
  }

  Future<void> _rejectLoanRequest(String requestId) async {
    try {
      print('❌ محاولة رفض طلب السلف: $requestId');

      // تعيين حالة المعالجة
      setState(() {
        _processingRequests['loan_$requestId'] = true;
      });

      final result = await DashboardApi.rejectLoanRequest(requestId, widget.uid);
      print('📊 نتيجة رفض السلف: $result');

      // إزالة حالة المعالجة
      setState(() {
        _processingRequests.remove('loan_$requestId');
      });

      if (result["success"] == true) {
        // إزالة الطلب من القائمة
        setState(() {
          _loanRequests.removeWhere((request) => request['id'] == requestId);
        });

        // عرض رسالة نجاح
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(
              content: Text(result["message"] ?? "تم رفض طلب السلف"),
              backgroundColor: Ar.green,
              duration: Duration(seconds: 3),
            ),
          );
        }

        // إعادة تحميل البيانات بعد 2 ثانية
        await Future.delayed(Duration(seconds: 2));
        await _loadAdditionalData();

      } else {
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(
              content: Text(result["message"] ?? "فشل في رفض الطلب"),
              backgroundColor: Ar.red,
              duration: Duration(seconds: 3),
            ),
          );
        }
      }
    } catch (e) {
      print('❌ خطأ في رفض طلب السلف: $e');
      setState(() {
        _processingRequests.remove('loan_$requestId');
      });

      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text("خطأ في الاتصال: $e"),
            backgroundColor: Ar.red,
            duration: Duration(seconds: 3),
          ),
        );
      }
    }
  }
  /// المالك / المدير العام: the overview dashboard first; the attendance & requests view one tap away
  bool _classic = false;
  bool get _ownerHome => ApiService.can('cash.office');

  /// 2026-12-03 (owner): every request waiting for this person — at the TOP of his home, right under the header (the
  /// attendance home of the admin officer / HR, and the owner's / GM's dashboard): permission / visit requests, leave
  /// requests, advance / financial requests, deposits waiting for «تم الاستلام», payments waiting for his code. Each card
  /// shows nothing when there is nothing waiting.
  Widget _requestsTop(BuildContext context) => Column(children: [
        _buildPendingOutingsCard(),
        _buildLeaveRequestsCard(context),
        _buildLoanRequestsCard(context),
        const PendingSalesMoneyCard(),
        PendingPayoutsCard(key: ValueKey('payouts-$_payoutsTick')),
      ]);

  Widget _buildDashboardHome() {
    if (_ownerHome && !_classic) {
      return OwnerOverview(
        isDark: Provider.of<AppController>(context).isDark,
        header: _buildHeader(),
        requests: _requestsTop(context),
        uid: widget.uid, name: widget.name, role: widget.role,
        onOpenClassic: () => setState(() => _classic = true),
      );
    }
    return SafeArea(
      bottom: false, // content scrolls under the glass bar
      child: RefreshIndicator(
        onRefresh: _handleRefresh,
        color: AppColors.primary,
        backgroundColor: Colors.transparent,
        child: Column(
          children: [
            Expanded(
              child: SingleChildScrollView(
                physics: const AlwaysScrollableScrollPhysics(),
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(16, 16, 16, 120),
                  child: Column(
                    children: [
                      _buildHeader(),
                      if (_ownerHome)
                        Align(
                          alignment: AlignmentDirectional.centerStart,
                          child: TextButton.icon(
                            onPressed: () => setState(() => _classic = false),
                            icon: const Icon(Icons.dashboard_rounded),
                            label: const Text('لوحة المالك'),
                          ),
                        ),

                      const SizedBox(height: 18),
                      // the requests waiting for him: first thing under the header
                      _requestsTop(context),
                      // «ليدز جديدة»: right under the requests — the same place as on the salesperson's dashboard
                      // (the newest new lead assigned to him + «عرض المزيد»; nothing when he has none)
                      NewLeadsBox(isDark: Provider.of<AppController>(context).isDark),
                      // the Windows app: no check-in / check-out from the computer — his status only
                      if (PlatformInfo.isWindows)
                        WindowsAttendanceOverview(
                          isDark: Provider.of<AppController>(context).isDark,
                          checkIn: state.checkInTime,
                          checkOut: state.checkOutTime,
                          sheetData: sheetData,
                          monthData: const {},
                          exempt: _exempt,
                          showMonth: false,
                        )
                      else ...[
                      TopTabs(mode: mode, onTap: setTab),

                      const SizedBox(height: 18),
                      // the box beside the fingerprint swipes too: right / left → the next tab (حضور / إذن / إجازة)
                      GestureDetector(
                        behavior: HitTestBehavior.translucent,
                        onHorizontalDragEnd: _swipeTabs,
                        child: Row(
                        children: [
                          Expanded(
                            child: Column(
                              children: [
                                AnimatedFingerprintAction(
                                  key: ValueKey(
                                    "${state.checkInTime}-${state.checkOutTime}-${state.onBreak}",
                                  ),
                                  config: _getFingerConfig(context),
                                  onSuccess: onFingerSuccess,
                                ),
                              ],
                            ),
                          ),
                          const SizedBox(width: 12),
                          Expanded(
                            child: ValueListenableBuilder<int>(
                              valueListenable: _workTick,
                              builder: (context, _, __) => StatRightCard(
                                model: _getRightCard(context),
                                disabled: _exempt && mode != DashMode.leave,
                              ),
                            ),
                          ),
                        ],
                      ),
                      ),
                      ],

                      const SizedBox(height: 18),
                      Text(
                        _overview['holiday'] != null ? 'النهارده — إجازة رسمية: ${_overview['holiday']}' : 'إجمالي النهارده',
                        style: const TextStyle(fontSize: 18, fontWeight: FontWeight.bold),
                      ),
                      const SizedBox(height: 12),
                      _adminBoxes([
                        ['الحاضرين', _n(_ovToday['present'])],
                        ['المتأخرين', _n(_ovToday['late'])],
                        ['الغايبين', _n(_ovToday['absent'])],
                        ['في إجازة', _n(_ovToday['onLeave'])],
                        ['برّه بإذن / معاينة', _n(_ovToday['outNow'])],
                        ['ساعات الشغل', _hm(_ovToday['workMinutes'])],
                      ], taps: {
                        'الحاضرين': () => _openToday('present'),
                        'المتأخرين': () => _openToday('late'),
                        'الغايبين': () => _openToday('absent'),
                        'برّه بإذن / معاينة': _openOut,
                      }),

                      const SizedBox(height: 16),
                      Text(
                        AppLocalizations.of(context, 'this_month'),
                        style: const TextStyle(fontSize: 18, fontWeight: FontWeight.bold),
                      ),
                      const SizedBox(height: 8),
                      _adminBoxes([
                        ['أيام الحضور', _n(_ovMonth['attendanceDays'])],
                        ['مرات التأخير', _n(_ovMonth['lateDays'])],
                        ['دقايق التأخير', _n(_ovMonth['lateMinutes'])],
                        ['أيام الإجازات', _n(_ovMonth['leaveDays'])],
                        ['إجازات مرضي', _n(_ovMonth['sickDays'])],
                        ['طلبات معلّقة', _n(_overview['pendingRequests'])],
                      ]),

                      const SizedBox(height: 24),

                      // «الموظفين دلوقتي»: HR and the admin officer only (shows nothing for anyone else) — right after the
                      // attendance, like the general manager's square
                      PresenceBox(isDark: Provider.of<AppController>(context).isDark),



                      const SizedBox(height: 90),
                    ],
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildHeader() {
    final appController = Provider.of<AppController>(context);
    final isDark = appController.isDark;

    return Consumer<AppController>(
      builder: (context, appController, child) {
        final controllerPhoto = appController.userPhoto;
        final apiPhoto = _photoUrl;
        final photo = controllerPhoto ?? apiPhoto;

        return Row(
          mainAxisAlignment: MainAxisAlignment.spaceBetween,
          children: [
            GestureDetector(
              onTap: () async {
                final result = await Navigator.push(
                  context,
                  MaterialPageRoute(
                    builder: (_) => NotificationsPage(
                      uid: widget.uid,
                      name: widget.name,
                      role: widget.role,
                    ),
                  ),
                );
              },
              child: Container(
                width: 44,
                height: 44,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  color: isDark
                      ? Colors.white.withOpacity(0.15)
                      : AppColors.primary.withOpacity(0.1),
                  border: Border.all(
                    color: isDark
                        ? Colors.white.withOpacity(0.2)
                        : AppColors.primary.withOpacity(0.2),
                    width: 1,
                  ),
                ),
                child: Icon(
                  Icons.notifications,
                  size: 24,
                  color: Ar.info,
                ),
              ),
            ),

            Column(
              children: [
                Text(
                  _getTodayLabel(context),
                  style: TextStyle(
                    fontSize: 12,
                    color: isDark ? Colors.white70 : Ar.grey.shade700,
                  ),
                ),
                Text(
                  widget.name,
                  style: TextStyle(
                    fontSize: 18,
                    fontWeight: FontWeight.bold,
                    color: isDark ? Colors.white : Colors.black,
                  ),
                ),
                Text(
                  JphRouter.myTitle(widget.role),
                  style: TextStyle(
                    fontSize: 12,
                    color: isDark ? Colors.white60 : Ar.grey.shade600,
                  ),
                ),
              ],
            ),

            GestureDetector(
              onTap: () {
                Navigator.push(
                  context,
                  MaterialPageRoute(
                    builder: (_) => ProfilePage(
                      uid: widget.uid,
                      name: widget.name,
                      role: widget.role,
                      photo: photo,
                    ),
                  ),
                );
              },
              child: PerformanceAvatar(child: Container(
                width: 44,
                height: 44,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  color: isDark
                      ? Colors.white.withOpacity(0.15)
                      : Colors.white.withOpacity(0.25),
                  border: Border.all(
                    color: isDark
                        ? Colors.white.withOpacity(0.2)
                        : AppColors.primary.withOpacity(0.2),
                    width: 1.5,
                  ),
                  boxShadow: [
                    BoxShadow(
                      color: Colors.black.withOpacity(0.15),
                      blurRadius: 6,
                      spreadRadius: 1,
                      offset: const Offset(0, 2),
                    ),
                  ],
                ),
                child: ClipOval(
                  child: photo.isNotEmpty
                      ? Image.network(
                    photo,
                    cacheWidth: 360, // decoded at avatar size, not the photo's full size
                    fit: BoxFit.cover,
                    loadingBuilder: (context, child, loadingProgress) {
                      if (loadingProgress == null) return child;
                      return Center(
                        child: CircularProgressIndicator(
                          value: loadingProgress.expectedTotalBytes != null
                              ? loadingProgress.cumulativeBytesLoaded /
                              loadingProgress.expectedTotalBytes!
                              : null,
                          strokeWidth: 2,
                        ),
                      );
                    },
                    errorBuilder: (context, error, stackTrace) {
                      return _buildDefaultAvatar(isDark);
                    },
                  )
                      : _buildDefaultAvatar(isDark),
                ),
              )),
            ),
          ],
        );
      },
    );
  }

  Widget _buildDefaultAvatar(bool isDark) => const DefaultPhoto();

  @override
  Widget build(BuildContext context) {
    super.build(context);

    if (loading) {
      return Consumer<AppController>(
        builder: (context, appController, _) {
          final isDark = appController.isDark;

          Widget _fallbackBackground(bool isDark) {
            return Container(
              decoration: BoxDecoration(
                gradient: LinearGradient(
                  begin: Alignment.topCenter,
                  end: Alignment.bottomCenter,
                  colors: isDark
                      ? [Colors.black87, Ar.grey[900]!]
                      : [Ar.info[50]!, Colors.white],
                ),
              ),
            );
          }

          Widget _buildBackground(bool isDark) => AppBackdrop(isDark: isDark);

          return Directionality(
            textDirection: appController.isRTL ? TextDirection.rtl : TextDirection.ltr,
            child: Scaffold(
              backgroundColor: Colors.transparent,
              body: Stack(
                children: [
                  Positioned.fill(
                    child: _buildBackground(isDark),
                  ),

                  Center(
                    // the loading logo: its swoosh and squares orbit the letter
                    child: LogoOrbit(size: 200),
                  ),
                ],
              ),
            ),
          );
        },
      );
    }

    return Consumer<AppController>(
      builder: (context, appController, _) {
        return AppBackground(
          child: Directionality(
            textDirection: appController.isRTL ? TextDirection.rtl : TextDirection.ltr,
            child: Scaffold(
              extendBody: true,
              backgroundColor: Colors.transparent,
              body: _buildDashboardHome(),
              bottomNavigationBar: GlassBottomNav(
                currentIndex: bottomIndex,
                onTap: onBottomTap,
              ),
            ),
          ),
        );
      },
    );
  }
}

class _DashboardCirclePainter extends CustomPainter {
  final bool isDark;

  _DashboardCirclePainter({this.isDark = false});

  @override
  void paint(Canvas canvas, Size size) {
    final center = size.center(Offset.zero);
    final radius = size.width / 2;

    final orangePaint = Paint()
      ..shader = LinearGradient(
        colors: isDark
            ? [Ar.amber, Ar.amber]
            : [Ar.amber, Ar.amber],
      ).createShader(Rect.fromCircle(center: center, radius: radius))
      ..strokeWidth = 10
      ..style = PaintingStyle.stroke
      ..strokeCap = StrokeCap.round;

    canvas.drawArc(
      Rect.fromCircle(center: center, radius: radius),
      0,
      math.pi,
      false,
      orangePaint,
    );

    final bluePaint = Paint()
      ..shader = LinearGradient(
        colors: isDark
            ? [Ar.info.shade200, Ar.info.shade400]
            : [Ar.info.shade300, Ar.info.shade700],
      ).createShader(Rect.fromCircle(center: center, radius: radius))
      ..strokeWidth = 10
      ..style = PaintingStyle.stroke
      ..strokeCap = StrokeCap.round;

    canvas.drawArc(
      Rect.fromCircle(center: center, radius: radius),
      math.pi,
      math.pi,
      false,
      bluePaint,
    );

    final glowPaint = Paint()
      ..color = (isDark ? Ar.info.shade200 : Ar.info).withOpacity(0.1)
      ..maskFilter = const MaskFilter.blur(BlurStyle.normal, 15.0);

    canvas.drawCircle(center, radius + 5, glowPaint);
  }

  @override
  bool shouldRepaint(covariant CustomPainter oldDelegate) => false;
}