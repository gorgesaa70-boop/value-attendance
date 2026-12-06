import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart' show rootBundle;

import '../../../core/api.dart';
import '../../widgets/doc_logos.dart';
import '../project_forms/pf_preview.dart';
import 'doc_templates_api.dart';

/// An application document printed with its published template (قوالب مستندات التطبيق): the printable page, its page
/// settings and the version it was issued with.
class IssuedDoc {
  final String html;
  final Map<String, dynamic> page;
  final String engine;
  final int versionNo;
  const IssuedDoc(this.html, this.page, this.engine, this.versionNo);
}

/// Where the published templates print: the web app (the browser's print / PDF) and the phone (the PDF made from the
/// page). The Windows app keeps every built-in document.
bool get docTemplatesPrintHere =>
    kIsWeb || defaultTargetPlatform == TargetPlatform.android || defaultTargetPlatform == TargetPlatform.iOS || defaultTargetPlatform == TargetPlatform.macOS;

String get _engine => kIsWeb ? 'paged' : 'native';

/// an image as a data: URL (the company's logo) — png / jpeg / gif / webp by its first bytes
String? imageDataUrl(Uint8List? b) {
  if (b == null || b.length < 8) return null;
  final mime = b[0] == 0x89 && b[1] == 0x50 ? 'png' : b[0] == 0xFF && b[1] == 0xD8 ? 'jpeg' : b[0] == 0x47 && b[1] == 0x49 ? 'gif'
      : b.length > 11 && b[0] == 0x52 && b[8] == 0x57 && b[9] == 0x45 ? 'webp' : null;
  return mime == null ? null : 'data:image/$mime;base64,${base64Encode(b)}';
}

/// the company's logo as the built-in documents print it (company settings, else [fallbackAsset])
Future<String?> companyLogoDataUrl({String? fallbackAsset}) async {
  final b = await DocLogos.company() ?? (fallbackAsset == null ? null : (await rootBundle.load(fallbackAsset)).buffer.asUint8List());
  return imageDataUrl(b);
}

/// yyyy-mm-dd of a moment in the phone's / browser's local time (the day the built-in documents print)
String localDay(Object? iso) {
  final d = DateTime.tryParse('${iso ?? ''}')?.toLocal();
  if (d == null) return '';
  return '${d.year}-${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}';
}

/// The document with its published template, or null — then the caller prints its built-in document exactly as before
/// (no template published for [type], the Windows app, the database not updated yet, or no connection).
/// [values]: what the built-in document shows, from the same records; [sourceKey]: the record («expense:ID»).
Future<IssuedDoc?> issueIfCustomized(String type, {required String sourceKey, required Map<String, dynamic> values, String title = ''}) async {
  if (!docTemplatesPrintHere) return null;
  final active = await DocTemplatesApi.active();
  if (!active.containsKey(type)) return null;
  try {
    final r = await DocTemplatesApi.issue(type, sourceKey: sourceKey, values: values, engine: _engine, title: title);
    // (the preview / print screen writes the app's font into the page)
    return IssuedDoc('${r['html'] ?? ''}', ((r['page'] as Map?) ?? const {}).cast<String, dynamic>(), _engine, (r['versionNo'] as num?)?.toInt() ?? 0);
  } on ApiException catch (e) {
    // published a moment ago and taken back, or a value the template cannot take: the built-in document
    if (e.status == 409 || e.status == 0 || e.status == 503 || e.status == 400) return null;
    rethrow;
  }
}

/// The preview / print screen of an issued document: the first page is the one just issued; printing again issues the
/// same document (same values → the same version; the server counts the prints).
Widget issuedPreview(IssuedDoc d, {required String title, required Future<IssuedDoc?> Function() again}) {
  var first = true;
  return PfPreviewPage(
    html: '',
    page: d.page,
    title: title,
    render: (engine) async {
      if (first && engine == d.engine) {
        first = false;
        return d.html;
      }
      final x = await again();
      if (x == null) throw StateError('القالب اتشال — اقفل وافتح تاني عشان يتطبع بالتصميم الأساسي');
      return x.html;
    },
  );
}

/// Print [type] with its published template (opens the preview / print screen) → true; false: nothing is published
/// (or this platform keeps the built-in) — the caller prints its built-in document.
Future<bool> printWithTemplate(BuildContext context, String type, {required String sourceKey, required Map<String, dynamic> values, required String title}) async {
  final d = await issueIfCustomized(type, sourceKey: sourceKey, values: values, title: title);
  if (d == null || !context.mounted) return false;
  await Navigator.push(context, MaterialPageRoute(builder: (_) => issuedPreview(d, title: title,
      again: () => issueIfCustomized(type, sourceKey: sourceKey, values: values, title: title))));
  return true;
}
