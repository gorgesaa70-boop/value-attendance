import 'package:flutter/material.dart' hide Text;
import '../../theme/app_colors.dart';
import '../../l10n/app_localizations.dart';
import '../../widgets/glass_ui.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

class MonthlySection extends StatelessWidget {
  final Map<String, dynamic> monthly;
  final bool isDark;
  final int Function(dynamic) safeToInt;
  final String Function(dynamic) formatMoney;
  final String Function(dynamic) formatOvertime;
  /// salary slip printing (HR / salary readers only)
  final bool canPrint;
  /// the money boxes (late deduction → arrears); off for a team manager looking at his team (first six boxes only)
  final bool showMoney;
  final String employeeName;
  final String monthLabel;
  /// every box is tappable: a day box (work · unpaid · leave · sick · absent · late, and the late / absence deductions and
  /// the attendance salary) opens the month's days of that kind; a money box (bonus · deduction · advance · work_expense ·
  /// commission · received · due · arrears) opens its items
  final void Function(String kind)? onFilter;

  const MonthlySection({
    this.onFilter,
    this.canPrint = false,
    this.showMoney = true,
    this.employeeName = '',
    this.monthLabel = '',
    super.key,
    required this.monthly,
    required this.isDark,
    required this.safeToInt,
    required this.formatMoney,
    required this.formatOvertime,
  });

  // 🔥 دالة التحقق من وجود بيانات
  bool hasMonthlyData() {
    final workDays = safeToInt(monthly["workDays"]);
    final dueSalary = safeToInt(monthly["dueSalary"]);
    final arrears = safeToInt(monthly["arrears"]);

    // التحقق من وجود بيانات في الحقول المطلوبة
    return !(workDays == 0 && dueSalary == 0 && arrears == 0);
  }

  // 🔥 دالة بديلة للاستخدام الخارجي إذا احتجناها
  static bool hasData(Map<String, dynamic> monthly, int Function(dynamic) safeToInt) {
    final workDays = safeToInt(monthly['workDays']);
    final dueSalary = safeToInt(monthly['dueSalary']);
    final arrears = safeToInt(monthly['arrears']);

    return !(workDays == 0 && dueSalary == 0 && arrears == 0);
  }

  @override
  Widget build(BuildContext context) {
    // 🔥 التحقق من وجود بيانات قبل بناء الويدجت
    if (!hasMonthlyData()) {
      return _buildEmptyState(context);
    }

    return _buildMonthlySection(context);
  }

  // 🔥 ويدجت للحالة الفارغة
  Widget _buildEmptyState(BuildContext context) {
    final noDataText = AppLocalizations.of(context, 'no_monthly_data');

    return Column(
      crossAxisAlignment: CrossAxisAlignment.end,
      children: [
        const SizedBox(height: 6),
        Padding(
          padding: const EdgeInsets.only(right: 4),
          child: Text(
            AppLocalizations.of(context, 'monthly_report'),
            style: TextStyle(
              fontSize: 18,
              fontWeight: FontWeight.w800,
              color: isDark ? Colors.white : Colors.black,
            ),
          ),
        ),
        const SizedBox(height: 12),
        Container(
          padding: const EdgeInsets.all(24),
          decoration: Glass.panel(isDark, r: 26),
          child: Center(
            child: Column(
              children: [
                Icon(
                  Icons.calendar_today_outlined,
                  size: 60,
                  color: isDark ? Ar.grey[400] : Ar.grey[500],
                ),
                const SizedBox(height: 16),
                Text(
                  noDataText,
                  style: TextStyle(
                    fontSize: 16,
                    color: isDark ? Ar.grey[400] : Ar.grey[600],
                    fontWeight: FontWeight.w500,
                  ),
                  textAlign: TextAlign.center,
                ),
              ],
            ),
          ),
        ),
      ],
    );
  }

  // 🔥 ويدجت لعرض البيانات الشهرية
  Widget _buildMonthlySection(BuildContext context) {
    // 🔥 ترجمة النصوص
    final workDaysText = AppLocalizations.of(context, 'work_days');
    final holidayAttendText = AppLocalizations.of(context, 'without_pay');
    final holidaysText = AppLocalizations.of(context, 'holidays');
    final sickText = AppLocalizations.of(context, 'sick_leave');
    final absentText = AppLocalizations.of(context, 'absent');
    final overtimeHoursText = AppLocalizations.of(context, 'late_month');
    final overtimeAmountText = AppLocalizations.of(context, 'late_deduction');
    final attendSalaryText = AppLocalizations.of(context, 'attendance_salary');
    final bonusText = AppLocalizations.of(context, 'extra_bonus');
    final workExpensesText = AppLocalizations.of(context, 'work_expenses');
    final deductionText = AppLocalizations.of(context, 'deductions');
    final absentDeductionText = AppLocalizations.of(context, 'absent_deduction');
    final advanceText = AppLocalizations.of(context, 'advance');
    final receivedText = AppLocalizations.of(context, 'received');
    final dueSalaryText = AppLocalizations.of(context, 'due_salary');
    final arrearsText = AppLocalizations.of(context, 'arrears');

    final w = safeToInt(monthly["workDays"]).toString();
    final ha = safeToInt(monthly["holidayAttend"]).toString();
    final h = safeToInt(monthly["holidays"]).toString();
    final s = safeToInt(monthly["sick"]).toString();
    final a = safeToInt(monthly["absent"]).toString();
    final oh = formatOvertime(monthly["lateHours"]);
    final oa = formatMoney(monthly["lateAmount"]);
    final attendSalary = formatMoney(monthly["attendSalary"]);
    final commissions = formatMoney(monthly["commissions"]);
    final bonus = formatMoney(monthly["bonus"]);
    final workExpenses = formatMoney(monthly["workExpenses"]);
    final deduction = formatMoney(monthly["deduction"]);
    final absentDeduction = formatMoney(monthly["absentDeduction"]);
    final advance = formatMoney(monthly["advance"]);
    final received = formatMoney(monthly["received"]);
    final dueSalary = formatMoney(monthly["dueSalary"]);
    final arrears = formatMoney(monthly["arrears"]);

    return Column(
      crossAxisAlignment: CrossAxisAlignment.end,
      children: [
        const SizedBox(height: 6),
        Container(
          padding: const EdgeInsets.fromLTRB(14, 16, 14, 18),
          decoration: Glass.panel(isDark, r: 26),
          // on a computer the squares sit 4–5 per row (by the width) instead of two stretched ones
          child: _MonthlyGrid(
            children: [
              MonthlyRow(
                left: MonthlyMini(
                  onTap: onFilter == null ? null : () => onFilter!('work'),
                  top: "Days $w",
                  bottom: workDaysText,
                  bottomColor: const Color(0xFF2FA65A),
                  isDark: isDark,
                ),
                right: MonthlyMini(
                  onTap: onFilter == null ? null : () => onFilter!('unpaid'),
                  top: "Days $ha",
                  bottom: holidayAttendText,
                  bottomColor: isDark ? AppColors.primaryLight : AppColors.primary,
                  isDark: isDark,
                ),
              ),
              const SizedBox(height: 12),
              MonthlyRow(
                left: MonthlyMini(
                  onTap: onFilter == null ? null : () => onFilter!('leave'),
                  top: "Days $h",
                  bottom: holidaysText,
                  bottomColor: const Color(0xFFD99420),
                  isDark: isDark,
                ),
                right: MonthlyMini(
                  onTap: onFilter == null ? null : () => onFilter!('sick'),
                  top: "Days $s",
                  bottom: sickText,
                  bottomColor: const Color(0xFFC8553F),
                  isDark: isDark,
                ),
              ),
              const SizedBox(height: 12),
              MonthlyRow(
                left: MonthlyMini(
                  onTap: onFilter == null ? null : () => onFilter!('absent'),
                  top: "Days $a",
                  bottom: absentText,
                  bottomColor: const Color(0xFFC8553F),
                  isDark: isDark,
                ),
                right: MonthlyMini(
                  onTap: onFilter == null ? null : () => onFilter!('late'),
                  top: "$oh",
                  bottom: overtimeHoursText,
                  bottomColor: isDark ? AppColors.primaryLight : AppColors.primary,
                  isDark: isDark,
                ),
              ),
              if (showMoney) ...[
              const SizedBox(height: 12),
              MonthlyRow(
                left: MonthlyMini(
                  onTap: onFilter == null ? null : () => onFilter!('late_deduction'),
                  top: "ج.م $oa",
                  bottom: overtimeAmountText,
                  bottomColor: isDark ? AppColors.primaryLight : AppColors.primary,
                  isDark: isDark,
                ),
                right: MonthlyMini(
                  onTap: onFilter == null ? null : () => onFilter!('work'),
                  top: "ج.م $attendSalary",
                  bottom: attendSalaryText,
                  bottomColor: const Color(0xFF2FA65A),
                  isDark: isDark,
                ),
              ),
              const SizedBox(height: 12),
              MonthlyRow(
                left: MonthlyMini(
                  onTap: onFilter == null ? null : () => onFilter!('commission'),
                  top: "ج.م $commissions",
                  bottom: 'عمولة المبيعات',
                  bottomColor: const Color(0xFFD99420),
                  isDark: isDark,
                ),
                right: MonthlyMini(
                  onTap: onFilter == null ? null : () => onFilter!('bonus'),
                  top: "ج.م $bonus",
                  bottom: bonusText,
                  bottomColor: const Color(0xFFD99420),
                  isDark: isDark,
                ),
              ),
              const SizedBox(height: 12),
              MonthlyRow(
                left: MonthlyMini(
                  onTap: onFilter == null ? null : () => onFilter!('work_expense'),
                  top: "ج.م $workExpenses",
                  bottom: workExpensesText,
                  bottomColor: isDark ? AppColors.primaryLight : AppColors.primary,
                  isDark: isDark,
                ),
                right: MonthlyMini(
                  onTap: onFilter == null ? null : () => onFilter!('deduction'),
                  top: "ج.م $deduction",
                  bottom: deductionText,
                  bottomColor: const Color(0xFFC8553F),
                  isDark: isDark,
                ),
              ),
              const SizedBox(height: 12),
              MonthlyRow(
                left: MonthlyMini(
                  onTap: onFilter == null ? null : () => onFilter!('absent'),
                  top: "ج.م $absentDeduction",
                  bottom: absentDeductionText,
                  bottomColor: const Color(0xFFC8553F),
                  isDark: isDark,
                ),
                right: MonthlyMini(
                  onTap: onFilter == null ? null : () => onFilter!('advance'),
                  top: "ج.م $advance",
                  bottom: advanceText,
                  bottomColor: const Color(0xFFC8553F),
                  isDark: isDark,
                ),
              ),
              const SizedBox(height: 12),
              MonthlyRow(
                left: MonthlyMini(
                  onTap: onFilter == null ? null : () => onFilter!('received'),
                  top: "ج.م $received",
                  bottom: receivedText,
                  bottomColor: const Color(0xFF2FA65A),
                  isDark: isDark,
                ),
                right: MonthlyMini(
                  onTap: onFilter == null ? null : () => onFilter!('due'),
                  top: "ج.م $dueSalary",
                  bottom: dueSalaryText,
                  bottomColor: isDark ? AppColors.primaryLight : AppColors.primary,
                  isDark: isDark,
                ),
              ),
              const SizedBox(height: 12),
              MonthlyRow(
                left: MonthlyMini(
                  onTap: onFilter == null ? null : () => onFilter!('arrears'),
                  top: "ج.م $arrears",
                  bottom: arrearsText,
                  bottomColor: const Color(0xFFD99420),
                  isDark: isDark,
                ),
                right: MonthlyMini(
                  top: "—",
                  bottom: " ",
                  bottomColor: const Color(0xFFC8553F),
                  isDark: isDark,
                ),
              ),
              ],
            ],
          ),
        ),
      ],
    );
  }
}


class _MonthlyGrid extends StatelessWidget {
  final List<Widget> children;
  const _MonthlyGrid({required this.children});

  @override
  Widget build(BuildContext context) => LayoutBuilder(builder: (context, c) {
        if (c.maxWidth < 640) return Column(children: children);
        final minis = <Widget>[
          for (final w in children)
            if (w is MonthlyRow) ...[
              w.left,
              if (!(w.right is MonthlyMini && (w.right as MonthlyMini).top == '—')) w.right,
            ],
        ];
        return ResponsiveGrid(minTileWidth: 200, minCols: 3, maxCols: 5, children: minis);
      });
}

class MonthlyRow extends StatelessWidget {
  final Widget left;
  final Widget right;

  const MonthlyRow({
    super.key,
    required this.left,
    required this.right,
  });

  @override
  Widget build(BuildContext context) {
    return Row(
      children: [
        Expanded(child: left),
        const SizedBox(width: 12),
        Expanded(child: right),
      ],
    );
  }
}

class MonthlyMini extends StatelessWidget {
  final String top;
  final String bottom;
  final Color bottomColor;
  final bool isDark;
  final VoidCallback? onTap;

  const MonthlyMini({
    super.key,
    this.onTap,
    required this.top,
    required this.bottom,
    required this.bottomColor,
    required this.isDark,
  });

  @override
  Widget build(BuildContext context) {
    final box = _box(context);
    if (onTap == null) return box;
    return Material(
      color: Colors.transparent,
      child: InkWell(borderRadius: BorderRadius.circular(24), onTap: onTap, child: box),
    );
  }

  Widget _box(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 14),
      decoration: BoxDecoration(
        color: isDark ? Colors.white.withOpacity(0.1) : Ar.grey[200],
        borderRadius: BorderRadius.circular(24),
        boxShadow: [
          BoxShadow(
            color: Colors.black.withOpacity(isDark ? 0.2 : 0.1),
            blurRadius: 5,
            offset: const Offset(0, 3),
          ),
        ],
      ),
      child: Column(
        children: [
          Text(
            top,
            style: TextStyle(
              fontSize: 16,
              fontWeight: FontWeight.w900,
              color: isDark ? Colors.white : Colors.black87,
            ),
          ),
          const SizedBox(height: 10),
          Align(
            alignment: Alignment.centerRight,
            child: Text(
              bottom,
              textAlign: TextAlign.right,
              style: TextStyle(
                fontSize: 14,
                fontWeight: FontWeight.w700,
                color: bottomColor,
              ),
            ),
          ),
        ],
      ),
    );
  }
}