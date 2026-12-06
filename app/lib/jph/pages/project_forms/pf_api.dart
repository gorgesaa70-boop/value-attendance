import '../../../core/api.dart';
import '../../services/jph_bridge.dart';

/// استمارات مشاريع — the API calls (api/src/modules/project-forms.ts). Every call goes straight to the API client so a
/// conflict (409) or a network failure reaches the screens as an [ApiException] with its status, code and details.
class PfApi {
  PfApi._();
  static ApiClient get _api => JphBridge.api;

  static Future<Map<String, dynamic>> fields() => _api.get('/project-forms/fields');
  static Future<Map<String, dynamic>> projects() => _api.get('/project-forms/projects');
  static Future<Map<String, dynamic>> initialize() => _api.post('/project-forms/initialize');
  static Future<Map<String, dynamic>> templates(String projectId) => _api.get('/project-forms/projects/$projectId/templates');
  static Future<Map<String, dynamic>> template(String id) => _api.get('/project-forms/templates/$id');
  static Future<Map<String, dynamic>> version(String id, String versionId) => _api.get('/project-forms/templates/$id/versions/$versionId');
  static Future<Map<String, dynamic>> saveDraft(String id, {required String html, required Map<String, dynamic> page, required int rev}) =>
      _api.put('/project-forms/templates/$id/draft', {'html': html, 'page': page, 'rev': rev});
  static Future<Map<String, dynamic>> publish(String id, {required int rev, String note = ''}) =>
      _api.post('/project-forms/templates/$id/publish', {'rev': rev, 'note': note});
  static Future<Map<String, dynamic>> setCurrent(String id, String versionId) =>
      _api.post('/project-forms/templates/$id/current', {'versionId': versionId});
  static Future<Map<String, dynamic>> revert(String id, String versionId, int rev) =>
      _api.post('/project-forms/templates/$id/revert', {'versionId': versionId, 'rev': rev});
  static Future<Map<String, dynamic>> rename(String id, String name) => _api.patch('/project-forms/templates/$id', {'name': name});
  static Future<Map<String, dynamic>> duplicate(String id, [String? name]) =>
      _api.post('/project-forms/templates/$id/duplicate', {if (name != null && name.trim().isNotEmpty) 'name': name.trim()});
  static Future<Map<String, dynamic>> makeDefault(String id) => _api.post('/project-forms/templates/$id/default');
  static Future<Map<String, dynamic>> archive(String id) => _api.post('/project-forms/templates/$id/archive');
  static Future<Map<String, dynamic>> restore(String id) => _api.post('/project-forms/templates/$id/restore');
  static Future<Map<String, dynamic>> unitDocuments(String unitId) => _api.get('/project-forms/units/$unitId/documents');
  static Future<Map<String, dynamic>> generate(String unitId, String kind, {String? templateId, bool regenerate = false}) =>
      _api.post('/project-forms/units/$unitId/generate', {'kind': kind, if (templateId != null) 'templateId': templateId, if (regenerate) 'regenerate': true});
  static Future<Map<String, dynamic>> document(String id) => _api.get('/project-forms/documents/$id');
  static Future<Map<String, dynamic>> saveDocument(String id, {required String html, required Map<String, dynamic> page, required int rev}) =>
      _api.put('/project-forms/documents/$id', {'html': html, 'page': page, 'rev': rev});
  static Future<Map<String, dynamic>> finalize(String id, int rev) => _api.post('/project-forms/documents/$id/finalize', {'rev': rev});
  static Future<Map<String, dynamic>> exported(String id, String format) => _api.post('/project-forms/documents/$id/exported', {'format': format});

  /// the printable page: engine 'paged' (web: Paged.js) or 'native' (Android: no script)
  static Future<String> render({required String html, required Map<String, dynamic> page, required String engine, String title = ''}) async =>
      '${(await _api.post('/project-forms/render', {'html': html, 'page': page, 'engine': engine, 'title': title}))['html'] ?? ''}';

  /// The message to show for a failed call (the server's own Arabic message when it sent one).
  static String message(Object e) {
    if (e is ApiException) {
      if (e.status == 503 && e.details?['reason'] == 'not_installed') return 'استمارات المشاريع لسه مش متفعلة على قاعدة البيانات (محتاجة موافقة على تحديث قاعدة البيانات)';
      return e.message;
    }
    return 'حصلت مشكلة — جرّب تاني';
  }
}
