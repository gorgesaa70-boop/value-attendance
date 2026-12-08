// The lead's page layout (Sales Lead Details) and the floating-label fields:
//  - the sections come in the agreed order: client → main actions → temperature → follow-up → other actions
//    (three a row) + «استمارة تعارف» → next follow-up → the lead's data (with its number);
//  - «تعديل» sits in the header beside the X, only for whoever may edit;
//  - only the newest comment shows, «المزيد» opens the rest;
//  - every action stays behind the same permission as before;
//  - the next follow-up reads «weekday dd/MM - hh:mm AM/PM»;
//  - a JphUi field keeps its label inside while empty and floats it on focus / with a value (like the login fields).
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
import 'package:jph_real_estate_hr/jph/pages/leads/lead_page.dart';
import 'package:jph_real_estate_hr/jph/pages/leads/leads_api.dart';
import 'package:jph_real_estate_hr/jph/widgets/jph_form_ui.dart';

http.Response _json(Object b, [int s = 200]) => http.Response.bytes(utf8.encode(jsonEncode(b)), s, headers: {'content-type': 'application/json'});

late Map<String, dynamic> can;
final next = DateTime(DateTime.now().year, 12, 7, 15, 5); // a Monday when the year is 2026; the weekday is checked by name below

Map<String, dynamic> leadAnswer() => {
      'lead': {
        'id': 'L1', 'refNo': 4321, 'fullName': 'عميل تجربة', 'phone': '01000000000', 'stage': 'follow_up', 'kind': 'fresh',
        'rating': 'warm', 'stars': 3, 'nextAt': next.toUtc().toIso8601String(), 'createdAt': '2026-12-01T10:00:00Z',
        'assignedTo': {'id': 'u1', 'name': 'سيلز'}, 'project': {'id': 'p1', 'name': 'مشروع'},
      },
      'can': can,
      'actions': [
        {'id': 'a3', 'byName': 'سيلز', 'comment': 'أحدث تعليق', 'at': '2026-12-06T10:00:00Z', 'replies': []},
        {'id': 'a2', 'byName': 'سيلز', 'comment': 'تعليق أقدم', 'at': '2026-12-05T10:00:00Z', 'replies': []},
        {'id': 'a1', 'byName': 'سيلز', 'comment': 'أول تعليق', 'at': '2026-12-04T10:00:00Z', 'replies': []},
      ],
      'units': [], 'logs': [], 'referrals': [],
    };

final client = MockClient((r) async {
  final p = r.url.path;
  if (p == '/me') return _json({'employee': {'id': 'u1', 'full_name': 'x', 'role_key': 'sales'}, 'permissions': <String>[]});
  if (p == '/leads/meta') return _json({'stages': [], 'projects': [], 'channels': [], 'campaigns': [], 'assignees': [], 'can': {'dealCreate': true}});
  if (p == '/leads/L1') return _json(leadAnswer());
  return _json({});
});

Future<void> open(WidgetTester tester, {double width = 400, bool sheet = true}) async {
  tester.view.physicalSize = Size(width, 4000);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(ChangeNotifierProvider(
    create: (_) => AppController(),
    child: MaterialApp(home: Scaffold(body: LeadPage(leadId: 'L1', sheet: sheet))),
  ));
  for (var i = 0; i < 10; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

double top(WidgetTester tester, Finder f) => tester.getTopLeft(f.first).dy;

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    JphBridge.session = Session(ApiClient(baseUrl: 'http://x', client: client)..token = 'tok');
    LeadsMeta.clear();
    LeadsTr.lang = 'ar';
    can = {'act': true, 'edit': true, 'reserve': true, 'assign': true, 'refer': true, 'log': false};
  });

  testWidgets('the sections come in order: client → main actions → temperature → follow-up → other actions → next → data', (tester) async {
    await open(tester);
    final order = [
      find.byKey(const ValueKey('lead-client')),
      find.byKey(const ValueKey('lead-main-actions')),
      find.byKey(const ValueKey('lead-temperature')),
      find.byKey(const ValueKey('lead-activity')),
      find.byKey(const ValueKey('lead-more-actions')),
      find.byKey(const ValueKey('lead-next')),
      find.byKey(const ValueKey('lead-data')),
    ];
    for (final f in order) {
      expect(f, findsOneWidget);
    }
    for (var i = 1; i < order.length; i++) {
      expect(top(tester, order[i]), greaterThan(top(tester, order[i - 1])), reason: 'section $i comes after section ${i - 1}');
    }
    // the lead's number is kept, in the data at the bottom
    expect(find.descendant(of: order.last, matching: find.text('#4321')), findsOneWidget);
  });

  testWidgets('the phone and its stars are side by side; the X has «تعديل» beside it', (tester) async {
    await open(tester);
    final phone = find.text('01000000000');
    final stars = find.byKey(const ValueKey('lead-stars'));
    expect((tester.getCenter(phone).dy - tester.getCenter(stars).dy).abs(), lessThan(12), reason: 'on one line');
    final edit = find.byKey(const ValueKey('lead-edit'));
    final close = find.byIcon(Icons.close_rounded);
    expect(edit, findsOneWidget);
    expect((tester.getCenter(edit).dy - tester.getCenter(close).dy).abs(), lessThan(1));
    // «تعديل» is no longer one of the buttons of the page
    expect(find.descendant(of: find.byKey(const ValueKey('lead-more-actions')), matching: find.text('تعديل')), findsNothing);
  });

  testWidgets('the main actions take the full width; Call and WhatsApp share a row', (tester) async {
    await open(tester);
    final area = tester.getRect(find.byKey(const ValueKey('lead-main-actions')));
    final add = tester.getRect(find.ancestor(of: find.text('إضافة إجراء'), matching: find.byWidgetPredicate((w) => w is ElevatedButton)));
    expect(add.width, closeTo(area.width, 1));
    final call = tester.getRect(find.ancestor(of: find.text('اتصال'), matching: find.byWidgetPredicate((w) => w is OutlinedButton)));
    final wa = tester.getRect(find.ancestor(of: find.text('واتساب').first, matching: find.byWidgetPredicate((w) => w is OutlinedButton)));
    expect(call.top, closeTo(wa.top, 1));
    expect(call.width + wa.width, greaterThan(area.width - 20));
    // the temperature: three equal thirds of the width
    final temp = tester.getRect(find.byKey(const ValueKey('lead-temperature')));
    expect(temp.width, closeTo(area.width, 1));
  });

  testWidgets('the other actions: three a row (old order), widths follow the labels, then «استمارة تعارف» full width', (tester) async {
    await open(tester);
    Rect r(String t) => tester.getRect(find.ancestor(of: find.text(t), matching: find.byWidgetPredicate((w) => w is OutlinedButton)).first);
    final row1 = ['حجز', 'بيع / إيجار عقار', 'تعيين'];
    final row2 = ['تعيين الإحالة', 'مهمة', 'تحويل العميل'];
    for (final row in [row1, row2]) {
      expect(r(row[0]).top, closeTo(r(row[1]).top, 1));
      expect(r(row[1]).top, closeTo(r(row[2]).top, 1));
    }
    expect(r(row2[0]).top, greaterThan(r(row1[0]).top));
    expect(r('بيع / إيجار عقار').width, greaterThan(r('حجز').width), reason: 'a longer label gets a wider button');
    final area = tester.getRect(find.byKey(const ValueKey('lead-more-actions')));
    expect(r('استمارة تعارف').width, closeTo(area.width, 1));
    expect(r('استمارة تعارف').top, greaterThan(r(row2[0]).top));
  });

  testWidgets('only the newest comment shows; «المزيد» opens the rest and «أقل» closes them', (tester) async {
    await open(tester);
    expect(find.text('أحدث تعليق'), findsOneWidget);
    expect(find.text('تعليق أقدم'), findsNothing);
    final more = find.byKey(const ValueKey('lead-comments-more'));
    expect(find.descendant(of: more, matching: find.textContaining('(2)')), findsOneWidget);
    await tester.tap(more);
    await tester.pump();
    expect(find.text('تعليق أقدم'), findsOneWidget);
    expect(find.text('أول تعليق'), findsOneWidget);
    await tester.tap(more);
    await tester.pump();
    expect(find.text('تعليق أقدم'), findsNothing);
  });

  testWidgets('a swipe on the follow-up moves comments → WhatsApp and back (Arabic: to the right = next)', (tester) async {
    await open(tester);
    final swipe = find.byKey(const ValueKey('lead-activity-swipe'));
    final rtl = Directionality.of(tester.element(swipe)) == TextDirection.rtl;
    bool selected(String label) =>
        tester.widget<ChoiceChip>(find.ancestor(of: find.text(label), matching: find.byType(ChoiceChip)).first).selected;
    expect(selected('التعليقات'), isTrue);
    await tester.fling(find.text('أحدث تعليق'), Offset(rtl ? 300 : -300, 0), 1500);
    await tester.pumpAndSettle();
    expect(selected('واتساب'), isTrue);
    expect(find.text('أحدث تعليق'), findsNothing);
    await tester.fling(swipe, Offset(rtl ? -300 : 300, 0), 1500);
    await tester.pumpAndSettle();
    expect(selected('التعليقات'), isTrue);
  });

  testWidgets('permissions are unchanged: a reader without rights gets no edit / act / assign buttons', (tester) async {
    can = {'act': false, 'edit': false, 'reserve': false, 'assign': false, 'refer': false};
    await open(tester);
    expect(find.byKey(const ValueKey('lead-edit')), findsNothing);
    for (final t in ['إضافة إجراء', 'حجز', 'بيع / إيجار عقار', 'تعيين', 'تعيين الإحالة', 'تحويل العميل']) {
      expect(find.text(t), findsNothing, reason: t);
    }
    expect(find.byKey(const ValueKey('lead-temperature')), findsNothing);
    // what everybody had before stays
    for (final t in ['اتصال', 'مهمة', 'استمارة تعارف']) {
      expect(find.text(t), findsOneWidget, reason: t);
    }
  });

  testWidgets('a wide screen keeps a readable column; the full page has «تعديل» in its header', (tester) async {
    await open(tester, width: 1400, sheet: false);
    expect(find.byKey(const ValueKey('lead-edit')), findsOneWidget);
    expect(tester.getRect(find.byKey(const ValueKey('lead-main-actions'))).width, lessThanOrEqualTo(761));
  });

  for (final lang in ['ar', 'en']) {
    testWidgets('a small phone (320 wide, $lang): nothing overflows', (tester) async {
      LeadsTr.lang = lang;
      await open(tester, width: 320);
      expect(tester.takeException(), isNull);
      expect(find.byKey(const ValueKey('lead-more-actions')), findsOneWidget);
      LeadsTr.lang = 'ar';
    });
  }

  test('the next follow-up reads «weekday dd/MM - hh:mm AM/PM»', () {
    final d = DateTime(DateTime.now().year, 3, 2, 9, 7);
    final days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
    LeadsTr.lang = 'en';
    expect(followUpWhen(d.toIso8601String()), '${days[d.weekday - 1]} 02/03 - 09:07 AM');
    expect(followUpWhen(DateTime(d.year, 12, 7, 15, 5).toIso8601String()), endsWith('07/12 - 03:05 PM'));
    expect(followUpWhen(DateTime(d.year, 12, 7, 0, 30).toIso8601String()), endsWith('12:30 AM'));
    LeadsTr.lang = 'ar';
    expect(followUpWhen(DateTime(d.year, 12, 7, 15, 5).toIso8601String()), endsWith('07/12 - 03:05 م'));
    expect(followUpWhen(null), '--');
  });

  testWidgets('a JphUi field: the label sits inside while empty, floats on focus and with a value', (tester) async {
    final c = TextEditingController();
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(body: Padding(padding: const EdgeInsets.all(20), child: JphUi.input(isDark: false, label: 'اسم العميل', controller: c))),
    ));
    final deco = tester.widget<TextField>(find.byType(TextField)).decoration!;
    expect(deco.labelText, 'اسم العميل');
    expect(deco.floatingLabelBehavior, FloatingLabelBehavior.auto);
    expect(deco.border, isA<OutlineInputBorder>());
    expect((deco.focusedBorder as OutlineInputBorder).borderSide.width, 2);
    final field = tester.getRect(find.byType(InputDecorator));
    double labelY() => tester.getCenter(find.text('اسم العميل')).dy;
    expect(labelY(), closeTo(field.center.dy, 4), reason: 'inside the empty, unfocused field');
    await tester.tap(find.byType(TextField));
    await tester.pumpAndSettle();
    expect(labelY(), lessThan(field.top + 4), reason: 'floated into the border on focus');
    FocusManager.instance.primaryFocus?.unfocus();
    await tester.pumpAndSettle();
    expect(labelY(), closeTo(field.center.dy, 4), reason: 'back inside: still empty');
    c.text = 'أحمد';
    await tester.pumpAndSettle();
    expect(labelY(), lessThan(field.top + 4), reason: 'a value keeps it up');
  });
}
