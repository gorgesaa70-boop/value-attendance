import 'package:flutter/widgets.dart' show BuildContext;

import '../pages/doc_templates/doc_print.dart';

/// The saved custody receipts (عهدة موبايل / كمبيوتر محمول) and client introduction forms (استمارة تعارف) for their
/// templates in قوالب مستندات التطبيق (custody_mobile / custody_laptop / client_intro). The values are the saved form's
/// own data — exactly what the built-in prints on the approved original; a tick box is «☑» or «☐» by the same rule the
/// built-in ticks (custody_receipt_pdf.dart). Until a template is published the built-in original prints as before.

String _s(Object? v) => '${v ?? ''}'.trim();
String _tick(bool on) => on ? '☑' : '☐';

/// custody_mobile / custody_laptop for a saved receipt
String custodyDocType(Map<String, dynamic> receipt) =>
    '${receipt['template'] ?? 'custody_receipt'}' == 'laptop_receipt' ? 'custody_laptop' : 'custody_mobile';

Map<String, dynamic> custodyTemplateValues(Map<String, dynamic> receipt) {
  final d = ((receipt['data'] as Map?) ?? const {}).cast<String, dynamic>();
  final laptop = custodyDocType(receipt) == 'custody_laptop';
  final acc = ((d['accessories'] as List?) ?? const []).map((e) => '$e').toSet();
  final cond = _s(d['condition']);
  return {
    'employee_name': _s(d['employeeName']), 'employee_code': _s(d['employeeCode']), 'job_title': _s(d['jobTitle']),
    'department': _s(d['department']), 'direct_manager': _s(d['directManager']), 'receipt_date': _s(d['receiptDate']),
    if (laptop) ...{'brand': _s(d['brand']), 'serial_no': _s(d['serialNo'])}
    else ...{'brand': _s(d['phoneBrand']), 'imei': _s(d['imei']), 'line_number': _s(d['lineNumber'])},
    'cond_new': _tick(cond == 'new'), 'cond_used_good': _tick(cond == 'used_good'), 'cond_other': _tick(cond == 'other'),
    'condition_other': _s(d['conditionOther']),
    'acc_charger': _tick(acc.contains('charger')), 'acc_cable': _tick(acc.contains('cable')),
    if (!laptop) ...{'acc_case': _tick(acc.contains('case')), 'acc_headset': _tick(acc.contains('headset'))},
    'acc_other': _tick(acc.contains('other')), 'accessories_other': _s(d['accessoriesOther']),
    'sign_employee_name': _s(d['signEmployeeName']), 'sign_date': _s(d['signDate']),
    'custodian_name': _s(d['custodianName']), 'hr_name': _s(d['hrName']),
  };
}

Map<String, dynamic> clientIntroTemplateValues(Map<String, dynamic> form) {
  final d = ((form['data'] as Map?) ?? const {}).cast<String, dynamic>();
  final types = ((d['propertyTypes'] as List?) ?? const []).map((e) => '$e').toSet();
  return {
    'date': _s(d['date']), 'sales_name': _s(d['salesName']), 'client_name': _s(d['clientName']), 'phone': _s(d['phone']),
    'whatsapp': _s(d['whatsapp']), 'job': _s(d['job']), 'residence': _s(d['residence']),
    for (final t in const ['residential', 'commercial', 'administrative', 'medical', 'operational', 'other']) 'pt_$t': _tick(types.contains(t)),
    'property_other': _s(d['propertyOther']),
  };
}

/// the receipt with its published template → true; false: print the built-in original
Future<bool> printCustodyWithTemplate(BuildContext context, Map<String, dynamic> receipt) async {
  if (!docTemplatesPrintHere) return false;
  try {
    return await printWithTemplate(context, custodyDocType(receipt),
        sourceKey: 'custody:${receipt['id'] ?? receipt['number'] ?? ''}',
        title: '${receipt['title'] ?? 'استمارة استلام عهدة'} ${receipt['number'] ?? ''}'.trim(), values: custodyTemplateValues(receipt));
  } catch (_) {
    return false; // the built-in original
  }
}

/// the client introduction form with its published template → true; false: print the built-in original
Future<bool> printClientIntroWithTemplate(BuildContext context, Map<String, dynamic> form) async {
  if (!docTemplatesPrintHere) return false;
  try {
    return await printWithTemplate(context, 'client_intro', sourceKey: 'client_intro:${form['id'] ?? form['number'] ?? ''}',
        title: 'استمارة تعارف رقم ${form['number'] ?? ''}', values: clientIntroTemplateValues(form));
  } catch (_) {
    return false;
  }
}

/// إقرار سرية المعلومات (confidentiality) for its template in قوالب مستندات التطبيق — the saved form's own data
Map<String, dynamic> confidentialityTemplateValues(Map<String, dynamic> form) {
  final d = ((form['data'] as Map?) ?? const {}).cast<String, dynamic>();
  return {
    'employee_name': _s(d['employeeName']), 'national_id': _s(d['nationalId']), 'job_title': _s(d['jobTitle']),
    'department': _s(d['department']), 'start_date': _s(d['startDate']), 'employee_code': _s(d['employeeCode']),
    'sign_employee_name': _s(d['signEmployeeName']), 'sign_date': _s(d['signDate']),
    'official_name': _s(d['officialName']), 'official_title': _s(d['officialTitle']),
  };
}

/// the confidentiality form with its published template → true; false: print the built-in original
Future<bool> printConfidentialityWithTemplate(BuildContext context, Map<String, dynamic> form) async {
  if (!docTemplatesPrintHere) return false;
  try {
    return await printWithTemplate(context, 'confidentiality', sourceKey: 'confidentiality:${form['id'] ?? form['number'] ?? ''}',
        title: '${form['title'] ?? 'إقرار سرية المعلومات'}', values: confidentialityTemplateValues(form));
  } catch (_) {
    return false;
  }
}
