import 'package:flutter/material.dart' hide Text;
import 'package:provider/provider.dart';
import '../../services/api_service.dart';
import '../../services/app_controller.dart';
import '../../theme/app_colors.dart';
import '../../widgets/app_background.dart';
import '../../widgets/glass_ui.dart';
import '../../widgets/glass_ui_widgets.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

/// سياسة موقع الحضور (proposed 099) — GET / PATCH /attendance/location-policy.
/// What is shown is what the server saved; whether this person may change it is the server's `canChange`
/// (the owner and the administrative officer, by role key). Anyone else sees the policy read-only, and the
/// server refuses a change from them anyway.
class GpsPolicyPage extends StatefulWidget {
  const GpsPolicyPage({super.key});

  @override
  State<GpsPolicyPage> createState() => _GpsPolicyPageState();
}

/// one numeric setting: the server's field, its limits (api/src/modules/org.ts LOCATION_LIMITS) and the policy key
class GpsPolicyLimit {
  final String field, policyKey, label, unit;
  final int min, max;
  const GpsPolicyLimit(this.field, this.policyKey, this.label, this.unit, this.min, this.max);
}

const gpsPolicyLimits = [
  GpsPolicyLimit('locationMaxAccuracyM', 'maxAccuracyM', 'أقصى دقة مقبولة للموقع', 'متر', 10, 500),
  GpsPolicyLimit('locationBoundaryToleranceM', 'boundaryToleranceM', 'سماحية حدود المكتب', 'متر', 0, 100),
  GpsPolicyLimit('locationMaxAgeSeconds', 'maxAgeSeconds', 'أقصى عمر لقراءة الموقع', 'ثانية', 15, 900),
  GpsPolicyLimit('locationMaxClockSkewS', 'maxClockSkewSeconds', 'أقصى فرق في ساعة الموبايل', 'ثانية', 30, 600),
  GpsPolicyLimit('locationMaxNetworkDelayS', 'maxNetworkDelaySeconds', 'أقصى تأخير في وصول الطلب', 'ثانية', 10, 300),
];

/// the client-side check before sending (the server checks the same limits again): null = ok, else the Arabic message
String? validateGpsPolicyValue(String label, String text, int min, int max) {
  final v = int.tryParse(text.trim());
  if (v == null || v < min || v > max) return '$label: رقم صحيح من $min لـ $max';
  return null;
}

class _GpsPolicyPageState extends State<GpsPolicyPage> {
  bool _loading = true, _saving = false, _installed = false, _canChange = false;
  String? _loadError, _error;
  String _mode = 'monitor';
  bool _requireFixTime = false;
  final Map<String, TextEditingController> _ctl = {for (final l in gpsPolicyLimits) l.field: TextEditingController()};

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    for (final c in _ctl.values) {
      c.dispose();
    }
    super.dispose();
  }

  void _apply(Map policy) {
    _mode = policy['mode'] == 'enforce' ? 'enforce' : 'monitor';
    _requireFixTime = policy['requireFixTime'] == true;
    for (final l in gpsPolicyLimits) {
      _ctl[l.field]!.text = '${policy[l.policyKey] ?? ''}';
    }
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _loadError = null;
    });
    final r = await ApiService.post({'action': 'gps_policy_get'});
    if (!mounted) return;
    setState(() {
      _loading = false;
      if (r['success'] != true) {
        _loadError = '${r['message'] ?? 'حدث خطأ غير متوقع'}';
        return;
      }
      _installed = r['installed'] == true;
      _canChange = r['canChange'] == true;
      if (r['policy'] is Map) _apply(r['policy'] as Map);
    });
  }

  Future<void> _save() async {
    if (_saving || !_canChange) return;
    final body = <String, dynamic>{'action': 'gps_policy_save', 'locationPolicyMode': _mode, 'locationRequireFixTime': _requireFixTime};
    for (final l in gpsPolicyLimits) {
      final bad = validateGpsPolicyValue(l.label, _ctl[l.field]!.text, l.min, l.max);
      if (bad != null) {
        setState(() => _error = bad);
        return;
      }
      body[l.field] = int.parse(_ctl[l.field]!.text.trim());
    }
    setState(() {
      _saving = true;
      _error = null;
    });
    final r = await ApiService.post(body);
    if (!mounted) return;
    setState(() {
      _saving = false;
      // the saved policy as the server returned it (never the values typed here)
      if (r['success'] == true && r['policy'] is Map) _apply(r['policy'] as Map);
      if (r['success'] != true) _error = '${r['message'] ?? ''}';
    });
    if (r['success'] != true && r['status'] == 403) {
      // the server says no: show the policy read-only from now on
      setState(() => _canChange = false);
    }
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(
      content: Text('${r['message'] ?? ''}'),
      backgroundColor: r['success'] == true ? Ar.green : Ar.red,
    ));
  }

  InputDecoration _input(String label, {String? suffix}) => InputDecoration(
        labelText: txs(label),
        suffixText: txs(suffix),
        isDense: true,
        border: OutlineInputBorder(borderRadius: BorderRadius.circular(16)),
      );

  Widget _modeTile(String value, String title, String help, TextStyle sub) => RadioListTile<String>(
        contentPadding: EdgeInsets.zero,
        value: value,
        groupValue: _mode,
        activeColor: AppColors.primary,
        title: Text(title, style: const TextStyle(fontWeight: FontWeight.w700)),
        subtitle: Text(help, style: sub),
        onChanged: _canChange && !_saving ? (v) => setState(() => _mode = v ?? 'monitor') : null,
      );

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
          title: const Text('سياسة موقع الحضور', style: TextStyle(fontSize: 18, fontWeight: FontWeight.w700)),
          leading: IconButton(icon: const Icon(Icons.arrow_back), onPressed: () => Navigator.of(context).pop()),
        ),
        body: _loading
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
                    ? const Center(child: Padding(padding: EdgeInsets.all(24), child: Text('سياسة الموقع لسه مش متفعّلة على السيرفر', textAlign: TextAlign.center)))
                    : ListView(padding: const EdgeInsets.all(16), children: [
                        if (!_canChange)
                          Padding(
                            padding: const EdgeInsets.only(bottom: 12),
                            child: GlassCard(
                              child: Row(children: [
                                const Icon(Icons.lock_outline_rounded, color: AppColors.primary),
                                const SizedBox(width: 8),
                                Expanded(child: Text('عرض فقط — تعديل سياسة الموقع للمالك والمسؤول الإداري بس', style: sub)),
                              ]),
                            ),
                          ),
                        GlassCard(
                          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                            const Text('طريقة التطبيق', style: TextStyle(fontSize: 16, fontWeight: FontWeight.w700)),
                            _modeTile('monitor', 'مراقبة (الافتراضي)',
                                'الحضور بيتقبل بالقاعدة الحالية، والقراءة الأدق بتتسجّل للمراجعة بس.', sub),
                            _modeTile('enforce', 'تطبيق',
                                'الحضور لازم قراءة GPS حديثة ودقيقة وحقيقية وجوه حدود المكتب. الانصراف لازم قراءة GPS حديثة ودقيقة وحقيقية، '
                                    'لكن مش لازم يكون جوه المكتب.', sub),
                          ]),
                        ),
                        const SizedBox(height: 14),
                        GlassCard(
                          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                            SwitchListTile(
                              contentPadding: EdgeInsets.zero,
                              value: _requireFixTime,
                              activeColor: AppColors.primary,
                              title: const Text('لازم وقت قراءة الموقع', style: TextStyle(fontWeight: FontWeight.w700)),
                              subtitle: Text('النسخ القديمة من التطبيق اللي مش بتبعت وقت القراءة هتتطلب تحديث', style: sub),
                              onChanged: _canChange && !_saving ? (v) => setState(() => _requireFixTime = v) : null,
                            ),
                            for (final l in gpsPolicyLimits)
                              Padding(
                                padding: const EdgeInsets.only(top: 10),
                                child: TextField(
                                  key: ValueKey('gps-${l.field}'),
                                  controller: _ctl[l.field],
                                  enabled: _canChange && !_saving,
                                  keyboardType: TextInputType.number,
                                  decoration: _input(l.label, suffix: l.unit),
                                ),
                              ),
                          ]),
                        ),
                        if (_error != null) Padding(padding: const EdgeInsets.only(top: 12), child: Text(_error!, style: const TextStyle(color: Ar.red))),
                        if (_canChange) ...[
                          const SizedBox(height: 20),
                          SizedBox(
                            height: 52,
                            child: ElevatedButton(
                              style: ElevatedButton.styleFrom(backgroundColor: AppColors.primary, shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16))),
                              onPressed: _saving ? null : _save,
                              child: Text(_saving ? 'جاري الحفظ...' : 'حفظ', style: const TextStyle(color: Colors.white, fontWeight: FontWeight.w600, fontSize: 16)),
                            ),
                          ),
                        ],
                      ]),
      ),
    );
  }
}
