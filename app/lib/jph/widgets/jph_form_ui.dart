import 'side_sheet.dart';
import 'package:flutter/material.dart' hide Text;
import 'glass_ui.dart';

import '../pages/attendance/attendance_filters.dart';
import '../theme/app_colors.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

/// The app's own building blocks (same look as "طلب سلفة / مصاريف" and "صرف مالية"):
/// white / glass boxes with radius 20, a 44×44 icon tile, label 14 / value 18, bottom sheets with a handle.
class JphUi {
  /// every card of the app: the «Ardena» glass square (smoked glass in dark, frosted paper in light)
  static BoxDecoration box(bool isDark, {bool border = true}) {
    final g = Glass.panel(isDark, r: 20);
    return border ? g : g.copyWith(border: Border.all(color: Colors.transparent, width: 0));
  }

  static Color text(bool isDark) => isDark ? AppColors.onSurfaceDark : AppColors.onSurfaceLight;
  static Color sub(bool isDark) => isDark ? AppColors.onSurfaceVariantDark : AppColors.onSurfaceVariantLight;
  static Color primary(bool isDark) => isDark ? AppColors.primaryLight : AppColors.primary;

  /// R7: a read that failed for a reason other than permission (no connection, server error) — its message, or null.
  /// A permission refusal (403) keeps each screen's own behaviour (hidden / empty), as before.
  static String? loadError(Map<String, dynamic> r) {
    if (r['success'] != false || r['status'] == 403) return null;
    final m = '${r['message'] ?? ''}'.trim();
    return m.isEmpty ? 'مش متاح دلوقتي' : m;
  }

  /// R7: the failed-read block with «حاول تاني» — the same look the tasks page already uses.
  static Widget loadFailed(String message, VoidCallback onRetry) => Padding(
        padding: const EdgeInsets.all(24),
        child: Column(children: [
          Text(message, textAlign: TextAlign.center, style: TextStyle(color: Ar.red.shade400, fontWeight: FontWeight.w700)),
          const SizedBox(height: 8),
          TextButton.icon(onPressed: onRetry, icon: const Icon(Icons.refresh_rounded), label: const Text('حاول تاني')),
        ]),
      );

  static String money(Object? v) {
    final n = v is num ? v : num.tryParse('${v ?? ''}');
    if (n == null) return '--';
    final fixed = n == n.roundToDouble() ? n.round().toString() : n.toStringAsFixed(2);
    final parts = fixed.split('.');
    final whole = parts[0].replaceAllMapped(RegExp(r'\B(?=(\d{3})+(?!\d))'), (_) => ',');
    return '${parts.length > 1 ? '$whole.${parts[1]}' : whole} جنيه';
  }

  static String pct(Object? v) {
    final n = v is num ? v : num.tryParse('${v ?? ''}');
    if (n == null) return '--';
    var s = n.toStringAsFixed(4);
    s = s.replaceAll(RegExp(r'0+$'), '');
    if (s.endsWith('.')) s = '${s}00';
    if (RegExp(r'\.\d$').hasMatch(s)) s = '${s}0';
    return '$s%';
  }

  static const monthsAr = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
  static String monthAr(String? ym) {
    if (ym == null || ym.length < 7) return '--';
    final m = int.tryParse(ym.substring(5, 7)) ?? 1;
    return '${monthsAr[m - 1]} ${ym.substring(0, 4)}';
  }

  static String date(Object? iso) {
    final d = DateTime.tryParse('${iso ?? ''}')?.toLocal();
    return d == null ? '--' : '${d.day}/${d.month}/${d.year}';
  }

  /// The page header: rounded back button, centred title, optional action on the other side.
  static Widget header(BuildContext context, {required bool isDark, required bool isRTL, required String title, Widget? action}) {
    final t = text(isDark);
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
      child: Row(children: [
        // a home page (the bottom of the stack) has nothing to go back to
        if (!Navigator.canPop(context))
          const SizedBox(width: 46, height: 46)
        else
        GestureDetector(
          onTap: () => Navigator.pop(context),
          child: Container(
            width: 46, height: 46,
            decoration: Glass.panel(isDark, r: 14),
            child: Icon(isRTL ? Icons.arrow_forward_ios_rounded : Icons.arrow_back_ios_rounded, color: t, size: 22),
          ),
        ),
        Expanded(child: Text(title, textAlign: TextAlign.center, style: TextStyle(fontSize: 17, fontWeight: FontWeight.w800, color: t))),
        SizedBox(width: 46, height: 46, child: action),
      ]),
    );
  }

  /// A tappable field that opens a sheet (project, month, status…).
  /// A choice that opens a list / sheet / calendar. 2026-12-08 (owner): drawn like [field] — the login screen's outlined
  /// field — with its name sitting in the border (always up: a picker always shows its value), its icon at the start and
  /// the drop-down arrow at the end.
  static Widget picker({required bool isDark, required IconData icon, required Color iconColor, required String label,
      required String value, required VoidCallback? onTap}) {
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(12),
      child: InputDecorator(
        isEmpty: false,
        decoration: field(isDark, label,
                prefixIcon: Icon(icon, color: iconColor),
                suffixIcon: onTap != null ? Icon(Icons.arrow_drop_down_rounded, color: AppColors.primary, size: 28) : null)
            .copyWith(floatingLabelBehavior: FloatingLabelBehavior.always),
        child: Text(value, maxLines: 2, overflow: TextOverflow.ellipsis,
            style: TextStyle(fontSize: 16, fontWeight: FontWeight.w700, color: text(isDark))),
      ),
    );
  }

  /// A drop-down list (DropdownButtonFormField) drawn like [field]: its name in the border once a value is chosen.
  static Widget dropdown<T>({required bool isDark, required String label, required T? value,
      required List<DropdownMenuItem<T>> items, required ValueChanged<T?>? onChanged, IconData? icon, String? hint, bool dense = false}) {
    return DropdownButtonFormField<T>(
      value: value,
      items: items,
      onChanged: onChanged,
      isExpanded: true,
      icon: Icon(Icons.arrow_drop_down_rounded, color: AppColors.primary, size: 28),
      dropdownColor: isDark ? const Color(0xFF2A2A35) : Colors.white,
      style: TextStyle(fontSize: 16, color: text(isDark)),
      decoration: field(isDark, label, hint: hint, dense: dense,
          prefixIcon: icon == null ? null : Icon(icon, color: isDark ? Colors.white70 : Colors.black54)),
    );
  }

  static Widget iconTile(bool isDark, IconData icon, Color color) => Container(
        width: 44, height: 44,
        decoration: BoxDecoration(borderRadius: BorderRadius.circular(12), color: color.withOpacity(isDark ? 0.2 : 0.1)),
        child: Icon(icon, color: color, size: 22),
      );

  /// THE data-entry field of the app (2026-12-07) — the design of «اسم المستخدم» / «كلمة المرور» on the login screen,
  /// the reference: an outlined field (radius 12, a 2-px primary border while it has the focus, padding 16) whose label
  /// sits inside it while it is empty and moves up into the border, animated, on focus or once it has a value. [hint]
  /// shows only once the label has moved up. A multi-line field keeps its label at the first line.
  static InputDecoration field(bool isDark, String label, {String? hint, Widget? prefixIcon, Widget? suffixIcon, String? suffixText,
      String? prefixText, String? counterText, String? helperText, String? errorText, bool multiline = false, bool dense = false}) {
    return InputDecoration(
      labelText: txs(label),
      hintText: hint == null ? null : txs(hint),
      floatingLabelBehavior: FloatingLabelBehavior.auto,
      alignLabelWithHint: multiline,
      border: OutlineInputBorder(borderRadius: BorderRadius.circular(12), borderSide: BorderSide(color: sub(isDark).withOpacity(0.3))),
      focusedBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(12), borderSide: BorderSide(color: AppColors.primary, width: 2)),
      labelStyle: TextStyle(color: sub(isDark)),
      hintStyle: TextStyle(color: sub(isDark).withOpacity(0.8), fontSize: 14),
      contentPadding: dense ? const EdgeInsets.symmetric(horizontal: 12, vertical: 12) : const EdgeInsets.all(16),
      isDense: dense,
      prefixIcon: prefixIcon,
      suffixIcon: suffixIcon,
      suffixText: suffixText == null ? null : txs(suffixText),
      prefixText: prefixText == null ? null : txs(prefixText),
      counterText: counterText,
      helperText: helperText == null ? null : txs(helperText),
      errorText: errorText,
    );
  }

  /// A number / text field — [field]'s floating label (the label is inside the field until it is used).
  static Widget input({required bool isDark, required String label, required TextEditingController controller,
      String? hint, IconData? icon, bool number = false, ValueChanged<String>? onChanged, String? suffix, bool big = true,
      bool obscure = false, ValueChanged<String>? onSubmitted}) {
    return TextField(
      controller: controller,
      onChanged: onChanged,
      onSubmitted: onSubmitted,
      obscureText: obscure,
      keyboardType: number ? const TextInputType.numberWithOptions(decimal: true) : TextInputType.text,
      decoration: field(isDark, label, hint: hint, suffixText: suffix,
          prefixIcon: icon == null ? null : Icon(icon, color: primary(isDark), size: 22)),
      style: TextStyle(fontSize: big ? 16 : 14.5, fontWeight: FontWeight.w700, color: text(isDark)),
    );
  }

  /// A read-only computed value (the employee can't edit it).
  static Widget readOnly({required bool isDark, required String label, required String value, required IconData icon, Color? color}) {
    final c = color ?? Ar.green;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
      decoration: BoxDecoration(
        color: isDark ? c.withOpacity(0.15) : c.withOpacity(0.07),
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: c.withOpacity(isDark ? 0.5 : 0.35), width: 1.2),
      ),
      child: Row(children: [
        iconTile(isDark, icon, c),
        const SizedBox(width: 12),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.end, children: [
            Row(mainAxisAlignment: MainAxisAlignment.end, children: [
              Icon(Icons.lock_rounded, size: 13, color: sub(isDark)),
              const SizedBox(width: 4),
              Flexible(child: Text(label, style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: sub(isDark)))),
            ]),
            const SizedBox(height: 4),
            (value.endsWith('جنيه') || value.endsWith('%') ? CountUpText(value, style: TextStyle(fontSize: 17, fontWeight: FontWeight.w800, color: text(isDark))) : Text(value, style: TextStyle(fontSize: 17, fontWeight: FontWeight.w800, color: text(isDark)))),
          ]),
        ),
      ]),
    );
  }

  /// The one drop-down list of the app — same look as "نوع الطلب" in طلبات المالية: a floating rounded card with a title,
  /// a close button and each choice as a tile with its icon, the current one ticked.
  /// photo links of employees: key (UUID or employee code) → its photo URL (set once in main()).
  static Future<Map<String, String>> Function(List<String> keys)? photosOf;

  /// [people]: the options are employees (value = their id or code) → each row shows the employee's photo
  /// (or the initials) instead of an icon.
  static Future<T?> sheet<T>(BuildContext context, bool isDark, String title, List<(T, String, IconData?)> options,
      {T? selected, IconData? icon, Color? color, bool people = false}) {
    final photos = people && photosOf != null ? photosOf!(options.map((o) => '${o.$1}').where((k) => k.isNotEmpty).toList()) : null;
    final c = color ?? primary(isDark);
    return showAppSheet<T>(
      context: context,
      backgroundColor: Colors.transparent,
      isScrollControlled: true,
      builder: (ctx) => Directionality(
        textDirection: Directionality.of(context),
        child: Container(
          margin: const EdgeInsets.all(16),
          constraints: BoxConstraints(maxHeight: MediaQuery.of(ctx).size.height * 0.75),
          child: ClipRRect(
            borderRadius: BorderRadius.circular(26),
            child: Container(
              padding: const EdgeInsets.all(18),
              color: isDark ? const Color(0xFF262624) : Colors.white,
              child: Column(mainAxisSize: MainAxisSize.min, children: [
                Row(children: [
                  Icon(icon ?? Icons.list_alt_rounded, color: c, size: 28),
                  Expanded(
                    child: Text(title, textAlign: TextAlign.center,
                        style: TextStyle(fontSize: 17, fontWeight: FontWeight.w900, color: isDark ? Colors.white : Colors.black87)),
                  ),
                  GestureDetector(
                    onTap: () => Navigator.pop(ctx),
                    child: Icon(Icons.close_rounded, color: isDark ? Colors.white70 : Ar.grey.shade600, size: 28),
                  ),
                ]),
                const SizedBox(height: 16),
                if (options.isEmpty)
                  Padding(padding: const EdgeInsets.all(20), child: Text('مفيش اختيارات متاحة', style: TextStyle(color: sub(isDark))))
                else
                  Flexible(
                    child: FutureBuilder<Map<String, String>>(
                      future: photos,
                      builder: (ctx2, snap) => ListView(shrinkWrap: true, children: [
                        for (final o in options)
                          _sheetTile(isDark, o.$2, o.$3 ?? icon ?? Icons.circle_outlined, c, o.$1 == selected && selected != null,
                              () => Navigator.pop(ctx, o.$1),
                              lead: people && (snap.data?.containsKey('${o.$1}') ?? false) ? personAvatar(o.$2, snap.data!['${o.$1}'], size: 44) : null),
                      ]),
                    ),
                  ),
              ]),
            ),
          ),
        ),
      ),
    );
  }

  /// an employee's round photo; the initials on a soft colour when there is none
  static Widget personAvatar(String name, String? url, {double size = 40}) {
    final n = name.split(' — ').first.trim();
    final parts = n.split(RegExp(r'\s+')).where((x) => x.isNotEmpty).toList();
    final ini = parts.isEmpty ? '?' : (parts.length == 1 ? parts.first.characters.first : '${parts.first.characters.first}${parts[1].characters.first}');
    const colors = [Color(0xFFF7C59F), Color(0xFFB8E0D2), Color(0xFFD6C7F7), Color(0xFFF9D976), Color(0xFFA9D6F5), Color(0xFFF4B6C2)];
    final bg = colors[n.codeUnits.fold<int>(0, (a, b) => a + b) % colors.length];
    final fallback = Container(
      width: size,
      height: size,
      alignment: Alignment.center,
      decoration: BoxDecoration(color: bg, shape: BoxShape.circle),
      child: Text(ini, style: TextStyle(fontSize: size * 0.36, fontWeight: FontWeight.w800, color: const Color(0xFF2B2A28))),
    );
    if (url == null || url.isEmpty) return fallback;
    return ClipOval(
      child: Image.network(url, width: size, height: size, fit: BoxFit.cover,
          // decoded at the size it is shown (a full-size camera photo is ~50 MB in memory per avatar)
          cacheWidth: (size * 3).round(), errorBuilder: (_, __, ___) => fallback),
    );
  }

  static Widget _sheetTile(bool isDark, String label, IconData icon, Color c, bool on, VoidCallback onTap, {Widget? lead}) => GestureDetector(
        onTap: onTap,
        child: Container(
          margin: const EdgeInsets.only(bottom: 12),
          padding: const EdgeInsets.all(14),
          decoration: BoxDecoration(
            color: on ? c.withOpacity(isDark ? 0.3 : 0.15) : (isDark ? Colors.white.withOpacity(0.1) : Ar.grey.shade50),
            borderRadius: BorderRadius.circular(16),
            border: Border.all(
                color: on ? c.withOpacity(0.5) : (isDark ? Colors.white.withOpacity(0.2) : Ar.grey.shade300), width: on ? 1.5 : 1),
          ),
          child: Row(children: [
            lead ?? iconTile(isDark, icon, c),
            const SizedBox(width: 12),
            Expanded(
              child: Text(label,
                  style: TextStyle(fontSize: 14, fontWeight: FontWeight.w700, color: isDark ? Colors.white : Colors.black87)),
            ),
            if (on) Icon(Icons.check_circle_rounded, color: c, size: 24),
          ]),
        ),
      );

  /// Month filter — the same sheet as تقرير الحضور.
  static Future<DateTime?> pickMonth(BuildContext context, bool isDark, DateTime current) {
    return showAppSheet<DateTime>(
      context: context,
      backgroundColor: Colors.transparent,
      isScrollControlled: true,
      builder: (ctx) => MonthYearSheet(
        tmpMonth: current.month,
        tmpYear: current.year,
        isDark: isDark,
        onApply: (m, y) => Navigator.pop(ctx, DateTime(y, m)),
      ),
    );
  }

  /// The same month sheet + «كل الشهور»: returns [allMonths] for every month, a month, or null (closed).
  static final DateTime allMonths = DateTime(1);
  static Future<DateTime?> pickMonthOrAll(BuildContext context, bool isDark, DateTime? current) {
    final c = current ?? DateTime.now();
    return showAppSheet<DateTime>(
      context: context,
      backgroundColor: Colors.transparent,
      isScrollControlled: true,
      builder: (ctx) => MonthYearSheet(
        tmpMonth: c.month,
        tmpYear: c.year,
        isDark: isDark,
        allSelected: current == null,
        onAll: () => Navigator.pop(ctx, allMonths),
        onApply: (m, y) => Navigator.pop(ctx, DateTime(y, m)),
      ),
    );
  }

  /// Date range filter — the same sheet as تقرير الحضور.
  static Future<DateTimeRange?> pickRange(BuildContext context, bool isDark, DateTime start, DateTime end) {
    return showAppSheet<DateTimeRange>(
      context: context,
      backgroundColor: Colors.transparent,
      isScrollControlled: true,
      builder: (ctx) => RangeSheet(
        tmpStart: start,
        tmpEnd: end,
        isDark: isDark,
        onApply: (s, e) => Navigator.pop(ctx, DateTimeRange(start: s, end: e.isBefore(s) ? s : e)),
      ),
    );
  }

  /// The filter button (as in تقرير الحضور), showing the current choice.
  static Widget filterButton(bool isDark, String label, VoidCallback onTap) => Padding(
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 6),
        child: Align(
          alignment: AlignmentDirectional.centerEnd,
          child: ElevatedButton.icon(
            onPressed: onTap,
            icon: const Icon(Icons.filter_alt_rounded, size: 20),
            label: Text(label, style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w800)),
            style: ElevatedButton.styleFrom(
              backgroundColor: primary(isDark),
              foregroundColor: Colors.white,
              padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 12),
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(18)),
              elevation: 4,
            ),
          ),
        ),
      );

  /// The tab bar of the home page (الحضور / الاستراحة / الإجازة): a glass pill, the chosen tab filled.
  static Widget tabs(bool isDark, List<(String, IconData)> items, int index, ValueChanged<int> onTap) {
    final p = primary(isDark);
    final t = isDark ? Colors.white : Colors.black;
    return Container(
      padding: const EdgeInsets.all(6),
      decoration: Glass.tile(isDark, r: 30),
      child: Row(children: [
        for (var i = 0; i < items.length; i++)
          Expanded(
            child: GestureDetector(
              onTap: () => onTap(i),
              child: AnimatedContainer(
                duration: const Duration(milliseconds: 200),
                padding: const EdgeInsets.symmetric(vertical: 12),
                decoration: BoxDecoration(color: i == index ? p : Colors.transparent, borderRadius: BorderRadius.circular(24)),
                child: Row(mainAxisAlignment: MainAxisAlignment.center, children: [
                  Icon(items[i].$2, color: i == index ? Colors.white : t, size: 20),
                  const SizedBox(width: 6),
                  Flexible(
                    child: Text(items[i].$1, maxLines: 1, overflow: TextOverflow.ellipsis,
                        style: TextStyle(color: i == index ? Colors.white : t, fontWeight: FontWeight.w600)),
                  ),
                ]),
              ),
            ),
          ),
      ]),
    );
  }

  /// The section bar of «الخزينة» (owner 2026-12-15): when the names fit they share the width; when they don't, the bar
  /// scrolls sideways — as many whole names as the screen holds (2, 3, 4 …), the next one peeking at the edge.
  static Widget segmented(bool isDark, List<String> labels, int index, ValueChanged<int> onTap) {
    final p = primary(isDark);
    final t = isDark ? Colors.white : Colors.black;
    const style = TextStyle(fontWeight: FontWeight.w700);
    return Container(
      padding: const EdgeInsets.all(5),
      decoration: Glass.tile(isDark, r: 30),
      child: LayoutBuilder(builder: (context, c) {
        Widget item(int i, {bool expand = false}) {
          final w = GestureDetector(
            onTap: () => onTap(i),
            child: AnimatedContainer(
              duration: const Duration(milliseconds: 200),
              padding: const EdgeInsets.symmetric(vertical: 10, horizontal: 14),
              decoration: BoxDecoration(color: i == index ? p : Colors.transparent, borderRadius: BorderRadius.circular(24)),
              child: Text(labels[i], textAlign: TextAlign.center, maxLines: 1, softWrap: false,
                  style: style.copyWith(color: i == index ? Colors.white : t)),
            ),
          );
          return expand ? Expanded(child: w) : w;
        }
        final scale = MediaQuery.textScalerOf(context);
        final need = labels.fold<double>(0, (sum, l) {
          final tp = TextPainter(text: TextSpan(text: l, style: style.copyWith(fontSize: 14)), textDirection: TextDirection.rtl, textScaler: scale, maxLines: 1)..layout();
          return sum + tp.width + 28;
        });
        if (need <= c.maxWidth) return Row(children: [for (var i = 0; i < labels.length; i++) item(i, expand: true)]);
        return SingleChildScrollView(scrollDirection: Axis.horizontal, child: Row(children: [for (var i = 0; i < labels.length; i++) item(i)]));
      }),
    );
  }

  /// Status chip used in lists.
  static Widget chip(String label, Color color) => Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
        decoration: BoxDecoration(color: color.withOpacity(0.14), borderRadius: BorderRadius.circular(20),
            border: Border.all(color: color.withOpacity(0.5))),
        child: Text(label, style: TextStyle(color: color, fontWeight: FontWeight.w800, fontSize: 12)),
      );

  /// The summary box of the app (as in ملخص المالية): tinted card, icon in a small square, title, value in the colour.
  static Widget stat(bool isDark, String label, String value, IconData icon, Color color) => Container(
        padding: const EdgeInsets.all(12),
        decoration: BoxDecoration(
          color: color.withOpacity(isDark ? 0.2 : 0.1),
          borderRadius: BorderRadius.circular(16),
          boxShadow: [BoxShadow(color: Colors.black.withOpacity(0.1), blurRadius: 6, offset: const Offset(0, 3))],
        ),
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          Container(
            width: 36, height: 36,
            decoration: Glass.tile(isDark, r: 10),
            child: Icon(icon, color: color, size: 20),
          ),
          const SizedBox(height: 8),
          Text(label, textAlign: TextAlign.center, maxLines: 2,
              style: TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: isDark ? Colors.white70 : Ar.grey.shade700)),
          const SizedBox(height: 4),
          FittedBox(
            fit: BoxFit.scaleDown,
            child: CountUpText(value, style: TextStyle(fontSize: 17, fontWeight: FontWeight.w900, color: color)),
          ),
        ]),
      );

  /// A row / grid of [stat] boxes (2 per row on phones, more on wide screens).
  static Widget statGrid(List<Widget> boxes, {int phone = 2}) => LayoutBuilder(builder: (context, c) {
        final cols = c.maxWidth > 700 ? (boxes.length >= 4 ? 4 : boxes.length) : phone;
        final w = (c.maxWidth - (cols - 1) * 8) / cols;
        return Wrap(spacing: 8, runSpacing: 8, children: [for (final b in boxes) SizedBox(width: w, child: b)]);
      });

  static void toast(BuildContext context, Map<String, dynamic> r) {
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(
        content: Text('${r['message'] ?? ''}'), backgroundColor: r['success'] == true ? Ar.green : Ar.red));
  }
}

/// Request / commission status in Arabic with a colour.
(String, Color) commissionStatus(String? s) => switch (s) {
      'approved' => ('معتمدة', Ar.green),
      'rejected' => ('مرفوضة', Ar.red),
      'voided' => ('ملغاة', Ar.grey),
      _ => ('مستنية الاعتماد', Ar.amber),
    };

(String, Color) paymentStatus(String? s) => switch (s) {
      'paid' => ('اتصرفت', Ar.green),
      'handed' => ('اتسلمت للموظف — مستني التأكيد', Ar.green),
      'cancelled' => ('ملغاة', Ar.grey),
      // an older payroll sheet paid it (all / part) inside the month's salary
      'paid_in_payroll' => ('اتصرفت ضمن كشف المرتبات', Ar.green),
      'partly_in_payroll' => ('جزء منها اتصرف في كشف المرتبات', Ar.amber),
      _ => ('لسه ماتصرفتش', Ar.amber),
    };
