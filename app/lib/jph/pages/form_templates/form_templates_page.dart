import 'dart:ui' as ui;

import 'package:flutter/material.dart' hide Text;
import 'package:provider/provider.dart';

import '../../services/app_controller.dart';
import '../../widgets/app_background.dart';
import '../../widgets/glass_ui.dart';
import '../../widgets/jph_form_ui.dart';
import '../doc_templates/doc_templates_page.dart';
import '../project_forms/project_forms_page.dart';
import 'forms_ui.dart';

/// «الاستمارات ← قوالب الاستمارات»: every editable template in one place —
///  - استمارات مشاريع: the projects → each project's booking / contract templates (migration 107);
///  - استمارات ومستندات التطبيق: every document the app prints (vouchers, payslip, price quote, custody receipts,
///    client introduction …) with its template (migration 109).
/// Each part shows only to whoever holds its own keys (forms.templates.* / doc_templates.*) — nothing new is granted.
class FormTemplatesPage extends StatelessWidget {
  const FormTemplatesPage({super.key});

  static bool get canOpen => ProjectFormsPage.canOpen || DocTemplatesPage.canOpen;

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
              JphUi.header(context, isDark: isDark, isRTL: true, title: 'قوالب الاستمارات'),
              Expanded(
                child: ListView(padding: formsListPadding, children: [
                  if (ProjectFormsPage.canOpen)
                    FormsCard(
                      isDark: isDark, icon: Icons.apartment_rounded, color: JphUi.primary(isDark), title: 'استمارات مشاريع',
                      subtitle: 'المشاريع ← قوالب استمارة الحجز واستمارة التعاقد لكل مشروع',
                      trailing: Icon(Icons.chevron_left_rounded, color: JphUi.sub(isDark)),
                      onTap: () => Navigator.push(context, MaterialPageRoute(builder: (_) => const ProjectFormsPage())),
                    ),
                  if (DocTemplatesPage.canOpen)
                    FormsCard(
                      isDark: isDark, icon: Icons.receipt_long_rounded, color: Ar.accent, title: 'استمارات ومستندات التطبيق',
                      subtitle: 'كل المستندات اللي التطبيق بيطبعها: الإيصالات، بيان الراتب، عرض السعر، العهد، استمارة التعارف',
                      trailing: Icon(Icons.chevron_left_rounded, color: JphUi.sub(isDark)),
                      onTap: () => Navigator.push(context, MaterialPageRoute(builder: (_) => const DocTemplatesPage())),
                    ),
                  if (!canOpen) formsNote(isDark, 'مش مسموح لك تشوف القوالب'),
                ]),
              ),
            ]),
          ),
        ),
      ),
    );
  }
}
