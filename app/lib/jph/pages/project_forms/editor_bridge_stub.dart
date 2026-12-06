import 'package:flutter/widgets.dart';

bool available() => false;
Widget editorView({Key? key, required String config, required void Function(String id) onMounted, required void Function(String event) onEvent,
        void Function(String error)? onError}) =>
    const SizedBox.shrink();
String? state(String id) => null;
void setPage(String id, String pageJson) {}
void setReadOnly(String id, bool readOnly) {}
void destroy(String id) {}
Widget previewView({Key? key, required String printHtml, void Function(int pages)? onPages, void Function(String error)? onError}) =>
    const SizedBox.shrink();
Future<int> printHtml(String printHtml) async => throw UnsupportedError('print is the web app\'s');
