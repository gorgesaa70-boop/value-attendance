import 'package:jph_real_estate_hr/design/glass_perf.dart';
import 'jph/widgets/enter_next_field.dart';
import 'package:flutter/material.dart';
import 'core/app_lock.dart';
import 'core/app_lock_gate.dart';
import 'core/app_updater.dart';
import 'core/push.dart';
import 'core/windows_camera.dart';
import 'core/windows_updater.dart';
import 'core/permissions_gate.dart';
import 'package:flutter/services.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:provider/provider.dart';
import 'jph/theme/appearance.dart';
import 'core/api.dart';
import 'core/i18n.dart';
import 'core/session.dart';
import 'jph/widgets/top_messenger.dart';
import 'jph/l10n/app_localizations.dart';
import 'jph/pages/dashboard_employees/dashboard_page_team.dart';
import 'jph/pages/dashboard_employers/dashboard_page.dart';
import 'jph/pages/login/login_page.dart';
import 'jph/services/app_controller.dart';
import 'jph/services/alert_center.dart';
import 'jph/services/jph_bridge.dart';
import 'jph/services/notification_service.dart';
import 'jph/services/session_service.dart';
import 'jph/theme/dark_theme.dart';
import 'jph/theme/light_theme.dart';
import 'jph/widgets/logo_orbit.dart';
import 'jph/widgets/jph_form_ui.dart' show JphUi;
import 'jph/services/api_service.dart' show JphRouter;
import 'jph/pages/leads/leads_api.dart' show LeadsTr;
import 'pages/change_password_page.dart';
import 'jph/pages/attendance/attendance_report_page.dart';
import 'jph/pages/partner/partner_home.dart';
import 'jph/widgets/app_nav.dart';

/// Value Attendance — the original JPH Attendance app (screens, design, assets unchanged),
/// running on the Value Attendance API through `jph/services/api_service.dart`.
Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  // weak phones: the glass cards drop their own blur once the phone is seen missing frames (remembered)
  await GlassPerf.init();

  final session = Session(ApiClient());
  JphBridge.session = session;
  JphUi.photosOf = JphRouter.photosOf;   // employees' photos in every «اختار الموظف»
  final appController = AppController();
  // startup steps don't depend on each other: load them together instead of one after another
  // (strings for the added screens, the saved session, theme / language)
  await Future.wait([I18n.load(), session.restore(), appController.initialize()]);
  // optional fingerprint / device-PIN lock over the saved session (الإعدادات): locked at start when it is on
  await AppLock.instance.init(hasSession: () => session.signedIn);
  WidgetsBinding.instance.addObserver(AppLock.instance);


  SystemChrome.setEnabledSystemUIMode(SystemUiMode.edgeToEdge);
  SystemChrome.setSystemUIOverlayStyle(const SystemUiOverlayStyle(
    statusBarColor: Colors.transparent,
    statusBarIconBrightness: Brightness.dark,
    systemNavigationBarColor: Colors.transparent,
    systemNavigationBarDividerColor: Colors.transparent,
    systemNavigationBarIconBrightness: Brightness.dark,
  ));


  runApp(MultiProvider(
    providers: [
      ChangeNotifierProvider.value(value: appController),
      ChangeNotifierProvider.value(value: session),
    ],
    child: const JPHBootstrap(),
  ));

  // notifications / push start after the first screen is up (never delay opening the app)
  Future(() async {
    try {
      // a tap on a phone notification opens what it is about (payload «type|entityId»)
      await NotificationService().initialize(onNotificationTapCallback: (payload) => AlertCenter.instance.openPayload(payload));
      await Push.init();
    } catch (_) {}
  });
}

class JPHBootstrap extends StatefulWidget {
  const JPHBootstrap({super.key});
  @override
  State<JPHBootstrap> createState() => _JPHBootstrapState();
}

class _JPHBootstrapState extends State<JPHBootstrap> {
  Map<String, dynamic>? _session;
  bool loading = true;
  final GlobalKey<NavigatorState> navigatorKey = GlobalKey<NavigatorState>();

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    var s = await SessionService.get();
    // a saved screen session without a valid API session means: sign in again
    if (s != null && !JphBridge.session.signedIn) {
      await SessionService.logout();
      s = null;
    }
    if (!mounted) return;
    setState(() {
      _session = s;
      loading = false;
    });
    // keep the screen session in step with the API session (sign-out anywhere → login page)
    JphBridge.session.addListener(_onSession);
    // in-app alerts with sound (polls while signed in)
    AlertCenter.instance.start(navigatorKey);
    // automatic update of the Android / Windows app
    AppUpdater.instance.start(navigatorKey, signedIn: () => JphBridge.session.signedIn);
    // Windows app: the PC's webcam for «صوّر» / check-in selfie (no-op on Android and web)
    WindowsCamera.register(navigatorKey);
  }

  /// the lock screen's «تسجيل الدخول من جديد»: a full sign-out (the server session is revoked, the phone forgets it)
  Future<void> _signOutFromLock() async {
    await SessionService.logout();
    await JphBridge.session.logout();
  }

  Future<void> _onSession() async {
    if (!JphBridge.session.signedIn) AppLock.instance.reset();
    final s = JphBridge.session.signedIn ? await SessionService.get() : null;
    if (mounted && (s == null) != (_session == null)) setState(() => _session = s);
  }

  @override
  void dispose() {
    JphBridge.session.removeListener(_onSession);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    if (loading) {
      // the start of loading: the logo with its swoosh orbiting the letter
      return const MaterialApp(
        debugShowCheckedModeBanner: false,
        home: Scaffold(backgroundColor: Color(0xFF1B1B1A), body: Center(child: LogoOrbit(size: 180))),
      );
    }
    return Consumer<AppController>(
      builder: (context, appController, _) {
        I18n.lang = appController.languageCode == 'ar' ? 'ar' : 'en';
        LeadsTr.lang = appController.languageCode;
        return MaterialApp(
          title: appController.languageCode == 'ar' ? 'فاليو نيفو' : 'VALUNIVO',
          debugShowCheckedModeBanner: false,
          locale: appController.locale,
          localizationsDelegates: const [
            AppLocalizations.delegate,
            GlobalMaterialLocalizations.delegate,
            GlobalWidgetsLocalizations.delegate,
            GlobalCupertinoLocalizations.delegate,
          ],
          supportedLocales: const [Locale('ar'), Locale('en'), Locale('ur'), Locale('hi')],
          // 2026-12-08: with the person's own «المظهر» on it (density, heading font, focus ring, roundness, glow)
          theme: appController.appearance.styleTheme(LightTheme.theme),
          darkTheme: appController.appearance.styleTheme(DarkTheme.theme),
          themeMode: appController.themeMode,
          navigatorKey: navigatorKey,
          // Android: location / over other apps / battery first; never opens without the location permission
          // Windows app: + the small update status chip (nothing on Android / web)
          // TopMessenger: error / info messages drawn above any open form, sheet or dialog
          // AppLock: the optional fingerprint / device-PIN lock covers everything while it is locked
          // «المظهر»: the person's text size, and «هادي» turns every animation off
          builder: (context, child) => _withAppearance(context, appController.appearance, AppLockGate(
            lock: AppLock.instance,
            onSignOut: _signOutFromLock,
            child: EnterNextField(child: WindowsUpdateOverlay(child: PermissionsGate(child: TopMessenger(child: child ?? const SizedBox())))),
          )),
          home: _home(),
        );
      },
    );
  }

  Widget _withAppearance(BuildContext context, Appearance a, Widget child) {
    if (a.textSize == 1 && !a.calm) return child;
    final mq = MediaQuery.of(context);
    return MediaQuery(
      data: mq.copyWith(
        textScaler: a.textSize == 1 ? mq.textScaler : TextScaler.linear(mq.textScaler.scale(1) * a.textScale),
        disableAnimations: mq.disableAnimations || a.calm,
      ),
      child: child,
    );
  }

  Widget _home() => Consumer<Session>(builder: (_, session, __) => _route(session));

  Widget _route(Session session) {
    final s = _session;
    final uid = (s?['uid'] ?? '').toString();
    // «المظهر» is each person's own: load the signed-in person's look (the default before anyone signs in)
    final ac = context.read<AppController>();
    Future.microtask(() => ac.useAppearanceOf(s == null || !session.signedIn || uid.isEmpty ? null : uid));
    if (s == null || !session.signedIn) return const LoginPage();
    final name = (s['name'] ?? '').toString();
    final role = (s['role'] ?? '').toString();
    final photo = (s['photo'] ?? '').toString();
    if (uid.isEmpty) return const LoginPage();
    if (session.mustChangePassword) return const ChangePasswordPage(forced: true);
    // a marketing company (075): its own dashboard, its campaigns' leads and the settings — nothing else
    if (session.role == 'marketing_partner') {
      AppNav.uid = uid;
      AppNav.name = name;
      AppNav.role = session.role;
      return const PartnerDashboardPage();
    }
    // «تم التصفيه»: only his attendance report
    if (session.settled) return AttendanceReportPage(uid: uid, name: name, role: role);
    final validity = (s['validity'] ?? '').toString().toLowerCase();
    if (validity == 'admin' || validity == 'super admin') {
      return DashboardPage(uid: uid, name: name, role: role, photo: photo);
    }
    return DashboardPageTeam(uid: uid, name: name, role: role, photo: photo);
  }
}
