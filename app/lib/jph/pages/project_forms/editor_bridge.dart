import 'package:flutter/widgets.dart';

import 'editor_bridge_stub.dart' if (dart.library.js_interop) 'editor_bridge_web.dart' as impl;

/// The in-app document editor (web app: app/web_editor/va-editor.js — Jodit + Paged.js, loaded by index.html).
/// On Android / Windows there is no editor: documents are previewed and printed / saved as PDF there, and edited in
/// the web app.
class DocEditorBridge {
  DocEditorBridge._();

  /// true in the web app once va-editor.js is on the page
  static bool get available => impl.available();

  /// The editor inside a widget. [config] = JSON {html, page, fields, groups, readOnly, mode}.
  static Widget view({Key? key, required String config, required void Function(String id) onMounted, required void Function(String event) onEvent,
          void Function(String error)? onError}) =>
      impl.editorView(key: key, config: config, onMounted: onMounted, onEvent: onEvent, onError: onError);

  /// JSON {html, page} of the editor now
  static String? state(String id) => impl.state(id);
  static void setPage(String id, String pageJson) => impl.setPage(id, pageJson);
  static void setReadOnly(String id, bool readOnly) => impl.setReadOnly(id, readOnly);
  static void destroy(String id) => impl.destroy(id);

  /// the paginated preview (Paged.js) of a printable page
  static Widget preview({Key? key, required String printHtml, void Function(int pages)? onPages, void Function(String error)? onError}) =>
      impl.previewView(key: key, printHtml: printHtml, onPages: onPages, onError: onError);

  /// the browser's print dialog (its «Save as PDF» is the PDF export) → the number of pages
  static Future<int> print(String printHtml) => impl.printHtml(printHtml);
}
