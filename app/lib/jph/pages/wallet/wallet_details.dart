import 'dart:ui' as ui;

import 'package:flutter/material.dart' hide Text;
import 'package:provider/provider.dart';

import '../../services/app_controller.dart';
import '../../widgets/glass_ui.dart';
import '../../widgets/jph_form_ui.dart';
import '../../widgets/side_sheet.dart';
import '../exclusive/unit_files.dart' show PickedUnitFile;
import 'wallet_common.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

const _eventAr = <String, String>{
  'created': 'اتعملت',
  'confirmed': 'اتأكدت من طرف',
  'accepted': 'اتقبلت',
  'rejected': 'اترفضت',
  'cancelled': 'اتلغت',
  'repayment_initiated': 'سداد مستني التأكيد',
  'repayment_recorded': 'استلام اتسجل',
  'repayment_confirmed': 'سداد اتأكد',
  'repayment_rejected': 'سداد اترفض',
  'repayment_cancelled': 'سداد اتلغى',
  'settled': 'اتسددت بالكامل',
  'waived': 'تسوية الباقي',
  'amount_corrected': 'تصحيح المبلغ',
  'due_date_changed': 'تغيير ميعاد السداد',
  'comment': 'تعليق',
  'attachment_added': 'إيصال اتضاف',
  'payer_confirmed': 'اللي دفع أكّد',
  'participant_confirmed': 'المشارك أكّد نصيبه',
  'participant_rejected': 'المشارك رفض نصيبه',
};

String _eventLine(Map<String, dynamic> e) {
  final d = wMap(e['details']);
  final parts = <String>[];
  if (d['amount'] != null) parts.add(wMoney(d['amount']));
  if (e['type'] == 'amount_corrected') parts.add('${wMoney(d['from'])} ← ${wMoney(d['to'])}');
  if (e['type'] == 'due_date_changed') parts.add('${d['from'] == null ? 'بدون ميعاد' : wDate(d['from'])} ← ${d['to'] == null ? 'بدون ميعاد' : wDate(d['to'])}');
  if (e['type'] == 'waived') parts.add('الباقي ${wMoney(d['remaining'])}');
  if (e['type'] == 'created' && d['total'] != null) parts.add('الإجمالي ${wMoney(d['total'])}');
  if (wStr(d['reason']).isNotEmpty) parts.add(wStr(d['reason']));
  if (wStr(d['text']).isNotEmpty) parts.add(wStr(d['text']));
  if (wStr(d['fileName']).isNotEmpty) parts.add(wStr(d['fileName']));
  return parts.join(' — ');
}

Widget walletHistory(bool isDark, List<Map<String, dynamic>> events) => Column(children: [
      for (final e in events)
        Padding(
          padding: const EdgeInsets.only(bottom: 8),
          child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Container(
              margin: const EdgeInsets.only(top: 5),
              width: 10, height: 10,
              decoration: BoxDecoration(color: e['type'] == 'comment' ? Ar.info : JphUi.primary(isDark), shape: BoxShape.circle),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text('${_eventAr[e['type']] ?? e['type']}${wMap(e['actor'])['name'] == null ? '' : ' — ${wMap(e['actor'])['name']}'}',
                    style: TextStyle(fontWeight: FontWeight.w800, color: JphUi.text(isDark))),
                if (_eventLine(e).isNotEmpty) Text(_eventLine(e), style: TextStyle(fontSize: 12.5, color: JphUi.sub(isDark))),
                Text(wDateTime(e['at']), style: TextStyle(fontSize: 11, color: JphUi.sub(isDark))),
              ]),
            ),
          ]),
        ),
    ]);

Widget _row(bool isDark, String label, String value, {Color? color}) => Padding(
      padding: const EdgeInsets.symmetric(vertical: 5),
      child: Row(children: [
        Expanded(child: Text(label, style: TextStyle(color: JphUi.sub(isDark), fontWeight: FontWeight.w600))),
        Flexible(
          child: Text(value, textAlign: TextAlign.end, style: TextStyle(fontWeight: FontWeight.w800, color: color ?? JphUi.text(isDark))),
        ),
      ]),
    );

Widget _card(bool isDark, List<Widget> children) => Container(
      margin: const EdgeInsets.only(bottom: 12),
      padding: const EdgeInsets.all(16),
      decoration: JphUi.box(isDark),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: children),
    );

/// «تفاصيل المديونية»: who owes whom, the amounts, the repayments, the receipts, the whole history — and the actions the
/// server allows this person now.
class WalletDebtDetailsPage extends StatefulWidget {
  final String id;
  const WalletDebtDetailsPage({super.key, required this.id});

  @override
  State<WalletDebtDetailsPage> createState() => _WalletDebtDetailsPageState();
}

class _WalletDebtDetailsPageState extends State<WalletDebtDetailsPage> {
  Map<String, dynamic>? _d;
  String? _error;
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final r = await WalletApi.get('/wallet/transactions/${widget.id}');
    if (!mounted) return;
    setState(() {
      if (r['success'] == true) {
        _d = r;
        _error = null;
      } else {
        _error = '${r['message'] ?? 'مش قادر أحمّل المديونية'}';
      }
    });
  }

  Future<void> _run(String path, Map<String, dynamic> body, String ok, {String? method}) async {
    setState(() => _busy = true);
    final r = await WalletApi.post(path, body, ok: ok, method: method);
    if (!mounted) return;
    setState(() => _busy = false);
    JphUi.toast(context, r);
    await _load();
  }

  Map<String, dynamic> get _t => wMap(_d?['transaction']);
  Map<String, dynamic> get _a => wMap(_d?['actions']);

  Future<void> _accept() async {
    final t = _t;
    final owed = t['direction'] == 'owed_to_me';
    final other = wStr(wMap(t['counterparty'])['name']);
    final ok = await walletConfirm(context, 'موافقة',
        owed ? 'هتوافق إن $other عليه ليك ${wMoney(t['amount'])}؟' : 'هتوافق إن عليك لـ $other ${wMoney(t['amount'])}؟ هتتحسب عليك من دلوقتي.',
        ok: 'موافق', color: Ar.green, icon: Icons.thumb_up_rounded);
    if (ok) await _run('/wallet/transactions/${widget.id}/accept', {}, 'اتقبلت ✅');
  }

  Future<void> _reject() async {
    final why = await walletAskText(context, 'رفض المديونية', ok: 'رفض', color: Ar.red);
    if (why != null) await _run('/wallet/transactions/${widget.id}/reject', {'reason': why}, 'اترفضت');
  }

  Future<void> _cancel() async {
    final why = await walletAskText(context, 'إلغاء المديونية', message: 'الإلغاء بيفضل في السجل، والطرف التاني هيتبلّغ.', ok: 'إلغاء', color: Ar.red);
    if (why != null) await _run('/wallet/transactions/${widget.id}/cancel', {'reason': why}, 'اتلغت');
  }

  Future<void> _settle() async {
    final why = await walletAskText(context, 'تسوية الباقي',
        message: 'هتقفل الباقي (${wMoney(_t['remaining'])}) من غير سداد — السداد اللي اتأكد بيفضل زي ما هو.', ok: 'تسوية', color: Ar.amber);
    if (why != null) await _run('/wallet/transactions/${widget.id}/settle', {'reason': why}, 'اتعملت تسوية ✅');
  }

  Future<void> _comment() async {
    final text = await walletAskText(context, 'استفسار / تعليق', hint: 'اكتب سؤالك أو توضيحك', min: 1, ok: 'إرسال', color: Ar.info);
    if (text != null) await _run('/wallet/transactions/${widget.id}/comments', {'text': text}, 'اتبعت ✅');
  }

  Future<void> _attach(bool isDark) async {
    PickedUnitFile? f;
    await showDialog<void>(
      context: context,
      builder: (ctx) => StatefulBuilder(builder: (ctx, set) => Directionality(
            textDirection: ui.TextDirection.rtl,
            child: AlertDialog(
              title: const Text('إرفاق إيصال'),
              content: walletAttachmentField(ctx, isDark, f, (x) => set(() => f = x)),
              actions: [
                TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('رجوع')),
                FilledButton(onPressed: () => Navigator.pop(ctx), child: const Text('تم')),
              ],
            ),
          )),
    );
    if (f != null) await _run('/wallet/transactions/${widget.id}/attachments', {'attachment': WalletApi.attachment(f!)}, 'اتضاف الإيصال ✅');
  }

  Future<void> _editDue() async {
    final now = DateTime.now();
    final today = DateTime(now.year, now.month, now.day);
    final cur = DateTime.tryParse(wStr(_t['dueDate']));
    final choice = await JphUi.sheet<String>(context, context.read<AppController>().isDark, 'ميعاد السداد', [
      ('pick', 'اختار ميعاد', Icons.edit_calendar_rounded),
      if (cur != null) ('clear', 'بدون ميعاد', Icons.event_busy_rounded),
    ]);
    if (choice == null || !mounted) return;
    if (choice == 'clear') return _run('/wallet/transactions/${widget.id}', {'dueDate': null}, 'اتشال الميعاد', method: 'patch');
    final expense = DateTime.tryParse(wStr(_t['expenseDate'])) ?? today;
    final d = await walletPickDate(context, initial: cur ?? today.add(const Duration(days: 7)),
        first: expense.isAfter(today) ? today : expense, last: today.add(const Duration(days: 365 * 3)));
    if (d != null) await _run('/wallet/transactions/${widget.id}', {'dueDate': wIsoDate(d)}, 'اتغير الميعاد ✅', method: 'patch');
  }

  Future<void> _reduce() async {
    final amount = TextEditingController();
    final reason = TextEditingController();
    final go = await showDialog<bool>(
      context: context,
      builder: (ctx) => Directionality(
        textDirection: ui.TextDirection.rtl,
        child: AlertDialog(
          title: const Text('تصحيح المبلغ'),
          content: Column(mainAxisSize: MainAxisSize.min, children: [
            Text('المبلغ الحالي ${wMoney(_t['amount'])}. التصحيح بيقلّل بس، ومينفعش يقل عن اللي اتسدد أو مستني تأكيد. المبلغ الأصلي بيفضل في السجل.',
                textAlign: TextAlign.center),
            TextField(controller: amount, keyboardType: const TextInputType.numberWithOptions(decimal: true),
                decoration: InputDecoration(labelText: txs('المبلغ الصحيح'))),
            TextField(controller: reason, decoration: InputDecoration(labelText: txs('سبب التصحيح'))),
          ]),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('رجوع')),
            FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('حفظ')),
          ],
        ),
      ),
    );
    if (go != true || !mounted) return;
    final v = wParseAmount(amount.text);
    if (v == null) return JphUi.toast(context, {'success': false, 'message': 'اكتب مبلغ صحيح'});
    await _run('/wallet/transactions/${widget.id}', {'amount': v, 'reason': reason.text.trim()}, 'اتصحح المبلغ ✅', method: 'patch');
  }

  Future<void> _repay(bool isDark, {required bool asCreditor}) async {
    final max = wNum(_a['maxRepayment']);
    final amount = TextEditingController(text: max == max.roundToDouble() ? '${max.round()}' : max.toStringAsFixed(2));
    final note = TextEditingController();
    final now = DateTime.now();
    final today = DateTime(now.year, now.month, now.day);
    var paidOn = today;
    PickedUnitFile? file;
    final ref = WalletApi.newRef();
    final go = await showAppSheet<bool>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.transparent,
      builder: (ctx) => StatefulBuilder(builder: (ctx, set) => Directionality(
            textDirection: ui.TextDirection.rtl,
            child: Padding(
              padding: EdgeInsets.only(bottom: MediaQuery.of(ctx).viewInsets.bottom),
              child: Container(
                padding: const EdgeInsets.fromLTRB(16, 12, 16, 16),
                decoration: BoxDecoration(
                  color: isDark ? const Color(0xF2262624) : Colors.white,
                  borderRadius: const BorderRadius.vertical(top: Radius.circular(26)),
                ),
                child: SingleChildScrollView(
                  child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                    Text(asCreditor ? 'تسجيل استلام مبلغ' : 'سداد', textAlign: TextAlign.center,
                        style: TextStyle(fontSize: 18, fontWeight: FontWeight.w900, color: JphUi.text(isDark))),
                    const SizedBox(height: 6),
                    Text(asCreditor ? 'الاستلام اللي بتسجله بيتحسب على طول.' : 'السداد بيتحسب بعد ما ${wMap(_t['creditor'])['name']} يأكد إنه استلم.',
                        textAlign: TextAlign.center, style: TextStyle(color: JphUi.sub(isDark))),
                    const SizedBox(height: 12),
                    JphUi.input(isDark: isDark, label: 'المبلغ (بحد أقصى ${wMoney(max)})', controller: amount, number: true,
                        icon: Icons.payments_rounded, suffix: 'جنيه'),
                    const SizedBox(height: 10),
                    JphUi.picker(isDark: isDark, icon: Icons.event_rounded, iconColor: Ar.info, label: 'تاريخ السداد', value: wDate(wIsoDate(paidOn)),
                        onTap: () async {
                          final first = DateTime.tryParse(wStr(_t['expenseDate'])) ?? today.subtract(const Duration(days: 365));
                          final d = await walletPickDate(ctx, initial: paidOn, first: first.isAfter(today) ? today : first, last: today);
                          if (d != null) set(() => paidOn = d);
                        }),
                    const SizedBox(height: 10),
                    JphUi.input(isDark: isDark, label: 'ملاحظات (اختياري)', controller: note, icon: Icons.notes_rounded, big: false, hint: 'كاش / تحويل …'),
                    const SizedBox(height: 10),
                    walletAttachmentField(ctx, isDark, file, (f) => set(() => file = f)),
                    const SizedBox(height: 16),
                    SizedBox(
                      height: 52,
                      child: ElevatedButton(
                        onPressed: () => Navigator.pop(ctx, true),
                        style: ElevatedButton.styleFrom(backgroundColor: Ar.green.shade600, foregroundColor: Colors.white,
                            shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16))),
                        child: Text(asCreditor ? 'تسجيل الاستلام' : 'إرسال للتأكيد', style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w800)),
                      ),
                    ),
                  ]),
                ),
              ),
            ),
          )),
    );
    if (go != true || !mounted) return;
    final v = wParseAmount(amount.text);
    if (v == null) return JphUi.toast(context, {'success': false, 'message': 'اكتب مبلغ صحيح'});
    if (v > max) return JphUi.toast(context, {'success': false, 'message': 'المبلغ أكبر من الباقي (${wMoney(max)})'});
    await _run('/wallet/transactions/${widget.id}/repayments', {
      'amount': v,
      'description': note.text.trim(),
      'paidOn': wIsoDate(paidOn),
      if (file != null) 'attachment': WalletApi.attachment(file!),
      'clientRef': ref,
    }, asCreditor ? 'اتسجل الاستلام ✅' : 'اتبعت السداد — مستني التأكيد');
  }

  Future<void> _decideRepayment(Map<String, dynamic> rp, String decision) async {
    String? why;
    if (decision == 'reject') {
      why = await walletAskText(context, 'رفض السداد', ok: 'رفض', color: Ar.red);
      if (why == null) return;
    } else if (decision == 'confirm') {
      final ok = await walletConfirm(context, 'تأكيد السداد', 'متأكد إنك استلمت ${wMoney(rp['amount'])}؟', ok: 'استلمت', color: Ar.green,
          icon: Icons.done_all_rounded);
      if (!ok) return;
    } else {
      final ok = await walletConfirm(context, 'إلغاء السداد', 'هتلغي السداد ده (${wMoney(rp['amount'])})؟', ok: 'إلغاء', color: Ar.red);
      if (!ok) return;
    }
    await _run('/wallet/repayments/${rp['id']}/$decision', {if (why != null) 'reason': why},
        decision == 'confirm' ? 'اتأكد السداد ✅' : decision == 'reject' ? 'اترفض السداد' : 'اتلغى السداد');
  }

  Widget _btn(String label, IconData icon, Color color, VoidCallback onTap, {bool filled = false}) => SizedBox(
        height: 46,
        child: filled
            ? FilledButton.icon(style: FilledButton.styleFrom(backgroundColor: color), onPressed: _busy ? null : onTap,
                icon: Icon(icon, size: 18), label: Text(label))
            : OutlinedButton.icon(style: OutlinedButton.styleFrom(foregroundColor: color), onPressed: _busy ? null : onTap,
                icon: Icon(icon, size: 18), label: Text(label)),
      );

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    final d = _d;
    if (d == null) {
      return WalletScaffold(
        title: 'تفاصيل المديونية',
        child: _error == null
            ? const Center(child: CircularProgressIndicator())
            : JphUi.loadFailed(_error!, () {
                setState(() => _error = null);
                _load();
              }),
      );
    }
    final t = _t, a = _a;
    final owed = t['direction'] == 'owed_to_me';
    final other = wStr(wMap(t['counterparty'])['name']);
    final st = walletStatus(wStr(t['displayStatus']));
    final shared = wMap(t['sharedExpense']);
    final reps = wList(d['repayments']);
    final atts = wList(d['attachments']);
    final closed = ['settled', 'rejected', 'cancelled'].contains(t['status']);
    return WalletScaffold(
      title: 'تفاصيل المديونية',
      child: RefreshIndicator(
        onRefresh: _load,
        child: ListView(padding: const EdgeInsets.fromLTRB(16, 4, 16, 50), children: [
          _card(isDark, [
            Row(children: [
              JphUi.iconTile(isDark, owed ? Icons.call_received_rounded : Icons.call_made_rounded, owed ? Ar.green : Ar.red),
              const SizedBox(width: 12),
              Expanded(
                child: Text(owed ? '$other عليه ليك' : 'عليك لـ $other',
                    style: TextStyle(fontSize: 17, fontWeight: FontWeight.w900, color: JphUi.text(isDark))),
              ),
              JphUi.chip(st.$1, st.$2),
            ]),
            const SizedBox(height: 14),
            Center(
              child: Column(children: [
                Text(closed ? 'المبلغ' : 'المتبقي', style: TextStyle(color: JphUi.sub(isDark), fontWeight: FontWeight.w700)),
                FittedBox(
                  fit: BoxFit.scaleDown,
                  child: Text(wMoney(closed ? t['amount'] : t['remaining']),
                      style: TextStyle(fontSize: 30, fontWeight: FontWeight.w900, color: closed ? JphUi.sub(isDark) : (owed ? Ar.green.shade600 : Ar.red.shade400))),
                ),
              ]),
            ),
            const SizedBox(height: 10),
            _row(isDark, 'صاحب الفلوس (الدائن)', wStr(wMap(t['creditor'])['name'])),
            _row(isDark, 'المديون', wStr(wMap(t['debtor'])['name'])),
            if (wNum(t['originalAmount']) != wNum(t['amount'])) _row(isDark, 'المبلغ الأصلي', wMoney(t['originalAmount'])),
            _row(isDark, 'المبلغ', wMoney(t['amount'])),
            _row(isDark, 'اتسدد (متأكد)', wMoney(t['repaid']), color: Ar.green.shade600),
            if (wNum(t['pendingRepayments']) > 0) _row(isDark, 'سداد مستني التأكيد', wMoney(t['pendingRepayments']), color: Ar.amber.shade700),
            _row(isDark, 'المتبقي', wMoney(t['remaining'])),
            _row(isDark, 'النوع', '${t['kindAr']} — ${t['categoryAr']}'),
            if (wStr(t['description']).isNotEmpty) _row(isDark, 'الوصف', wStr(t['description'])),
            _row(isDark, 'تاريخ المصروف', wDate(t['expenseDate'])),
            _row(isDark, 'ميعاد السداد', t['dueDate'] == null ? 'بدون ميعاد' : wDate(t['dueDate']), color: t['overdue'] == true ? Ar.red.shade400 : null),
            _row(isDark, 'اتعملت', '${wDateTime(t['createdAt'])} — ${wMap(t['creator'])['name']}'),
            if (t['acceptedAt'] != null) _row(isDark, 'اتقبلت', '${wDateTime(t['acceptedAt'])} — ${wMap(t['acceptedBy'])['name']}'),
            if (t['rejectedAt'] != null) _row(isDark, 'سبب الرفض', wStr(t['rejectionReason']), color: Ar.red.shade400),
            if (t['cancelledAt'] != null) _row(isDark, 'سبب الإلغاء', wStr(t['cancelReason']), color: Ar.grey),
            if (wStr(t['settlementNote']).isNotEmpty) _row(isDark, 'تسوية', wStr(t['settlementNote'])),
            if (shared.isNotEmpty)
              TextButton.icon(
                onPressed: () async {
                  await Navigator.of(context).push(MaterialPageRoute(builder: (_) => WalletSharedDetailsPage(id: wStr(shared['id']))));
                  if (mounted) _load();
                },
                icon: const Icon(Icons.groups_rounded),
                label: Text('الفاتورة المشتركة: ${wStr(shared['description']).isEmpty ? wMoney(shared['total']) : shared['description']}'),
              ),
          ]),
          Wrap(spacing: 8, runSpacing: 8, children: [
            if (a['canAccept'] == true) _btn('موافقة', Icons.thumb_up_rounded, Ar.green.shade600, _accept, filled: true),
            if (a['canReject'] == true) _btn('رفض', Icons.thumb_down_rounded, Ar.red.shade400, _reject),
            if (a['canRepay'] == true) _btn('سداد', Icons.payments_rounded, Ar.green.shade600, () => _repay(isDark, asCreditor: false), filled: true),
            if (a['canRecordReceipt'] == true) _btn('تسجيل استلام', Icons.call_received_rounded, Ar.green.shade600, () => _repay(isDark, asCreditor: true)),
            if (a['canWaive'] == true) _btn('تسوية', Icons.handshake_rounded, Ar.amber.shade700, _settle),
            if (a['canEditDueDate'] == true) _btn('ميعاد السداد', Icons.edit_calendar_rounded, Ar.info.shade700, _editDue),
            if (a['canReduceAmount'] == true) _btn('تصحيح المبلغ', Icons.price_change_rounded, Ar.info.shade700, _reduce),
            if (a['canCancel'] == true) _btn('إلغاء', Icons.block_rounded, Ar.red.shade400, _cancel),
            if (a['canComment'] == true) _btn('استفسار', Icons.comment_rounded, Ar.info.shade700, _comment),
            if (a['canAttach'] == true) _btn('إرفاق إيصال', Icons.attach_file_rounded, Ar.grey.shade600, () => _attach(isDark)),
          ]),
          walletSection(isDark, 'السداد'),
          if (reps.isEmpty)
            walletEmpty(isDark, 'لسه مفيش سداد', icon: Icons.payments_outlined)
          else
            for (final rp in reps)
              _card(isDark, [
                Row(children: [
                  Expanded(
                    child: Text('${wMoney(rp['amount'])} — ${wDate(rp['paidOn'])}',
                        style: TextStyle(fontWeight: FontWeight.w900, color: JphUi.text(isDark))),
                  ),
                  JphUi.chip(repaymentStatus(wStr(rp['status'])).$1, repaymentStatus(wStr(rp['status'])).$2),
                ]),
                const SizedBox(height: 4),
                Text('${rp['byCreditor'] == true ? 'سجّله صاحب الفلوس' : 'سجّله المديون'}: ${wMap(rp['recordedBy'])['name']}',
                    style: TextStyle(fontSize: 12.5, color: JphUi.sub(isDark))),
                if (wStr(rp['description']).isNotEmpty) Text(wStr(rp['description']), style: TextStyle(fontSize: 12.5, color: JphUi.sub(isDark))),
                if (wStr(rp['rejectionReason']).isNotEmpty)
                  Text('سبب الرفض: ${rp['rejectionReason']}', style: TextStyle(fontSize: 12.5, color: Ar.red.shade400)),
                for (final att in wList(rp['attachments']))
                  TextButton.icon(onPressed: () => openWalletAttachment(context, att), icon: const Icon(Icons.receipt_rounded, size: 18),
                      label: Text(wStr(att['fileName']))),
                if (rp['canConfirm'] == true || rp['canReject'] == true || rp['canCancel'] == true)
                  Padding(
                    padding: const EdgeInsets.only(top: 8),
                    child: Wrap(spacing: 8, children: [
                      if (rp['canConfirm'] == true) _btn('استلمت', Icons.done_all_rounded, Ar.green.shade600, () => _decideRepayment(rp, 'confirm'), filled: true),
                      if (rp['canReject'] == true) _btn('مستلمتش', Icons.close_rounded, Ar.red.shade400, () => _decideRepayment(rp, 'reject')),
                      if (rp['canCancel'] == true) _btn('إلغاء السداد', Icons.undo_rounded, Ar.grey.shade600, () => _decideRepayment(rp, 'cancel')),
                    ]),
                  ),
              ]),
          if (atts.isNotEmpty) ...[
            walletSection(isDark, 'الإيصالات'),
            for (final att in atts)
              ListTile(
                leading: Icon(att['mime'] == 'application/pdf' ? Icons.picture_as_pdf_rounded : Icons.image_rounded, color: JphUi.primary(isDark)),
                title: Text(wStr(att['fileName']), style: TextStyle(color: JphUi.text(isDark))),
                subtitle: Text('${att['uploadedBy'] ?? ''} — ${wDateTime(att['createdAt'])}', style: TextStyle(color: JphUi.sub(isDark))),
                onTap: () => openWalletAttachment(context, att),
              ),
          ],
          walletSection(isDark, 'السجل'),
          _card(isDark, [walletHistory(isDark, wList(d['history']))]),
        ]),
      ),
    );
  }
}

/// a shared bill: its participants and the state of each one's share, my confirm / reject, the creator's cancel
class WalletSharedDetailsPage extends StatefulWidget {
  final String id;
  const WalletSharedDetailsPage({super.key, required this.id});

  @override
  State<WalletSharedDetailsPage> createState() => _WalletSharedDetailsPageState();
}

class _WalletSharedDetailsPageState extends State<WalletSharedDetailsPage> {
  Map<String, dynamic>? _s;
  String? _error;
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final r = await WalletApi.get('/wallet/shared-expenses/${widget.id}');
    if (!mounted) return;
    setState(() {
      if (r['success'] == true) {
        _s = wMap(r['sharedExpense']);
        _error = null;
      } else {
        _error = '${r['message'] ?? 'مش قادر أحمّل الفاتورة'}';
      }
    });
  }

  Future<void> _run(String action, Map<String, dynamic> body, String ok) async {
    setState(() => _busy = true);
    final r = await WalletApi.post('/wallet/shared-expenses/${widget.id}/$action', body, ok: ok);
    if (!mounted) return;
    setState(() => _busy = false);
    JphUi.toast(context, r);
    await _load();
  }

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    final s = _s;
    if (s == null) {
      return WalletScaffold(
        title: 'مصاريف مشتركة',
        child: _error == null
            ? const Center(child: CircularProgressIndicator())
            : JphUi.loadFailed(_error!, () {
                setState(() => _error = null);
                _load();
              }),
      );
    }
    final a = wMap(s['actions']);
    final parts = wList(s['participants']);
    final me = parts.where((p) => p['isMe'] == true).toList();
    final iAmPayer = me.isNotEmpty && me.first['isPayer'] == true;
    final progress = wMap(s['progress']);
    final status = wStr(s['status']);
    return WalletScaffold(
      title: 'مصاريف مشتركة',
      child: RefreshIndicator(
        onRefresh: _load,
        child: ListView(padding: const EdgeInsets.fromLTRB(16, 4, 16, 50), children: [
          _card(isDark, [
            Row(children: [
              JphUi.iconTile(isDark, walletCategoryIcons[s['category']] ?? Icons.groups_rounded, Ar.tan),
              const SizedBox(width: 12),
              Expanded(
                child: Text(wStr(s['description']).isEmpty ? wStr(s['categoryAr']) : wStr(s['description']),
                    style: TextStyle(fontSize: 17, fontWeight: FontWeight.w900, color: JphUi.text(isDark))),
              ),
              if (status != 'open') JphUi.chip(status == 'rejected' ? 'مرفوضة' : 'ملغية', status == 'rejected' ? Ar.red : Ar.grey),
            ]),
            const SizedBox(height: 12),
            Center(child: Text(wMoney(s['totalAmount']), style: TextStyle(fontSize: 28, fontWeight: FontWeight.w900, color: JphUi.text(isDark)))),
            const SizedBox(height: 8),
            _row(isDark, 'اللي دفع', '${wMap(s['payer'])['name']}${s['payerConfirmedAt'] == null ? ' (لسه مأكدش)' : ''}'),
            _row(isDark, 'سجّلها', wStr(wMap(s['creator'])['name'])),
            _row(isDark, 'التقسيم', s['splitMode'] == 'custom' ? 'مبالغ مختلفة' : 'بالتساوي'),
            _row(isDark, 'التاريخ', wDate(s['expenseDate'])),
            _row(isDark, 'أكّدوا', '${progress['confirmed'] ?? 0} من ${progress['total'] ?? 0}'),
            if (wStr(s['rejectionReason']).isNotEmpty) _row(isDark, 'سبب الرفض', wStr(s['rejectionReason']), color: Ar.red.shade400),
            if (wStr(s['cancelReason']).isNotEmpty) _row(isDark, 'سبب الإلغاء', wStr(s['cancelReason']), color: Ar.grey),
          ]),
          if (a['canConfirm'] == true || a['canReject'] == true || a['canCancel'] == true)
            Wrap(spacing: 8, runSpacing: 8, children: [
              if (a['canConfirm'] == true)
                FilledButton.icon(
                  style: FilledButton.styleFrom(backgroundColor: Ar.green.shade600),
                  onPressed: _busy
                      ? null
                      : () async {
                          final mine = me.isEmpty ? null : me.first;
                          final ok = await walletConfirm(context, iAmPayer ? 'تأكيد إنك دفعت' : 'تأكيد نصيبك',
                              iAmPayer ? 'هتأكد إنك دفعت ${wMoney(s['totalAmount'])} — المشاركين هيبقوا عليهم نصيبهم ليك.'
                                  : 'هتأكد إن نصيبك ${wMoney(mine?['allocated'])} وهيبقى عليك لـ ${wMap(s['payer'])['name']}.',
                              ok: 'تأكيد', color: Ar.green, icon: Icons.done_all_rounded);
                          if (ok) await _run('confirm', {}, 'اتأكد ✅');
                        },
                  icon: const Icon(Icons.done_all_rounded),
                  label: Text(iAmPayer ? 'أكّد إني دفعت' : 'أكّد نصيبي'),
                ),
              if (a['canReject'] == true)
                OutlinedButton.icon(
                  style: OutlinedButton.styleFrom(foregroundColor: Ar.red.shade400),
                  onPressed: _busy
                      ? null
                      : () async {
                          final why = await walletAskText(context, iAmPayer ? 'رفض الفاتورة' : 'رفض نصيبي',
                              message: iAmPayer ? 'لو رفضت، الفاتورة كلها هتترفض.' : null, ok: 'رفض', color: Ar.red);
                          if (why != null) await _run('reject', {'reason': why}, 'اترفض');
                        },
                  icon: const Icon(Icons.thumb_down_rounded),
                  label: const Text('رفض'),
                ),
              if (a['canCancel'] == true)
                OutlinedButton.icon(
                  style: OutlinedButton.styleFrom(foregroundColor: Ar.red.shade400),
                  onPressed: _busy
                      ? null
                      : () async {
                          final why = await walletAskText(context, 'إلغاء الفاتورة المشتركة',
                              message: 'كل المديونيات اللي طلعت منها هتتلغي (لو مفيش عليها سداد متأكد).', ok: 'إلغاء', color: Ar.red);
                          if (why != null) await _run('cancel', {'reason': why}, 'اتلغت الفاتورة');
                        },
                  icon: const Icon(Icons.block_rounded),
                  label: const Text('إلغاء الفاتورة'),
                ),
            ]),
          walletSection(isDark, 'المشاركين'),
          for (final p in parts)
            Builder(builder: (_) {
              final st = walletStatus(wStr(p['status']));
              final txId = wStr(p['transactionId']);
              return Container(
                margin: const EdgeInsets.only(bottom: 8),
                padding: const EdgeInsets.all(12),
                decoration: JphUi.box(isDark),
                child: InkWell(
                  onTap: txId.isEmpty
                      ? null
                      : () async {
                          await Navigator.of(context).push(MaterialPageRoute(builder: (_) => WalletDebtDetailsPage(id: txId)));
                          if (mounted) _load();
                        },
                  child: Row(children: [
                    JphUi.personAvatar(wStr(wMap(p['employee'])['name']), null, size: 36),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                        Text('${wMap(p['employee'])['name']}${p['isMe'] == true ? ' (أنا)' : ''}',
                            style: TextStyle(fontWeight: FontWeight.w800, color: JphUi.text(isDark))),
                        Text(p['isPayer'] == true ? 'دفع الفاتورة — نصيبه ${wMoney(p['allocated'])}' : 'نصيبه ${wMoney(p['allocated'])}'
                            '${p['remaining'] == null ? '' : ' — المتبقي ${wMoney(p['remaining'])}'}',
                            style: TextStyle(fontSize: 12.5, color: JphUi.sub(isDark))),
                        if (wStr(p['rejectionReason']).isNotEmpty)
                          Text('سبب الرفض: ${p['rejectionReason']}', style: TextStyle(fontSize: 12, color: Ar.red.shade400)),
                      ]),
                    ),
                    JphUi.chip(p['isPayer'] == true && p['status'] == 'confirmed' ? 'أكّد الدفع' : st.$1, st.$2),
                  ]),
                ),
              );
            }),
          if (wList(s['attachments']).isNotEmpty) ...[
            walletSection(isDark, 'الإيصالات'),
            for (final att in wList(s['attachments']))
              ListTile(
                leading: Icon(att['mime'] == 'application/pdf' ? Icons.picture_as_pdf_rounded : Icons.image_rounded, color: JphUi.primary(isDark)),
                title: Text(wStr(att['fileName']), style: TextStyle(color: JphUi.text(isDark))),
                onTap: () => openWalletAttachment(context, att),
              ),
          ],
          walletSection(isDark, 'السجل'),
          _card(isDark, [walletHistory(isDark, wList(s['history']))]),
        ]),
      ),
    );
  }
}
