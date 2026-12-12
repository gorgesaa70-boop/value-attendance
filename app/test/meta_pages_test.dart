// The agency «إعلانات Meta» screen and the office «Meta للشركات» screen follow the server and only READ Meta:
//  • the connection state, the campaigns and their delivery (an ACTIVE campaign whose ad sets are all paused is shown
//    stopped, in Arabic), budget and spend apart, the stop and its basis, the operating time marked approximate;
//  • opening them sends GET requests only — no publish, pause, resume or budget call exists;
//  • a refusal from the server (403) is shown, not an empty screen.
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
import 'package:jph_real_estate_hr/jph/pages/partner/meta_ads_page.dart';
import 'package:jph_real_estate_hr/jph/pages/leads/meta_agencies_office_page.dart';

http.Response _json(Object b, [int s = 200]) => http.Response.bytes(utf8.encode(jsonEncode(b)), s, headers: {'content-type': 'application/json'});

late http.Response Function(http.Request r) handler;
final requests = <http.Request>[];

Widget host(Widget child) => ChangeNotifierProvider(create: (_) => AppController(), child: MaterialApp(home: child));

Future<void> settle(WidgetTester tester) async {
  for (var i = 0; i < 15; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

Future<void> tab(WidgetTester tester, String label) async {
  await tester.ensureVisible(find.text(label));
  await tester.pump();
  await tester.tap(find.text(label));
  await settle(tester);
}

Future<void> open(WidgetTester tester, Widget w, {Size size = const Size(1200, 4000)}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 2;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(host(w));
  await settle(tester);
}

/// one Meta campaign as GET /partner/meta-ads/campaigns(/:id) returns it (campaignSummaries)
final campaign = {
  'id': 'c1', 'name': 'Nile A', 'metaCampaignId': '41001', 'objective': 'OUTCOME_LEADS',
  'company': {'id': 'co1', 'name': 'شركة أ'}, 'current': true, 'externalAccess': 'ok', 'superseded': false, 'lastSyncedAt': '2026-12-15T12:00:00.000Z',
  'adAccount': {'id': 'a1', 'externalId': '3001', 'name': 'Ads 3001', 'currency': 'EGP'}, 'pages': ['5001'],
  'status': {'metaStatus': 'ACTIVE', 'effectiveStatus': 'ACTIVE', 'delivery': 'ADSETS_PAUSED', 'running': false},
  'linkedCampaign': {'id': 'lc1', 'name': 'النيل — أ', 'active': true, 'project': {'id': 'p1', 'name': 'مشروع النيل'}, 'channel': {'id': 'ch1', 'name': 'فيسبوك'}},
  'budget': {'currency': 'EGP', 'level': 'campaign', 'daily': {'minor': 50000, 'amount': 500}, 'lifetime': null, 'adSets': []},
  'spend': {'byCurrency': [{'currency': 'EGP', 'amount': 1234.5, 'daysReported': 3}], 'from': '2026-12-10', 'through': '2026-12-14', 'complete': true},
  'start': {'at': '2026-12-10T08:00:00.000Z', 'basis': 'meta_start_time'}, 'createdOnMeta': '2026-12-01T12:00:00.000Z', 'scheduledStop': null,
  'stop': {'at': '2026-12-15T12:00:00.000Z', 'basis': 'observed', 'status': 'ADSETS_PAUSED'},
  'runs': [{'startedAt': '2026-12-10T08:00:00.000Z', 'startBasis': 'meta_start_time', 'stoppedAt': '2026-12-15T12:00:00.000Z', 'stopBasis': 'observed', 'stopStatus': 'ADSETS_PAUSED'}],
  'operating': {'ms': 446400000, 'days': 5.17, 'approximate': true, 'running': false},
  'leads': {'count': 12, 'lastAt': '2026-12-15T11:00:00.000Z', 'attributedElsewhere': 0, 'checkpoint': '2026-12-15T12:00:00.000Z'},
};

const can = {'connection.view': true, 'connection.manage': true, 'assets.view': true, 'assets.assign': true, 'campaign.view': true,
  'campaign.import': true, 'campaign.link': true, 'insights.view': true, 'jobs.view': true};

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    requests.clear();
    final client = MockClient((r) async {
      requests.add(r);
      return handler(r);
    });
    final api = ApiClient(baseUrl: 'http://x', client: client)..token = 'tok';
    JphBridge.session = Session(api)..permissions = {'leads.config'};
  });

  group('agency «إعلانات Meta»', () {
    testWidgets('not connected: the state in Arabic and the connect button; nothing but GET sent', (tester) async {
      handler = (r) => r.url.path == '/partner/meta-ads/connection'
          ? _json({'configured': true, 'connected': false, 'status': 'not_connected', 'can': can})
          : _json({'campaigns': [], 'assets': []});
      await open(tester, const MetaAdsPage());
      expect(find.text('مش متربط'), findsOneWidget);
      expect(find.text('اربط Meta'), findsOneWidget);
      expect(requests.where((r) => r.method != 'GET'), isEmpty);
    });

    testWidgets('campaigns: every ad set paused reads «stopped» in Arabic; the detail keeps budget, spend, stop and duration apart', (tester) async {
      handler = (r) => switch (r.url.path) {
            '/partner/meta-ads/connection' => _json({'configured': true, 'connected': true, 'status': 'active', 'can': can}),
            '/partner/meta-ads/campaigns' => _json({'campaigns': [campaign]}),
            '/partner/meta-ads/campaigns/c1' => _json({'campaign': campaign, 'ads': [{'metaAdId': '43001', 'metaAdsetId': '42001', 'name': 'Nile A / ad', 'effectiveStatus': 'ARCHIVED'}]}),
            _ => _json({'assets': [], 'campaigns': []}),
          };
      await open(tester, const MetaAdsPage());
      await tab(tester, 'الحملات');
      expect(find.text('Nile A'), findsWidgets);
      expect(find.text('كل المجموعات الإعلانية موقوفة'), findsWidgets);
      await tester.tap(find.text('Nile A').first);
      await settle(tester);
      // Meta's own status and what actually delivers, both shown
      expect(find.text('شغالة'), findsWidgets);
      expect(find.text('التشغيل الفعلي'), findsOneWidget);
      expect(find.textContaining('متلاحظ وقت المزامنة'), findsWidgets);
      expect(find.textContaining('تقريبي'), findsWidgets);
      expect(find.text('الميزانية (من Meta)'), findsOneWidget);
      // read only: no publish / pause / resume / budget control, and only GET requests
      for (final w in ['نشر', 'إيقاف الحملة', 'تشغيل الحملة', 'تعديل الميزانية']) {
        expect(find.text(w), findsNothing);
      }
      expect(requests.where((r) => r.method != 'GET'), isEmpty);
    });

    testWidgets('small phone (360 wide): the campaign list lays out without overflow', (tester) async {
      handler = (r) => r.url.path == '/partner/meta-ads/connection'
          ? _json({'configured': true, 'connected': true, 'status': 'active', 'can': can})
          : _json({'campaigns': [campaign], 'assets': []});
      await open(tester, const MetaAdsPage(), size: const Size(720, 1600));
      await tab(tester, 'الحملات');
      expect(tester.takeException(), isNull, reason: 'no overflow at 360 logical pixels');
      expect(find.text('Nile A'), findsWidgets);
    });

    testWidgets('the server refuses (403): the permission message, not an empty screen', (tester) async {
      handler = (r) => _json({'error': {'code': 'forbidden', 'message': 'دورك في الشركة مش بيسمح بده'}}, 403);
      await open(tester, const MetaAdsPage());
      expect(find.text('ليس لديك صلاحية لهذا الإجراء'), findsOneWidget);   // the app's message for a 403
    });
  });

  group('office «Meta للشركات»', () {
    testWidgets('every agency\'s campaigns, delivery in Arabic; GET only', (tester) async {
      handler = (r) => r.url.path == '/integrations/meta/campaign-report' ? _json({'campaigns': [campaign]}) : _json({'pages': [], 'portfolios': [], 'conflicts': []});
      await open(tester, const MetaAgenciesOfficePage());
      await tab(tester, 'حملات الشركات');
      expect(find.text('Nile A'), findsOneWidget);
      expect(find.textContaining('كل المجموعات الإعلانية موقوفة'), findsOneWidget);
      expect(requests.where((r) => r.method != 'GET'), isEmpty);
    });

    testWidgets('the server refuses (403): the permission message is shown', (tester) async {
      handler = (r) => _json({'error': {'code': 'forbidden', 'message': 'مش مسموح'}}, 403);
      await open(tester, const MetaAgenciesOfficePage());
      expect(find.text('ليس لديك صلاحية لهذا الإجراء'), findsWidgets);
    });
  });
}
