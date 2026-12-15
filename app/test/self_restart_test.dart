import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/core/self_restart.dart';

/// 2026-12-16: an app left open restarts itself into a new version — never under someone's hands.
void main() {
  test('only when unused: ten minutes on the home screen, an hour with a page or a form open', () {
    const m = Duration(minutes: 1);
    expect(Idle.mayRestart(m * 9, somethingOpen: false), false);
    expect(Idle.mayRestart(m * 10, somethingOpen: false), true);
    expect(Idle.mayRestart(m * 59, somethingOpen: true), false);
    expect(Idle.mayRestart(m * 60, somethingOpen: true), true);
  });

  test('the web page reloads for another version only; a broken or missing answer is not a version', () {
    expect(WebRestart.isNewer('330', '{"version":"1.0.331","build_number":"331"}'), true);
    expect(WebRestart.isNewer('330', '{"version":"1.0.330","build_number":"330"}'), false);
    expect(WebRestart.isNewer('330', '<html>'), false);
    expect(WebRestart.isNewer('330', '{}'), false);
    expect(WebRestart.isNewer(null, '{"build_number":"331"}'), false);
  });
}
