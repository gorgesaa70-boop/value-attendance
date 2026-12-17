import 'dart:js_interop';

@JS('location.reload')
external void _reload();

/// opens the page again: the newest version, still signed in
void reload() => _reload();
