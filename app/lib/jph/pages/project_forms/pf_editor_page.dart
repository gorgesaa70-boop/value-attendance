import 'dart:async';
import 'dart:convert';
import 'dart:ui' as ui;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart' hide Text;
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../../core/api.dart';
import '../../services/app_controller.dart';
import '../../widgets/app_background.dart';
import '../../widgets/jph_form_ui.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';
import 'autosave.dart';
import 'editor_bridge.dart';
import 'editor_images.dart';
import 'pf_api.dart';
import 'pf_preview.dart';
import '../doc_templates/doc_templates_api.dart';

class _Prefs implements BackupStore {
  @override
  Future<String?> read(String key) async => (await SharedPreferences.getInstance()).getString(key);
  @override
  Future<void> write(String key, String value) async => (await SharedPreferences.getInstance()).setString(key, value);
  @override
  Future<void> remove(String key) async => (await SharedPreferences.getInstance()).remove(key);
}

/// The editor of a template's draft («تعديل القالب») or of a generated document («تعديل المستند»).
/// Autosaves (with the saving / saved / error status), «حفظ» now, page setup, preview, print / PDF; a template's
/// «اعتماد إصدار» and a document's «حفظ نهائي». Nothing here signs, approves or contracts anything.
/// [PfEditorPage.appDoc]: the draft of an application document template (قوالب مستندات التطبيق; id = its doc type) —
/// the same editor, its preview filled with the type's sample values.
class PfEditorPage extends StatefulWidget {
  /// 'template' | 'document' | 'appdoc'
  final String type;
  final String id;
  const PfEditorPage.template({super.key, required this.id}) : type = 'template';
  const PfEditorPage.document({super.key, required this.id}) : type = 'document';
  const PfEditorPage.appDoc({super.key, required String docType}) : type = 'appdoc', id = docType;

  @override
  State<PfEditorPage> createState() => _PfEditorPageState();
}

class _PfEditorPageState extends State<PfEditorPage> {
  /// a template's draft (a project form's or an application document's): drafts, versions, «اعتماد إصدار»
  bool get _isTemplate => widget.type == 'template' || _isAppDoc;
  bool get _isAppDoc => widget.type == 'appdoc';

  /// R2 picture references ↔ the pictures the editor shows (editor_images.dart)
  late final EditorImages _images = EditorImages(_isAppDoc ? 'doc_image' : 'form_image');
  String _msg(Object e) => _isAppDoc ? DocTemplatesApi.message(e) : PfApi.message(e);
  Future<Map<String, dynamic>> _fetch() =>
      _isAppDoc ? DocTemplatesApi.template(widget.id) : _isTemplate ? PfApi.template(widget.id) : PfApi.document(widget.id);
  bool _loading = true;
  String? _error;
  Map<String, dynamic> _item = {};
  Map<String, dynamic> _can = {};
  Map<String, dynamic> _fields = {};
  String _html = '';
  Map<String, dynamic> _page = {};
  bool _editable = false;
  AutosaveController? _auto;
  String? _editorId;
  int _mountKey = 0;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    final id = _editorId;
    if (id != null) DocEditorBridge.destroy(id);
    _auto?.dispose();
    super.dispose();
  }

  String get _title => _isAppDoc ? '${_item['nameAr'] ?? ''}' : _isTemplate ? '${_item['name'] ?? ''} — ${_item['projectName'] ?? ''}' : '${_item['kindAr'] ?? ''} — ${_item['templateName'] ?? ''}';

  Future<void> _load({bool keepDeviceCopy = true}) async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final r = await _fetch();
      // an application document's fields are its own (they come with it)
      final fields = _isAppDoc ? {'fields': r['fields'], 'groups': r['groups']} : await PfApi.fields();
      final item = ((_isTemplate ? r['template'] : r['document']) as Map).cast<String, dynamic>();
      var can = ((r['can'] as Map?) ?? const {}).cast<String, dynamic>();
      if (_isAppDoc) can = {...can, 'versions': can['publish'] == true};
      final offline = r['_offline'] == true;
      final editable = can['edit'] == true && !offline && DocEditorBridge.available;
      final rev = (_isTemplate ? item['draftRev'] : item['rev']) as int;
      var html = '${_isTemplate ? item['draftHtml'] : item['html']}';
      var page = (((_isTemplate ? item['draftPage'] : item['page']) as Map?) ?? const {}).cast<String, dynamic>();
      // the pictures are in R2: the editor gets them themselves (and so does the device copy below, which is in the
      // editor's form); the server gets their references back (_save)
      html = await _images.toEditor(html);
      page = await _images.pageToEditor(page);
      _auto?.dispose();
      final auto = AutosaveController(
        backupKey: 'pf.unsaved.${widget.type}.${widget.id}',
        store: _Prefs(),
        rev: rev,
        readOnly: !editable,
        save: _save,
      );
      // a copy of this revision that was never saved (closed tab, no connection)
      final copy = editable ? await auto.unsavedCopy() : null;
      bool restore = false;
      if (copy != null && (copy.html != html || jsonEncode(copy.page) != jsonEncode(page)) && keepDeviceCopy && mounted) {
        restore = await _ask('تعديلات متحفظتش', 'في تعديلات على الجهاز ده${copy.at == null ? '' : ' من ${_time(copy.at!)}'} لسه متحفظتش على السيرفر. ترجّعها؟',
                'رجّعها', 'لا، افتح المحفوظ') ==
            true;
        if (!restore) await auto.dropUnsavedCopy();
      }
      if (restore) {
        html = copy!.html;
        page = copy.page;
      }
      auto.addListener(() {
        if (mounted) setState(() {});
      });
      if (!mounted) return;
      setState(() {
        _item = item;
        _can = can;
        _fields = fields;
        _html = html;
        _page = page;
        _editable = editable;
        _auto = auto;
        _loading = false;
        _mountKey++;
      });
      if (restore) unawaited(auto.changed(html, page));
    } catch (e) {
      if (mounted) {
        setState(() {
          _loading = false;
          _error = _msg(e);
        });
      }
    }
  }

  Future<SaveOutcome> _save(String html, Map<String, dynamic> page, int rev) async {
    try {
      // a picture is uploaded to R2 first; what is saved carries only its reference
      html = await _images.toServer(html);
      page = await _images.pageToServer(page);
      final r = _isAppDoc
          ? await DocTemplatesApi.saveDraft(widget.id, html: html, page: page, rev: rev)
          : _isTemplate ? await PfApi.saveDraft(widget.id, html: html, page: page, rev: rev) : await PfApi.saveDocument(widget.id, html: html, page: page, rev: rev);
      final item = ((_isTemplate ? r['template'] : r['document']) as Map).cast<String, dynamic>();
      if (mounted) setState(() => _item = {..._item, ...item});
      return SaveOutcome.ok((_isTemplate ? item['draftRev'] : item['rev']) as int);
    } on ApiException catch (e) {
      if (e.status == 409 && e.details?['reason'] == 'rev_conflict') {
        final by = e.details?['updatedByName'];
        return SaveOutcome.failed(SaveStatus.conflict, by == null ? null : 'آخر حفظ: $by');
      }
      if (e.status == 0) return const SaveOutcome.failed(SaveStatus.offline);
      return SaveOutcome.failed(SaveStatus.error, e.message);
    }
  }

  String _time(DateTime t) => '${t.hour.toString().padLeft(2, '0')}:${t.minute.toString().padLeft(2, '0')} ${t.day}/${t.month}';

  Future<bool?> _ask(String title, String body, String yes, String no) => showDialog<bool>(
        context: context,
        builder: (c) => Directionality(
          textDirection: ui.TextDirection.rtl,
          child: AlertDialog(
            title: Text(title),
            content: Text(body),
            actions: [
              TextButton(onPressed: () => Navigator.pop(c, false), child: Text(no)),
              FilledButton(onPressed: () => Navigator.pop(c, true), child: Text(yes)),
            ],
          ),
        ),
      );

  void _onEvent(String e) {
    final id = _editorId;
    if (id == null) return;
    if (e == 'change' || e == 'save') {
      final s = DocEditorBridge.state(id);
      if (s == null) return;
      final m = jsonDecode(s) as Map<String, dynamic>;
      _html = '${m['html'] ?? ''}';
      _page = ((m['page'] as Map?) ?? const {}).cast<String, dynamic>();
      _auto?.changed(_html, _page);
      if (e == 'save') _auto?.flush();
    }
  }

  /// the editor's content now (also when the last change has not reached autosave yet)
  void _sync() {
    final id = _editorId;
    if (id == null) return;
    final s = DocEditorBridge.state(id);
    if (s == null) return;
    final m = jsonDecode(s) as Map<String, dynamic>;
    final html = '${m['html'] ?? ''}';
    final page = ((m['page'] as Map?) ?? const {}).cast<String, dynamic>();
    if (html != _html || jsonEncode(page) != jsonEncode(_page)) {
      _html = html;
      _page = page;
      _auto?.changed(html, page);
    }
  }

  /// [_sync] after the editor handed over its latest state (Android: what was typed in the last moment too)
  Future<void> _flush() async {
    final id = _editorId;
    if (id != null) await DocEditorBridge.flush(id);
    _sync();
  }

  Future<bool> _saveNow() async {
    await _flush();
    final ok = await (_auto?.flush() ?? Future.value(true));
    if (!ok && mounted) JphUi.toast(context, {'success': false, 'message': _auto?.label ?? 'الحفظ فشل'});
    return ok;
  }

  Future<void> _conflict() async {
    final keep = await _ask('اتعدّل من مكان تاني',
        'حد تاني (أو نفس الحساب من جهاز / تبويب تاني) حفظ نسخة أحدث بعد ما فتحت.\n'
            '• «افتح الأحدث»: تعديلاتك تفضل محفوظة على الجهاز وتقدر ترجعها.\n'
            '• «احفظ نسختي فوقها»: نسختك هتتحفظ مكان النسخة الأحدث.',
        'احفظ نسختي فوقها', 'افتح الأحدث');
    if (keep == null) return;
    if (keep) {
      try {
        final r = await _fetch();
        final item = ((_isTemplate ? r['template'] : r['document']) as Map).cast<String, dynamic>();
        await _auto?.overwriteOnto((_isTemplate ? item['draftRev'] : item['rev']) as int);
        await _auto?.flush();
      } catch (e) {
        if (mounted) JphUi.toast(context, {'success': false, 'message': _msg(e)});
      }
    } else {
      await _load(keepDeviceCopy: false);
    }
  }

  Future<void> _pageSetup() async {
    final p = await showDialog<Map<String, dynamic>>(context: context, builder: (_) => _PageSetupDialog(page: _page));
    if (p == null) return;
    _page = {..._page, ...p};
    final id = _editorId;
    if (id != null) DocEditorBridge.setPage(id, jsonEncode(_page));
    _auto?.changed(_html, _page);
  }

  Future<void> _preview() async {
    await _flush();
    if (!mounted) return;
    final out = await _forServerOrSay();
    if (out == null || !mounted) return;
    final (html, page) = out;
    await Navigator.push(context, MaterialPageRoute(builder: (_) => PfPreviewPage(html: html, page: page, title: _title,
        documentId: _isTemplate ? null : widget.id, render: _sampleRenderOf(html, page))));
  }

  Future<void> _print() async {
    await _flush();
    if (!mounted) return;
    final out = await _forServerOrSay();
    if (out == null || !mounted) return;
    final (html, page) = out;
    await printForm(context, html: html, page: page, title: _title, documentId: _isTemplate ? null : widget.id, render: _sampleRenderOf(html, page));
  }

  /// an application document's preview: its draft with the type's sample values (never a real record)
  PrintRender? _sampleRenderOf(String html, Map<String, dynamic> page) =>
      _isAppDoc ? (engine) => DocTemplatesApi.preview(widget.id, engine: engine, html: html, page: page) : null;

  /// the editor's HTML as the server takes it (pictures as R2 references; a new picture is uploaded first)
  Future<(String, Map<String, dynamic>)?> _forServerOrSay() async {
    try {
      return (await _images.toServer(_html), await _images.pageToServer(_page));
    } catch (e) {
      // e.g. storage unavailable (503): no preview with a picture the server never got
      if (mounted) JphUi.toast(context, {'success': false, 'message': _msg(e)});
      return null;
    }
  }

  Future<void> _publish() async {
    if (!await _saveNow()) return;
    final note = TextEditingController();
    if (!mounted) return;
    final ok = await showDialog<bool>(
      context: context,
      builder: (c) => Directionality(
        textDirection: ui.TextDirection.rtl,
        child: AlertDialog(
          title: const Text('اعتماد إصدار جديد'),
          content: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            Text(_isAppDoc
                ? 'المسودة دي هتبقى إصدار جديد ثابت، والمستند ده هيتطبع بيه من دلوقتي. المستندات اللي اتطبعت قبل كده مش هتتغير.'
                : 'المسودة دي هتبقى إصدار جديد ثابت، والاستمارات الجديدة هتتعمل منه. الاستمارات اللي اتعملت قبل كده مش هتتغير.'),
            const SizedBox(height: 10),
            TextField(controller: note, maxLength: 300, decoration: const InputDecoration(labelText: 'ملاحظة على الإصدار (اختياري)')),
          ]),
          actions: [
            TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('إلغاء')),
            FilledButton(onPressed: () => Navigator.pop(c, true), child: const Text('اعتماد')),
          ],
        ),
      ),
    );
    if (ok != true) return;
    try {
      final r = _isAppDoc
          ? await DocTemplatesApi.publish(widget.id, rev: _auto!.rev, note: note.text.trim())
          : await PfApi.publish(widget.id, rev: _auto!.rev, note: note.text.trim());
      if (!mounted) return;
      JphUi.toast(context, {'success': true, 'message': 'اتعمد الإصدار ${(r['template'] as Map)['currentVersionNo']} ✅'});
      await _load(keepDeviceCopy: false);
    } catch (e) {
      if (mounted) JphUi.toast(context, {'success': false, 'message': _msg(e)});
    }
  }

  /// 2026-12-10 (owner): a template's edits never reached the forms because they stayed a draft — leaving the editor with
  /// edits that are not published yet asks to publish them (forms are always made from the published version)
  bool get _unpublished => _isTemplate && _can['versions'] == true && _item['unpublishedChanges'] == true;

  Future<bool> _publishQuick() async {
    try {
      final r = _isAppDoc ? await DocTemplatesApi.publish(widget.id, rev: _auto!.rev) : await PfApi.publish(widget.id, rev: _auto!.rev);
      if (mounted) JphUi.toast(context, {'success': true, 'message': 'اتعمد الإصدار ${(r['template'] as Map)['currentVersionNo']} ✅'});
      return true;
    } catch (e) {
      if (mounted) JphUi.toast(context, {'success': false, 'message': _msg(e)});
      return false;
    }
  }

  Future<void> _finalize() async {
    if (!await _saveNow()) return;
    final ok = await _ask('حفظ نهائي',
        'المستند هيتقفل على شكله الحالي ومش هيتعدل تاني (ممكن بعد كده تعمل نسخة جديدة مكانه، والقديمة بتفضل محفوظة).\n'
            'الحفظ النهائي مش توقيع ولا موافقة ولا تعاقد — حالة الحجز / التعاقد مش بتتغير.',
        'حفظ نهائي', 'إلغاء');
    if (ok != true) return;
    try {
      await PfApi.finalize(widget.id, _auto!.rev);
      if (!mounted) return;
      JphUi.toast(context, {'success': true, 'message': 'اتحفظ نسخة نهائية ✅'});
      await _load(keepDeviceCopy: false);
    } catch (e) {
      if (mounted) JphUi.toast(context, {'success': false, 'message': PfApi.message(e)});
    }
  }

  Color _statusColor(SaveStatus s) => switch (s) {
        SaveStatus.saved => Colors.green.shade700,
        SaveStatus.saving || SaveStatus.dirty => Colors.orange.shade800,
        SaveStatus.readOnly => Colors.blueGrey,
        _ => Colors.red.shade700,
      };

  Widget _bar(bool isDark) {
    final a = _auto;
    final s = a?.status ?? SaveStatus.readOnly;
    final docStatus = _isTemplate ? null : '${_item['status']}';
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
      color: isDark ? Colors.black26 : Colors.white70,
      child: Wrap(spacing: 8, runSpacing: 6, crossAxisAlignment: WrapCrossAlignment.center, children: [
        Chip(
          avatar: Icon(s == SaveStatus.saved ? Icons.cloud_done_rounded : s == SaveStatus.saving ? Icons.cloud_upload_rounded
              : s == SaveStatus.readOnly ? Icons.visibility_rounded : Icons.cloud_off_rounded, color: _statusColor(s), size: 18),
          label: Text(a?.label ?? '', style: TextStyle(color: _statusColor(s), fontWeight: FontWeight.w700, fontSize: 12.5)),
        ),
        if (_isTemplate)
          Text('الإصدار الحالي: ${_item['currentVersionNo'] ?? '—'}${_item['unpublishedChanges'] == true ? ' · المسودة فيها تعديلات لسه ما اتعمدتش' : ''}',
              style: TextStyle(color: JphUi.sub(isDark), fontSize: 12.5))
        else
          Text('من القالب «${_item['templateName']}» إصدار ${_item['versionNo']} · ${docStatus == 'final' ? 'نسخة نهائية' : docStatus == 'superseded' ? 'اتعمل بداله نسخة أحدث' : 'مسودة'}',
              style: TextStyle(color: JphUi.sub(isDark), fontSize: 12.5)),
        if (s == SaveStatus.conflict)
          FilledButton.icon(onPressed: _conflict, icon: const Icon(Icons.merge_type_rounded), label: const Text('اختار: الأحدث ولا نسختي'),
              style: FilledButton.styleFrom(backgroundColor: Colors.red.shade700)),
        if (_editable) OutlinedButton.icon(onPressed: _saveNow, icon: const Icon(Icons.save_rounded), label: const Text('حفظ')),
        if (_editable) OutlinedButton.icon(onPressed: _pageSetup, icon: const Icon(Icons.description_outlined), label: const Text('إعداد الصفحة')),
        OutlinedButton.icon(onPressed: _preview, icon: const Icon(Icons.preview_rounded), label: const Text('معاينة')),
        if (!_isTemplate || kIsWeb) OutlinedButton.icon(onPressed: _print, icon: const Icon(Icons.print_rounded), label: const Text('طباعة / PDF')),
        if (_isTemplate && _can['versions'] == true)
          FilledButton.icon(onPressed: _publish, icon: const Icon(Icons.verified_rounded), label: const Text('حفظ واعتماد')),
        if (!_isTemplate && _can['edit'] == true && docStatus == 'draft')
          FilledButton.icon(onPressed: _finalize, icon: const Icon(Icons.lock_rounded), label: const Text('حفظ نهائي')),
      ]),
    );
  }

  Widget _editor(bool isDark) {
    if (!DocEditorBridge.available) {
      return Column(children: [
        Container(
          width: double.infinity,
          margin: const EdgeInsets.all(12),
          padding: const EdgeInsets.all(12),
          decoration: BoxDecoration(color: Colors.amber.withValues(alpha: .15), borderRadius: BorderRadius.circular(12)),
          child: Text(kIsWeb ? 'المحرر لسه مش متحمّل في الصفحة — حدّث الصفحة.' : 'التعديل من تطبيق الموبايل أو نسخة الويب. هنا تقدر تعاين وتطبع / تحفظ PDF.',
              style: TextStyle(color: JphUi.text(isDark))),
        ),
        Expanded(
          child: Center(
            child: FilledButton.icon(onPressed: _preview, icon: const Icon(Icons.preview_rounded), label: const Text('معاينة / طباعة')),
          ),
        ),
      ]);
    }
    final config = jsonEncode({
      'html': _html,
      'page': _page,
      'fields': _fields['fields'] ?? const [],
      'groups': _fields['groups'] ?? const [],
      'readOnly': !_editable,
      'mode': _isTemplate ? 'template' : 'document',
    });
    return DocEditorBridge.view(
      key: ValueKey('ed$_mountKey'),
      config: config,
      onMounted: (id) {
        final old = _editorId;
        if (old != null && old != id) DocEditorBridge.destroy(old);
        _editorId = id;
      },
      onEvent: _onEvent,
      onError: (e) => setState(() => _error = e),
    );
  }

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    return PopScope(
      // Android: the editor's last keystrokes reach the app a moment later — leaving always goes through «حفظ» first
      canPop: !(_auto?.hasUnsaved ?? false) && !(_editable && !kIsWeb) && !_unpublished,
      onPopInvokedWithResult: (didPop, _) async {
        if (didPop) return;
        final nav = Navigator.of(context);
        final saved = await _saveNow();
        if (!mounted) return;
        if (saved) {
          if (_unpublished) {
            final pub = await _ask('تعتمد التعديلات؟',
                'تعديلاتك اتحفظت كمسودة. الاستمارات الجديدة بتتعمل من الإصدار المعتمد بس — من غير اعتماد مش هتظهر فيها.',
                'اعتماد', 'خروج من غير اعتماد');
            if (pub == null || !mounted) return;
            if (pub == true && !await _publishQuick()) return;
          }
          nav.pop();
          return;
        }
        final leave = await _ask('تعديلات متحفظتش', 'الحفظ على السيرفر فشل. تعديلاتك متخزنة على الجهاز ده وهترجعلك لما تفتح المستند تاني. تخرج؟', 'خروج', 'استنى');
        if (leave == true && mounted) {
          _auto?.setReadOnly();
          nav.pop();
        }
      },
      child: AppBackground(
        child: Directionality(
          textDirection: ui.TextDirection.rtl,
          child: Scaffold(
            backgroundColor: Colors.transparent,
            body: SafeArea(
              child: Column(children: [
                JphUi.header(context, isDark: isDark, isRTL: true, title: _loading ? (_isTemplate ? 'تعديل القالب' : 'المستند') : _title),
                if (!_loading && _error == null && _isTemplate && !_isAppDoc && _item['unpublishedChanges'] == true)
                  Container(
                    width: double.infinity,
                    padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                    color: Colors.amber.withValues(alpha: .22),
                    child: Text(_can['versions'] == true
                        ? 'التعديلات دي لسه مسودة — الاستمارات بتتعمل من الإصدار المعتمد. اضغط «حفظ واعتماد» عشان تظهر في الاستمارات.'
                        : 'التعديلات دي لسه مسودة — محتاجة اعتماد من المالك / المدير العام عشان تظهر في الاستمارات.',
                        style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w700)),
                  ),
                if (!_loading && _error == null && _isAppDoc && _item['status'] == 'builtin')
                  Container(
                    width: double.infinity,
                    padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
                    color: Colors.blueGrey.withValues(alpha: .12),
                    child: const Text('المستند ده لسه بيتطبع بالتصميم الأساسي للتطبيق. تعديلاتك هنا مسودة لحد ما تعتمد إصدار.', style: TextStyle(fontSize: 12.5)),
                  ),
                if (_error != null)
                  Expanded(child: Center(child: Padding(padding: const EdgeInsets.all(24), child: Text(_error!, textAlign: TextAlign.center))))
                else if (_loading)
                  const Expanded(child: Center(child: CircularProgressIndicator()))
                else ...[
                  _bar(isDark),
                  Expanded(child: _editor(isDark)),
                ],
              ]),
            ),
          ),
        ),
      ),
    );
  }
}

/// «إعداد الصفحة»: size, orientation, margins, font size, line height, page numbers.
class _PageSetupDialog extends StatefulWidget {
  final Map<String, dynamic> page;
  const _PageSetupDialog({required this.page});
  @override
  State<_PageSetupDialog> createState() => _PageSetupDialogState();
}

class _PageSetupDialogState extends State<_PageSetupDialog> {
  late String size = '${widget.page['size'] ?? 'A4'}';
  late String orientation = '${widget.page['orientation'] ?? 'portrait'}';
  late final Map<String, TextEditingController> m = {
    for (final k in ['top', 'right', 'bottom', 'left']) k: TextEditingController(text: '${((widget.page['margins'] as Map?) ?? const {})[k] ?? 15}'),
  };
  late final width = TextEditingController(text: '${widget.page['width'] ?? 210}');
  late final height = TextEditingController(text: '${widget.page['height'] ?? 297}');
  late final fontSize = TextEditingController(text: '${widget.page['fontSize'] ?? 11.5}');
  late final lineHeight = TextEditingController(text: '${widget.page['lineHeight'] ?? 1.6}');
  late bool numbers = ((widget.page['pageNumbers'] as Map?) ?? const {})['enabled'] == true;
  late String position = '${((widget.page['pageNumbers'] as Map?) ?? const {})['position'] ?? 'center'}';
  late String format = '${((widget.page['pageNumbers'] as Map?) ?? const {})['format'] ?? 'n/N'}';

  num _n(TextEditingController c, num d) => num.tryParse(c.text.trim()) ?? d;

  Widget _num(String label, TextEditingController c) => SizedBox(
        width: 92,
        child: TextField(controller: c, keyboardType: const TextInputType.numberWithOptions(decimal: true), decoration: InputDecoration(labelText: label, isDense: true)),
      );

  @override
  Widget build(BuildContext context) {
    return Directionality(
      textDirection: ui.TextDirection.rtl,
      child: AlertDialog(
        title: const Text('إعداد الصفحة'),
        content: SingleChildScrollView(
          child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
            DropdownButtonFormField<String>(
              initialValue: size,
              decoration: const InputDecoration(labelText: 'مقاس الورق'),
              items: const [
                DropdownMenuItem(value: 'A4', child: Text('A4')),
                DropdownMenuItem(value: 'A5', child: Text('A5')),
                DropdownMenuItem(value: 'Letter', child: Text('Letter')),
                DropdownMenuItem(value: 'Legal', child: Text('Legal')),
                DropdownMenuItem(value: 'custom', child: Text('مقاس خاص')),
              ],
              onChanged: (v) => setState(() => size = v ?? 'A4'),
            ),
            if (size == 'custom') Wrap(spacing: 8, children: [_num('العرض مم', width), _num('الطول مم', height)]),
            const SizedBox(height: 8),
            SegmentedButton<String>(
              segments: const [
                ButtonSegment(value: 'portrait', label: Text('طولي'), icon: Icon(Icons.crop_portrait_rounded)),
                ButtonSegment(value: 'landscape', label: Text('عرضي'), icon: Icon(Icons.crop_landscape_rounded)),
              ],
              selected: {orientation},
              onSelectionChanged: (s) => setState(() => orientation = s.first),
            ),
            const SizedBox(height: 10),
            const Text('الهوامش (مم)'),
            Wrap(spacing: 8, children: [_num('فوق', m['top']!), _num('يمين', m['right']!), _num('تحت', m['bottom']!), _num('شمال', m['left']!)]),
            const SizedBox(height: 10),
            Wrap(spacing: 8, children: [_num('حجم الخط pt', fontSize), _num('تباعد الأسطر', lineHeight)]),
            const SizedBox(height: 6),
            SwitchListTile(contentPadding: EdgeInsets.zero, value: numbers, onChanged: (v) => setState(() => numbers = v), title: const Text('أرقام الصفحات')),
            if (numbers)
              Wrap(spacing: 12, children: [
                DropdownButton<String>(
                  value: position,
                  items: const [
                    DropdownMenuItem(value: 'right', child: Text('يمين')),
                    DropdownMenuItem(value: 'center', child: Text('في النص')),
                    DropdownMenuItem(value: 'left', child: Text('شمال')),
                  ],
                  onChanged: (v) => setState(() => position = v ?? 'center'),
                ),
                DropdownButton<String>(
                  value: format,
                  items: const [DropdownMenuItem(value: 'n/N', child: Text('1 / 3')), DropdownMenuItem(value: 'n', child: Text('1'))],
                  onChanged: (v) => setState(() => format = v ?? 'n/N'),
                ),
              ]),
          ]),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context), child: const Text('إلغاء')),
          FilledButton(
            onPressed: () => Navigator.pop(context, {
              'size': size,
              if (size == 'custom') 'width': _n(width, 210),
              if (size == 'custom') 'height': _n(height, 297),
              'orientation': orientation,
              'margins': {for (final e in m.entries) e.key: _n(e.value, 15)},
              'fontSize': _n(fontSize, 11.5),
              'lineHeight': _n(lineHeight, 1.6),
              'pageNumbers': {'enabled': numbers, 'position': position, 'format': format},
            }),
            child: const Text('تطبيق'),
          ),
        ],
      ),
    );
  }
}
