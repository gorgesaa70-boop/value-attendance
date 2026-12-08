import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// One ready-made pair of colours in «المظهر» (primary + secondary), in its light and its dark form.
class AppearancePalette {
  final String id;
  final String nameAr;
  final String nameEn;
  final Color primaryLight, secondaryLight, primaryDark, secondaryDark;
  const AppearancePalette(this.id, this.nameAr, this.nameEn, this.primaryLight, this.secondaryLight, this.primaryDark, this.secondaryDark);
}

/// The person's own look of the app (2026-12-08, «المظهر» in the settings): colours, background, text size, glow,
/// heading font, glass or solid cards, roundness, density, focus ring and motion.
///
/// It belongs to the signed-in person alone: it is kept on this device under their own id, so nobody else's app
/// changes, and another person signing in on the same phone gets their own (or the default) look.
class Appearance {
  /// the app's own orange look — the default, drawn exactly as before this setting existed
  static const String defaultPalette = 'valunivo';
  static const List<AppearancePalette> palettes = [
    AppearancePalette('valunivo', 'فاليو', 'Valunivo', Color(0xFFE2501F), Color(0xFF7FB4E8), Color(0xFFFF6A3D), Color(0xFF7FB4E8)),
    AppearancePalette('periwinkle', 'بنفسجي هادي', 'Periwinkle', Color(0xFF6581C0), Color(0xFFC3615A), Color(0xFF9DB2E6), Color(0xFFEE9A95)),
    AppearancePalette('harbor', 'بحري', 'Harbor', Color(0xFF2F7C84), Color(0xFFA8642A), Color(0xFF6CC3CB), Color(0xFFEAB07A)),
    AppearancePalette('sage', 'زيتي', 'Sage', Color(0xFF4F7D55), Color(0xFFB2564F), Color(0xFF93C79A), Color(0xFFEC9F98)),
    AppearancePalette('clay', 'طوبي', 'Clay', Color(0xFFB0573C), Color(0xFF4A6A94), Color(0xFFEE9A7D), Color(0xFF9DB5DC)),
    AppearancePalette('graphite', 'رمادي فحمي', 'Graphite', Color(0xFF2D2D30), Color(0xFF6581C0), Color(0xFFE6E6E8), Color(0xFF9DB2E6)),
  ];

  static const List<double> textScales = [0.9, 1.0, 1.1, 1.2]; // S M L XL
  static const List<String> headingFonts = ['Cairo', 'Tajawal'];

  /// 'light' | 'dark' | 'system'
  final String theme;
  /// a palette id, or 'custom' once a colour was picked by hand
  final String palette;
  /// the hand-picked colours (null: the palette's)
  final Color? primary, secondary;
  /// the page colour: only its hue is used, kept soft (null: the app's warm paper / smoked glass)
  final Color? tint;
  /// 'photo' (the soft room, the default) | 'plain' (just the tint colour) | 'mine' (a picture from this device)
  final String background;
  /// the picture for [background] == 'mine' (a file on the phone / computer, or data: on the web)
  final String? backgroundImage;
  /// index into [textScales]
  final int textSize;
  /// a soft halo on the main buttons and the active page, 0 … 30 (%)
  final int glow;
  final String headingFont;
  /// true: frosted glass cards (the app's look); false: solid cards
  final bool glass;
  /// corner roundness of cards, 0 … 20 px (20 = as before)
  final int roundness;
  final bool compact;
  /// the focus ring width for keyboard users, 2 … 4 px
  final int focusRing;
  /// true: «هادي» — every animation off
  final bool calm;

  const Appearance({
    this.theme = 'dark',
    this.palette = defaultPalette,
    this.primary,
    this.secondary,
    this.tint,
    this.background = 'photo',
    this.backgroundImage,
    this.textSize = 1,
    this.glow = 0,
    this.headingFont = 'Cairo',
    this.glass = true,
    this.roundness = 20,
    this.compact = false,
    this.focusRing = 2,
    this.calm = false,
  });

  static const Appearance defaults = Appearance();

  /// the look in use right now (read by AppColors / Glass / Ar while the app draws)
  static Appearance current = defaults;
  /// whether the app is drawing dark right now (kept in step by AppController)
  static bool dark = true;

  Appearance copyWith({
    String? theme,
    String? palette,
    Color? primary,
    Color? secondary,
    Color? tint,
    bool clearColors = false,
    bool clearTint = false,
    String? background,
    String? backgroundImage,
    int? textSize,
    int? glow,
    String? headingFont,
    bool? glass,
    int? roundness,
    bool? compact,
    int? focusRing,
    bool? calm,
  }) =>
      Appearance(
        theme: theme ?? this.theme,
        palette: palette ?? this.palette,
        primary: clearColors ? null : (primary ?? this.primary),
        secondary: clearColors ? null : (secondary ?? this.secondary),
        tint: clearTint ? null : (tint ?? this.tint),
        background: background ?? this.background,
        backgroundImage: backgroundImage ?? this.backgroundImage,
        textSize: textSize ?? this.textSize,
        glow: glow ?? this.glow,
        headingFont: headingFont ?? this.headingFont,
        glass: glass ?? this.glass,
        roundness: roundness ?? this.roundness,
        compact: compact ?? this.compact,
        focusRing: focusRing ?? this.focusRing,
        calm: calm ?? this.calm,
      );

  // ---------------------------------------------------------------- the colours the app reads

  AppearancePalette get _pal => palettes.firstWhere((p) => p.id == palette, orElse: () => palettes.first);

  /// true while nothing about the colours was changed: the app keeps its own exact orange constants
  bool get isDefaultColors => palette == defaultPalette && primary == null && secondary == null;

  /// the deep primary: fills with white text on them (buttons, the chosen segment, the card)
  Color get primaryFill => primary ?? _pal.primaryLight;

  /// the bright primary: accents, icons and text on the dark glass
  Color primaryBright(bool d) {
    if (primary != null) return d ? lighten(primary!, 0.14) : primary!;
    return d ? _pal.primaryDark : _pal.primaryLight;
  }

  Color secondaryOn(bool d) {
    if (secondary != null) return d ? lighten(secondary!, 0.1) : secondary!;
    return d ? _pal.secondaryDark : _pal.secondaryLight;
  }

  /// the soft page colour for the tint (only its hue is used), or null for the app's own
  Color? page(bool d) {
    final t = tint;
    if (t == null) return null;
    final h = HSLColor.fromColor(t);
    return HSLColor.fromAHSL(1, h.hue, h.saturation.clamp(0.0, 0.22), d ? 0.105 : 0.905).toColor();
  }

  double get textScale => textScales[textSize.clamp(0, textScales.length - 1)];

  /// a corner radius scaled by the person's roundness (the app's radii were drawn for 20)
  double radius(double r) => r * roundness.clamp(0, 20) / 20;

  // ---------------------------------------------------------------- the app theme with the person's look on it

  /// density, heading font, focus ring, roundness and glow laid over the app's light / dark theme
  ThemeData styleTheme(ThemeData t) {
    var out = t;
    if (compact) out = out.copyWith(visualDensity: VisualDensity.compact);
    if (headingFont != 'Cairo') {
      TextStyle? h(TextStyle? s) => s?.copyWith(fontFamily: headingFont);
      TextTheme heads(TextTheme tt) => tt.copyWith(
            displayLarge: h(tt.displayLarge),
            displayMedium: h(tt.displayMedium),
            displaySmall: h(tt.displaySmall),
            headlineLarge: h(tt.headlineLarge),
            headlineMedium: h(tt.headlineMedium),
            headlineSmall: h(tt.headlineSmall),
            titleLarge: h(tt.titleLarge),
          );
      out = out.copyWith(textTheme: heads(out.textTheme), primaryTextTheme: heads(out.primaryTextTheme));
    }
    final primaryNow = out.colorScheme.primary;
    if (focusRing != 2 || roundness != 20) {
      final r = BorderRadius.circular(radius(12));
      out = out.copyWith(
        inputDecorationTheme: out.inputDecorationTheme.copyWith(
          border: OutlineInputBorder(borderRadius: r),
          focusedBorder: focusRing != 2 ? OutlineInputBorder(borderRadius: r, borderSide: BorderSide(color: primaryNow, width: focusRing.toDouble())) : null,
        ),
      );
    }
    if (roundness != 20) {
      out = out.copyWith(
        cardTheme: out.cardTheme.copyWith(shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(radius(16)))),
        dialogTheme: out.dialogTheme.copyWith(
            shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(radius(26)), side: const BorderSide(color: Color(0x40FFFFFF)))),
      );
    }
    final btn = out.elevatedButtonTheme.style;
    final extra = ButtonStyle(
      shape: roundness != 20 ? WidgetStatePropertyAll(RoundedRectangleBorder(borderRadius: BorderRadius.circular(radius(12)))) : null,
      elevation: glow > 0 ? WidgetStatePropertyAll(2 + glow / 3) : null,
      shadowColor: glow > 0 ? WidgetStatePropertyAll(primaryNow.withOpacity((glow / 30) * 0.8)) : null,
    );
    out = out.copyWith(elevatedButtonTheme: ElevatedButtonThemeData(style: extra.merge(btn)));
    return out;
  }

  // ---------------------------------------------------------------- helpers

  static Color lighten(Color c, double by) {
    final h = HSLColor.fromColor(c);
    return h.withLightness((h.lightness + by).clamp(0.0, 1.0)).toColor();
  }

  static Color darken(Color c, double by) => lighten(c, -by);

  /// a Material swatch around [c] (50 … 900), so `.shade700` etc. follow the chosen colour
  static MaterialColor swatch(Color c) {
    Color mix(Color other, double t) => Color.lerp(c, other, t)!;
    return MaterialColor(c.value, {
      50: mix(Colors.white, 0.90),
      100: mix(Colors.white, 0.80),
      200: mix(Colors.white, 0.62),
      300: mix(Colors.white, 0.44),
      400: mix(Colors.white, 0.22),
      500: c,
      600: mix(Colors.black, 0.10),
      700: mix(Colors.black, 0.20),
      800: mix(Colors.black, 0.34),
      900: mix(Colors.black, 0.48),
    });
  }

  static String hex(Color c) => '#${(c.value & 0xFFFFFF).toRadixString(16).padLeft(6, '0')}';

  static Color? parseHex(String s) {
    var t = s.trim().replaceAll('#', '');
    if (t.length == 3) t = t.split('').map((ch) => '$ch$ch').join();
    if (t.length != 6 || int.tryParse(t, radix: 16) == null) return null;
    return Color(0xFF000000 | int.parse(t, radix: 16));
  }

  // ---------------------------------------------------------------- stored per person

  Map<String, dynamic> toJson() => {
        'v': 1,
        'theme': theme,
        'palette': palette,
        if (primary != null) 'primary': hex(primary!),
        if (secondary != null) 'secondary': hex(secondary!),
        if (tint != null) 'tint': hex(tint!),
        'background': background,
        if (backgroundImage != null) 'backgroundImage': backgroundImage,
        'textSize': textSize,
        'glow': glow,
        'headingFont': headingFont,
        'glass': glass,
        'roundness': roundness,
        'compact': compact,
        'focusRing': focusRing,
        'calm': calm,
      };

  static Appearance fromJson(Map<String, dynamic> j) {
    int i(String k, int def, int lo, int hi) => ((j[k] as num?)?.toInt() ?? def).clamp(lo, hi);
    String s(String k, String def, List<String> allowed) => allowed.contains(j[k]) ? j[k] as String : def;
    return Appearance(
      theme: s('theme', 'dark', const ['light', 'dark', 'system']),
      palette: s('palette', defaultPalette, [...palettes.map((p) => p.id), 'custom']),
      primary: parseHex('${j['primary'] ?? ''}'),
      secondary: parseHex('${j['secondary'] ?? ''}'),
      tint: parseHex('${j['tint'] ?? ''}'),
      background: s('background', 'photo', const ['photo', 'plain', 'mine']),
      backgroundImage: (j['backgroundImage'] is String && (j['backgroundImage'] as String).isNotEmpty) ? j['backgroundImage'] as String : null,
      textSize: i('textSize', 1, 0, textScales.length - 1),
      glow: i('glow', 0, 0, 30),
      headingFont: s('headingFont', 'Cairo', headingFonts),
      glass: j['glass'] is bool ? j['glass'] as bool : true,
      roundness: i('roundness', 20, 0, 20),
      compact: j['compact'] == true,
      focusRing: i('focusRing', 2, 2, 4),
      calm: j['calm'] == true,
    );
  }

  static String _key(String? uid) => 'appearance_v1:${(uid == null || uid.isEmpty) ? '-' : uid}';

  /// the person's saved look, or null when they never changed it
  static Future<Appearance?> load(String? uid) async {
    try {
      final p = await SharedPreferences.getInstance();
      final raw = p.getString(_key(uid));
      if (raw == null || raw.isEmpty) return null;
      final j = jsonDecode(raw);
      return j is Map ? fromJson(j.cast<String, dynamic>()) : null;
    } catch (_) {
      return null;
    }
  }

  static Future<void> save(String? uid, Appearance a) async {
    try {
      final p = await SharedPreferences.getInstance();
      await p.setString(_key(uid), jsonEncode(a.toJson()));
    } catch (_) {}
  }

  @override
  bool operator ==(Object other) => other is Appearance && jsonEncode(other.toJson()) == jsonEncode(toJson());

  @override
  int get hashCode => jsonEncode(toJson()).hashCode;
}
