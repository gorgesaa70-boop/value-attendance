import 'package:flutter/material.dart';
import 'jph_form_ui.dart';

/// A labelled text field — the app's one field design (JphUi.field: the login screen's floating label).
class AppTextField extends StatelessWidget {
  final String label;
  final TextEditingController controller;
  final bool obscure;
  final TextInputType? keyboardType;
  final Widget? suffix;

  const AppTextField({
    super.key,
    required this.label,
    required this.controller,
    this.obscure = false,
    this.keyboardType,
    this.suffix,
  });

  @override
  Widget build(BuildContext context) {
    final isDark = Theme.of(context).brightness == Brightness.dark;
    return TextField(
      controller: controller,
      obscureText: obscure,
      keyboardType: keyboardType,
      style: TextStyle(fontWeight: FontWeight.w700, color: JphUi.text(isDark)),
      decoration: JphUi.field(isDark, label, suffixIcon: suffix),
    );
  }
}
