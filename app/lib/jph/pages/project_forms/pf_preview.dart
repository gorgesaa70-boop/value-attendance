import 'dart:convert';
import 'dart:ui' as ui;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart' hide Text;
import 'package:flutter/services.dart' show rootBundle;
import 'package:pdf/pdf.dart';
import 'package:printing/printing.dart';
import 'package:provider/provider.dart';

import '../../services/app_controller.dart';
import '../../widgets/app_background.dart';
import '../../widgets/jph_form_ui.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';
import 'editor_bridge.dart';
import 'pf_api.dart';

/// The page size of a form's settings, as the PDF packages want it.
PdfPageFormat pdfFormatOf(Map<String, dynamic> page) {
  const sizes = {'A4': (210.0, 297.0), 'A5': (148.0, 210.0), 'Letter': (216.0, 279.0), 'Legal': (216.0, 356.0)};
  final s = sizes['${page['size']}'] ?? ((page['width'] as num?)?.toDouble() ?? 210.0, (page['height'] as num?)?.toDouble() ?? 297.0);
  final landscape = page['orientation'] == 'landscape';
  final w = (landscape ? s.$2 : s.$1) * PdfPageFormat.mm, h = (landscape ? s.$1 : s.$2) * PdfPageFormat.mm;
  return PdfPageFormat(w, h);
}

/// The printable page with the app's Cairo font written into it (Android prints without the web app's files).
Future<String> withEmbeddedFonts(String printHtml) async {
  Future<String> font(String f) async => 'data:font/ttf;base64,${base64Encode((await rootBundle.load('assets/fonts/$f')).buffer.asUint8List())}';
  return printHtml.replaceAll('%%VA_FONT_REGULAR%%', await font('Cairo-Regular.ttf')).replaceAll('%%VA_FONT_BOLD%%', await font('Cairo-Bold.ttf'));
}

/// Print / «حفظ PDF» of a form: the web app opens the browser's print dialog on the laid-out pages (Paged.js);
/// Android makes the PDF from the same page (no script) and opens the system print / share sheet. [documentId]: a
/// generated document — the export is recorded. [render]: the printable page for an engine ('paged' | 'native') when it
/// is not the project form's (an application document template's preview / issued document).
typedef PrintRender = Future<String> Function(String engine);

Future<void> printForm(BuildContext context, {required String html, required Map<String, dynamic> page, required String title, String? documentId,
    PrintRender? render}) async {
  final r = render ?? (String engine) => PfApi.render(html: html, page: page, engine: engine, title: title);
  try {
    if (kIsWeb) {
      final ph = await r('paged');
      await DocEditorBridge.print(ph);
      if (documentId != null) await PfApi.exported(documentId, 'print');
      return;
    }
    if (defaultTargetPlatform != TargetPlatform.android && defaultTargetPlatform != TargetPlatform.iOS && defaultTargetPlatform != TargetPlatform.macOS) {
      if (context.mounted) JphUi.toast(context, {'success': false, 'message': 'الطباعة و PDF للاستمارات من نسخة الويب أو الموبايل'});
      return;
    }
    final ph = await withEmbeddedFonts(await r('native'));
    final format = pdfFormatOf(page);
    final ok = await Printing.layoutPdf(name: title, format: format, onLayout: (f) => Printing.convertHtml(format: format, html: ph));
    if (ok && documentId != null) await PfApi.exported(documentId, 'print');
  } catch (e) {
    if (context.mounted) JphUi.toast(context, {'success': false, 'message': PfApi.message(e)});
  }
}

/// «معاينة»: the form in real pages, before printing.
class PfPreviewPage extends StatefulWidget {
  final String html;
  final Map<String, dynamic> page;
  final String title;
  final String? documentId;
  /// the printable page for an engine, when it is not the project form's (see [printForm])
  final PrintRender? render;
  const PfPreviewPage({super.key, required this.html, required this.page, required this.title, this.documentId, this.render});

  @override
  State<PfPreviewPage> createState() => _PfPreviewPageState();
}

class _PfPreviewPageState extends State<PfPreviewPage> {
  String? _printHtml;
  String? _error;
  int? _pages;

  bool get _native => !kIsWeb && (defaultTargetPlatform == TargetPlatform.android || defaultTargetPlatform == TargetPlatform.iOS ||
      defaultTargetPlatform == TargetPlatform.macOS);

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    try {
      final engine = kIsWeb ? 'paged' : 'native';
      var h = widget.render != null ? await widget.render!(engine) : await PfApi.render(html: widget.html, page: widget.page, engine: engine, title: widget.title);
      if (!kIsWeb) h = await withEmbeddedFonts(h);
      if (mounted) setState(() => _printHtml = h);
    } catch (e) {
      if (mounted) setState(() => _error = PfApi.message(e));
    }
  }

  @override
  Widget build(BuildContext context) {
    final isDark = context.watch<AppController>().isDark;
    Widget body;
    if (_error != null) {
      body = Center(child: Text(_error!, style: TextStyle(color: JphUi.sub(isDark))));
    } else if (_printHtml == null) {
      body = const Center(child: CircularProgressIndicator());
    } else if (kIsWeb) {
      body = DocEditorBridge.preview(printHtml: _printHtml!, onPages: (n) => setState(() => _pages = n), onError: (e) => setState(() => _error = e));
    } else if (_native) {
      final format = pdfFormatOf(widget.page);
      body = PdfPreview(
        build: (_) => Printing.convertHtml(format: format, html: _printHtml!),
        initialPageFormat: format,
        canChangePageFormat: false,
        canChangeOrientation: false,
        canDebug: false,
        pdfFileName: '${widget.title}.pdf',
        onPrinted: (_) => widget.documentId == null ? null : PfApi.exported(widget.documentId!, 'print'),
        onShared: (_) => widget.documentId == null ? null : PfApi.exported(widget.documentId!, 'pdf'),
        actionBarTheme: PdfActionBarTheme(backgroundColor: JphUi.primary(isDark), iconColor: Colors.white),
      );
    } else {
      body = Center(child: Text('المعاينة والطباعة للاستمارات من نسخة الويب أو الموبايل', style: TextStyle(color: JphUi.sub(isDark))));
    }
    return AppBackground(
      child: Directionality(
        textDirection: ui.TextDirection.rtl,
        child: Scaffold(
          backgroundColor: Colors.transparent,
          body: SafeArea(
            child: Column(children: [
              JphUi.header(context, isDark: isDark, isRTL: true, title: _pages == null ? 'معاينة — ${widget.title}' : 'معاينة — ${widget.title} ($_pages صفحة)',
                  action: kIsWeb && _printHtml != null
                      ? IconButton(
                          tooltip: 'طباعة / حفظ PDF',
                          icon: const Icon(Icons.print_rounded),
                          onPressed: () => printForm(context, html: widget.html, page: widget.page, title: widget.title, documentId: widget.documentId, render: widget.render))
                      : null),
              Expanded(child: body),
            ]),
          ),
        ),
      ),
    );
  }
}
