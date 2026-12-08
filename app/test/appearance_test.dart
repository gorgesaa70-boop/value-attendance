// «المظهر» (2026-12-08): each person's own look — colours, background, text size, … kept for them only.
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/jph/pages/settings/appearance_page.dart';
import 'package:jph_real_estate_hr/jph/services/app_controller.dart';
import 'package:jph_real_estate_hr/jph/theme/app_colors.dart';
import 'package:jph_real_estate_hr/jph/theme/appearance.dart';
import 'package:jph_real_estate_hr/jph/widgets/glass_ui.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  tearDown(() => Appearance.current = Appearance.defaults);

  test('untouched, the app keeps its exact orange', () {
    Appearance.current = Appearance.defaults;
    expect(AppColors.primary, const Color(0xFFE2501F));
    expect(AppColors.primaryLight, const Color(0xFFFF6A3D));
    expect(Glass.blue, const Color(0xFFD4401A));
    expect(Ar.accent.value, 0xFFFF6A3D);
    expect(Ar.info.value, 0xFF7FB4E8);
    expect(Glass.bg(true), const Color(0xFF1B1B1A));
  });

  test('a palette or a picked colour changes the app colours', () {
    Appearance.current = Appearance.defaults.copyWith(palette: 'harbor');
    expect(AppColors.primary, const Color(0xFF2F7C84));
    expect(Glass.blue, const Color(0xFF2F7C84));
    Appearance.current = Appearance.defaults.copyWith(palette: 'custom', primary: const Color(0xFF123456), secondary: const Color(0xFF654321));
    expect(AppColors.primary, const Color(0xFF123456));
    expect(Appearance.current.secondaryOn(false), const Color(0xFF654321));
  });

  test('the page tint keeps only the hue, soft', () {
    final a = Appearance.defaults.copyWith(tint: const Color(0xFFFF0000));
    final light = HSLColor.fromColor(a.page(false)!);
    final dark = HSLColor.fromColor(a.page(true)!);
    expect(light.lightness, closeTo(0.905, 0.01));
    expect(dark.lightness, closeTo(0.105, 0.01));
    expect(light.saturation, lessThanOrEqualTo(0.23));
  });

  test('saved and read back unchanged; bad values fall back safely', () {
    final a = Appearance.defaults.copyWith(
        theme: 'system', palette: 'sage', tint: const Color(0xFF336699), background: 'plain', textSize: 3, glow: 25,
        headingFont: 'Tajawal', glass: false, roundness: 8, compact: true, focusRing: 4, calm: true);
    expect(Appearance.fromJson(a.toJson()), a);
    final bad = Appearance.fromJson({'theme': 'pink', 'glow': 999, 'roundness': -5, 'textSize': 9, 'headingFont': 'Comic', 'primary': 'zz'});
    expect(bad.theme, 'dark');
    expect(bad.glow, 30);
    expect(bad.roundness, 0);
    expect(bad.textSize, 3);
    expect(bad.headingFont, 'Cairo');
    expect(bad.primary, isNull);
  });

  test('each person has their own look: one person changing it does not change another', () async {
    SharedPreferences.setMockInitialValues({});
    await Appearance.save('emp-a', Appearance.defaults.copyWith(palette: 'clay', calm: true));
    expect((await Appearance.load('emp-a'))!.palette, 'clay');
    expect(await Appearance.load('emp-b'), isNull);

    final c = AppController();
    await c.useAppearanceOf('emp-b');
    expect(c.appearance.palette, Appearance.defaultPalette);
    await c.useAppearanceOf('emp-a');
    expect(c.appearance.palette, 'clay');
    expect(c.appearance.calm, isTrue);
    await c.setAppearance(c.appearance.copyWith(glow: 10));
    expect((await Appearance.load('emp-a'))!.glow, 10);
    expect(await Appearance.load('emp-b'), isNull);
  });

  test('the theme follows the look (light / dark / system)', () async {
    SharedPreferences.setMockInitialValues({});
    final c = AppController();
    await c.useAppearanceOf('emp-a');
    await c.setAppearance(c.appearance.copyWith(theme: 'light'));
    expect(c.isDark, isFalse);
    await c.setAppearance(c.appearance.copyWith(theme: 'dark'));
    expect(c.isDark, isTrue);
    await c.setThemeMode(ThemeMode.light);
    expect(c.appearance.theme, 'light');
    expect((await Appearance.load('emp-a'))!.theme, 'light');
  });

  testWidgets('the «المظهر» page: picking a palette changes the look and saves it', (tester) async {
    SharedPreferences.setMockInitialValues({});
    tester.view.physicalSize = const Size(1400, 2600);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final c = AppController();
    await c.useAppearanceOf('emp-a');
    await tester.pumpWidget(ChangeNotifierProvider.value(
      value: c,
      child: const MaterialApp(home: Directionality(textDirection: TextDirection.rtl, child: AppearancePage())),
    ));
    await tester.pump();
    expect(find.text('المظهر'), findsWidgets);
    expect(find.text('الألوان الجاهزة'), findsOneWidget);
    expect(find.text('الخلفية'), findsOneWidget);
    await tester.tap(find.text('بحري'));
    await tester.pump();
    expect(c.appearance.palette, 'harbor');
    expect(AppColors.primary, const Color(0xFF2F7C84));
    await tester.tap(find.text('مُصمت'));
    await tester.pump();
    expect(c.appearance.glass, isFalse);
    await tester.tap(find.text('رجوع للافتراضي'));
    await tester.pump();
    expect(c.appearance.palette, Appearance.defaultPalette);
    expect(c.appearance.glass, isTrue);
    expect((await Appearance.load('emp-a'))!.palette, Appearance.defaultPalette);
    await tester.pump(const Duration(seconds: 1));
  });
}
