import 'package:flutter/material.dart' hide Text;
import 'package:provider/provider.dart';

import '../../services/app_controller.dart';
import '../../widgets/glass_dialog.dart';
import '../../widgets/glass_ui.dart';
import '../../widgets/jph_form_ui.dart';
import '../../widgets/app_nav.dart';
import '../../widgets/side_sheet.dart';
import '../../widgets/app_search_field.dart';
import '../exclusive/exclusive_projects_page.dart' show newUnit;
import 'leads_api.dart';
import 'leads_extra.dart';
import 'leads_whatsapp.dart';
import 'marketing_overview_page.dart' show qualityNames, qualityColor;
import 'tasks_page.dart' show editTask;
import 'deals_page.dart' show editDeal;
import '../projects/brokerage_page.dart' show sellListingToLead;
import '../../forms/client_intro_page.dart' show ClientIntroPage;
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

/// One lead (a side panel on the computer): its data, «إضافة أكشن», the reservation from it, the comments and replies,
/// the reservations made from it and — for the managers — its log (who gave it, who opened it).
class LeadPage extends StatefulWidget {
  final String leadId;
  /// opened like a person of the directory: a floating panel (computer) / a tall bottom sheet (phone)
  final bool sheet;
  const LeadPage({super.key, required this.leadId, this.sheet = false});

  @override
  State<LeadPage> createState() => _LeadPageState();
}

class _LeadPageState extends State<LeadPage> {
  Map<String, dynamic>? _d;
  Map<String, dynamic> _meta = {};
  String _tab = 'comments';
  final _tabKeys = <String, GlobalKey>{};

  /// A horizontal swipe on the follow-up: to the reading direction's «next» part (right in Arabic, left in English).
  void _swipeTab(BuildContext context, List<String> ids, double velocity) {
    if (velocity.abs() < 200) return;
    final rtl = Directionality.of(context) == TextDirection.rtl;
    final step = (velocity > 0) == rtl ? 1 : -1;
    final i = ids.indexOf(_tab) + step;
    if (i < 0 || i >= ids.length) return;
    setState(() => _tab = ids[i]);
    final c = _tabKeys[ids[i]]?.currentContext;
    if (c != null) Scrollable.ensureVisible(c, duration: const Duration(milliseconds: 250), alignment: 0.5);
  }
  /// the lead's quality and its history (GET /leads/:id/quality); empty for whoever may not read it
  Map<String, dynamic> _q = {};

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final r = await Future.wait([lget('/leads/${widget.leadId}'), LeadsMeta.load()]);
    if (!mounted) return;
    setState(() {
      _d = r[0]['success'] == true ? r[0] : {'error': r[0]['message'] ?? tr('الليد مش موجود')};
      _meta = r[1];
    });
    if (seesQuality) {
      final q = await lget('/leads/${widget.leadId}/quality');
      if (mounted) setState(() => _q = q['success'] == true ? q : {});
    }
    // a repeated lead opened by the management: the «إنجاز» decision comes up right away (once per opening)
    if (!_askedDuplicate && lm(_d?['can'])['resolveDuplicate'] == true) {
      _askedDuplicate = true;
      WidgetsBinding.instance.addPostFrameCallback((_) { if (mounted) _resolveDuplicate(lm(_d!['lead'])); });
    }
  }

  bool _askedDuplicate = false;

  /// «إنجاز» a repeated lead: it stays with the original's salesman, or it moves to the one who added it again —
  /// with its history, or as a fresh lead (gone from the original's salesman)
  Future<void> _resolveDuplicate(Map<String, dynamic> l) async {
    final oldName = '${lm(l['duplicateOf'])['owner'] ?? tr('مش متوزع')}';
    final newName = '${lm(l['assignedTo'])['name'] ?? tr('مش متوزع')}';
    final isDark = context.read<AppController>().isDark;
    Widget choice(BuildContext ctx, String value, IconData icon, Color color, String title, String sub) => Padding(
          padding: const EdgeInsets.only(bottom: 10),
          child: Material(
            color: color.withValues(alpha: 0.10),
            borderRadius: BorderRadius.circular(14),
            child: InkWell(
              borderRadius: BorderRadius.circular(14),
              onTap: () => Navigator.pop(ctx, value),
              child: Padding(
                padding: const EdgeInsets.all(14),
                child: Row(children: [
                  Icon(icon, color: color, size: 26),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                      Text(title, style: TextStyle(fontWeight: FontWeight.w900, color: JphUi.text(isDark))),
                      const SizedBox(height: 2),
                      Text(sub, style: TextStyle(fontSize: 12.5, color: JphUi.sub(isDark))),
                    ]),
                  ),
                ]),
              ),
            ),
          ),
        );
    var decision = await showDialog<String>(
      context: context,
      builder: (ctx) => GlassAlertDialog(
        icon: const Icon(Icons.content_copy_rounded, color: Ar.amber, size: 34),
        title: Text(tr('إنجاز الليد المكرر')),
        content: SingleChildScrollView(
          child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            Text('${l['fullName']} — ${tr('الأصلي مع')} $oldName${tr('، واتضاف تاني مع')} $newName',
                style: TextStyle(color: JphUi.sub(isDark))),
            const SizedBox(height: 14),
            choice(ctx, 'keep_old', Icons.person_pin_rounded, Ar.info, '${tr('يفضل عند القديم')} ($oldName)',
                tr('الليد المكرر يتشال ويتضم للأصلي بتعليقاته')),
            choice(ctx, 'move', Icons.swap_horiz_rounded, Ar.amber, '${tr('يترحل للجديد')} ($newName)', tr('تختار بعدها: بالسجل بتاعه ولا من غيره')),
          ]),
        ),
        actions: [TextButton(onPressed: () => Navigator.pop(ctx), child: Text(tr('بعدين')))],
      ),
    );
    if (!mounted || decision == null) return;
    if (decision == 'move') {
      decision = await showDialog<String>(
        context: context,
        builder: (ctx) => GlassAlertDialog(
          icon: const Icon(Icons.swap_horiz_rounded, color: Ar.amber, size: 34),
          title: Text('${tr('يترحل لـ')} $newName'),
          content: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            choice(ctx, 'move_with_history', Icons.history_rounded, Ar.green, tr('يترحل بالسجل بتاعه'),
                tr('الليد الأصلي بكل تعليقاته وسجله يروح للجديد')),
            choice(ctx, 'move_fresh', Icons.fiber_new_rounded, Ar.red, tr('يختفي من عند القديم ويفضل مع الجديد'),
                tr('يفضل ليد جديد من غير السجل القديم، والأصلي يتشال من عند القديم')),
          ]),
          actions: [TextButton(onPressed: () => Navigator.pop(ctx), child: Text(tr('رجوع')))],
        ),
      );
      if (!mounted || decision == null) return;
    }
    final r = await lpost('/leads/${l['id']}/duplicate-resolve', {'decision': decision}, ok: tr('اتنجز ✅'));
    if (!mounted) return;
    JphUi.toast(context, r);
    if (r['success'] != true) return;
    final keep = '${r['leadId'] ?? ''}';
    // the repeat itself may be gone (it joined the original): show the lead that stays
    if (keep.isNotEmpty && keep != widget.leadId) {
      Navigator.of(context).pop(true);
      return;
    }
    await _load();
  }

  int _waTick = 0;

  /// «واتساب» while the company's number can answer him: the follow-up's WhatsApp tab, with its reply box
  void _openReply() {
    setState(() {
      _tab = 'whatsapp';
      _waTick++;
    });
    final c = _tabKeys['whatsapp']?.currentContext;
    if (c != null) Scrollable.ensureVisible(c, duration: const Duration(milliseconds: 250));
  }

  Future<void> _stars(Map<String, dynamic> l, int v) async {
    final r = await lpost('/leads/${l['id']}/stars', {'stars': v}, ok: tr('اتحفظ ✅'));
    if (!mounted) return;
    if (r['success'] != true) JphUi.toast(context, r);
    _after(r['success'] == true);
  }

  /// تصنيف جودة الليد: a choice of the server's list; a rejection needs a reason (3+ letters); the history is kept on the server
  Future<void> _classify() async {
    final isDark = context.read<AppController>().isDark;
    final reason = TextEditingController();
    String picked = '${_q['quality'] ?? 'unreviewed'}';
    const needsReason = {'not_qualified', 'invalid_contact', 'duplicate', 'unreachable'};
    final go = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, set) => GlassAlertDialog(
          icon: const Icon(Icons.verified_rounded, color: Ar.green, size: 34),
          title: Text(tr('جودة الليد')),
          content: SingleChildScrollView(
            child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
              Wrap(spacing: 6, runSpacing: 6, children: [
                for (final e in qualityNames.entries)
                  ChoiceChip(
                    selected: picked == e.key,
                    label: Text(tr(e.value), style: const TextStyle(fontWeight: FontWeight.w800)),
                    onSelected: (_) => set(() => picked = e.key),
                  ),
              ]),
              const SizedBox(height: 12),
              TextField(
                controller: reason,
                onChanged: (_) => set(() {}),
                maxLength: 500,
                minLines: 1,
                maxLines: 3,
                decoration: InputDecoration(labelText: needsReason.contains(picked) ? tr('السبب (مطلوب)') : tr('ملاحظة (اختياري)')),
              ),
              for (final h in ll(_q['history']).take(5))
                Text('${tr(qualityNames[h['from']] ?? '${h['from']}')} ← ${tr(qualityNames[h['to']] ?? '${h['to']}')} · ${h['by'] ?? '—'} · ${agoAr(h['at'])}'
                    '${'${h['reason'] ?? ''}'.isEmpty ? '' : ' · ${h['reason']}'}',
                    style: TextStyle(fontSize: 12, color: JphUi.sub(isDark))),
            ]),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: Text(tr('إلغاء'))),
            FilledButton(
              onPressed: needsReason.contains(picked) && reason.text.trim().length < 3 ? null : () => Navigator.pop(ctx, true),
              child: Text(tr('حفظ')),
            ),
          ],
        ),
      ),
    );
    if (!mounted || go != true) return;
    final r = await lpost('/leads/${widget.leadId}/quality', {'quality': picked, if (reason.text.trim().isNotEmpty) 'reason': reason.text.trim()}, ok: tr('اتحفظ ✅'));
    if (!mounted) return;
    if (r['success'] != true) JphUi.toast(context, r);
    _after(r['success'] == true);
  }

  Future<void> _after(bool ok) async {
    if (!ok) return;
    await _load();
  }

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    final d = _d;
    if (widget.sheet) return _panel(isDark, d);
    return LeadsShell(
        isDark: isDark,
        title: d?['lead'] == null ? tr('العميل') : '${lm(d!['lead'])['fullName']}',
        action: _editBtn(isDark, d),
        child: d == null
            ? const Center(child: CircularProgressIndicator())
            : d['error'] != null
                ? Center(child: Text('${d['error']}', style: TextStyle(color: JphUi.sub(isDark))))
                : RefreshIndicator(onRefresh: _load, child: _body(isDark, d)),
    );
  }

  /// «تعديل» (the pencil) in the header, beside the X: only for whoever may edit the lead
  Widget? _editBtn(bool isDark, Map<String, dynamic>? d) {
    if (d == null || d['error'] != null || lm(d['can'])['edit'] != true) return null;
    final l = lm(d['lead']);
    return IconButton(
      key: const ValueKey('lead-edit'),
      tooltip: tr('تعديل'),
      onPressed: () async => _after(await editLead(context, isDark, _meta, lead: l, can: lm(d['can']))),
      icon: Icon(Icons.edit_rounded, color: JphUi.text(isDark)),
    );
  }

  /// the floating panel: the grabber (phone), the name with its line and the X, then the body
  Widget _panel(bool isDark, Map<String, dynamic>? d) {
    final l = lm(d?['lead']);
    final wide = SideSheets.wide(context);
    return Directionality(
      textDirection: leadsDir,
      child: Material(
        color: isDark ? const Color(0xFF1E1D1B) : const Color(0xFFFBFAF8),
        borderRadius: wide ? BorderRadius.circular(18) : const BorderRadius.vertical(top: Radius.circular(26)),
        clipBehavior: Clip.antiAlias,
        child: Column(children: [
          if (!wide)
            Container(margin: const EdgeInsets.only(top: 10), width: 42, height: 5,
                decoration: BoxDecoration(color: isDark ? Colors.white24 : Colors.black12, borderRadius: BorderRadius.circular(3))),
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 14, 10, 10),
            child: Row(children: [
              Expanded(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(l['fullName'] == null ? tr('العميل') : '${l['fullName']}', maxLines: 1, overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 20, fontWeight: FontWeight.w900, color: JphUi.text(isDark))),
                  if (l['fullName'] != null)
                    Text(['#${l['refNo']}', if (leadPlace(l) != null) '${leadPlace(l)}'].join(' · '),
                        style: TextStyle(fontSize: 13, color: JphUi.sub(isDark))),
                ]),
              ),
              if (_editBtn(isDark, d) case final edit?) edit,
              IconButton(tooltip: tr('قفل'), onPressed: () => Navigator.of(context).maybePop(), icon: const Icon(Icons.close_rounded)),
            ]),
          ),
          Divider(height: 1, color: isDark ? Colors.white10 : const Color(0xFFEDEBE8)),
          Expanded(
            child: d == null
                ? const Center(child: CircularProgressIndicator())
                : d['error'] != null
                    ? Center(child: Text('${d['error']}', style: TextStyle(color: JphUi.sub(isDark))))
                    : RefreshIndicator(onRefresh: _load, child: Padding(padding: const EdgeInsets.only(top: 16), child: _body(isDark, d))),
          ),
        ]),
      ),
    );
  }

  /// whether every comment shows (else only the newest, with «المزيد»)
  bool _allComments = false;

  /// The lead's page, top to bottom: the repeated-lead decision (when there is one) → the client (name pills, the phone
  /// with its stars) → the main actions (إضافة إجراء, اتصال, واتساب) → the temperature (ساخن / دافي / بارد) → the
  /// follow-up (comments, WhatsApp, buyer requests, …) → the other actions, three a row, and «استمارة تعارف» →
  /// the next follow-up → the lead's data. «تعديل» is in the header beside the X.
  Widget _body(bool isDark, Map<String, dynamic> d) {
    final l = lm(d['lead']);
    final can = lm(d['can']);
    final phone = '${l['phone'] ?? ''}';
    final next = l['nextAt'];
    final open = !const ['cancelled', 'done_deal', 'reservation'].contains(l['stage']);
    final kind = l['kind'] == 'cold' ? tr('مكالمات باردة') : tr('جديد');
    final rating = {'hot': (tr('ساخن 🔥'), Ar.red), 'warm': (tr('دافي'), Ar.amber), 'cold': (tr('بارد'), Ar.info)}[l['rating']];
    final actions = ll(d['actions']);
    final tabs = [
      ('comments', tr('التعليقات'), Icons.forum_rounded),
      ('whatsapp', tr('واتساب'), Icons.chat_rounded),
      ('request', tr('طلبات المشتري'), Icons.manage_search_rounded),
      ('units', tr('الحجوزات'), Icons.home_work_rounded),
      ('files', tr('المرفقات'), Icons.attach_file_rounded),
      ('checkins', tr('تسجيلات الحضور'), Icons.where_to_vote_rounded),
      if (can['log'] == true) ('log', tr('سجل الخط الزمني'), Icons.history_rounded),
    ];
    // the other actions (F), in their old order, each only for whoever had it before
    final more = <(String, IconData, VoidCallback, Color?)>[
      if (can['reserve'] == true) (tr('حجز'), Icons.bookmark_add_rounded, () => _reserve(isDark, l), null),
      // «بيع / إيجار عقار»: one of the listed resale / rental properties, straight to this client (the lead follows the deal)
      if (can['act'] == true && l['stage'] != 'done_deal')
        (tr('بيع / إيجار عقار'), Icons.real_estate_agent_rounded, () async => _after(await sellListingToLead(context, isDark, l)), null),
      if (can['assign'] == true)
        (tr('تعيين'), Icons.switch_account_rounded, () async => _after(await assignLeads(context, isDark, _meta, [l['id']])), null),
      if (can['refer'] == true) (tr('تعيين الإحالة'), Icons.group_add_rounded, () async => _after(await _refer(isDark, l)), null),
      (tr('مهمة'), Icons.task_alt_rounded, () async => _after(await editTask(context, isDark, lead: l)), null),
      if (lm(_meta['can'])['dealCreate'] == true && can['act'] == true)
        (tr('تحويل العميل'), Icons.handshake_rounded, () async => _after(await editDeal(context, isDark, _meta, lead: l)), null),
    ];
    return LayoutBuilder(builder: (_, box) {
      // a wide screen: the page keeps a readable column in the middle
      final side = widget.sheet ? 20.0 : 14.0;
      final pad = box.maxWidth > 760 + side * 2 ? (box.maxWidth - 760) / 2 : side;
      return ListView(padding: EdgeInsets.fromLTRB(pad, 6, pad, 40), children: [
        // ------------------------------------------------ a repeated lead: the management's «إنجاز»
        if (can['resolveDuplicate'] == true)
          Container(
            margin: const EdgeInsets.only(bottom: 14),
            padding: const EdgeInsets.fromLTRB(14, 10, 10, 10),
            decoration: BoxDecoration(color: Ar.amber.withValues(alpha: 0.12), borderRadius: BorderRadius.circular(14),
                border: Border.all(color: Ar.amber.withValues(alpha: 0.45))),
            child: Row(children: [
              const Icon(Icons.content_copy_rounded, color: Ar.amber),
              const SizedBox(width: 10),
              Expanded(child: Text(tr('ليد مكرر — محتاج قرار: يفضل عند القديم ولا يترحل للجديد'),
                  style: TextStyle(fontWeight: FontWeight.w800, color: JphUi.text(isDark)))),
              FilledButton(onPressed: () => _resolveDuplicate(l), child: Text(tr('إنجاز'))),
            ]),
          ),
        // ------------------------------------------------ B. the client: avatar, pills, the phone with its stars beside it
        Row(key: const ValueKey('lead-client'), crossAxisAlignment: CrossAxisAlignment.start, children: [
          leadAvatar('${l['fullName']}', size: 72),
          const SizedBox(width: 16),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Wrap(spacing: 6, runSpacing: 6, children: [
                pill('${stageNames[l['stage']] ?? l['stage']}', stageColor('${l['stage']}'), icon: stageIcon('${l['stage']}')),
                if (rating != null) pill(rating.$1, rating.$2),
                pill(kind, Ar.grey, dot: false),
                if (_q['quality'] != null)
                  InkWell(
                    onTap: _q['canClassify'] == true ? _classify : null,
                    borderRadius: BorderRadius.circular(20),
                    child: pill(tr(qualityNames['${_q['quality']}'] ?? '${_q['quality']}'), qualityColor('${_q['quality']}'), icon: Icons.verified_rounded),
                  ),
              ]),
              const SizedBox(height: 8),
              // one line always: a long number shrinks rather than pushing the stars under it
              Row(children: [
                Flexible(
                  child: FittedBox(
                    fit: BoxFit.scaleDown,
                    alignment: AlignmentDirectional.centerStart,
                    child: SelectableText(phone, style: TextStyle(fontSize: 16, fontWeight: FontWeight.w800, color: JphUi.text(isDark))),
                  ),
                ),
                const SizedBox(width: 10),
                // the client's stars (tap to give 1–5, tap the same again to clear)
                Row(key: const ValueKey('lead-stars'), mainAxisSize: MainAxisSize.min, children: [
                  for (var i = 1; i <= 5; i++)
                    InkWell(
                      onTap: can['act'] == true ? () => _stars(l, (l['stars'] ?? 0) == i ? 0 : i) : null,
                      child: Padding(
                        padding: const EdgeInsets.all(2),
                        child: Icon(i <= ((l['stars'] as num?) ?? 0) ? Icons.star_rounded : Icons.star_outline_rounded, size: 22, color: Ar.amber),
                      ),
                    ),
                ]),
              ]),
              const SizedBox(height: 2),
              Text([
                if (l['channel'] != null) '${lm(l['channel'])['name']}',
                '${lm(l['assignedTo'])['name'] ?? tr('مش متوزع')}',
                if (l['createdAt'] != null) 'اتضاف ${agoAr(l['createdAt'])}',
              ].join(' · '), style: TextStyle(fontSize: 12.5, color: JphUi.sub(isDark))),
            ]),
          ),
        ]),
        const SizedBox(height: 16),
        // ------------------------------------------------ C. the main actions, the full width
        Column(key: const ValueKey('lead-main-actions'), crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          if (can['act'] == true && l['stage'] != 'done_deal')
            _wideBtn(isDark, tr('إضافة إجراء'), Icons.add_task_rounded, () async => _after(await addLeadAction(context, isDark, l, _meta)), primary: true),
          Row(children: [
            Expanded(child: _wideBtn(isDark, tr('اتصال'), Icons.call_rounded, () => callPhone(phone, leadId: l['id']), color: Ar.green)),
            const SizedBox(width: 8),
            Expanded(child: _wideBtn(isDark, tr('واتساب'), Icons.chat_rounded, () => whatsAppWithTemplate(context, isDark, l, onReplyHere: _openReply), color: const Color(0xFF1FA855))),
          ]),
          if (can['act'] == true && const ['meeting', 'reschedule'].contains(l['stage']))
            _wideBtn(isDark, tr('تسجيل الحضور'), Icons.where_to_vote_rounded, () async => _after(await leadCheckIn(context, isDark, l)), color: Ar.green),
        ]),
        // ------------------------------------------------ D. the temperature, the full width
        if (can['act'] == true || can['edit'] == true) ...[
          sectionLabel(tr('تقييم العميل'), isDark),
          Row(key: const ValueKey('lead-temperature'), children: [
            for (final (i, r) in [('hot', tr('ساخن 🔥'), Ar.red), ('warm', tr('دافي'), Ar.amber), ('cold', tr('بارد'), Ar.info)].indexed) ...[
              if (i > 0) const SizedBox(width: 8),
              Expanded(child: _tempBtn(isDark, r.$2, r.$3, l['rating'] == r.$1, () async {
                final on = l['rating'] != r.$1;
                final res = await lpost('/leads/${l['id']}', {'rating': on ? r.$1 : null}, method: 'patch', ok: tr('اتحفظ ✅'));
                if (mounted) JphUi.toast(context, res);
                _after(res['success'] == true);
              })),
            ],
          ]),
        ],
        // ------------------------------------------------ E. the follow-up: comments (the newest; «المزيد» for the rest), WhatsApp, …
        sectionLabel(tr('المتابعة'), isDark),
        SingleChildScrollView(
          key: const ValueKey('lead-activity'),
          scrollDirection: Axis.horizontal,
          child: Row(children: [
            for (final t in tabs)
              Padding(
                key: _tabKeys.putIfAbsent(t.$1, GlobalKey.new),
                padding: const EdgeInsetsDirectional.only(end: 6),
                child: ChoiceChip(
                  selected: _tab == t.$1,
                  avatar: Icon(t.$3, size: 18),
                  label: Text(t.$2, style: const TextStyle(fontWeight: FontWeight.w800)),
                  onSelected: (_) => setState(() => _tab = t.$1),
                ),
              ),
          ]),
        ),
        const SizedBox(height: 10),
        // 2026-12-08 (owner): a swipe anywhere on the follow-up moves to the next / previous part (Arabic: to the right = next)
        Builder(builder: (bc) => GestureDetector(
          key: const ValueKey('lead-activity-swipe'),
          behavior: HitTestBehavior.translucent,
          // the direction where the follow-up is drawn (the page may be Arabic inside an English app)
          onHorizontalDragEnd: (e) => _swipeTab(bc, tabs.map((t) => t.$1).toList(), e.primaryVelocity ?? 0),
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        if (_tab == 'comments') ...[
          ..._comments(isDark, _allComments ? actions : actions.take(1).toList()),
          if (actions.length > 1)
            Align(
              alignment: AlignmentDirectional.centerStart,
              child: TextButton.icon(
                key: const ValueKey('lead-comments-more'),
                onPressed: () => setState(() => _allComments = !_allComments),
                icon: Icon(_allComments ? Icons.expand_less_rounded : Icons.expand_more_rounded),
                label: Text(_allComments ? tr('أقل') : '${tr('المزيد')} (${actions.length - 1})'),
              ),
            ),
        ],
        if (_tab == 'whatsapp') LeadWhatsApp(key: ValueKey('wa-${l['id']}-$_waTick'), isDark: isDark, lead: l, onSent: () => setState(() => _waTick++)),
        if (_tab == 'units') ..._units(isDark, ll(d['units'])),
        if (_tab == 'log') ..._log(isDark, ll(d['logs'])),
        if (const ['request', 'files', 'checkins'].contains(_tab))
          LeadExtra(key: ValueKey('$_tab-${l['id']}-${l['lastActionAt']}'), isDark: isDark, lead: l, meta: _meta, canWork: can['act'] == true, part: _tab),
          ]),
        )),
        // ------------------------------------------------ F. the other actions: three a row, then «استمارة تعارف»
        const SizedBox(height: 16),
        Column(key: const ValueKey('lead-more-actions'), crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          for (var i = 0; i < more.length; i += 3)
            Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: IntrinsicHeight(
                child: Row(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                  for (final (j, b) in more.skip(i).take(3).indexed) ...[
                    if (j > 0) const SizedBox(width: 8),
                    // the width follows the label: a longer label gets a wider button
                    Expanded(flex: b.$1.characters.length + 6, child: _gridBtn(isDark, b.$1, b.$2, b.$3, color: b.$4)),
                  ],
                ]),
              ),
            ),
          // a marketing company reads the lead only; the form is every employee's (as in «استمارات»)
          if (!AppNav.partner)
            _wideBtn(isDark, tr('استمارة تعارف'), Icons.person_search_rounded,
                () => Navigator.of(context).push(MaterialPageRoute(builder: (_) => ClientIntroPage(clientName: '${l['fullName'] ?? ''}', phone: phone)))),
        ]),
        // ------------------------------------------------ G. the next follow-up
        if (l['pending'] == true || l['overdue'] == true) ...[
          const SizedBox(height: 6),
          Container(
            key: const ValueKey('lead-next'),
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(color: Ar.red.withOpacity(0.10), borderRadius: BorderRadius.circular(14)),
            child: Text(l['pending'] == true ? tr('الليد اتوزع ولسه محدش عمل عليه أكشن') : 'معاد المتابعة عدّى: ${followUpWhen(next)}',
                style: const TextStyle(color: Ar.red, fontWeight: FontWeight.w800)),
          ),
        ] else if (next != null && open) ...[
          sectionLabel(tr('المتابعة الجاية'), isDark),
          Container(
            key: const ValueKey('lead-next'),
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(color: Ar.accent.withOpacity(0.10), borderRadius: BorderRadius.circular(14)),
            child: Row(children: [
              Icon(Icons.event_rounded, color: Ar.accent.shade700, size: 20),
              const SizedBox(width: 8),
              Expanded(child: Text(followUpWhen(next), style: TextStyle(fontWeight: FontWeight.w800, color: Ar.accent.shade700))),
            ]),
          ),
        ],
        // ------------------------------------------------ H. the lead's data (رقم الليد first), at the bottom
        sectionLabel(tr('البيانات'), isDark),
        LeadSourceCard(isDark: isDark, lead: l, whatsapp: lm(d['whatsapp'])),
        KeyedSubtree(key: const ValueKey('lead-data'), child: _info(isDark, l, d)),
      ]);
    });
  }

  /// a full-width button of the lead's page (the main actions, «استمارة تعارف»)
  Widget _wideBtn(bool isDark, String label, IconData icon, VoidCallback? onTap, {bool primary = false, Color? color}) => Padding(
        padding: const EdgeInsets.only(bottom: 8),
        child: SizedBox(
          height: 48,
          child: primary
              ? ElevatedButton.icon(
                  onPressed: onTap,
                  icon: Icon(icon, size: 20),
                  label: Text(label, style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w800)),
                  style: ElevatedButton.styleFrom(backgroundColor: color ?? Ar.accent.shade700, foregroundColor: Colors.white, elevation: 3,
                      shadowColor: (color ?? Ar.accent).withOpacity(0.4), shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12))),
                )
              : OutlinedButton.icon(
                  onPressed: onTap,
                  icon: Icon(icon, size: 20, color: color ?? JphUi.text(isDark)),
                  label: Text(label, style: TextStyle(fontSize: 14.5, fontWeight: FontWeight.w800, color: color ?? JphUi.text(isDark))),
                  style: OutlinedButton.styleFrom(
                      side: BorderSide(color: (color ?? (isDark ? Colors.white24 : const Color(0xFFDAD8D4))).withOpacity(color == null ? 1 : 0.6)),
                      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12))),
                ),
        ),
      );

  /// one of the other actions, three a row: the icon over its label (two lines at most, so a long label never cuts)
  Widget _gridBtn(bool isDark, String label, IconData icon, VoidCallback onTap, {Color? color}) => OutlinedButton(
        onPressed: onTap,
        style: OutlinedButton.styleFrom(
          padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 10),
          minimumSize: const Size(0, 60),
          side: BorderSide(color: isDark ? Colors.white24 : const Color(0xFFDAD8D4)),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
        ),
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          Icon(icon, size: 20, color: color ?? JphUi.text(isDark)),
          const SizedBox(height: 4),
          Text(label, maxLines: 2, textAlign: TextAlign.center, overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w700, height: 1.2, color: color ?? JphUi.text(isDark))),
        ]),
      );

  /// ساخن / دافي / بارد: a third of the width each; the chosen one is filled with its colour, tapping it again clears it
  Widget _tempBtn(bool isDark, String label, Color color, bool on, VoidCallback onTap) => Material(
        color: on ? color.withOpacity(0.22) : Colors.transparent,
        shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(12), side: BorderSide(color: on ? color : (isDark ? Colors.white24 : const Color(0xFFDAD8D4)), width: on ? 1.6 : 1)),
        child: InkWell(
          borderRadius: BorderRadius.circular(12),
          onTap: onTap,
          child: SizedBox(
            height: 44,
            child: Center(
              child: Row(mainAxisSize: MainAxisSize.min, children: [
                if (on) ...[Icon(Icons.check_rounded, size: 18, color: color), const SizedBox(width: 4)],
                Flexible(
                  child: Text(label, maxLines: 1, overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontWeight: FontWeight.w800, color: on ? color : JphUi.text(isDark))),
                ),
              ]),
            ),
          ),
        ),
      );

  Widget _info(bool isDark, Map<String, dynamic> l, Map<String, dynamic> d) {
    Widget kv(String k, String v) => Padding(
          padding: const EdgeInsets.symmetric(vertical: 4),
          child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(k, style: TextStyle(color: JphUi.sub(isDark))),
            const SizedBox(width: 12),
            Expanded(child: Text(v, textAlign: TextAlign.end, style: TextStyle(fontWeight: FontWeight.w700, color: JphUi.text(isDark)))),
          ]),
        );
    final refs = ll(d['referrals']);
    final extra = (l['extraPhones'] as List?)?.join(' — ') ?? '';
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: JphUi.box(isDark),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        kv(tr('رقم الليد'), '#${l['refNo']}'),
        kv(tr('المشروع'), '${leadPlace(l) ?? (l['projectPending'] == true ? tr('هيتحدد بعد المكالمة') : '—')}'),
        kv(tr('مندوب المبيعات'), '${lm(l['assignedTo'])['name'] ?? 'لسه مش متوزع'}'),
        if (l['channel'] != null) kv(tr('القناة'), '${lm(l['channel'])['name']}'),
        if (l['campaign'] != null) kv(tr('الحملة'), '${lm(l['campaign'])['name']}'),
        kv(tr('النوع'), l['kind'] == 'cold' ? tr('مكالمات باردة') : tr('جديد')),
        if (extra.isNotEmpty) kv(tr('أرقام تانية'), extra),
        if ('${l['email'] ?? ''}'.isNotEmpty) kv(tr('الإيميل'), '${l['email']}'),
        if (l['budget'] != null) kv(tr('الميزانية'), JphUi.money(l['budget'])),
        if (l['cancelReason'] != null) kv(tr('سبب الإلغاء'), '${lm(l['cancelReason'])['name']}'),
        if (l['duplicateOf'] != null)
          kv(tr('مكرر'), [
            'نفس رقم ${lm(l['duplicateOf'])['name']}',
            // only the management gets the original's salesman (the lead is now with two salesmen)
            if (lm(l['duplicateOf']).containsKey('owner')) 'الأصلي مع ${lm(l['duplicateOf'])['owner'] ?? 'مش متوزع'}',
          ].join(' — ')),
        if ((l['noAnswerCount'] ?? 0) > 0) kv(tr('مردّش'), '${l['noAnswerCount']} مرة'),
        if (refs.isNotEmpty) kv(tr('متشارك مع'), refs.map((r) => '${r['name']}').join(tr('، '))),
        if ('${l['notes'] ?? ''}'.isNotEmpty) kv(tr('ملاحظات'), '${l['notes']}'),
        kv(tr('اتضاف'), '${whenAr(l['createdAt'])}${l['createdByName'] == null ? '' : ' — ${l['createdByName']}'}'),
      ]),
    );
  }

  List<Widget> _comments(bool isDark, List<Map<String, dynamic>> actions) {
    if (actions.isEmpty) {
      return [Padding(padding: const EdgeInsets.all(24), child: Text(tr('لسه مفيش أكشن على العميل ده'), textAlign: TextAlign.center, style: TextStyle(color: JphUi.sub(isDark))))];
    }
    return [
      for (final x in actions)
        Container(
          margin: const EdgeInsets.only(bottom: 10),
          padding: const EdgeInsets.all(14),
          decoration: JphUi.box(isDark),
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            Row(children: [
              Icon(x['auto'] == true ? Icons.smart_toy_rounded : Icons.person_rounded, size: 18, color: JphUi.sub(isDark)),
              const SizedBox(width: 6),
              Expanded(child: Text('${x['byName']}', style: TextStyle(fontWeight: FontWeight.w800, color: JphUi.text(isDark)))),
              Text(agoAr(x['at']), style: TextStyle(fontSize: 12, color: JphUi.sub(isDark))),
            ]),
            const SizedBox(height: 6),
            Wrap(spacing: 6, runSpacing: 6, children: [
              if (x['stage'] != null) stageChip('${x['stage']}'),
              if (x['answered'] != null)
                JphUi.chip(x['answered'] == true ? 'ردّ${(x['callSeconds'] ?? 0) > 0 ? ' — ${(x['callSeconds'] as num) ~/ 60}:${two((x['callSeconds'] as num).toInt() % 60)}' : ''}' : tr('مردّش'),
                    x['answered'] == true ? Ar.green : Ar.grey),
              if ('${x['meetingKind'] ?? ''}'.isNotEmpty) JphUi.chip('${x['meetingKind']}', Ar.accent),
              if ('${x['meetingPlace'] ?? ''}'.isNotEmpty) JphUi.chip('📍 ${x['meetingPlace']}', Ar.info),
              if (x['cancelReason'] != null) JphUi.chip('${x['cancelReason']}', Ar.red),
            ]),
            const SizedBox(height: 8),
            Text('${x['comment']}', style: TextStyle(fontSize: 15, color: JphUi.text(isDark))),
            if (x['nextAt'] != null) ...[
              const SizedBox(height: 6),
              Text('المتابعة الجاية: ${whenAr(x['nextAt'])}', style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w700, color: Ar.accent.shade700)),
            ],
            Text(whenAr(x['at']), style: TextStyle(fontSize: 12, color: JphUi.sub(isDark))),
            for (final rp in ll(x['replies']))
              Container(
                margin: const EdgeInsets.only(top: 8),
                padding: const EdgeInsets.all(10),
                decoration: BoxDecoration(color: JphUi.primary(isDark).withOpacity(0.08), borderRadius: BorderRadius.circular(12)),
                child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                  Text('${rp['byName']} — ${agoAr(rp['at'])}', style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w800, color: JphUi.sub(isDark))),
                  const SizedBox(height: 3),
                  Text('${rp['comment']}', style: TextStyle(color: JphUi.text(isDark))),
                ]),
              ),
            if (!AppNav.partner) Align(   // a marketing company reads the comments, never answers
              alignment: AlignmentDirectional.centerEnd,
              child: TextButton.icon(onPressed: () => _reply(isDark, x), icon: const Icon(Icons.reply_rounded, size: 18), label: Text(tr('رد'))),
            ),
          ]),
        ),
    ];
  }

  List<Widget> _units(bool isDark, List<Map<String, dynamic>> units) {
    if (units.isEmpty) {
      return [Padding(padding: const EdgeInsets.all(24), child: Text(tr('مفيش حجوزات من العميل ده'), textAlign: TextAlign.center, style: TextStyle(color: JphUi.sub(isDark))))];
    }
    return [
      for (final u in units)
        Container(
          margin: const EdgeInsets.only(bottom: 10),
          padding: const EdgeInsets.all(14),
          decoration: JphUi.box(isDark),
          child: Row(children: [
            JphUi.iconTile(isDark, Icons.home_work_rounded, const Color(0xFF3FC1C9)),
            const SizedBox(width: 12),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text('${u['projectName']} — وحدة ${u['unitNo']}', style: TextStyle(fontWeight: FontWeight.w900, color: JphUi.text(isDark))),
                Text('${JphUi.money(u['price'])} — عربون ${JphUi.money(u['deposit'])}', style: TextStyle(color: JphUi.sub(isDark))),
              ]),
            ),
            JphUi.chip('${u['statusAr']}', u['status'] == 'contracted' || u['status'] == 'completed' ? Ar.green : u['status'] == 'cancelled' ? Ar.red : Ar.amber),
          ]),
        ),
    ];
  }

  List<Widget> _log(bool isDark, List<Map<String, dynamic>> logs) {
    String text(Map<String, dynamic> g) {
      final x = lm(g['data']);
      return switch ('${g['kind']}') {
        'create' => tr('ضاف الليد'),
        'import' => tr('ضاف الليد من ملف إكسيل'),
        'assign' => x['from'] == null
            ? 'وزّعه على ${x['toName'] ?? ''}${x['mode'] == 'duplicate' ? ' (عميله القديم)' : x['turn'] == true ? ' (بالدور)' : ''}'
            : 'نقله من ${x['fromName'] ?? ''} لـ ${x['toName'] ?? ''}${x['mode'] == 'cold' ? ' — كولد كول' : x['mode'] == 'fresh' ? ' — فريش' : ''}',
        'edit' => tr('عدّل البيانات'),
        'view' => tr('فتح صفحة العميل'),
        'duplicate' => switch (x['resolved']) {
            'keep_old' => 'اتنجز المكرر: فضل عند ${x['toName'] ?? 'القديم'} (اتضم له ليد #${x['repeatRef'] ?? ''})',
            'move_with_history' => 'اتنجز المكرر: اترحل لـ ${x['toName'] ?? 'الجديد'} بالسجل بتاعه',
            'move_fresh' => 'اتنجز المكرر: فضل مع ${x['toName'] ?? 'الجديد'} واتشال الأصلي (ليد #${x['originalRef'] ?? ''})',
            _ => 'الرقم ده موجود قبل كده (ليد #${x['ofRef'] ?? ''})',
          },
        'referral' => 'شاركه مع ${x['toName'] ?? ''}',
        _ => '${g['kind']}',
      };
    }

    return [
      for (final g in logs)
        Padding(
          padding: const EdgeInsets.only(bottom: 6),
          child: Row(children: [
            Icon(g['kind'] == 'view' ? Icons.visibility_rounded : g['kind'] == 'assign' ? Icons.switch_account_rounded : Icons.history_rounded,
                size: 18, color: JphUi.sub(isDark)),
            const SizedBox(width: 8),
            Expanded(child: Text('${g['byName']}: ${text(g)}', style: TextStyle(color: JphUi.text(isDark)))),
            Text(whenAr(g['at'], withDay: false), style: TextStyle(fontSize: 12, color: JphUi.sub(isDark))),
          ]),
        ),
    ];
  }

  Future<void> _reply(bool isDark, Map<String, dynamic> x) async {
    final c = TextEditingController();
    final ok = await leadForm(context, isDark, tr('رد على التعليق'), (set) => [
          Text('${x['comment']}', style: TextStyle(color: JphUi.sub(isDark))),
          JphUi.input(isDark: isDark, label: tr('الرد'), controller: c, icon: Icons.reply_rounded, big: false),
        ], () async {
      if (c.text.trim().isEmpty) return false;
      final r = await lpost('/leads/actions/${x['id']}/reply', {'comment': c.text.trim()}, ok: tr('اتبعت ✅'));
      if (mounted) JphUi.toast(context, r);
      return r['success'] == true;
    }, saveLabel: tr('ابعت'), saveIcon: Icons.send_rounded);
    await _after(ok);
  }

  Future<bool> _refer(bool isDark, Map<String, dynamic> l) async {
    final people = ll(_meta['assignees']).isNotEmpty ? ll(_meta['assignees']) : ll((await lget('/tasks'))['people']);
    if (!mounted) return false;
    final to = await pickPeople(context, isDark, tr('شارك العميل مع'), people.where((p) => p['id'] != lm(l['assignedTo'])['id']).toList());
    if (to == null || to.isEmpty) return false;
    final r = await lpost('/leads/${l['id']}/referral', {'to': to}, ok: tr('اتشارك ✅'));
    if (mounted) JphUi.toast(context, r);
    return r['success'] == true;
  }

  Future<void> _reserve(bool isDark, Map<String, dynamic> l) async {
    final r = await lget('/exclusive/projects', {'kind': 'all'});
    if (!mounted) return;
    if (r['success'] != true) {
      JphUi.toast(context, r);
      return;
    }
    await newUnit(context, isDark, ll(r['projects']), lead: l, then: () => _after(true));
  }
}

// ==================================================================== the sheets (used by the list too)

/// «إضافة أكشن»: the stage, answered or not, the next follow-up, the comment (+ the meeting / the cancel reason)
Future<bool> addLeadAction(BuildContext context, bool isDark, Map<String, dynamic> lead, Map<String, dynamic> meta) async {
  final stages = ll(meta['stages']).where((s) => s['action'] == true).toList();
  final reasons = ll(meta['cancelReasons']);
  String? stage;
  bool answered = true;
  DateTime? next;
  String? reason;
  final comment = TextEditingController(), place = TextEditingController(), mins = TextEditingController();
  String meetingKind = tr('معاينة');
  return leadForm(context, isDark, 'أكشن — ${lead['fullName']}', (set) {
    final cur = stages.where((s) => s['key'] == stage).firstOrNull;
    final lost = cur?['kind'] == 'lost';
    final noDate = lost || cur?['needsDate'] == false;
    final meeting = stage == 'meeting' || stage == 'reschedule';
    return [
      // 2026-12-11 (owner): the stages as glass squares in each one's colour, split by the width (4 a row on the phone)
      GlassTileGrid(isDark: isDark, minCols: 4, maxCols: 7, minTile: 92, items: [
        for (final s in stages)
          GlassTileItem('${s['name']}', stageIcon('${s['key']}'), stageColor('${s['key']}'), selected: stage == s['key'], onTap: () => set(() {
            stage = '${s['key']}';
            if (stage == 'no_answer') answered = false;
            if (stage != 'no_answer' && answered == false) answered = true;
          })),
      ]),
      SwitchListTile(
        value: answered,
        onChanged: (v) => set(() => answered = v),
        title: Text(answered ? tr('ردّ') : tr('مردّش'), style: const TextStyle(fontWeight: FontWeight.w800)),
        secondary: Icon(answered ? Icons.call_rounded : Icons.phone_missed_rounded, color: answered ? Ar.green : Ar.grey),
      ),
      if (answered) JphUi.input(isDark: isDark, label: tr('مدة المكالمة بالدقايق (اختياري)'), controller: mins, number: true, icon: Icons.timer_rounded, big: false),
      if (meeting) ...[
        Wrap(spacing: 6, children: [
          for (final k in [tr('معاينة'), tr('في المكتب'), tr('أونلاين'), tr('عند العميل')])
            ChoiceChip(selected: meetingKind == k, label: Text(k), onSelected: (_) => set(() => meetingKind = k)),
        ]),
        JphUi.input(isDark: isDark, label: tr('مكان الميتنج'), controller: place, icon: Icons.place_rounded, big: false),
      ],
      if (lost) refPicker(context, isDark, tr('سبب الإلغاء'), Icons.cancel_rounded, reasons, reason, (v) => set(() => reason = v), allowNone: false),
      if (!noDate) WhenField(isDark: isDark, value: next, onPick: (v) => set(() => next = v), label: meeting ? tr('معاد الميتنج') : tr('معاد المتابعة الجاية')),
      JphUi.input(isDark: isDark, label: answered ? tr('التعليق') : tr('التعليق (اختياري)'), controller: comment, icon: Icons.notes_rounded, big: false),
    ];
  }, () async {
    String? err;
    if (stage == null) err = tr('اختار المرحلة');
    else if (answered && comment.text.trim().isEmpty) err = tr('اكتب التعليق');   // «مردّش»: optional
    else if (stageInfo(stage)?['kind'] == 'lost' && reason == null) err = tr('اختار سبب الإلغاء');
    else if (stageInfo(stage)?['kind'] != 'lost' && stageInfo(stage)?['needsDate'] != false && next == null) err = tr('حدد المعاد الجاي');
    if (err != null) {
      JphUi.toast(context, {'success': false, 'message': err});
      return false;
    }
    final m = num.tryParse(mins.text.trim());
    final r = await lpost('/leads/${lead['id']}/actions', {
      'stage': stage, 'answered': answered, 'comment': comment.text.trim(),
      if (next != null && stageInfo(stage)?['kind'] != 'lost' && stageInfo(stage)?['needsDate'] != false) 'nextAt': isoUtc(next!),
      if (answered && m != null && m > 0) 'callSeconds': (m * 60).round(),
      if (stage == 'meeting' || stage == 'reschedule') ...{'meetingKind': meetingKind, 'meetingPlace': place.text.trim()},
      if (stageInfo(stage)?['kind'] == 'lost') 'cancelReasonId': reason,
    }, ok: tr('اتسجل الأكشن ✅'));
    if (context.mounted) JphUi.toast(context, r);
    return r['success'] == true;
  }, saveLabel: tr('سجّل الأكشن'));
}

/// إضافة ليد / تعديل ليد. [can] (from the lead): who may change the number / the source.
Future<bool> editLead(BuildContext context, bool isDark, Map<String, dynamic> meta, {Map<String, dynamic>? lead, Map<String, dynamic>? can}) async {
  final isNew = lead == null;
  final mcan = lm(meta['can']);
  final name = TextEditingController(text: '${lead?['fullName'] ?? ''}'), phone = TextEditingController(text: '${lead?['phone'] ?? ''}'),
      phone2 = TextEditingController(text: ((lead?['extraPhones'] as List?) ?? const []).join(tr('، '))),
      email = TextEditingController(text: '${lead?['email'] ?? ''}'),
      budget = TextEditingController(text: lead?['budget'] == null ? '' : '${lead!['budget']}'),
      notes = TextEditingController(text: '${lead?['notes'] ?? ''}');
  String kind = '${lead?['kind'] ?? 'fresh'}';
  String? project = lm(lead?['project'])['id']?.toString(), channel = lm(lead?['channel'])['id']?.toString(),
      campaign = lm(lead?['campaign'])['id']?.toString();
  // «هيتحدد بعد المكالمة» on top of the projects: the lead comes in without a project, set later from the lead
  const later = 'later';
  final projects = [{'id': later, 'name': tr('هيتحدد بعد المكالمة')}, ...ll(meta['projects'])];
  // 134: or one listed property (إعادة بيع / إيجار) instead of a project
  final listings = ll(meta['listings']);
  String? listing = lm(lead?['listing'])['id']?.toString();
  // an existing lead shows «هيتحدد بعد المكالمة» only when it was saved that way (108); a lead with no project for another
  // reason (a form, a marketing company, an older record) shows nothing picked and keeps its project unless one is chosen
  if (!isNew && project == null && lead['projectPending'] == true) project = later;
  if (project == null && listing == null && projects.length == 2 && listings.isEmpty) project = '${projects.last['id']}';
  String placeLabel() {
    if (listing != null) {
      final x = listings.where((x) => '${x['id']}' == listing).firstOrNull ?? lm(lead?['listing']);
      return '${x['kind'] == 'rental' ? tr('إيجار') : tr('إعادة بيع')}: ${x['name'] ?? ''}';
    }
    final p = projects.where((x) => '${x['id']}' == project).firstOrNull;
    return p == null ? tr('اختار') : '${p['name']}';
  }
  List<String> assignees = [];
  final people = ll(meta['assignees']);
  final source = isNew || can?['editSource'] == true;
  final phoneOk = isNew || can?['editPhone'] == true;
  return leadForm(context, isDark, isNew ? tr('إنشاء عميل محتمل') : 'تعديل ${lead['fullName']}', (set) {
    // الحملة: every campaign (with its marketing company); picking one fills its channel (and its project when none is chosen)
    final camps = [
      for (final c in ll(meta['campaigns']))
        {...c, 'name': c['company'] == null ? '${c['name']}' : '${c['name']} · ${c['company']}'},
    ];
    return [
      JphUi.input(isDark: isDark, label: tr('اسم العميل'), controller: name, icon: Icons.person_rounded),
      if (phoneOk) JphUi.input(isDark: isDark, label: tr('الموبايل'), controller: phone, icon: Icons.phone_rounded, number: true),
      JphUi.input(isDark: isDark, label: tr('أرقام تانية (افصل بينهم بـ ،)'), controller: phone2, icon: Icons.phone_forwarded_rounded, big: false),
      JphUi.picker(
        isDark: isDark, icon: listing == null ? Icons.apartment_rounded : Icons.home_work_rounded, iconColor: Ar.accent,
        label: tr('المشروع'), value: placeLabel(),
        onTap: () async {
          final v = await pickLeadPlace(context, isDark, ll(meta['projects']), listings, project: project, listing: listing);
          if (v == null) return;
          set(() {
            if (v.$1 == 'listing') {
              listing = v.$2;
            } else {
              listing = null;
              project = v.$2;
            }
          });
        },
      ),
      if (source) ...[
        refPicker(context, isDark, tr('الحملة'), Icons.ads_click_rounded, camps, campaign, (v) => set(() {
              campaign = v;
              final c = camps.where((x) => '${x['id']}' == v).firstOrNull;
              if (c != null) {
                final chs = [for (final x in (c['channelIds'] as List? ?? [if (c['channelId'] != null) c['channelId']])) '$x'];
                // one channel: it is the lead's; more: the one picked stays if it is one of them, else the first
                if (chs.isNotEmpty && (channel == null || !chs.contains(channel))) channel = chs.first;
                if (project == null && listing == null && c['projectId'] != null) project = '${c['projectId']}';
              }
            })),
        refPicker(context, isDark, tr('القناة'), Icons.campaign_rounded, ll(meta['channels']), channel, (v) => set(() {
              channel = v;
              // a campaign of another channel no longer fits
              final c = camps.where((x) => '${x['id']}' == campaign).firstOrNull;
              final chs = [for (final x in (c?['channelIds'] as List? ?? [if (c?['channelId'] != null) c!['channelId']])) '$x'];
              if (c != null && chs.isNotEmpty && !chs.contains(v)) campaign = null;
            })),
      ],
      SegmentedButton<String>(
        segments: [ButtonSegment(value: 'fresh', label: Text(tr('جديد'))), ButtonSegment(value: 'cold', label: Text(tr('مكالمات باردة')))],
        selected: {kind},
        onSelectionChanged: (s) => set(() => kind = s.first),
      ),
      JphUi.input(isDark: isDark, label: tr('الميزانية (اختياري)'), controller: budget, number: true, suffix: tr('جنيه'), icon: Icons.payments_rounded, big: false),
      JphUi.input(isDark: isDark, label: tr('الإيميل (اختياري)'), controller: email, icon: Icons.email_rounded, big: false),
      JphUi.input(isDark: isDark, label: tr('ملاحظات'), controller: notes, icon: Icons.notes_rounded, big: false),
      if (isNew && people.isNotEmpty)
        JphUi.picker(
          isDark: isDark, icon: Icons.groups_rounded, iconColor: Ar.accent, label: tr('مندوب المبيعات'),
          value: assignees.isEmpty
              ? (mcan['distribute'] == true ? tr('من غير (يفضل مش متوزع)') : tr('ليا أنا'))
              : assignees.length == 1
                  ? '${people.firstWhere((p) => p['id'] == assignees.first, orElse: () => const {'name': ''})['name']}'
                  : '${assignees.length} سيلز بالدور',
          onTap: () async {
            final v = await pickPeople(context, isDark, tr('مندوب المبيعات'), people, selected: assignees);
            if (v != null) set(() => assignees = v);
          },
        ),
    ];
  }, () async {
    if (name.text.trim().length < 2 || (phoneOk && phone.text.trim().length < 7) || (isNew && project == null && listing == null)) {
      JphUi.toast(context, {'success': false, 'message': project == null && listing == null ? tr('اختار المشروع') : tr('اكتب الاسم والموبايل')});
      return false;
    }
    final extra = phone2.text.split(RegExp(r'[،,\n]')).map((x) => x.trim()).where((x) => x.length >= 7).toList();
    final b = <String, dynamic>{
      'fullName': name.text.trim(), 'extraPhones': extra, 'email': email.text.trim(), 'kind': kind, 'notes': notes.text.trim(),
      'budget': num.tryParse(budget.text.replaceAll(',', '')),
      if (listing != null) 'listingId': listing,
      if (listing == null && project != null) 'projectId': project == later ? null : project,
      if (listing == null && project == later) 'projectLater': true,
      if (phoneOk) 'phone': phone.text.trim(),
      if (source) ...{'channelId': channel, 'campaignId': campaign},
      if (isNew) 'assignees': assignees,
    };
    var r = isNew ? await lpost('/leads', b, ok: tr('اتضاف الليد ✅')) : await lpost('/leads/${lead['id']}', b, ok: tr('اتحفظ ✅'), method: 'patch');
    // the number is already a lead: «إضافة» or «إلغاء»
    if (isNew && isDuplicateRefusal(r) && context.mounted) {
      if (!await confirmDuplicate(context, '${r['message']}')) return false;
      r = await lpost('/leads', {...b, 'confirmDuplicate': true}, ok: tr('اتضاف كليد مكرر ✅'));
    }
    if (context.mounted) {
      JphUi.toast(context, r['duplicate'] == true && b['confirmDuplicate'] != true && r['message'] == null
          ? {...r, 'message': tr('اتضاف — الرقم ده موجود قبل كده فراح لنفس السيلز')} : r);
    }
    return r['success'] == true;
  }, saveLabel: isNew ? tr('إضافة') : tr('حفظ'));
}

/// توزيع / إعادة توزيع: to one or more salesmen (in turn), as fresh / cold / the same stage
Future<bool> assignLeads(BuildContext context, bool isDark, Map<String, dynamic> meta, List<Object?> ids) async {
  final people = ll(meta['assignees']);
  List<String> to = [];
  String mode = 'fresh';
  return leadForm(context, isDark, ids.length == 1 ? tr('توزيع العميل') : 'توزيع ${ids.length} ليد', (set) => [
        JphUi.picker(
          isDark: isDark, icon: Icons.groups_rounded, iconColor: Ar.accent, label: tr('على مين'),
          value: to.isEmpty ? tr('اختار السيلز') : to.length == 1 ? '${people.firstWhere((p) => p['id'] == to.first, orElse: () => const {'name': ''})['name']}' : '${to.length} سيلز بالدور',
          onTap: () async {
            final v = await pickPeople(context, isDark, tr('وزّع على'), people, selected: to);
            if (v != null) set(() => to = v);
          },
        ),
        SegmentedButton<String>(
          segments: [
            ButtonSegment(value: 'fresh', label: Text(tr('جديد'))),
            ButtonSegment(value: 'cold', label: Text(tr('مكالمات باردة'))),
            ButtonSegment(value: 'same', label: Text(tr('نفس المرحلة'))),
          ],
          selected: {mode},
          onSelectionChanged: (s) => set(() => mode = s.first),
        ),
        Text(mode == 'same' ? tr('العميل بيروح بنفس مرحلته ومعاد متابعته') : tr('العميل بيبدأ من الأول عند السيلز الجديد (التعليقات القديمة بتفضل ظاهرة)'),
            style: TextStyle(fontSize: 12.5, color: JphUi.sub(isDark))),
      ], () async {
    if (to.isEmpty) {
      JphUi.toast(context, {'success': false, 'message': tr('اختار السيلز')});
      return false;
    }
    final r = await lpost('/leads/assign', {'ids': ids, 'to': to, 'mode': mode}, ok: tr('اتوزع ✅'));
    if (context.mounted) JphUi.toast(context, r);
    return r['success'] == true;
  }, saveLabel: tr('وزّع'), saveIcon: Icons.switch_account_rounded);
}

/// تعديل جماعي: the project / fresh-cold / the rating (and, for the distributor, the channel / campaign) of several leads
Future<bool> bulkEditLeads(BuildContext context, bool isDark, Map<String, dynamic> meta, List<Object?> ids) async {
  String? project, kind, rating, channel, campaign;
  final dist = lm(meta['can'])['distribute'] == true;
  return leadForm(context, isDark, 'تعديل ${ids.length} ليد', (set) => [
        Text(tr('اللي هتسيبه فاضي مش هيتغيّر'), style: TextStyle(color: JphUi.sub(isDark))),
        refPicker(context, isDark, tr('المشروع'), Icons.apartment_rounded, ll(meta['projects']), project, (v) => set(() => project = v)),
        refPicker(context, isDark, tr('النوع'), Icons.ac_unit_rounded, [{'id': 'fresh', 'name': tr('جديد')}, {'id': 'cold', 'name': tr('مكالمات باردة')}], kind,
            (v) => set(() => kind = v)),
        refPicker(context, isDark, tr('التقييم'), Icons.local_fire_department_rounded,
            [{'id': 'hot', 'name': tr('ساخن 🔥')}, {'id': 'warm', 'name': tr('دافي')}, {'id': 'cold', 'name': tr('بارد')}], rating, (v) => set(() => rating = v)),
        if (dist) ...[
          refPicker(context, isDark, tr('القناة'), Icons.campaign_rounded, ll(meta['channels']), channel, (v) => set(() => channel = v)),
          refPicker(context, isDark, tr('الحملة'), Icons.ads_click_rounded, ll(meta['campaigns']), campaign, (v) => set(() => campaign = v)),
        ],
      ], () async {
    final b = <String, dynamic>{
      'ids': ids, if (project != null) 'projectId': project, if (kind != null) 'kind': kind, if (rating != null) 'rating': rating,
      if (channel != null) 'channelId': channel, if (campaign != null) 'campaignId': campaign,
    };
    if (b.length == 1) {
      JphUi.toast(context, {'success': false, 'message': tr('اختار اللي عايز تغيّره')});
      return false;
    }
    final r = await lpost('/leads/bulk', b, ok: tr('اتعدّل ✅'));
    if (context.mounted) JphUi.toast(context, r);
    return r['success'] == true;
  }, saveLabel: tr('عدّل'));
}


/// open a lead the way the directory opens a person: a floating panel beside the list on the computer,
/// a tall bottom sheet with a grabber on the phone.
Future<void> openLead(BuildContext context, String id) {
  if (SideSheets.wide(context)) {
    return SideSheets.show<void>(context, width: 540, page: true, builder: (_) => LeadPage(leadId: id, sheet: true));
  }
  return showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    backgroundColor: Colors.transparent,
    builder: (_) => FractionallySizedBox(heightFactor: 0.94, child: LeadPage(leadId: id, sheet: true)),
  );
}

/// «المشروع» in the lead form (134): «هيتحدد بعد المكالمة» on top, then three buttons مشاريع / إعادة بيع / إيجار — a lead
/// is about a project or one listed property. On the computer a centred window over the form (not a half-width panel
/// beside it), on the phone a bottom sheet. Returns ('later' | 'project' | 'listing', id).
Future<(String, String)?> pickLeadPlace(BuildContext context, bool isDark, List<Map<String, dynamic>> projects,
    List<Map<String, dynamic>> listings, {String? project, String? listing}) {
  final cur = listings.where((x) => '${x['id']}' == listing).firstOrNull;
  var tab = listing == null ? 'projects' : (cur?['kind'] == 'rental' ? 'rental' : 'resale');
  final q = TextEditingController();
  Widget tile(String label, IconData icon, bool on, VoidCallback tap) => Padding(
        padding: const EdgeInsets.only(bottom: 8),
        child: Material(
          color: on ? Ar.accent.withValues(alpha: 0.18) : JphUi.sub(isDark).withValues(alpha: 0.08),
          borderRadius: BorderRadius.circular(14),
          child: InkWell(
            borderRadius: BorderRadius.circular(14),
            onTap: tap,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 14),
              child: Row(children: [
                Icon(icon, color: Ar.accent),
                const SizedBox(width: 10),
                Expanded(child: Text(label, style: TextStyle(fontWeight: FontWeight.w800, color: JphUi.text(isDark)))),
                if (on) Icon(Icons.check_circle_rounded, color: Ar.accent),
              ]),
            ),
          ),
        ),
      );
  Widget body(BuildContext ctx, StateSetter set) {
    final items = tab == 'projects' ? projects : listings.where((x) => x['kind'] == tab).toList();
    final s = q.text.trim();
    final shown = s.isEmpty ? items : items.where((x) => '${x['name']}'.contains(s)).toList();
    return Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Row(children: [
        Expanded(child: Text(tr('المشروع'), style: TextStyle(fontSize: 18, fontWeight: FontWeight.w900, color: JphUi.text(isDark)))),
        IconButton(onPressed: () => Navigator.pop(ctx), icon: Icon(Icons.close_rounded, color: JphUi.sub(isDark))),
      ]),
      const SizedBox(height: 8),
      tile(tr('هيتحدد بعد المكالمة'), Icons.schedule_rounded, listing == null && project == 'later', () => Navigator.pop(ctx, ('later', 'later'))),
      const SizedBox(height: 4),
      SegmentedButton<String>(
        segments: [
          ButtonSegment(value: 'projects', label: Text(tr('مشاريع')), icon: const Icon(Icons.apartment_rounded)),
          ButtonSegment(value: 'resale', label: Text(tr('إعادة بيع')), icon: const Icon(Icons.home_work_rounded)),
          ButtonSegment(value: 'rental', label: Text(tr('إيجار')), icon: const Icon(Icons.key_rounded)),
        ],
        selected: {tab},
        showSelectedIcon: false,
        onSelectionChanged: (v) => set(() => tab = v.first),
      ),
      const SizedBox(height: 10),
      AppSearchField(isDark: isDark, hint: tr('دوّر بالاسم'), controller: q, onChanged: (_) => set(() {})),
      const SizedBox(height: 10),
      Flexible(
        child: shown.isEmpty
            ? Padding(
                padding: const EdgeInsets.all(20),
                child: Text(tab == 'projects' ? tr('مفيش مشاريع') : tr('مفيش عقارات معروضة متاحة دلوقتي'),
                    textAlign: TextAlign.center, style: TextStyle(color: JphUi.sub(isDark))),
              )
            : ListView(shrinkWrap: true, children: [
                for (final x in shown)
                  tab == 'projects'
                      ? tile('${x['name']}', Icons.apartment_rounded, listing == null && project == '${x['id']}',
                          () => Navigator.pop(ctx, ('project', '${x['id']}')))
                      : tile('${x['name']}', tab == 'rental' ? Icons.key_rounded : Icons.home_work_rounded, listing == '${x['id']}',
                          () => Navigator.pop(ctx, ('listing', '${x['id']}'))),
              ]),
      ),
    ]);
  }

  Widget frame(BuildContext ctx, StateSetter set) => Container(
        constraints: BoxConstraints(maxHeight: MediaQuery.of(ctx).size.height * 0.85),
        padding: const EdgeInsets.all(16),
        decoration: Glass.sheet(isDark, r: 24),
        child: body(ctx, set),
      );
  if (SideSheets.wide(context)) {
    return showDialog<(String, String)>(
      context: context,
      builder: (ctx) => Directionality(
        textDirection: leadsDir,
        child: Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 640),
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: Material(type: MaterialType.transparency, child: StatefulBuilder(builder: frame)),
            ),
          ),
        ),
      ),
    );
  }
  return showModalBottomSheet<(String, String)>(
    context: context,
    isScrollControlled: true,
    backgroundColor: Colors.transparent,
    builder: (ctx) => Directionality(
      textDirection: leadsDir,
      child: Padding(padding: const EdgeInsets.all(12), child: StatefulBuilder(builder: frame)),
    ),
  );
}
