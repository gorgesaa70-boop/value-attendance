import 'package:flutter/material.dart' hide Text;
import 'package:provider/provider.dart';
import '../../services/api_service.dart';
import '../../services/app_controller.dart';
import '../../theme/app_colors.dart';
import '../../widgets/app_background.dart';
import '../../widgets/glass_ui.dart';
import '../../widgets/glass_ui_widgets.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

/// قوالب الـ KPI حسب الوظيفة (100) — GET /kpi/templates, POST /kpi/templates/:id/apply.
/// A template is only a suggestion: the person gives every weight and target (the server invents none), only the
/// template's own KPIs can be used, an inactive KPI cannot be (it stays inactive — activate it from the KPI screen),
/// and applying creates the position's new KPI set (weights total 100). The server is the only judge: its refusal is
/// shown as it says it.
class KpiTemplatesPage extends StatefulWidget {
  const KpiTemplatesPage({super.key});

  @override
  State<KpiTemplatesPage> createState() => _KpiTemplatesPageState();
}

/// one KPI line of the apply form
class KpiTemplateLine {
  KpiTemplateLine(this.kpiId, this.name, {required this.active});
  final String kpiId, name;
  final bool active;
  bool use = false;
  String weight = '', target = '';
}

double? _n(String s) => double.tryParse(s.trim().replaceAll('٫', '.'));

/// the total of the chosen weights, rounded to cents as the server does
double kpiTemplateTotal(List<KpiTemplateLine> lines) =>
    (lines.where((l) => l.use).fold<double>(0, (t, l) => t + (_n(l.weight) ?? 0)) * 100).round() / 100;

/// ready to send: at least one KPI, each chosen one active with a weight and a target above zero, weights total 100
bool kpiTemplateReady(List<KpiTemplateLine> lines) {
  final chosen = lines.where((l) => l.use).toList();
  if (chosen.isEmpty || chosen.length > 20) return false;
  for (final l in chosen) {
    final w = _n(l.weight), t = _n(l.target);
    if (!l.active || w == null || w <= 0 || w > 100 || t == null || t <= 0) return false;
  }
  return kpiTemplateTotal(lines) == 100;
}

class _KpiTemplatesPageState extends State<KpiTemplatesPage> {
  bool _loading = true, _installed = false;
  String? _loadError;
  List<Map<String, dynamic>> _templates = const [];

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _loadError = null;
    });
    final r = await ApiService.post({'action': 'kpi_templates'});
    if (!mounted) return;
    setState(() {
      _loading = false;
      if (r['success'] != true) {
        _loadError = '${r['message'] ?? 'حدث خطأ غير متوقع'}';
        return;
      }
      _installed = r['installed'] == true;
      _templates = ((r['templates'] as List?) ?? const []).whereType<Map>().map((t) => t.cast<String, dynamic>()).toList();
    });
  }

  Future<void> _apply(Map<String, dynamic> t) async {
    final lines = [
      for (final i in ((t['items'] as List?) ?? const []).whereType<Map>())
        KpiTemplateLine('${i['kpiId']}', '${i['nameAr'] ?? i['key']}', active: i['active'] == true),
    ];
    final done = await showModalBottomSheet<bool>(
      context: context,
      isScrollControlled: true,
      builder: (ctx) => _ApplySheet(template: t, lines: lines),
    );
    if (done == true) await _load();
  }

  @override
  Widget build(BuildContext context) {
    final isDark = Provider.of<AppController>(context).isDark;
    final sub = TextStyle(fontSize: 13, height: 1.5, color: isDark ? AppColors.onSurfaceVariantDark : AppColors.onSurfaceVariantLight);
    return AppBackground(
      child: Scaffold(
        backgroundColor: Colors.transparent,
        appBar: AppBar(
          backgroundColor: Colors.transparent,
          elevation: 0,
          title: const Text('قوالب الـ KPI حسب الوظيفة', style: TextStyle(fontSize: 18, fontWeight: FontWeight.w700)),
          leading: IconButton(icon: const Icon(Icons.arrow_back), onPressed: () => Navigator.of(context).pop()),
        ),
        body: _loading && _templates.isEmpty
            ? const Center(child: CircularProgressIndicator())
            : _loadError != null
                ? Center(
                    child: Padding(
                      padding: const EdgeInsets.all(24),
                      child: Column(mainAxisSize: MainAxisSize.min, children: [
                        Text(_loadError!, textAlign: TextAlign.center),
                        const SizedBox(height: 12),
                        OutlinedButton(onPressed: _load, child: const Text('حاول تاني')),
                      ]),
                    ),
                  )
                : !_installed || _templates.isEmpty
                    ? const Center(child: Padding(padding: EdgeInsets.all(24), child: Text('مفيش قوالب KPI على السيرفر', textAlign: TextAlign.center)))
                    : ListView(padding: const EdgeInsets.all(16), children: [
                        Padding(
                          padding: const EdgeInsets.only(bottom: 12),
                          child: Text('القالب اقتراح بس: إنت اللي بتحدد الأوزان والمستهدف، ومجموع الأوزان لازم يبقى 100%. '
                              'التطبيق بيعمل مجموعة مؤشرات جديدة للوظيفة، والشهور اللي فاتت بتفضل زي ما هي.', style: sub),
                        ),
                        for (final t in _templates) _card(t, sub),
                      ]),
      ),
    );
  }

  Widget _card(Map<String, dynamic> t, TextStyle sub) {
    final items = ((t['items'] as List?) ?? const []).whereType<Map>().toList();
    final applied = t['applied_at'] != null;
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: GlassCard(
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Row(children: [
            const Icon(Icons.badge_outlined),
            const SizedBox(width: 8),
            Expanded(child: Text('${t['name']}', style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700))),
            if (applied) const Text('اتطبّق', style: TextStyle(fontWeight: FontWeight.w700, color: Ar.green)),
          ]),
          Text('${t['role_name'] ?? t['role_key']}', style: sub),
          if ('${t['note'] ?? ''}'.isNotEmpty) Text('${t['note']}', style: sub),
          const SizedBox(height: 6),
          for (final i in items)
            Text('• ${i['nameAr'] ?? i['key']}${i['active'] == true ? '' : ' (غير مفعّل)'}', style: sub),
          Align(
            alignment: AlignmentDirectional.centerEnd,
            child: TextButton.icon(
              key: ValueKey('kpi-template-apply-${t['id']}'),
              onPressed: () => _apply(t),
              icon: const Icon(Icons.playlist_add_check_rounded),
              label: Text(applied ? 'تطبيق تاني' : 'تطبيق على الوظيفة'),
            ),
          ),
        ]),
      ),
    );
  }
}

class _ApplySheet extends StatefulWidget {
  const _ApplySheet({required this.template, required this.lines});
  final Map<String, dynamic> template;
  final List<KpiTemplateLine> lines;

  @override
  State<_ApplySheet> createState() => _ApplySheetState();
}

class _ApplySheetState extends State<_ApplySheet> {
  bool _busy = false;

  Future<void> _send() async {
    if (_busy || !kpiTemplateReady(widget.lines)) return; // one request at a time
    setState(() => _busy = true);
    final r = await ApiService.post({
      'action': 'kpi_template_apply',
      'id': widget.template['id'],
      'items': [
        for (final l in widget.lines.where((l) => l.use)) {'kpiId': l.kpiId, 'weight': _n(l.weight), 'target': _n(l.target)},
      ],
    });
    if (!mounted) return;
    setState(() => _busy = false);
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(
      content: Text('${r['message'] ?? ''}'),
      backgroundColor: r['success'] == true ? Ar.green : Ar.red,
    ));
    if (r['success'] == true) Navigator.pop(context, true);
  }

  @override
  Widget build(BuildContext context) {
    final total = kpiTemplateTotal(widget.lines);
    final ready = kpiTemplateReady(widget.lines);
    return SafeArea(
      child: Directionality(
        textDirection: TextDirection.rtl,
        child: Padding(
          padding: EdgeInsets.fromLTRB(16, 16, 16, 16 + MediaQuery.of(context).viewInsets.bottom),
          child: SingleChildScrollView(
            child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, mainAxisSize: MainAxisSize.min, children: [
              Text('تطبيق: ${widget.template['name']}', style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
              const SizedBox(height: 8),
              for (final l in widget.lines) _line(l),
              const SizedBox(height: 8),
              Text('مجموع الأوزان: $total%', key: const ValueKey('kpi-template-total'),
                  style: TextStyle(fontWeight: FontWeight.w700, color: total == 100 ? Ar.green : Ar.red)),
              const SizedBox(height: 8),
              ElevatedButton(
                key: const ValueKey('kpi-template-send'),
                onPressed: ready && !_busy ? _send : null,
                child: _busy
                    ? const SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2))
                    : const Text('تطبيق'),
              ),
            ]),
          ),
        ),
      ),
    );
  }

  Widget _line(KpiTemplateLine l) => Padding(
        padding: const EdgeInsets.only(bottom: 6),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          CheckboxListTile(
            key: ValueKey('kpi-template-use-${l.kpiId}'),
            contentPadding: EdgeInsets.zero,
            value: l.use,
            onChanged: l.active ? (v) => setState(() => l.use = v == true) : null,
            title: Text(l.name),
            subtitle: l.active ? null : const Text('غير مفعّل — فعّله الأول من شاشة المؤشرات'),
          ),
          if (l.use)
            Row(children: [
              Expanded(
                child: TextFormField(
                  key: ValueKey('kpi-template-weight-${l.kpiId}'),
                  initialValue: l.weight,
                  keyboardType: const TextInputType.numberWithOptions(decimal: true),
                  decoration: InputDecoration(labelText: txs('الوزن %')),
                  onChanged: (v) => setState(() => l.weight = v),
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: TextFormField(
                  key: ValueKey('kpi-template-target-${l.kpiId}'),
                  initialValue: l.target,
                  keyboardType: const TextInputType.numberWithOptions(decimal: true),
                  decoration: InputDecoration(labelText: txs('المستهدف')),
                  onChanged: (v) => setState(() => l.target = v),
                ),
              ),
            ]),
        ]),
      );
}
