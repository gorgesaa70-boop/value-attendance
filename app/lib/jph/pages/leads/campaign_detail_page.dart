import 'dart:math' as math;

import 'package:flutter/material.dart' hide Text;
import 'package:provider/provider.dart';

import '../../services/app_controller.dart';
import '../../widgets/glass_ui.dart' show Ar;
import '../../widgets/jph_form_ui.dart';
import 'campaign_spend_page.dart' show CampaignSpendPage, ProjectMarketingPage;
import 'lead_page.dart' show openLead;
import 'leads_api.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

/// a campaign's page (لوحة السيلز → الإعدادات → الحملات → the campaign): its leads (stage + salesperson), what it cost
/// (cost per lead / qualified lead / reservation / deal) and its report — leads over time, the funnel, the salespeople on
/// its leads, why leads were lost, and the recommendations (rules on the server: GET /leads/campaigns/:id/report).
class CampaignDetailPage extends StatefulWidget {
  final String campaignId;
  final String name;
  const CampaignDetailPage({super.key, required this.campaignId, required this.name});

  @override
  State<CampaignDetailPage> createState() => _CampaignDetailPageState();
}

num _n(Object? v) => num.tryParse('${v ?? 0}') ?? 0;
String _m(Object? v) => v == null ? '—' : JphUi.money(v);

class _CampaignDetailPageState extends State<CampaignDetailPage> {
  Map<String, dynamic>? _d;
  int _tab = 0;
  String? _who; // the leads tab: one salesperson's only

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final r = await lget('/leads/campaigns/${widget.campaignId}/report');
    if (mounted) setState(() => _d = r);
  }

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    final d = _d;
    return LeadsShell(
      isDark: isDark,
      title: widget.name,
      child: d == null
          ? const Center(child: CircularProgressIndicator())
          : d['success'] != true
              ? Center(child: Text('${d['message'] ?? tr('مش متاح')}'))
              : RefreshIndicator(onRefresh: _load, child: _body(isDark, d)),
    );
  }

  Widget _body(bool isDark, Map<String, dynamic> d) {
    final c = lm(d['campaign']);
    final hasMoney = d['spend'] != null;
    final tabs = [tr('التقرير'), tr('الليدز'), if (hasMoney) tr('الصرف')];
    final tab = _tab.clamp(0, tabs.length - 1);
    return ListView(padding: const EdgeInsets.fromLTRB(16, 8, 16, 60), children: [
      Text([c['channelName'], c['projectName'], c['companyName'], if (c['startsOn'] != null) 'من ${c['startsOn']}${c['endsOn'] == null ? '' : ' لـ ${c['endsOn']}'}']
          .where((x) => x != null).join(' • '), style: TextStyle(color: JphUi.sub(isDark))),
      const SizedBox(height: 10),
      SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        child: Row(children: [for (var i = 0; i < tabs.length; i++) dirChip(isDark, tabs[i], tab == i, () => setState(() => _tab = i))]),
      ),
      const SizedBox(height: 8),
      ...switch (tab) { 0 => _report(isDark, d), 1 => _leads(isDark, d), _ => _spend(isDark, d) },
    ]);
  }

  // ------------------------------------------------------------------ the report
  List<Widget> _report(bool isDark, Map<String, dynamic> d) {
    final r = lm(d['report']);
    final t = lm(r['totals']);
    final s = d['spend'] == null ? null : lm(d['spend']);
    return [
      Wrap(spacing: 10, runSpacing: 10, children: [
        _stat(isDark, tr('الليدز'), '${t['leads']}', hint: '${t['open']} مفتوح'),
        _stat(isDark, tr('مهتمين فعلاً'), '${t['qualified']}', hint: '${t['qualifiedPct']}% من الليدز', color: Ar.green),
        _stat(isDark, tr('اتلغوا'), '${t['cancelled']}', color: Ar.red.shade400),
        if (s != null) _stat(isDark, tr('تكلفة الليد'), _m(s['costPerLead']), hint: s['costPerQualified'] == null ? null : 'المهتم: ${_m(s['costPerQualified'])}'),
        if (t['firstResponseMin'] != null) _stat(isDark, tr('متوسط أول رد'), '${t['firstResponseMin']} دقيقة'),
      ]),
      _title(isDark, tr('التوصيات')),
      for (final i in ll(r['insights'])) _insight(isDark, i),
      _title(isDark, r['timeline']?['unit'] == 'week' ? tr('الليدز كل أسبوع') : tr('الليدز كل يوم')),
      _timeline(isDark, ll(lm(r['timeline'])['points'])),
      _title(isDark, tr('الليدز حسب المرحلة')),
      for (final f in ll(r['funnel']))
        _bar(isDark, '${f['name']}', _n(f['leads']), _n(t['leads']), '${f['leads']} • ${f['pct']}%', color: stageColor('${f['key']}')),
      _title(isDark, tr('السيلز على ليدز الحملة')),
      if (ll(r['sales']).isEmpty) _empty(isDark, tr('لسه محدش اتوزّع عليه ليدز من الحملة')),
      for (final p in ll(r['sales'])) _salesRow(isDark, p),
      _title(isDark, tr('أسباب الإلغاء')),
      if (ll(r['lostReasons']).isEmpty) _empty(isDark, tr('مفيش ليدز ملغية')),
      for (final x in ll(r['lostReasons'])) _bar(isDark, '${x['name']}', _n(x['leads']), _n(t['cancelled']), '${x['leads']} • ${x['pct']}%', color: Ar.red.shade400),
    ];
  }

  Widget _insight(bool isDark, Map<String, dynamic> i) {
    final (color, icon) = switch (i['level']) {
      'bad' => (Ar.red.shade400, Icons.error_rounded),
      'warn' => (Ar.amber, Icons.warning_amber_rounded),
      _ => (Ar.green, Icons.check_circle_rounded),
    };
    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.all(12),
      decoration: JphUi.box(isDark),
      child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Icon(icon, color: color, size: 20),
        const SizedBox(width: 10),
        Expanded(child: Text('${i['text']}', style: TextStyle(height: 1.5, color: JphUi.text(isDark)))),
      ]),
    );
  }

  Widget _timeline(bool isDark, List<Map<String, dynamic>> pts) {
    if (pts.isEmpty) return _empty(isDark, tr('مفيش ليدز لسه'));
    final max = pts.map((p) => _n(p['leads'])).reduce(math.max).toDouble();
    return Container(
      height: 150,
      padding: const EdgeInsets.fromLTRB(10, 12, 10, 8),
      decoration: JphUi.box(isDark),
      child: SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        reverse: true,
        child: Row(crossAxisAlignment: CrossAxisAlignment.end, children: [
          for (final p in pts)
            Tooltip(
              message: '${p['at']}: ${p['leads']}',
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 3),
                child: Column(mainAxisAlignment: MainAxisAlignment.end, children: [
                  Text('${p['leads']}', style: TextStyle(fontSize: 10.5, color: JphUi.sub(isDark))),
                  Container(width: 18, height: math.max(3, 90 * _n(p['leads']) / (max == 0 ? 1 : max)).toDouble(),
                      decoration: BoxDecoration(color: JphUi.primary(isDark), borderRadius: BorderRadius.circular(4))),
                  const SizedBox(height: 4),
                  Text('${p['at']}'.substring(5), style: TextStyle(fontSize: 9.5, color: JphUi.sub(isDark))),
                ]),
              ),
            ),
        ]),
      ),
    );
  }

  Widget _salesRow(bool isDark, Map<String, dynamic> p) => Container(
        margin: const EdgeInsets.only(bottom: 8),
        padding: const EdgeInsets.all(12),
        decoration: JphUi.box(isDark),
        child: Row(children: [
          leadAvatar('${p['name']}', size: 34),
          const SizedBox(width: 10),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text('${p['name']}', style: TextStyle(fontWeight: FontWeight.w900, color: JphUi.text(isDark))),
              Text([
                '${p['leads']} ليد',
                '${p['qualified']} مهتم (${p['qualifiedPct']}%)',
                '${p['meetings']} اجتماع',
                '${p['won']} حجز/صفقة',
                '${p['cancelled']} ملغي',
                if (_n(p['overdue']) > 0) '${p['overdue']} متأخر',
                if (p['firstResponseMin'] != null) 'أول رد ${p['firstResponseMin']} د',
              ].join(' • '), style: TextStyle(fontSize: 12.5, color: JphUi.sub(isDark))),
            ]),
          ),
          IconButton(
            tooltip: tr('ليدزه'),
            onPressed: () => setState(() { _who = '${p['id']}'; _tab = 1; }),
            icon: Icon(Icons.list_alt_rounded, color: JphUi.primary(isDark)),
          ),
        ]),
      );

  // ------------------------------------------------------------------ the leads
  List<Widget> _leads(bool isDark, Map<String, dynamic> d) {
    final all = ll(d['leads']);
    final names = <String, String>{for (final l in all) if (l['assignedTo'] != null) '${l['assignedTo']['id']}': '${l['assignedTo']['name']}'};
    final list = _who == null ? all : all.where((l) => l['assignedTo']?['id'] == _who).toList();
    return [
      if (names.length > 1)
        SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          child: Row(children: [
            dirChip(isDark, tr('الكل'), _who == null, () => setState(() => _who = null), count: all.length),
            for (final e in names.entries)
              dirChip(isDark, e.value, _who == e.key, () => setState(() => _who = e.key), count: all.where((l) => l['assignedTo']?['id'] == e.key).length),
          ]),
        ),
      if (d['leadsTruncated'] == true) _empty(isDark, tr('ظاهر أحدث 1000 ليد بس')),
      if (list.isEmpty) _empty(isDark, tr('مفيش ليدز')),
      for (final l in list)
        Container(
          margin: const EdgeInsets.only(bottom: 8),
          decoration: JphUi.box(isDark),
          child: ListTile(
            onTap: () async {
              await openLead(context, '${l['id']}');
              _load();
            },
            leading: leadAvatar('${l['fullName']}', size: 36),
            title: Text('${l['fullName']}', style: TextStyle(fontWeight: FontWeight.w800, color: JphUi.text(isDark))),
            subtitle: Text([
              l['assignedTo'] == null ? tr('من غير سيلز') : '${l['assignedTo']['name']}',
              agoAr(l['createdAt']),
              if (l['lostReason'] != null) '${l['lostReason']}',
            ].join(' • '), style: TextStyle(fontSize: 12.5, color: l['assignedTo'] == null ? Ar.red.shade400 : JphUi.sub(isDark))),
            trailing: Column(mainAxisAlignment: MainAxisAlignment.center, crossAxisAlignment: CrossAxisAlignment.end, children: [
              stageChip('${l['stage']}', label: '${l['stageAr']}'),
              if (l['overdue'] == true) Text(tr('متأخر'), style: TextStyle(fontSize: 11, color: Ar.red.shade400)),
            ]),
          ),
        ),
    ];
  }

  // ------------------------------------------------------------------ the money
  List<Widget> _spend(bool isDark, Map<String, dynamic> d) {
    final s = lm(d['spend']);
    final fromBudget = s['source'] == 'budget';
    return [
      Wrap(spacing: 10, runSpacing: 10, children: [
        _stat(isDark, fromBudget ? tr('التكلفة (الميزانية المخططة)') : tr('اتصرف فعلاً'), _m(s['cost']),
            color: Ar.red.shade400, hint: fromBudget ? tr('لسه مفيش مصروفات متسجلة عليها') : s['budgetUsedPct'] == null ? null : '${s['budgetUsedPct']}% من الميزانية'),
        if (_n(s['waiting']) > 0) _stat(isDark, tr('مستني موافقة / إيصال'), _m(s['waiting']), color: Colors.orange),
        _stat(isDark, tr('تكلفة الليد'), _m(s['costPerLead']), hint: '${s['leads']} ليد',
            color: _n(s['avgCostPerLead']) > 0 && _n(s['costPerLead']) > _n(s['avgCostPerLead']) * 1.5 ? Ar.red.shade400 : null),
        _stat(isDark, tr('تكلفة الليد المهتم'), _m(s['costPerQualified']), hint: '${s['qualified']} مهتم'),
        _stat(isDark, tr('تكلفة الحجز'), _m(s['costPerReservation']), hint: '${s['reservations']} حجز'),
        _stat(isDark, tr('تكلفة التعاقد'), _m(s['costPerDeal']), hint: '${s['deals']} تعاقد'),
        _stat(isDark, tr('العمولة'), _m(s['commission']), color: Ar.green, hint: s['roi'] == null ? null : 'العائد ${s['roi']}%'),
        if (s['avgCostPerLead'] != null) _stat(isDark, tr('متوسط تكلفة الليد في حملاتك'), _m(s['avgCostPerLead'])),
      ]),
      if (ll(s['meta']).isNotEmpty) ...[
        _title(isDark, tr('حسب Meta (اللي الإعلانات صرفته)')),
        Wrap(spacing: 10, runSpacing: 10, children: [
          for (final x in ll(s['meta']))
            _stat(isDark, '${tr('صرف Meta')} ${x['currency'] ?? ''}', '${x['spend']}',
                hint: [if (x['leads'] != null) 'Meta: ${x['leads']} ليد', if (x['costPerLead'] != null) 'تكلفة ليدنا: ${x['costPerLead']}'].join(' • ')),
        ]),
      ],
      if (ProjectMarketingPage.canOpen) ...[
        const SizedBox(height: 14),
        Align(
          alignment: AlignmentDirectional.centerStart,
          child: TextButton.icon(
            onPressed: () => Navigator.push(context, MaterialPageRoute(builder: (_) => CampaignSpendPage(campaignId: widget.campaignId, name: widget.name))),
            icon: const Icon(Icons.payments_rounded, size: 18),
            label: Text(tr('مصروفات الحملة بالتفصيل')),
          ),
        ),
      ],
    ];
  }

  // ------------------------------------------------------------------ bits
  Widget _stat(bool isDark, String label, String value, {Color? color, String? hint}) => Container(
        width: 170,
        padding: const EdgeInsets.all(12),
        decoration: JphUi.box(isDark),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
          Text(label, style: TextStyle(fontSize: 12.5, color: JphUi.sub(isDark))),
          const SizedBox(height: 4),
          Text(value, style: TextStyle(fontSize: 17, fontWeight: FontWeight.w900, color: color ?? JphUi.text(isDark))),
          if (hint != null && hint.isNotEmpty) Text(hint, style: TextStyle(fontSize: 11.5, color: JphUi.sub(isDark))),
        ]),
      );

  Widget _title(bool isDark, String t) => Padding(
        padding: const EdgeInsets.fromLTRB(2, 18, 2, 8),
        child: Text(t, style: TextStyle(fontSize: 16, fontWeight: FontWeight.w900, color: JphUi.text(isDark))),
      );

  Widget _empty(bool isDark, String t) => Padding(
        padding: const EdgeInsets.symmetric(vertical: 8),
        child: Text(t, style: TextStyle(color: JphUi.sub(isDark))),
      );

  Widget _bar(bool isDark, String label, num v, num of, String value, {Color? color}) => Padding(
        padding: const EdgeInsets.only(bottom: 8),
        child: Row(children: [
          SizedBox(width: 130, child: Text(label, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 13, color: JphUi.text(isDark)))),
          Expanded(
            child: ClipRRect(
              borderRadius: BorderRadius.circular(6),
              child: LinearProgressIndicator(
                value: of > 0 ? (v / of).toDouble().clamp(0, 1) : 0,
                minHeight: 12,
                backgroundColor: JphUi.sub(isDark).withValues(alpha: 0.15),
                color: color ?? JphUi.primary(isDark),
              ),
            ),
          ),
          const SizedBox(width: 10),
          SizedBox(width: 70, child: Text(value, textAlign: TextAlign.end, style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w800, color: JphUi.text(isDark)))),
        ]),
      );
}
