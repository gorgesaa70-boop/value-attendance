import 'package:flutter/widgets.dart';

import 'editor_bridge_stub.dart' if (dart.library.js_interop) 'editor_bridge_web.dart' as impl;
import 'editor_bridge_native.dart' if (dart.library.js_interop) 'editor_bridge_native_stub.dart' as native;

/// The in-app document editor — the same editor (app/web_editor/va-editor.js: Jodit + Paged.js) everywhere it runs:
///  • the web app: loaded by index.html (editor_bridge_web.dart);
///  • Android: the bundled files in a WebView (editor_bridge_native.dart) — real editing on the phone;
///  • Windows: no editor (documents are previewed and printed there, and edited on the phone or the web app).
/// Preview / print stay each platform's own (web: Paged.js; phone: the PDF made from the same page).
class DocEditorBridge {
  DocEditorBridge._();

  static bool get _native => native.supported();

  /// true in the web app once va-editor.js is on the page, and on Android
  static bool get available => _native || impl.available();

  /// The editor inside a widget. [config] = JSON {html, page, fields, groups, readOnly, mode}.
  static Widget view({Key? key, required String config, required void Function(String id) onMounted, required void Function(String event) onEvent,
          void Function(String error)? onError}) =>
      _native
          ? native.editorView(key: key, config: config, onMounted: onMounted, onEvent: onEvent, onError: onError)
          : impl.editorView(key: key, config: config, onMounted: onMounted, onEvent: onEvent, onError: onError);

  /// JSON {html, page} of the editor now (Android: as of its last change, sent at most 250 ms after typing)
  static String? state(String id) => _native ? native.state(id) : impl.state(id);
  static void setPage(String id, String pageJson) => _native ? native.setPage(id, pageJson) : impl.setPage(id, pageJson);
  static void setReadOnly(String id, bool readOnly) => _native ? native.setReadOnly(id, readOnly) : impl.setReadOnly(id, readOnly);
  static void destroy(String id) => _native ? native.destroy(id) : impl.destroy(id);

  /// makes [state] current (Android: asks the editor for it now; the web app reads it directly)
  static Future<void> flush(String id) => _native ? native.flush(id) : Future.value();

  /// the paginated preview (Paged.js) of a printable page
  static Widget preview({Key? key, required String printHtml, void Function(int pages)? onPages, void Function(String error)? onError}) =>
      impl.previewView(key: key, printHtml: printHtml, onPages: onPages, onError: onError);

  /// the browser's print dialog (its «Save as PDF» is the PDF export) → the number of pages
  static Future<int> print(String printHtml) => impl.printHtml(printHtml);
}
