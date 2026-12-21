import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:http/http.dart' as http;
import 'package:package_info_plus/package_info_plus.dart';

import 'reload_stub.dart' if (dart.library.js_interop) 'reload_web.dart' as page;

/// An app left open takes a new version by itself (owner, 2026-12-16): one window on an old version kept asking the
/// server all night. It restarts only when nobody is using it — the last mouse / touch / key is what counts — and waits
/// much longer when a page, a form or a dialog is open over the home screen, so nothing being typed is lost.
class Idle {
  Idle._();
  static DateTime _last = DateTime.now();
  static bool _watching = false;

  static void watch() {
    if (_watching) return;
    _watching = true;
    GestureBinding.instance.pointerRouter.addGlobalRoute((_) => _last = DateTime.now());
    HardwareKeyboard.instance.addHandler((_) {
      _last = DateTime.now();
      return false;
    });
  }

  static Duration get time => DateTime.now().difference(_last);

  static const home = Duration(minutes: 10), open = Duration(minutes: 60);
  static bool mayRestart(Duration idle, {required bool somethingOpen}) => idle >= (somethingOpen ? open : home);
}

/// The web app: the version on the site is looked up every half hour (a small file, never the API or a database).
class WebRestart {
  WebRestart._();
  static String? _mine;
  static bool _newer = false;

  /// another version than the one this page was opened with
  static bool isNewer(String? mine, String body) {
    try {
      final v = '${(jsonDecode(body) as Map)['build_number'] ?? ''}';
      return mine != null && mine.isNotEmpty && v.isNotEmpty && v != mine;
    } catch (_) {
      return false;
    }
  }

  static Future<void> start(GlobalKey<NavigatorState> nav) async {
    if (!kIsWeb) return;
    Idle.watch();
    _mine = (await PackageInfo.fromPlatform()).buildNumber;
    Timer.periodic(const Duration(minutes: 30), (_) => _look());
    Timer.periodic(const Duration(minutes: 1), (_) {
      if (_newer && Idle.mayRestart(Idle.time, somethingOpen: nav.currentState?.canPop() ?? false)) page.reload();
    });
  }

  static Future<void> _look() async {
    if (_newer) return;
    try {
      final r = await http.get(Uri.base.resolve('version.json?t=${DateTime.now().millisecondsSinceEpoch}')).timeout(const Duration(seconds: 20));
      _newer = r.statusCode == 200 && isNewer(_mine, utf8.decode(r.bodyBytes));
    } catch (_) {
      // offline: the next look
    }
  }
}
