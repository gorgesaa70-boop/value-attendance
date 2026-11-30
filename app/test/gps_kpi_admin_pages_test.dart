// Phase 2 final — the GPS policy screen and the KPI month closing screen follow the server:
//  • controls only when the server says this person may act (canChange / canManage), never from a role label;
//  • the saved policy shown is what the server returned; validation, server errors and conflicts are shown in Arabic;
//  • one request at a time; after every close / reopen (done or refused) the months are read again from the server.
import 'dart:async';
import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:jph_real_estate_hr/core/api.dart';
import 'package:jph_real_estate_hr/core/session.dart';
import 'package:jph_real_estate_hr/jph/services/app_controller.dart';
import 'package:jph_real_estate_hr/jph/services/jph_bridge.dart';
import 'package:jph_real_estate_hr/jph/pages/settings/gps_policy_page.dart';
import 'package:jph_real_estate_hr/jph/pages/multi_company/kpi_periods_page.dart';

http.Response _json(Object b, [int s = 200]) => http.Response.bytes(utf8.encode(jsonEncode(b)), s, headers: {'content-type': 'application/json'});
http.Response _err(int s, String code, String msg, [Map<String, dynamic>? details]) =>
    _json({'error': {'code': code, 'message': msg, if (details != null) 'details': details}}, s);

final policy = {'mode': 'monitor', 'maxAccuracyM': 200, 'boundaryToleranceM': 0, 'maxAgeSeconds': 120, 'maxClockSkewSeconds': 120,
  'maxNetworkDelaySeconds': 45, 'requireFixTime': false};

/// the fake server: a handler per test, every request recorded
late http.Response Function(http.Request r) handler;
final requests = <http.Request>[];
Completer<void>? hold; // when set, a POST waits on it (to test the in-flight lock)

Widget host(Widget child) => ChangeNotifierProvider(
      create: (_) => AppController(),
      child: MaterialApp(home: Directionality(textDirection: TextDirection.rtl, child: child)),
    );

Future<void> settle(WidgetTester tester) async {
  for (var i = 0; i < 15; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

Future<void> open(WidgetTester tester, Widget w) async {
  tester.view.physicalSize = const Size(1200, 4000);
  tester.view.devicePixelRatio = 2;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(host(w));
  await settle(tester);
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    requests.clear();
    hold = null;
    final client = MockClient((r) async {
      requests.add(r);
      if (r.method == 'POST' && hold != null) await hold!.future;
      return handler(r);
    });
    final api = ApiClient(baseUrl: 'http://x', client: client)..token = 'tok';
    JphBridge.session = Session(api)..permissions = {'settings.manage', 'kpi.config'};
  });

  group('GPS policy', () {
    testWidgets('authorised (server canChange): editable; saving shows the policy the server returned', (tester) async {
      handler = (r) {
        if (r.method == 'GET') return _json({'installed': true, 'canChange': true, 'policy': policy});
        final b = jsonDecode(r.body) as Map;
        expect(b['locationPolicyMode'], 'enforce');
        expect(b['locationMaxAccuracyM'], 30);
        // the server saved something slightly different (its own rules): the screen must show THAT
        return _json({'policy': {...policy, 'mode': 'enforce', 'maxAccuracyM': 35}});
      };
      await open(tester, const GpsPolicyPage());
      expect(find.text('حفظ'), findsOneWidget);
      await tester.tap(find.text('تطبيق'));
      await tester.enterText(find.byKey(const ValueKey('gps-locationMaxAccuracyM')), '30');
      await tester.tap(find.text('حفظ'));
      await settle(tester);
      expect(requests.where((r) => r.method == 'PATCH' && r.url.path == '/attendance/location-policy'), hasLength(1));
      expect(find.text('تم حفظ سياسة الموقع'), findsOneWidget);
      expect(tester.widget<TextField>(find.byKey(const ValueKey('gps-locationMaxAccuracyM'))).controller!.text, '35');
    });

    testWidgets('not authorised (server canChange false): read-only, no save, fields disabled', (tester) async {
      handler = (r) => _json({'installed': true, 'canChange': false, 'policy': {...policy, 'mode': 'enforce'}});
      await open(tester, const GpsPolicyPage());
      expect(find.text('حفظ'), findsNothing);
      expect(find.textContaining('عرض فقط'), findsOneWidget);
      expect(tester.widget<TextField>(find.byKey(const ValueKey('gps-locationMaxAgeSeconds'))).enabled, isFalse);
      expect(requests.where((r) => r.method != 'GET'), isEmpty);
    });

    testWidgets('out-of-range value: refused on the phone, nothing sent', (tester) async {
      handler = (r) => _json({'installed': true, 'canChange': true, 'policy': policy});
      await open(tester, const GpsPolicyPage());
      await tester.enterText(find.byKey(const ValueKey('gps-locationMaxAgeSeconds')), '5');
      await tester.tap(find.text('حفظ'));
      await settle(tester);
      expect(find.textContaining('رقم صحيح من 15 لـ 900'), findsOneWidget);
      expect(requests.where((r) => r.method == 'PATCH'), isEmpty);
    });

    testWidgets('the server refuses (403): its message, and the screen turns read-only', (tester) async {
      handler = (r) => r.method == 'GET'
          ? _json({'installed': true, 'canChange': true, 'policy': policy})
          : _err(403, 'forbidden', 'Only the owner or the administrative officer can do this');
      await open(tester, const GpsPolicyPage());
      await tester.tap(find.text('حفظ'));
      await settle(tester);
      expect(find.text('ليس لديك صلاحية لهذا الإجراء'), findsWidgets);
      expect(find.text('حفظ'), findsNothing);
    });

    testWidgets('a server error while loading: message + «حاول تاني»', (tester) async {
      handler = (r) => _err(500, 'internal', 'السيرفر وقع');
      await open(tester, const GpsPolicyPage());
      expect(find.textContaining('السيرفر وقع'), findsOneWidget);
      expect(find.text('حاول تاني'), findsOneWidget);
    });

    test('client limits match the server (org.ts LOCATION_LIMITS)', () {
      expect({for (final l in gpsPolicyLimits) l.field: [l.min, l.max]}, {
        'locationMaxAccuracyM': [10, 500], 'locationBoundaryToleranceM': [0, 100], 'locationMaxAgeSeconds': [15, 900],
        'locationMaxClockSkewS': [30, 600], 'locationMaxNetworkDelayS': [10, 300],
      });
      expect(validateGpsPolicyValue('x', '10', 10, 500), isNull);
      expect(validateGpsPolicyValue('x', '9', 10, 500), isNotNull);
      expect(validateGpsPolicyValue('x', '1.5', 0, 100), isNotNull);
    });
  });

  group('KPI month closing', () {
    final now = DateTime(2026, 6, 10);
    var closedApril = false;
    http.Response periods(bool canManage) => _json({
          'installed': true, 'canManage': canManage,
          'periods': [
            if (closedApril)
              {'period': '2026-04-01', 'status': 'closed', 'closed_at': '2026-06-01T10:00:00Z', 'closed_by_name': 'المالك',
                'history': [{'action': 'close', 'at': '2026-06-01T10:00:00Z', 'by': 'المالك', 'reason': null}]},
          ],
        });

    testWidgets('authorised: close a month (confirm), one request even when tapped twice, then the state is re-read', (tester) async {
      closedApril = false;
      handler = (r) {
        if (r.method == 'GET') return periods(true);
        closedApril = true;
        return _json({'period': '2026-04-01', 'status': 'closed'});
      };
      await open(tester, KpiPeriodsPage(now: now));
      expect(find.text('مايو 2026'), findsOneWidget, reason: 'the last finished month');
      expect(find.text('يونيو 2026'), findsNothing, reason: 'the running month is never offered');
      await tester.tap(find.byKey(const ValueKey('kpi-close-2026-04')));
      await settle(tester);
      hold = Completer<void>();
      await tester.tap(find.widgetWithText(ElevatedButton, 'قفل الشهر'));
      await tester.pump(const Duration(milliseconds: 50));
      // while the request runs, every action button is disabled
      final other = tester.widget<TextButton>(find.byKey(const ValueKey('kpi-close-2026-05')));
      expect(other.onPressed, isNull);
      hold!.complete();
      await settle(tester);
      expect(requests.where((r) => r.method == 'POST' && r.url.path == '/kpi/periods/2026-04/close'), hasLength(1));
      expect(find.text('تم قفل الشهر'), findsOneWidget);
      expect(requests.where((r) => r.method == 'GET').length, greaterThanOrEqualTo(2), reason: 're-read after the close');
      expect(find.byKey(const ValueKey('kpi-reopen-2026-04')), findsOneWidget, reason: 'the server now says closed');
      expect(find.textContaining('اتقفل بواسطة المالك'), findsOneWidget);
    });

    testWidgets('a concurrent close by someone else: the server\'s conflict is shown and the real state is loaded', (tester) async {
      closedApril = false;
      handler = (r) {
        if (r.method == 'GET') return periods(true);
        closedApril = true; // the other person's close won
        return _err(409, 'conflict', 'الشهر ده مقفول بالفعل', {'reason': 'period_closed'});
      };
      await open(tester, KpiPeriodsPage(now: now));
      await tester.tap(find.byKey(const ValueKey('kpi-close-2026-04')));
      await settle(tester);
      await tester.tap(find.widgetWithText(ElevatedButton, 'قفل الشهر'));
      await settle(tester);
      expect(find.text('الشهر ده مقفول بالفعل'), findsOneWidget);
      expect(find.byKey(const ValueKey('kpi-reopen-2026-04')), findsOneWidget);
    });

    testWidgets('reopen needs a written reason (≥ 5 characters) and sends it', (tester) async {
      closedApril = true;
      handler = (r) {
        if (r.method == 'GET') return periods(true);
        expect((jsonDecode(r.body) as Map)['reason'], 'تصحيح صفقة');
        closedApril = false;
        return _json({'period': '2026-04-01', 'status': 'open'});
      };
      await open(tester, KpiPeriodsPage(now: now));
      await tester.tap(find.byKey(const ValueKey('kpi-reopen-2026-04')));
      await settle(tester);
      await tester.enterText(find.byKey(const ValueKey('kpi-reopen-reason')), 'لا');
      await tester.pump();
      expect(tester.widget<ElevatedButton>(find.widgetWithText(ElevatedButton, 'فتح الشهر')).onPressed, isNull);
      await tester.enterText(find.byKey(const ValueKey('kpi-reopen-reason')), 'تصحيح صفقة');
      await tester.pump();
      await tester.tap(find.widgetWithText(ElevatedButton, 'فتح الشهر'));
      await settle(tester);
      expect(find.text('تم فتح الشهر'), findsOneWidget);
      expect(find.byKey(const ValueKey('kpi-close-2026-04')), findsOneWidget);
    });

    testWidgets('not authorised (server canManage false): status and history only, no buttons', (tester) async {
      closedApril = true;
      handler = (r) => periods(false);
      await open(tester, KpiPeriodsPage(now: now));
      expect(find.textContaining('عرض فقط'), findsOneWidget);
      expect(find.byKey(const ValueKey('kpi-reopen-2026-04')), findsNothing);
      expect(find.byKey(const ValueKey('kpi-close-2026-05')), findsNothing);
      expect(find.text('مقفول'), findsOneWidget);
    });

    testWidgets('permission refused by the server on close: Arabic message, controls removed after the re-read', (tester) async {
      closedApril = false;
      var manage = true;
      handler = (r) {
        if (r.method == 'GET') return periods(manage);
        manage = false;
        return _err(403, 'forbidden', 'Only the owner or the administrative officer can do this');
      };
      await open(tester, KpiPeriodsPage(now: now));
      await tester.tap(find.byKey(const ValueKey('kpi-close-2026-04')));
      await settle(tester);
      await tester.tap(find.widgetWithText(ElevatedButton, 'قفل الشهر'));
      await settle(tester);
      expect(find.text('ليس لديك صلاحية لهذا الإجراء'), findsOneWidget);
      expect(find.byKey(const ValueKey('kpi-close-2026-05')), findsNothing);
    });

    test('helpers', () {
      expect(kpiClosableMonths(DateTime(2026, 1, 15), count: 2), ['2025-12', '2025-11']);
      expect(kpiMonthLabel('2026-04'), 'أبريل 2026');
      expect(kpiReopenReasonOk('  لا  '), isFalse);
      expect(kpiReopenReasonOk('تصحيح صفقة'), isTrue);
    });
  });
}
