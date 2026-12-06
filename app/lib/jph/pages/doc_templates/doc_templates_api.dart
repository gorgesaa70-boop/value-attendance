import '../../../core/api.dart';
import '../../services/jph_bridge.dart';

/// قوالب مستندات التطبيق — the API calls (api/src/modules/app-doc-templates.ts). Errors reach the screens as
/// [ApiException] (status, code, details), as in PfApi.
class DocTemplatesApi {
  DocTemplatesApi._();
  static ApiClient get _api => JphBridge.api;

  static Future<Map<String, dynamic>> library() => _api.get('/doc-templates');
  static Future<Map<String, dynamic>> template(String type) => _api.get('/doc-templates/$type');
  static Future<Map<String, dynamic>> version(String type, String versionId) => _api.get('/doc-templates/$type/versions/$versionId');
  static Future<Map<String, dynamic>> saveDraft(String type, {required String html, required Map<String, dynamic> page, required int rev}) =>
      _api.put('/doc-templates/$type/draft', {'html': html, 'page': page, 'rev': rev});
  static Future<Map<String, dynamic>> publish(String type, {required int rev, String note = ''}) =>
      _api.post('/doc-templates/$type/publish', {'rev': rev, 'note': note});
  static Future<Map<String, dynamic>> setCurrent(String type, String versionId) => _api.post('/doc-templates/$type/current', {'versionId': versionId});
  static Future<Map<String, dynamic>> revert(String type, String versionId, int rev) =>
      _api.post('/doc-templates/$type/revert', {'versionId': versionId, 'rev': rev});
  static Future<Map<String, dynamic>> builtin(String type) => _api.post('/doc-templates/$type/builtin');

  /// the draft (or [html]/[page] given) with the type's SAMPLE values — a printable page
  static Future<String> preview(String type, {required String engine, String? html, Map<String, dynamic>? page}) async =>
      '${(await _api.post('/doc-templates/$type/preview', {'engine': engine, if (html != null) 'html': html, if (page != null) 'page': page}))['html'] ?? ''}';

  /// the types printed with a published template now: {docType: {versionNo}}. Any failure → {} (the built-in layouts).
  static Future<Map<String, dynamic>> active() async {
    try {
      return (((await _api.get('/doc-templates/active'))['active'] as Map?) ?? const {}).cast<String, dynamic>();
    } catch (_) {
      return const {};
    }
  }

  /// a real document: the values the printing screen already shows, written into the current version.
  /// 409 reason 'builtin' when the type has no published version (print the built-in one).
  static Future<Map<String, dynamic>> issue(String type, {required String sourceKey, required Map<String, dynamic> values, required String engine, String title = ''}) =>
      _api.post('/doc-templates/$type/issue', {'sourceKey': sourceKey, 'values': values, 'engine': engine, if (title.isNotEmpty) 'title': title});

  static String message(Object e) {
    if (e is ApiException) {
      if (e.status == 503 || (e.status == 500 && e.message.contains('app_doc'))) return 'قوالب المستندات لسه مش متفعلة على قاعدة البيانات (محتاجة موافقة على تحديث قاعدة البيانات)';
      return e.message;
    }
    return 'حصلت مشكلة — جرّب تاني';
  }
}
