import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/jph/widgets/enter_next_field.dart';

void main() {
  Future<List<FocusNode>> pump(WidgetTester t, {TextDirection dir = TextDirection.rtl, void Function(String)? onSubmitLast}) async {
    final nodes = List.generate(4, (_) => FocusNode());
    await t.pumpWidget(MaterialApp(
      builder: (_, c) => EnterNextField(enabled: true, child: c!),
      home: Directionality(
        textDirection: dir,
        child: Scaffold(
          body: Column(children: [
            Row(children: [
              Expanded(child: TextField(focusNode: nodes[0])),
              Expanded(child: TextField(focusNode: nodes[1])),
            ]),
            TextField(focusNode: nodes[2], maxLines: 3),
            TextField(focusNode: nodes[3], onSubmitted: onSubmitLast),
          ]),
        ),
      ),
    ));
    return nodes;
  }

  testWidgets('Enter moves to the next field in reading order (Arabic: right then left, then down)', (t) async {
    final n = await pump(t);
    n[0].requestFocus(); // the right one in RTL
    await t.pump();
    await t.sendKeyEvent(LogicalKeyboardKey.enter);
    await t.pump();
    // nodes[0] sits on the right in RTL → nothing to its "next" on the row except the left one (nodes[1])
    expect(n[1].hasPrimaryFocus, isTrue);
    await t.sendKeyEvent(LogicalKeyboardKey.enter);
    await t.pump();
    expect(n[2].hasPrimaryFocus, isTrue);
  });

  testWidgets('a multi-line field keeps Enter; a field with its own Enter action keeps it', (t) async {
    var submitted = 0;
    final n = await pump(t, onSubmitLast: (_) => submitted++);
    n[2].requestFocus();
    await t.pump();
    await t.sendKeyEvent(LogicalKeyboardKey.enter);
    await t.pump();
    expect(n[2].hasPrimaryFocus, isTrue);
    n[3].requestFocus();
    await t.pump();
    await t.sendKeyEvent(LogicalKeyboardKey.enter);
    await t.pump();
    expect(n[3].hasPrimaryFocus, isTrue); // not moved: the key is left to the field's own action
    await t.testTextInput.receiveAction(TextInputAction.done); // what the platform then sends the field
    expect(submitted, 1);
  });

  testWidgets('English: left to right', (t) async {
    final n = await pump(t, dir: TextDirection.ltr);
    n[0].requestFocus();
    await t.pump();
    await t.sendKeyEvent(LogicalKeyboardKey.enter);
    await t.pump();
    expect(n[1].hasPrimaryFocus, isTrue);
  });
}
