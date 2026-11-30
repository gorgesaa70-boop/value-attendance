import 'package:flutter/material.dart' hide Text;
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';
import 'package:url_launcher/url_launcher.dart';

import '../pages/attendance/attendance_report_page.dart';
import '../services/api_service.dart';
import '../services/jph_bridge.dart';
import 'glass_ui.dart';

/// What a notification about one employee's day opens (for his manager / HR / the owner): his status today, his times,
/// in or out of the office and for how long, his last signal — and his attendance report.
Future<void> showEmployeeDaySheet(BuildContext context, String employeeId, String type) => showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      builder: (c) => SafeArea(
        child: Directionality(textDirection: TextDirection.rtl, child: _EmployeeDay(employeeId: employeeId, type: type)),
      ),
    );

/// the headline of an employee alert, by its type
String employeeAlertTitle(String type) => switch (type) {
      'unauthorized_exit' => 'خرج من المكتب من غير إذن',
      'back_in_office' => 'رجع المكتب',
      'tracking_stopped' => 'المتابعة وقفت',
      'tracking_weak_gps' => 'إشارة الـ GPS ضعيفة',
      'tracking_phone_off' => 'المتابعة مش شغالة على موبايله',
      'outing_overdue_watch' => 'اتأخر في الرجوع من الإذن / المعاينة',
      'not_checked_in' => 'ماسجلش حضور',
      'not_checked_out' => 'ماسجلش انصراف',
      _ => 'حضور الموظف النهارده',
    };

class _EmployeeDay extends StatelessWidget {
  final String employeeId, type;
  const _EmployeeDay({required this.employeeId, required this.type});

  String _t(Object? iso) {
    final d = DateTime.tryParse('${iso ?? ''}')?.toLocal();
    return d == null ? '--:--' : '${d.hour.toString().padLeft(2, '0')}:${d.minute.toString().padLeft(2, '0')}';
  }

  @override
  Widget build(BuildContext context) {
    return FutureBuilder<Map<String, dynamic>>(
      future: ApiService.post({'action': 'employee_today', 'id': employeeId}),
      builder: (ctx, snap) {
        if (!snap.hasData) return const SizedBox(height: 220, child: Center(child: CircularProgressIndicator()));
        final r = snap.data!;
        if (r['success'] != true) {
          return Padding(padding: const EdgeInsets.all(24), child: Text('${r['message'] ?? 'تعذر التحميل'}', textAlign: TextAlign.center));
        }
        final b = ((r['board'] as Map?) ?? const {}).cast<String, dynamic>();
        final l = ((r['live'] as Map?) ?? const {}).cast<String, dynamic>();
        final a = ((b['attendance'] as Map?) ?? const {}).cast<String, dynamic>();
        final name = '${l['fullName'] ?? b['fullName'] ?? ''}';
        final code = '${l['code'] ?? b['code'] ?? ''}';
        final day = switch ('${b['dayStatus'] ?? ''}') {
          'present' => ('حاضر', Ar.green),
          'late' => ('متأخر ${a['lateMinutes'] ?? ''} دقيقة', Ar.amber),
          'absent' => ('غايب', Ar.red),
          'not_yet' => ('لسه ماجاش (الدوام لسه مابدأش)', Ar.info),
          'on_leave' => ('في إجازة', Ar.info),
          'mission' => ('مأمورية', Ar.info),
          'weekend' || 'holiday' => ('إجازة', Ar.info),
          _ => ('—', Colors.grey),
        };
        final inside = l['inside'];
        final pos = (l['position'] as Map?)?.cast<String, dynamic>();
        Widget row(String k, String v, {Color? c}) => Padding(
              padding: const EdgeInsets.symmetric(vertical: 4),
              child: Row(children: [
                Expanded(child: Text(k)),
                Text(v, style: TextStyle(fontWeight: FontWeight.w700, color: c)),
              ]),
            );
        return Padding(
          padding: const EdgeInsets.fromLTRB(18, 16, 18, 18),
          child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            Text(employeeAlertTitle(type), textAlign: TextAlign.center, style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w800)),
            const SizedBox(height: 4),
            Text(name, textAlign: TextAlign.center, style: const TextStyle(fontSize: 16)),
            if (b['teamName'] != null) Text('${b['teamName']}', textAlign: TextAlign.center),
            const Divider(height: 22),
            row('حالته النهارده', day.$1, c: day.$2),
            row('الحضور', _t(a['checkIn'] ?? l['checkIn'])),
            row('الانصراف', _t(a['checkOut'] ?? l['checkOut'])),
            if (l.isNotEmpty) ...[
              row('مكانه دلوقتي', inside == true ? 'جوه المكتب' : inside == false ? 'برة المكتب${l['distanceM'] != null ? ' (${l['distanceM']} متر)' : ''}' : 'غير معروف',
                  c: inside == false ? Ar.red : inside == true ? Ar.green : null),
              row('وقت برة المكتب النهارده', '${l['awayMinutesToday'] ?? 0} دقيقة'),
              row('آخر إشارة من موبايله', l['silentMinutes'] == null ? '—' : 'من ${l['silentMinutes']} دقيقة',
                  c: l['stopped'] == true ? Ar.red : null),
              if (l['weakGps'] == true) row('الـ GPS', 'إشارة ضعيفة', c: Ar.amber),
            ],
            const SizedBox(height: 14),
            Wrap(alignment: WrapAlignment.center, spacing: 8, runSpacing: 8, children: [
              FilledButton.icon(
                icon: const Icon(Icons.calendar_month_rounded),
                label: const Text('تقرير حضوره'),
                onPressed: code.isEmpty
                    ? null
                    : () {
                        final s = JphBridge.session;
                        Navigator.pop(ctx);
                        Navigator.push(context, MaterialPageRoute(builder: (_) => AttendanceReportPage(
                            uid: s.me?['code']?.toString() ?? '', name: s.name, role: s.me?['role_name_ar']?.toString() ?? '',
                            initialEmployeeId: code)));
                      },
              ),
              if (pos != null)
                OutlinedButton.icon(
                  icon: const Icon(Icons.map_rounded),
                  label: const Text('مكانه على الخريطة'),
                  onPressed: () => launchUrl(Uri.parse('https://maps.google.com/?q=${pos['lat']},${pos['lng']}'),
                      mode: LaunchMode.externalApplication),
                ),
            ]),
          ]),
        );
      },
    );
  }
}

/// A permission / visit the reader can't decide (his own, or already decided): its details.
Future<void> showOutingDetails(BuildContext context, Map<String, dynamic> o) {
  String t(Object? iso) {
    final d = DateTime.tryParse('${iso ?? ''}')?.toLocal();
    return d == null ? '—' : '${d.hour.toString().padLeft(2, '0')}:${d.minute.toString().padLeft(2, '0')}';
  }

  final status = switch ('${o['status']}') {
    'pending' => 'مستني الموافقة',
    'approved' => o['returned_at'] != null ? 'رجع' : (o['overdue'] == true ? 'متأخر في الرجوع' : 'موافق عليه'),
    'rejected' => 'مرفوض',
    'cancelled' => 'اتلغى',
    _ => '${o['status']}',
  };
  return showDialog<void>(
    context: context,
    builder: (c) => AlertDialog(
      title: Text('${o['kind'] == 'visit' ? 'معاينة' : 'إذن'} — ${o['employee_name'] ?? ''}', textAlign: TextAlign.center),
      content: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Text('الحالة: $status', style: const TextStyle(fontWeight: FontWeight.w700)),
        if ('${o['reason'] ?? ''}'.isNotEmpty) Text('السبب: ${o['reason']}'),
        Text('من ${t(o['starts_at'] ?? o['created_at'])} لحد ${t(o['expected_return_at'])}'),
        if (o['returned_at'] != null) Text('رجع ${t(o['returned_at'])}'),
        if (o['decided_by_name'] != null) Text('القرار: ${o['decided_by_name']}'),
        if ('${o['decision_comment'] ?? o['comment'] ?? ''}'.isNotEmpty) Text('ملاحظة: ${o['decision_comment'] ?? o['comment']}'),
      ]),
      actions: [TextButton(onPressed: () => Navigator.pop(c), child: const Text('تمام'))],
    ),
  );
}
