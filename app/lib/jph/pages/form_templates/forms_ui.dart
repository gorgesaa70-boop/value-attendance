import 'package:flutter/material.dart' hide Text;
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

import '../../widgets/jph_form_ui.dart';

/// The look of «الاستمارات» — the cards of «استمارة تعارف» (client_intro_page.dart), the reference: a JphUi.box card
/// (margin 10 under it, padding 14), the icon tile, a bold title and a 12-px muted line, the action icons at the end.
/// Used by «قوالب الاستمارات», «استمارات مشاريع» and «استمارات ومستندات التطبيق» so they all look the same.
class FormsCard extends StatelessWidget {
  final bool isDark;
  final IconData icon;
  final Color color;
  final String title;
  final String? subtitle;
  final Widget? trailing;
  final VoidCallback? onTap;
  const FormsCard({super.key, required this.isDark, required this.icon, required this.color, required this.title, this.subtitle, this.trailing, this.onTap});

  @override
  Widget build(BuildContext context) {
    return GestureDetector(
      onTap: onTap,
      behavior: HitTestBehavior.opaque,
      child: Container(
        margin: const EdgeInsets.only(bottom: 10),
        padding: const EdgeInsets.all(14),
        decoration: JphUi.box(isDark),
        child: Row(children: [
          JphUi.iconTile(isDark, icon, color),
          const SizedBox(width: 12),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(title, style: TextStyle(fontWeight: FontWeight.w900, color: JphUi.text(isDark))),
              if (subtitle != null && subtitle!.isNotEmpty) Text(subtitle!, style: TextStyle(fontSize: 12, color: JphUi.sub(isDark))),
            ]),
          ),
          if (trailing != null) trailing!,
        ]),
      ),
    );
  }
}

/// a section title inside a forms list
Widget formsSection(bool isDark, String title) => Padding(
      padding: const EdgeInsets.fromLTRB(4, 10, 4, 8),
      child: Text(title, style: TextStyle(fontWeight: FontWeight.w900, fontSize: 15, color: JphUi.text(isDark))),
    );

/// the empty / loading / error line of a forms list (as «الاستمارات السابقة»)
Widget formsNote(bool isDark, String text) =>
    Padding(padding: const EdgeInsets.all(30), child: Text(text, textAlign: TextAlign.center, style: TextStyle(color: JphUi.sub(isDark))));

const formsListPadding = EdgeInsets.fromLTRB(16, 8, 16, 60);
