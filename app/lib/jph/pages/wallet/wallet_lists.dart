import 'package:flutter/material.dart' hide Text;
import 'package:provider/provider.dart';

import '../../services/app_controller.dart';
import '../../services/jph_bridge.dart';
import '../../widgets/glass_ui.dart';
import '../../widgets/jph_form_ui.dart';
import 'wallet_common.dart';
import 'wallet_details.dart';
import 'wallet_page.dart' show walletRepaymentCard;
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

const _filters = <(String, String)>[
  ('all', 'الكل'),
  ('owed_to_me', 'لي عند الآخرين'),
  ('i_owe', 'عليّ للآخرين'),
  ('awaiting_me', 'مستني ردّك'),
  ('pending', 'انتظار التأكيد'),
  ('overdue', 'متأخر'),
  ('settled', 'مسدد'),
  ('rejected', 'مرفوض'),
  ('cancelled', 'ملغي'),
  ('shared', 'مصاريف مشتركة'),
];

/// «سجل المعاملات»: my debts with filters (state, category, dates, a person) and search by name or description
class WalletTransactionsPage extends StatefulWidget {
  final String filter;
  final String? personId;
  final String? title;
  const WalletTransactionsPage({super.key, this.filter = 'all', this.personId, this.title});

  @override
  State<WalletTransactionsPage> createState() => _WalletTransactionsPageState();
}

class _WalletTransactionsPageState extends State<WalletTransactionsPage> {
  late String _filter = widget.filter;
  String? _category;
  DateTimeRange? _range;
  final _q = TextEditingController();
  final List<Map<String, dynamic>> _items = [];
  int? _next;
  bool _loading = true;
  String? _error;
  int _gen = 0;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load({bool more = false}) async {
    final gen = ++_gen;
    if (!more) setState(() => _loading = true);
    final r = await WalletApi.get('/wallet/transactions', {
      'filter': _filter,
      'category': _category,
      'personId': widget.personId,
      'q': _q.text.trim(),
      if (_range != null) 'from': wIsoDate(_range!.start),
      if (_range != null) 'to': wIsoDate(_range!.end),
      'limit': '50',
      'offset': more ? '${_next ?? 0}' : '0',
    });
    if (!mounted || gen != _gen) return;
    setState(() {
      _loading = false;
      if (r['success'] != true) {
        _error = '${r['message'] ?? 'مش قادر أحمّل المعاملات'}';
        return;
      }
      _error = null;
      if (!more) _items.clear();
      _items.addAll(wList(r['transactions']));
      _next = r['nextOffset'] is num ? (r['nextOffset'] as num).toInt() : null;
    });
  }

  Future<void> _open(Map<String, dynamic> t) async {
    await Navigator.of(context).push(MaterialPageRoute(builder: (_) => WalletDebtDetailsPage(id: wStr(t['id']))));
    if (mounted) _load();
  }

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    return WalletScaffold(
      title: widget.title ?? 'سجل المعاملات',
      child: Column(children: [
        SizedBox(
          height: 46,
          child: ListView(scrollDirection: Axis.horizontal, padding: const EdgeInsets.symmetric(horizontal: 12), children: [
            for (final f in _filters)
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 4),
                child: ChoiceChip(
                  selected: _filter == f.$1,
                  onSelected: (_) {
                    setState(() => _filter = f.$1);
                    _load();
                  },
                  label: Text(f.$2, style: TextStyle(fontWeight: FontWeight.w700, color: _filter == f.$1 ? Colors.white : JphUi.text(isDark))),
                  selectedColor: JphUi.primary(isDark),
                  showCheckmark: false,
                ),
              ),
          ]),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 6, 16, 0),
          child: Row(children: [
            Expanded(
              child: TextField(
                controller: _q,
                textInputAction: TextInputAction.search,
                onSubmitted: (_) => _load(),
                decoration: InputDecoration(
                  isDense: true,
                  prefixIcon: const Icon(Icons.search_rounded),
                  hintText: txs('دوّر باسم الموظف أو الوصف'),
                  suffixIcon: _q.text.isEmpty
                      ? null
                      : IconButton(onPressed: () {
                          _q.clear();
                          _load();
                        }, icon: const Icon(Icons.close_rounded)),
                ),
              ),
            ),
            IconButton(
              tooltip: txs('النوع'),
              onPressed: () async {
                final k = await JphUi.sheet<String>(context, isDark, 'النوع', [
                  ('', 'كل الأنواع', Icons.all_inclusive_rounded),
                  for (final e in walletCategories.entries) (e.key, e.value, walletCategoryIcons[e.key]),
                ], selected: _category ?? '');
                if (k == null || !mounted) return;
                setState(() => _category = k.isEmpty ? null : k);
                _load();
              },
              icon: Icon(Icons.category_rounded, color: _category == null ? JphUi.sub(isDark) : JphUi.primary(isDark)),
            ),
            IconButton(
              tooltip: txs('التاريخ'),
              onPressed: () async {
                final now = DateTime.now();
                final r = await JphUi.pickRange(context, isDark, _range?.start ?? DateTime(now.year, now.month, 1), _range?.end ?? now);
                if (!mounted) return;
                setState(() => _range = r);
                _load();
              },
              icon: Icon(Icons.date_range_rounded, color: _range == null ? JphUi.sub(isDark) : JphUi.primary(isDark)),
            ),
          ]),
        ),
        if (_category != null || _range != null)
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 4, 16, 0),
            child: Wrap(spacing: 6, children: [
              if (_category != null)
                InputChip(label: Text(walletCategories[_category] ?? ''), onDeleted: () {
                  setState(() => _category = null);
                  _load();
                }),
              if (_range != null)
                InputChip(label: Text('${wDate(wIsoDate(_range!.start))} ← ${wDate(wIsoDate(_range!.end))}'), onDeleted: () {
                  setState(() => _range = null);
                  _load();
                }),
            ]),
          ),
        Expanded(
          child: RefreshIndicator(
            onRefresh: _load,
            child: ListView(padding: const EdgeInsets.fromLTRB(16, 10, 16, 50), children: [
              if (_loading && _items.isEmpty) const Padding(padding: EdgeInsets.all(40), child: Center(child: CircularProgressIndicator())),
              if (!_loading && _error != null) JphUi.loadFailed(_error!, _load),
              if (!_loading && _error == null && _items.isEmpty) walletEmpty(isDark, 'مفيش معاملات بالشكل ده'),
              for (final t in _items) WalletTxTile(tx: t, isDark: isDark, onTap: () => _open(t)),
              if (_next != null)
                TextButton.icon(onPressed: () => _load(more: true), icon: const Icon(Icons.expand_more_rounded), label: const Text('اعرض أكتر')),
            ]),
          ),
        ),
      ]),
    );
  }
}

/// «لي عند الآخرين» / «عليّ للآخرين»: the people and the balance with each (active debts only)
class WalletPeoplePage extends StatefulWidget {
  final bool owedToMe;
  const WalletPeoplePage({super.key, required this.owedToMe});

  @override
  State<WalletPeoplePage> createState() => _WalletPeoplePageState();
}

class _WalletPeoplePageState extends State<WalletPeoplePage> {
  List<Map<String, dynamic>> _people = [];
  bool _loading = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final r = await WalletApi.get('/wallet/balances');
    if (!mounted) return;
    setState(() {
      _loading = false;
      _error = r['success'] == true ? null : '${r['message'] ?? 'مش قادر أحمّل الأرصدة'}';
      _people = wList(r['people']).where((p) => wNum(widget.owedToMe ? p['owedToMe'] : p['iOwe']) > 0).toList();
    });
  }

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    final key = widget.owedToMe ? 'owedToMe' : 'iOwe';
    final total = _people.fold<num>(0, (s, p) => s + wNum(p[key]));
    final color = widget.owedToMe ? Ar.green.shade600 : Ar.red.shade400;
    return WalletScaffold(
      title: widget.owedToMe ? 'لي عند الآخرين' : 'عليّ للآخرين',
      child: RefreshIndicator(
        onRefresh: _load,
        child: ListView(padding: const EdgeInsets.fromLTRB(16, 4, 16, 50), children: [
          if (_loading) const Padding(padding: EdgeInsets.all(40), child: Center(child: CircularProgressIndicator())),
          if (!_loading && _error != null) JphUi.loadFailed(_error!, _load),
          if (!_loading && _error == null) ...[
            JphUi.stat(isDark, widget.owedToMe ? 'إجمالي اللي ليك' : 'إجمالي اللي عليك', wMoney(total),
                widget.owedToMe ? Icons.call_received_rounded : Icons.call_made_rounded, widget.owedToMe ? Ar.green : Ar.red),
            const SizedBox(height: 12),
            if (_people.isEmpty)
              walletEmpty(isDark, widget.owedToMe ? 'محدش عليه حاجة ليك دلوقتي' : 'مفيش عليك حاجة لحد دلوقتي 👏'),
            for (final p in _people)
              GestureDetector(
                onTap: () async {
                  final person = wMap(p['person']);
                  await Navigator.of(context).push(MaterialPageRoute(builder: (_) => WalletTransactionsPage(
                      filter: widget.owedToMe ? 'owed_to_me' : 'i_owe', personId: wStr(person['id']), title: wStr(person['name']))));
                  if (mounted) _load();
                },
                child: Container(
                  margin: const EdgeInsets.only(bottom: 10),
                  padding: const EdgeInsets.all(14),
                  decoration: JphUi.box(isDark),
                  child: Row(children: [
                    JphUi.personAvatar(wStr(wMap(p['person'])['name']), null, size: 42),
                    const SizedBox(width: 12),
                    Expanded(
                      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                        Text(wStr(wMap(p['person'])['name']), style: TextStyle(fontWeight: FontWeight.w900, color: JphUi.text(isDark))),
                        Text('${p['debts']} مديونية${p['nextDue'] == null ? '' : ' — أقرب ميعاد ${wDate(p['nextDue'])}'}',
                            style: TextStyle(fontSize: 12.5, color: JphUi.sub(isDark))),
                        if (wNum(widget.owedToMe ? p['iOwe'] : p['owedToMe']) > 0)
                          Text(widget.owedToMe ? 'وإنت عليك ليه ${wMoney(p['iOwe'])}' : 'وليك عنده ${wMoney(p['owedToMe'])}',
                              style: TextStyle(fontSize: 12, color: JphUi.sub(isDark))),
                      ]),
                    ),
                    Text(wMoney(p[key]), style: TextStyle(fontSize: 16, fontWeight: FontWeight.w900, color: color)),
                  ]),
                ),
              ),
          ],
        ]),
      ),
    );
  }
}

/// «تأكيد السداد»: repayments my debtors recorded, waiting for me to say I received them
class WalletRepaymentsPage extends StatefulWidget {
  const WalletRepaymentsPage({super.key});

  @override
  State<WalletRepaymentsPage> createState() => _WalletRepaymentsPageState();
}

class _WalletRepaymentsPageState extends State<WalletRepaymentsPage> {
  List<Map<String, dynamic>> _items = [];
  bool _loading = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final r = await WalletApi.get('/wallet/summary');
    if (!mounted) return;
    setState(() {
      _loading = false;
      _error = r['success'] == true ? null : '${r['message'] ?? 'مش قادر أحمّل'}';
      _items = wList(r['repaymentsToConfirm']);
    });
  }

  Future<void> _decide(Map<String, dynamic> rp, bool confirm) async {
    String? why;
    if (confirm) {
      final ok = await walletConfirm(context, 'تأكيد السداد', 'متأكد إنك استلمت ${wMoney(rp['amount'])} من ${rp['debtorName']}؟',
          ok: 'استلمت', color: Ar.green, icon: Icons.done_all_rounded);
      if (!ok) return;
    } else {
      why = await walletAskText(context, 'رفض السداد', ok: 'رفض', color: Ar.red);
      if (why == null) return;
    }
    if (!mounted) return;
    final r = await WalletApi.post('/wallet/repayments/${rp['id']}/${confirm ? 'confirm' : 'reject'}', {if (why != null) 'reason': why},
        ok: confirm ? 'اتأكد السداد ✅' : 'اترفض السداد');
    if (!mounted) return;
    JphUi.toast(context, r);
    _load();
  }

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    return WalletScaffold(
      title: 'تأكيد السداد',
      child: RefreshIndicator(
        onRefresh: _load,
        child: ListView(padding: const EdgeInsets.fromLTRB(16, 4, 16, 50), children: [
          if (_loading) const Padding(padding: EdgeInsets.all(40), child: Center(child: CircularProgressIndicator())),
          if (!_loading && _error != null) JphUi.loadFailed(_error!, _load),
          if (!_loading && _error == null && _items.isEmpty) walletEmpty(isDark, 'مفيش سداد مستني تأكيدك', icon: Icons.fact_check_rounded),
          for (final rp in _items)
            walletRepaymentCard(context, isDark, rp, onOpen: () async {
              await Navigator.of(context).push(MaterialPageRoute(builder: (_) => WalletDebtDetailsPage(id: wStr(rp['transactionId']))));
              if (mounted) _load();
            }, onDecide: (ok) => _decide(rp, ok)),
        ]),
      ),
    );
  }
}

/// «الفواتير المشتركة»: the shared bills I created, paid or share
class WalletSharedListPage extends StatefulWidget {
  const WalletSharedListPage({super.key});

  @override
  State<WalletSharedListPage> createState() => _WalletSharedListPageState();
}

class _WalletSharedListPageState extends State<WalletSharedListPage> {
  List<Map<String, dynamic>> _items = [];
  bool _loading = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final r = await WalletApi.get('/wallet/shared-expenses');
    if (!mounted) return;
    setState(() {
      _loading = false;
      _error = r['success'] == true ? null : '${r['message'] ?? 'مش قادر أحمّل الفواتير'}';
      _items = wList(r['sharedExpenses']);
    });
  }

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    return WalletScaffold(
      title: 'الفواتير المشتركة',
      child: RefreshIndicator(
        onRefresh: _load,
        child: ListView(padding: const EdgeInsets.fromLTRB(16, 4, 16, 50), children: [
          if (_loading) const Padding(padding: EdgeInsets.all(40), child: Center(child: CircularProgressIndicator())),
          if (!_loading && _error != null) JphUi.loadFailed(_error!, _load),
          if (!_loading && _error == null && _items.isEmpty) walletEmpty(isDark, 'لسه مفيش فواتير مشتركة', icon: Icons.groups_rounded),
          for (final s in _items)
            GestureDetector(
              onTap: () async {
                await Navigator.of(context).push(MaterialPageRoute(builder: (_) => WalletSharedDetailsPage(id: wStr(s['id']))));
                if (mounted) _load();
              },
              child: Container(
                margin: const EdgeInsets.only(bottom: 10),
                padding: const EdgeInsets.all(14),
                decoration: JphUi.box(isDark),
                child: Row(children: [
                  JphUi.iconTile(isDark, walletCategoryIcons[s['category']] ?? Icons.groups_rounded, Ar.tan),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                      Text(wStr(s['description']).isEmpty ? wStr(s['categoryAr']) : wStr(s['description']),
                          maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontWeight: FontWeight.w900, color: JphUi.text(isDark))),
                      Text('دفعها ${wMap(s['payer'])['name']} — أكّد ${s['confirmed']} من ${s['participants']}',
                          style: TextStyle(fontSize: 12.5, color: JphUi.sub(isDark))),
                      const SizedBox(height: 4),
                      Wrap(spacing: 6, children: [
                        if (s['awaitingMe'] == true) JphUi.chip('مستني ردّك', Ar.amber),
                        if (s['status'] == 'rejected') JphUi.chip('مرفوضة', Ar.red),
                        if (s['status'] == 'cancelled') JphUi.chip('ملغية', Ar.grey),
                        if (s['myShare'] != null && wMap(s['payer'])['id'] != JphBridge.myId) JphUi.chip('نصيبك ${wMoney(s['myShare'])}', Ar.info),
                      ]),
                    ]),
                  ),
                  Text(wMoney(s['totalAmount']), style: TextStyle(fontWeight: FontWeight.w900, color: JphUi.text(isDark))),
                ]),
              ),
            ),
        ]),
      ),
    );
  }
}

/// «إشعارات المحفظة»: my wallet notifications only; a tap opens the debt or the shared bill it is about
class WalletNotificationsPage extends StatefulWidget {
  const WalletNotificationsPage({super.key});

  @override
  State<WalletNotificationsPage> createState() => _WalletNotificationsPageState();
}

class _WalletNotificationsPageState extends State<WalletNotificationsPage> {
  List<Map<String, dynamic>> _items = [];
  bool _loading = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final r = await WalletApi.get('/wallet/notifications');
    if (!mounted) return;
    setState(() {
      _loading = false;
      _error = r['success'] == true ? null : '${r['message'] ?? 'مش قادر أحمّل الإشعارات'}';
      _items = wList(r['notifications']);
    });
  }

  Future<void> _open(Map<String, dynamic> n) async {
    try {
      await JphBridge.api.post('/notifications/${n['id']}/read');
    } catch (_) {/* reading it again later is harmless */}
    if (!mounted) return;
    await openWalletNotification(context, wStr(n['type']), n['entity_id'] == null ? null : wStr(n['entity_id']));
    if (mounted) _load();
  }

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    return WalletScaffold(
      title: 'إشعارات المحفظة',
      child: RefreshIndicator(
        onRefresh: _load,
        child: ListView(padding: const EdgeInsets.fromLTRB(16, 4, 16, 50), children: [
          if (_loading) const Padding(padding: EdgeInsets.all(40), child: Center(child: CircularProgressIndicator())),
          if (!_loading && _error != null) JphUi.loadFailed(_error!, _load),
          if (!_loading && _error == null && _items.isEmpty) walletEmpty(isDark, 'مفيش إشعارات للمحفظة', icon: Icons.notifications_none_rounded),
          for (final n in _items)
            GestureDetector(
              onTap: () => _open(n),
              child: Container(
                margin: const EdgeInsets.only(bottom: 8),
                padding: const EdgeInsets.all(14),
                decoration: JphUi.box(isDark),
                child: Row(children: [
                  JphUi.iconTile(isDark, Icons.account_balance_wallet_rounded, n['read_at'] == null ? JphUi.primary(isDark) : Ar.grey),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                      Text(wStr(n['title']),
                          style: TextStyle(fontWeight: n['read_at'] == null ? FontWeight.w900 : FontWeight.w600, color: JphUi.text(isDark))),
                      if (wStr(n['body']).isNotEmpty) Text(wStr(n['body']), style: TextStyle(fontSize: 12.5, color: JphUi.sub(isDark))),
                      Text(wDateTime(n['created_at']), style: TextStyle(fontSize: 11, color: JphUi.sub(isDark))),
                    ]),
                  ),
                ]),
              ),
            ),
        ]),
      ),
    );
  }
}

/// where a wallet notification leads: a shared bill («wallet_shared_…»), else the debt itself; no id → the wallet
Future<void> openWalletNotification(BuildContext context, String type, String? id) {
  final Widget page;
  if (id == null || id.isEmpty) {
    page = const WalletTransactionsPage();
  } else if (type.startsWith('wallet_shared_')) {
    page = WalletSharedDetailsPage(id: id);
  } else {
    page = WalletDebtDetailsPage(id: id);
  }
  return Navigator.of(context).push(MaterialPageRoute(builder: (_) => page));
}
