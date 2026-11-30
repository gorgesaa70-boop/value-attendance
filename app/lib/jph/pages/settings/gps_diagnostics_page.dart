import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart' hide Text;
import 'package:geolocator/geolocator.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

import '../../../core/location_fix.dart';
import '../../../core/office_wifi.dart';
import '../../services/api_service.dart';
import '../../widgets/glass_ui.dart';

/// «فحص الـ GPS»: everything the location check measures, so an employee (or HR on his phone) can see why a punch
/// was refused — location service, permission, precise / approximate, the readings and their spread, the fused fix,
/// the distance to the office and the confidence, the company limits and mode, and the phone clock against the server.
class GpsDiagnosticsPage extends StatefulWidget {
  final FixReport? report;
  const GpsDiagnosticsPage({super.key, this.report});

  @override
  State<GpsDiagnosticsPage> createState() => _GpsDiagnosticsPageState();
}

class _GpsDiagnosticsPageState extends State<GpsDiagnosticsPage> {
  FixReport? _r;
  bool _busy = false;
  bool? _service;
  String _perm = '…', _accuracy = '…';
  Duration? _skew;

  @override
  void initState() {
    super.initState();
    _r = widget.report ?? LocationFix.last;
    _env();
  }

  Future<void> _env() async {
    final service = await Geolocator.isLocationServiceEnabled();
    final perm = await Geolocator.checkPermission();
    var acc = 'غير معروف';
    if (!kIsWeb) {
      try {
        acc = await Geolocator.getLocationAccuracy() == LocationAccuracyStatus.reduced ? 'تقريبي فقط' : 'دقيق';
      } catch (_) {}
    }
    Duration? skew;
    try {
      final r = await ApiService.post({'action': 'location_policy'});
      final st = DateTime.tryParse('${r['serverTime'] ?? ''}');
      if (st != null) skew = DateTime.now().toUtc().difference(st);
    } catch (_) {}
    if (!mounted) return;
    setState(() {
      _service = service;
      _perm = switch (perm) {
        LocationPermission.always => 'مسموح دايمًا',
        LocationPermission.whileInUse => 'مسموح أثناء الاستخدام',
        LocationPermission.denied => 'مش مسموح',
        LocationPermission.deniedForever => 'مرفوض نهائيًا — من الإعدادات',
        _ => 'غير معروف',
      };
      _accuracy = acc;
      _skew = skew;
    });
  }

  Future<void> _test() async {
    setState(() => _busy = true);
    FixPolicy policy;
    try {
      policy = FixPolicy.from((await ApiService.post({'action': 'location_policy'}))['policy']);
    } catch (_) {
      policy = const FixPolicy();
    }
    final r = await LocationFix.acquire(policy);
    if (!mounted) return;
    setState(() {
      _r = r;
      _busy = false;
    });
    _env();
  }

  Widget _row(String k, String v, {Color? c}) => Padding(
        padding: const EdgeInsets.symmetric(vertical: 5),
        child: Row(children: [
          Expanded(child: Text(k, style: const TextStyle(fontWeight: FontWeight.w600))),
          Flexible(child: Text(v, textAlign: TextAlign.end, style: TextStyle(color: c, fontWeight: FontWeight.w700))),
        ]),
      );

  @override
  Widget build(BuildContext context) {
    final r = _r, f = r?.fix;
    String m(double? v) => v == null ? '—' : '${v.toStringAsFixed(v < 10 ? 1 : 0)} متر';
    final skewS = _skew?.inSeconds;
    return Scaffold(
      appBar: AppBar(title: const Text('فحص الـ GPS')),
      body: ListView(padding: const EdgeInsets.all(16), children: [
        Card(child: Padding(padding: const EdgeInsets.all(14), child: Column(children: [
          _row('خدمة الموقع (GPS)', _service == null ? '…' : _service! ? 'شغالة' : 'مقفولة', c: _service == false ? Ar.red : null),
          _row('صلاحية الموقع', _perm),
          _row('نوع الموقع', _accuracy, c: _accuracy == 'تقريبي فقط' ? Ar.red : null),
          _row('فرق ساعة الموبايل عن السيرفر', skewS == null ? '—' : '${skewS.abs()} ثانية',
              c: skewS != null && skewS.abs() > 60 ? Ar.red : null),
        ]))),
        const SizedBox(height: 10),
        if (r != null)
          Card(child: Padding(padding: const EdgeInsets.all(14), child: Column(children: [
            _row('النتيجة', r.state.message,
                c: r.state == FixState.verified || r.state == FixState.noOffice || r.state == FixState.wifi ? Ar.green : Ar.amber),
            _row('الواي فاي', r.wifiBssid == null
                ? 'مش متصل (أو مش متاح)'
                : '${r.wifiSsid ?? 'شبكة'} — ${OfficeWifi.onOffice(r.wifiBssid, r.policy.offices) ? 'واي فاي المكتب ✅' : 'مش من شبكات المكتب'}'),
            _row('عدد القراءات', f == null ? '${r.samples.length}' : '${f.samples} مقبولة · ${f.dropped} مستبعدة (شاذة)'),
            _row('أفضل دقة', m(r.samples.isEmpty ? null : r.samples.map((s) => s.accuracyM).reduce((a, b) => a < b ? a : b))),
            _row('دقة الموقع النهائي', m(f?.accuracyM)),
            _row('تذبذب القراءات', m(f?.spreadM)),
            _row('الموقع مستقر', r.stable ? 'أيوه' : 'لأ', c: r.stable ? null : Ar.amber),
            _row('بعد عن حدود المكتب', r.distanceM == null ? '—' : r.distanceM! <= 0 ? 'جوه (${(-r.distanceM!).round()} متر من الحد)' : '${r.distanceM!.round()} متر برة'),
            _row('الثقة إنك جوه المكتب', r.confidence == null ? '—' : '${(r.confidence! * 100).round()}%'),
            _row('برامج تغيير الموقع', f == null ? '—' : f.mocked ? 'مكتشف ⚠️' : f.frozen ? 'قراءات ثابتة بشكل مش طبيعي ⚠️'
                : defaultTargetPlatform == TargetPlatform.android ? 'مفيش' : 'الموبايل مش بيبلّغ عنها'),
            _row('وقت القراءة', f == null ? '—' : '${DateTime.now().toUtc().difference(f.fixAt).inSeconds} ثانية قبل كده'),
            _row('مدة الفحص', '${r.took.inSeconds} ثانية (${r.rounds} محاولة)'),
            _row('حد الدقة المطلوب', m(r.policy.maxAccuracyM)),
            _row('طريقة التطبيق', r.policy.mode == 'enforce' ? 'تطبيق (إلزام)' : 'مراقبة'),
            _row('المكاتب', '${r.policy.offices.length}'),
          ]))),
        if (r != null && r.samples.isNotEmpty) ...[
          const SizedBox(height: 10),
          Card(child: Padding(padding: const EdgeInsets.all(14), child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            const Text('القراءات', style: TextStyle(fontWeight: FontWeight.w800)),
            for (final (i, s) in r.samples.indexed)
              Text('${i + 1}) دقة ${s.accuracyM.toStringAsFixed(1)} م — ${s.lat.toStringAsFixed(6)}, ${s.lng.toStringAsFixed(6)}${s.mocked ? ' ⚠️' : ''}',
                  textDirection: TextDirection.ltr),
          ]))),
        ],
        const SizedBox(height: 16),
        FilledButton.icon(
          onPressed: _busy ? null : _test,
          icon: _busy ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2)) : const Icon(Icons.gps_fixed_rounded),
          label: Text(_busy ? FixState.improving.message : 'افحص دلوقتي'),
        ),
      ]),
    );
  }
}
