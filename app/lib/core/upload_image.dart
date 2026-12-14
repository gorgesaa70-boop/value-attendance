import 'package:flutter/foundation.dart';
import 'package:flutter_image_compress/flutter_image_compress.dart';

/// R2-only storage (2026-12-12): every photo goes to Cloudflare R2 through the API, which accepts JPEG / PNG / WebP /
/// GIF photos and REFUSES HEIC / HEIF (415 heic_not_supported). An iPhone photo can be HEIC: it is converted to JPEG
/// here, on the phone, before it is sent — the person never sees the difference. Every picked photo goes through
/// [photoBytes] (or [jpegIfHeic] for bytes already read).

const _heicBrands = {'heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'};

/// a HEIC / HEIF image: an ISO-BMFF 'ftyp' box with one of the HEIF brands
bool isHeic(List<int> b) {
  if (b.length < 12) return false;
  if (String.fromCharCodes(b.sublist(4, 8)) != 'ftyp') return false;
  return _heicBrands.contains(String.fromCharCodes(b.sublist(8, 12)).toLowerCase());
}

/// a photo the app could not turn into JPEG (a HEIC on a platform without a converter)
class UnsupportedPhoto implements Exception {
  const UnsupportedPhoto();
  String get message => 'الصورة دي بصيغة HEIC ومش قادرين نحوّلها هنا — صوّرها تاني أو اختار صورة JPEG / PNG';
  @override
  String toString() => message;
}

/// the same bytes, or — for a HEIC photo — the photo as JPEG (never sent as HEIC)
Future<Uint8List> jpegIfHeic(Uint8List bytes, {int quality = 85}) async {
  if (!isHeic(bytes)) return bytes;
  if (kIsWeb) throw const UnsupportedPhoto();
  Uint8List out;
  try {
    out = await FlutterImageCompress.compressWithList(bytes, format: CompressFormat.jpeg, quality: quality, keepExif: false);
  } catch (_) {
    throw const UnsupportedPhoto();   // e.g. a desktop without the native converter
  }
  if (out.isEmpty || isHeic(out)) throw const UnsupportedPhoto();
  return out;
}

/// the bytes of a picked photo, ready to upload (HEIC → JPEG)
Future<Uint8List> photoBytes(XFile x) async => jpegIfHeic(await x.readAsBytes());

/// the MIME type of an accepted photo, from its bytes (null: not one of them)
String? photoMime(List<int> b) {
  if (b.length >= 3 && b[0] == 0xFF && b[1] == 0xD8 && b[2] == 0xFF) return 'image/jpeg';
  if (b.length >= 8 && b[0] == 0x89 && b[1] == 0x50 && b[2] == 0x4E && b[3] == 0x47) return 'image/png';
  if (b.length >= 12 && String.fromCharCodes(b.sublist(0, 4)) == 'RIFF' && String.fromCharCodes(b.sublist(8, 12)) == 'WEBP') return 'image/webp';
  if (b.length >= 6 && (String.fromCharCodes(b.sublist(0, 6)) == 'GIF87a' || String.fromCharCodes(b.sublist(0, 6)) == 'GIF89a')) return 'image/gif';
  return null;
}
