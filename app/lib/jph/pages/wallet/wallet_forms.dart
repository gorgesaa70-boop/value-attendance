import 'package:flutter/material.dart' hide Text;
import 'package:provider/provider.dart';

import '../../services/app_controller.dart';
import '../../services/jph_bridge.dart';
import '../../widgets/glass_ui.dart';
import '../../widgets/jph_form_ui.dart';
import '../exclusive/unit_files.dart' show PickedUnitFile;
import 'wallet_common.dart';
import 'wallet_details.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

Widget _label(bool isDark, String t) => Padding(
      padding: const EdgeInsets.fromLTRB(4, 14, 4, 6),
      child: Text(t, style: TextStyle(fontWeight: FontWeight.w800, color: JphUi.text(isDark))),
    );

Widget _categoryChips(bool isDark, String selected, ValueChanged<String> onPick) => Wrap(spacing: 8, runSpacing: 8, children: [
      for (final e in walletCategories.entries)
        ChoiceChip(
          selected: selected == e.key,
          onSelected: (_) => onPick(e.key),
          avatar: Icon(walletCategoryIcons[e.key], size: 18, color: selected == e.key ? Colors.white : JphUi.primary(isDark)),
          label: Text(e.value, style: TextStyle(fontWeight: FontWeight.w700, color: selected == e.key ? Colors.white : JphUi.text(isDark))),
          selectedColor: JphUi.primary(isDark),
          showCheckmark: false,
        ),
    ]);

Widget _saveButton(bool isDark, String label, bool busy, VoidCallback onPressed) => SizedBox(
      height: 54,
      child: ElevatedButton(
        onPressed: busy ? null : onPressed,
        style: ElevatedButton.styleFrom(backgroundColor: JphUi.primary(isDark), foregroundColor: Colors.white,
            shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16))),
        child: busy
            ? const SizedBox(width: 22, height: 22, child: CircularProgressIndicator(strokeWidth: 2.5, color: Colors.white))
            : Text(label, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w800)),
      ),
    );

/// «طلب سلفة» (kind loan_request: I ask a coworker to lend me) and «تسجيل مديونية» (kind debt_record: someone paid for me,
/// or I paid for someone). The other person confirms before it counts.
class WalletDebtFormPage extends StatefulWidget {
  final String kind;
  const WalletDebtFormPage({super.key, required this.kind});

  @override
  State<WalletDebtFormPage> createState() => _WalletDebtFormPageState();
}

class _WalletDebtFormPageState extends State<WalletDebtFormPage> {
  final _amount = TextEditingController();
  final _desc = TextEditingController();
  Map<String, dynamic>? _person;
  late String _category = widget.kind == 'loan_request' ? 'personal_loan' : 'food';
  // debt_record: «أنا دفعت عنه» (I am the creditor) or «هو دفع عني» (I am the debtor)
  String _myRole = 'creditor';
  DateTime _expense = DateTime.now();
  DateTime? _due;
  bool _remindCreditor = true;
  PickedUnitFile? _file;
  bool _busy = false;
  // one key per form: a second tap / a retry after a lost answer returns the same record
  final String _ref = WalletApi.newRef();

  bool get _loan => widget.kind == 'loan_request';
  bool get _iAmCreditor => !_loan && _myRole == 'creditor';

  Future<void> _submit() async {
    final amount = wParseAmount(_amount.text);
    if (_person == null) return JphUi.toast(context, {'success': false, 'message': 'اختار الشخص'});
    if (amount == null) return JphUi.toast(context, {'success': false, 'message': 'اكتب مبلغ صحيح (أكبر من صفر)'});
    final name = wStr(_person!['name']);
    final money = wMoney(amount);
    final sentence = _loan ? 'هتطلب سلفة $money من $name. أول ما يوافق هتبقى عليك ليه.'
        : _iAmCreditor ? '$name هيبقى عليه ليك $money بعد ما يأكد.' : 'هتبقى عليك لـ $name $money بعد ما يأكد.';
    final ok = await walletConfirm(context, _loan ? 'تأكيد طلب السلفة' : 'تأكيد تسجيل المديونية', sentence,
        ok: 'إرسال', icon: Icons.send_rounded);
    if (!ok || !mounted) return;
    setState(() => _busy = true);
    final r = await WalletApi.post('/wallet/transactions', {
      'kind': widget.kind,
      'counterpartyId': _person!['id'],
      if (!_loan) 'myRole': _myRole,
      'amount': amount,
      'category': _category,
      'description': _desc.text.trim(),
      if (!_loan) 'expenseDate': wIsoDate(_expense),
      if (_due != null) 'dueDate': wIsoDate(_due!),
      if (_iAmCreditor) 'remindCreditor': _remindCreditor,
      if (_file != null) 'attachment': WalletApi.attachment(_file!),
      'clientRef': _ref,
    }, ok: _loan ? 'اتبعت طلب السلفة ✅' : 'اتسجلت المديونية ✅ — مستنية التأكيد');
    if (!mounted) return;
    setState(() => _busy = false);
    JphUi.toast(context, r);
    if (r['success'] == true) {
      final id = wStr(wMap(r['transaction'])['id']);
      Navigator.of(context).pushReplacement(MaterialPageRoute(builder: (_) => WalletDebtDetailsPage(id: id)));
    }
  }

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    final now = DateTime.now();
    final today = DateTime(now.year, now.month, now.day);
    return WalletScaffold(
      title: _loan ? 'طلب سلفة' : 'تسجيل مديونية',
      child: ListView(padding: const EdgeInsets.fromLTRB(16, 4, 16, 40), children: [
        Text(_loan ? 'اطلب من زميل يسلّفك مبلغ — الطلب بيوصله ولازم يوافق.' : 'سجّل مصروف دفعه حد عن حد — الطرف التاني لازم يأكد قبل ما يتحسب.',
            textAlign: TextAlign.center, style: TextStyle(color: JphUi.sub(isDark), fontWeight: FontWeight.w600)),
        if (!_loan) ...[
          _label(isDark, 'مين دفع؟'),
          JphUi.tabs(isDark, const [('أنا دفعت عنه', Icons.call_received_rounded), ('هو دفع عني', Icons.call_made_rounded)],
              _myRole == 'creditor' ? 0 : 1, (i) => setState(() => _myRole = i == 0 ? 'creditor' : 'debtor')),
        ],
        _label(isDark, _loan ? 'هتطلب من مين؟' : 'الشخص التاني'),
        JphUi.picker(
          isDark: isDark,
          icon: Icons.person_search_rounded,
          iconColor: JphUi.primary(isDark),
          label: 'الشخص',
          value: _person == null ? 'اختار' : wStr(_person!['name']),
          onTap: () async {
            final p = await pickWalletPerson(context, isDark, exclude: {JphBridge.myId});
            if (p != null && mounted) setState(() => _person = p);
          },
        ),
        _label(isDark, 'المبلغ'),
        JphUi.input(isDark: isDark, label: 'المبلغ بالجنيه *', controller: _amount, number: true, icon: Icons.payments_rounded, suffix: 'جنيه'),
        _label(isDark, 'النوع'),
        _categoryChips(isDark, _category, (k) => setState(() => _category = k)),
        _label(isDark, 'الوصف'),
        JphUi.input(isDark: isDark, label: 'وصف (اختياري)', controller: _desc, icon: Icons.notes_rounded, big: false,
            hint: _loan ? 'محتاجها في إيه؟' : 'مثلاً: غدا يوم الخميس'),
        if (!_loan) ...[
          _label(isDark, 'تاريخ المصروف'),
          JphUi.picker(
            isDark: isDark, icon: Icons.event_rounded, iconColor: Ar.info, label: 'التاريخ', value: wDate(wIsoDate(_expense)),
            onTap: () async {
              final d = await walletPickDate(context, initial: _expense, first: today.subtract(const Duration(days: 365)), last: today);
              if (d != null && mounted) setState(() => _expense = d);
            },
          ),
        ],
        _label(isDark, 'ميعاد السداد (اختياري)'),
        Row(children: [
          Expanded(
            child: JphUi.picker(
              isDark: isDark, icon: Icons.event_available_rounded, iconColor: Ar.amber, label: 'ميعاد السداد',
              value: _due == null ? 'بدون ميعاد' : wDate(wIsoDate(_due!)),
              onTap: () async {
                final d = await walletPickDate(context, initial: _due ?? today.add(const Duration(days: 7)), first: today,
                    last: today.add(const Duration(days: 365 * 3)));
                if (d != null && mounted) setState(() => _due = d);
              },
            ),
          ),
          if (_due != null) IconButton(tooltip: txs('بدون ميعاد'), onPressed: () => setState(() => _due = null), icon: const Icon(Icons.close_rounded)),
        ]),
        if (_iAmCreditor && _due != null)
          SwitchListTile(
            value: _remindCreditor,
            onChanged: (v) => setState(() => _remindCreditor = v),
            title: Text('فكّرني لو الميعاد عدّى', style: TextStyle(fontWeight: FontWeight.w700, color: JphUi.text(isDark))),
          ),
        const SizedBox(height: 12),
        walletAttachmentField(context, isDark, _file, (f) => setState(() => _file = f)),
        const SizedBox(height: 20),
        _saveButton(isDark, _loan ? 'إرسال الطلب' : 'تسجيل', _busy, _submit),
      ]),
    );
  }
}

/// «مصاريف مشتركة»: one bill, who paid it, who shares it (equal split or custom amounts). Every participant confirms his
/// own share; the payer confirms he paid when someone else entered the bill.
class WalletSharedFormPage extends StatefulWidget {
  const WalletSharedFormPage({super.key});

  @override
  State<WalletSharedFormPage> createState() => _WalletSharedFormPageState();
}

class _WalletSharedFormPageState extends State<WalletSharedFormPage> {
  final _total = TextEditingController();
  final _desc = TextEditingController();
  String _category = 'food';
  bool _custom = false;
  // participants in order: me first
  late final List<Map<String, dynamic>> _people = [
    {'id': JphBridge.myId, 'name': JphBridge.session.name, 'me': true},
  ];
  final Map<String, TextEditingController> _amounts = {};
  String _payer = JphBridge.myId;
  DateTime _date = DateTime.now();
  DateTime? _due;
  PickedUnitFile? _file;
  bool _busy = false;
  final String _ref = WalletApi.newRef();

  TextEditingController _ctl(String id) => _amounts.putIfAbsent(id, () => TextEditingController());

  /// the same split the server makes: whole piastres, the leftover piastres one each to the first people of the list
  List<int>? _equalPiastres() {
    final t = wParseAmount(_total.text);
    if (t == null || _people.isEmpty) return null;
    final total = (t * 100).round();
    final base = total ~/ _people.length;
    final extra = total - base * _people.length;
    return [for (var i = 0; i < _people.length; i++) base + (i < extra ? 1 : 0)];
  }

  int? _customSumPiastres() {
    var sum = 0;
    for (final p in _people) {
      final txt = _ctl(wStr(p['id'])).text.trim();
      if (txt.isEmpty) continue;
      final v = wParseAmount(txt);
      if (v == null) return null;
      sum += (v * 100).round();
    }
    return sum;
  }

  Future<void> _addPerson(bool isDark) async {
    final p = await pickWalletPerson(context, isDark, exclude: _people.map((x) => wStr(x['id'])).toSet(), title: 'ضيف مشارك');
    if (p != null && mounted) setState(() => _people.add(p));
  }

  Future<void> _submit() async {
    final total = wParseAmount(_total.text);
    if (total == null) return JphUi.toast(context, {'success': false, 'message': 'اكتب إجمالي الفاتورة'});
    final debtors = _people.where((p) => wStr(p['id']) != _payer).toList();
    if (debtors.isEmpty) return JphUi.toast(context, {'success': false, 'message': 'ضيف مشارك واحد على الأقل غير اللي دفع'});
    final parts = <Map<String, dynamic>>[];
    if (_custom) {
      for (final p in _people) {
        final id = wStr(p['id']);
        final v = wParseAmount(_ctl(id).text);
        if (v == null && id != _payer) return JphUi.toast(context, {'success': false, 'message': 'اكتب نصيب ${p['name']}'});
        parts.add({'employeeId': id, 'amount': v ?? 0});
      }
      final sum = _customSumPiastres() ?? -1;
      if (sum != (total * 100).round()) {
        return JphUi.toast(context, {'success': false, 'message': 'مجموع الأنصبة (${wMoney(sum / 100)}) لازم يساوي الإجمالي (${wMoney(total)})'});
      }
    } else {
      for (final p in _people) {
        parts.add({'employeeId': wStr(p['id'])});
      }
    }
    final payerName = wStr(_people.firstWhere((p) => wStr(p['id']) == _payer, orElse: () => {'name': ''})['name']);
    final ok = await walletConfirm(context, 'تأكيد المصاريف المشتركة',
        'فاتورة ${wMoney(total)} دفعها $payerName — ${debtors.length} مشارك هيبقى عليهم نصيبهم ليه بعد ما كل واحد يأكد.',
        ok: 'تسجيل', icon: Icons.groups_rounded);
    if (!ok || !mounted) return;
    setState(() => _busy = true);
    final r = await WalletApi.post('/wallet/shared-expenses', {
      'totalAmount': total,
      'payerId': _payer,
      'splitMode': _custom ? 'custom' : 'equal',
      'participants': parts,
      'category': _category,
      'description': _desc.text.trim(),
      'expenseDate': wIsoDate(_date),
      if (_due != null) 'dueDate': wIsoDate(_due!),
      if (_file != null) 'attachment': WalletApi.attachment(_file!),
      'clientRef': _ref,
    }, ok: 'اتسجلت المصاريف المشتركة ✅');
    if (!mounted) return;
    setState(() => _busy = false);
    JphUi.toast(context, r);
    if (r['success'] == true) {
      final id = wStr(wMap(r['sharedExpense'])['id']);
      Navigator.of(context).pushReplacement(MaterialPageRoute(builder: (_) => WalletSharedDetailsPage(id: id)));
    }
  }

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    final now = DateTime.now();
    final today = DateTime(now.year, now.month, now.day);
    final equal = _equalPiastres();
    final total = wParseAmount(_total.text);
    final customSum = _customSumPiastres();
    return WalletScaffold(
      title: 'مصاريف مشتركة',
      child: ListView(padding: const EdgeInsets.fromLTRB(16, 4, 16, 40), children: [
        Text('قسّم فاتورة على الزملاء: كل واحد بيأكد نصيبه، وبعدها يبقى عليه للي دفع.',
            textAlign: TextAlign.center, style: TextStyle(color: JphUi.sub(isDark), fontWeight: FontWeight.w600)),
        _label(isDark, 'إجمالي الفاتورة'),
        JphUi.input(isDark: isDark, label: 'الإجمالي بالجنيه *', controller: _total, number: true, icon: Icons.receipt_long_rounded,
            suffix: 'جنيه', onChanged: (_) => setState(() {})),
        _label(isDark, 'الوصف'),
        JphUi.input(isDark: isDark, label: 'وصف (اختياري)', controller: _desc, icon: Icons.notes_rounded, big: false, hint: 'مثلاً: غدا الفريق'),
        _label(isDark, 'النوع'),
        _categoryChips(isDark, _category, (k) => setState(() => _category = k)),
        _label(isDark, 'المشاركين (${_people.length})'),
        for (var i = 0; i < _people.length; i++)
          Builder(builder: (_) {
            final p = _people[i];
            final id = wStr(p['id']);
            final isPayer = id == _payer;
            return Container(
              margin: const EdgeInsets.only(bottom: 8),
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              decoration: JphUi.box(isDark),
              child: Row(children: [
                JphUi.personAvatar(wStr(p['name']), null, size: 36),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    Text(p['me'] == true ? '${p['name']} (أنا)' : wStr(p['name']),
                        style: TextStyle(fontWeight: FontWeight.w800, color: JphUi.text(isDark))),
                    if (isPayer) JphUi.chip('هو اللي دفع', Ar.green),
                  ]),
                ),
                if (_custom)
                  SizedBox(
                    width: 110,
                    child: TextField(
                      controller: _ctl(id),
                      keyboardType: const TextInputType.numberWithOptions(decimal: true),
                      textAlign: TextAlign.center,
                      onChanged: (_) => setState(() {}),
                      decoration: InputDecoration(labelText: txs('نصيبه'), hintText: txs(isPayer ? 'نصيبه (0 لو مشاركش)' : 'نصيبه'), isDense: true),
                    ),
                  )
                else
                  Text(equal == null ? '—' : wMoney(equal[i] / 100), style: TextStyle(fontWeight: FontWeight.w900, color: JphUi.text(isDark))),
                if (p['me'] != true)
                  IconButton(
                    tooltip: txs('شيل'),
                    onPressed: () => setState(() {
                      _people.removeAt(i);
                      if (_payer == id) _payer = JphBridge.myId;
                    }),
                    icon: Icon(Icons.remove_circle_outline_rounded, color: Ar.red.shade400),
                  ),
              ]),
            );
          }),
        OutlinedButton.icon(
          onPressed: () => _addPerson(isDark),
          icon: const Icon(Icons.person_add_alt_1_rounded),
          label: const Text('ضيف مشارك'),
        ),
        _label(isDark, 'مين دفع الفاتورة؟'),
        Wrap(spacing: 8, runSpacing: 8, children: [
          for (final p in _people)
            ChoiceChip(
              selected: _payer == wStr(p['id']),
              onSelected: (_) => setState(() => _payer = wStr(p['id'])),
              label: Text(p['me'] == true ? 'أنا' : wStr(p['name']),
                  style: TextStyle(fontWeight: FontWeight.w700, color: _payer == wStr(p['id']) ? Colors.white : JphUi.text(isDark))),
              selectedColor: Ar.green.shade600,
              showCheckmark: false,
            ),
        ]),
        if (_payer != JphBridge.myId)
          Padding(
            padding: const EdgeInsets.only(top: 6),
            child: Text('اللي دفع هيوصله طلب يأكد إنه دفع الفاتورة.', style: TextStyle(fontSize: 12, color: JphUi.sub(isDark))),
          ),
        _label(isDark, 'طريقة التقسيم'),
        JphUi.tabs(isDark, const [('بالتساوي', Icons.drag_handle_rounded), ('مبالغ مختلفة', Icons.tune_rounded)], _custom ? 1 : 0,
            (i) => setState(() => _custom = i == 1)),
        if (_custom && total != null)
          Padding(
            padding: const EdgeInsets.only(top: 8),
            child: Text(
              customSum == null ? 'في مبلغ مكتوب غلط'
                  : customSum == (total * 100).round() ? 'المجموع مظبوط ✅'
                  : 'المجموع ${wMoney(customSum / 100)} — ${customSum < (total * 100).round() ? 'ناقص' : 'زيادة'} ${wMoney(((total * 100).round() - customSum).abs() / 100)}',
              style: TextStyle(fontWeight: FontWeight.w800,
                  color: customSum != null && customSum == (total * 100).round() ? Ar.green.shade600 : Ar.red.shade400),
            ),
          ),
        if (!_custom && equal != null && equal.toSet().length > 1)
          Padding(
            padding: const EdgeInsets.only(top: 8),
            child: Text('القروش الزيادة بتتوزع على أول المشاركين عشان المجموع يطلع مظبوط.', style: TextStyle(fontSize: 12, color: JphUi.sub(isDark))),
          ),
        _label(isDark, 'تاريخ الفاتورة'),
        JphUi.picker(
          isDark: isDark, icon: Icons.event_rounded, iconColor: Ar.info, label: 'التاريخ', value: wDate(wIsoDate(_date)),
          onTap: () async {
            final d = await walletPickDate(context, initial: _date, first: today.subtract(const Duration(days: 365)), last: today);
            if (d != null && mounted) setState(() => _date = d);
          },
        ),
        _label(isDark, 'ميعاد السداد (اختياري)'),
        Row(children: [
          Expanded(
            child: JphUi.picker(
              isDark: isDark, icon: Icons.event_available_rounded, iconColor: Ar.amber, label: 'ميعاد السداد',
              value: _due == null ? 'بدون ميعاد' : wDate(wIsoDate(_due!)),
              onTap: () async {
                final d = await walletPickDate(context, initial: _due ?? today.add(const Duration(days: 7)), first: today,
                    last: today.add(const Duration(days: 365 * 3)));
                if (d != null && mounted) setState(() => _due = d);
              },
            ),
          ),
          if (_due != null) IconButton(tooltip: txs('بدون ميعاد'), onPressed: () => setState(() => _due = null), icon: const Icon(Icons.close_rounded)),
        ]),
        const SizedBox(height: 12),
        walletAttachmentField(context, isDark, _file, (f) => setState(() => _file = f)),
        const SizedBox(height: 20),
        _saveButton(isDark, 'تسجيل الفاتورة', _busy, _submit),
      ]),
    );
  }
}
