import 'package:flutter/material.dart' hide Text;
import 'package:provider/provider.dart';

import '../../services/app_controller.dart';
import '../../widgets/glass_ui.dart';
import '../../widgets/jph_form_ui.dart';
import 'wallet_common.dart';
import 'wallet_details.dart';
import 'wallet_forms.dart';
import 'wallet_lists.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

/// «محفظتي» — المحفظة الداخلية: who owes me, whom I owe, what waits for my answer, repayments to confirm, overdue debts,
/// the latest records and the quick actions. A ledger between coworkers only — not the company's money.
class WalletPage extends StatefulWidget {
  const WalletPage({super.key});

  @override
  State<WalletPage> createState() => _WalletPageState();
}

class _WalletPageState extends State<WalletPage> {
  Map<String, dynamic>? _s;
  String? _error;
  bool _loading = true;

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
      if (r['success'] == true) {
        _s = r;
        _error = null;
      } else {
        _error = '${r['message'] ?? 'مش قادر أحمّل المحفظة'}';
      }
    });
  }

  Future<void> _go(Widget page) async {
    await Navigator.of(context).push(MaterialPageRoute(builder: (_) => page));
    if (mounted) _load();
  }

  Future<void> _decide(Map<String, dynamic> rp, bool confirm) async {
    final amount = wMoney(rp['amount']);
    String? why;
    if (confirm) {
      final ok = await walletConfirm(context, 'تأكيد السداد', 'متأكد إنك استلمت $amount من ${rp['debtorName']}؟ المبلغ هيتخصم من الباقي عليه.',
          ok: 'استلمت', color: Ar.green, icon: Icons.done_all_rounded);
      if (!ok) return;
    } else {
      why = await walletAskText(context, 'رفض السداد', message: 'هيتبلّغ ${rp['debtorName']} إنك مستلمتش $amount.', ok: 'رفض', color: Ar.red);
      if (why == null) return;
    }
    if (!mounted) return;
    final r = await WalletApi.post('/wallet/repayments/${rp['id']}/${confirm ? 'confirm' : 'reject'}', {if (why != null) 'reason': why},
        ok: confirm ? 'اتأكد السداد ✅' : 'اترفض السداد');
    if (!mounted) return;
    JphUi.toast(context, r);
    _load();
  }

  Widget _quick(bool isDark, IconData icon, String label, Color color, VoidCallback onTap) => GestureDetector(
        onTap: onTap,
        child: Container(
          padding: const EdgeInsets.symmetric(vertical: 12, horizontal: 6),
          decoration: JphUi.box(isDark),
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            JphUi.iconTile(isDark, icon, color),
            const SizedBox(height: 8),
            Text(label, textAlign: TextAlign.center, maxLines: 2,
                style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w800, color: JphUi.text(isDark))),
          ]),
        ),
      );

  Widget _netCard(bool isDark, Map<String, dynamic> s) {
    final net = wNum(s['net']);
    final color = net > 0 ? Ar.green.shade600 : net < 0 ? Ar.red.shade400 : JphUi.text(isDark);
    final line = net > 0 ? 'ليك أكتر ما عليك' : net < 0 ? 'عليك أكتر ما ليك' : 'مفيش فرق — رصيدك صفر';
    return Container(
      padding: const EdgeInsets.all(18),
      decoration: JphUi.box(isDark),
      child: Column(children: [
        Row(children: [
          JphUi.iconTile(isDark, Icons.account_balance_wallet_rounded, JphUi.primary(isDark)),
          const SizedBox(width: 12),
          Expanded(child: Text('صافي رصيدك', style: TextStyle(fontSize: 15, fontWeight: FontWeight.w800, color: JphUi.sub(isDark)))),
        ]),
        const SizedBox(height: 10),
        FittedBox(
          fit: BoxFit.scaleDown,
          child: Text('${net < 0 ? '−' : ''}${wMoney(net.abs())}', style: TextStyle(fontSize: 30, fontWeight: FontWeight.w900, color: color)),
        ),
        const SizedBox(height: 4),
        Text(line, style: TextStyle(fontWeight: FontWeight.w700, color: JphUi.sub(isDark))),
        const SizedBox(height: 6),
        Text('الأرقام محسوبة من المديونيات اللي الطرفين أكدوها والسداد اللي اتأكد بس',
            textAlign: TextAlign.center, style: TextStyle(fontSize: 11.5, color: JphUi.sub(isDark))),
      ]),
    );
  }

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    final s = _s;
    final counts = wMap(s?['counts']);
    return WalletScaffold(
      title: 'محفظتي',
      action: IconButton(
        tooltip: txs('إشعارات المحفظة'),
        onPressed: () => _go(const WalletNotificationsPage()),
        icon: Icon(Icons.notifications_rounded, color: JphUi.text(isDark)),
      ),
      child: RefreshIndicator(
        onRefresh: _load,
        child: ListView(padding: const EdgeInsets.fromLTRB(16, 4, 16, 60), children: [
          if (_loading && s == null) const Padding(padding: EdgeInsets.all(40), child: Center(child: CircularProgressIndicator())),
          if (!_loading && s == null && _error != null) JphUi.loadFailed(_error!, () {
            setState(() => _loading = true);
            _load();
          }),
          if (s != null) ...[
            _netCard(isDark, s),
            const SizedBox(height: 10),
            JphUi.statGrid([
              GestureDetector(
                onTap: () => _go(const WalletPeoplePage(owedToMe: true)),
                child: JphUi.stat(isDark, 'لي عند الآخرين', wMoney(s['owedToMe']), Icons.call_received_rounded, Ar.green),
              ),
              GestureDetector(
                onTap: () => _go(const WalletPeoplePage(owedToMe: false)),
                child: JphUi.stat(isDark, 'عليّ للآخرين', wMoney(s['iOwe']), Icons.call_made_rounded, Ar.red),
              ),
            ]),
            const SizedBox(height: 8),
            JphUi.statGrid([
              GestureDetector(
                onTap: () => _go(const WalletTransactionsPage(filter: 'awaiting_me', title: 'طلبات مستنية ردّك')),
                child: JphUi.stat(isDark, 'مستني ردّك', '${counts['awaitingMe'] ?? 0}', Icons.notifications_active_rounded, Ar.amber),
              ),
              GestureDetector(
                onTap: () => _go(const WalletRepaymentsPage()),
                child: JphUi.stat(isDark, 'تأكيد السداد', '${counts['repaymentsToConfirm'] ?? 0}', Icons.fact_check_rounded, Ar.info),
              ),
              GestureDetector(
                onTap: () => _go(const WalletTransactionsPage(filter: 'overdue', title: 'المتأخر')),
                child: JphUi.stat(isDark, 'متأخر', '${counts['overdue'] ?? 0}', Icons.warning_amber_rounded, Ar.red),
              ),
            ], phone: 3),
            walletSection(isDark, 'إجراءات سريعة'),
            LayoutBuilder(builder: (context, c) {
              final cols = c.maxWidth > 700 ? 6 : 3;
              final w = (c.maxWidth - (cols - 1) * 8) / cols;
              final items = [
                _quick(isDark, Icons.request_quote_rounded, 'طلب سلفة', Ar.accent, () => _go(const WalletDebtFormPage(kind: 'loan_request'))),
                _quick(isDark, Icons.edit_note_rounded, 'تسجيل مديونية', Ar.amber, () => _go(const WalletDebtFormPage(kind: 'debt_record'))),
                _quick(isDark, Icons.groups_rounded, 'مصاريف مشتركة', Ar.tan, () => _go(const WalletSharedFormPage())),
                _quick(isDark, Icons.payments_rounded, 'سداد مديونية', Ar.green,
                    () => _go(const WalletTransactionsPage(filter: 'i_owe', title: 'اختار المديونية اللي هتسددها'))),
                _quick(isDark, Icons.history_rounded, 'سجل المعاملات', Ar.info, () => _go(const WalletTransactionsPage())),
                _quick(isDark, Icons.receipt_long_rounded, 'الفواتير المشتركة', Ar.tan, () => _go(const WalletSharedListPage())),
              ];
              return Wrap(spacing: 8, runSpacing: 8, children: [for (final i in items) SizedBox(width: w, child: i)]);
            }),
            if (wList(s['awaitingMe']).isNotEmpty) ...[
              walletSection(isDark, 'مستني ردّك', trailing: 'الكل',
                  onTap: () => _go(const WalletTransactionsPage(filter: 'awaiting_me', title: 'طلبات مستنية ردّك'))),
              for (final t in wList(s['awaitingMe']).take(5))
                WalletTxTile(tx: t, isDark: isDark, onTap: () => _go(WalletDebtDetailsPage(id: wStr(t['id'])))),
            ],
            if (wList(s['repaymentsToConfirm']).isNotEmpty) ...[
              walletSection(isDark, 'تأكيد السداد', trailing: 'الكل', onTap: () => _go(const WalletRepaymentsPage())),
              for (final rp in wList(s['repaymentsToConfirm']).take(5)) walletRepaymentCard(context, isDark, rp,
                  onOpen: () => _go(WalletDebtDetailsPage(id: wStr(rp['transactionId']))), onDecide: (ok) => _decide(rp, ok)),
            ],
            if (wList(s['overdue']).isNotEmpty) ...[
              walletSection(isDark, 'متأخر', trailing: 'الكل', onTap: () => _go(const WalletTransactionsPage(filter: 'overdue', title: 'المتأخر'))),
              for (final t in wList(s['overdue']).take(5))
                WalletTxTile(tx: t, isDark: isDark, onTap: () => _go(WalletDebtDetailsPage(id: wStr(t['id'])))),
            ],
            walletSection(isDark, 'آخر المعاملات', trailing: 'السجل', onTap: () => _go(const WalletTransactionsPage())),
            if (wList(s['recent']).isEmpty)
              walletEmpty(isDark, 'لسه مفيش معاملات — ابدأ بطلب سلفة أو تسجيل مديونية أو مصاريف مشتركة',
                  icon: Icons.account_balance_wallet_outlined)
            else
              for (final t in wList(s['recent']))
                WalletTxTile(tx: t, isDark: isDark, onTap: () => _go(WalletDebtDetailsPage(id: wStr(t['id'])))),
            const SizedBox(height: 10),
            Text('المحفظة الداخلية سجل شخصي بين الزملاء — مش حسابات الشركة ولا فلوس حقيقية متخزنة في التطبيق',
                textAlign: TextAlign.center, style: TextStyle(fontSize: 11.5, color: JphUi.sub(isDark))),
          ],
        ]),
      ),
    );
  }
}

/// a repayment waiting for my confirmation, with «استلمت» / «مستلمتش»
Widget walletRepaymentCard(BuildContext context, bool isDark, Map<String, dynamic> rp,
    {required VoidCallback onOpen, required ValueChanged<bool> onDecide}) {
  final desc = wStr(rp['description']);
  return GestureDetector(
    onTap: onOpen,
    child: Container(
      margin: const EdgeInsets.only(bottom: 10),
      padding: const EdgeInsets.all(14),
      decoration: JphUi.box(isDark),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Row(children: [
          JphUi.iconTile(isDark, Icons.payments_rounded, Ar.info),
          const SizedBox(width: 12),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text('${rp['debtorName']} بيقول إنه سدد', style: TextStyle(fontWeight: FontWeight.w900, color: JphUi.text(isDark))),
              Text('بتاريخ ${wDate(rp['paidOn'])}${desc.isEmpty ? '' : ' — $desc'}',
                  maxLines: 2, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12.5, color: JphUi.sub(isDark))),
            ]),
          ),
          Text(wMoney(rp['amount']), style: TextStyle(fontSize: 16, fontWeight: FontWeight.w900, color: Ar.green.shade600)),
        ]),
        const SizedBox(height: 10),
        Row(children: [
          Expanded(
            child: FilledButton.icon(
              style: FilledButton.styleFrom(backgroundColor: Ar.green.shade600),
              onPressed: () => onDecide(true),
              icon: const Icon(Icons.done_all_rounded, size: 18),
              label: const Text('استلمت'),
            ),
          ),
          const SizedBox(width: 8),
          Expanded(
            child: OutlinedButton.icon(
              style: OutlinedButton.styleFrom(foregroundColor: Ar.red.shade400),
              onPressed: () => onDecide(false),
              icon: const Icon(Icons.close_rounded, size: 18),
              label: const Text('مستلمتش'),
            ),
          ),
        ]),
      ]),
    ),
  );
}
