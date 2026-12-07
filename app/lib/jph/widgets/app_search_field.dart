import 'package:flutter/material.dart' hide Text;
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';

import 'glass_ui.dart';
import 'jph_form_ui.dart';

/// THE search bar of the app (2026-12-07) — the design of the «المشاريع» search, the reference: a 44-high glass pill
/// (Glass.tile, radius 99), a muted 19-px search icon at the start, 16-px text, the hint in the muted colour, no border.
/// Added to it, the same everywhere: a clear (×) button while there is text, a primary rim while it has the focus.
/// Direction follows the page (RTL Arabic / LTR English): the icon sits at the start, the × at the end.
///
/// Only the look is shared. Each screen keeps its own search: [onChanged] (filter as you type / debounce),
/// [onSubmitted] (search on «enter»), and clearing calls [onChanged] with '' — or, for a screen that searches on
/// submit only, [onSubmitted] with '' — then [onCleared].
class AppSearchField extends StatefulWidget {
  final TextEditingController? controller;
  final String hint;
  final ValueChanged<String>? onChanged;
  final ValueChanged<String>? onSubmitted;
  final VoidCallback? onCleared;
  /// null = from the theme
  final bool? isDark;
  final FocusNode? focusNode;
  final bool autofocus;
  final TextInputType? keyboardType;
  final bool enabled;
  /// a screen's own button at the end of the bar (e.g. «search» for a screen that searches on submit) — kept as it was
  final Widget? action;

  const AppSearchField({
    super.key,
    this.controller,
    required this.hint,
    this.onChanged,
    this.onSubmitted,
    this.onCleared,
    this.isDark,
    this.focusNode,
    this.autofocus = false,
    this.keyboardType,
    this.enabled = true,
    this.action,
  });

  /// the bar's height (the reference)
  static const double height = 44;

  @override
  State<AppSearchField> createState() => _AppSearchFieldState();
}

class _AppSearchFieldState extends State<AppSearchField> {
  TextEditingController? _own;
  FocusNode? _ownFocus;
  bool _focused = false;

  TextEditingController get _c => widget.controller ?? (_own ??= TextEditingController());
  FocusNode get _f => widget.focusNode ?? (_ownFocus ??= FocusNode());

  @override
  void initState() {
    super.initState();
    _f.addListener(_onFocus);
  }

  @override
  void didUpdateWidget(covariant AppSearchField old) {
    super.didUpdateWidget(old);
    if (old.focusNode != widget.focusNode) {
      (old.focusNode ?? _ownFocus)?.removeListener(_onFocus);
      _f.addListener(_onFocus);
    }
  }

  void _onFocus() {
    if (mounted && _focused != _f.hasFocus) setState(() => _focused = _f.hasFocus);
  }

  @override
  void dispose() {
    _f.removeListener(_onFocus);
    _own?.dispose();
    _ownFocus?.dispose();
    super.dispose();
  }

  void _clear() {
    _c.clear();
    if (widget.onChanged != null) {
      widget.onChanged!('');
    } else {
      widget.onSubmitted?.call('');
    }
    widget.onCleared?.call();
  }

  @override
  Widget build(BuildContext context) {
    final d = widget.isDark ?? Theme.of(context).brightness == Brightness.dark;
    final tile = Glass.tile(d, r: 99);
    return AnimatedContainer(
      duration: const Duration(milliseconds: 140),
      height: AppSearchField.height,
      decoration: _focused
          ? tile.copyWith(border: Border.all(color: JphUi.primary(d).withOpacity(0.55), width: 1.2))
          : tile,
      child: ValueListenableBuilder<TextEditingValue>(
        valueListenable: _c,
        builder: (context, v, _) => TextField(
          controller: _c,
          focusNode: _f,
          autofocus: widget.autofocus,
          enabled: widget.enabled,
          keyboardType: widget.keyboardType,
          textInputAction: TextInputAction.search,
          onChanged: widget.onChanged,
          onSubmitted: widget.onSubmitted,
          textAlignVertical: TextAlignVertical.center,
          cursorColor: JphUi.primary(d),
          style: TextStyle(fontSize: 16, color: Glass.ink(d)),
          decoration: InputDecoration(
            border: InputBorder.none,
            enabledBorder: InputBorder.none,
            focusedBorder: InputBorder.none,
            disabledBorder: InputBorder.none,
            filled: false,
            isDense: true,
            hintText: txs(widget.hint),
            hintStyle: TextStyle(fontSize: 16, color: Glass.muted(d)),
            hintMaxLines: 1,
            prefixIcon: Icon(Icons.search_rounded, size: 19, color: _focused ? JphUi.primary(d) : Glass.muted(d)),
            prefixIconConstraints: const BoxConstraints(minWidth: 44, minHeight: AppSearchField.height),
            suffixIcon: (v.text.isEmpty || !widget.enabled) && widget.action == null
                ? null
                : Row(mainAxisSize: MainAxisSize.min, children: [
                    if (v.text.isNotEmpty && widget.enabled)
                      IconButton(
                        tooltip: txs('مسح البحث'),
                        onPressed: _clear,
                        icon: Icon(Icons.close_rounded, size: 18, color: Glass.muted(d)),
                        splashRadius: 18,
                      ),
                    if (widget.action != null) widget.action!,
                  ]),
            suffixIconConstraints: const BoxConstraints(minWidth: 40, minHeight: AppSearchField.height),
            contentPadding: const EdgeInsets.symmetric(vertical: 12),
          ),
        ),
      ),
    );
  }
}
