import 'package:flutter/material.dart' hide Text;
import 'package:geolocator/geolocator.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

import '../../core/location_fix.dart';
import '../../core/office_wifi.dart';
import '../pages/settings/gps_diagnostics_page.dart';
import '../services/api_service.dart';
import 'glass_ui.dart';

/// The location check before a punch (check-in / check-out): live progress («جاري تحسين الموقع…»), then the verdict
/// in plain Arabic with what to do. Returns the report to send, or null when the employee cancelled / the phone can't
/// give a location. The server still decides — under «monitor» the employee may send a doubtful reading anyway (it is
/// recorded as doubtful), under «enforce» only a retry is offered.
class LocationGate {
  LocationGate._();

  /// the company rules for the phone (offices, accuracy limit, mode) and whether this punch is a check-out
  static Future<(FixPolicy, bool)> _policy() async {
    final r = await ApiService.post({'action': 'location_policy'});
    return (FixPolicy.from(r['policy']), r['checkedIn'] == true);
  }

  /// go = false: cancelled (nothing is sent). go = true with no report: the company does not use the location.
  static Future<({bool go, FixReport? report})> run(BuildContext context) async {
    FixPolicy policy;
    bool checkOut;
    try {
      (policy, checkOut) = await _policy();
    } catch (_) {
      policy = const FixPolicy();
      checkOut = false;
    }
    if (!policy.gpsRequired) return (go: true, report: null); // the company does not use the location: as before
    if (!context.mounted) return (go: false, report: null);
    final r = await showDialog<FixReport>(
      context: context,
      barrierDismissible: false,
      builder: (_) => _GateDialog(policy: policy, checkOut: checkOut),
    );
    return (go: r != null, report: r);
  }
}

class _GateDialog extends StatefulWidget {
  final FixPolicy policy;
  final bool checkOut;
  const _GateDialog({required this.policy, required this.checkOut});

  @override
  State<_GateDialog> createState() => _GateDialogState();
}

class _GateDialogState extends State<_GateDialog> {
  FixReport? _r;

  @override
  void initState() {
    super.initState();
    _measure();
  }

  Future<void> _measure() async {
    setState(() => _r = null);
    final r = await LocationFix.acquire(widget.policy);
    if (!mounted) return;
    setState(() => _r = r);
    if (_ok(r)) {
      await Future.delayed(const Duration(milliseconds: 900));
      if (mounted) Navigator.pop(context, r);
    } else {
      _report(r);
    }
  }

  /// the phone stopped this try: tell the server, so the evidence list shows it with its reading (2026-12-02;
  /// recording only — best effort, never blocks or shows an error)
  void _report(FixReport r) {
    final f = r.fix;
    ApiService.post({
      'action': 'attendance_attempt',
      'step': widget.checkOut ? 'check_out' : 'check_in',
      'state': r.state.name,
      if (f != null) ...{'lat': f.lat, 'lng': f.lng, 'accuracyM': double.parse(f.accuracyM.toStringAsFixed(1))},
      if (f?.mocked == true) 'mocked': true,
      if (r.distanceM != null) 'distanceM': r.distanceM!.round(),
      'wifiConnected': OfficeWifi.onOffice(r.wifiBssid, widget.policy.offices),
      'wifiHeard': r.wifiSeen.isNotEmpty,
      // 2026-12-05: what happened to the scan, and whether a GPS-provider fix was there (numbers / words only)
      if (r.wifiScan != null) 'wifiScan': r.wifiScan,
      if (r.wifiSeen.isNotEmpty) 'wifiBestRssi': r.wifiSeen.map((s) => s.rssi).reduce((a, b) => a > b ? a : b),
      'gnss': r.gnss != null,
    }).catchError((_) => <String, dynamic>{});
  }

  /// a check-out never depends on the office: outside / uncertain is fine there, only the reading's quality counts
  bool _ok(FixReport r) =>
      r.state == FixState.verified ||
      r.state == FixState.noOffice ||
      r.state == FixState.wifi ||
      (widget.checkOut && (r.state == FixState.outside || r.state == FixState.uncertain));

  (IconData, Color) _look(FixState s) => switch (s) {
        FixState.verified || FixState.noOffice => (Icons.verified_rounded, Ar.green),
        FixState.wifi => (Icons.wifi_rounded, Ar.green),
        FixState.improving => (Icons.gps_not_fixed_rounded, Ar.info),
        FixState.weak || FixState.unstable || FixState.uncertain => (Icons.gps_not_fixed_rounded, Ar.amber),
        FixState.approximate => (Icons.location_searching_rounded, Ar.amber),
        _ => (Icons.gps_off_rounded, Ar.red),
      };

  @override
  Widget build(BuildContext context) {
    final r = _r;
    final mode = widget.policy.mode;
    return AlertDialog(
      title: Text(widget.checkOut ? 'التحقق من الموقع للانصراف' : 'التحقق من الموقع للحضور', textAlign: TextAlign.center),
      content: r == null
          ? ValueListenableBuilder(
              valueListenable: LocationFix.progress,
              builder: (_, p, __) => Column(mainAxisSize: MainAxisSize.min, children: [
                const SizedBox(height: 8),
                const CircularProgressIndicator(),
                const SizedBox(height: 16),
                Text(FixState.improving.message, style: const TextStyle(fontWeight: FontWeight.w700)),
                const SizedBox(height: 6),
                Text(p == null || p.samples == 0
                    ? 'بندوّر على إشارة الـ GPS…'
                    : '${p.samples} قراءة — أفضل دقة ${p.bestM!.round()} متر (المطلوب ${widget.policy.maxAccuracyM.round()} متر أو أقل)',
                    textAlign: TextAlign.center),
              ]),
            )
          : Column(mainAxisSize: MainAxisSize.min, children: [
              Icon(_look(r.state).$1, color: _look(r.state).$2, size: 54),
              const SizedBox(height: 10),
              Text(_ok(r) && r.state != FixState.verified && r.state != FixState.noOffice && r.state != FixState.wifi ? 'تم أخذ الموقع ✅' : r.state.message,
                  textAlign: TextAlign.center, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w800)),
              if (r.fix != null) ...[
                const SizedBox(height: 8),
                Text(
                  [
                    'الدقة ${r.fix!.accuracyM.round()} متر',
                    if (r.distanceM != null) r.distanceM! <= 0 ? 'جوه المكتب' : 'بعيد ${r.distanceM!.round()} متر عن حدود المكتب',
                    if (r.confidence != null && !_ok(r)) 'الثقة ${(r.confidence! * 100).round()}%',
                  ].join(' · '),
                  textAlign: TextAlign.center,
                ),
              ],
              if (r.state == FixState.weak) const Padding(
                padding: EdgeInsets.only(top: 6),
                child: Text('قرّب من شباك أو مكان مفتوح، واستنى ثواني من غير ما تتحرك', textAlign: TextAlign.center),
              ),
            ]),
      actionsAlignment: MainAxisAlignment.center,
      actions: r == null || _ok(r)
          ? [TextButton(onPressed: () => Navigator.pop(context), child: const Text('إلغاء'))]
          : [
              if (r.state == FixState.gpsOff)
                TextButton(onPressed: () => Geolocator.openLocationSettings(), child: const Text('افتح إعدادات الموقع')),
              if (r.state == FixState.denied || r.state == FixState.approximate)
                TextButton(onPressed: () => Geolocator.openAppSettings(), child: const Text('افتح إعدادات التطبيق')),
              FilledButton(onPressed: _measure, child: const Text('حاول تاني')),
              // monitor: a doubtful reading may still be sent (the server records it as doubtful); never a fake one
              if (mode == 'monitor' && r.fix != null && !r.state.blocking && r.state != FixState.mocked && r.state != FixState.suspicious)
                TextButton(onPressed: () => Navigator.pop(context, r), child: const Text('سجّل برضه')),
              TextButton(
                onPressed: () => Navigator.push(context, MaterialPageRoute(builder: (_) => GpsDiagnosticsPage(report: r))),
                child: const Text('تفاصيل'),
              ),
              TextButton(onPressed: () => Navigator.pop(context), child: const Text('إلغاء')),
            ],
    );
  }
}
