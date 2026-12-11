import 'dart:ui' as ui;

import 'package:flutter/material.dart' hide Text;
import 'package:provider/provider.dart';

import '../../../core/api.dart';
import '../../services/api_service.dart';
import '../../services/app_controller.dart';
import '../../widgets/app_background.dart';
import '../../widgets/jph_form_ui.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';
import 'pf_api.dart';
import 'pf_editor_page.dart';
import 'pf_preview.dart';

/// A unit's «استمارة حجز», «استمارة تعاقد» and «استمارة إلغاء حجز» (114) made from the project's templates: generate, open / edit, preview,
/// print / PDF, and the earlier ones (kept, never deleted). Making or finalizing a form changes nothing about the
/// reservation, the contract, its approvals, payments or status.
class UnitDocumentsPage extends StatefulWidget {
  final String unitId;
  final String title;
  const UnitDocumentsPage({super.key, required this.unitId, required this.title});

  static bool get canOpen => ['forms.documents.generate_booking', 'forms.documents.generate_contract', 'forms.documents.edit', 'forms.documents.export']
      .any(ApiService.can);

  @override
  State<UnitDocumentsPage> createState() => _UnitDocumentsPageState();
}

class _UnitDocumentsPageState extends State<UnitDocumentsPage> {
  bool _loading = true;
  String? _error;
  List<Map<String, dynamic>> _docs = [];
  List<Map<String, dynamic>> _templates = [];
  Map<String, dynamic> _can = {};

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    try {
      final r = await PfApi.unitDocuments(widget.unitId);
      if (!mounted) return;
      setState(() {
        _docs = ((r['documents'] as List?) ?? const []).map((e) => (e as Map).cast<String, dynamic>()).toList();
        _templates = ((r['templates'] as List?) ?? const []).map((e) => (e as Map).cast<String, dynamic>()).toList();
        _can = ((r['can'] as Map?) ?? const {}).cast<String, dynamic>();
        _loading = false;
        _error = null;
      });
    } catch (e) {
      if (mounted) setState(() { _loading = false; _error = PfApi.message(e); });
    }
  }

  Future<void> _generate(String kind, {bool regenerate = false}) async {
    final isDark = context.read<AppController>().isDark;
    final ts = _templates.where((t) => t['kind'] == kind).toList();
    if (ts.isEmpty) {
      JphUi.toast(context, {'success': false, 'message': 'مفيش قالب متاح للمشروع ده'});
      return;
    }
    String? templateId = ts.firstWhere((t) => t['isDefault'] == true, orElse: () => ts.first)['id'] as String?;
    if (ts.length > 1) {
      templateId = await JphUi.sheet<String>(context, isDark, 'اختار القالب',
          [for (final t in ts) ('${t['id']}', '${t['name']}${t['isDefault'] == true ? ' (الافتراضي)' : ''} — إصدار ${t['versionNo']}', Icons.description_rounded)]);
      if (templateId == null) return;
    }
    if (regenerate && mounted) {
      final ok = await showDialog<bool>(
        context: context,
        builder: (c) => Directionality(
          textDirection: ui.TextDirection.rtl,
          child: AlertDialog(
            title: const Text('استمارة جديدة مكان الحالية؟'),
            content: const Text('هتتعمل استمارة جديدة من القالب بالبيانات الحالية للوحدة. الاستمارة الحالية (وأي تعديل عليها) بتفضل محفوظة في «النسخ السابقة» ومش بتتمسح.'),
            actions: [
              TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('إلغاء')),
              FilledButton(onPressed: () => Navigator.pop(c, true), child: const Text('اعمل جديدة')),
            ],
          ),
        ),
      );
      if (ok != true) return;
    }
    try {
      final r = await PfApi.generate(widget.unitId, kind, templateId: templateId, regenerate: regenerate);
      if (!mounted) return;
      await _open('${(r['document'] as Map)['id']}');
    } on ApiException catch (e) {
      if (e.status == 409 && e.details?['reason'] == 'exists' && mounted) {
        JphUi.toast(context, {'success': false, 'message': 'في استمارة متعملة بالفعل — فتحتهالك'});
        await _open('${e.details?['documentId']}');
      } else if (mounted) {
        JphUi.toast(context, {'success': false, 'message': PfApi.message(e)});
      }
    } catch (e) {
      if (mounted) JphUi.toast(context, {'success': false, 'message': PfApi.message(e)});
    }
  }

  Future<void> _open(String id) async {
    await Navigator.push(context, MaterialPageRoute(builder: (_) => PfEditorPage.document(id: id)));
    await _load();
  }

  Future<void> _print(Map<String, dynamic> d, {bool preview = false}) async {
    try {
      final r = await PfApi.document('${d['id']}');
      final doc = (r['document'] as Map).cast<String, dynamic>();
      if (!mounted) return;
      final page = ((doc['page'] as Map?) ?? const {}).cast<String, dynamic>();
      final title = '${doc['kindAr']} — ${widget.title}';
      if (preview) {
        await Navigator.push(context, MaterialPageRoute(builder: (_) => PfPreviewPage(html: '${doc['html']}', page: page, title: title, documentId: '${d['id']}')));
      } else {
        await printForm(context, html: '${doc['html']}', page: page, title: title, documentId: '${d['id']}');
      }
    } catch (e) {
      if (mounted) JphUi.toast(context, {'success': false, 'message': PfApi.message(e)});
    }
  }

  String _day(Object? iso) => '${iso ?? ''}'.split('T').first;
  String _status(String s) => s == 'final' ? 'نسخة نهائية' : s == 'superseded' ? 'نسخة سابقة' : 'مسودة';

  Widget _section(bool isDark, String kind, String title, bool canGenerate) {
    final xs = _docs.where((d) => d['kind'] == kind).toList();
    final live = xs.where((d) => d['status'] != 'superseded').firstOrNull;
    final old = xs.where((d) => d['status'] == 'superseded').toList();
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Text(title, style: TextStyle(fontWeight: FontWeight.w900, fontSize: 16, color: JphUi.text(isDark))),
          const SizedBox(height: 6),
          if (live == null) ...[
            Text('لسه متعملتش', style: TextStyle(color: JphUi.sub(isDark))),
            const SizedBox(height: 8),
            FilledButton.icon(
              onPressed: canGenerate ? () => _generate(kind) : null,
              icon: const Icon(Icons.note_add_rounded),
              label: Text('إنشاء $title'),
            ),
            if (!canGenerate)
              Text(kind == 'contract' ? 'استمارة التعاقد بعد تأكيد العربون ولمن معاه صلاحيتها'
                  : kind == 'cancellation' ? 'استمارة إلغاء الحجز بعد موافقة الإلغاء ورد العربون للعميل' : 'محتاجة صلاحية إنشاء الاستمارة',
                  style: TextStyle(color: JphUi.sub(isDark), fontSize: 12)),
          ] else ...[
            Text('${_status('${live['status']}')} · من «${live['templateName']}» إصدار ${live['versionNo']} · ${live['createdByName'] ?? ''} ${_day(live['createdAt'])}',
                style: TextStyle(color: JphUi.sub(isDark))),
            const SizedBox(height: 8),
            Wrap(spacing: 8, runSpacing: 6, children: [
              FilledButton.icon(
                onPressed: () => _open('${live['id']}'),
                icon: Icon(live['status'] == 'draft' && _can['edit'] == true ? Icons.edit_rounded : Icons.visibility_rounded),
                label: Text(live['status'] == 'draft' && _can['edit'] == true ? 'فتح / تعديل' : 'فتح'),
              ),
              if (_can['export'] == true) OutlinedButton.icon(onPressed: () => _print(live, preview: true), icon: const Icon(Icons.preview_rounded), label: const Text('معاينة')),
              if (_can['export'] == true) OutlinedButton.icon(onPressed: () => _print(live), icon: const Icon(Icons.print_rounded), label: const Text('طباعة / PDF')),
              if (canGenerate)
                TextButton.icon(onPressed: () => _generate(kind, regenerate: true), icon: const Icon(Icons.refresh_rounded), label: const Text('استمارة جديدة مكانها')),
            ]),
          ],
          if (old.isNotEmpty)
            ExpansionTile(
              tilePadding: EdgeInsets.zero,
              title: Text('النسخ السابقة (${old.length})', style: TextStyle(color: JphUi.sub(isDark), fontSize: 13)),
              children: [
                for (final d in old)
                  ListTile(
                    dense: true,
                    leading: const Icon(Icons.history_rounded),
                    title: Text('من «${d['templateName']}» إصدار ${d['versionNo']} · ${_day(d['createdAt'])}'),
                    subtitle: Text('اتعمل بدالها ${_day(d['supersededAt'])}'),
                    onTap: () => _open('${d['id']}'),
                  ),
              ],
            ),
        ]),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    return AppBackground(
      child: Directionality(
        textDirection: ui.TextDirection.rtl,
        child: Scaffold(
          backgroundColor: Colors.transparent,
          body: SafeArea(
            child: Column(children: [
              JphUi.header(context, isDark: isDark, isRTL: true, title: 'استمارات ${widget.title}'),
              if (_error != null)
                Expanded(child: Center(child: Padding(padding: const EdgeInsets.all(24), child: Text(_error!, textAlign: TextAlign.center))))
              else if (_loading)
                const Expanded(child: Center(child: CircularProgressIndicator()))
              else
                Expanded(
                  child: RefreshIndicator(
                    onRefresh: _load,
                    child: ListView(padding: const EdgeInsets.all(12), children: [
                      _section(isDark, 'booking', 'استمارة حجز', _can['generateBooking'] == true),
                      _section(isDark, 'contract', 'استمارة تعاقد', _can['generateContract'] == true),
                      _section(isDark, 'cancellation', 'استمارة إلغاء حجز', _can['generateCancellation'] == true),
                      Padding(
                        padding: const EdgeInsets.all(8),
                        child: Text('الاستمارة بتتملي من بيانات الحجز / التعاقد وقت إنشائها، وبتفضل زي ما هي لو القالب اتغير بعد كده. '
                            'إنشاء الاستمارة أو حفظها نهائي مش توقيع ولا موافقة ولا تعاقد.', style: TextStyle(color: JphUi.sub(isDark), fontSize: 12.5)),
                      ),
                    ]),
                  ),
                ),
            ]),
          ),
        ),
      ),
    );
  }
}
