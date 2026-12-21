import 'dart:typed_data';
import 'package:file_picker/file_picker.dart';
import 'package:file_saver/file_saver.dart';
import 'package:flutter/foundation.dart' show kIsWeb;

/// Saves bytes where the user can find them: on web a browser download; on Android / iOS / Windows the system
/// «حفظ باسم» dialog (the old silent save put the file in the app's private folder on Android, and in Downloads with
/// no word on Windows, so it looked like nothing was downloaded). false when the user cancels.
Future<bool> saveBytes(String baseName, String ext, Uint8List bytes, {MimeType mime = MimeType.other}) async {
  if (kIsWeb) {
    await FileSaver.instance.saveFile(name: baseName, bytes: bytes, fileExtension: ext, mimeType: mime);
    return true;
  }
  // the picker writes the bytes itself on every system, and on Windows adds the extension when it was left out
  final saved = await FilePicker.saveFile(dialogTitle: 'حفظ الملف', fileName: '$baseName.$ext', bytes: bytes);
  return saved != null;
}

/// One file chosen from the device, already read.
typedef PickedBytes = ({String name, Uint8List bytes});

/// The system file chooser limited to [extensions]; null when the user cancels.
Future<PickedBytes?> pickFileBytes(List<String> extensions) async {
  final f = await FilePicker.pickFile(type: FileType.custom, allowedExtensions: extensions);
  if (f == null) return null;
  return (name: f.name, bytes: await f.readAsBytes());
}

Future<bool> saveXlsx(String baseName, Uint8List bytes) =>
    saveBytes(baseName, 'xlsx', bytes, mime: MimeType.microsoftExcel);
