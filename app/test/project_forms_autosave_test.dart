import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/jph/pages/project_forms/autosave.dart';
import 'package:jph_real_estate_hr/jph/pages/project_forms/editor_bridge.dart';
import 'package:jph_real_estate_hr/jph/pages/project_forms/pf_preview.dart';
import 'package:pdf/pdf.dart';

class _Mem implements BackupStore {
  final Map<String, String> m = {};
  @override
  Future<String?> read(String key) async => m[key];
  @override
  Future<void> write(String key, String value) async => m[key] = value;
  @override
  Future<void> remove(String key) async => m.remove(key);
}

/// A fake server: each save must carry the current revision (like the API's 409 rule).
class _Server {
  int rev = 1;
  String html = '';
  final calls = <String>[];
  bool offline = false;
  Completer<void>? gate;
  Future<SaveOutcome> save(String h, Map<String, dynamic> p, int r) async {
    calls.add(h);
    if (gate != null) await gate!.future;
    if (offline) return const SaveOutcome.failed(SaveStatus.offline);
    if (r != rev) return const SaveOutcome.failed(SaveStatus.conflict, 'آخر حفظ: حد تاني');
    rev++;
    html = h;
    return SaveOutcome.ok(rev);
  }
}

void main() {
  const quick = Duration(milliseconds: 20);

  test('changes are saved after a quiet moment, once; the device copy is kept until saved', () async {
    final s = _Server(), store = _Mem();
    final a = AutosaveController(backupKey: 'k', store: store, save: s.save, rev: 1, delay: quick);
    expect(a.status, SaveStatus.saved);
    await a.changed('<p>1</p>', {});
    await a.changed('<p>12</p>', {});
    expect(a.status, SaveStatus.dirty);
    expect(jsonDecode(store.m['k']!)['html'], '<p>12</p>', reason: 'on the device before the server');
    await Future<void>.delayed(const Duration(milliseconds: 80));
    expect(s.calls, ['<p>12</p>'], reason: 'one save for the burst');
    expect(a.status, SaveStatus.saved);
    expect(a.rev, 2);
    expect(store.m.containsKey('k'), isFalse, reason: 'dropped once saved');
    a.dispose();
  });

  test('a change while saving is saved right after it (never two saves at once, nothing lost)', () async {
    final s = _Server()..gate = Completer<void>();
    final a = AutosaveController(backupKey: 'k', store: _Mem(), save: s.save, rev: 1, delay: quick);
    await a.changed('<p>a</p>', {});
    final first = a.flush();
    expect(a.status, SaveStatus.saving);
    await a.changed('<p>ab</p>', {});
    expect(await a.flush(), isFalse, reason: 'waits for the save in flight');
    s.gate!.complete();
    await first;
    await Future<void>.delayed(const Duration(milliseconds: 80));
    expect(s.calls, ['<p>a</p>', '<p>ab</p>']);
    expect(s.html, '<p>ab</p>');
    expect(a.status, SaveStatus.saved);
    a.dispose();
  });

  test('conflict: saving stops, nothing is overwritten until the person chooses; «keep mine» saves on the newest revision', () async {
    final s = _Server(), store = _Mem();
    final a = AutosaveController(backupKey: 'k', store: store, save: s.save, rev: 1, delay: quick);
    s.rev = 5; // someone else saved meanwhile
    s.html = '<p>theirs</p>';
    await a.changed('<p>mine</p>', {});
    await Future<void>.delayed(const Duration(milliseconds: 80));
    expect(a.status, SaveStatus.conflict);
    expect(s.html, '<p>theirs</p>', reason: 'not overwritten');
    await a.changed('<p>mine 2</p>', {});
    await Future<void>.delayed(const Duration(milliseconds: 80));
    expect(s.calls.length, 1, reason: 'no more saves while in conflict');
    expect(jsonDecode(store.m['k']!)['html'], '<p>mine 2</p>', reason: 'kept on the device');
    await a.overwriteOnto(5);
    await a.flush();
    expect(s.html, '<p>mine 2</p>');
    expect(a.status, SaveStatus.saved);
    a.dispose();
  });

  test('no connection: the copy stays on the device, saving is retried, and the copy is offered back after a restart', () async {
    final s = _Server()..offline = true;
    final store = _Mem();
    final a = AutosaveController(backupKey: 'k', store: store, save: s.save, rev: 1, delay: quick, retry: const Duration(milliseconds: 60));
    await a.changed('<p>offline</p>', {'size': 'A4'});
    await Future<void>.delayed(const Duration(milliseconds: 40));
    expect(a.status, SaveStatus.offline);
    expect(a.hasUnsaved, isTrue);
    // the app is closed here: a new editor on the same revision finds the unsaved copy
    final b = AutosaveController(backupKey: 'k', store: store, save: s.save, rev: 1, delay: quick);
    final copy = await b.unsavedCopy();
    expect(copy?.html, '<p>offline</p>');
    expect(copy?.page['size'], 'A4');
    final c = AutosaveController(backupKey: 'k', store: store, save: s.save, rev: 2, delay: quick);
    expect(await c.unsavedCopy(), isNull, reason: 'a copy of an older revision is not offered as current');
    // the connection comes back: the retry saves it
    s.offline = false;
    await Future<void>.delayed(const Duration(milliseconds: 120));
    expect(a.status, SaveStatus.saved);
    expect(s.html, '<p>offline</p>');
    expect(store.m.containsKey('k'), isFalse);
    for (final x in [a, b, c]) {
      x.dispose();
    }
  });

  test('read-only (a final document / no edit permission): changes are ignored', () async {
    final s = _Server();
    final a = AutosaveController(backupKey: 'k', store: _Mem(), save: s.save, rev: 1, readOnly: true, delay: quick);
    await a.changed('<p>x</p>', {});
    expect(await a.flush(), isFalse);
    expect(s.calls, isEmpty);
    expect(a.label, 'للعرض فقط');
    a.dispose();
  });

  test('page size of the settings for the PDF; where the editor runs (web app, Android, Windows — not iOS)', () {
    final a4 = pdfFormatOf({'size': 'A4'});
    expect(a4.width, closeTo(210 * PdfPageFormat.mm, 0.01));
    expect(a4.height, closeTo(297 * PdfPageFormat.mm, 0.01));
    final l = pdfFormatOf({'size': 'A5', 'orientation': 'landscape'});
    expect(l.width, closeTo(210 * PdfPageFormat.mm, 0.01));
    final c = pdfFormatOf({'size': 'custom', 'width': 100, 'height': 150});
    expect(c.height, closeTo(150 * PdfPageFormat.mm, 0.01));
    // Android: the bundled editor in a WebView (editor_bridge_native.dart); Windows: the same in Edge WebView2
    // (editor_bridge_windows.dart, 2026-12-10); iOS: no build, no editor
    for (final (p, want) in [(TargetPlatform.android, true), (TargetPlatform.windows, true), (TargetPlatform.iOS, false)]) {
      debugDefaultTargetPlatformOverride = p;
      expect(DocEditorBridge.available, want, reason: '$p');
    }
    debugDefaultTargetPlatformOverride = null;
  });
}
