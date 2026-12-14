import 'dart:convert';

import '../../../core/api.dart';
import '../../services/jph_bridge.dart';

/// Pictures in a template / document are files in R2; the HTML the server keeps carries only their reference
/// (`va-file:form_image/<id>` or `va-file:doc_image/<id>`) and a field picture carries `va-field:image`. The server refuses
/// HTML with an embedded picture (`data:image/...`).
///
/// The editor (Jodit, in the browser or a WebView) can show neither scheme, and a picture inserted into it arrives as
/// `data:`. So, kept only in this screen's memory:
/// - [toEditor]: every reference becomes the picture itself (read from the API, which reads R2); a field picture becomes the
///   editor's 1×1 placeholder.
/// - [toServer]: every `data:` picture becomes its reference: one already known (it came from [toEditor] or was uploaded
///   before) is reused, a new one is uploaded first (POST …/images: R2 only; the same picture again returns the same
///   reference). If an upload fails the call throws and nothing is saved with a picture inside.
class EditorImages {
  EditorImages(this.kind, [ApiClient? api]) : _given = api;

  /// 'form_image' (project forms) or 'doc_image' (application documents)
  final String kind;

  final ApiClient? _given; // tests
  ApiClient get _api => _given ?? JphBridge.api;

  /// the editor's field placeholder (va-editor.js LOGO); the server stores it as [fieldSrc]
  static const placeholder = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
  static const fieldSrc = 'va-field:image';

  static final _ref = RegExp(r'va-file:(form_image|doc_image)/([0-9a-fA-F-]{36})');
  static final _data = RegExp(r'data:image/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+');

  final Map<String, String> _refOfData = {};
  final Map<String, String> _dataOfRef = {};

  String get _base => kind == 'doc_image' ? '/doc-templates/images' : '/project-forms/images';

  String _mimeOf(List<int> b) {
    if (b.length > 3 && b[0] == 0xff && b[1] == 0xd8 && b[2] == 0xff) return 'image/jpeg';
    if (b.length > 4 && b[0] == 0x89 && b[1] == 0x50 && b[2] == 0x4e && b[3] == 0x47) return 'image/png';
    if (b.length > 3 && b[0] == 0x47 && b[1] == 0x49 && b[2] == 0x46) return 'image/gif';
    if (b.length > 12 && b[8] == 0x57 && b[9] == 0x45 && b[10] == 0x42 && b[11] == 0x50) return 'image/webp';
    return 'application/octet-stream';
  }

  Future<String> _replaceAsync(String s, RegExp re, Future<String> Function(Match m) f) async {
    final out = StringBuffer();
    var at = 0;
    for (final m in re.allMatches(s)) {
      out
        ..write(s.substring(at, m.start))
        ..write(await f(m));
      at = m.end;
    }
    out.write(s.substring(at));
    return out.toString();
  }

  /// the HTML the editor can show
  Future<String> toEditor(String html) async {
    final shown = await _replaceAsync(html, _ref, (m) async {
      final ref = m.group(0)!;
      final known = _dataOfRef[ref];
      if (known != null) return known;
      final bytes = await _api.bytes('$_base/${m.group(2)}');
      final data = 'data:${_mimeOf(bytes)};base64,${base64Encode(bytes)}';
      _dataOfRef[ref] = data;
      _refOfData[data] = ref;
      return data;
    });
    return shown.replaceAll(fieldSrc, placeholder);
  }

  /// the HTML the server accepts: references only
  Future<String> toServer(String html) => _replaceAsync(html, _data, (m) async {
        final data = m.group(0)!;
        if (data == placeholder) return data; // the field placeholder: the server keeps it as va-field:image
        final known = _refOfData[data];
        if (known != null) return known;
        final r = await _api.post(_base, {'data': data});
        final ref = '${r['ref']}';
        if (!_ref.hasMatch(ref)) throw ApiException(500, 'bad_image_ref', 'الصورة متحفظتش — جرّب تاني');
        _refOfData[data] = ref;
        _dataOfRef[ref] = data;
        return ref;
      });

  Future<Map<String, dynamic>> pageToEditor(Map<String, dynamic> page) async => {
        ...page,
        for (final k in const ['header', 'footer'])
          if (page[k] is String) k: await toEditor(page[k] as String),
      };

  Future<Map<String, dynamic>> pageToServer(Map<String, dynamic> page) async => {
        ...page,
        for (final k in const ['header', 'footer'])
          if (page[k] is String) k: await toServer(page[k] as String),
      };
}
