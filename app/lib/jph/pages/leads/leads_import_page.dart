import 'dart:ui' as ui;

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart' hide Text;
import 'package:provider/provider.dart';

import '../../../core/api.dart';
import '../../services/app_controller.dart';
import '../../services/jph_bridge.dart';
import '../../widgets/app_background.dart';
import '../../widgets/glass_ui.dart';
import '../../widgets/jph_form_ui.dart';
import 'leads_api.dart';
import 'leads_import.dart' show readCsv, readXlsx;
import 'leads_import_logic.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

/// استيراد العملاء المحتملين — a page, in four steps:
///  1. the file (.xlsx / .csv / tab-separated text): its rows are read on the phone;
///  2. which column is which field (guessed from Arabic or English headers, in any order; changeable);
///  3. the project for rows without one (a project or «هيتحدد بعد المكالمة»), the channel, campaign, fresh / cold and
///     who gets them;
///  4. «مراجعة»: the server checks every row WITHOUT adding anything and says, per row, new / duplicate / skipped /
///     rejected and why; project names it does not know can be matched to a project or «هيتحدد بعد المكالمة»; then
///     «استيراد» adds the valid rows. A big file goes in parts; each part has its own key, so a part sent again after a
///     lost connection is never added twice. The result lists every row that was not added, with the reason.
class LeadsImportPage extends StatefulWidget {
  final Map<String, dynamic> meta;
  const LeadsImportPage({super.key, required this.meta});
  @override
  State<LeadsImportPage> createState() => _LeadsImportPageState();
}

enum _Phase { setup, previewing, previewed, importing, interrupted, done }

class _LeadsImportPageState extends State<LeadsImportPage> {
  ApiClient get _api => JphBridge.api;
  String _file = '';
  List<List<String>> _table = [];
  List<String> _mapping = [];
  String? _readError;
  String? _project; // a project id, projectLater, or null (none picked)
  String? _channel, _campaign;
  String _kind = 'fresh';
  List<String> _assignees = [];
  final Map<String, String?> _projectMap = {}; // a project value of the file → project id / later / null (left rejected)
  _Phase _phase = _Phase.setup;
  ImportSummary? _preview;
  ImportSummary? _result;
  String? _error;
  // the import: its parts, their keys (made once, reused by every retry) and which parts are in
  List<List<Map<String, dynamic>>> _parts = [];
  List<String> _keys = [];
  final Map<int, Map<String, dynamic>> _done = {};
  String _filter = 'all';
  bool _added = false;

  List<Map<String, dynamic>> get _projects => ll(widget.meta['projects']);
  bool get _locked => _phase == _Phase.importing || _phase == _Phase.interrupted || _phase == _Phase.done || _done.isNotEmpty;
  ({List<Map<String, dynamic>> rows, int emptyLines}) get _built => buildImportRows(_table, _mapping);

  /// anything that changes what would be imported makes the preview (and any prepared keys) stale
  void _changed(VoidCallback f) => setState(() {
        f();
        _preview = null;
        _error = null;
        _parts = [];
        _keys = [];
        _phase = _Phase.setup;
      });

  Future<void> _pick() async {
    final f = await FilePicker.platform.pickFiles(type: FileType.custom, allowedExtensions: ['xlsx', 'csv', 'txt'], withData: true);
    final x = f?.files.firstOrNull;
    if (x?.bytes == null) return;
    List<List<String>> t;
    try {
      t = x!.name.toLowerCase().endsWith('.xlsx') ? readXlsx(x.bytes!) : readCsv(x.bytes!);
    } catch (_) {
      setState(() => _readError = tr('الملف ده مش مقروء — احفظه xlsx أو CSV (UTF-8) وجرّب تاني'));
      return;
    }
    // the header row: the first line with something in it
    while (t.isNotEmpty && t.first.every((c) => c.trim().isEmpty)) {
      t = t.sublist(1);
    }
    final width = t.fold<int>(0, (w, r) => r.length > w ? r.length : w);
    final headers = t.isEmpty ? <String>[] : [...t.first, for (var i = t.first.length; i < width; i++) ''];
    _changed(() {
      _file = x.name;
      _table = t;
      _mapping = guessMapping(headers);
      _projectMap.clear();
      _readError = t.length < 2 ? tr('الملف فاضي — أول صف العناوين وبعده العملاء') : null;
    });
  }

  Map<String, dynamic> _body(List<Map<String, dynamic>> rows, {required bool dry, String? key}) => {
        'rows': rows, 'kind': _kind, 'channelId': _channel, 'campaignId': _campaign, 'assignees': _assignees,
        if (_project == projectLater) 'projectLater': true else 'projectId': _project,
        'projectMap': {for (final e in _projectMap.entries) if (e.value != null) e.key: e.value},
        'fileName': _file,
        if (dry) 'dryRun': true else 'importKey': key,
      };

  String _msg(Object e) => e is ApiException ? e.message : tr('حصلت مشكلة — جرّب تاني');

  Future<void> _review() async {
    final built = _built;
    if (built.rows.isEmpty) return setState(() => _error = tr('مفيش صفوف فيها بيانات تحت العناوين'));
    if (built.rows.length > maxImportRows) return setState(() => _error = 'الملف فيه ${built.rows.length} صف — أقصى $maxImportRows في المرة');
    setState(() {
      _phase = _Phase.previewing;
      _error = null;
    });
    final s = ImportSummary();
    try {
      // a server from before this import (no preview): its /leads/import would IMPORT the «preview» rows — refuse.
      // /doc-templates/active ships with the preview (same release); an older server answers 404.
      try {
        await _api.get('/doc-templates/active');
      } on ApiException catch (e) {
        if (e.status == 404) {
          if (mounted) setState(() { _phase = _Phase.setup; _error = tr('السيرفر لسه ما اتحدثش للاستيراد الجديد — جرّب بعد تحديثه'); });
          return;
        }
      }
      for (final part in chunks(built.rows)) {
        s.add(await _api.post('/leads/import', _body(part, dry: true)));
      }
      if (!mounted) return;
      setState(() {
        _preview = s;
        _phase = _Phase.previewed;
        for (final v in s.unknownProjects.keys) {
          _projectMap.putIfAbsent(v, () => null);
        }
      });
    } catch (e) {
      if (mounted) {
        setState(() {
          _phase = _Phase.setup;
          _error = _msg(e);
        });
      }
    }
  }

  Future<void> _import() async {
    if (_parts.isEmpty) {
      _parts = chunks(_built.rows);
      _keys = [for (final _ in _parts) newImportKey()];
      _done.clear();
    }
    setState(() {
      _phase = _Phase.importing;
      _error = null;
    });
    for (var i = 0; i < _parts.length; i++) {
      if (_done.containsKey(i)) continue;
      try {
        _done[i] = await _api.post('/leads/import', _body(_parts[i], dry: false, key: _keys[i]));
        _added = true;
        if (mounted) setState(() {});
      } catch (e) {
        if (!mounted) return;
        // a lost connection: the part may or may not have arrived — «كمّل» sends it again with the same key, and the
        // server answers with what it already did instead of adding it twice
        setState(() {
          _phase = _Phase.interrupted;
          _error = e is ApiException && e.isNetwork
              ? '${tr('اتقطع الاتصال')} — ${tr('اتبعت')} ${_done.length} ${tr('من')} ${_parts.length}. ${tr('اضغط «كمّل» لما النت يرجع؛ مفيش صف هيتضاف مرتين.')}'
              : '${_msg(e)} — ${tr('اتبعت')} ${_done.length} ${tr('من')} ${_parts.length}.';
        });
        return;
      }
    }
    final s = ImportSummary();
    for (var i = 0; i < _parts.length; i++) {
      s.add(_done[i]!);
    }
    if (mounted) {
      setState(() {
        _result = s;
        _phase = _Phase.done;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    return PopScope(
      canPop: _phase != _Phase.importing && _phase != _Phase.previewing,
      onPopInvokedWithResult: (didPop, _) {},
      child: AppBackground(
        child: Directionality(
          textDirection: ui.TextDirection.rtl,
          child: Scaffold(
            backgroundColor: Colors.transparent,
            body: SafeArea(
              child: Column(children: [
                JphUi.header(context, isDark: isDark, isRTL: true, title: tr('استيراد العملاء المحتملين')),
                Expanded(
                  child: ListView(padding: const EdgeInsets.fromLTRB(14, 4, 14, 24), children: [
                    ..._fileStep(isDark),
                    if (_table.length > 1) ..._mappingStep(isDark),
                    if (_table.length > 1) ..._settingsStep(isDark),
                    if (_table.length > 1) ..._reviewStep(isDark),
                  ]),
                ),
              ]),
            ),
          ),
        ),
      ),
    );
  }

  Widget _title(bool isDark, String n, String t) => Padding(
        padding: const EdgeInsets.only(top: 16, bottom: 8),
        child: Row(children: [
          CircleAvatar(radius: 13, backgroundColor: Ar.accent, child: Text(n, style: const TextStyle(color: Colors.white, fontWeight: FontWeight.w900, fontSize: 13))),
          const SizedBox(width: 8),
          Expanded(child: Text(t, style: TextStyle(fontSize: 15.5, fontWeight: FontWeight.w900, color: JphUi.text(isDark)))),
        ]),
      );

  Widget _note(bool isDark, String t, {Color? color}) =>
      Padding(padding: const EdgeInsets.only(top: 6), child: Text(t, style: TextStyle(fontSize: 12.5, color: color ?? JphUi.sub(isDark), fontWeight: color == null ? FontWeight.w500 : FontWeight.w800)));

  List<Widget> _fileStep(bool isDark) {
    final built = _table.length > 1 ? _built : null;
    return [
      _title(isDark, '1', tr('الملف')),
      _note(isDark, tr('Excel (.xlsx) أو CSV. أول صف هو العناوين (عربي أو إنجليزي، بأي ترتيب)، وكل صف بعده عميل.')),
      const SizedBox(height: 8),
      leadBtn(isDark, _file.isEmpty ? tr('اختار الملف (xlsx / csv)') : _file, Icons.upload_file_rounded, _locked ? null : _pick, outline: true),
      if (_readError != null) _note(isDark, _readError!, color: Ar.red.shade700),
      if (built != null)
        _note(isDark, '${built.rows.length} ${tr('صف فيه بيانات')}${built.emptyLines > 0 ? ' — ${built.emptyLines} ${tr('صف فاضي في النص اتساب')}' : ''}'),
    ];
  }

  List<Widget> _mappingStep(bool isDark) {
    final headers = _table.first;
    final width = _mapping.length;
    String sample(int i) => _table.skip(1).map((r) => i < r.length ? r[i].trim() : '').where((v) => v.isNotEmpty).take(2).join(' · ');
    final missing = missingRequired(_mapping);
    return [
      _title(isDark, '2', tr('مطابقة الأعمدة')),
      for (var i = 0; i < width; i++)
        Container(
          margin: const EdgeInsets.only(bottom: 8),
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
          decoration: JphUi.box(isDark),
          child: Row(children: [
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(i < headers.length && headers[i].trim().isNotEmpty ? headers[i] : '${tr('عمود')} ${i + 1}',
                    style: TextStyle(fontWeight: FontWeight.w800, color: JphUi.text(isDark))),
                Text(sample(i), maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12, color: JphUi.sub(isDark))),
              ]),
            ),
            const SizedBox(width: 8),
            DropdownButton<String>(
              value: _mapping[i],
              onChanged: _locked
                  ? null
                  : (v) => _changed(() {
                        // a field goes to one column: the other column that had it lets it go
                        if (v != null && v.isNotEmpty && v != 'notes') {
                          for (var j = 0; j < _mapping.length; j++) {
                            if (j != i && _mapping[j] == v) _mapping[j] = '';
                          }
                        }
                        _mapping[i] = v ?? '';
                      }),
              items: [
                DropdownMenuItem(value: '', child: Text(tr('مش هيتستورد'))),
                for (final e in importFields.entries)
                  DropdownMenuItem(value: e.key, child: Text('${tr(e.value)}${requiredImportFields.contains(e.key) ? ' *' : ''}')),
              ],
            ),
          ]),
        ),
      if (missing.isNotEmpty) _note(isDark, '${tr('لازم تحدد عمود')}: ${missing.map(tr).join(' و ')}', color: Ar.red.shade700),
    ];
  }

  List<Widget> _settingsStep(bool isDark) {
    final camps = ll(widget.meta['campaigns']).where((c) {
      final chs = [for (final x in (c['channelIds'] as List? ?? [if (c['channelId'] != null) c['channelId']])) '$x'];
      return _channel == null || chs.isEmpty || chs.contains(_channel);
    }).toList();
    final people = ll(widget.meta['assignees']);
    final hasProjectColumn = _mapping.contains('project');
    final projectItems = [
      {'id': projectLater, 'name': tr('هيتحدد بعد المكالمة')},
      ..._projects,
    ];
    return [
      _title(isDark, '3', tr('الإعدادات')),
      refPicker(context, isDark, hasProjectColumn ? tr('المشروع (للصفوف اللي خانة مشروعها فاضية)') : tr('المشروع (لكل الصفوف)'),
          Icons.apartment_rounded, projectItems, _project, _locked ? (_) {} : (v) => _changed(() => _project = v)),
      if (_project == null && !hasProjectColumn)
        _note(isDark, tr('اختار مشروع أو «هيتحدد بعد المكالمة» — من غيره كل الصفوف هتترفض.'), color: Ar.amber.shade800),
      const SizedBox(height: 8),
      refPicker(context, isDark, tr('القناة'), Icons.campaign_rounded, ll(widget.meta['channels']), _channel, _locked ? (_) {} : (v) => _changed(() {
            _channel = v;
            _campaign = null;
          })),
      if (camps.isNotEmpty) ...[
        const SizedBox(height: 8),
        refPicker(context, isDark, tr('الحملة'), Icons.ads_click_rounded, camps, _campaign, _locked ? (_) {} : (v) => _changed(() => _campaign = v)),
      ],
      const SizedBox(height: 8),
      SegmentedButton<String>(
        segments: [ButtonSegment(value: 'fresh', label: Text(tr('جديد'))), ButtonSegment(value: 'cold', label: Text(tr('مكالمات باردة')))],
        selected: {_kind},
        onSelectionChanged: _locked ? null : (s) => _changed(() => _kind = s.first),
      ),
      if (people.isNotEmpty) ...[
        const SizedBox(height: 8),
        JphUi.picker(
          isDark: isDark, icon: Icons.groups_rounded, iconColor: Ar.accent, label: tr('وزّع على'),
          value: _assignees.isEmpty ? tr('من غير (تفضل مش متوزعة)') : '${_assignees.length} سيلز بالدور',
          onTap: _locked
              ? null
              : () async {
                  final v = await pickPeople(context, isDark, tr('وزّع على'), people, selected: _assignees);
                  if (v != null) _changed(() => _assignees = v);
                },
        ),
      ],
    ];
  }

  Widget _stat(bool isDark, String label, int n, Color c, String key) => GestureDetector(
        onTap: () => setState(() => _filter = _filter == key ? 'all' : key),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
          decoration: BoxDecoration(
            color: c.withOpacity(_filter == key ? 0.28 : 0.12),
            borderRadius: BorderRadius.circular(12),
            border: Border.all(color: c.withOpacity(0.5)),
          ),
          child: Column(children: [
            Text('$n', style: TextStyle(fontWeight: FontWeight.w900, fontSize: 18, color: JphUi.text(isDark))),
            Text(label, style: TextStyle(fontSize: 11.5, color: JphUi.text(isDark))),
          ]),
        ),
      );

  Widget _summary(bool isDark, ImportSummary s, {required bool after}) {
    const statusAr = {'new': 'جديد', 'duplicate': 'مكرر', 'skipped': 'متخطي', 'rejected': 'مرفوض'};
    final rows = s.rows.where((r) => _filter == 'all' ? r['status'] == 'skipped' || r['status'] == 'rejected' : r['status'] == _filter).toList()
      ..sort((a, b) => ((a['row'] as num?) ?? 0).compareTo((b['row'] as num?) ?? 0));
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Wrap(spacing: 8, runSpacing: 8, children: [
        _stat(isDark, after ? tr('اتضاف جديد') : tr('هيتضاف جديد'), s.newLeads, Ar.green, 'new'),
        _stat(isDark, after ? tr('اتضاف مكرر (راح لسيلزه)') : tr('مكرر (هيروح لسيلزه)'), s.duplicates, Ar.info, 'duplicate'),
        _stat(isDark, tr('متخطي (متكرر في الملف)'), s.skipped, Ar.amber, 'skipped'),
        _stat(isDark, tr('مرفوض'), s.rejected, Ar.red, 'rejected'),
      ]),
      if (rows.isNotEmpty) ...[
        const SizedBox(height: 10),
        for (final r in rows.take(300))
          Container(
            margin: const EdgeInsets.only(bottom: 6),
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
            decoration: JphUi.box(isDark),
            child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
              SizedBox(width: 64, child: Text('${tr('صف')} ${r['row']}', style: TextStyle(fontWeight: FontWeight.w900, color: JphUi.text(isDark)))),
              Expanded(
                child: Text(
                  [tr(statusAr['${r['status']}'] ?? '${r['status']}'), if (r['reason'] != null) '${r['reason']}',
                    if (r['project'] != null) r['project'] == projectLater ? tr('هيتحدد بعد المكالمة') : '${r['project']}'].join(' — '),
                  style: TextStyle(fontSize: 12.5, color: JphUi.text(isDark)),
                ),
              ),
            ]),
          ),
        if (rows.length > 300) _note(isDark, '${tr('ظاهر أول 300 من')} ${rows.length}'),
      ],
    ]);
  }

  List<Widget> _reviewStep(bool isDark) {
    final missing = missingRequired(_mapping);
    final p = _preview;
    final toAdd = p == null ? 0 : p.added;
    final unknown = p?.unknownProjects.keys.toList() ?? const <String>[];
    final projectItems = [{'id': projectLater, 'name': tr('هيتحدد بعد المكالمة')}, ..._projects];
    return [
      _title(isDark, '4', tr('المراجعة والاستيراد')),
      if (_phase == _Phase.setup || _phase == _Phase.previewing)
        leadBtn(isDark, _phase == _Phase.previewing ? tr('بيراجع الصفوف…') : tr('مراجعة الملف (من غير ما يضيف حاجة)'), Icons.fact_check_rounded,
            missing.isNotEmpty || _phase == _Phase.previewing ? null : _review),
      if (p != null && _phase != _Phase.done) ...[
        const SizedBox(height: 8),
        _summary(isDark, p, after: false),
        if (unknown.isNotEmpty) ...[
          const SizedBox(height: 12),
          _note(isDark, tr('مشاريع في الملف مش موجودة في المشاريع — اختار لكل واحد، أو سيبه وصفوفه هتترفض:'), color: Ar.amber.shade800),
          for (final v in unknown) ...[
            const SizedBox(height: 6),
            refPicker(context, isDark, '«$v» (${p.unknownProjects[v]} ${tr('صف')})', Icons.help_outline_rounded, projectItems, _projectMap[v],
                _locked ? (_) {} : (x) => _changed(() => _projectMap[v] = x)),
          ],
          const SizedBox(height: 6),
          leadBtn(isDark, tr('راجع تاني بالاختيارات دي'), Icons.refresh_rounded, _locked ? null : _review, outline: true),
        ],
        const SizedBox(height: 12),
        if (_phase == _Phase.previewed)
          leadBtn(isDark, toAdd == 0 ? tr('مفيش صف صالح للاستيراد') : '${tr('استيراد')} $toAdd ${tr('عميل')}', Icons.cloud_upload_rounded,
              toAdd == 0 ? null : _import),
      ],
      if (_phase == _Phase.importing)
        Padding(
          padding: const EdgeInsets.only(top: 10),
          child: Column(children: [
            LinearProgressIndicator(value: _parts.isEmpty ? null : _done.length / _parts.length),
            _note(isDark, '${tr('بيستورد')}… ${_done.length} / ${_parts.length}'),
          ]),
        ),
      if (_phase == _Phase.interrupted) ...[
        const SizedBox(height: 8),
        leadBtn(isDark, tr('كمّل الاستيراد'), Icons.play_arrow_rounded, _import),
      ],
      if (_error != null) _note(isDark, _error!, color: Ar.red.shade700),
      if (_phase == _Phase.done && _result != null) ...[
        const SizedBox(height: 8),
        Text(tr('نتيجة الاستيراد'), style: TextStyle(fontWeight: FontWeight.w900, fontSize: 15, color: JphUi.text(isDark))),
        const SizedBox(height: 6),
        _summary(isDark, _result!, after: true),
        const SizedBox(height: 12),
        leadBtn(isDark, tr('تمام'), Icons.check_rounded, () => Navigator.pop(context, _added)),
      ],
    ];
  }
}
