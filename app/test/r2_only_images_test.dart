import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:jph_real_estate_hr/core/api.dart';
import 'package:jph_real_estate_hr/core/upload_image.dart';
import 'package:jph_real_estate_hr/jph/pages/project_forms/editor_images.dart';

/// R2-only storage on the app side: HEIC never leaves the phone as HEIC, and the template editor never sends the server
/// an embedded picture (only R2 references), while it still shows the pictures themselves.
void main() {
  final jpeg = Uint8List.fromList([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4]);
  final png = Uint8List.fromList([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 9]);
  final gif = Uint8List.fromList('GIF89a'.codeUnits + [1, 2, 3]);
  final webp = Uint8List.fromList('RIFF'.codeUnits + [0, 0, 0, 0] + 'WEBP'.codeUnits);
  Uint8List heic(String brand) => Uint8List.fromList([0, 0, 0, 24] + 'ftyp'.codeUnits + brand.codeUnits + [0, 0, 0, 0]);

  test('HEIC / HEIF is recognised by its content (ftyp brand), not by its name', () {
    for (final b in ['heic', 'heix', 'mif1', 'msf1', 'hevc']) {
      expect(isHeic(heic(b)), true, reason: b);
    }
    expect(isHeic(heic('isom')), false, reason: 'an MP4 is not a HEIC');
    for (final b in [jpeg, png, gif, webp]) {
      expect(isHeic(b), false);
    }
  });

  test('photoMime: JPEG / PNG / GIF / WebP from the bytes; anything else (HEIC too) is null', () {
    expect(photoMime(jpeg), 'image/jpeg');
    expect(photoMime(png), 'image/png');
    expect(photoMime(gif), 'image/gif');
    expect(photoMime(webp), 'image/webp');
    expect(photoMime(heic('heic')), null);
    expect(photoMime(Uint8List.fromList('%PDF-1.4'.codeUnits)), null);
  });

  test('jpegIfHeic: other photos pass through unchanged (same bytes)', () async {
    expect(identical(await jpegIfHeic(jpeg), jpeg), true);
    expect(identical(await jpegIfHeic(gif), gif), true);
  });

  test('jpegIfHeic: a HEIC that cannot be converted here is refused — never sent as HEIC', () async {
    // the unit-test host has no native converter (the plugin channel is absent): the photo is refused, not passed on
    await expectLater(jpegIfHeic(heic('heic')), throwsA(isA<UnsupportedPhoto>()));
  });

  group('EditorImages', () {
    const id1 = '11111111-1111-4111-8111-111111111111';
    const id2 = '22222222-2222-4222-8222-222222222222';
    final dataPng = 'data:image/png;base64,${base64Encode(png)}';
    final dataJpeg = 'data:image/jpeg;base64,${base64Encode(jpeg)}';

    late List<String> calls;
    late int uploads;
    ApiClient api({int uploadStatus = 201}) => ApiClient(
        baseUrl: 'http://x',
        client: MockClient((r) async {
          calls.add('${r.method} ${r.url.path}');
          if (r.method == 'GET' && r.url.path == '/project-forms/images/$id1') return http.Response.bytes(png, 200);
          if (r.method == 'POST' && r.url.path == '/project-forms/images') {
            uploads++;
            if (uploadStatus != 201) {
              return http.Response(jsonEncode({'error': {'code': 'service_unavailable', 'message': 'storage down', 'details': {'reason': 'storage_unavailable'}}}), uploadStatus);
            }
            final body = jsonDecode(r.body) as Map;
            expect('${body['data']}'.startsWith('data:image/jpeg;base64,'), true);
            return http.Response(jsonEncode({'id': id2, 'ref': 'va-file:form_image/$id2', 'reused': false}), 201);
          }
          return http.Response('{"error":{"code":"not_found","message":"x"}}', 404);
        }));
    setUp(() {
      calls = [];
      uploads = 0;
    });

    test('a stored reference is shown as the picture; going back gives the same reference without an upload', () async {
      final imgs = EditorImages('form_image', api());
      const server = '<p><img src="va-file:form_image/$id1"></p><img data-field="developer_logo" src="va-field:image">';
      final shown = await imgs.toEditor(server);
      expect(shown.contains(dataPng), true);
      expect(shown.contains('va-file:'), false);
      expect(shown.contains(EditorImages.placeholder), true, reason: 'the field picture is the editor placeholder');
      final back = await imgs.toServer(shown);
      expect(back.contains('va-file:form_image/$id1'), true);
      expect(back.contains('data:image/png'), false);
      expect(uploads, 0);
    });

    test('a new picture is uploaded first and saved as its reference — once, however often it appears', () async {
      final imgs = EditorImages('form_image', api());
      final edited = '<img src="$dataJpeg"><p>x</p><img src="$dataJpeg">';
      final out = await imgs.toServer(edited);
      expect(RegExp('va-file:form_image/$id2').allMatches(out).length, 2);
      expect(out.contains('data:image/'), false);
      expect(uploads, 1);
      final page = await imgs.pageToServer({'header': '<img src="$dataJpeg">', 'footer': '', 'size': 'A4'});
      expect(page['header'], '<img src="va-file:form_image/$id2">');
      expect(page['size'], 'A4');
      expect(uploads, 1, reason: 'already uploaded');
    });

    test('storage down: the upload fails and the call throws — nothing goes out with the picture inside', () async {
      final imgs = EditorImages('form_image', api(uploadStatus: 503));
      await expectLater(imgs.toServer('<img src="$dataJpeg">'), throwsA(isA<ApiException>().having((e) => e.status, 'status', 503)));
    });

    test('an application document uses its own image endpoint', () async {
      final imgs = EditorImages('doc_image', api());
      await expectLater(imgs.toEditor('<img src="va-file:doc_image/$id1">'), throwsA(isA<ApiException>()));
      expect(calls.single, 'GET /doc-templates/images/$id1');
    });
  });
}
