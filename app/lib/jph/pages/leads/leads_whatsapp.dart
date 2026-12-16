import 'package:flutter/material.dart' hide Text;
import 'package:flutter/services.dart';

import '../../../core/api.dart' show kApiBaseUrl;
import '../../widgets/glass_ui.dart';
import '../../widgets/jph_form_ui.dart';
import 'leads_api.dart';
import 'leads_routing.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

/// WhatsApp Business (the Cloud API): where a lead came from, its conversations' files, and the settings' numbers.

const whatsAppGreen = Color(0xFF1FA855);

/// the list's «المصدر» filter (GET /leads?source=)
Map<String, String> get leadSources => {
      'whatsapp': tr('واتساب'), 'facebook': tr('فيسبوك'), 'instagram': tr('إنستجرام'), 'whatsapp_organic': tr('واتساب من غير إعلان'),
    };

/// how we got him, in words ('' = not known)
String acquisitionName(Object? v) => switch ('${v ?? ''}') {
      'facebook' => tr('إعلان فيسبوك'),
      'instagram' => tr('إعلان إنستجرام'),
      'meta' => tr('إعلان Meta'),
      'whatsapp_organic' => tr('واتساب من غير إعلان'),
      _ => '',
    };

/// the list: the WhatsApp mark and the client's last message (nothing for a lead that never wrote)
Widget? lastMessageLine(bool isDark, Map<String, dynamic> l) {
  final m = lm(l['lastMessage']);
  if (m.isEmpty && l['leadSource'] != 'whatsapp') return null;
  final t = [
    if ('${m['body'] ?? ''}'.isNotEmpty) '${m['body']}',
    if (m['at'] != null) agoAr(m['at']),
    if (acquisitionName(l['acquisitionSource']).isNotEmpty) acquisitionName(l['acquisitionSource']),
  ].join(' · ');
  return Row(children: [
    const Icon(Icons.chat_rounded, size: 14, color: whatsAppGreen),
    const SizedBox(width: 5),
    Expanded(child: Text(t, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12, color: JphUi.sub(isDark)))),
  ]);
}

/// opens a stored file through a short link made for this person
Future<void> openLeadFile(BuildContext context, Object? attachmentId) async {
  final r = await lget('/leads/attachments/$attachmentId/link');
  if (r['success'] == true && '${r['url'] ?? ''}'.isNotEmpty) return openUrl('${r['url']}');
  if (context.mounted) JphUi.toast(context, r);
}

/// the file of one WhatsApp message: open it, or what happened to it
Widget messageFile(BuildContext context, bool isDark, Map<String, dynamic> f) {
  final mime = '${f['mime'] ?? ''}';
  final icon = mime.startsWith('image/')
      ? Icons.image_rounded
      : mime.startsWith('audio/')
          ? Icons.play_circle_rounded
          : mime.startsWith('video/')
              ? Icons.movie_rounded
              : Icons.insert_drive_file_rounded;
  if (f['state'] != 'stored') {
    final failed = f['state'] == 'failed';
    return Text(failed ? '${tr('الملف ماتحفظش')}: ${f['error'] ?? ''}' : tr('الملف بيتحمّل…'),
        style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: failed ? Ar.red : JphUi.sub(isDark)));
  }
  if (f['attachmentId'] == null) return Text(tr('الملف اتمسح'), style: TextStyle(fontSize: 12, color: JphUi.sub(isDark)));
  return OutlinedButton.icon(
    onPressed: () => openLeadFile(context, f['attachmentId']),
    icon: Icon(icon, size: 18),
    label: Text('${f['name'] ?? tr('افتح الملف')}', maxLines: 1, overflow: TextOverflow.ellipsis),
  );
}

/// the lead's data: where it came from, the first / last contact, and every ad he wrote from (the first one stays its source)
class LeadSourceCard extends StatelessWidget {
  final bool isDark;
  final Map<String, dynamic> lead, whatsapp;
  const LeadSourceCard({super.key, required this.isDark, required this.lead, required this.whatsapp});

  @override
  Widget build(BuildContext context) {
    final chats = ll(whatsapp['conversations']), touches = ll(whatsapp['touches']);
    if (chats.isEmpty && touches.isEmpty && lead['leadSource'] == null) return const SizedBox();
    Widget kv(String k, String v) => Padding(
          padding: const EdgeInsets.only(bottom: 4),
          child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
            SizedBox(width: 110, child: Text(k, style: TextStyle(color: JphUi.sub(isDark)))),
            Expanded(child: Text(v, style: TextStyle(fontWeight: FontWeight.w800, color: JphUi.text(isDark)))),
          ]),
        );
    final source = acquisitionName(lead['acquisitionSource']);
    return Container(
      key: const ValueKey('lead-source'),
      margin: const EdgeInsets.only(bottom: 10),
      padding: const EdgeInsets.all(14),
      decoration: JphUi.box(isDark),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        kv(tr('المصدر'), source.isEmpty ? tr('مش معروف') : source),
        if (lead['attributionByMeta'] == true)
          Align(alignment: AlignmentDirectional.centerStart, child: pill(tr('الحملة اتربطت من Meta'), const Color(0xFF1877F2), icon: Icons.verified_rounded)),
        for (final c in chats) ...[
          const SizedBox(height: 6),
          kv(tr('رقم الشركة'), [c['company'], c['number']].where((x) => '${x ?? ''}'.isNotEmpty).join(' · ')),
          kv(tr('أول تواصل'), whenAr(c['firstAt'])),
          kv(tr('آخر رسالة'), '${c['lastBody'] ?? ''} · ${whenAr(c['lastAt'])}'),
        ],
        if (touches.isNotEmpty) ...[
          const Divider(height: 20),
          Text(tr('الإعلانات اللي كلّمنا منها'), style: TextStyle(fontWeight: FontWeight.w900, color: JphUi.text(isDark))),
          for (final t in touches)
            ListTile(
              dense: true,
              contentPadding: EdgeInsets.zero,
              leading: const Icon(Icons.ads_click_rounded, color: Color(0xFF1877F2)),
              title: Text('${t['headline'] ?? acquisitionName(t['platform'])}', style: TextStyle(fontWeight: FontWeight.w800, color: JphUi.text(isDark))),
              subtitle: Text([
                acquisitionName(t['platform']),
                t['campaign'] == null ? tr('من غير حملة مربوطة') : '${lm(t['campaign'])['name']}',
                if (t['adId'] != null) 'Ad ${t['adId']}',
                whenAr(t['at']),
              ].join(' · ')),
              trailing: t['first'] == true ? pill(tr('أول مصدر'), Ar.green) : null,
            ),
        ],
      ]),
    );
  }
}

/// إعدادات الليدز / الربط: the WhatsApp numbers (one card a number), each with its own company, token, salesmen and welcome
class WhatsAppNumbersCard extends StatefulWidget {
  final bool isDark;
  final List<Map<String, dynamic>> people;
  const WhatsAppNumbersCard({super.key, required this.isDark, required this.people});

  @override
  State<WhatsAppNumbersCard> createState() => _WhatsAppNumbersCardState();
}

class _WhatsAppNumbersCardState extends State<WhatsAppNumbersCard> {
  Map<String, dynamic>? _d;
  Map<String, dynamic> _meta = {};
  bool get isDark => widget.isDark;

  @override
  void initState() {
    super.initState();
    _load();
    LeadsMeta.load().then((m) {
      if (mounted) setState(() => _meta = m);
    });
  }

  Future<void> _load() async {
    final r = await lget('/integrations/whatsapp');
    if (mounted) setState(() => _d = r);
  }

  Future<void> _do(String path, Map<String, dynamic> body, String ok) async {
    final r = await lpost('/integrations/whatsapp/$path', body, ok: ok);
    if (mounted) JphUi.toast(context, r);
    _load();
  }

  Future<void> _edit([Map<String, dynamic>? n]) async {
    TextEditingController c(String k) => TextEditingController(text: '${n?[k] ?? ''}');
    final company = c('companyName'), phoneId = c('phoneNumberId'), waba = c('wabaId'), welcome = c('welcomeText');
    final token = TextEditingController();
    String? project = n?['projectId']?.toString(), channel = n?['channelId']?.toString();
    var welcomeOn = n?['welcomeOn'] == true;
    final ok = await leadForm(context, isDark, n == null ? tr('رقم واتساب جديد') : '${n['companyName']}', (set) => [
          JphUi.input(isDark: isDark, label: tr('اسم الشركة'), controller: company, icon: Icons.business_rounded, big: false),
          if (n == null) JphUi.input(isDark: isDark, label: 'Phone Number ID', controller: phoneId, icon: Icons.tag_rounded, big: false),
          JphUi.input(isDark: isDark, label: 'WhatsApp Business Account ID', controller: waba, icon: Icons.tag_rounded, big: false),
          JphUi.input(isDark: isDark, label: n?['hasToken'] == true ? tr('Access Token جديد (سيبه فاضي لو مش هتغيّره)') : 'Access Token', controller: token,
              icon: Icons.key_rounded, big: false, obscure: true),
          refPicker(context, isDark, tr('المشروع'), Icons.apartment_rounded, ll(_meta['projects']), project, (v) => set(() => project = v)),
          refPicker(context, isDark, tr('القناة'), Icons.campaign_rounded, ll(_meta['channels']), channel, (v) => set(() => channel = v)),
          SwitchListTile(
            contentPadding: EdgeInsets.zero,
            value: welcomeOn,
            onChanged: (v) => set(() => welcomeOn = v),
            title: Text(tr('رسالة ترحيب تلقائية'), style: TextStyle(fontWeight: FontWeight.w800, color: JphUi.text(isDark))),
            subtitle: Text(tr('مرة واحدة لكل عميل جديد'), style: TextStyle(color: JphUi.sub(isDark))),
          ),
          if (welcomeOn) JphUi.input(isDark: isDark, label: tr('نص الترحيب'), controller: welcome, icon: Icons.waving_hand_rounded, big: false),
        ], () async {
      final r = await lpost('/integrations/whatsapp/numbers', {
        if (n != null) 'id': n['id'],
        'companyName': company.text.trim(),
        if (n == null) 'phoneNumberId': phoneId.text.trim(),
        'wabaId': waba.text.trim(),
        if (token.text.trim().isNotEmpty) 'accessToken': token.text.trim(),
        'projectId': project, 'channelId': channel, 'welcomeOn': welcomeOn, 'welcomeText': welcome.text.trim(),
      }, ok: tr('اتحفظ ✅'));
      if (mounted) JphUi.toast(context, r);
      return r['success'] != false;
    });
    if (ok) _load();
  }

  Future<void> _route(Map<String, dynamic> n) async {
    final ok = await editRoute(context, isDark, '${tr('توزيع')}: ${n['companyName']}', widget.people,
        mode: '${n['mode']}', selected: [for (final x in (n['assignees'] as List? ?? const [])) '$x'], save: (mode, ids) async {
      final r = await lpost('/integrations/whatsapp/numbers', {'id': n['id'], 'mode': mode, 'assignees': ids}, ok: tr('اتحفظ ✅'));
      if (mounted) JphUi.toast(context, r);
      return r['success'] != false;
    });
    if (ok) _load();
  }

  Widget _number(Map<String, dynamic> n) => Container(
        margin: const EdgeInsets.only(bottom: 8),
        padding: const EdgeInsets.all(10),
        decoration: BoxDecoration(border: Border.all(color: JphUi.sub(isDark).withValues(alpha: 0.25)), borderRadius: BorderRadius.circular(12)),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Wrap(spacing: 8, runSpacing: 6, crossAxisAlignment: WrapCrossAlignment.center, children: [
            Text('${n['companyName']}', style: TextStyle(fontWeight: FontWeight.w900, color: JphUi.text(isDark))),
            pill(n['active'] == true ? tr('شغال') : tr('موقوف'), n['active'] == true ? Ar.green : Ar.grey),
            if (n['hasToken'] != true) pill(tr('ناقص Access Token'), Ar.amber),
          ]),
          const SizedBox(height: 4),
          Text([if ('${n['displayPhone'] ?? ''}'.isNotEmpty) '${n['displayPhone']}', 'ID ${n['phoneNumberId']}'].join(' · '), style: TextStyle(color: JphUi.sub(isDark))),
          Text(routeSummary('${n['mode']}', [for (final x in (n['assignees'] as List? ?? const [])) '$x'], widget.people), style: TextStyle(color: JphUi.sub(isDark))),
          Text('${tr('آخر استلام')}: ${n['lastInAt'] == null ? tr('لسه موصلش حاجة') : whenAr(n['lastInAt'])}', style: TextStyle(color: JphUi.sub(isDark))),
          if ('${n['lastError'] ?? ''}'.isNotEmpty) Text('${n['lastError']}', style: const TextStyle(color: Ar.red, fontWeight: FontWeight.w700)),
          const SizedBox(height: 8),
          Wrap(spacing: 8, runSpacing: 8, children: [
            dirBtn(isDark, tr('فحص وتفعيل'), Icons.link_rounded, () => _do('numbers/${n['id']}/connect', {}, tr('الرقم متوصل ✅')), primary: true),
            dirBtn(isDark, tr('التوزيع'), Icons.switch_account_rounded, () => _route(n)),
            dirBtn(isDark, tr('تعديل'), Icons.edit_rounded, () => _edit(n)),
            dirBtn(isDark, n['active'] == true ? tr('إيقاف') : tr('تشغيل'), Icons.power_settings_new_rounded,
                () => _do('numbers', {'id': n['id'], 'active': n['active'] != true}, tr('اتحفظ ✅'))),
          ]),
        ]),
      );

  @override
  Widget build(BuildContext context) {
    final d = _d;
    if (d == null) return const Padding(padding: EdgeInsets.all(16), child: Center(child: CircularProgressIndicator()));
    if (d['success'] == false) return Text('${d['message']}', style: TextStyle(color: JphUi.sub(isDark)));
    final numbers = ll(d['numbers']), ready = lm(d['ready']), q = lm(d['queue']);
    num c(String k) => (q[k] as num?) ?? 0;
    final url = '$kApiBaseUrl${d['webhookPath']}';
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Row(children: [
        Expanded(child: SelectableText(url, style: TextStyle(fontFamily: 'monospace', fontSize: 13, color: JphUi.text(isDark)))),
        IconButton(
          tooltip: tr('نسخ'),
          icon: const Icon(Icons.copy_rounded, size: 18),
          onPressed: () async {
            await Clipboard.setData(ClipboardData(text: url));
            if (context.mounted) JphUi.toast(context, {'success': true, 'message': tr('اتنسخ ✅')});
          },
        ),
      ]),
      if (ready['secret'] != true) Text(tr('ناقص WHATSAPP_APP_SECRET على السيرفر'), style: const TextStyle(color: Ar.red, fontWeight: FontWeight.w800)),
      if (ready['verifyToken'] != true) Text(tr('ناقص WHATSAPP_VERIFY_TOKEN على السيرفر'), style: const TextStyle(color: Ar.red, fontWeight: FontWeight.w800)),
      const SizedBox(height: 8),
      if (numbers.isEmpty) Text(tr('لسه مفيش أرقام مربوطة'), style: TextStyle(color: JphUi.sub(isDark))),
      for (final n in numbers) _number(n),
      if (c('unknownNumber') > 0)
        Text('${tr('رسايل لرقم لسه مش مضاف هنا')}: ${c('unknownNumber')}', style: const TextStyle(color: Ar.amber, fontWeight: FontWeight.w800)),
      if (c('pending') + c('mediaPending') > 0) Text('${tr('في الانتظار')}: ${c('pending') + c('mediaPending')}', style: TextStyle(color: JphUi.sub(isDark))),
      const SizedBox(height: 8),
      Wrap(spacing: 8, runSpacing: 8, children: [
        dirBtn(isDark, tr('ضيف رقم'), Icons.add_rounded, () => _edit(), primary: numbers.isEmpty),
        if (c('dead') + c('mediaFailed') > 0)
          dirBtn(isDark, '${tr('عيد اللي فشل')} (${c('dead') + c('mediaFailed')})', Icons.refresh_rounded, () => _do('retry', {}, tr('اتعادت المحاولة'))),
      ]),
    ]);
  }
}
