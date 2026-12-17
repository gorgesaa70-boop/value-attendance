// One way out to a client who wrote to the company's WhatsApp number (2026-12-17): while its 24 hours are open the lead
// answers from the company's number only — the green «رسالة واتساب», which opens the salesman's OWN WhatsApp, is not there,
// and the page's «واتساب» opens the reply box. When it closes the green button is back, and a ready message names the
// company he wrote to, not the office's general name.
import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:jph_real_estate_hr/core/api.dart';
import 'package:jph_real_estate_hr/core/session.dart';
import 'package:jph_real_estate_hr/jph/services/app_controller.dart';
import 'package:jph_real_estate_hr/jph/services/jph_bridge.dart';
import 'package:jph_real_estate_hr/jph/pages/leads/lead_page.dart';
import 'package:jph_real_estate_hr/jph/pages/leads/leads_api.dart';

http.Response _json(Object b) => http.Response.bytes(utf8.encode(jsonEncode(b)), 200, headers: {'content-type': 'application/json'});

List<Map<String, dynamic>> replies = [];
final written = <Map<String, dynamic>>[]; // what was kept in the lead's WhatsApp tab

final client = MockClient((r) async {
  final p = r.url.path;
  if (p == '/me') return _json({'employee': {'id': 'u1', 'full_name': 'x', 'role_key': 'sales'}, 'permissions': <String>[]});
  if (p == '/leads/meta') return _json({'stages': [], 'projects': [], 'channels': [], 'campaigns': [], 'assignees': [], 'can': {}});
  if (p == '/leads/templates') return _json({'companyName': 'Value Square', 'templates': [{'id': 't1', 'name': 'أول رسالة', 'body': 'معاك {السيلز} من {الشركة}'}]});
  if (p == '/leads/L1/whatsapp') {
    if (r.method == 'POST') written.add(jsonDecode(r.body) as Map<String, dynamic>);
    return _json({'messages': [], 'replies': replies});
  }
  if (p == '/leads/L1') {
    return _json({
      'lead': {'id': 'L1', 'refNo': 1, 'fullName': 'عميل', 'phone': '01000000000', 'stage': 'fresh', 'kind': 'fresh', 'assignedTo': {'id': 'u1', 'name': 'سيلز'}},
      'can': {'act': true}, 'actions': [], 'units': [], 'logs': [], 'referrals': [],
    });
  }
  return _json({});
});

Map<String, dynamic> conversation({required bool open}) => {
      'conversationId': 'c1', 'company': 'Value Group', 'number': '+1', 'open': open, 'reason': open ? null : 'window_closed',
      'openUntil': DateTime.now().add(Duration(hours: open ? 20 : -1)).toUtc().toIso8601String(),
    };

final green = find.text('رسالة واتساب');
final box = find.byKey(const ValueKey('wa-reply'));
final mainButton = find.descendant(of: find.byKey(const ValueKey('lead-main-actions')), matching: find.text('واتساب'));
final tab = find.descendant(of: find.byKey(const ValueKey('lead-activity')), matching: find.text('واتساب'));

Future<void> settle(WidgetTester tester) async {
  for (var i = 0; i < 12; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

Future<void> openLead(WidgetTester tester) async {
  tester.view.physicalSize = const Size(420, 4000);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(ChangeNotifierProvider(
    create: (_) => AppController(),
    child: const MaterialApp(home: Scaffold(body: LeadPage(leadId: 'L1', sheet: true))),
  ));
  await settle(tester);
}

/// the page has a 30-second timer while the reply box is on the screen
Future<void> close(WidgetTester tester) => tester.pumpWidget(const SizedBox());

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    JphBridge.session = Session(ApiClient(baseUrl: 'http://x', client: client)..token = 'tok');
    LeadsMeta.clear();
    LeadsTr.lang = 'ar';
    replies = [];
    written.clear();
  });

  testWidgets('the company number can answer: the tab has the reply box and no way to the salesman\'s own WhatsApp', (tester) async {
    replies = [conversation(open: true)];
    await openLead(tester);
    await tester.tap(tab);
    await settle(tester);
    expect(box, findsOneWidget);
    expect(green, findsNothing);
    await close(tester);
  });

  testWidgets('the company number can answer: the page\'s «واتساب» opens the reply box, not WhatsApp', (tester) async {
    replies = [conversation(open: true)];
    await openLead(tester);
    expect(box, findsNothing);
    await tester.tap(mainButton);
    await settle(tester);
    expect(box, findsOneWidget);
    expect(find.text('أول رسالة'), findsNothing, reason: 'no ready messages sheet');
    expect(written, isEmpty);
    await close(tester);
  });

  testWidgets('closed after 24 hours: the green button is back, and the message names the company he wrote to', (tester) async {
    final opened = <MethodCall>[];
    const launcher = MethodChannel('plugins.flutter.io/url_launcher');
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(launcher, (c) async {
      opened.add(c);
      return true;
    });
    addTearDown(() => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(launcher, null));
    replies = [conversation(open: false)];
    await openLead(tester);
    await tester.tap(tab);
    await settle(tester);
    expect(green, findsOneWidget);
    expect(box, findsNothing);
    await tester.tap(mainButton);
    await settle(tester);
    await tester.tap(find.text('أول رسالة'));
    await settle(tester);
    expect(written.single['body'], 'معاك سيلز من Value Group');
    expect(opened, isNotEmpty);
    await close(tester);
  });

  testWidgets('a client who never wrote to a company number: as before, with the office\'s name', (tester) async {
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(const MethodChannel('plugins.flutter.io/url_launcher'), (c) async => true);
    await openLead(tester);
    await tester.tap(tab);
    await settle(tester);
    expect(green, findsOneWidget);
    await tester.tap(mainButton);
    await settle(tester);
    await tester.tap(find.text('أول رسالة'));
    await settle(tester);
    expect(written.single['body'], 'معاك سيلز من Value Square');
    await close(tester);
  });
}
