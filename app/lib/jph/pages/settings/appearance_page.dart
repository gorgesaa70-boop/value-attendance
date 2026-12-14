import 'dart:convert';

import 'package:flutter/material.dart' hide Text;
import 'package:image_picker/image_picker.dart';
import 'package:provider/provider.dart';

import '../../services/app_controller.dart';
import '../../theme/appearance.dart';
import '../../widgets/app_background.dart';
import '../../widgets/glass_ui.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';
import '../../../core/upload_image.dart';

/// «المظهر» (2026-12-08, owner): each person picks their own look — theme, colours, background, text size, glow,
/// heading font, glass or solid cards, roundness, density, focus ring and motion. The whole app follows at once, and it
/// is kept for this person only (on this device, under their own account): nobody else's app changes.
class AppearancePage extends StatefulWidget {
  const AppearancePage({super.key});

  @override
  State<AppearancePage> createState() => _AppearancePageState();
}

class _AppearancePageState extends State<AppearancePage> {
  late Appearance _a;
  bool _busyImage = false;

  @override
  void initState() {
    super.initState();
    _a = context.read<AppController>().appearance;
  }

  /// show it at once here, and make the whole app follow
  void _set(Appearance a, {bool save = true}) {
    setState(() => _a = a);
    if (save) context.read<AppController>().setAppearance(a);
  }

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    final wide = MediaQuery.of(context).size.width >= 980;
    final settings = _settings(isDark);
    final preview = _Preview(a: _a, isDark: isDark);
    return AppBackground(
      child: Scaffold(
        backgroundColor: Colors.transparent,
        appBar: AppBar(
          backgroundColor: Colors.transparent,
          elevation: 0,
          title: const Text('المظهر', style: TextStyle(fontSize: 18, fontWeight: FontWeight.w700)),
          leading: IconButton(icon: const Icon(Icons.arrow_back), onPressed: () => Navigator.of(context).pop()),
        ),
        body: wide
            ? Padding(
                padding: const EdgeInsets.all(16),
                child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Expanded(flex: 3, child: ListView(children: [settings])),
                  const SizedBox(width: 16),
                  Expanded(flex: 2, child: SingleChildScrollView(child: preview)),
                ]),
              )
            : ListView(padding: const EdgeInsets.all(16), children: [preview, const SizedBox(height: 14), settings]),
      ),
    );
  }

  // ---------------------------------------------------------------- the settings card

  Widget _settings(bool d) {
    final pal = Appearance.palettes;
    final primaryNow = _a.primary ?? _paletteOf(_a.palette).primaryLight;
    final secondaryNow = _a.secondary ?? _paletteOf(_a.palette).secondaryLight;
    final rows = <Widget>[
      _row(d, 'الوضع', 'تلقائي بيمشي مع وضع الموبايل.',
          _segments<String>(d, const [('light', 'فاتح', Icons.light_mode_outlined), ('dark', 'غامق', Icons.dark_mode_outlined), ('system', 'تلقائي', Icons.brightness_auto_outlined)],
              _a.theme, (v) => _set(_a.copyWith(theme: v)))),
      _row(d, 'الألوان الجاهزة', 'اللون الأساسي والثانوي مع بعض.',
          Wrap(spacing: 8, runSpacing: 8, children: [
            for (final p in pal)
              _paletteChip(d, p, selected: _a.palette == p.id && _a.primary == null && _a.secondary == null,
                  onTap: () => _set(_a.copyWith(palette: p.id, clearColors: true))),
          ])),
      _row(d, 'اللون الأساسي', 'اسمك، الكارت، الأزرار، الأعمدة، علامة الصفحة المفتوحة والتركيز.',
          _colorField(d, primaryNow, (c) => _set(_a.copyWith(palette: 'custom', primary: c, secondary: secondaryNow)))),
      _row(d, 'اللون الثانوي', 'السلسلة التانية في الرسوم، الاختيارات المحددة، واللمسات الدافية.',
          _colorField(d, secondaryNow, (c) => _set(_a.copyWith(palette: 'custom', primary: primaryNow, secondary: c)))),
      _row(d, 'لون الصفحة', 'لون خلفية الصفحات. بيتاخد منه درجة اللون بس، وبيفضل هادي.',
          Row(mainAxisSize: MainAxisSize.min, children: [
            _colorField(d, _a.tint ?? (d ? const Color(0xFF1B1B1A) : const Color(0xFFE9E6E1)), (c) => _set(_a.copyWith(tint: c))),
            if (_a.tint != null) ...[
              const SizedBox(width: 6),
              TextButton(onPressed: () => _set(_a.copyWith(clearTint: true)), child: const Text('الأصلي')),
            ],
          ])),
      _row(d, 'الخلفية', 'تقدر تغيّرها لنفسك بس — محدش غيرك بيشوفها.', _backgroundPicker(d)),
      _row(d, 'حجم الخط', null,
          _segments<int>(d, const [(0, 'صغير', null), (1, 'عادي', null), (2, 'كبير', null), (3, 'أكبر', null)], _a.textSize,
              (v) => _set(_a.copyWith(textSize: v)))),
      _row(d, 'التوهج', 'هالة خفيفة حوالين الزرار الأساسي والصفحة المفتوحة.',
          _slider(d, _a.glow.toDouble(), 0, 30, 6, '${_a.glow}%', (v) => _a.copyWith(glow: v.round()))),
      _row(d, 'خط العناوين', 'العناوين والأرقام الكبيرة بس.',
          _segments<String>(d, const [('Cairo', 'Cairo', null), ('Tajawal', 'Tajawal', null)], _a.headingFont,
              (v) => _set(_a.copyWith(headingFont: v)), fontOf: (v) => v)),
      _row(d, 'شكل الكروت', null,
          _segments<bool>(d, const [(true, 'زجاج', null), (false, 'مُصمت', null)], _a.glass, (v) => _set(_a.copyWith(glass: v)))),
      _row(d, 'استدارة الحواف', null,
          _slider(d, _a.roundness.toDouble(), 0, 20, 10, '${_a.roundness}px', (v) => _a.copyWith(roundness: v.round()))),
      _row(d, 'الكثافة', null,
          _segments<bool>(d, const [(false, 'مريح', null), (true, 'مضغوط', null)], _a.compact, (v) => _set(_a.copyWith(compact: v)))),
      _row(d, 'حلقة التركيز', 'لمستخدمي الكيبورد.',
          _slider(d, _a.focusRing.toDouble(), 2, 4, 2, '${_a.focusRing}px', (v) => _a.copyWith(focusRing: v.round()))),
      _row(d, 'الحركة', '«هادية» بتوقف كل الحركات.',
          _segments<bool>(d, const [(false, 'كاملة', null), (true, 'هادية', null)], _a.calm, (v) => _set(_a.copyWith(calm: v)))),
    ];
    return Container(
      padding: const EdgeInsets.fromLTRB(18, 8, 18, 18),
      decoration: Glass.panel(d),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        for (var i = 0; i < rows.length; i++) ...[
          rows[i],
          if (i < rows.length - 1) Divider(height: 1, color: Glass.line(d)),
        ],
        const SizedBox(height: 14),
        Container(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
          decoration: BoxDecoration(color: Glass.blue.withOpacity(d ? 0.16 : 0.10), borderRadius: BorderRadius.circular(_a.radius(14))),
          child: Row(children: [
            Icon(Icons.auto_awesome_rounded, size: 18, color: Glass.accentText),
            const SizedBox(width: 8),
            const Expanded(
                child: Text('غيّر أي إعداد والتطبيق كله بيتغير معاه. ده لحسابك انت بس على الجهاز ده.',
                    style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600))),
            TextButton.icon(
              onPressed: _a == Appearance.defaults.copyWith(theme: _a.theme) ? null : _reset,
              icon: const Icon(Icons.refresh_rounded, size: 18),
              label: const Text('رجوع للافتراضي'),
            ),
          ]),
        ),
      ]),
    );
  }

  void _reset() => _set(Appearance.defaults.copyWith(theme: _a.theme));

  AppearancePalette _paletteOf(String id) =>
      Appearance.palettes.firstWhere((p) => p.id == id, orElse: () => Appearance.palettes.first);

  Widget _row(bool d, String title, String? sub, Widget control) {
    final head = Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Text(title, style: TextStyle(fontSize: 15, fontWeight: FontWeight.w700, color: Glass.ink(d))),
      if (sub != null) ...[
        const SizedBox(height: 2),
        Text(sub, style: TextStyle(fontSize: 12.5, height: 1.4, color: Glass.muted(d))),
      ],
    ]);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 14),
      child: LayoutBuilder(builder: (context, c) {
        if (c.maxWidth < 560) {
          return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [head, const SizedBox(height: 10), control]);
        }
        return Row(crossAxisAlignment: CrossAxisAlignment.center, children: [
          SizedBox(width: 220, child: head),
          const SizedBox(width: 16),
          Expanded(child: Align(alignment: AlignmentDirectional.centerStart, child: control)),
        ]);
      }),
    );
  }

  Widget _segments<T>(bool d, List<(T, String, IconData?)> items, T value, ValueChanged<T> onTap, {String? Function(String)? fontOf}) {
    return Container(
      padding: const EdgeInsets.all(3),
      decoration: BoxDecoration(color: Glass.track(d), borderRadius: BorderRadius.circular(22)),
      // wraps to a second line on a narrow phone instead of running off the screen
      child: Wrap(children: [
        for (final (v, label, icon) in items)
          Semantics(
            selected: v == value,
            button: true,
            child: GestureDetector(
              onTap: () => onTap(v),
              child: AnimatedContainer(
                duration: Duration(milliseconds: _a.calm ? 0 : 200),
                padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
                decoration: BoxDecoration(
                  color: v == value ? (d ? Colors.white.withOpacity(0.14) : Colors.white) : Colors.transparent,
                  borderRadius: BorderRadius.circular(99),
                ),
                child: Row(mainAxisSize: MainAxisSize.min, children: [
                  if (icon != null) ...[Icon(icon, size: 16, color: v == value ? Glass.ink(d) : Glass.muted(d)), const SizedBox(width: 6)],
                  Text(label,
                      style: TextStyle(
                          fontSize: 13,
                          fontFamily: fontOf?.call(label),
                          fontWeight: v == value ? FontWeight.w700 : FontWeight.w500,
                          color: v == value ? Glass.ink(d) : Glass.muted(d))),
                ]),
              ),
            ),
          ),
      ]),
    );
  }

  Widget _paletteChip(bool d, AppearancePalette p, {required bool selected, required VoidCallback onTap}) {
    final c1 = d ? p.primaryDark : p.primaryLight;
    final c2 = d ? p.secondaryDark : p.secondaryLight;
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(99),
      child: Container(
        padding: const EdgeInsets.fromLTRB(12, 6, 8, 6),
        decoration: BoxDecoration(
          color: Glass.track(d),
          borderRadius: BorderRadius.circular(99),
          border: Border.all(color: selected ? c1 : Colors.transparent, width: 2),
        ),
        child: Row(mainAxisSize: MainAxisSize.min, children: [
          SizedBox(
            width: 30,
            height: 18,
            child: Stack(children: [
              Positioned(left: 0, child: _dot(c1)),
              Positioned(left: 12, child: _dot(c2)),
            ]),
          ),
          const SizedBox(width: 6),
          Text(p.nameAr, style: TextStyle(fontSize: 13, fontWeight: selected ? FontWeight.w700 : FontWeight.w500, color: Glass.ink(d))),
        ]),
      ),
    );
  }

  Widget _dot(Color c) => Container(width: 18, height: 18, decoration: BoxDecoration(color: c, shape: BoxShape.circle));

  Widget _colorField(bool d, Color c, ValueChanged<Color> onPick) {
    return Row(mainAxisSize: MainAxisSize.min, children: [
      SizedBox(
        width: 120,
        child: TextFormField(
          key: ValueKey(Appearance.hex(c)),
          initialValue: Appearance.hex(c),
          textDirection: TextDirection.ltr,
          style: TextStyle(fontWeight: FontWeight.w700, color: Glass.ink(d)),
          decoration: const InputDecoration(isDense: true, contentPadding: EdgeInsets.symmetric(horizontal: 12, vertical: 12)),
          onFieldSubmitted: (v) {
            final p = Appearance.parseHex(v);
            if (p != null) onPick(p);
          },
        ),
      ),
      const SizedBox(width: 8),
      InkWell(
        borderRadius: BorderRadius.circular(12),
        onTap: () async {
          final picked = await showDialog<Color>(context: context, builder: (_) => _ColorDialog(initial: c, isDark: d));
          if (picked != null) onPick(picked);
        },
        child: Container(
          width: 42,
          height: 42,
          decoration: BoxDecoration(color: c, borderRadius: BorderRadius.circular(12), border: Border.all(color: Glass.line(d), width: 2)),
        ),
      ),
    ]);
  }

  Widget _slider(bool d, double value, double min, double max, int divisions, String label, Appearance Function(double) build) {
    return Row(children: [
      Expanded(
        child: Slider(
          value: value.clamp(min, max),
          min: min,
          max: max,
          divisions: divisions,
          activeColor: Glass.blue,
          // the preview follows the finger, the whole app when it is let go
          onChanged: (v) => _set(build(v), save: false),
          onChangeEnd: (v) => _set(build(v)),
        ),
      ),
      Container(
        width: 58,
        padding: const EdgeInsets.symmetric(vertical: 6),
        alignment: Alignment.center,
        decoration: BoxDecoration(color: Glass.blue.withOpacity(0.14), borderRadius: BorderRadius.circular(10)),
        child: Text(label, textDirection: TextDirection.ltr, style: TextStyle(fontWeight: FontWeight.w700, color: Glass.accentText, fontSize: 12.5)),
      ),
    ]);
  }

  Widget _backgroundPicker(bool d) {
    return Wrap(spacing: 8, runSpacing: 8, crossAxisAlignment: WrapCrossAlignment.center, children: [
      _segments<String>(d, const [('photo', 'الصورة الأصلية', Icons.image_outlined), ('plain', 'لون الصفحة', Icons.format_color_fill_rounded), ('mine', 'صورة من عندي', Icons.add_photo_alternate_outlined)],
          _a.background, (v) {
        if (v == 'mine' && _a.backgroundImage == null) {
          _pickImage();
        } else {
          _set(_a.copyWith(background: v));
        }
      }),
      if (_a.background == 'mine')
        TextButton.icon(
          onPressed: _busyImage ? null : _pickImage,
          icon: _busyImage
              ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
              : const Icon(Icons.photo_library_outlined, size: 18),
          label: const Text('غيّر الصورة'),
        ),
    ]);
  }

  Future<void> _pickImage() async {
    setState(() => _busyImage = true);
    try {
      // small enough to keep on the device with the rest of the look (it only sits blurred behind a veil)
      final x = await ImagePicker().pickImage(source: ImageSource.gallery, maxWidth: 1600, maxHeight: 1600, imageQuality: 72);
      if (x == null) return;
      final bytes = await photoBytes(x);
      if (!mounted) return;
      final mime = (x.mimeType ?? '').isNotEmpty ? x.mimeType! : 'image/jpeg';
      _set(_a.copyWith(background: 'mine', backgroundImage: 'data:$mime;base64,${base64Encode(bytes)}'));
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('مقدرتش أفتح الصورة — جرّب صورة تانية')));
      }
    } finally {
      if (mounted) setState(() => _busyImage = false);
    }
  }
}

/// The live preview: the card, the buttons, the chips, a search field and the chart line in the chosen colours.
class _Preview extends StatelessWidget {
  final Appearance a;
  final bool isDark;
  const _Preview({required this.a, required this.isDark});

  @override
  Widget build(BuildContext context) {
    final d = isDark;
    final fill = a.isDefaultColors ? const Color(0xFFD4401A) : a.primaryFill;
    final bright = a.isDefaultColors ? (d ? const Color(0xFFFF6A3D) : const Color(0xFFE2501F)) : a.primaryBright(d);
    final second = a.secondaryOn(d);
    final r = a.radius;
    final glow = a.glow <= 0 ? null : [BoxShadow(color: fill.withOpacity((a.glow / 30) * 0.55), blurRadius: 10 + a.glow * 0.8, spreadRadius: a.glow / 10)];
    final name = context.read<AppController>().companyName ?? 'فاليو نيفو';
    final scale = a.textScale;
    final panel = a.glass ? Glass.panel(d) : BoxDecoration(color: Glass.solid(d), borderRadius: BorderRadius.circular(r(20)));
    return Container(
      padding: const EdgeInsets.all(18),
      decoration: panel,
      child: MediaQuery(
        data: MediaQuery.of(context).copyWith(textScaler: TextScaler.linear(scale)),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text('معاينة', style: TextStyle(fontSize: 15, fontWeight: FontWeight.w700, color: Glass.ink(d))),
          const SizedBox(height: 14),
          // the card in the primary colour
          Container(
            height: 170,
            width: double.infinity,
            clipBehavior: Clip.antiAlias,
            padding: const EdgeInsets.all(16),
            decoration: BoxDecoration(
              gradient: LinearGradient(colors: [fill, Color.lerp(fill, Colors.white, 0.18)!], begin: Alignment.topLeft, end: Alignment.bottomRight),
              borderRadius: BorderRadius.circular(r(18)),
              boxShadow: glow,
            ),
            child: Stack(children: [
              PositionedDirectional(
                end: -60,
                bottom: -80,
                child: Container(width: 200, height: 200, decoration: BoxDecoration(shape: BoxShape.circle, color: Colors.white.withOpacity(0.08))),
              ),
              Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text('كارت الموظف', style: TextStyle(color: Colors.white.withOpacity(0.9), fontWeight: FontWeight.w700, letterSpacing: 1)),
                const Spacer(),
                Text(name,
                    style: TextStyle(color: Colors.white, fontSize: 20, fontWeight: FontWeight.w800, fontFamily: a.headingFont)),
                const SizedBox(height: 4),
                Text('حاضر من 09:02 ص', style: TextStyle(color: Colors.white.withOpacity(0.85), fontSize: 12.5)),
              ]),
            ]),
          ),
          const SizedBox(height: 14),
          Wrap(spacing: 8, runSpacing: 8, children: [
            Container(
              padding: EdgeInsets.symmetric(horizontal: 18, vertical: a.compact ? 8 : 11),
              decoration: BoxDecoration(color: fill, borderRadius: BorderRadius.circular(r(12)), boxShadow: glow),
              child: const Text('تسجيل حضور', style: TextStyle(color: Colors.white, fontWeight: FontWeight.w700)),
            ),
            Container(
              padding: EdgeInsets.symmetric(horizontal: 18, vertical: a.compact ? 8 : 11),
              decoration: BoxDecoration(color: bright.withOpacity(0.15), borderRadius: BorderRadius.circular(r(12))),
              child: Text('طلب إجازة', style: TextStyle(color: bright, fontWeight: FontWeight.w700)),
            ),
          ]),
          const SizedBox(height: 12),
          Wrap(spacing: 8, runSpacing: 8, children: [
            _chip('محدد', second.withOpacity(0.18), second, dot: true),
            _chip('مبيعات', second, Colors.white),
            _chip('تمام', Ar.green.withOpacity(0.18), Glass.goodOn(d), dot: true),
          ]),
          const SizedBox(height: 12),
          Container(
            padding: EdgeInsets.symmetric(horizontal: 14, vertical: a.compact ? 9 : 13),
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(r(12)),
              border: Border.all(color: bright, width: a.focusRing.toDouble()),
            ),
            child: Row(children: [
              Icon(Icons.search_rounded, size: 18, color: Glass.muted(d)),
              const SizedBox(width: 8),
              Text('ابحث عن موظف…', style: TextStyle(color: Glass.muted(d))),
            ]),
          ),
          const SizedBox(height: 12),
          SizedBox(height: 70, width: double.infinity, child: CustomPaint(painter: _Line(bright, second))),
          const SizedBox(height: 6),
          Text('الخط والكارت بياخدوا اللون الأساسي، والخط المتقطع الثانوي.',
              style: TextStyle(fontSize: 12, color: Glass.muted(d))),
        ]),
      ),
    );
  }

  Widget _chip(String t, Color bg, Color fg, {bool dot = false}) => Container(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
        decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(99)),
        child: Row(mainAxisSize: MainAxisSize.min, children: [
          if (dot) ...[Container(width: 6, height: 6, decoration: BoxDecoration(color: fg, shape: BoxShape.circle)), const SizedBox(width: 6)],
          Text(t, style: TextStyle(color: fg, fontSize: 12.5, fontWeight: FontWeight.w700)),
        ]),
      );
}

class _Line extends CustomPainter {
  final Color c1, c2;
  _Line(this.c1, this.c2);

  @override
  void paint(Canvas canvas, Size s) {
    const ys = [0.72, 0.62, 0.78, 0.45, 0.55, 0.35, 0.48, 0.22, 0.3, 0.08];
    const ys2 = [0.85, 0.8, 0.82, 0.7, 0.74, 0.62, 0.66, 0.55, 0.6, 0.5];
    Path path(List<double> v) {
      final p = Path()..moveTo(0, v[0] * s.height);
      for (var i = 1; i < v.length; i++) {
        final x0 = (i - 1) / (v.length - 1) * s.width, x1 = i / (v.length - 1) * s.width;
        final mx = (x0 + x1) / 2;
        p.cubicTo(mx, v[i - 1] * s.height, mx, v[i] * s.height, x1, v[i] * s.height);
      }
      return p;
    }

    final p1 = path(ys);
    final area = Path.from(p1)
      ..lineTo(s.width, s.height)
      ..lineTo(0, s.height)
      ..close();
    canvas.drawPath(area, Paint()..shader = LinearGradient(colors: [c1.withOpacity(0.28), c1.withOpacity(0)], begin: Alignment.topCenter, end: Alignment.bottomCenter).createShader(Offset.zero & s));
    final p2 = path(ys2);
    final dash = Paint()
      ..color = c2
      ..style = PaintingStyle.stroke
      ..strokeWidth = 2;
    for (final m in p2.computeMetrics()) {
      for (double t = 0; t < m.length; t += 10) {
        canvas.drawPath(m.extractPath(t, (t + 5).clamp(0, m.length)), dash);
      }
    }
    canvas.drawPath(p1, Paint()
      ..color = c1
      ..style = PaintingStyle.stroke
      ..strokeWidth = 2.5);
  }

  @override
  bool shouldRepaint(covariant _Line o) => o.c1 != c1 || o.c2 != c2;
}

/// A small colour picker: a grid of ready colours, the hue / shade sliders and the hex code.
class _ColorDialog extends StatefulWidget {
  final Color initial;
  final bool isDark;
  const _ColorDialog({required this.initial, required this.isDark});

  @override
  State<_ColorDialog> createState() => _ColorDialogState();
}

class _ColorDialogState extends State<_ColorDialog> {
  late HSLColor _h;
  late final TextEditingController _hex;

  static const _ready = [
    Color(0xFFE2501F), Color(0xFFD4401A), Color(0xFFB0573C), Color(0xFFC3615A), Color(0xFFE0B866), Color(0xFFA8642A),
    Color(0xFF4F7D55), Color(0xFF2F7C84), Color(0xFF19733A), Color(0xFF6581C0), Color(0xFF4A6A94), Color(0xFF7FB4E8),
    Color(0xFF7A4FC0), Color(0xFFB24F8E), Color(0xFF2D2D30), Color(0xFF59554E), Color(0xFF8F8B84), Color(0xFFE5E5E8),
  ];

  @override
  void initState() {
    super.initState();
    _h = HSLColor.fromColor(widget.initial);
    _hex = TextEditingController(text: Appearance.hex(widget.initial));
  }

  @override
  void dispose() {
    _hex.dispose();
    super.dispose();
  }

  void _setColor(Color c, {bool fromHex = false}) {
    setState(() {
      _h = HSLColor.fromColor(c);
      if (!fromHex) _hex.text = Appearance.hex(c);
    });
  }

  @override
  Widget build(BuildContext context) {
    final c = _h.toColor();
    return AlertDialog(
      title: const Text('اختار اللون'),
      content: SizedBox(
        width: 340,
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          Wrap(spacing: 8, runSpacing: 8, children: [
            for (final r in _ready)
              InkWell(
                onTap: () => _setColor(r),
                borderRadius: BorderRadius.circular(10),
                child: Container(
                  width: 42,
                  height: 42,
                  decoration: BoxDecoration(
                    color: r,
                    borderRadius: BorderRadius.circular(10),
                    border: Border.all(color: r.value == c.value ? Glass.ink(widget.isDark) : Colors.transparent, width: 2),
                  ),
                ),
              ),
          ]),
          const SizedBox(height: 12),
          Row(children: [
            const SizedBox(width: 56, child: Text('اللون')),
            Expanded(
              child: Slider(value: _h.hue, min: 0, max: 360, activeColor: c, onChanged: (v) => _setColor(_h.withHue(v).toColor())),
            ),
          ]),
          Row(children: [
            const SizedBox(width: 56, child: Text('الدرجة')),
            Expanded(
              child: Slider(
                  value: _h.lightness, min: 0.05, max: 0.95, activeColor: c, onChanged: (v) => _setColor(_h.withLightness(v).toColor())),
            ),
          ]),
          Row(children: [
            const SizedBox(width: 56, child: Text('التشبع')),
            Expanded(
              child: Slider(value: _h.saturation, min: 0, max: 1, activeColor: c, onChanged: (v) => _setColor(_h.withSaturation(v).toColor())),
            ),
          ]),
          const SizedBox(height: 8),
          Row(children: [
            Container(width: 42, height: 42, decoration: BoxDecoration(color: c, borderRadius: BorderRadius.circular(10))),
            const SizedBox(width: 10),
            Expanded(
              child: TextField(
                controller: _hex,
                textDirection: TextDirection.ltr,
                decoration: const InputDecoration(labelText: 'كود اللون', isDense: true),
                onChanged: (v) {
                  final p = Appearance.parseHex(v);
                  if (p != null) _setColor(p, fromHex: true);
                },
              ),
            ),
          ]),
        ]),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.pop(context), child: const Text('إلغاء')),
        ElevatedButton(
          style: ElevatedButton.styleFrom(backgroundColor: c, foregroundColor: c.computeLuminance() > 0.5 ? Colors.black : Colors.white),
          onPressed: () => Navigator.pop(context, c),
          child: const Text('اختيار'),
        ),
      ],
    );
  }
}
