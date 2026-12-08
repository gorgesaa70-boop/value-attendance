// A late day that was deducted: its card opens (the deduction box instead of the working hours) and the
// «خصم التأخير» filter lists it — no exception while building either.
import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:jph_real_estate_hr/core/api.dart';
import 'package:jph_real_estate_hr/core/session.dart';
import 'package:jph_real_estate_hr/jph/services/api_service.dart';
import 'package:jph_real_estate_hr/jph/services/jph_bridge.dart';
import 'package:jph_real_estate_hr/jph/services/app_controller.dart';
import 'package:jph_real_estate_hr/jph/pages/attendance/attendance_expandable_cards.dart';
import 'package:jph_real_estate_hr/jph/pages/attendance/attendance_report_page.dart';
import 'package:jph_real_estate_hr/jph/pages/attendance/attendance_widgets.dart' show Tabs;

Map<String, dynamic> day({num? deduction}) => <String, Object>{
      'date': '2026-11-10', 'workDate': '2026-11-10', 'startTime': '10:40', 'endTime': '18:00', 'startImage': '',
      'endImage': '', 'startLocation': '--', 'endLocation': '--', 'workHours': '07:20', 'lateTime': '00:25',
      'status': 'متأخر', 'projectName': '--', 'projectId': '--', 'breakStart': '--', 'breakEnd': '--',
      'scheduleStart': '10:00', 'scheduleEnd': '18:00', 'outings': const [], 'startForemanName': '--',
      'startForemanId': '--', 'endForemanName': '--', 'endForemanId': '--', 'startCeoConfirm': 'تلقائي',
      'endCeoConfirm': 'تلقائي', 'correctedBy': '', 'lateMinutes': '25',
      if (deduction != null) 'lateDeduction': deduction,
    };

Widget host(Widget child) => ChangeNotifierProvider(
      create: (_) => AppController(),
      child: MaterialApp(home: Scaffold(body: SingleChildScrollView(child: child))),
    );

http.Response _json(Object b, [int s = 200]) => http.Response.bytes(utf8.encode(jsonEncode(b)), s, headers: {'content-type': 'application/json'});

/// the server as it answers today: one late day (deducted), one on-time day, the month's calendar and the payroll
final server = MockClient((r) async {
  switch (r.url.path) {
    case '/me':
      return _json({'employee': {'id': '11111111-1111-1111-1111-111111111111', 'code': 'E1', 'full_name': 'x', 'role_key': 'owner'}, 'permissions': <String>[]});
    case '/attendance/range':
      return _json({'days': [
        {'id': 'a1', 'workDate': '2026-11-10', 'checkIn': '2026-11-10T08:40:00Z', 'checkOut': '2026-11-10T16:00:00Z', 'workedMinutes': 440,
          'lateMinutes': 40, 'isLate': true, 'schedule': {'start': '10:00:00', 'end': '18:00:00'}, 'outings': [], 'hasSelfie': false},
        {'id': 'a2', 'workDate': '2026-11-11', 'checkIn': '2026-11-11T08:00:00Z', 'checkOut': '2026-11-11T16:00:00Z', 'workedMinutes': 480,
          'lateMinutes': 0, 'isLate': false, 'schedule': {'start': '10:00:00', 'end': '18:00:00'}, 'outings': [], 'hasSelfie': false},
      ]});
    case '/attendance':
      return _json({'days': [
        {'date': '2026-11-10', 'status': 'present', 'hourlyPermissionMinutes': 0},
        {'date': '2026-11-11', 'status': 'present', 'hourlyPermissionMinutes': 0},
      ], 'summary': {}});
  }
  if (r.url.path.startsWith('/payroll/employee/')) {
    return _json({'payroll': {'late': {'days': 1, 'minutes': 40, 'amount': 100, 'byDay': [{'date': '2026-11-10', 'minutes': 40, 'amount': 100}]}}});
  }
  return _json({});
});

final now = DateTime.now();
String ymd(int d) => '${now.year}-${now.month.toString().padLeft(2, '0')}-${d.toString().padLeft(2, '0')}';

final pageServer = MockClient((r) async {
  final p = r.url.path;
  if (p == '/me') {
    return _json({'employee': {'id': '11111111-1111-1111-1111-111111111111', 'code': 'E1', 'full_name': 'موظف', 'role_key': 'owner'}, 'permissions': <String>[]});
  }
  if (p == '/employees') {
    return _json({'employees': [{'id': '11111111-1111-1111-1111-111111111111', 'code': 'E1', 'full_name': 'موظف', 'status': 'active', 'role_key': 'sales_employee'}]});
  }
  if (p == '/attendance/range') {
    return _json({'days': [
      {'id': 'a1', 'workDate': ymd(1), 'checkIn': '${ymd(1)}T08:40:00Z', 'checkOut': '${ymd(1)}T16:00:00Z', 'workedMinutes': 440,
        'lateMinutes': 40, 'isLate': true, 'schedule': {'start': '10:00:00', 'end': '18:00:00'}, 'outings': [], 'hasSelfie': false},
    ]});
  }
  if (p == '/attendance') {
    return _json({'days': [{'date': ymd(1), 'status': 'present', 'hourlyPermissionMinutes': 0}],
      'summary': {'attendedDays': 1, 'lateMinutes': 40, 'unapprovedAbsenceDays': 0, 'unpaidAbsenceDays': 0}});
  }
  if (p.startsWith('/payroll/employee/')) {
    return _json({'payroll': {'baseSalary': 6000, 'attendanceSalary': 6000, 'net': 5900, 'late': {'days': 1, 'minutes': 40, 'amount': 100,
      'byDay': [{'date': ymd(1), 'minutes': 40, 'amount': 100}]}, 'absence': {'amount': 0}}});
  }
  return _json({});
});

void main() {
  testWidgets('the whole page: «خصم التأخير» box → the deducted day → open it, no error', (tester) async {
    SharedPreferences.setMockInitialValues({});
    final api = ApiClient(baseUrl: 'http://x', client: pageServer)..token = 'tok';
    JphBridge.session = Session(api)
      ..me = {'id': '11111111-1111-1111-1111-111111111111', 'code': 'E1', 'full_name': 'موظف', 'role_key': 'owner'}
      ..permissions = {'attendance.read_all', 'employee.read_all', 'employee.salary_read'};
    tester.view.physicalSize = const Size(1170, 2532);
    tester.view.devicePixelRatio = 3;
    addTearDown(tester.view.reset);
    final errors = <String>[];
    final old = FlutterError.onError;
    FlutterError.onError = (d) => errors.add('${d.exceptionAsString().split('\n').first}\n'
        '${d.toString().split('\n').where((l) => l.contains('creator') || l.contains('←') || l.contains('error-causing') || l.contains('.dart:')).take(25).join('\n')}');
    Future<void> settle() async {
      for (var i = 0; i < 30; i++) {
        await tester.runAsync(() => Future.delayed(const Duration(milliseconds: 20)));
        await tester.pump(const Duration(milliseconds: 100));
      }
    }
    var boxes = 0, listed = 0, opened = 0;
    try {
      await tester.pumpWidget(ChangeNotifierProvider(create: (_) => AppController(),
          child: const MaterialApp(home: AttendanceReportPage(uid: 'E1', name: 'موظف', role: 'owner'))));
      await settle();
      errors.add('--- after the monthly report');
      final box = find.text('خصم التأخير').evaluate().isNotEmpty ? find.text('خصم التأخير') : find.text('late_deduction');
      boxes = box.evaluate().length;
      if (boxes > 0) {
        await tester.tap(box.first, warnIfMissed: false);
        await settle();
        errors.add('--- after the «خصم التأخير» box');
      }
      listed = find.text(ymd(1)).evaluate().length;
      if (listed > 0) {
        await tester.tap(find.text(ymd(1)).first, warnIfMissed: false);
        await settle();
      }
      opened = find.text('مبلغ الخصم').evaluate().length;
    } finally {
      FlutterError.onError = old;
    }
    // ignore: avoid_print
    for (final e in errors) print('PAGE: $e');
    final real = errors.where((e) => !e.contains('overflowed') && !e.startsWith('---')).toList();
    expect(real, isEmpty);
    expect([boxes > 0, listed > 0, opened], [true, true, 1]);
  }, timeout: const Timeout(Duration(minutes: 2)));

  testWidgets('a horizontal swipe anywhere on the monthly report opens the daily report (and back)', (tester) async {
    SharedPreferences.setMockInitialValues({});
    JphBridge.session = Session(ApiClient(baseUrl: 'http://x', client: pageServer)..token = 'tok')
      ..me = {'id': '11111111-1111-1111-1111-111111111111', 'code': 'E1', 'full_name': 'موظف', 'role_key': 'owner'}
      ..permissions = {'attendance.read_all', 'employee.read_all', 'employee.salary_read'};
    tester.view.physicalSize = const Size(1170, 2532);
    tester.view.devicePixelRatio = 3;
    addTearDown(tester.view.reset);
    Future<void> settle() async {
      for (var i = 0; i < 20; i++) {
        await tester.runAsync(() => Future.delayed(const Duration(milliseconds: 20)));
        await tester.pump(const Duration(milliseconds: 100));
      }
    }
    final old = FlutterError.onError;
    FlutterError.onError = (d) {
      if (!d.exceptionAsString().contains('overflowed')) old?.call(d);
    };
    try {
      await tester.pumpWidget(ChangeNotifierProvider(create: (_) => AppController(),
          child: const MaterialApp(home: AttendanceReportPage(uid: 'E1', name: 'موظف', role: 'owner'))));
      await settle();
      bool monthly() => tester.widget<Tabs>(find.byType(Tabs)).isMonthly;
      final swipe = find.byKey(const ValueKey('report-swipe'));
      expect(monthly(), isTrue);
      await tester.fling(swipe, const Offset(300, 0), 1500);
      await settle();
      expect(monthly(), isFalse); // the daily report
      await tester.fling(swipe, const Offset(-300, 0), 1500);
      await settle();
      expect(monthly(), isTrue);
    } finally {
      FlutterError.onError = old;
    }
  }, timeout: const Timeout(Duration(minutes: 2)));

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    final api = ApiClient(baseUrl: 'http://x', client: server)..token = 'tok';
    JphBridge.session = Session(api)
      ..me = {'id': '11111111-1111-1111-1111-111111111111', 'code': 'E1', 'full_name': 'x', 'role_key': 'owner'};
  });

  testWidgets('end to end: the daily report from the server, the deducted day opens with its deduction', (tester) async {
    final res = await tester.runAsync(() => ApiService.post({'action': 'attendance_report_daily_expanded',
        'uid': '11111111-1111-1111-1111-111111111111', 'from': '2026-11-01', 'to': '2026-11-11'}));
    expect(res!['success'], isTrue, reason: '$res');
    final days = List<Map<String, dynamic>>.from(res['days'] as List);
    final late = days.firstWhere((d) => d['workDate'] == '2026-11-10');
    expect(late['lateDeduction'], 100);
    // the «خصم التأخير» filter
    final shown = days.where((d) => dayMatches('late_deduction', '${d['status'] ?? ''}',
        lateMinutes: int.tryParse('${d['lateMinutes'] ?? 0}') ?? 0, lateDeduction: (d['lateDeduction'] as num?) ?? 0)).toList();
    expect(shown.map((d) => d['workDate']), ['2026-11-10']);
    for (final expandedKey in ['2026-11-10', 'none']) {
      await tester.pumpWidget(host(AttendanceExpandableCards(
          days: shown, isDark: false, expandedCards: {expandedKey: true}, onToggle: (_) {})));
      await tester.pump(const Duration(milliseconds: 600));
      expect(tester.takeException(), isNull);
    }
    expect(find.text('خصم التأخير'), findsNothing, reason: 'collapsed');
    await tester.pumpWidget(host(AttendanceExpandableCards(days: days, isDark: false, expandedCards: const {'2026-11-10': true}, onToggle: (_) {})));
    await tester.pump(const Duration(milliseconds: 600));
    expect(tester.takeException(), isNull);
    expect(find.text('خصم التأخير'), findsOneWidget);
  });

  for (final amount in <num>[15.63, 50]) {
    testWidgets('a deducted late day ($amount) opens with its deduction', (tester) async {
      final expanded = <String, bool>{'2026-11-10': true};
      await tester.pumpWidget(host(AttendanceExpandableCards(
          days: [day(deduction: amount)], isDark: false, expandedCards: expanded, onToggle: (_) {})));
      await tester.pump(const Duration(milliseconds: 600));
      expect(tester.takeException(), isNull);
      expect(find.text('خصم التأخير'), findsOneWidget);
      expect(find.textContaining('ج.م'), findsWidgets);
      expect(find.text('مواعيد العمل'), findsNothing);
    });
  }

  testWidgets('a late day without a deduction keeps the working hours', (tester) async {
    await tester.pumpWidget(host(AttendanceExpandableCards(
        days: [day()], isDark: false, expandedCards: const {'2026-11-10': true}, onToggle: (_) {})));
    await tester.pump(const Duration(milliseconds: 600));
    expect(tester.takeException(), isNull);
    expect(find.text('مواعيد العمل'), findsOneWidget);
  });

  testWidgets('the «خصم التأخير» filter lists the deducted day', (tester) async {
    final days = [day(deduction: 15.63), {...day(), 'workDate': '2026-11-11', 'date': '2026-11-11'}];
    final shown = days.where((d) => dayMatches('late_deduction', '${d['status']}',
        lateMinutes: int.tryParse('${d['lateMinutes']}') ?? 0, lateDeduction: (d['lateDeduction'] as num?) ?? 0)).toList();
    expect(shown.length, 1);
    await tester.pumpWidget(host(AttendanceExpandableCards(
        days: shown, isDark: false, expandedCards: const {}, onToggle: (_) {}, header: const Text('أيام خصم التأخير'))));
    await tester.pump(const Duration(milliseconds: 600));
    expect(tester.takeException(), isNull);
  });
}
