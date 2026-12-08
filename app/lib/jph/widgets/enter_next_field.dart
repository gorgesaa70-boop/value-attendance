import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

/// 2026-12-08 (owner): on Windows and the web, Enter in a one-line field moves to the next field of the same
/// form (in reading order: top to bottom, then right to left in Arabic), like Tab.
///
/// A field that has its own Enter action (an `onSubmitted`: search, send, the password's log in) keeps it,
/// and a multi-line field keeps its new line. On the last field nothing happens.
class EnterNextField extends StatelessWidget {
  const EnterNextField({super.key, required this.child, this.enabled});

  final Widget child;

  /// null = the platform default (web and desktop on; phones off — their keyboard has its own «next»).
  final bool? enabled;

  static bool get platformDefault =>
      kIsWeb ||
      defaultTargetPlatform == TargetPlatform.windows ||
      defaultTargetPlatform == TargetPlatform.linux ||
      defaultTargetPlatform == TargetPlatform.macOS;

  @override
  Widget build(BuildContext context) {
    if (!(enabled ?? platformDefault)) return child;
    return Focus(canRequestFocus: false, skipTraversal: true, onKeyEvent: (_, e) => onKey(e), child: child);
  }

  static EditableText? _field(FocusNode n) {
    final c = n.context;
    if (c == null || !c.mounted) return null;
    final et = c.findAncestorWidgetOfExactType<EditableText>();
    return et != null && identical(et.focusNode, n) ? et : null;
  }

  /// The key handler (public for tests).
  static KeyEventResult onKey(KeyEvent e) {
    if (e is! KeyDownEvent) return KeyEventResult.ignored;
    if (e.logicalKey != LogicalKeyboardKey.enter && e.logicalKey != LogicalKeyboardKey.numpadEnter) return KeyEventResult.ignored;
    final hk = HardwareKeyboard.instance;
    if (hk.isShiftPressed || hk.isControlPressed || hk.isAltPressed || hk.isMetaPressed) return KeyEventResult.ignored;
    final cur = FocusManager.instance.primaryFocus;
    if (cur == null) return KeyEventResult.ignored;
    final et = _field(cur);
    if (et == null || et.maxLines != 1 || et.onSubmitted != null) return KeyEventResult.ignored;
    final scope = cur.nearestScope;
    if (scope == null) return KeyEventResult.ignored;
    final rtl = Directionality.maybeOf(cur.context!) == TextDirection.rtl;
    final fields = scope.traversalDescendants.where((n) {
      if (!n.canRequestFocus || n.rect.isEmpty) return false;
      final f = _field(n);
      return f != null && !f.readOnly;
    }).toList();
    int cmp(FocusNode a, FocusNode b) {
      final ra = a.rect, rb = b.rect;
      if ((ra.top - rb.top).abs() > 8) return ra.top.compareTo(rb.top);
      return rtl ? rb.left.compareTo(ra.left) : ra.left.compareTo(rb.left);
    }

    fields.sort(cmp);
    final i = fields.indexOf(cur);
    if (i < 0 || i + 1 >= fields.length) return KeyEventResult.ignored;
    fields[i + 1].requestFocus();
    return KeyEventResult.handled;
  }
}
