import 'dart:ui' as ui;

import 'package:flutter/material.dart' hide Text;
import 'package:provider/provider.dart';

import '../../services/api_service.dart';
import '../../services/app_controller.dart';
import '../../widgets/app_background.dart';
import '../../widgets/jph_form_ui.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';
import '../project_forms/pf_editor_page.dart';
import '../project_forms/pf_preview.dart';
import 'doc_templates_api.dart';

/// «قوالب مستندات التطبيق»: the documents the app prints (إيصالات الصرف / التحويل، بيان الراتب …) by category, each
/// with its status (التصميم الأساسي / قالب مخصص — إصدار n), edit, preview with sample data, versions (restore), and
/// «رجوع للتصميم الأساسي». The documents not in the library yet are listed with the reason.
class DocTemplatesPage extends StatefulWidget {
  const DocTemplatesPage({super.key});

  static bool get canOpen => ApiService.can('doc_templates.view') || ApiService.can('doc_templates.edit') || ApiService.can('doc_templates.publish');

  @override
  State<DocTemplatesPage> createState() => _DocTemplatesPageState();
}

class _DocTemplatesPageState extends State<DocTemplatesPage> {
  bool _loading = true;
  String? _error;
  List<Map<String, dynamic>> _types = [];
  List<Map<String, dynamic>> _notIn = [];
  Map<String, dynamic> _can = {};

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    try {
      final r = await DocTemplatesApi.library();
      if (!mounted) return;
      List<Map<String, dynamic>> list(Object? v) => ((v as List?) ?? const []).map((e) => (e as Map).cast<String, dynamic>()).toList();
      setState(() {
        _types = list(r['types']);
        _notIn = list(r['notInLibrary']);
        _can = ((r['can'] as Map?) ?? const {}).cast<String, dynamic>();
        _loading = false;
        _error = null;
      });
    } catch (e) {
      if (mounted) setState(() { _loading = false; _error = DocTemplatesApi.message(e); });
    }
  }

  Future<void> _run(Future<Object?> Function() f, String done) async {
    try {
      await f();
      if (!mounted) return;
      JphUi.toast(context, {'success': true, 'message': done});
      await _load();
    } catch (e) {
      if (mounted) JphUi.toast(context, {'success': false, 'message': DocTemplatesApi.message(e)});
    }
  }

  Future<void> _preview(Map<String, dynamic> t) => Navigator.push(context, MaterialPageRoute(builder: (_) => PfPreviewPage(
      html: '', page: const {}, title: '${t['nameAr']}',
      render: (engine) => DocTemplatesApi.preview('${t['docType']}', engine: engine))));

  Future<void> _versions(Map<String, dynamic> t) async {
    final isDark = context.read<AppController>().isDark;
    final type = '${t['docType']}';
    Map<String, dynamic> r;
    try {
      r = await DocTemplatesApi.template(type);
    } catch (e) {
      if (mounted) JphUi.toast(context, {'success': false, 'message': DocTemplatesApi.message(e)});
      return;
    }
    final tp = (r['template'] as Map).cast<String, dynamic>();
    final vs = ((r['versions'] as List?) ?? const []).map((e) => (e as Map).cast<String, dynamic>()).toList();
    if (!mounted) return;
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      builder: (ctx) => Directionality(
        textDirection: ui.TextDirection.rtl,
        child: SafeArea(
          child: ListView(shrinkWrap: true, padding: const EdgeInsets.all(12), children: [
            Text('إصدارات «${t['nameAr']}»', style: TextStyle(fontWeight: FontWeight.w900, fontSize: 17, color: JphUi.text(isDark))),
            const SizedBox(height: 4),
            Text('المستند بيتطبع بالإصدار الحالي. اللي اتطبع قبل كده بيفضل زي ما هو.', style: TextStyle(color: JphUi.sub(isDark))),
            if (vs.isEmpty) const Padding(padding: EdgeInsets.all(12), child: Text('لسه مفيش إصدارات — المستند بيتطبع بالتصميم الأساسي')),
            for (final v in vs)
              ListTile(
                leading: Icon(v['current'] == true ? Icons.check_circle_rounded : Icons.history_rounded, color: v['current'] == true ? Colors.green : null),
                title: Text('إصدار ${v['versionNo']}${v['current'] == true ? ' (الحالي)' : ''}'),
                subtitle: Text([if ('${v['note'] ?? ''}'.isNotEmpty) '${v['note']}', '${v['createdByName'] ?? ''}', '${v['createdAt'] ?? ''}'.split('T').first]
                    .where((x) => x.isNotEmpty).join(' · ')),
                trailing: Wrap(children: [
                  IconButton(
                    tooltip: 'معاينة',
                    icon: const Icon(Icons.preview_rounded),
                    onPressed: () async {
                      final x = (await DocTemplatesApi.version(type, '${v['id']}'))['version'] as Map;
                      if (!ctx.mounted) return;
                      final page = ((x['page'] as Map?) ?? const {}).cast<String, dynamic>();
                      await Navigator.push(ctx, MaterialPageRoute(builder: (_) => PfPreviewPage(html: '${x['html']}', page: page,
                          title: '${t['nameAr']} — إصدار ${v['versionNo']}',
                          render: (engine) => DocTemplatesApi.preview(type, engine: engine, html: '${x['html']}', page: page))));
                    },
                  ),
                  if (_can['publish'] == true && v['current'] != true)
                    IconButton(
                      tooltip: 'اجعله الإصدار الحالي',
                      icon: const Icon(Icons.published_with_changes_rounded),
                      onPressed: () {
                        Navigator.pop(ctx);
                        _run(() => DocTemplatesApi.setCurrent(type, '${v['id']}'), 'الإصدار ${v['versionNo']} بقى الحالي ✅');
                      },
                    ),
                  if (_can['edit'] == true)
                    IconButton(
                      tooltip: 'افتحه في المسودة',
                      icon: const Icon(Icons.edit_note_rounded),
                      onPressed: () {
                        Navigator.pop(ctx);
                        _run(() => DocTemplatesApi.revert(type, '${v['id']}', tp['draftRev'] as int), 'المسودة فيها الإصدار ${v['versionNo']} دلوقتي — عدّل واعتمد');
                      },
                    ),
                ]),
              ),
          ]),
        ),
      ),
    );
  }

  Future<void> _menu(Map<String, dynamic> t) async {
    final isDark = context.read<AppController>().isDark;
    final custom = t['status'] == 'template';
    final pick = await JphUi.sheet<String>(context, isDark, '${t['nameAr']}', [
      ('edit', _can['edit'] == true ? 'تعديل القالب' : 'عرض القالب', Icons.edit_rounded),
      ('preview', 'معاينة ببيانات تجريبية', Icons.preview_rounded),
      ('versions', 'الإصدارات', Icons.history_rounded),
      if (_can['publish'] == true && custom) ('builtin', 'رجوع للتصميم الأساسي', Icons.settings_backup_restore_rounded),
    ]);
    if (!mounted || pick == null) return;
    switch (pick) {
      case 'edit':
        await Navigator.push(context, MaterialPageRoute(builder: (_) => PfEditorPage.appDoc(docType: '${t['docType']}')));
        await _load();
      case 'preview':
        await _preview(t);
      case 'versions':
        await _versions(t);
      case 'builtin':
        final ok = await showDialog<bool>(
          context: context,
          builder: (c) => Directionality(
            textDirection: ui.TextDirection.rtl,
            child: AlertDialog(
              title: const Text('رجوع للتصميم الأساسي'),
              content: Text('«${t['nameAr']}» هيتطبع تاني بالتصميم الأساسي للتطبيق. الإصدارات والمسودة بيفضلوا محفوظين وتقدر ترجع لأي إصدار بعدين.'),
              actions: [
                TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('إلغاء')),
                FilledButton(onPressed: () => Navigator.pop(c, true), child: const Text('رجوع')),
              ],
            ),
          ),
        );
        if (ok == true) await _run(() => DocTemplatesApi.builtin('${t['docType']}'), 'المستند بيتطبع بالتصميم الأساسي دلوقتي ✅');
    }
  }

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    final cats = <String, List<Map<String, dynamic>>>{};
    for (final t in _types) {
      cats.putIfAbsent('${t['categoryAr']}', () => []).add(t);
    }
    return AppBackground(
      child: Directionality(
        textDirection: ui.TextDirection.rtl,
        child: Scaffold(
          backgroundColor: Colors.transparent,
          body: SafeArea(
            child: Column(children: [
              JphUi.header(context, isDark: isDark, isRTL: true, title: 'قوالب مستندات التطبيق'),
              if (_error != null)
                Expanded(child: Center(child: Padding(padding: const EdgeInsets.all(24), child: Text(_error!, textAlign: TextAlign.center))))
              else if (_loading)
                const Expanded(child: Center(child: CircularProgressIndicator()))
              else
                Expanded(
                  child: RefreshIndicator(
                    onRefresh: _load,
                    child: ListView(padding: const EdgeInsets.all(12), children: [
                      Text('كل مستند بيتطبع بالتصميم الأساسي لحد ما تعتمد له إصدار. الأرقام والبيانات بتيجي من نفس السجلات اللي بيطبع منها التطبيق — القالب بيغيّر الشكل بس.',
                          style: TextStyle(color: JphUi.sub(isDark), fontSize: 12.5)),
                      for (final e in cats.entries) ...[
                        Padding(
                          padding: const EdgeInsets.only(top: 14, bottom: 4),
                          child: Text(e.key, style: TextStyle(fontWeight: FontWeight.w900, color: JphUi.text(isDark))),
                        ),
                        for (final t in e.value)
                          Card(
                            child: ListTile(
                              leading: JphUi.iconTile(isDark, Icons.receipt_long_rounded, t['status'] == 'template' ? JphUi.primary(isDark) : Colors.blueGrey),
                              title: Text('${t['nameAr']}', style: const TextStyle(fontWeight: FontWeight.w800)),
                              subtitle: Text([
                                t['status'] == 'template' ? 'قالب مخصص — إصدار ${t['currentVersionNo']}' : 'التصميم الأساسي',
                                if (t['unpublishedChanges'] == true) 'في مسودة لسه متعمدتش',
                                '${t['printedFrom']}',
                              ].join(' · ')),
                              trailing: const Icon(Icons.chevron_left_rounded),
                              onTap: () => _menu(t),
                            ),
                          ),
                      ],
                      if (_notIn.isNotEmpty)
                        ExpansionTile(
                          tilePadding: EdgeInsets.zero,
                          title: Text('مستندات تانية في التطبيق (مش في المكتبة)', style: TextStyle(fontWeight: FontWeight.w800, color: JphUi.text(isDark))),
                          children: [
                            for (final n in _notIn)
                              ListTile(
                                dense: true,
                                leading: const Icon(Icons.info_outline_rounded),
                                title: Text('${n['nameAr']}'),
                                subtitle: Text('${n['printedFrom']} — ${n['reasonAr']}'),
                              ),
                          ],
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
