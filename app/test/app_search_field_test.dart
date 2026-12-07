import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/jph/widgets/app_search_field.dart';

/// THE search bar (2026-12-07): the «المشاريع» design everywhere — one height, the icon at the start, the × only with
/// text; each screen keeps its own search behaviour (as you type / on submit).
Widget host(Widget child, {TextDirection dir = TextDirection.rtl, Brightness b = Brightness.light, double width = 390}) => MaterialApp(
      theme: ThemeData(brightness: b),
      home: Directionality(
        textDirection: dir,
        child: Scaffold(body: Center(child: SizedBox(width: width, child: child))),
      ),
    );

void main() {
  testWidgets('the reference look: 44 high; search icon at the start (RTL: right); no × while empty', (t) async {
    await t.pumpWidget(host(const AppSearchField(hint: 'دوّر على مشروع')));
    expect(t.getSize(find.byType(AppSearchField)).height, AppSearchField.height);
    expect(find.byIcon(Icons.search_rounded), findsOneWidget);
    expect(find.byIcon(Icons.close_rounded), findsNothing);
    final field = t.getRect(find.byType(AppSearchField));
    expect(t.getCenter(find.byIcon(Icons.search_rounded)).dx, greaterThan(field.center.dx), reason: 'RTL: the icon is at the right (start)');
  });

  testWidgets('LTR (English): the icon at the left', (t) async {
    await t.pumpWidget(host(const AppSearchField(hint: 'Search'), dir: TextDirection.ltr));
    final field = t.getRect(find.byType(AppSearchField));
    expect(t.getCenter(find.byIcon(Icons.search_rounded)).dx, lessThan(field.center.dx));
  });

  testWidgets('filter as you type: onChanged; × clears the text and calls onChanged with ""', (t) async {
    final seen = <String>[];
    final c = TextEditingController();
    await t.pumpWidget(host(AppSearchField(hint: 'دوّر', controller: c, onChanged: seen.add)));
    await t.enterText(find.byType(TextField), 'أحمد');
    await t.pump();
    expect(seen.last, 'أحمد');
    expect(find.byIcon(Icons.close_rounded), findsOneWidget);
    await t.tap(find.byIcon(Icons.close_rounded));
    await t.pump();
    expect(c.text, '');
    expect(seen.last, '');
    expect(find.byIcon(Icons.close_rounded), findsNothing);
  });

  testWidgets('search on submit: the × reloads through onSubmitted("") (the wallet / sales / cash screens)', (t) async {
    final submitted = <String>[];
    await t.pumpWidget(host(AppSearchField(hint: 'دوّر', onSubmitted: submitted.add)));
    await t.enterText(find.byType(TextField), '123');
    await t.testTextInput.receiveAction(TextInputAction.search);
    await t.pump();
    expect(submitted, ['123']);
    await t.tap(find.byIcon(Icons.close_rounded));
    await t.pump();
    expect(submitted, ['123', '']);
  });

  testWidgets('a screen\'s own button stays at the end (commissions «→»); dark theme; phone and tablet widths', (t) async {
    var go = 0;
    for (final (b, w) in [(Brightness.dark, 320.0), (Brightness.light, 900.0)]) {
      await t.pumpWidget(host(AppSearchField(hint: 'ابحث باسم المشروع', action: IconButton(icon: const Icon(Icons.arrow_forward_rounded), onPressed: () => go++)),
          b: b, width: w));
      expect(t.takeException(), isNull);
      expect(t.getSize(find.byType(AppSearchField)).height, AppSearchField.height);
      await t.tap(find.byIcon(Icons.arrow_forward_rounded));
    }
    expect(go, 2);
  });
}
