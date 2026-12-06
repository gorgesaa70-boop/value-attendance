import 'dart:js_interop';

import 'package:flutter/widgets.dart';

/// window.VaEditor — app/web_editor/va-editor.js (added to index.html at build time, like va-push.js).
@JS('VaEditor')
external _VaEditor? get _va;

extension type _VaEditor._(JSObject _) implements JSObject {
  external JSPromise<JSString> mount(JSObject el, String json, JSFunction onEvent);
  external JSString? getState(String id);
  external void setPage(String id, String json);
  external void setReadOnly(String id, bool readOnly);
  external void destroy(String id);
  external JSPromise<JSNumber> preview(JSObject el, String printHtml);
  external JSPromise<JSNumber> print(String printHtml);
}

extension type _El._(JSObject _) implements JSObject {
  external _Style get style;
}

extension type _Style._(JSObject _) implements JSObject {
  external set width(String v);
  external set height(String v);
  external set overflow(String v);
}

bool available() => _va != null;

void _fill(Object el) {
  final s = (el as _El).style;
  s.width = '100%';
  s.height = '100%';
  s.overflow = 'hidden';
}

Widget editorView({Key? key, required String config, required void Function(String id) onMounted, required void Function(String event) onEvent,
    void Function(String error)? onError}) {
  return HtmlElementView.fromTagName(
    key: key,
    tagName: 'div',
    onElementCreated: (el) {
      _fill(el);
      final va = _va;
      if (va == null) {
        onError?.call('المحرر مش متحمّل');
        return;
      }
      va.mount(el as JSObject, config, ((JSString e) => onEvent(e.toDart)).toJS).toDart.then((id) => onMounted(id.toDart),
          onError: (Object e) => onError?.call('$e'));
    },
  );
}

String? state(String id) => _va?.getState(id)?.toDart;
void setPage(String id, String pageJson) => _va?.setPage(id, pageJson);
void setReadOnly(String id, bool readOnly) => _va?.setReadOnly(id, readOnly);
void destroy(String id) => _va?.destroy(id);

Widget previewView({Key? key, required String printHtml, void Function(int pages)? onPages, void Function(String error)? onError}) {
  return HtmlElementView.fromTagName(
    key: key,
    tagName: 'div',
    onElementCreated: (el) {
      _fill(el);
      final va = _va;
      if (va == null) {
        onError?.call('المعاينة مش متحمّلة');
        return;
      }
      va.preview(el as JSObject, printHtml).toDart.then((n) => onPages?.call(n.toDartInt), onError: (Object e) => onError?.call('$e'));
    },
  );
}

Future<int> printHtml(String printHtml) async {
  final va = _va;
  if (va == null) throw StateError('المحرر مش متحمّل');
  return (await va.print(printHtml).toDart).toDartInt;
}
