import 'dart:convert';
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/material.dart' hide Text;
import 'package:provider/provider.dart';

import '../../../core/save_file.dart';
import '../../services/api_service.dart';
import '../../services/app_controller.dart';
import '../../services/jph_bridge.dart';
import '../../services/uuid_v4.dart';
import '../../widgets/app_background.dart';
import '../../widgets/glass_dialog.dart';
import '../../widgets/glass_ui.dart';
import '../../widgets/jph_form_ui.dart';
import '../../widgets/side_sheet.dart';
import '../exclusive/unit_files.dart' show PickedUnitFile, pickUnitFile;
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

/// المحفظة الداخلية (Internal Wallet): shared helpers of the wallet screens.
///
/// It is a personal ledger between coworkers — never the company's money. Every figure comes from the server (debts both
/// sides confirmed, minus repayments the creditor confirmed); the screens only show what the API answers and offer the
/// actions it says are allowed (`actions` of a debt), and the API checks every rule again.
class WalletApi {
  WalletApi._();

  static Future<Map<String, dynamic>> get(String path, [Map<String, Object?> query = const {}]) =>
      ApiService.post({'action': 'cash_get', 'path': path, 'query': query});

  static Future<Map<String, dynamic>> post(String path, Map<String, dynamic> body, {String ok = 'تم ✅', String? method}) =>
      ApiService.post({'action': 'cash_post', 'path': path, 'body': body, 'ok': ok, if (method != null) 'method': method});

  /// an idempotency key: one per form, so a double tap or a retry after a lost answer never makes a second record
  static String newRef() => uuidV4();

  /// a receipt as the API takes it
  static Map<String, dynamic> attachment(PickedUnitFile f) => {'data': base64Encode(f.bytes), 'name': f.name};

  static List<Map<String, dynamic>>? _people;

  /// coworkers one can pick (id + name), read once per opening of a form
  static Future<List<Map<String, dynamic>>> people({bool refresh = false}) async {
    if (_people != null && !refresh) return _people!;
    final r = await get('/wallet/people');
    if (r['success'] != true) return const [];
    _people = wList(r['people']);
    return _people!;
  }
}

const walletCategories = <String, String>{
  'food': 'أكل',
  'drinks': 'قهوة ومشروبات',
  'personal_loan': 'سلفة شخصية',
  'shared_purchase': 'مشتريات مشتركة',
  'transport': 'مواصلات',
  'other': 'أخرى',
};

const walletCategoryIcons = <String, IconData>{
  'food': Icons.restaurant_rounded,
  'drinks': Icons.local_cafe_rounded,
  'personal_loan': Icons.handshake_rounded,
  'shared_purchase': Icons.shopping_bag_rounded,
  'transport': Icons.directions_car_rounded,
  'other': Icons.more_horiz_rounded,
};

List<Map<String, dynamic>> wList(Object? v) =>
    ((v is List) ? v : const []).whereType<Map>().map((m) => m.cast<String, dynamic>()).toList();
Map<String, dynamic> wMap(Object? v) => v is Map ? v.cast<String, dynamic>() : <String, dynamic>{};
num wNum(Object? v) => v is num ? v : (num.tryParse('${v ?? ''}') ?? 0);
String wStr(Object? v) => v == null ? '' : '$v';

/// «250 جنيه» (EGP)
String wMoney(Object? v) => JphUi.money(wNum(v));

/// 'YYYY-MM-DD' (or an ISO time) → «12/3/2026»
String wDate(Object? v) {
  final s = wStr(v);
  if (s.isEmpty) return '—';
  final d = DateTime.tryParse(s.length == 10 ? '${s}T00:00:00' : s);
  if (d == null) return s;
  final l = s.length == 10 ? d : d.toLocal();
  return '${l.day}/${l.month}/${l.year}';
}

String wDateTime(Object? v) {
  final d = DateTime.tryParse(wStr(v))?.toLocal();
  if (d == null) return '—';
  return '${d.day}/${d.month}/${d.year} ${d.hour.toString().padLeft(2, '0')}:${d.minute.toString().padLeft(2, '0')}';
}

String wIsoDate(DateTime d) => '${d.year}-${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}';

/// what the person typed (Arabic or English digits, «,» / «٫») → a number, or null
num? wParseAmount(String s) {
  const ar = '٠١٢٣٤٥٦٧٨٩';
  var t = s.trim();
  for (var i = 0; i < 10; i++) {
    t = t.replaceAll(ar[i], '$i');
  }
  t = t.replaceAll('٫', '.').replaceAll(',', '').replaceAll('٬', '');
  final n = num.tryParse(t);
  if (n == null || n <= 0) return null;
  // at most two decimals (piastres)
  return (n * 100).round() / 100;
}

/// a debt's state for the person looking at it: the label, the colour and the icon
(String, Color, IconData) walletStatus(String? s) => switch (s) {
      'awaiting_me' => ('مستني ردّك', Ar.amber, Icons.notifications_active_rounded),
      'awaiting_other' || 'pending' => ('انتظار التأكيد', Ar.amber, Icons.hourglass_top_rounded),
      'active' => ('شغالة', Ar.info, Icons.timelapse_rounded),
      'partially_repaid' => ('اتسدد جزء', Ar.info, Icons.pie_chart_rounded),
      'overdue' => ('متأخر', Ar.red, Icons.warning_amber_rounded),
      'settled' => ('مسدد', Ar.green, Icons.check_circle_rounded),
      'rejected' => ('مرفوض', Ar.red, Icons.cancel_rounded),
      'cancelled' => ('ملغي', Ar.grey, Icons.block_rounded),
      'confirmed' => ('متأكد', Ar.green, Icons.check_circle_rounded),
      _ => ('انتظار التأكيد', Ar.amber, Icons.hourglass_top_rounded),
    };

(String, Color) repaymentStatus(String? s) => switch (s) {
      'confirmed' => ('متأكد', Ar.green),
      'rejected' => ('مرفوض', Ar.red),
      'cancelled' => ('ملغي', Ar.grey),
      _ => ('انتظار التأكيد', Ar.amber),
    };

/// the wallet's page frame: background, RTL, header with back button and an optional action
class WalletScaffold extends StatelessWidget {
  final String title;
  final Widget child;
  final Widget? action;
  const WalletScaffold({super.key, required this.title, required this.child, this.action});

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    return AppBackground(
      child: Directionality(
        textDirection: ui.TextDirection.rtl,
        child: Scaffold(
          backgroundColor: Colors.transparent,
          body: SafeArea(
            child: Column(children: [
              JphUi.header(context, isDark: isDark, isRTL: true, title: title, action: action),
              Expanded(child: child),
            ]),
          ),
        ),
      ),
    );
  }
}

/// a section title inside a wallet page
Widget walletSection(bool isDark, String title, {String? trailing, VoidCallback? onTap}) => Padding(
      padding: const EdgeInsets.fromLTRB(4, 18, 4, 8),
      child: Row(children: [
        Expanded(child: Text(title, style: TextStyle(fontSize: 16, fontWeight: FontWeight.w900, color: JphUi.text(isDark)))),
        if (trailing != null && onTap != null)
          TextButton(onPressed: onTap, child: Text(trailing, style: TextStyle(fontWeight: FontWeight.w800, color: JphUi.primary(isDark)))),
      ]),
    );

Widget walletEmpty(bool isDark, String message, {IconData icon = Icons.inbox_rounded}) => Padding(
      padding: const EdgeInsets.symmetric(vertical: 28, horizontal: 16),
      child: Column(children: [
        Icon(icon, size: 42, color: JphUi.sub(isDark)),
        const SizedBox(height: 8),
        Text(message, textAlign: TextAlign.center, style: TextStyle(color: JphUi.sub(isDark), fontWeight: FontWeight.w700)),
      ]),
    );

/// one debt in a list: who, what, how much is left, and its state
class WalletTxTile extends StatelessWidget {
  final Map<String, dynamic> tx;
  final bool isDark;
  final VoidCallback onTap;
  const WalletTxTile({super.key, required this.tx, required this.isDark, required this.onTap});

  @override
  Widget build(BuildContext context) {
    final owed = tx['direction'] == 'owed_to_me';
    final other = wStr(wMap(tx['counterparty'])['name']);
    final st = walletStatus(wStr(tx['displayStatus']));
    final color = owed ? Ar.green.shade600 : Ar.red.shade400;
    final closed = ['settled', 'rejected', 'cancelled'].contains(tx['status']);
    final desc = wStr(tx['description']);
    return GestureDetector(
      onTap: onTap,
      child: Container(
        margin: const EdgeInsets.only(bottom: 10),
        padding: const EdgeInsets.all(14),
        decoration: JphUi.box(isDark),
        child: Row(children: [
          JphUi.iconTile(isDark, owed ? Icons.call_received_rounded : Icons.call_made_rounded, color),
          const SizedBox(width: 12),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(owed ? 'ليك عند $other' : 'عليك لـ $other',
                  maxLines: 1, overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: 15, fontWeight: FontWeight.w900, color: JphUi.text(isDark))),
              const SizedBox(height: 3),
              Text('${wStr(tx['categoryAr'])}${desc.isEmpty ? '' : ' — $desc'}',
                  maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12.5, color: JphUi.sub(isDark))),
              const SizedBox(height: 6),
              Wrap(spacing: 6, runSpacing: 4, children: [
                JphUi.chip(st.$1, st.$2),
                if (tx['dueDate'] != null && !closed) JphUi.chip('الميعاد ${wDate(tx['dueDate'])}', Ar.grey),
                if (tx['kind'] == 'shared_expense') JphUi.chip('مصاريف مشتركة', Ar.tan),
              ]),
            ]),
          ),
          const SizedBox(width: 8),
          Column(crossAxisAlignment: CrossAxisAlignment.end, children: [
            Text(wMoney(closed ? tx['amount'] : tx['remaining']),
                style: TextStyle(fontSize: 16, fontWeight: FontWeight.w900, color: closed ? JphUi.sub(isDark) : color)),
            if (!closed && wNum(tx['repaid']) > 0)
              Text('من ${wMoney(tx['amount'])}', style: TextStyle(fontSize: 11.5, color: JphUi.sub(isDark))),
            if (!closed) Text('المتبقي', style: TextStyle(fontSize: 11, color: JphUi.sub(isDark))),
          ]),
        ]),
      ),
    );
  }
}

/// a reason / text the person must type (cancel, reject, settle, comment) — null when he closed it
Future<String?> walletAskText(BuildContext context, String title, {String hint = 'اكتب السبب', int min = 3, String ok = 'تأكيد',
    Color? color, String? message}) {
  final c = TextEditingController();
  return showDialog<String>(
    context: context,
    builder: (ctx) => StatefulBuilder(builder: (ctx, set) {
      final valid = c.text.trim().length >= min;
      return Directionality(
        textDirection: ui.TextDirection.rtl,
        child: GlassAlertDialog(
          title: Text(title),
          content: Column(mainAxisSize: MainAxisSize.min, children: [
            if (message != null) Padding(padding: const EdgeInsets.only(bottom: 10), child: Text(message, textAlign: TextAlign.center)),
            TextField(
              controller: c,
              autofocus: true,
              maxLines: 3,
              minLines: 1,
              maxLength: 500,
              onChanged: (_) => set(() {}),
              decoration: InputDecoration(hintText: txs(hint)),
            ),
          ]),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('رجوع')),
            FilledButton(
              style: FilledButton.styleFrom(backgroundColor: color ?? Ar.accent),
              onPressed: valid ? () => Navigator.pop(ctx, c.text.trim()) : null,
              child: Text(ok),
            ),
          ],
        ),
      );
    }),
  );
}

/// «متأكد؟» before a sensitive action
Future<bool> walletConfirm(BuildContext context, String title, String message, {String ok = 'تأكيد', Color? color, IconData? icon}) async {
  final yes = await showDialog<bool>(
    context: context,
    builder: (ctx) => Directionality(
      textDirection: ui.TextDirection.rtl,
      child: GlassAlertDialog(
        icon: Icon(icon ?? Icons.help_outline_rounded, color: color ?? Ar.accent, size: 40),
        title: Text(title),
        content: Text(message, textAlign: TextAlign.center),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('رجوع')),
          FilledButton(style: FilledButton.styleFrom(backgroundColor: color ?? Ar.accent), onPressed: () => Navigator.pop(ctx, true), child: Text(ok)),
        ],
      ),
    ),
  );
  return yes == true;
}

/// picks a coworker (search by name); [exclude]: ids not offered
Future<Map<String, dynamic>?> pickWalletPerson(BuildContext context, bool isDark, {Set<String> exclude = const {}, String title = 'اختار الشخص'}) async {
  final all = (await WalletApi.people()).where((p) => !exclude.contains(wStr(p['id']))).toList();
  if (!context.mounted) return null;
  final q = TextEditingController();
  return showAppSheet<Map<String, dynamic>>(
    context: context,
    isScrollControlled: true,
    backgroundColor: Colors.transparent,
    builder: (ctx) => StatefulBuilder(builder: (ctx, set) {
      final s = q.text.trim();
      final list = s.isEmpty ? all : all.where((p) => wStr(p['name']).contains(s)).toList();
      return Directionality(
        textDirection: ui.TextDirection.rtl,
        child: Padding(
          padding: EdgeInsets.only(bottom: MediaQuery.of(ctx).viewInsets.bottom),
          child: Container(
            constraints: BoxConstraints(maxHeight: MediaQuery.of(ctx).size.height * 0.8),
            padding: const EdgeInsets.fromLTRB(16, 12, 16, 16),
            decoration: BoxDecoration(
              color: isDark ? const Color(0xF2262624) : Colors.white,
              borderRadius: const BorderRadius.vertical(top: Radius.circular(26)),
            ),
            child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
              Center(child: Container(width: 44, height: 5, decoration: BoxDecoration(color: Ar.grey.shade400, borderRadius: BorderRadius.circular(4)))),
              const SizedBox(height: 12),
              Text(title, textAlign: TextAlign.center, style: TextStyle(fontSize: 17, fontWeight: FontWeight.w900, color: JphUi.text(isDark))),
              const SizedBox(height: 10),
              TextField(
                controller: q,
                onChanged: (_) => set(() {}),
                decoration: InputDecoration(prefixIcon: const Icon(Icons.search_rounded), hintText: txs('دوّر بالاسم')),
              ),
              const SizedBox(height: 8),
              if (list.isEmpty)
                walletEmpty(isDark, all.isEmpty ? 'مفيش أشخاص متاحين دلوقتي' : 'مفيش اسم بالشكل ده', icon: Icons.person_search_rounded)
              else
                Flexible(
                  child: ListView(shrinkWrap: true, children: [
                    for (final p in list)
                      ListTile(
                        leading: JphUi.personAvatar(wStr(p['name']), null, size: 38),
                        title: Text(wStr(p['name']), style: TextStyle(fontWeight: FontWeight.w800, color: JphUi.text(isDark))),
                        onTap: () => Navigator.pop(ctx, p),
                      ),
                  ]),
                ),
            ]),
          ),
        ),
      );
    }),
  );
}

/// a picked receipt: shown with its name, removable before saving
Widget walletAttachmentField(BuildContext context, bool isDark, PickedUnitFile? file, ValueChanged<PickedUnitFile?> onChanged) {
  return Container(
    padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
    decoration: JphUi.box(isDark),
    child: Row(children: [
      Icon(file == null ? Icons.attach_file_rounded : (file.isPdf ? Icons.picture_as_pdf_rounded : Icons.image_rounded), color: JphUi.primary(isDark)),
      const SizedBox(width: 10),
      Expanded(
        child: Text(file == null ? 'إيصال (اختياري) — صورة أو PDF' : file.name,
            maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontWeight: FontWeight.w700, color: JphUi.text(isDark))),
      ),
      if (file != null)
        IconButton(tooltip: txs('شيل'), onPressed: () => onChanged(null), icon: const Icon(Icons.close_rounded))
      else
        TextButton(
          onPressed: () async {
            final f = await pickUnitFile(context, isDark);
            if (f != null) onChanged(f);
          },
          child: const Text('إرفاق'),
        ),
    ]),
  );
}

/// opens a receipt the person may see (the API checks it): a photo on screen, a PDF saved
Future<void> openWalletAttachment(BuildContext context, Map<String, dynamic> a) async {
  Uint8List bytes;
  try {
    bytes = await JphBridge.api.bytes('/wallet/attachments/${a['id']}');
  } catch (e) {
    if (context.mounted) JphUi.toast(context, {'success': false, 'message': 'مقدرناش نفتح الإيصال — جرّب تاني'});
    return;
  }
  if (!context.mounted) return;
  final name = wStr(a['fileName']).isEmpty ? 'receipt' : wStr(a['fileName']);
  final dot = name.lastIndexOf('.');
  final pdf = wStr(a['mime']) == 'application/pdf';
  Future<void> save() async {
    await saveBytes(dot > 0 ? name.substring(0, dot) : name, dot > 0 ? name.substring(dot + 1) : (pdf ? 'pdf' : 'jpg'), bytes);
    if (context.mounted) JphUi.toast(context, {'success': true, 'message': 'اتحفظ الملف ✅'});
  }

  if (pdf) return save();
  await showDialog<void>(
    context: context,
    builder: (c) => Dialog(
      insetPadding: const EdgeInsets.all(12),
      child: Column(mainAxisSize: MainAxisSize.min, children: [
        Flexible(child: InteractiveViewer(maxScale: 5, child: Image.memory(bytes, fit: BoxFit.contain))),
        OverflowBar(alignment: MainAxisAlignment.end, children: [
          TextButton.icon(onPressed: save, icon: const Icon(Icons.download_rounded), label: const Text('حفظ')),
          TextButton(onPressed: () => Navigator.pop(c), child: const Text('قفل')),
        ]),
      ]),
    ),
  );
}

/// a date from the calendar (null: closed)
Future<DateTime?> walletPickDate(BuildContext context, {DateTime? initial, required DateTime first, required DateTime last}) {
  final now = DateTime.now();
  var init = initial ?? now;
  if (init.isBefore(first)) init = first;
  if (init.isAfter(last)) init = last;
  return showDatePicker(context: context, initialDate: init, firstDate: first, lastDate: last);
}
