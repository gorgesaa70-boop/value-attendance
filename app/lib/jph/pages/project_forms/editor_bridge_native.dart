import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:webview_flutter/webview_flutter.dart';

import 'editor_bridge_windows.dart' as win;

import '../../widgets/doc_logos.dart';

/// The document editor on the phone (Android): the web app's own editor (app/web_editor: Jodit, the same toolbar, fields,
/// header / footer, tables, images, page breaks) in a WebView, from the files bundled with the app (web_editor/host.html)
/// — nothing is loaded from the network and no page can be navigated to. The editor sends its state ({html, page}) with
/// every change, so [state] always answers at once (autosave, preview and leaving the screen read it).
///
/// The Windows app (2026-12-10, owner): the same bundled editor in Edge WebView2 (editor_bridge_windows.dart).
/// iOS would work the same way (webview_flutter), but the app has no iOS build.
bool supported() => !kIsWeb && (defaultTargetPlatform == TargetPlatform.android || defaultTargetPlatform == TargetPlatform.windows);

bool get _windows => defaultTargetPlatform == TargetPlatform.windows;

class _Ed {
  /// runs a script in the editor page (WebView on Android, WebView2 on Windows)
  final Future<void> Function(String js) run;
  String? state;
  final void Function(String event) onEvent;
  Completer<void>? flushing;
  _Ed(this.run, this.onEvent);
}

final Map<String, _Ed> _eds = {};
int _seq = 0;

/// the host page of the bundled editor
const _host = 'web_editor/host.html';

Widget editorView({Key? key, required String config, required void Function(String id) onMounted, required void Function(String event) onEvent,
        void Function(String error)? onError}) =>
    _windows
        ? win.WindowsEditor(key: key, config: config, onMounted: onMounted, onEvent: onEvent, onError: onError, host: _hostHandlers)
        : _NativeEditor(key: key, config: config, onMounted: onMounted, onEvent: onEvent, onError: onError);

/// what the Windows editor shares with the Android one: the same registry of open editors and the same message handling
final win.EditorHost _hostHandlers = win.EditorHost(
  register: (id, run, onEvent) => _eds[id] = _Ed(run, onEvent),
  unregister: (id) => _eds.remove(id),
  setState: (id, s) => _eds[id]?.state = s,
  flushed: (id) {
    final e = _eds[id];
    final f = e?.flushing;
    e?.flushing = null;
    if (f != null && !f.isCompleted) f.complete();
  },
);

String? state(String id) => _eds[id]?.state;

void setPage(String id, String pageJson) => _eds[id]?.run('VaHost.setPage(${jsonEncode(pageJson)})');
void setReadOnly(String id, bool readOnly) => _eds[id]?.run('VaHost.setReadOnly($readOnly)');
/// the editor's latest state now (what was typed in the last 250 ms too) — before saving, previewing or leaving
Future<void> flush(String id) async {
  final e = _eds[id];
  if (e == null) return;
  final done = e.flushing ??= Completer<void>();
  await e.run('VaHost.flush()').catchError((_) {});
  await done.future.timeout(const Duration(seconds: 2), onTimeout: () {});
  if (identical(e.flushing, done)) e.flushing = null;
}

void destroy(String id) {
  final e = _eds.remove(id);
  e?.run('VaHost.destroy()').catchError((_) {});
}

class _NativeEditor extends StatefulWidget {
  final String config;
  final void Function(String id) onMounted;
  final void Function(String event) onEvent;
  final void Function(String error)? onError;
  const _NativeEditor({super.key, required this.config, required this.onMounted, required this.onEvent, this.onError});

  @override
  State<_NativeEditor> createState() => _NativeEditorState();
}

class _NativeEditorState extends State<_NativeEditor> {
  late final String _id = 'nv${++_seq}';
  late final WebViewController _c;
  bool _ready = false;

  @override
  void initState() {
    super.initState();
    _c = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..setBackgroundColor(const Color(0xFFE9EBEF))
      // only the bundled host page: every other navigation (a link in a document, a redirect) is refused
      ..setNavigationDelegate(NavigationDelegate(
        onNavigationRequest: (r) => r.url.endsWith(_host) ? NavigationDecision.navigate : NavigationDecision.prevent,
        onWebResourceError: (e) {
          if (e.isForMainFrame ?? true) widget.onError?.call('المحرر مش متحمّل: ${e.description}');
        },
      ))
      ..addJavaScriptChannel('VaBridge', onMessageReceived: (m) => _onMessage(m.message));
    _eds[_id] = _Ed(_c.runJavaScript, widget.onEvent);
    _c.loadFlutterAsset(_host);
  }

  @override
  void dispose() {
    // the editor screen calls destroy(id); a screen that never got the id leaves nothing behind either
    _eds.remove(_id);
    super.dispose();
  }

  Future<void> _onMessage(String raw) async {
    Map<String, dynamic> m;
    try {
      m = (jsonDecode(raw) as Map).cast<String, dynamic>();
    } catch (_) {
      return;
    }
    final e = _eds[_id];
    final ev = '${m['event'] ?? ''}';
    if (m['state'] is String && e != null) e.state = m['state'] as String;
    switch (ev) {
      case 'loaded':
        await _c.runJavaScript('VaHost.mount(${jsonEncode(widget.config)})');
      case 'mounted':
        if (mounted) setState(() => _ready = true);
        widget.onMounted(_id);
      case 'change' || 'save' || 'ready':
        widget.onEvent(ev);
      case 'state':
        final f = e?.flushing;
        e?.flushing = null;
        if (f != null && !f.isCompleted) f.complete();
      case 'pickImage':
        if (!mounted) return;
        final img = await DocLogos.pick(context); // gallery, ≤ 1 MB → (mime, base64)
        await _c.runJavaScript('VaHost.insertImage(${jsonEncode(img == null ? '' : 'data:${img.$1};base64,${img.$2}')})');
        if (img != null) widget.onEvent('change');
      case 'error':
        widget.onError?.call('${m['message'] ?? 'المحرر وقف'}');
    }
  }

  @override
  Widget build(BuildContext context) {
    return Stack(children: [
      WebViewWidget(controller: _c),
      if (!_ready) const Center(child: CircularProgressIndicator()),
    ]);
  }
}
