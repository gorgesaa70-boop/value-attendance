import 'package:flutter/material.dart' hide Text;
import 'package:provider/provider.dart';

import '../../services/app_controller.dart';
import '../../widgets/app_background.dart';
import '../../widgets/glass_ui.dart';
import '../../widgets/jph_form_ui.dart';
import 'leads_api.dart';
import '../partner/meta_ads_page.dart' show metaStatusAr, deliveryOf;
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

/// «Meta للشركات» — the office's side of the agencies' Meta integration (api/src/modules/meta_agency.ts, 124):
///   صفحات Value     — which Meta pages are Value Group / Value Square pages (the only pages an agency may select)
///   البورتفوليو      — portfolios agencies declared as their own: verify or reject
///   الخلافات         — ad-account claims and campaign mappings in dispute: the office decides (with a reason)
///   حملات الشركات    — every agency's Meta campaigns as VALUNIVO synced them, read only
/// The office never sees an agency's token; nothing here changes anything on Meta.
class MetaAgenciesOfficePage extends StatelessWidget {
  const MetaAgenciesOfficePage({super.key});

  static const _sections = [
    ('صفحات Value', Icons.flag_rounded),
    ('البورتفوليو', Icons.business_center_rounded),
    ('الخلافات', Icons.gavel_rounded),
    ('حملات الشركات', Icons.campaign_rounded),
  ];

  /// on a wide screen the sections are a side bar (owner 2026-12-15), on a phone the tabs stay
  Widget _sideBar(BuildContext context) {
    final tabs = DefaultTabController.of(context);
    final primary = Theme.of(context).colorScheme.primary;
    return AnimatedBuilder(
      animation: tabs,
      builder: (context, _) => Container(
        width: 220,
        margin: const EdgeInsetsDirectional.only(start: 12, end: 4, top: 8, bottom: 12),
        padding: const EdgeInsets.symmetric(vertical: 8),
        decoration: BoxDecoration(color: Theme.of(context).colorScheme.surface.withOpacity(0.55), borderRadius: BorderRadius.circular(16)),
        child: ListView(children: [
          for (var i = 0; i < _sections.length; i++)
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
              child: ListTile(
                dense: true,
                selected: tabs.index == i,
                selectedTileColor: primary.withOpacity(0.14),
                selectedColor: primary,
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                leading: Icon(_sections[i].$2),
                title: Text(tr(_sections[i].$1), style: const TextStyle(fontWeight: FontWeight.w700)),
                onTap: () => tabs.animateTo(i),
              ),
            ),
        ]),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    final wide = MediaQuery.sizeOf(context).width >= 760;
    final views = TabBarView(children: [
      _List(isDark: isDark, path: '/integrations/meta/brand-pages', listKey: 'pages', kind: _Kind.pages),
      _List(isDark: isDark, path: '/integrations/meta/portfolios', listKey: 'portfolios', kind: _Kind.portfolios),
      _List(isDark: isDark, path: '/integrations/meta/ownership-conflicts', listKey: 'conflicts', kind: _Kind.conflicts),
      _List(isDark: isDark, path: '/integrations/meta/campaign-report', listKey: 'campaigns', kind: _Kind.campaigns),
    ]);
    return AppBackground(
      child: Directionality(
        textDirection: TextDirection.rtl,
        child: DefaultTabController(
          length: _sections.length,
          child: Builder(
            builder: (context) => Scaffold(
              backgroundColor: Colors.transparent,
              appBar: AppBar(
                backgroundColor: Colors.transparent,
                elevation: 0,
                title: Text(tr('Meta للشركات'), style: const TextStyle(fontWeight: FontWeight.w900)),
                bottom: wide ? null : TabBar(isScrollable: true, tabs: [for (final x in _sections) Tab(text: tr(x.$1))]),
              ),
              body: wide
                  ? Row(crossAxisAlignment: CrossAxisAlignment.stretch, children: [_sideBar(context), Expanded(child: views)])
                  : views,
            ),
          ),
        ),
      ),
    );
  }
}

enum _Kind { pages, portfolios, conflicts, campaigns }

class _List extends StatefulWidget {
  final bool isDark;
  final String path, listKey;
  final _Kind kind;
  const _List({required this.isDark, required this.path, required this.listKey, required this.kind});

  @override
  State<_List> createState() => _ListState();
}

class _ListState extends State<_List> {
  Map<String, dynamic> _d = {};
  bool _loading = true, _resolved = false;
  bool get isDark => widget.isDark;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final r = await lget(widget.path, widget.kind == _Kind.conflicts ? {'status': _resolved ? 'resolved' : 'open'} : null);
    if (!mounted) return;
    setState(() {
      _loading = false;
      _d = r;
    });
  }

  Future<void> _save(Future<Map<String, dynamic>> Function() f) async {
    final r = await f();
    if (!mounted) return;
    JphUi.toast(context, r);
    if (r['success'] != false) await _load();
  }

  Text _sub(String t, {Color? color}) => Text(t, style: TextStyle(fontSize: 12, color: color ?? JphUi.sub(isDark)));

  Future<void> _addPage() async {
    final id = TextEditingController(), name = TextEditingController();
    String brand = 'Value Group';
    await leadForm(context, isDark, tr('صفحة Value جديدة'), (set) => [
          TextField(controller: id, keyboardType: TextInputType.number, decoration: InputDecoration(labelText: tr('رقم الصفحة على Meta (Page ID)'))),
          TextField(controller: name, decoration: InputDecoration(labelText: tr('اسم الصفحة'))),
          DropdownButtonFormField<String>(
            value: brand,
            decoration: JphUi.field(isDark, tr('البراند')),
            items: [for (final b in const ['Value Group', 'Value Square']) DropdownMenuItem(value: b, child: Text(b))],
            onChanged: (v) => set(() => brand = v ?? brand),
          ),
        ], () async {
      final r = await lpost('/integrations/meta/brand-pages', {'pageId': id.text.replaceAll(RegExp(r'\D'), ''), 'name': name.text.trim(), 'brand': brand},
          ok: tr('اتسجلت ✅'));
      if (!mounted) return false;
      JphUi.toast(context, r);
      if (r['success'] != false) await _load();
      return r['success'] != false;
    });
  }

  Future<void> _decide(String path, Map<String, dynamic> body, String title, {bool needNote = false}) async {
    final note = TextEditingController();
    await leadForm(context, isDark, title, (set) => [
          TextField(controller: note, maxLines: 3, decoration: InputDecoration(labelText: needNote ? tr('السبب (لازم)') : tr('ملاحظة (اختياري)'))),
        ], () async {
      if (needNote && note.text.trim().length < 3) return false;
      final r = await lpost(path, {...body, 'note': note.text.trim()}, ok: tr('اتسجل القرار ✅'));
      if (!mounted) return false;
      JphUi.toast(context, r);
      if (r['success'] != false) await _load();
      return r['success'] != false;
    });
  }

  Widget _card(List<Widget> children, {Widget? trailing}) => Container(
        margin: const EdgeInsets.only(bottom: 10),
        padding: const EdgeInsets.all(12),
        decoration: JphUi.box(isDark),
        child: Row(children: [
          Expanded(child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: children)),
          if (trailing != null) trailing,
        ]),
      );

  Text _title(String t) => Text(t, style: TextStyle(fontWeight: FontWeight.w900, color: JphUi.text(isDark)));

  List<Widget> _rows(List<Map<String, dynamic>> list) => switch (widget.kind) {
        _Kind.pages => [
            for (final p in list)
              _card([
                _title('${p['name']}'),
                _sub('${p['brand'] ?? ''} · ${p['pageId']} · ${tr('شركات مختاراها')}: ${p['agencies']}${p['active'] == true ? '' : ' · ${tr('موقوفة')}'}'),
              ],
                  trailing: TextButton(
                    onPressed: () => _save(() => lpost('/integrations/meta/brand-pages/${p['pageId']}', {'active': p['active'] != true}, method: 'patch')),
                    child: Text(p['active'] == true ? tr('وقّف') : tr('شغّل')),
                  )),
          ],
        _Kind.portfolios => [
            for (final p in list)
              _card([
                _title('${p['businessName'] ?? p['businessId']}'),
                _sub('${lm(p['company'])['name']} · ${p['businessId']} · ${p['status']}${p['note'] != null ? ' · ${p['note']}' : ''}'),
              ],
                  trailing: p['status'] == 'pending'
                      ? Wrap(children: [
                          TextButton(
                              onPressed: () => _decide('/integrations/meta/portfolios/${p['id']}/decide', {'decision': 'verified'}, tr('تأكيد البورتفوليو')),
                              child: Text(tr('أكّد'))),
                          TextButton(
                              onPressed: () => _decide('/integrations/meta/portfolios/${p['id']}/decide', {'decision': 'rejected'}, tr('رفض البورتفوليو')),
                              child: Text(tr('ارفض'))),
                        ])
                      : null),
          ],
        _Kind.conflicts => [
            for (final x in list)
              _card([
                _title('${x['kind'] == 'ad_account_claim' ? tr('حساب إعلانات') : tr('ربط حملة')} ${x['externalId']}'),
                _sub('${tr('طالبها')}: ${lm(x['claimant'])['name']} · ${tr('معاها')}: ${x['holder'] == 'office' ? tr('الإدارة') : lm(x['holder'])['name']}'),
                _sub('${whenAr(x['firstSeenAt'])}${x['resolution'] != null ? ' · ${x['resolution']} · ${x['resolutionNote'] ?? ''}' : ''}'),
              ],
                  trailing: x['status'] == 'open'
                      ? PopupMenuButton<String>(
                          onSelected: (d) => _decide('/integrations/meta/ownership-conflicts/${x['id']}/resolve', {'decision': d}, tr('قرار الإدارة'),
                              needNote: d != 'acknowledged'),
                          itemBuilder: (_) => [
                            PopupMenuItem(value: 'acknowledged', child: Text(tr('اتشاف — من غير تغيير'))),
                            if (x['kind'] == 'ad_account_claim') PopupMenuItem(value: 'ad_account_reassigned', child: Text(tr('الحساب للشركة الطالبة'))),
                            if (x['kind'] == 'lead_mapping') PopupMenuItem(value: 'lead_mapping_transferred', child: Text(tr('الليدز الجاية للشركة الطالبة'))),
                          ],
                        )
                      : null),
          ],
        _Kind.campaigns => [
            for (final c in list)
              _card([
                _title('${c['name']}'),
                _sub([
                  '${lm(c['company'])['name']}',
                  'Meta ${c['metaCampaignId']}',
                  if (c['linkedCampaign'] != null) '→ ${lm(c['linkedCampaign'])['name']}',
                  if (lm(lm(c['linkedCampaign'])['project'])['name'] != null) '${lm(lm(c['linkedCampaign'])['project'])['name']}',
                ].join(' · ')),
                _sub([
                  metaStatusAr(deliveryOf(c)),
                  if (lm(c['start'])['at'] != null) '${tr('بدأت')} ${whenAr(lm(c['start'])['at'])}',
                  if (c['stop'] != null) '${tr('وقفت')} ${whenAr(lm(c['stop'])['at'])}',
                  if (c['operating'] != null) '${lm(c['operating'])['days']} ${tr('يوم تشغيل')}',
                  '${tr('ليدز')}: ${lm(c['leads'])['count'] ?? 0}',
                ].join(' · ')),
              ]),
          ],
      };

  @override
  Widget build(BuildContext context) {
    if (_loading) return const Center(child: CircularProgressIndicator());
    final list = ll(_d[widget.listKey]);
    return RefreshIndicator(
      onRefresh: _load,
      child: ListView(padding: const EdgeInsets.fromLTRB(16, 12, 16, 120), children: [
        if (_d['success'] == false) Text('${_d['message']}', style: TextStyle(color: Ar.red)),
        if (widget.kind == _Kind.pages) ...[
          _sub(tr('صفحات Value Group / Value Square بس هي اللي الشركات تقدر تختارها لإعلاناتها. الصفحة مش بتبقى ملك أي شركة. لو وقفت صفحة، اختيار الشركات ليها بيتشال.')),
          const SizedBox(height: 8),
          Align(alignment: AlignmentDirectional.centerStart, child: dirBtn(isDark, tr('صفحة جديدة'), Icons.add_rounded, _addPage, primary: true)),
        ],
        if (widget.kind == _Kind.conflicts)
          Wrap(spacing: 6, children: [
            for (final (v, l) in [(false, tr('مفتوحة')), (true, tr('اتقفلت'))])
              ChoiceChip(
                  selected: _resolved == v,
                  label: Text(l),
                  onSelected: (_) {
                    setState(() => _resolved = v);
                    _load();
                  }),
          ]),
        if (widget.kind == _Kind.campaigns) _sub(tr('قراءة بس — الإعلانات بتتدار في Meta Ads Manager بتاع كل شركة.')),
        const SizedBox(height: 8),
        if (list.isEmpty && _d['success'] != false) _sub(tr('مفيش')),
        ..._rows(list),
      ]),
    );
  }
}
