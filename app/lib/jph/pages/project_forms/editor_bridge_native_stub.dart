import 'package:flutter/widgets.dart';

// the web app has its own editor (editor_bridge_web.dart)
bool supported() => false;
Widget editorView({Key? key, required String config, required void Function(String id) onMounted, required void Function(String event) onEvent,
        void Function(String error)? onError}) =>
    const SizedBox.shrink();
String? state(String id) => null;
void setPage(String id, String pageJson) {}
void setReadOnly(String id, bool readOnly) {}
void destroy(String id) {}
Future<void> flush(String id) async {}
