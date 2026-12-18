import 'package:flutter/material.dart' hide Text;

import 'glass_ui.dart';
import 'jph_form_ui.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

/// «زرار الفلتر» — the look of لوحة السيلز's «الكل / بتوعي / سيلز معيّن» (owner 2026-12-18: the standard look for
/// these buttons, used again across the app; the spec is kept in the project files, valunivo/design/filter-button-style.md).
///
///  • off: the app's own box (JphUi.box — the glass / solid card), the icon in the accent colour, the text in the page's text colour
///  • on:  filled with the accent colour (Ar.accent), radius 14, the icon and the text white
///  • padding 11 top / bottom, 6 at the sides (12 when it sizes itself), icon 18, 6 between the icon and the text,
///    the text one line, weight w800, «…» when it doesn't fit; the change animates in 180 ms
///  • side by side: 8 between them ([expand] → each takes an equal share of the row)
class FilterTab extends StatelessWidget {
  final bool isDark;
  final String label;
  final IconData? icon;
  final bool selected;
  final VoidCallback? onTap;

  /// the icon's colour when off (the accent colour by default — e.g. a stage's own colour)
  final Color? iconColor;

  /// the text's and the icon's colour when off (e.g. red for «حذف»)
  final Color? color;

  /// true: takes an equal share of a Row (wrap it in nothing — it is its own Expanded)
  final bool expand;

  const FilterTab({
    super.key,
    required this.isDark,
    required this.label,
    this.icon,
    this.selected = false,
    this.onTap,
    this.iconColor,
    this.color,
    this.expand = false,
  });

  @override
  Widget build(BuildContext context) {
    final on = selected;
    final fg = on ? Colors.white : (color ?? JphUi.text(isDark));
    final ic = on ? Colors.white : (color ?? iconColor ?? Ar.accent);
    final body = InkWell(
      borderRadius: BorderRadius.circular(14),
      onTap: onTap,
      child: AnimatedContainer(
        duration: const Duration(milliseconds: 180),
        padding: EdgeInsets.symmetric(vertical: 11, horizontal: expand ? 6 : 12),
        decoration: on ? BoxDecoration(color: Ar.accent, borderRadius: BorderRadius.circular(14)) : JphUi.box(isDark),
        child: Row(mainAxisSize: expand ? MainAxisSize.max : MainAxisSize.min, mainAxisAlignment: MainAxisAlignment.center, children: [
          if (icon != null) ...[
            Icon(icon, size: 18, color: ic),
            const SizedBox(width: 6),
          ],
          Flexible(
            child: Text(label, maxLines: 1, overflow: TextOverflow.ellipsis,
                style: TextStyle(fontWeight: FontWeight.w800, color: fg)),
          ),
        ]),
      ),
    );
    final b = Opacity(opacity: onTap == null ? 0.5 : 1, child: body);
    return expand ? Expanded(child: b) : b;
  }
}

/// a row of [FilterTab]s that share the width equally, 8 between them (pass them with expand: true)
Widget filterTabRow(List<Widget> tabs) => Row(children: [
      for (var i = 0; i < tabs.length; i++) ...[
        if (i > 0) const SizedBox(width: 8),
        tabs[i],
      ],
    ]);

/// [FilterTab]s that take their own width and go to the next line when they don't fit, 8 between them
Widget filterTabWrap(List<Widget> tabs) => Wrap(spacing: 8, runSpacing: 8, children: tabs);

/// an action button in the [FilterTab] look, in place of dirBtn (الربط, owner 2026-12-18): [primary] → filled with the
/// accent colour; the same outer space as dirBtn (8 after it, 8 under it) so the rows keep their spacing.
Widget filterTabBtn(bool isDark, String label, IconData icon, VoidCallback? onTap, {bool primary = false, Color? color}) => Padding(
      padding: const EdgeInsetsDirectional.only(end: 8, bottom: 8),
      child: FilterTab(isDark: isDark, label: label, icon: icon, selected: primary, onTap: onTap, color: color),
    );
