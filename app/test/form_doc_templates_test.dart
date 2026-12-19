import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:jph_real_estate_hr/core/api.dart';
import 'package:jph_real_estate_hr/core/session.dart';
import 'package:jph_real_estate_hr/jph/pages/form_templates/form_templates_page.dart';
import 'package:jph_real_estate_hr/jph/services/app_controller.dart';
import 'package:jph_real_estate_hr/jph/services/jph_bridge.dart';
import 'package:jph_real_estate_hr/jph/widgets/app_menu.dart';
import 'package:jph_real_estate_hr/jph/forms/form_doc_templates.dart';
import 'package:jph_real_estate_hr/jph/forms/unit_quote_pdf.dart';

/// قوالب مستندات التطبيق: the price quote, the custody receipts and the client introduction hand their templates
/// exactly what the built-in prints — keyed as the registry's fields (api/src/lib/app-doc-types.ts), every figure
/// computed here by the same code as the built-in PDF, nothing the template could change.
void main() {
  test('price quote, installments: the built-in figures, written as the PDF writes them; no cash / rental parts', () {
    final q = UnitQuote(unitName: 'شقة دور 3 A12', project: 'النخيل', area: 120, meterPrice: 45000, total: 5400000);
    final v = q.templateValues(company: 'Value');
    expect(v['plan_installments'], '1');
    expect(v.containsKey('plan_cash') || v.containsKey('plan_rental'), isFalse);
    expect(v['price'], '5,400,000 مليون');
    expect(v['down'], '${quoteGroup(q.down)} ${quoteUnitWord(q.down)}');
    expect(v['remaining'], '4,320,000 مليون');
    expect(v['plan_title'], 'خطة التقسيط (على 3 سنوات - عدد 12 قسط)');
    expect(v['installment'], '360,000 ألف');
    expect(v['monthly'], '120,000 ألف');
    expect(v['installment_label'], 'القسط كل 3 شهور (قسط ربع سنوي)');
    expect(v['quote_subtitle'], 'النخيل');
    q.secondPct = 0;
    final w = q.templateValues(company: 'Value');
    expect([w['second'], w['second_label']], ['', ''], reason: 'no second payment: its row is left out, as in the built-in');
  });

  test('price quote, cash and rental', () {
    final cash = UnitQuote.listing({'kind': 'resale', 'title': 'فيلا', 'area': 300, 'price': 9000000, 'address': 'الشيخ زايد'});
    final c = cash.templateValues(company: 'Value');
    expect([c['plan_cash'], c['cash_total'], c['quote_subtitle'], c['unit_label'], c['price_label']], ['1', '9,000,000 مليون', 'إعادة بيع', 'بيان العقار', 'السعر']);
    expect(c.containsKey('down'), isFalse);
    final r = UnitQuote.listing({'kind': 'rental', 'title': 'شقة', 'area': 90, 'price': 15000})
      ..rentEveryMonths = 3
      ..insuranceMonths = 2;
    final x = r.templateValues(company: 'Value');
    expect([x['plan_rental'], x['rent_every_label'], x['rent_payment'], x['insurance_label'], x['insurance'], x['first_payment'], x['yearly_rent'], x['meter_price']],
        ['1', 'الدفع كل 3 شهور', '45,000 ألف', 'التأمين (شهرين)', '30,000 ألف', '75,000 ألف', '180,000 ألف', '']);
  });

  test('custody receipts: the saved data and the ticks of the built-in (mobile / laptop)', () {
    final m = custodyTemplateValues({'template': 'custody_receipt', 'data': {
      'employeeName': 'أحمد', 'employeeCode': '7', 'receiptDate': '2026-12-03', 'phoneBrand': 'Samsung', 'imei': '35', 'lineNumber': '010',
      'condition': 'used_good', 'accessories': ['charger', 'headset'], 'signDate': '2026-12-03', 'hrName': 'هبة'}});
    expect(custodyDocType({'template': 'custody_receipt'}), 'custody_mobile');
    expect([m['brand'], m['imei'], m['line_number'], m['cond_used_good'], m['cond_new'], m['acc_charger'], m['acc_headset'], m['acc_case']],
        ['Samsung', '35', '010', '☑', '☐', '☑', '☑', '☐']);
    expect(m.keys.toSet(), {'employee_name', 'employee_code', 'job_title', 'department', 'direct_manager', 'receipt_date', 'brand', 'imei', 'line_number',
      'cond_new', 'cond_used_good', 'cond_other', 'condition_other', 'acc_charger', 'acc_cable', 'acc_case', 'acc_headset', 'acc_other',
      'accessories_other', 'sign_employee_name', 'sign_date', 'custodian_name', 'hr_name'});
    final l = custodyTemplateValues({'template': 'laptop_receipt', 'data': {'brand': 'Dell', 'serialNo': 'SN1', 'condition': 'new', 'accessories': ['cable']}});
    expect(custodyDocType({'template': 'laptop_receipt'}), 'custody_laptop');
    expect([l['brand'], l['serial_no'], l['cond_new'], l['acc_cable'], l.containsKey('imei'), l.containsKey('acc_headset')], ['Dell', 'SN1', '☑', '☑', false, false]);
  });

  test('client introduction: the saved data and the property-type ticks', () {
    final v = clientIntroTemplateValues({'data': {'date': '2026-12-01', 'salesName': 'محمود', 'clientName': 'خالد', 'phone': '010', 'whatsapp': '011',
      'job': 'مهندس', 'residence': 'التجمع', 'propertyTypes': ['residential', 'medical'], 'propertyOther': ''}});
    expect([v['pt_residential'], v['pt_medical'], v['pt_commercial'], v['pt_other'], v['client_name'], v['sales_name']], ['☑', '☑', '☐', '☐', 'خالد', 'محمود']);
  });

  test('confidentiality: the saved data, keyed as the registry\'s fields', () {
    final v = confidentialityTemplateValues({'data': {'employeeName': 'أحمد', 'nationalId': '29001011234567', 'jobTitle': 'سيلز', 'department': 'المبيعات',
      'startDate': '2026-01-15', 'employeeCode': 'E1', 'signEmployeeName': 'أحمد', 'signDate': '2026-12-19', 'officialName': 'مروة', 'officialTitle': 'HR'}});
    expect(v, {'employee_name': 'أحمد', 'national_id': '29001011234567', 'job_title': 'سيلز', 'department': 'المبيعات', 'start_date': '2026-01-15',
      'employee_code': 'E1', 'sign_employee_name': 'أحمد', 'sign_date': '2026-12-19', 'official_name': 'مروة', 'official_title': 'HR'});
  });

  group('قوالب الاستمارات', () {
    setUp(() => SharedPreferences.setMockInitialValues({}));
    void as(Set<String> perms) {
      final api = ApiClient(baseUrl: 'http://x', client: MockClient((_) async => http.Response('{}', 200)))..token = 'tok';
      JphBridge.session = Session(api)..permissions = perms;
    }

    Future<void> open(WidgetTester t) async {
      t.view.physicalSize = const Size(1200, 2400);
      t.view.devicePixelRatio = 2;
      addTearDown(t.view.reset);
      await t.pumpWidget(ChangeNotifierProvider(create: (_) => AppController(),
          child: const MaterialApp(home: FormTemplatesPage())));
      await t.pump(const Duration(milliseconds: 300));
    }

    testWidgets('one menu entry; both parts for whoever holds both keys', (t) async {
      as({'forms.templates.view', 'doc_templates.view'});
      final keys = AppMenu.formItems().map((e) => e.key).toList();
      expect(keys.contains('form_templates'), isTrue);
      expect(keys.contains('project_forms') || keys.contains('doc_templates'), isFalse, reason: 'Project Forms sit inside Form Templates');
      await open(t);
      expect(find.text('قوالب الاستمارات'), findsOneWidget);
      expect(find.text('استمارات مشاريع'), findsOneWidget);
      expect(find.text('استمارات ومستندات التطبيق'), findsOneWidget);
    });

    testWidgets('each part only with its own keys; none → no menu entry', (t) async {
      as({'doc_templates.view'});
      await open(t);
      expect(find.text('استمارات مشاريع'), findsNothing);
      expect(find.text('استمارات ومستندات التطبيق'), findsOneWidget);
      as({});
      expect(AppMenu.formItems().any((e) => e.key == 'form_templates'), isFalse);
    });
  });
}
