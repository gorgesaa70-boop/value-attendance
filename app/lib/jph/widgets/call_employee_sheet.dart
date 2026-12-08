import 'package:flutter/material.dart' hide Text;
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

import '../../core/api.dart';
import '../services/jph_bridge.dart';
import 'glass_ui.dart';

/// 2026-12-08 (owner): «ابدأ عملك الآن» is rung by a person, never automatically. The general manager, the administrative
/// officer and the sales manager tap an employee in «الموظفين دلوقتي» → this sheet: pick the message (or write one) →
/// the employee's phone rings like a call («Valunivo Call») with that message (POST /employees/:id/call).
class CallEmployeeSheet {
  CallEmployeeSheet._();

  static const defaultMessage = 'ابدأ عملك الآن';
  static const presets = [defaultMessage, 'تعالى المكتب حالاً', 'كلّمني ضروري', 'افتح التطبيق دلوقتي'];
  static const maxLength = 120;

  /// the message to send: the typed text when there is one (spaces tidied), else the chosen preset
  static String messageOf(String preset, String typed) {
    final t = typed.replaceAll(RegExp(r'\s+'), ' ').trim();
    return t.isNotEmpty ? t : preset;
  }

  /// the server's answer → what the sender is told
  static String errorText(Object e) {
    if (e is ApiException) {
      if (e.status == 429) return 'لسه رانن عليه — استنى دقيقة وجرّب تاني';
      if (e.details?['reason'] == 'muted') return 'الموظف قافل إشعارات «الحضور والانصراف» — مش هيوصله الرنين';
      if (e.status == 403) return 'مش مسموحلك ترن على الموظف ده';
      if (e.status == 404) return 'الموظف مش موجود';
      if (e.status == 0 || e.status >= 500) return 'مفيش اتصال — جرّب تاني';
      return e.message;
    }
    return 'مفيش اتصال — جرّب تاني';
  }

  static Future<void> open(BuildContext context, {required bool isDark, required String employeeId, required String name}) =>
      showModalBottomSheet<void>(
        context: context,
        isScrollControlled: true,
        backgroundColor: Colors.transparent,
        builder: (c) => Directionality(
          textDirection: TextDirection.rtl,
          child: _Sheet(isDark: isDark, employeeId: employeeId, name: name),
        ),
      );
}

class _Sheet extends StatefulWidget {
  final bool isDark;
  final String employeeId, name;
  const _Sheet({required this.isDark, required this.employeeId, required this.name});

  @override
  State<_Sheet> createState() => _SheetState();
}

class _SheetState extends State<_Sheet> {
  String _preset = CallEmployeeSheet.defaultMessage;
  final _typed = TextEditingController();
  bool _sending = false;

  @override
  void dispose() {
    _typed.dispose();
    super.dispose();
  }

  Future<void> _send() async {
    if (_sending) return;
    setState(() => _sending = true);
    final msg = CallEmployeeSheet.messageOf(_preset, _typed.text);
    String? error;
    try {
      await JphBridge.api.post('/employees/${widget.employeeId}/call', {'message': msg});
    } catch (e) {
      error = CallEmployeeSheet.errorText(e);
    }
    if (!mounted) return;
    setState(() => _sending = false);
    final m = ScaffoldMessenger.maybeOf(context);
    if (error == null) Navigator.of(context).pop();
    m?.showSnackBar(SnackBar(
      content: Text(error ?? 'اترن على ${widget.name} 📞'),
      backgroundColor: error == null ? const Color(0xFF19733A) : const Color(0xFFB3261E),
    ));
  }

  @override
  Widget build(BuildContext context) {
    final d = widget.isDark;
    return Padding(
      padding: EdgeInsets.only(bottom: MediaQuery.of(context).viewInsets.bottom),
      child: Container(
        padding: const EdgeInsets.fromLTRB(18, 14, 18, 18),
        decoration: BoxDecoration(
          color: d ? const Color(0xFF1B2230) : Colors.white,
          borderRadius: const BorderRadius.vertical(top: Radius.circular(24)),
        ),
        child: SafeArea(
          top: false,
          child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
            Center(
              child: Container(width: 42, height: 4, decoration: BoxDecoration(color: Glass.line(d), borderRadius: BorderRadius.circular(2))),
            ),
            const SizedBox(height: 14),
            Row(children: [
              const Icon(Icons.ring_volume_rounded, color: Color(0xFF3DB57A)),
              const SizedBox(width: 8),
              Expanded(
                child: Text('رنّ على ${widget.name}',
                    maxLines: 1, overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 18, fontWeight: FontWeight.w800, color: Glass.ink(d))),
              ),
            ]),
            const SizedBox(height: 6),
            Text('موبايله هيرن زي المكالمة والرسالة دي هتظهر له', style: TextStyle(fontSize: 13, color: Glass.muted(d))),
            const SizedBox(height: 14),
            Wrap(spacing: 8, runSpacing: 8, children: [
              for (final p in CallEmployeeSheet.presets)
                ChoiceChip(
                  label: Text(p),
                  selected: _preset == p && _typed.text.trim().isEmpty,
                  onSelected: (_) => setState(() {
                    _preset = p;
                    _typed.clear();
                  }),
                ),
            ]),
            const SizedBox(height: 12),
            TextField(
              controller: _typed,
              maxLength: CallEmployeeSheet.maxLength,
              onChanged: (_) => setState(() {}),
              decoration: const InputDecoration(labelText: 'أو اكتب رسالة تانية', border: OutlineInputBorder()),
            ),
            const SizedBox(height: 8),
            SizedBox(
              width: double.infinity,
              height: 50,
              child: FilledButton.icon(
                style: FilledButton.styleFrom(backgroundColor: const Color(0xFF3DB57A)),
                onPressed: _sending ? null : _send,
                icon: _sending
                    ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white))
                    : const Icon(Icons.call_rounded),
                label: Text('رنّ: ${CallEmployeeSheet.messageOf(_preset, _typed.text)}', maxLines: 1, overflow: TextOverflow.ellipsis),
              ),
            ),
          ]),
        ),
      ),
    );
  }
}
