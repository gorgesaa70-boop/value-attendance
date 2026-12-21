import 'package:flutter/material.dart' hide Text;
import 'package:provider/provider.dart';

import '../../services/app_controller.dart';
import '../../widgets/app_background.dart';
import '../../widgets/glass_ui.dart';
import '../../widgets/jph_form_ui.dart';
import '../leads/leads_api.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

/// «إعلانات Meta» of a marketing company (db/migrations/122–124, api/src/modules/meta_agency.ts, docs/MULTI_AGENCY_META.md).
/// VALUNIVO does NOT manage Meta ads: the company builds and runs its ads in Meta Ads Manager. Here it
///   الربط               — connects ITS OWN Meta (check / disconnect)
///   الصفحات والحسابات   — declares its business portfolio, selects the Value Group / Value Square pages it works on and
///                         its own ad account(s)
///   الحملات             — finds the Meta campaigns of its selected ad account and links each to one of its VALUNIVO
///                         campaigns (created on an existing project and channel); then reads what VALUNIVO synced:
///                         leads, budget, spend, start, status, stop and operating time — read only
///   التقارير            — Meta-reported vs CRM vs calculated, side by side («—» = not reported, never zero)
/// Nothing here holds a token: the server keeps them, sealed, and answers with what the company may see.
class MetaAdsPage extends StatefulWidget {
  const MetaAdsPage({super.key});

  @override
  State<MetaAdsPage> createState() => _MetaAdsPageState();
}

const _accessAr = {'OWNED': 'ملك الشركة', 'AGENCY_ACCESS': 'صلاحية شريك', 'PENDING': 'مستني موافقة العميل', 'REVOKED': 'اتسحبت', 'UNAVAILABLE': 'مش متاح'};
Color _accessColor(String? a) => switch (a) {
      'OWNED' => Ar.green,
      'AGENCY_ACCESS' => Ar.info,
      'PENDING' => Ar.amber,
      _ => Ar.red,
    };
const _kindAr = {'ad_account': 'حساب إعلانات', 'page': 'صفحة فيسبوك', 'instagram': 'إنستجرام'};
/// how an asset relates to the company: computed by the server, never chosen here
const _relationAr = {'brand': 'صفحة Value', 'owned': 'ملك الشركة (بورتفوليو متأكد منه)', 'access': 'صلاحية بس — مش ملكية'};
const _portfolioAr = {'not_declared': 'مش متسجل', 'pending': 'مستني تأكيد الإدارة', 'verified': 'الإدارة أكدت إنه بتاع الشركة', 'rejected': 'الإدارة رفضت'};
const _effectiveAr = {
  'ACTIVE': 'شغالة', 'PAUSED': 'موقوفة', 'CAMPAIGN_PAUSED': 'موقوفة', 'ARCHIVED': 'مؤرشفة', 'DELETED': 'اتمسحت', 'IN_PROCESS': 'بتتراجع على Meta',
  'WITH_ISSUES': 'فيها مشكلة على Meta', 'ADSETS_PAUSED': 'كل المجموعات الإعلانية موقوفة',
};
/// Meta's status code in Arabic (the code itself when it is a new one)
String metaStatusAr(Object? code) {
  final s = '${code ?? ''}';
  return s.isEmpty ? '—' : tr(_effectiveAr[s] ?? s);
}
/// what the campaign actually does: the server's delivery state (its ad sets considered), else Meta's own status
Object? deliveryOf(Map<String, dynamic> c) => lm(c['status'])['delivery'] ?? lm(c['status'])['effectiveStatus'];
const _basisAr = {
  'meta_start_time': 'حسب ميعاد البداية على Meta', 'observed': 'متلاحظ وقت المزامنة (تقريبي)', 'meta_stop_time': 'حسب ميعاد النهاية على Meta',
};

/// a figure Meta reported, or «—» when it did not (never shown as zero)
String _n(Object? v, {int digits = 0}) {
  if (v == null) return '—';
  final d = v is num ? v : num.tryParse('$v');
  if (d == null) return '—';
  return digits == 0 && d == d.roundToDouble() ? d.toInt().toString() : d.toStringAsFixed(digits == 0 ? 2 : digits);
}

/// a budget as the server gives it ({minor, amount} — the amount already in the account currency's main unit)
String _budget(Object? b, Object? currency) {
  final m = lm(b);
  if (m.isEmpty) return '—';
  return '${_n(m['amount'], digits: 2)} ${currency ?? ''}'.trim();
}

Widget _box(bool isDark, List<Widget> children) => Container(
      margin: const EdgeInsets.only(bottom: 12),
      padding: const EdgeInsets.all(14),
      decoration: JphUi.box(isDark),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: children),
    );

Widget _head(bool isDark, String t, IconData icon, [Widget? trailing]) => Padding(
      padding: const EdgeInsets.only(bottom: 10),
      child: Row(children: [
        Icon(icon, color: Ar.accent, size: 20),
        const SizedBox(width: 8),
        Expanded(child: Text(t, style: TextStyle(fontSize: 16, fontWeight: FontWeight.w900, color: JphUi.text(isDark)))),
        if (trailing != null) trailing,
      ]),
    );

Widget _line(bool isDark, String label, String value) => Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
        SizedBox(width: 130, child: Text(label, style: TextStyle(color: JphUi.sub(isDark), fontSize: 13))),
        Expanded(child: Text(value, style: TextStyle(color: JphUi.text(isDark), fontWeight: FontWeight.w700, fontSize: 13))),
      ]),
    );

Widget _note(bool isDark, String t, {Color? color}) => Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Text(t, style: TextStyle(color: color ?? JphUi.sub(isDark), fontSize: 12.5)),
    );

class _MetaAdsPageState extends State<MetaAdsPage> {
  Map<String, dynamic> _conn = {};
  bool _loading = true;

  Map<String, dynamic> get can => lm(_conn['can']);

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final r = await lget('/partner/meta-ads/connection');
    if (!mounted) return;
    setState(() {
      _loading = false;
      _conn = r;
    });
  }

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    return AppBackground(
      child: Directionality(
        textDirection: TextDirection.rtl,
        child: DefaultTabController(
          length: 4,
          child: Scaffold(
            backgroundColor: Colors.transparent,
            appBar: AppBar(
              backgroundColor: Colors.transparent,
              elevation: 0,
              title: Text(tr('إعلانات Meta'), style: const TextStyle(fontWeight: FontWeight.w900)),
              bottom: TabBar(isScrollable: true, tabs: [
                Tab(text: tr('الربط')),
                Tab(text: tr('الصفحات والحسابات')),
                Tab(text: tr('الحملات')),
                Tab(text: tr('التقارير')),
              ]),
            ),
            body: _loading
                ? const Center(child: CircularProgressIndicator())
                : _conn['success'] == false
                    ? Center(child: Padding(padding: const EdgeInsets.all(24), child: Text('${_conn['message']}', textAlign: TextAlign.center)))
                    : TabBarView(children: [
                        _ConnectionTab(isDark: isDark, conn: _conn, reload: _load),
                        _AssetsTab(isDark: isDark, can: can, connected: _conn['connected'] == true, reload: _load),
                        _CampaignsTab(isDark: isDark, can: can, connected: _conn['connected'] == true),
                        _ReportsTab(isDark: isDark),
                      ]),
          ),
        ),
      ),
    );
  }
}

// ===================================================================== الربط
class _ConnectionTab extends StatefulWidget {
  final bool isDark;
  final Map<String, dynamic> conn;
  final Future<void> Function() reload;
  const _ConnectionTab({required this.isDark, required this.conn, required this.reload});

  @override
  State<_ConnectionTab> createState() => _ConnectionTabState();
}

class _ConnectionTabState extends State<_ConnectionTab> {
  bool _busy = false;
  bool get isDark => widget.isDark;
  Map<String, dynamic> get c => widget.conn;
  Map<String, dynamic> get can => lm(c['can']);

  Future<void> _run(Future<Map<String, dynamic>> Function() f, {bool reload = true}) async {
    setState(() => _busy = true);
    final r = await f();
    if (!mounted) return;
    setState(() => _busy = false);
    JphUi.toast(context, r);
    if (reload) await widget.reload();
  }

  Future<void> _connect() async {
    setState(() => _busy = true);
    final r = await lpost('/partner/meta-ads/connection/start', {});
    if (!mounted) return;
    setState(() => _busy = false);
    if (r['success'] == false) return JphUi.toast(context, r);
    if (r['configured'] != true) {
      return JphUi.toast(context, {'success': false, 'message': tr('ربط Meta مش متجهز على السيرفر — كلم إدارة VALUNIVO')});
    }
    // Facebook's own page, in the browser: the code comes back to the server, never through the app
    await openUrl('${r['url']}');
    if (mounted) {
      JphUi.toast(context, {'success': true, 'message': tr('كمّل على فيسبوك، وبعدها ارجع واسحب الصفحة لتحت للتحديث')});
    }
  }

  @override
  Widget build(BuildContext context) {
    final status = '${c['status'] ?? 'not_connected'}';
    final statusAr = {
      'active': 'متربط', 'expired': 'الربط انتهى — اربط تاني', 'revoked': 'الصلاحية اتسحبت من فيسبوك — اربط تاني',
      'disconnected': 'مفصول', 'error': 'فيه مشكلة', 'not_connected': 'مش متربط',
    }[status] ?? status;
    final missing = (c['missingRequired'] as List? ?? const []).map((e) => '$e').toList();
    final missingOpt = (c['missingOptional'] as List? ?? const []).map((e) => '$e').toList();
    return RefreshIndicator(
      onRefresh: widget.reload,
      child: ListView(padding: const EdgeInsets.fromLTRB(16, 12, 16, 120), children: [
        _box(isDark, [
          _head(isDark, tr('ربط Meta بتاع الشركة'), Icons.link_rounded, pill(tr(statusAr), status == 'active' ? Ar.green : Ar.red)),
          Text(
            tr('كل شركة بتربط حساب Meta Business بتاعها هي. الحسابات الإعلانية والصفحات اللي فيسبوك مدّيها لشركتك بس هي اللي بتظهر هنا.'),
            style: TextStyle(color: JphUi.sub(isDark), fontSize: 13),
          ),
          const SizedBox(height: 10),
          if (c['configured'] == false)
            Text(tr('ربط Meta مش متجهز على السيرفر لسه.'), style: TextStyle(color: Ar.red, fontWeight: FontWeight.w800)),
          _line(isDark, tr('اتربط في'), whenAr(c['connectedAt'])),
          _line(isDark, tr('الصلاحية لحد'), c['expiresAt'] == null ? '—' : whenAr(c['expiresAt'])),
          if (c['expiringSoon'] == true) Text(tr('الربط هينتهي قريب — اربط تاني'), style: TextStyle(color: Ar.amber, fontWeight: FontWeight.w800)),
          _line(isDark, tr('آخر اكتشاف للأصول'), c['lastDiscoveryAt'] == null ? '—' : agoAr(c['lastDiscoveryAt'])),
          _line(isDark, tr('آخر مزامنة'), c['lastSyncAt'] == null ? '—' : '${agoAr(c['lastSyncAt'])}${c['lastSyncOk'] == false ? ' · ${tr('ناقصة')}' : ''}'),
          if (missing.isNotEmpty) _line(isDark, tr('صلاحيات ناقصة'), missing.join('، ')),
          if (missingOpt.isNotEmpty) _line(isDark, tr('صلاحيات اختيارية ناقصة'), missingOpt.join('، ')),
          if (c['insights'] == false && status == 'active')
            Text(tr('صلاحية ads_read مش متاحة — أرقام الصرف من Meta مش هتظهر'), style: TextStyle(color: Ar.amber, fontSize: 12)),
          if (c['lastError'] != null) ...[
            const SizedBox(height: 6),
            Text('${tr('آخر خطأ')}: ${c['lastError']}', style: TextStyle(color: Ar.red, fontSize: 12)),
          ],
          const SizedBox(height: 12),
          if (can['connection.manage'] == true) ...[
            leadBtn(isDark, status == 'active' ? tr('اربط تاني / غيّر الحساب') : tr('اربط Meta'), Icons.facebook_rounded, _busy ? null : _connect),
            const SizedBox(height: 8),
            if (status == 'active') ...[
              leadBtn(isDark, tr('افحص الربط'), Icons.verified_user_rounded, _busy ? null : () => _run(() => lpost('/partner/meta-ads/connection/check', {})), outline: true),
              const SizedBox(height: 8),
              leadBtn(isDark, tr('اكتشف الأصول تاني'), Icons.travel_explore_rounded, _busy ? null : () => _run(() => lpost('/partner/meta-ads/discover', {})), outline: true),
              const SizedBox(height: 8),
              leadBtn(isDark, tr('افصل الربط'), Icons.link_off_rounded, _busy
                  ? null
                  : () async {
                      final ok = await showDialog<bool>(
                        context: context,
                        builder: (ctx) => AlertDialog(
                          title: Text(tr('فصل ربط Meta؟')),
                          content: Text(tr('الحملات الحالية هتفضل شغالة على Meta، بس VALUNIVO مش هيقدر يتابعها أو يسحب ليدزها لحد ما تربط تاني.')),
                          actions: [
                            TextButton(onPressed: () => Navigator.pop(ctx, false), child: Text(tr('لا'))),
                            TextButton(onPressed: () => Navigator.pop(ctx, true), child: Text(tr('افصل'))),
                          ],
                        ),
                      );
                      if (ok == true) await _run(() => lpost('/partner/meta-ads/connection/disconnect', {}));
                    }, color: Ar.red, outline: true),
            ],
          ] else
            Text(tr('ربط Meta بيتعمل من حساب الشركة أو المدير العام'), style: TextStyle(color: JphUi.sub(isDark), fontSize: 12)),
        ]),
        _box(isDark, [
          _head(isDark, tr('VALUNIVO بيعمل إيه في إعلاناتك'), Icons.info_outline_rounded),
          Text(
            tr('الإعلان نفسه بيتعمل ويتدار في Meta Ads Manager — VALUNIVO مش بينشر ولا بيوقف ولا بيعدّل ميزانية أو إعلان. '
                'هنا بتختار صفحات Value وحساب الإعلانات بتوع شركتك، وتربط حملة Meta بحملتك في VALUNIVO، '
                'وVALUNIVO بيسحب الليدز والميزانية والصرف وميعاد البداية والحالة والإيقاف ومدة التشغيل.'),
            style: TextStyle(color: JphUi.text(isDark), fontWeight: FontWeight.w700, fontSize: 13),
          ),
          const SizedBox(height: 8),
          _line(isDark, tr('صفحات Value المختارة'), '${lm(c['selected'])['pages'] ?? 0}'),
          _line(isDark, tr('حسابات الإعلانات المختارة'), '${lm(c['selected'])['adAccounts'] ?? 0}'),
        ]),
        _box(isDark, [
          _head(isDark, tr('الأصول اللي اتلقت'), Icons.inventory_2_rounded),
          if (ll(c['assets']).isEmpty) Text(tr('لسه مفيش'), style: TextStyle(color: JphUi.sub(isDark))),
          Wrap(spacing: 8, runSpacing: 8, children: [
            for (final a in ll(c['assets'])) pill('${tr(_kindAr[a['kind']] ?? '${a['kind']}')} · ${tr(_accessAr[a['access']] ?? '${a['access']}')}: ${a['count']}', _accessColor('${a['access']}')),
          ]),
        ]),
      ]),
    );
  }
}


// ===================================================================== الصفحات والحسابات
class _AssetsTab extends StatefulWidget {
  final bool isDark;
  final Map<String, dynamic> can;
  final bool connected;
  final Future<void> Function() reload;
  const _AssetsTab({required this.isDark, required this.can, required this.connected, required this.reload});

  @override
  State<_AssetsTab> createState() => _AssetsTabState();
}

class _AssetsTabState extends State<_AssetsTab> {
  List<Map<String, dynamic>> _assets = [], _businesses = [], _brand = [];
  bool _loading = true, _busy = false;
  String? _error;
  bool get isDark => widget.isDark;
  bool get canAssign => widget.can['assets.assign'] == true;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final a = await lget('/partner/meta-ads/assets');
    if (!mounted) return;
    setState(() {
      _loading = false;
      _error = a['success'] == false ? '${a['message']}' : null;
      _assets = ll(a['assets']);
      _businesses = ll(a['businesses']);
      _brand = ll(a['brandPages']);
    });
  }

  Future<void> _run(Future<Map<String, dynamic>> Function() f) async {
    setState(() => _busy = true);
    final r = await f();
    if (!mounted) return;
    setState(() => _busy = false);
    JphUi.toast(context, r);
    await _load();
    await widget.reload();
  }

  /// the Value pages the company works on: the whole selection is sent (the server replaces it)
  Future<void> _pages() async {
    final chosen = <String>{for (final b in _brand) if (b['selected'] == true && b['assetId'] != null) '${b['assetId']}'};
    final reachable = _brand.where((b) => b['reachable'] == true && b['assetId'] != null).toList();
    await leadForm(context, isDark, tr('صفحات Value اللي شركتك بتعلن عليها'), (set) => [
          _note(isDark, tr('صفحات Value Group / Value Square اللي حساب Meta بتاع شركتك واصل لها بس. أكتر من شركة ممكن تشتغل على نفس الصفحة — الصفحة بتفضل ملك Value.')),
          if (reachable.isEmpty) _note(isDark, tr('حساب Meta بتاعك مش واصل لأي صفحة Value — اطلب صلاحية على الصفحة من Value واكتشف الأصول تاني'), color: Ar.red),
          for (final b in reachable)
            CheckboxListTile(
              value: chosen.contains('${b['assetId']}'),
              onChanged: (v) => set(() => v == true ? chosen.add('${b['assetId']}') : chosen.remove('${b['assetId']}')),
              title: Text('${b['name'] ?? b['pageId']}'),
              subtitle: Text('${b['brand'] ?? ''} · ${b['pageId']}'),
            ),
        ], () async {
      final r = await lpost('/partner/meta-ads/pages', {'assetIds': chosen.toList()}, method: 'put');
      if (!mounted) return false;
      final failed = ll(r['subscribed']).where((s) => s['ok'] != true).toList();
      JphUi.toast(context, r['success'] == false || failed.isEmpty
          ? r
          : {'success': false, 'message': '${tr('اتحفظ، بس الليدز مش متفعلة على')} ${failed.length} ${tr('صفحة')}: ${failed.first['error'] ?? ''}'});
      if (r['success'] != false) {
        await _load();
        await widget.reload();
      }
      return r['success'] != false;
    });
  }

  Widget _account(Map<String, dynamic> a) {
    final selected = a['selected'] == true;
    final elsewhere = a['selectedElsewhere'] == true && !selected;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 6),
      child: Row(children: [
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text('${a['name'] ?? a['externalId']}', style: TextStyle(fontWeight: FontWeight.w800, color: JphUi.text(isDark))),
            Text(
              [
                'act_${a['externalId']}',
                if (a['currency'] != null) '${a['currency']}',
                tr(_relationAr[a['relation']] ?? '${a['relation'] ?? ''}'),
                tr(_accessAr[a['access']] ?? '${a['access']}'),
                if (elsewhere) tr('شركة تانية مختاراه — لو هو بتاعك فعلاً كلّم الإدارة'),
                if (a['releaseReason'] != null && !selected) '${tr('اتشال')}: ${a['releaseReason']}',
                if (a['lastError'] != null) '${a['lastError']}',
              ].join(' · '),
              style: TextStyle(fontSize: 12, color: JphUi.sub(isDark)),
            ),
          ]),
        ),
        if (selected) pill(tr('مختار'), Ar.green) else if (elsewhere) pill(tr('مختار لشركة تانية'), Ar.amber),
        if (canAssign && (selected || a['selectable'] == true))
          TextButton(
            onPressed: _busy
                ? null
                : () => _run(() => lpost('/partner/meta-ads/ad-accounts/${a['id']}/${selected ? 'deselect' : 'select'}', {},
                    ok: selected ? tr('اتشال الاختيار') : tr('اتختار ✅'))),
            child: Text(selected ? tr('شيل') : tr('اختار')),
          ),
      ]),
    );
  }

  @override
  Widget build(BuildContext context) {
    if (_loading) return const Center(child: CircularProgressIndicator());
    final brandIds = {for (final b in _brand) '${b['pageId']}'};
    final otherPages = _assets.where((a) => a['kind'] == 'page' && !brandIds.contains('${a['externalId']}')).toList();
    final accounts = _assets.where((a) => a['kind'] == 'ad_account').toList();
    return RefreshIndicator(
      onRefresh: _load,
      child: ListView(padding: const EdgeInsets.fromLTRB(16, 12, 16, 120), children: [
        if (_error != null) Text(_error!, style: TextStyle(color: Ar.red)),
        if (!widget.connected) _note(isDark, tr('اربط Meta الأول من «الربط»')),
        _box(isDark, [
          _head(isDark, tr('صفحات Value'), Icons.flag_rounded,
              canAssign && widget.connected ? TextButton(onPressed: _busy ? null : _pages, child: Text(tr('اختار الصفحات'))) : null),
          _note(isDark, tr('الإعلانات بتتعمل على صفحات Value Group / Value Square. الصفحة مش بتبقى ملك أي شركة — شركتك بتختار تشتغل عليها بس.')),
          if (_brand.isEmpty) _note(isDark, tr('الإدارة لسه ما سجلتش صفحات Value')),
          for (final b in _brand)
            _line(isDark, '${b['name'] ?? b['pageId']}', [
              b['selected'] == true ? tr('مختارة ✅') : tr('مش مختارة'),
              if (b['reachable'] != true) tr('حساب Meta بتاعك مش واصل لها'),
            ].join(' · ')),
        ]),
        _box(isDark, [
          _head(isDark, tr('حسابات الإعلانات'), Icons.account_balance_wallet_rounded),
          _note(isDark, tr('اختار حساب (أو حسابات) الإعلانات بتاعة شركتك اللي بتعمل منها الإعلانات. إن Meta يدّيك صلاحية على حساب مش معناه إنه بتاعك — '
              'الحساب اللي شركة تانية مختاراه مش بيتاخد منها، والإدارة هي اللي بتفصل لو فيه خلاف.')),
          if (accounts.isEmpty) _note(isDark, tr('لسه مفيش — اربط Meta واكتشف الأصول')),
          for (final a in accounts) _account(a),
        ]),
        _box(isDark, [
          _head(isDark, tr('بورتفوليو الأعمال (Business Manager)'), Icons.business_rounded),
          _note(isDark, tr('لو البورتفوليو بتاع شركتك فعلاً، سجّله والإدارة تأكده. ده بيوضح إن الحسابات اللي جواه ملك شركتك مش صلاحية بس — ومبيدّيش أي صلاحية زيادة.')),
          if (_businesses.isEmpty) _note(isDark, tr('لسه مفيش')),
          for (final b in _businesses)
            Row(children: [
              Expanded(child: _line(isDark, '${b['name'] ?? b['id']}', [
                '${b['id']}',
                tr(_portfolioAr[b['portfolio']] ?? '${b['portfolio']}'),
                if (b['portfolioNote'] != null) '${b['portfolioNote']}',
              ].join(' · '))),
              if (canAssign && (b['portfolio'] == 'not_declared' || b['portfolio'] == 'rejected'))
                TextButton(
                  onPressed: _busy ? null : () => _run(() => lpost('/partner/meta-ads/portfolios', {'businessId': '${b['id']}'}, ok: tr('اتبعت للإدارة'))),
                  child: Text(tr('ده بتاع شركتي')),
                ),
            ]),
        ]),
        if (otherPages.isNotEmpty)
          _box(isDark, [
            _head(isDark, tr('صفحات تانية واصل لها'), Icons.pages_rounded),
            _note(isDark, tr('مش صفحات Value — بتظهر للعلم بس ومينفعش تتختار.')),
            for (final a in otherPages) _line(isDark, '${a['name'] ?? a['externalId']}', '${a['externalId']} · ${tr(_accessAr[a['access']] ?? '${a['access']}')}'),
          ]),
        if (_assets.any((a) => a['kind'] == 'instagram'))
          _box(isDark, [
            _head(isDark, tr(_kindAr['instagram']!), Icons.camera_alt_rounded),
            for (final a in _assets.where((a) => a['kind'] == 'instagram'))
              Row(children: [
                Expanded(child: _line(isDark, '${a['name'] ?? a['externalId']}', '${a['externalId']}')),
                pill(tr(_accessAr[a['access']] ?? '${a['access']}'), _accessColor('${a['access']}')),
              ]),
          ]),
      ]),
    );
  }
}

// ===================================================================== الحملات
/// the status pill of a Meta campaign as VALUNIVO last synced it
Widget _statusPill(Map<String, dynamic> c) {
  final st = lm(c['status']);
  final eff = '${deliveryOf(c) ?? ''}';
  if (c['externalAccess'] == 'lost') return pill(tr('مش متاحة على Meta'), Ar.red);
  final label = eff.isEmpty ? tr('مش معروف') : metaStatusAr(eff);
  return pill(label, st['running'] == true ? Ar.green : st['running'] == false ? Ar.amber : Ar.grey);
}

class _CampaignsTab extends StatefulWidget {
  final bool isDark;
  final Map<String, dynamic> can;
  final bool connected;
  const _CampaignsTab({required this.isDark, required this.can, required this.connected});

  @override
  State<_CampaignsTab> createState() => _CampaignsTabState();
}

class _CampaignsTabState extends State<_CampaignsTab> {
  List<Map<String, dynamic>> _rows = [];
  bool _loading = true, _busy = false;
  bool get isDark => widget.isDark;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final r = await lget('/partner/meta-ads/campaigns');
    if (!mounted) return;
    setState(() {
      _loading = false;
      _rows = ll(r['campaigns']);
    });
  }

  Future<void> _sync() async {
    setState(() => _busy = true);
    final r = await lpost('/partner/meta-ads/sync', {});
    if (!mounted) return;
    setState(() => _busy = false);
    final failed = r['success'] == false || r['ok'] == false;
    JphUi.toast(
        context,
        failed
            ? {'success': false, 'message': '${r['message'] ?? r['error'] ?? r['reason'] ?? tr('المزامنة ما اشتغلتش')}'}
            : {
                'success': r['complete'] != false,
                'message': [
                  '${tr('اتزامن')}: ${lm(r['campaigns'])['checked'] ?? 0} ${tr('حملة')}',
                  '${r['leadsAdded'] ?? 0} ${tr('ليد جديد')}',
                  if ((r['newCampaigns'] ?? 0) != 0) '${r['newCampaigns']} ${tr('حملة جديدة على Meta')}',
                  // a partial pass keeps the lead checkpoint where it was: the missing leads come on the next pass
                  if (r['complete'] == false) tr('المزامنة ناقصة — الليدز اللي ماوصلتش هتتسحب المرة الجاية'),
                ].join(' · '),
              });
    await _load();
  }

  /// Ads Manager → VALUNIVO: the Meta campaigns of one SELECTED ad account, linked to one of the company's campaigns
  Future<void> _link() async {
    final accounts = ll((await lget('/partner/meta-ads/assets'))['assets']).where((a) => a['kind'] == 'ad_account' && a['selected'] == true).toList();
    if (!mounted) return;
    if (accounts.isEmpty) {
      return JphUi.toast(context, {'success': false, 'message': tr('اختار حساب الإعلانات بتاع شركتك الأول من «الصفحات والحسابات»')});
    }
    var account = accounts.length == 1 ? accounts.first : null;
    account ??= await showDialog<Map<String, dynamic>>(
      context: context,
      builder: (ctx) => SimpleDialog(
        title: Text(tr('حساب الإعلانات')),
        children: [
          for (final a in accounts)
            SimpleDialogOption(onPressed: () => Navigator.pop(ctx, a), child: Text('${a['name'] ?? a['externalId']} · act_${a['externalId']}')),
        ],
      ),
    );
    if (account == null || !mounted) return;
    setState(() => _busy = true);
    final remote = await lget('/partner/meta-ads/accounts/${account['id']}/remote-campaigns');
    final mine = ll((await lget('/partner/campaigns'))['campaigns']).where((c) => c['active'] != false).toList();
    if (!mounted) return;
    setState(() => _busy = false);
    if (remote['success'] == false) return JphUi.toast(context, remote);
    final list = ll(remote['campaigns']);
    final chosen = <String>{};
    String? lc;
    final canLink = widget.can['campaign.link'] == true;
    await leadForm(context, isDark, '${tr('حملات Meta على')} ${account['name'] ?? account['externalId']}', (set) => [
          _note(isDark, tr('الحملات اللي عملتها في Ads Manager. VALUNIVO بيقرأها بس — مفيش حاجة بتتنشر أو تتغير على Meta.')),
          if (remote['complete'] == false) _note(isDark, tr('القايمة ناقصة (Meta ما رجّعش كل الصفحات) — جرب تاني بعد شوية'), color: Ar.amber),
          if (list.isEmpty) _note(isDark, tr('مفيش حملات على الحساب ده')),
          for (final m in list)
            CheckboxListTile(
              dense: true,
              controlAffinity: ListTileControlAffinity.leading,
              value: chosen.contains('${m['metaCampaignId']}'),
              onChanged: m['state'] == 'managed_elsewhere' || m['state'] == 'linked'
                  ? null
                  : (v) => set(() => v == true ? chosen.add('${m['metaCampaignId']}') : chosen.remove('${m['metaCampaignId']}')),
              title: Text('${m['name']}'.isEmpty ? '${m['metaCampaignId']}' : '${m['name']}', style: const TextStyle(fontWeight: FontWeight.w800)),
              subtitle: Text([
                '${m['metaCampaignId']}',
                tr(_effectiveAr['${m['effectiveStatus']}'] ?? '${m['effectiveStatus'] ?? ''}'),
                if (m['startTime'] != null) '${tr('بتبدأ')} ${whenAr(m['startTime'])}',
                switch ('${m['state']}') {
                  'linked' => tr('مربوطة بالفعل'),
                  'imported' => tr('متسجلة — مش مربوطة'),
                  'managed_elsewhere' => tr('مع شركة تانية'),
                  _ => tr('جديدة'),
                },
              ].join(' · ')),
            ),
          const SizedBox(height: 8),
          if (canLink)
            DropdownButtonFormField<String?>(
              value: lc,
              decoration: JphUi.field(isDark, tr('اربطها بحملة VALUNIVO')),
              items: [
                DropdownMenuItem<String?>(value: null, child: Text(tr('سجّلها بس، من غير ربط'))),
                for (final c in mine) DropdownMenuItem<String?>(value: '${c['id']}', child: Text('${c['name']}')),
              ],
              onChanged: (v) => set(() => lc = v),
            ),
          if (canLink && mine.isEmpty) _note(isDark, tr('مفيش حملات VALUNIVO لشركتك — اعملها الأول من «الربط» في الليدز (على مشروع وقناة موجودين)')),
          _note(isDark, tr('الليدز اللي هتوصل بعد الربط بس هي اللي بتنزل على الحملة؛ الليدز القديمة بتفضل على حملتها.')),
        ], () async {
      if (chosen.isEmpty) return false;
      final r = await lpost('/partner/meta-ads/import', {'adAccountId': '${account!['id']}', 'metaCampaignIds': chosen.toList(), if (lc != null) 'leadCampaignId': lc});
      if (!mounted) return false;
      if (r['success'] == false) {
        JphUi.toast(context, r);
        return false;
      }
      final linked = ll(r['linked']);
      final refused = linked.where((x) => x['ok'] != true).toList();
      JphUi.toast(context, {
        'success': refused.isEmpty,
        'message': [
          '${tr('اتسجل')}: ${r['imported'] ?? 0} · ${tr('متسجل قبل كده')}: ${r['unchanged'] ?? 0}',
          if (lc != null) '${tr('اتربط')}: ${linked.length - refused.length}',
          for (final x in refused) '${x['metaCampaignId']}: ${x['message'] ?? x['reason']}',
        ].join('\n'),
      });
      await _load();
      return true;
    }, saveLabel: tr('حفظ'), saveIcon: Icons.link_rounded);
  }

  @override
  Widget build(BuildContext context) {
    if (_loading) return const Center(child: CircularProgressIndicator());
    return RefreshIndicator(
      onRefresh: _load,
      child: ListView(padding: const EdgeInsets.fromLTRB(16, 12, 16, 120), children: [
        _note(isDark, tr('الإعلان بيتعمل ويتدار في Meta Ads Manager. هنا بتربط حملة Meta بحملتك في VALUNIVO، وVALUNIVO بيسحب الليدز والميزانية والصرف والحالة.')),
        if (widget.connected)
          Wrap(spacing: 8, runSpacing: 8, children: [
            if (widget.can['campaign.import'] == true) dirBtn(isDark, tr('اربط حملات من Ads Manager'), Icons.link_rounded, _busy ? null : _link, primary: true),
            if (widget.can['campaign.import'] == true) dirBtn(isDark, _busy ? tr('لحظة…') : tr('مزامنة مع Meta'), Icons.sync_rounded, _busy ? null : _sync),
          ])
        else
          _note(isDark, tr('اربط Meta الأول من «الربط»')),
        const SizedBox(height: 12),
        if (_rows.isEmpty) _note(isDark, tr('لسه مفيش حملات Meta متسجلة')),
        for (final c in _rows)
          InkWell(
            onTap: () async {
              await Navigator.push(context, MaterialPageRoute(builder: (_) => _CampaignPage(isDark: isDark, id: '${c['id']}', can: widget.can)));
              _load();
            },
            child: Container(
              margin: const EdgeInsets.only(bottom: 10),
              padding: const EdgeInsets.all(14),
              decoration: JphUi.box(isDark),
              child: Row(children: [
                Expanded(
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    Text('${c['name']}', style: TextStyle(fontWeight: FontWeight.w900, color: JphUi.text(isDark))),
                    Text(
                      [
                        'Meta ${c['metaCampaignId']}',
                        if (c['linkedCampaign'] == null) tr('مش مربوطة بحملة VALUNIVO') else '→ ${lm(c['linkedCampaign'])['name']}',
                        if (lm(lm(c['linkedCampaign'])['project'])['name'] != null) '${lm(lm(c['linkedCampaign'])['project'])['name']}',
                        '${tr('ليدز')}: ${lm(c['leads'])['count'] ?? 0}',
                        if (c['current'] == false) tr('مبقتش مع شركتك'),
                      ].join(' · '),
                      style: TextStyle(fontSize: 12, color: JphUi.sub(isDark)),
                    ),
                    // under the text, not beside it: a long status (e.g. every ad set paused) never squeezes a small phone
                    const SizedBox(height: 6),
                    FittedBox(fit: BoxFit.scaleDown, alignment: AlignmentDirectional.centerStart, child: _statusPill(c)),
                  ]),
                ),
              ]),
            ),
          ),
      ]),
    );
  }
}

/// one Meta campaign as VALUNIVO synced it — read only; the only change made here is which VALUNIVO campaign it feeds
class _CampaignPage extends StatefulWidget {
  final bool isDark;
  final String id;
  final Map<String, dynamic> can;
  const _CampaignPage({required this.isDark, required this.id, required this.can});

  @override
  State<_CampaignPage> createState() => _CampaignPageState();
}

class _CampaignPageState extends State<_CampaignPage> {
  Map<String, dynamic> _d = {};
  bool _loading = true;
  bool get isDark => widget.isDark;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final r = await lget('/partner/meta-ads/campaigns/${widget.id}');
    if (!mounted) return;
    setState(() {
      _loading = false;
      _d = r;
    });
  }

  Future<void> _relink(Map<String, dynamic> c) async {
    final mine = ll((await lget('/partner/campaigns'))['campaigns']).where((x) => x['active'] != false).toList();
    if (!mounted) return;
    String? lc = lm(c['linkedCampaign'])['id'] as String?;
    await leadForm(context, isDark, tr('الحملة في VALUNIVO'), (set) => [
          _note(isDark, tr('الليدز الجاية من حملة Meta دي هتنزل على الحملة اللي تختارها. الليدز اللي وصلت قبل كده بتفضل على حملتها — مفيش حاجة بتتغير في تاريخها.')),
          DropdownButtonFormField<String?>(
            value: mine.any((x) => '${x['id']}' == lc) ? lc : null,
            decoration: JphUi.field(isDark, tr('حملة VALUNIVO')),
            items: [
              DropdownMenuItem<String?>(value: null, child: Text(tr('فك الربط'))),
              for (final x in mine) DropdownMenuItem<String?>(value: '${x['id']}', child: Text('${x['name']}')),
            ],
            onChanged: (v) => set(() => lc = v),
          ),
        ], () async {
      final r = await lpost('/partner/meta-ads/campaigns/${widget.id}/link', {'leadCampaignId': lc}, method: 'patch', ok: tr('اتحفظ ✅'));
      if (!mounted) return false;
      JphUi.toast(context, r);
      if (r['success'] != false) await _load();
      return r['success'] != false;
    });
  }

  @override
  Widget build(BuildContext context) {
    final c = lm(_d['campaign']);
    final budget = lm(c['budget']), spend = lm(c['spend']), op = lm(c['operating']), leads = lm(c['leads']);
    final linked = lm(c['linkedCampaign']);
    final cur = budget['currency'];
    return AppBackground(
      child: Directionality(
        textDirection: TextDirection.rtl,
        child: Scaffold(
          backgroundColor: Colors.transparent,
          appBar: AppBar(backgroundColor: Colors.transparent, elevation: 0, title: Text('${c['name'] ?? tr('حملة Meta')}')),
          body: _loading
              ? const Center(child: CircularProgressIndicator())
              : _d['success'] == false
                  ? Center(child: Text('${_d['message']}'))
                  : RefreshIndicator(
                      onRefresh: _load,
                      child: ListView(padding: const EdgeInsets.fromLTRB(16, 12, 16, 120), children: [
                        _note(isDark, tr('كل اللي هنا متزامن من Meta ومينفعش يتعدل من VALUNIVO — التعديل من Ads Manager.')),
                        _box(isDark, [
                          _head(isDark, tr('الحملة'), Icons.campaign_rounded, _statusPill(c)),
                          _line(isDark, tr('رقم الحملة على Meta'), '${c['metaCampaignId']}'),
                          _line(isDark, tr('حساب الإعلانات'), c['adAccount'] == null ? '—' : '${lm(c['adAccount'])['name'] ?? ''} · act_${lm(c['adAccount'])['externalId']}'),
                          _line(isDark, tr('الصفحات'), (c['pages'] as List? ?? const []).isEmpty ? '—' : (c['pages'] as List).join('، ')),
                          _line(isDark, tr('الحالة على Meta'), metaStatusAr(lm(c['status'])['effectiveStatus'])),
                          if (lm(c['status'])['delivery'] != null && lm(c['status'])['delivery'] != lm(c['status'])['effectiveStatus'])
                            _line(isDark, tr('التشغيل الفعلي'), metaStatusAr(lm(c['status'])['delivery'])),
                          _line(isDark, tr('آخر مزامنة'), c['lastSyncedAt'] == null ? '—' : agoAr(c['lastSyncedAt'])),
                        ]),
                        _box(isDark, [
                          _head(isDark, tr('مربوطة بـ'), Icons.link_rounded,
                              widget.can['campaign.link'] == true && c['current'] != false ? TextButton(onPressed: () => _relink(c), child: Text(tr('غيّر'))) : null),
                          if (linked.isEmpty) _note(isDark, tr('مش مربوطة — ليدزها مش بتنزل على أي حملة'), color: Ar.amber),
                          if (linked.isNotEmpty) ...[
                            _line(isDark, tr('حملة VALUNIVO'), '${linked['name']}${linked['active'] == false ? ' (${tr('موقوفة')})' : ''}'),
                            _line(isDark, tr('المشروع'), '${lm(linked['project'])['name'] ?? '—'}'),
                            _line(isDark, tr('القناة'), '${lm(linked['channel'])['name'] ?? '—'}'),
                          ],
                        ]),
                        _box(isDark, [
                          _head(isDark, tr('الميزانية (من Meta)'), Icons.account_balance_wallet_rounded),
                          _line(isDark, tr('مستوى الميزانية'), switch ('${budget['level']}') {
                            'campaign' => tr('على مستوى الحملة'),
                            'ad_set' => tr('على مستوى مجموعات الإعلانات'),
                            _ => '—',
                          }),
                          _line(isDark, tr('يومية'), _budget(budget['daily'], cur)),
                          _line(isDark, tr('إجمالية (طول الحملة)'), _budget(budget['lifetime'], cur)),
                          for (final s in ll(budget['adSets']))
                            _line(isDark, '${s['name'] ?? s['metaAdsetId']}',
                                '${tr('يومية')}: ${_budget(s['daily'], cur)} · ${tr('إجمالية')}: ${_budget(s['lifetime'], cur)}'),
                        ]),
                        _box(isDark, [
                          _head(isDark, tr('الصرف (Meta Insights)'), Icons.payments_rounded),
                          if (ll(spend['byCurrency']).isEmpty) _note(isDark, tr('Meta ما بلّغش عن صرف لسه (— مش صفر)')),
                          for (final s in ll(spend['byCurrency'])) _line(isDark, '${s['currency'] ?? ''}', '${_n(s['amount'], digits: 2)} · ${s['daysReported']} ${tr('يوم')}'),
                          _line(isDark, tr('الفترة'), spend['from'] == null ? '—' : '${spend['from']} → ${spend['through']}'),
                          if (spend['complete'] != true) _note(isDark, tr('الصرف مش مغطي عمر الحملة كله لسه'), color: Ar.amber),
                        ]),
                        _box(isDark, [
                          _head(isDark, tr('التشغيل'), Icons.timelapse_rounded),
                          _line(isDark, tr('البداية'), c['start'] == null ? '—' : '${whenAr(lm(c['start'])['at'])} · ${tr(_basisAr[lm(c['start'])['basis']] ?? '')}'),
                          _line(isDark, tr('اتعملت على Meta'), c['createdOnMeta'] == null ? '—' : whenAr(c['createdOnMeta'])),
                          if (c['scheduledStop'] != null) _line(isDark, tr('ميعاد النهاية على Meta'), whenAr(c['scheduledStop'])),
                          if (c['stop'] != null)
                            _line(isDark, tr('وقفت'), '${whenAr(lm(c['stop'])['at'])} · ${tr(_basisAr[lm(c['stop'])['basis']] ?? '')}'
                                '${lm(c['stop'])['status'] != null ? ' · ${metaStatusAr(lm(c['stop'])['status'])}' : ''}'),
                          _line(isDark, tr('مدة التشغيل'), op.isEmpty
                              ? '—'
                              : '${_n(op['days'], digits: 2)} ${tr('يوم')}${op['approximate'] == true ? ' (${tr('تقريبي')})' : ''}${op['running'] == true ? ' · ${tr('لسه شغالة')}' : ''}'),
                          for (final (i, r) in ll(c['runs']).indexed)
                            _line(isDark, '${tr('فترة')} ${i + 1}',
                                '${whenAr(r['startedAt'])} → ${r['stoppedAt'] == null ? tr('لسه شغالة') : whenAr(r['stoppedAt'])}'),
                        ]),
                        _box(isDark, [
                          _head(isDark, tr('الليدز'), Icons.people_alt_rounded),
                          _line(isDark, tr('وصلت لشركتك'), '${leads['count'] ?? 0}'),
                          _line(isDark, tr('آخر ليد'), leads['lastAt'] == null ? '—' : agoAr(leads['lastAt'])),
                          if ((leads['attributedElsewhere'] ?? 0) != 0) _line(isDark, tr('اتسجلت لجهة تانية'), '${leads['attributedElsewhere']}'),
                          _line(isDark, tr('اتسحبت لحد'), leads['checkpoint'] == null ? '—' : whenAr(leads['checkpoint'])),
                        ]),
                        if (ll(_d['ads']).isNotEmpty)
                          _box(isDark, [
                            _head(isDark, tr('الإعلانات'), Icons.ad_units_rounded),
                            for (final a in ll(_d['ads'])) _line(isDark, '${a['name'] ?? a['metaAdId']}', '${a['metaAdId']} · ${a['effectiveStatus'] ?? '—'}'),
                          ]),
                      ]),
                    ),
        ),
      ),
    );
  }
}

// ===================================================================== التقارير
class _ReportsTab extends StatefulWidget {
  final bool isDark;
  const _ReportsTab({required this.isDark});

  @override
  State<_ReportsTab> createState() => _ReportsTabState();
}

class _ReportsTabState extends State<_ReportsTab> {
  Map<String, dynamic> _d = {};
  bool _loading = true;
  int _days = 30;
  bool get isDark => widget.isDark;

  @override
  void initState() {
    super.initState();
    _load();
  }

  String _day(DateTime d) => '${d.year}-${two(d.month)}-${two(d.day)}';

  Future<void> _load() async {
    final now = DateTime.now();
    final r = await lget('/partner/meta-ads/reports', {'from': _day(now.subtract(Duration(days: _days - 1))), 'to': _day(now), 'level': 'campaign'});
    if (!mounted) return;
    setState(() {
      _loading = false;
      _d = r;
    });
  }

  @override
  Widget build(BuildContext context) {
    if (_loading) return const Center(child: CircularProgressIndicator());
    final rows = ll(_d['rows']);
    return RefreshIndicator(
      onRefresh: _load,
      child: ListView(padding: const EdgeInsets.fromLTRB(16, 12, 16, 120), children: [
        Wrap(spacing: 6, children: [
          for (final d in const [7, 30, 90])
            ChoiceChip(
              selected: _days == d,
              label: Text('${tr('آخر')} $d ${tr('يوم')}'),
              onSelected: (_) {
                setState(() => _days = d);
                _load();
              },
            ),
        ]),
        const SizedBox(height: 8),
        Text(tr('«Meta» = اللي Meta بلّغ عنه · «CRM» = ليدز VALUNIVO · «محسوب» = من الاتنين. «—» يعني مفيش بيانات، مش صفر.'),
            style: TextStyle(color: JphUi.sub(isDark), fontSize: 12)),
        const SizedBox(height: 10),
        if (_d['success'] == false) Text('${_d['message']}', style: TextStyle(color: Ar.red)),
        if (rows.isEmpty && _d['success'] != false) Text(tr('مفيش بيانات في الفترة دي'), style: TextStyle(color: JphUi.sub(isDark))),
        if (rows.isNotEmpty)
          _box(isDark, [
            SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              child: DataTable(columnSpacing: 18, columns: [
                for (final h in [
                  tr('الحملة'), '${tr('صرف')} (Meta)', '${tr('ظهور')} (Meta)', '${tr('كليكات')} (Meta)', '${tr('ليدز')} (Meta)', '${tr('ليدز')} (CRM)',
                  '${tr('مؤهلين')} (CRM)', 'CTR %', 'CPC', '${tr('تكلفة الليد')} (Meta)', '${tr('تكلفة الليد')} (CRM)',
                ])
                  DataColumn(label: Text(h, style: const TextStyle(fontWeight: FontWeight.w900, fontSize: 12))),
              ], rows: [
                for (final r in rows)
                  DataRow(cells: [
                    DataCell(Text('${lm(r['campaign'])['name'] ?? r['metaObjectId']}', style: const TextStyle(fontWeight: FontWeight.w800))),
                    DataCell(Text('${_n(lm(r['meta'])['spend'], digits: 2)} ${lm(r['meta'])['currency'] ?? ''}'.trim())),
                    DataCell(Text(_n(lm(r['meta'])['impressions']))),
                    DataCell(Text(_n(lm(r['meta'])['clicks']))),
                    DataCell(Text(_n(lm(r['meta'])['leads']))),
                    DataCell(Text(_n(lm(r['crm'])['leads']))),
                    DataCell(Text(_n(lm(r['crm'])['qualified']))),
                    DataCell(Text(_n(lm(r['calculated'])['ctr'], digits: 2))),
                    DataCell(Text(_n(lm(r['calculated'])['cpc'], digits: 2))),
                    DataCell(Text(_n(lm(r['calculated'])['costPerMetaLead'], digits: 2))),
                    DataCell(Text(_n(lm(r['calculated'])['costPerCrmLead'], digits: 2))),
                  ]),
              ]),
            ),
          ]),
      ]),
    );
  }
}
