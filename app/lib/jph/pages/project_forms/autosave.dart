import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';

/// What the editor's status line shows.
enum SaveStatus { saved, dirty, saving, error, offline, conflict, readOnly }

/// The result of one save: the new revision, or why it failed.
class SaveOutcome {
  final int? rev;
  final SaveStatus? failure; // error | offline | conflict
  final String? message;
  const SaveOutcome.ok(int this.rev) : failure = null, message = null;
  const SaveOutcome.failed(SaveStatus this.failure, [this.message]) : rev = null;
}

/// Where the unsaved copy is kept on this device (SharedPreferences in the app; a map in the tests).
abstract class BackupStore {
  Future<String?> read(String key);
  Future<void> write(String key, String value);
  Future<void> remove(String key);
}

/// Autosave for a template draft / a generated document:
///  - a change waits [delay] of quiet, then one save runs (never two at once; a change during a save is saved after it);
///  - every change is first written to the device ([BackupStore]) so a closed tab, a crash or no connection loses nothing;
///  - a save refused because someone else saved first (409) stops autosave until the person chooses what to do —
///    nothing is ever overwritten silently;
///  - no connection: the copy stays on the device and saving is tried again every [retry].
class AutosaveController extends ChangeNotifier {
  final String backupKey;
  final BackupStore store;
  final Future<SaveOutcome> Function(String html, Map<String, dynamic> page, int rev) save;
  final Duration delay;
  final Duration retry;
  int rev;
  SaveStatus _status;
  String? message;
  DateTime? savedAt;
  Timer? _timer;
  bool _saving = false;
  bool _pending = false;
  ({String html, Map<String, dynamic> page})? _latest;
  bool _disposed = false;

  AutosaveController({required this.backupKey, required this.store, required this.save, required this.rev, bool readOnly = false,
      this.delay = const Duration(seconds: 2), this.retry = const Duration(seconds: 15)})
      : _status = readOnly ? SaveStatus.readOnly : SaveStatus.saved;

  SaveStatus get status => _status;
  bool get hasUnsaved => _latest != null && _status != SaveStatus.saved && _status != SaveStatus.readOnly;
  String get label => switch (_status) {
        SaveStatus.saved => savedAt == null ? 'محفوظ' : 'اتحفظ',
        SaveStatus.dirty => 'فيه تعديلات لسه متحفظتش',
        SaveStatus.saving => 'جاري الحفظ…',
        SaveStatus.error => 'الحفظ فشل${message == null ? '' : ' — $message'}',
        SaveStatus.offline => 'مفيش اتصال — التعديلات محفوظة على الجهاز وهتتحفظ أول ما النت يرجع',
        SaveStatus.conflict => 'اتعدّل من مكان تاني — مش هيتحفظ فوقه',
        SaveStatus.readOnly => 'للعرض فقط',
      };

  void _set(SaveStatus s, [String? m]) {
    _status = s;
    message = m;
    if (!_disposed) notifyListeners();
  }

  /// the editor changed: keep the copy on the device, save after a quiet moment
  Future<void> changed(String html, Map<String, dynamic> page) async {
    if (_status == SaveStatus.readOnly) return;
    _latest = (html: html, page: page);
    await store.write(backupKey, jsonEncode({'rev': rev, 'html': html, 'page': page, 'at': DateTime.now().toIso8601String()}));
    if (_status == SaveStatus.conflict) return; // stays stopped until the person decides
    if (_status != SaveStatus.saving) _set(SaveStatus.dirty);
    _timer?.cancel();
    _timer = Timer(delay, () => flush());
  }

  /// «حفظ» now (also what autosave runs)
  Future<bool> flush() async {
    _timer?.cancel();
    if (_status == SaveStatus.readOnly || _status == SaveStatus.conflict) return false;
    final x = _latest;
    if (x == null) return true;
    if (_saving) {
      _pending = true;
      return false;
    }
    _saving = true;
    _set(SaveStatus.saving);
    final sent = x;
    SaveOutcome out;
    try {
      out = await save(sent.html, sent.page, rev);
    } catch (e) {
      out = SaveOutcome.failed(SaveStatus.error, '$e');
    }
    _saving = false;
    if (out.rev != null) {
      rev = out.rev!;
      savedAt = DateTime.now();
      if (identical(_latest, sent)) {
        _latest = null;
        await store.remove(backupKey);
        _set(SaveStatus.saved);
      } else {
        // changed while saving: the newer copy is saved next (its device copy now carries the new revision)
        final l = _latest!;
        await store.write(backupKey, jsonEncode({'rev': rev, 'html': l.html, 'page': l.page, 'at': DateTime.now().toIso8601String()}));
        _set(SaveStatus.dirty);
        _timer = Timer(Duration.zero, () => flush());
      }
      if (_pending) {
        _pending = false;
        if (_latest != null) return flush();
      }
      return true;
    }
    _pending = false;
    _set(out.failure!, out.message);
    if (out.failure == SaveStatus.offline || out.failure == SaveStatus.error) {
      _timer = Timer(retry, () => flush());
    }
    return false;
  }

  /// after a conflict, the person reloaded the newest version (their unsaved copy stays on the device until they decide)
  void resetTo(int newRev, {bool readOnly = false}) {
    _timer?.cancel();
    rev = newRev;
    _latest = null;
    _set(readOnly ? SaveStatus.readOnly : SaveStatus.saved);
  }

  /// after a conflict, the person chose to keep their own copy: it becomes a change on top of the newest revision
  Future<void> overwriteOnto(int newRev) async {
    rev = newRev;
    final l = _latest;
    _set(SaveStatus.dirty);
    if (l != null) await changed(l.html, l.page);
  }

  /// the copy on this device that was never saved (a closed tab, no connection) — when it belongs to revision [rev]
  Future<({String html, Map<String, dynamic> page, DateTime? at})?> unsavedCopy() async {
    final raw = await store.read(backupKey);
    if (raw == null) return null;
    try {
      final m = jsonDecode(raw) as Map<String, dynamic>;
      if (m['rev'] != rev) return null;
      return (html: '${m['html'] ?? ''}', page: ((m['page'] as Map?) ?? const {}).cast<String, dynamic>(), at: DateTime.tryParse('${m['at']}'));
    } catch (_) {
      return null;
    }
  }

  Future<void> dropUnsavedCopy() => store.remove(backupKey);

  void setReadOnly() {
    _timer?.cancel();
    _set(SaveStatus.readOnly);
  }

  @override
  void dispose() {
    _disposed = true;
    _timer?.cancel();
    super.dispose();
  }
}
