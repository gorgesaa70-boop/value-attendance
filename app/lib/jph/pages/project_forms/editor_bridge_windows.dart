import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:webview_windows/webview_windows.dart';

import '../../widgets/doc_logos.dart';

/// The document editor in the Windows app (owner request 2026-12-10): the same bundled editor as the phone
/// (web_editor/host.html: Jodit, the same toolbar, fields, header / footer, tables, images, page breaks) in Edge WebView2,
/// which Windows 10 / 11 carry. The page is the app's own copy next to the exe (data/flutter_assets/web_editor) — nothing
/// is loaded from the network (the page's own CSP: connect-src 'none'), links never navigate and pop-ups are refused.
/// The page talks to the app over `window.VaBridge.postMessage(json)`, as on the phone: here a shim added before the
/// page's own scripts forwards it to WebView2's `chrome.webview.postMessage`.

/// what the editor screen's registry (editor_bridge_native.dart) gives this widget
class EditorHost {
  final void Function(String id, Future<void> Function(String js) run, void Function(String event) onEvent) register;
  final void Function(String id) unregister;
  final void Function(String id, String state) setState;
  final void Function(String id) flushed;
  const EditorHost({required this.register, required this.unregister, required this.setState, required this.flushed});
}

int _seq = 0;

/// the bundled page, however WebView2 spells its URL (drive-letter case, %-escapes)
bool _isHost(String url) {
  final u = Uri.decodeFull(url).toLowerCase().replaceAll('\\', '/');
  return u.startsWith('file:') && u.endsWith('/data/flutter_assets/web_editor/host.html');
}

/// the bundled host page next to the exe → a file:/// URL
String hostUrl() {
  final dir = File(Platform.resolvedExecutable).parent.path;
  return Uri.file('$dir\\data\\flutter_assets\\web_editor\\host.html', windows: true).toString();
}

/// before the page's scripts: the VaBridge the page posts to, links that never navigate, no new windows
const _shim = r'''
(function () {
  window.VaBridge = { postMessage: function (s) { try { window.chrome.webview.postMessage(String(s)); } catch (e) {} } };
  document.addEventListener('click', function (ev) {
    var a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
    if (a) { ev.preventDefault(); }
  }, true);
  window.open = function () { return null; };
})();
''';

class WindowsEditor extends StatefulWidget {
  final String config;
  final void Function(String id) onMounted;
  final void Function(String event) onEvent;
  final void Function(String error)? onError;
  final EditorHost host;
  const WindowsEditor({super.key, required this.config, required this.onMounted, required this.onEvent, this.onError, required this.host});

  @override
  State<WindowsEditor> createState() => _WindowsEditorState();
}

class _WindowsEditorState extends State<WindowsEditor> {
  late final String _id = 'win${++_seq}';
  final _c = WebviewController();
  StreamSubscription<dynamic>? _msgs;
  StreamSubscription<String>? _urls;
  bool _ready = false;
  bool _initialized = false;
  String? _failed;
  late final String _host = hostUrl();

  @override
  void initState() {
    super.initState();
    _start();
  }

  Future<void> _run(String js) async {
    if (!_initialized) return;
    await _c.executeScript(js);
  }

  Future<void> _start() async {
    try {
      if (await WebviewController.getWebViewVersion() == null) {
        _fail('محرر الاستمارات محتاج «Microsoft Edge WebView2» على الجهاز (موجود في ويندوز 10 و11 عادةً). نزّله من موقع مايكروسوفت وافتح البرنامج تاني.');
        return;
      }
      await _c.initialize();
      _initialized = true;
      await _c.setBackgroundColor(const Color(0xFFE9EBEF));
      await _c.setPopupWindowPolicy(WebviewPopupWindowPolicy.deny);
      await _c.addScriptToExecuteOnDocumentCreated(_shim);
      _msgs = _c.webMessage.listen((m) => _onMessage(m is String ? m : jsonEncode(m)), onError: (_) {});
      // only the bundled host page: anything else (a redirect, a dropped file) goes back to it
      _urls = _c.url.listen((u) {
        if (u.isNotEmpty && !_isHost(u) && !u.startsWith('about:')) _c.loadUrl(_host);
      });
      widget.host.register(_id, _run, widget.onEvent);
      await _c.loadUrl(_host);
      if (mounted) setState(() {});
    } catch (e) {
      _fail('المحرر مش متحمّل: $e');
    }
  }

  void _fail(String msg) {
    if (mounted) setState(() => _failed = msg);
    widget.onError?.call(msg);
  }

  @override
  void dispose() {
    _msgs?.cancel();
    _urls?.cancel();
    widget.host.unregister(_id);
    _c.dispose();
    super.dispose();
  }

  Future<void> _onMessage(String raw) async {
    Map<String, dynamic> m;
    try {
      m = (jsonDecode(raw) as Map).cast<String, dynamic>();
    } catch (_) {
      return;
    }
    final ev = '${m['event'] ?? ''}';
    if (m['state'] is String) widget.host.setState(_id, m['state'] as String);
    switch (ev) {
      case 'loaded':
        await _run('VaHost.mount(${jsonEncode(widget.config)})');
      case 'mounted':
        if (mounted) setState(() => _ready = true);
        widget.onMounted(_id);
      case 'change' || 'save' || 'ready':
        widget.onEvent(ev);
      case 'state':
        widget.host.flushed(_id);
      case 'pickImage':
        if (!mounted) return;
        final img = await DocLogos.pick(context); // a picture file, ≤ 1 MB → (mime, base64)
        await _run('VaHost.insertImage(${jsonEncode(img == null ? '' : 'data:${img.$1};base64,${img.$2}')})');
        if (img != null) widget.onEvent('change');
      case 'error':
        widget.onError?.call('${m['message'] ?? 'المحرر وقف'}');
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_failed != null) {
      return Center(child: Padding(padding: const EdgeInsets.all(24), child: Text(_failed!, textAlign: TextAlign.center)));
    }
    return Stack(children: [
      if (_initialized) Webview(_c),
      if (!_ready) const Center(child: CircularProgressIndicator()),
    ]);
  }
}
