import 'dart:ui' as ui;

import 'package:flutter/material.dart' hide Text;
import 'package:pdf/pdf.dart';
import 'package:printing/printing.dart';
import 'package:jph_real_estate_hr/jph/widgets/app_pdf_preview.dart';
import 'package:provider/provider.dart';

import '../pages/cash/cash_page.dart' show cashList;
import '../services/api_service.dart';
import '../services/app_controller.dart';
import '../widgets/app_background.dart';
import '../widgets/jph_form_ui.dart';
import '../widgets/swipe_tabs.dart';
import 'custody_receipt_page.dart' show CustodyReceiptPage;
import 'custody_receipt_pdf.dart';
import 'form_doc_templates.dart';
import 'form_delete.dart';
import '../widgets/glass_ui.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

Future<Map<String, dynamic>> _get(String path, [Map<String, dynamic> q = const {}]) =>
    ApiService.post({'action': 'cash_get', 'path': path, 'query': q});
Future<Map<String, dynamic>> _post(String path, Map<String, dynamic> body, {String? ok}) =>
    ApiService.post({'action': 'cash_post', 'path': path, 'body': body, 'ok': ok});

String _iso(DateTime d) => '${d.year}-${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}';
String _show(String iso) {
  final d = DateTime.tryParse(iso);
  return d == null ? '--' : '${d.day.toString().padLeft(2, '0')}/${d.month.toString().padLeft(2, '0')}/${d.year}';
}

/// ١٢٣ → 123 (the national ID is kept in Latin digits)
String _latinDigits(String s) => s.replaceAllMapped(RegExp('[٠-٩]'), (m) => '${m[0]!.codeUnitAt(0) - 0x660}');

/// الاستمارات ← سرية المعلومات: إقرار وتعهد بالمحافظة على سرية المعلومات.
/// Built like استلام عهدة: the employee's data is filled from the system, the rest of the original prints exactly as
/// approved (four pages, template confidentiality v1). Signatures, the fingerprint and the stamp are done by hand.
class ConfidentialityPage extends StatelessWidget {
  const ConfidentialityPage({super.key});

  static bool get canUse => CustodyReceiptPage.canUse;

  @override
  Widget build(BuildContext context) {
    return Consumer<AppController>(builder: (context, app, _) {
      final isDark = app.isDark;
      return AppBackground(
        child: Directionality(
          textDirection: ui.TextDirection.rtl,
          child: Scaffold(
            backgroundColor: Colors.transparent,
            body: SafeArea(
              child: Column(children: [
                JphUi.header(context, isDark: isDark, isRTL: true, title: 'سرية المعلومات'),
                Expanded(
                  child: SwipeTabs(
                    isDark: isDark,
                    tabs: [
                      if (canUse) ('استمارة جديدة', Icons.note_add_rounded),
                      ('الاستمارات السابقة', Icons.folder_open_rounded),
                    ],
                    pages: [
                      if (canUse) _NewForm(isDark: isDark),
                      _History(isDark: isDark),
                    ],
                  ),
                ),
              ]),
            ),
          ),
        ),
      );
    });
  }
}

Future<void> _print(BuildContext context, Map<String, dynamic> f) async {
  if (await printConfidentialityWithTemplate(context, f) || !context.mounted) return;
  await Navigator.push(context, MaterialPageRoute(builder: (_) => ConfidentialityPreview(form: f)));
}

// ============================================================================ new form
class _NewForm extends StatefulWidget {
  final bool isDark;
  const _NewForm({required this.isDark});

  @override
  State<_NewForm> createState() => _NewFormState();
}

class _NewFormState extends State<_NewForm> {
  List<Map<String, dynamic>> _people = [];
  String? _employeeId;
  bool _loadingPrefill = false, _saving = false;
  DateTime? _startDate;
  DateTime _signDate = DateTime.now();

  final _name = TextEditingController(), _nid = TextEditingController(), _job = TextEditingController(),
      _dept = TextEditingController(), _code = TextEditingController(), _signName = TextEditingController(),
      _official = TextEditingController(), _officialTitle = TextEditingController();

  List<TextEditingController> get _all => [_name, _nid, _job, _dept, _code, _signName, _official, _officialTitle];

  @override
  void initState() {
    super.initState();
    _loadPeople();
  }

  @override
  void dispose() {
    for (final c in _all) {
      c.dispose();
    }
    super.dispose();
  }

  Future<void> _loadPeople() async {
    final r = await ApiService.post({'action': 'getActiveEmployees'});
    if (!mounted) return;
    setState(() => _people = ((r['employees'] as List?) ?? const []).whereType<Map>()
        .map((m) => <String, dynamic>{'id': '${m['id']}', 'name': '${m['name']}'}).toList());
  }

  Future<void> _pickEmployee() async {
    final v = await JphUi.sheet<String>(context, widget.isDark, 'اختار الموظف',
        [for (final p in _people) ('${p['id']}', '${p['name']}', Icons.person_outline_rounded)],
        selected: _employeeId, icon: Icons.badge_rounded, people: true);
    if (v == null) return;
    setState(() {
      _employeeId = v;
      _loadingPrefill = true;
    });
    final r = await _get('/forms/confidentiality/prefill/$v');
    if (!mounted) return;
    final p = (r['prefill'] as Map?) ?? const {};
    setState(() {
      _loadingPrefill = false;
      _name.text = '${p['employeeName'] ?? ''}';
      _code.text = '${p['employeeCode'] ?? ''}';
      _job.text = '${p['jobTitle'] ?? ''}';
      _dept.text = '${p['department'] ?? ''}';
      _startDate = DateTime.tryParse('${p['startDate'] ?? ''}');
      _nid.clear();
      _signName.text = _name.text;
    });
  }

  Future<void> _pickDate(bool start) async {
    final d = await showDatePicker(
      context: context,
      initialDate: start ? (_startDate ?? DateTime.now()) : _signDate,
      firstDate: DateTime(2000),
      lastDate: DateTime(2040),
      locale: const Locale('ar'),
    );
    if (d != null) setState(() => start ? _startDate = d : _signDate = d);
  }

  Map<String, dynamic> get _data => {
        'employeeName': _name.text.trim(), 'nationalId': _latinDigits(_nid.text.replaceAll(RegExp(r'\s+'), '')),
        'jobTitle': _job.text.trim(), 'department': _dept.text.trim(),
        'startDate': _startDate == null ? '' : _iso(_startDate!), 'employeeCode': _code.text.trim(),
        'signEmployeeName': _signName.text.trim(), 'signDate': _iso(_signDate),
        'officialName': _official.text.trim(), 'officialTitle': _officialTitle.text.trim(),
      };

  Future<void> _save() async {
    String? err;
    final nid = _data['nationalId'] as String;
    if (_employeeId == null) {
      err = 'اختار الموظف';
    } else if (_name.text.trim().isEmpty) {
      err = 'اكتب اسم الموظف';
    } else if (nid.isNotEmpty && !RegExp(r'^\d{14}$').hasMatch(nid)) {
      err = 'الرقم القومي 14 رقم';
    }
    if (err != null) {
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(err), backgroundColor: Ar.red));
      return;
    }
    setState(() => _saving = true);
    final r = await _post('/forms/confidentiality', {'employeeId': _employeeId, 'data': _data}, ok: 'اتحفظت الاستمارة ✅');
    if (!mounted) return;
    setState(() => _saving = false);
    JphUi.toast(context, r);
    if (r['success'] == true && r['form'] is Map) {
      final f = (r['form'] as Map).cast<String, dynamic>();
      for (final c in _all) {
        c.clear();
      }
      setState(() {
        _employeeId = null;
        _startDate = null;
      });
      await _print(context, f);
    }
  }

  Widget _title(String t) => Padding(
        padding: const EdgeInsets.only(top: 18, bottom: 10),
        child: Text(t, style: TextStyle(fontSize: 17, fontWeight: FontWeight.w900, color: JphUi.text(widget.isDark))),
      );

  Widget _gap() => const SizedBox(height: 12);

  @override
  Widget build(BuildContext context) {
    final isDark = widget.isDark;
    final who = _people.where((p) => p['id'] == _employeeId).map((p) => '${p['name']}').firstOrNull;
    return ListView(padding: const EdgeInsets.fromLTRB(16, 4, 16, 100), children: [
      _title('أولاً: بيانات الموظف'),
      JphUi.picker(
        isDark: isDark, icon: Icons.badge_rounded, iconColor: Ar.green, label: 'الموظف *',
        value: _loadingPrefill ? 'جاري تحميل بياناته...' : (who ?? 'اختار الموظف — بياناته بتتملي لوحدها'),
        onTap: _pickEmployee,
      ),
      _gap(),
      JphUi.input(isDark: isDark, label: 'الاسم بالكامل *', controller: _name, icon: Icons.person_rounded, big: false),
      _gap(),
      JphUi.input(isDark: isDark, label: 'الرقم القومي (14 رقم)', controller: _nid, icon: Icons.credit_card_rounded, number: true, big: false),
      _gap(),
      Row(children: [
        Expanded(child: JphUi.input(isDark: isDark, label: 'الوظيفة', controller: _job, icon: Icons.work_rounded, big: false)),
        const SizedBox(width: 12),
        Expanded(child: JphUi.input(isDark: isDark, label: 'كود الموظف', controller: _code, icon: Icons.tag_rounded, big: false)),
      ]),
      _gap(),
      JphUi.input(isDark: isDark, label: 'الإدارة / القسم', controller: _dept, icon: Icons.apartment_rounded, big: false),
      _gap(),
      JphUi.picker(isDark: isDark, icon: Icons.event_rounded, iconColor: Ar.amber, label: 'تاريخ بدء العمل',
          value: _startDate == null ? '--' : _show(_iso(_startDate!)), onTap: () => _pickDate(true)),
      _title('بيانات التوقيع والاعتماد'),
      JphUi.input(isDark: isDark, label: 'اسم الموظف (في الإقرار)', controller: _signName, icon: Icons.person_rounded, big: false),
      _gap(),
      JphUi.picker(isDark: isDark, icon: Icons.event_available_rounded, iconColor: Ar.green, label: 'التاريخ',
          value: _show(_iso(_signDate)), onTap: () => _pickDate(false)),
      _gap(),
      JphUi.input(isDark: isDark, label: 'اسم المسؤول المختص', controller: _official, icon: Icons.verified_user_rounded, big: false),
      _gap(),
      JphUi.input(isDark: isDark, label: 'الصفة الوظيفية', controller: _officialTitle, icon: Icons.work_outline_rounded, big: false),
      _gap(),
      Text('التوقيعات والبصمة وختم الشركة بتتعمل بخط اليد على الورقة بعد الطباعة. بنود الإقرار بتطلع زي الأصل بالظبط.',
          style: TextStyle(fontSize: 12.5, color: JphUi.sub(isDark))),
      const SizedBox(height: 16),
      SizedBox(
        height: 58,
        child: ElevatedButton.icon(
          onPressed: _saving ? null : _save,
          icon: _saving
              ? const SizedBox(width: 22, height: 22, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white))
              : const Icon(Icons.save_rounded),
          label: const Text('حفظ ومعاينة الطباعة', style: TextStyle(fontSize: 18, fontWeight: FontWeight.w900)),
          style: ElevatedButton.styleFrom(backgroundColor: JphUi.primary(isDark), foregroundColor: Colors.white,
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(20))),
        ),
      ),
    ]);
  }
}

// ============================================================================ earlier forms
class _History extends StatefulWidget {
  final bool isDark;
  const _History({required this.isDark});

  @override
  State<_History> createState() => _HistoryState();
}

class _HistoryState extends State<_History> {
  List<Map<String, dynamic>> _items = [];
  bool _loading = true;
  bool _canDelete = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final r = await _get('/forms/confidentiality');
    if (!mounted) return;
    setState(() {
      _loading = false;
      _items = cashList(r, 'forms');
      _canDelete = r['canDelete'] == true;
    });
  }

  @override
  Widget build(BuildContext context) {
    final isDark = widget.isDark;
    return RefreshIndicator(
      onRefresh: _load,
      child: ListView(padding: const EdgeInsets.fromLTRB(16, 4, 16, 100), children: [
        if (_loading) const Padding(padding: EdgeInsets.all(30), child: Center(child: CircularProgressIndicator())),
        if (!_loading && _items.isEmpty)
          Padding(padding: const EdgeInsets.all(30), child: Text('لسه مفيش استمارات', textAlign: TextAlign.center, style: TextStyle(color: JphUi.sub(isDark)))),
        for (final x in _items)
          GestureDetector(
            onTap: () => _print(context, x),
            child: Container(
              margin: const EdgeInsets.only(bottom: 10),
              padding: const EdgeInsets.all(14),
              decoration: JphUi.box(isDark),
              child: Row(children: [
                JphUi.iconTile(isDark, Icons.shield_rounded, Ar.accent),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    Text('${x['title']}', style: TextStyle(fontWeight: FontWeight.w900, color: JphUi.text(isDark))),
                    Text('${x['employeeName'] ?? ''} • ${_show('${(x['data'] as Map?)?['signDate'] ?? ''}')}',
                        style: TextStyle(fontSize: 12.5, color: JphUi.sub(isDark))),
                    Text('سجلها: ${x['createdByName'] ?? ''}', style: TextStyle(fontSize: 12, color: JphUi.sub(isDark))),
                  ]),
                ),
                Icon(Icons.print_rounded, color: JphUi.primary(isDark)),
                if (_canDelete)
                  formDeleteButton(() async {
                    if (await deleteFormRecord(context, '${x['id']}', '${x['title']}')) _load();
                  }),
              ]),
            ),
          ),
      ]),
    );
  }
}

// ============================================================================ preview / print / PDF
/// Shows the filled original (four Letter pages) and prints it at its own page size, 100%.
class ConfidentialityPreview extends StatelessWidget {
  final Map<String, dynamic> form;
  const ConfidentialityPreview({super.key, required this.form});

  @override
  Widget build(BuildContext context) {
    final isDark = context.read<AppController>().isDark;
    final data = ((form['data'] as Map?) ?? const {}).cast<String, dynamic>();
    final version = (form['templateVersion'] as num?)?.toInt() ?? 1;
    final name = 'إقرار سرية المعلومات ${form['number'] ?? ''} - ${data['employeeName'] ?? ''}';
    return AppBackground(
      child: Directionality(
        textDirection: ui.TextDirection.rtl,
        child: Scaffold(
          backgroundColor: Colors.transparent,
          body: SafeArea(
            child: Column(children: [
              JphUi.header(context, isDark: isDark, isRTL: true, title: '${form['title'] ?? 'إقرار سرية المعلومات'}'),
              Expanded(
                child: AppPdfPreview(
                  build: (_) => buildCustodyReceiptPdf(data, version: version, template: 'confidentiality'),
                  initialPageFormat: PdfPageFormat.letter,
                  canChangePageFormat: false,
                  canChangeOrientation: false,
                  canDebug: false,
                  allowSharing: true,
                  allowPrinting: true,
                  pdfFileName: '$name.pdf',
                  dynamicLayout: false,
                  actionBarTheme: PdfActionBarTheme(backgroundColor: JphUi.primary(isDark), iconColor: Colors.white),
                ),
              ),
            ]),
          ),
        ),
      ),
    );
  }
}
