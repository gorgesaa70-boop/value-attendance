import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';

/// The person's own background picture («المظهر» → «الخلفية» → «صورة من عندي»), kept as a data: URL so it works the
/// same on the phone, on Windows and on the web. Decoded once and reused on every page.
String? _lastSrc;
Uint8List? _lastBytes;

Uint8List? backdropBytes(String src) {
  if (src == _lastSrc) return _lastBytes;
  Uint8List? bytes;
  try {
    final comma = src.indexOf(',');
    bytes = base64Decode(comma >= 0 ? src.substring(comma + 1) : src);
  } catch (_) {
    bytes = null;
  }
  _lastSrc = src;
  _lastBytes = bytes;
  return bytes;
}

Widget backdropImage(String src) {
  final bytes = backdropBytes(src);
  if (bytes == null) return const SizedBox.shrink();
  return Image.memory(bytes, fit: BoxFit.cover, gaplessPlayback: true, filterQuality: FilterQuality.medium,
      errorBuilder: (_, __, ___) => const SizedBox.shrink());
}
