import 'package:flutter/material.dart' hide Text;
import 'package:provider/provider.dart';
import '../../services/api_service.dart';
import '../../services/app_controller.dart';
import '../../theme/app_colors.dart';
import '../../widgets/app_background.dart';
import '../../widgets/glass_ui.dart';
import '../../widgets/glass_ui_widgets.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

/// قفل شهور الـ KPI (proposed 100) — GET /kpi/periods, POST /kpi/periods/:month/close | reopen.
/// The server is the only truth: it locks the month, refuses a second / contradictory request, and says who may
/// close / reopen (`canManage`: the owner and the administrative officer, by role key). After every attempt — done
/// or refused — the list is read again from the server. One request at a time from this screen.
class KpiPeriodsPage extends StatefulWidget {
  const KpiPeriodsPage({super.key, this.now});

  /// for tests: «today» (the running month can not be closed)
  final DateTime? now;

  @override
  State<KpiPeriodsPage> createState() => _KpiPeriodsPageState();
}

const _monthsAr = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
String _two(int v) => v.toString().padLeft(2, '0');

/// the finished months the screen offers, newest first (the running month is never closable)
List<String> kpiClosableMonths(DateTime now, {int count = 12}) {
  final out = <String>[];
  var y = now.year, m = now.month;
  for (var i = 0; i < count; i++) {
    m--;
    if (m == 0) {
      m = 12;
      y--;
    }
    out.add('$y-${_two(m)}');
  }
  return out;
}

String kpiMonthLabel(String month) {
  final p = month.split('-');
  final m = p.length > 1 ? int.tryParse(p[1]) : null;
  return m == null || m < 1 || m > 12 ? month : '${_monthsAr[m - 1]} ${p[0]}';
}

/// the reopen reason the server accepts: 5–500 characters after trimming
bool kpiReopenReasonOk(String s) => s.trim().length >= 5 && s.trim().length <= 500;

class _KpiPeriodsPageState extends State<KpiPeriodsPage> {
  bool _loading = true, _installed = false, _canManage = false;
  String? _loadError;
  /// the month a request is running for (every action button is disabled meanwhile)
  String? _busy;
  Map<String, Map<String, dynamic>> _byMonth = {};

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
    final r = await ApiService.post({'action': 'kpi_periods'});
    if (!mounted) return;
    setState(() {
      _loading = false;
      if (r['success'] != true) {
        _loadError = '${r['message'] ?? 'حدث خطأ غير متوقع'}';
        return;
      }
      _installed = r['installed'] == true;
      _canManage = r['canManage'] == true;
      _byMonth = {
        for (final p in ((r['periods'] as List?) ?? const []).whereType<Map>())
          '${p['period']}'.substring(0, 7): p.cast<String, dynamic>(),
      };
    });
  }

  Future<void> _run(String month, Map<String, dynamic> request) async {
    if (_busy != null) return; // one request at a time
    setState(() => _busy = month);
    final r = await ApiService.post(request);
    if (!mounted) return;
    if (r['success'] != true && r['status'] == 403) _canManage = false;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(
      content: Text('${r['message'] ?? ''}'),
      backgroundColor: r['success'] == true ? Ar.green : Ar.red,
    ));
    // done or refused (e.g. someone else closed it a moment ago): the server's state is shown again
    await _load();
    if (mounted) setState(() => _busy = null);
  }

  Future<void> _close(String month) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text('قفل ${kpiMonthLabel(month)}'),
        content: const Text('هيتحسب الشهر آخر مرة وبعدها يتقفل: مفيش تعديل ولا إعادة حساب لحد ما يتفتح تاني.'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('إلغاء')),
          ElevatedButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('قفل الشهر')),
        ],
      ),
    );
    if (ok == true) await _run(month, {'action': 'kpi_period_close', 'month': month});
  }

  Future<void> _reopen(String month) async {
    final ctl = TextEditingController();
    final reason = await showDialog<String>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setLocal) => AlertDialog(
          title: Text('فتح ${kpiMonthLabel(month)}'),
          content: TextField(
            key: const ValueKey('kpi-reopen-reason'),
            controller: ctl,
            maxLength: 500,
            maxLines: 3,
            onChanged: (_) => setLocal(() {}),
            decoration: InputDecoration(labelText: txs('سبب الفتح (5 حروف على الأقل)')),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('إلغاء')),
            ElevatedButton(
              onPressed: kpiReopenReasonOk(ctl.text) ? () => Navigator.pop(ctx, ctl.text.trim()) : null,
              child: const Text('فتح الشهر'),
            ),
          ],
        ),
      ),
    );
    if (reason != null) await _run(month, {'action': 'kpi_period_reopen', 'month': month, 'reason': reason});
  }

  String _when(Object? v) {
    final d = DateTime.tryParse('${v ?? ''}')?.toLocal();
    return d == null ? '' : '${d.year}-${_two(d.month)}-${_two(d.day)} ${_two(d.hour)}:${_two(d.minute)}';
  }

  Widget _month(String month, TextStyle sub) {
    final p = _byMonth[month];
    final closed = p?['status'] == 'closed';
    final history = ((p?['history'] as List?) ?? const []).whereType<Map>().toList();
    final busy = _busy != null;
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: GlassCard(
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Row(children: [
            Icon(closed ? Icons.lock_rounded : Icons.lock_open_rounded, color: closed ? Ar.red : Ar.green),
            const SizedBox(width: 8),
            Expanded(child: Text(kpiMonthLabel(month), style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700))),
            Text(closed ? 'مقفول' : 'مفتوح', style: TextStyle(fontWeight: FontWeight.w700, color: closed ? Ar.red : Ar.green)),
          ]),
          if (closed && p?['closed_by_name'] != null)
            Padding(padding: const EdgeInsets.only(top: 4), child: Text('اتقفل بواسطة ${p!['closed_by_name']} — ${_when(p!['closed_at'])}', style: sub)),
          for (final h in history)
            Text('${h['action'] == 'close' ? 'قفل' : 'فتح'} • ${h['by'] ?? '—'} • ${_when(h['at'])}${h['reason'] != null ? ' • ${h['reason']}' : ''}', style: sub),
          if (_canManage)
            Align(
              alignment: AlignmentDirectional.centerEnd,
              child: _busy == month
                  ? const Padding(padding: EdgeInsets.all(8), child: SizedBox(width: 22, height: 22, child: CircularProgressIndicator(strokeWidth: 2)))
                  : TextButton.icon(
                      key: ValueKey('kpi-${closed ? 'reopen' : 'close'}-$month'),
                      onPressed: busy ? null : () => closed ? _reopen(month) : _close(month),
                      icon: Icon(closed ? Icons.lock_open_rounded : Icons.lock_rounded),
                      label: Text(closed ? 'فتح الشهر' : 'قفل الشهر'),
                    ),
            ),
        ]),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final isDark = Provider.of<AppController>(context).isDark;
    final sub = TextStyle(fontSize: 13, height: 1.5, color: isDark ? AppColors.onSurfaceVariantDark : AppColors.onSurfaceVariantLight);
    final months = kpiClosableMonths(widget.now ?? DateTime.now());
    return AppBackground(
      child: Scaffold(
        backgroundColor: Colors.transparent,
        appBar: AppBar(
          backgroundColor: Colors.transparent,
          elevation: 0,
          title: const Text('قفل شهور الـ KPI', style: TextStyle(fontSize: 18, fontWeight: FontWeight.w700)),
          leading: IconButton(icon: const Icon(Icons.arrow_back), onPressed: () => Navigator.of(context).pop()),
        ),
        body: _loading && _byMonth.isEmpty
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
                : !_installed
                    ? const Center(child: Padding(padding: EdgeInsets.all(24), child: Text('قفل الشهور لسه مش متفعّل على السيرفر', textAlign: TextAlign.center)))
                    : ListView(padding: const EdgeInsets.all(16), children: [
                        Padding(
                          padding: const EdgeInsets.only(bottom: 12),
                          child: Text(
                              _canManage
                                  ? 'الشهر المقفول مفيش فيه تعديل ولا إعادة حساب. الفتح محتاج سبب مكتوب، وكل قفل وفتح بيتسجّل.'
                                  : 'عرض فقط — قفل وفتح الشهور للمالك والمسؤول الإداري بس',
                              style: sub),
                        ),
                        for (final m in months) _month(m, sub),
                      ]),
      ),
    );
  }
}
