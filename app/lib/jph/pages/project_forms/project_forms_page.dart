import 'dart:ui' as ui;

import 'package:flutter/material.dart' hide Text;
import 'package:provider/provider.dart';

import '../../services/api_service.dart';
import '../../services/app_controller.dart';
import '../../widgets/app_background.dart';
import '../../widgets/app_search_field.dart';
import '../../widgets/glass_ui.dart';
import '../../widgets/swipe_tabs.dart';
import '../form_templates/forms_ui.dart';
import '../../widgets/jph_form_ui.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';
import 'pf_api.dart';
import 'pf_editor_page.dart';
import 'pf_preview.dart';

/// «قوالب الاستمارات ← استمارات مشاريع»: every project with its three forms (استمارة حجز / استمارة تعاقد / استمارة إلغاء حجز, 114) and any copies
/// of them. The look of «استمارة تعارف» (forms_ui.dart) and the app's search bar (AppSearchField).
class ProjectFormsPage extends StatefulWidget {
  const ProjectFormsPage({super.key});

  static bool get canOpen => ApiService.can('forms.templates.view') || ApiService.can('forms.templates.edit');

  @override
  State<ProjectFormsPage> createState() => _ProjectFormsPageState();
}

class _ProjectFormsPageState extends State<ProjectFormsPage> {
  bool _loading = true;
  String? _error;
  List<Map<String, dynamic>> _projects = [];
  Map<String, dynamic> _can = {};
  final _q = TextEditingController();

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _q.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final r = await PfApi.projects();
      if (!mounted) return;
      setState(() {
        _projects = ((r['projects'] as List?) ?? const []).map((e) => (e as Map).cast<String, dynamic>()).toList();
        _can = ((r['can'] as Map?) ?? const {}).cast<String, dynamic>();
        _loading = false;
        _error = null;
      });
    } catch (e) {
      if (mounted) setState(() { _loading = false; _error = PfApi.message(e); });
    }
  }

  Future<void> _initialize() async {
    try {
      final r = await PfApi.initialize();
      if (!mounted) return;
      JphUi.toast(context, {'success': true, 'message': 'اتجهزت قوالب ${r['projects']} مشروع (${r['created']} قالب) ✅'});
      await _load();
    } catch (e) {
      if (mounted) JphUi.toast(context, {'success': false, 'message': PfApi.message(e)});
    }
  }

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    final q = _q.text.trim();
    final list = q.isEmpty ? _projects : _projects.where((p) => '${p['name']} ${p['developerName'] ?? ''}'.contains(q)).toList();
    final missing = _projects.where((p) => p['initialized'] != true).length;
    return AppBackground(
      child: Directionality(
        textDirection: ui.TextDirection.rtl,
        child: Scaffold(
          backgroundColor: Colors.transparent,
          body: SafeArea(
            child: Column(children: [
              JphUi.header(context, isDark: isDark, isRTL: true, title: 'استمارات مشاريع'),
              Expanded(
                child: RefreshIndicator(
                  onRefresh: _load,
                  child: ListView(padding: formsListPadding, children: [
                    AppSearchField(controller: _q, isDark: isDark, hint: 'دوّر على مشروع أو مطوّر', onChanged: (_) => setState(() {})),
                    const SizedBox(height: 12),
                    if (_error != null)
                      formsNote(isDark, _error!)
                    else if (_loading)
                      const Padding(padding: EdgeInsets.all(30), child: Center(child: CircularProgressIndicator()))
                    else ...[
                      if (missing > 0 && _can['edit'] == true)
                        FormsCard(
                          isDark: isDark, icon: Icons.auto_fix_high_rounded, color: Ar.accent,
                          title: '$missing مشروع لسه قوالبهم متجهزتش',
                          subtitle: 'بيتعمل لكل مشروع استمارة حجز واستمارة تعاقد واستمارة إلغاء حجز افتراضية — مرة واحدة، ومن غير ما يتغير أي حاجة تانية',
                          trailing: FilledButton(onPressed: _initialize, child: const Text('تجهيز')),
                        ),
                      if (list.isEmpty) formsNote(isDark, _projects.isEmpty ? 'لسه مفيش مشاريع' : 'مفيش مشروع بالاسم ده'),
                      for (final p in list)
                        FormsCard(
                          isDark: isDark, icon: Icons.apartment_rounded,
                          color: p['status'] == 'active' ? JphUi.primary(isDark) : Colors.grey,
                          title: '${p['name']}',
                          subtitle: [
                            if ((p['developerName'] ?? '').toString().isNotEmpty) '${p['developerName']}',
                            p['initialized'] == true ? '${p['activeTemplates']} قالب' : 'القوالب هتتجهز أول ما تفتحه',
                            if ((p['archivedTemplates'] ?? 0) > 0) '${p['archivedTemplates']} مؤرشف',
                          ].join(' • '),
                          trailing: Icon(Icons.chevron_left_rounded, color: JphUi.sub(isDark)),
                          onTap: () => Navigator.push(context, MaterialPageRoute(builder: (_) => ProjectTemplatesPage(projectId: '${p['id']}', projectName: '${p['name']}')))
                              .then((_) => _load()),
                        ),
                    ],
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

/// One project's templates: open / rename / duplicate / default / versions / archive / restore / preview.
class ProjectTemplatesPage extends StatefulWidget {
  final String projectId;
  final String projectName;
  const ProjectTemplatesPage({super.key, required this.projectId, required this.projectName});

  @override
  State<ProjectTemplatesPage> createState() => _ProjectTemplatesPageState();
}

class _ProjectTemplatesPageState extends State<ProjectTemplatesPage> {
  bool _loading = true;
  String? _error;
  List<Map<String, dynamic>> _templates = [];
  Map<String, dynamic> _can = {};

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    try {
      final r = await PfApi.templates(widget.projectId);
      if (!mounted) return;
      setState(() {
        _templates = ((r['templates'] as List?) ?? const []).map((e) => (e as Map).cast<String, dynamic>()).toList();
        _can = ((r['can'] as Map?) ?? const {}).cast<String, dynamic>();
        _loading = false;
        _error = null;
      });
    } catch (e) {
      if (mounted) setState(() { _loading = false; _error = PfApi.message(e); });
    }
  }

  Future<void> _run(Future<Map<String, dynamic>> Function() f, String ok) async {
    try {
      await f();
      if (mounted) JphUi.toast(context, {'success': true, 'message': ok});
      await _load();
    } catch (e) {
      if (mounted) JphUi.toast(context, {'success': false, 'message': PfApi.message(e)});
    }
  }

  Future<String?> _askName(String title, String initial) {
    final c = TextEditingController(text: initial);
    return showDialog<String>(
      context: context,
      builder: (ctx) => Directionality(
        textDirection: ui.TextDirection.rtl,
        child: AlertDialog(
          title: Text(title),
          content: TextField(controller: c, maxLength: 120, autofocus: true, decoration: const InputDecoration(labelText: 'اسم القالب')),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('إلغاء')),
            FilledButton(onPressed: () => Navigator.pop(ctx, c.text.trim()), child: const Text('حفظ')),
          ],
        ),
      ),
    );
  }

  Future<void> _preview(Map<String, dynamic> t) async {
    try {
      final r = await PfApi.template('${t['id']}');
      final tp = (r['template'] as Map).cast<String, dynamic>();
      final vs = ((r['versions'] as List?) ?? const []).map((e) => (e as Map).cast<String, dynamic>()).toList();
      final cur = vs.where((v) => v['current'] == true).firstOrNull;
      // the current version (what documents are generated from); the draft when none was published
      var html = '${tp['draftHtml']}';
      var page = ((tp['draftPage'] as Map?) ?? const {}).cast<String, dynamic>();
      if (cur != null) {
        final v = (await PfApi.version('${t['id']}', '${cur['id']}'))['version'] as Map;
        html = '${v['html']}';
        page = ((v['page'] as Map?) ?? const {}).cast<String, dynamic>();
      }
      if (!mounted) return;
      await Navigator.push(context, MaterialPageRoute(builder: (_) => PfPreviewPage(html: html, page: page, title: '${t['name']}')));
    } catch (e) {
      if (mounted) JphUi.toast(context, {'success': false, 'message': PfApi.message(e)});
    }
  }

  Future<void> _versions(Map<String, dynamic> t) async {
    final isDark = context.read<AppController>().isDark;
    final r = await PfApi.template('${t['id']}');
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
            Text('إصدارات «${t['name']}»', style: TextStyle(fontWeight: FontWeight.w900, fontSize: 17, color: JphUi.text(isDark))),
            const SizedBox(height: 4),
            Text('الاستمارات الجديدة بتتعمل من الإصدار الحالي. الاستمارات اللي اتعملت قبل كده بتفضل زي ما هي.', style: TextStyle(color: JphUi.sub(isDark))),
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
                      final x = (await PfApi.version('${t['id']}', '${v['id']}'))['version'] as Map;
                      if (!ctx.mounted) return;
                      await Navigator.push(ctx, MaterialPageRoute(builder: (_) => PfPreviewPage(html: '${x['html']}',
                          page: ((x['page'] as Map?) ?? const {}).cast<String, dynamic>(), title: '${t['name']} — إصدار ${v['versionNo']}')));
                    },
                  ),
                  if (_can['versions'] == true && v['current'] != true && t['status'] == 'active')
                    IconButton(
                      tooltip: 'اجعله الإصدار الحالي',
                      icon: const Icon(Icons.published_with_changes_rounded),
                      onPressed: () {
                        Navigator.pop(ctx);
                        _run(() => PfApi.setCurrent('${t['id']}', '${v['id']}'), 'الإصدار ${v['versionNo']} بقى الحالي ✅');
                      },
                    ),
                  if (_can['edit'] == true && t['status'] == 'active')
                    IconButton(
                      tooltip: 'افتحه في المسودة',
                      icon: const Icon(Icons.edit_note_rounded),
                      onPressed: () {
                        Navigator.pop(ctx);
                        _run(() => PfApi.revert('${t['id']}', '${v['id']}', tp['draftRev'] as int), 'المسودة فيها الإصدار ${v['versionNo']} دلوقتي — عدّل واعتمد');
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
    final active = t['status'] == 'active';
    final pick = await JphUi.sheet<String>(context, isDark, '${t['name']}', [
      ('edit', _can['edit'] == true && active ? 'تعديل القالب' : 'عرض القالب', Icons.edit_rounded),
      ('preview', 'معاينة / طباعة', Icons.preview_rounded),
      ('versions', 'الإصدارات', Icons.history_rounded),
      if (_can['edit'] == true) ('rename', 'إعادة تسمية', Icons.drive_file_rename_outline_rounded),
      if (_can['edit'] == true) ('duplicate', 'نسخ', Icons.copy_rounded),
      if (_can['edit'] == true && active && t['isDefault'] != true) ('default', 'اجعله القالب الافتراضي', Icons.star_rounded),
      if (_can['archive'] == true && active && t['isDefault'] != true) ('archive', 'أرشفة', Icons.archive_rounded),
      if (_can['archive'] == true && !active) ('restore', 'استرجاع', Icons.unarchive_rounded),
    ]);
    if (!mounted || pick == null) return;
    switch (pick) {
      case 'edit':
        await Navigator.push(context, MaterialPageRoute(builder: (_) => PfEditorPage.template(id: '${t['id']}')));
        await _load();
      case 'preview':
        await _preview(t);
      case 'versions':
        await _versions(t);
      case 'rename':
        final n = await _askName('إعادة تسمية', '${t['name']}');
        if (n != null && n.isNotEmpty) await _run(() => PfApi.rename('${t['id']}', n), 'اتغير الاسم ✅');
      case 'duplicate':
        final n = await _askName('نسخة من القالب', '${t['name']} (نسخة)');
        if (n != null) await _run(() => PfApi.duplicate('${t['id']}', n), 'اتعملت نسخة ✅');
      case 'default':
        await _run(() => PfApi.makeDefault('${t['id']}'), 'بقى القالب الافتراضي ✅');
      case 'archive':
        await _run(() => PfApi.archive('${t['id']}'), 'اتأرشف ✅ (الاستمارات اللي اتعملت منه بتفضل زي ما هي)');
      case 'restore':
        await _run(() => PfApi.restore('${t['id']}'), 'اترجع ✅');
    }
  }

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    Widget list(bool archived) {
      final shown = _templates.where((t) => archived ? t['status'] == 'archived' : t['status'] == 'active').toList();
      Widget section(String kind, String title) {
        final xs = shown.where((t) => t['kind'] == kind).toList();
        return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          formsSection(isDark, title),
          if (xs.isEmpty) Padding(padding: const EdgeInsets.fromLTRB(4, 0, 4, 10), child: Text('مفيش', style: TextStyle(color: JphUi.sub(isDark)))),
          for (final t in xs)
            FormsCard(
              isDark: isDark,
              icon: kind == 'booking' ? Icons.bookmark_added_rounded : kind == 'cancellation' ? Icons.assignment_return_rounded : Icons.handshake_rounded,
              color: t['status'] == 'archived' ? Colors.grey : kind == 'booking' ? JphUi.primary(isDark) : kind == 'cancellation' ? Colors.red.shade400 : Ar.accent,
              title: '${t['name']}',
              subtitle: [
                if (t['isDefault'] == true) 'الافتراضي',
                'إصدار ${t['currentVersionNo'] ?? '—'}',
                if (t['unpublishedChanges'] == true) 'مسودة فيها تعديلات لسه ما اتعمدتش',
                if (t['status'] == 'archived') 'مؤرشف',
              ].join(' • '),
              trailing: Icon(Icons.more_vert_rounded, color: JphUi.sub(isDark)),
              onTap: () => _menu(t),
            ),
        ]);
      }

      return RefreshIndicator(
        onRefresh: _load,
        child: ListView(padding: formsListPadding, children: [
          if (_error != null)
            formsNote(isDark, _error!)
          else if (_loading)
            const Padding(padding: EdgeInsets.all(30), child: Center(child: CircularProgressIndicator()))
          else ...[
            section('booking', 'استمارة حجز'),
            section('contract', 'استمارة تعاقد'),
            section('cancellation', 'استمارة إلغاء حجز'),
          ],
        ]),
      );
    }

    return AppBackground(
      child: Directionality(
        textDirection: ui.TextDirection.rtl,
        child: Scaffold(
          backgroundColor: Colors.transparent,
          body: SafeArea(
            child: Column(children: [
              JphUi.header(context, isDark: isDark, isRTL: true, title: 'استمارات ${widget.projectName}'),
              Expanded(
                child: SwipeTabs(
                  isDark: isDark,
                  tabs: const [('القوالب النشطة', Icons.description_rounded), ('المؤرشفة', Icons.archive_rounded)],
                  pages: [list(false), list(true)],
                ),
              ),
            ]),
          ),
        ),
      ),
    );
  }
}
