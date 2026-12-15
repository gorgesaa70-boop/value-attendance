import 'package:flutter/material.dart' hide Text;

import '../pages/leads/leads_api.dart';
import 'employee_devices.dart';
import 'glass_ui.dart';
import 'jph_form_ui.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

/// 105 — a marketing company's team accounts («حسابات الفريق»): each with its own e-mail / mobile + password and a role:
///  • مدير عام  — payments and their codes, the team; not the accounting / documents boxes (company's own sign-in only)
///  • ميديا باير — campaigns, Meta, leads and their phones, adding a lead / a campaign; never the agreement or money.
/// The same box on the office's company form (basePath /marketing-companies/:id/users) and on the company's own profile
/// (basePath /partner/team). The server decides who may do what; this only shows it.
class CompanyTeamBox extends StatefulWidget {
  final String basePath;
  final bool isDark;
  const CompanyTeamBox({super.key, required this.basePath, required this.isDark});

  static const roles = {'manager': 'مدير عام', 'media_buyer': 'ميديا باير', 'moderator': 'مودريتور'};
  static const roleHelp = {
    'manager': 'الحملات والليدز والمدفوعات وأكواد الصرف وحسابات الفريق — من غير مربع المحاسبة والمستندات (لحساب الشركة نفسه بس)',
    'media_buyer': 'الحملات والليدز وأرقامهم وإضافة ليد / حملة — من غير النسبة والمبلغ الشهري والعقد والمدفوعات وأكوادها',
    'moderator': 'متابعة الليدز والردود على الحملات وأرقام العملاء — من غير المدفوعات وحسابات الفريق',
  };

  @override
  State<CompanyTeamBox> createState() => _CompanyTeamBoxState();
}

class _CompanyTeamBoxState extends State<CompanyTeamBox> {
  bool _loading = true;
  String? _error;
  String? _me;
  List<Map<String, dynamic>> _users = [];

  bool get isDark => widget.isDark;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final r = await lget(widget.basePath);
    if (!mounted) return;
    setState(() {
      _loading = false;
      _error = r['success'] == false ? '${r['message'] ?? 'مقدرناش نجيب الحسابات'}' : null;
      _users = ll(r['users']);
      _me = r['me']?.toString();
    });
  }

  void _say(Object? msg, {bool ok = false}) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('${msg ?? ''}'), backgroundColor: ok ? Ar.green : Ar.red));
  }

  /// add (u == null) or edit one account
  Future<void> _edit(Map<String, dynamic>? u) async {
    final name = TextEditingController(text: '${u?['name'] ?? ''}');
    final email = TextEditingController(text: '${u?['email'] ?? ''}');
    final phone = TextEditingController(text: '${u?['phone'] ?? ''}');
    final password = TextEditingController();
    var role = '${u?['role'] ?? 'media_buyer'}';
    var active = u?['active'] != false;
    var resetDevice = false;
    final self = u != null && u['id'] == _me;
    final saved = await leadForm(context, isDark, u == null ? 'حساب جديد للشركة' : 'تعديل حساب ${u['name']}', (set) => [
      JphUi.input(isDark: isDark, label: 'الاسم', controller: name, icon: Icons.person_rounded, big: false),
      Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        DropdownButtonFormField<String>(
          value: CompanyTeamBox.roles.containsKey(role) ? role : null,
          decoration: InputDecoration(labelText: 'نوع الحساب', prefixIcon: const Icon(Icons.badge_rounded), border: OutlineInputBorder(borderRadius: BorderRadius.circular(12))),
          items: [for (final e in CompanyTeamBox.roles.entries) DropdownMenuItem(value: e.key, child: Text(e.value))],
          onChanged: self ? null : (v) => set(() => role = v ?? role),
        ),
        const SizedBox(height: 4),
        Text(CompanyTeamBox.roleHelp[role] ?? '', style: TextStyle(fontSize: 12.5, color: JphUi.sub(isDark))),
      ]),
      JphUi.input(isDark: isDark, label: 'الإيميل (للدخول)', controller: email, icon: Icons.email_rounded, big: false),
      JphUi.input(isDark: isDark, label: 'الموبايل (للدخول)', controller: phone, icon: Icons.phone_rounded, big: false),
      JphUi.input(isDark: isDark, label: u == null ? 'كلمة مرور أول مرة' : 'كلمة مرور جديدة (سيبها فاضية لو مش هتغيّرها)',
          controller: password, icon: Icons.lock_rounded, big: false, obscure: true),
      if (u != null && !self)
        SwitchListTile(
          contentPadding: EdgeInsets.zero,
          value: active,
          onChanged: (v) => set(() => active = v),
          title: Text(active ? 'الحساب شغال' : 'الحساب موقوف', style: TextStyle(color: JphUi.text(isDark), fontWeight: FontWeight.w700)),
        ),
      if (u != null && widget.basePath.startsWith('/marketing-companies/'))
        EmployeeDevicesBox(employeeId: '${u['id']}', isDark: isDark, basePath: '${widget.basePath}/${u['id']}', onChanged: _load),
      if (u != null && u['deviceLabel'] != null)
        CheckboxListTile(
          contentPadding: EdgeInsets.zero,
          value: resetDevice,
          onChanged: (v) => set(() => resetDevice = v == true),
          title: Text('فك ربط الجهاز (${u['deviceLabel']})', style: TextStyle(color: JphUi.text(isDark))),
        ),
    ], () async {
      final body = <String, dynamic>{
        if (u == null || name.text.trim() != '${u['name'] ?? ''}') 'name': name.text.trim(),
        if (u == null || role != u['role']) 'role': role,
        if (u == null || email.text.trim() != '${u['email'] ?? ''}') 'email': email.text.trim(),
        if (u == null || phone.text.trim() != '${u['phone'] ?? ''}') 'phone': phone.text.trim(),
        if (password.text.isNotEmpty) 'password': password.text,
        if (u != null && active != (u['active'] != false)) 'active': active,
        if (resetDevice) 'resetDevice': true,
      };
      if (u != null && body.isEmpty) return true;
      final r = u == null ? await lpost(widget.basePath, body) : await lpost('${widget.basePath}/${u['id']}', body, method: 'patch');
      if (r['success'] == false) {
        _say(r['message']);
        return false;
      }
      return true;
    }, saveLabel: u == null ? 'إضافة الحساب' : 'حفظ');
    if (saved) {
      _say(u == null ? 'اتضاف الحساب ✅ — هيغيّر كلمة المرور أول ما يدخل' : 'اتحفظ ✅', ok: true);
      _load();
    }
  }

  @override
  Widget build(BuildContext context) {
    final text = JphUi.text(isDark), sub = JphUi.sub(isDark);
    return Container(
      padding: const EdgeInsets.all(14),
      margin: const EdgeInsets.only(bottom: 12),
      decoration: Glass.tile(isDark, r: 12),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Row(children: [
          Icon(Icons.groups_rounded, color: sub),
          const SizedBox(width: 10),
          Expanded(child: Text('حسابات الفريق', style: TextStyle(fontSize: 16, fontWeight: FontWeight.w800, color: text))),
          TextButton.icon(onPressed: () => _edit(null), icon: const Icon(Icons.person_add_alt_1_rounded), label: const Text('حساب جديد')),
        ]),
        Text('كل حساب بدخول وكلمة مرور خاصة بيه وصلاحياته. مربع المحاسبة والمستندات بيظهر لحساب الشركة نفسه بس — والميديا باير كمان مبيشوفش المدفوعات.',
            style: TextStyle(fontSize: 12.5, color: sub)),
        const SizedBox(height: 8),
        if (_loading)
          const Padding(padding: EdgeInsets.all(12), child: Center(child: CircularProgressIndicator()))
        else if (_error != null)
          Text(_error!, style: TextStyle(color: Ar.red))
        else if (_users.isEmpty)
          Padding(padding: const EdgeInsets.symmetric(vertical: 8), child: Text('مفيش حسابات تانية لسه', style: TextStyle(color: sub)))
        else
          for (final u in _users)
            ListTile(
              contentPadding: EdgeInsets.zero,
              onTap: () => _edit(u),
              leading: Icon(u['role'] == 'manager' ? Icons.admin_panel_settings_rounded : Icons.campaign_rounded,
                  color: u['active'] == false ? Ar.grey : (u['role'] == 'manager' ? Ar.green : JphUi.primary(isDark))),
              title: Text('${u['name']}${u['id'] == _me ? ' (انت)' : ''}',
                  style: TextStyle(fontWeight: FontWeight.w800, color: u['active'] == false ? sub : text)),
              subtitle: Text([
                CompanyTeamBox.roles[u['role']] ?? '${u['role']}',
                if ((u['email'] ?? '').toString().isNotEmpty) '${u['email']}',
                if ((u['phone'] ?? '').toString().isNotEmpty) '${u['phone']}',
                if (u['active'] == false) 'موقوف',
                if (u['pendingDevice'] != null) '📱 جهاز جديد مستني موافقة',
              ].join(' • '), style: TextStyle(color: u['pendingDevice'] != null ? Ar.amber : sub, fontSize: 12.5)),
              trailing: const Icon(Icons.edit_outlined, size: 18),
            ),
      ]),
    );
  }
}
