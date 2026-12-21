import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/core/bell.dart';

/// The quiet hours: the server (and its database) is asked only when the bell rang, or at the end of the hour.
void main() {
  final t0 = DateTime(2026, 12, 15, 22, 10);
  DateTime at(int s) => t0.add(Duration(seconds: s));
  const given = {'url': 'https://x/__bell/aa', 'seconds': 3000};

  test('working hours (no bell): the server is asked on every tick and the bell never', () async {
    var reads = 0;
    final b = Bell(read: (_) async { reads++; return '0'; });
    b.learn(null, t0);
    expect(await b.shouldAsk(at(20)), true);
    expect(b.asleep(at(20)), false);
    expect(reads, 0);
  });

  test('quiet hours: silent until it rings; then asked for two minutes, then silent again; asked at the end of the hour', () async {
    String? v = '0';
    final b = Bell(read: (_) async => v)..learn(given, t0);
    expect(b.asleep(at(20)), true);
    expect(await b.shouldAsk(at(20)), false);
    v = '1700';
    expect(await b.shouldAsk(at(40)), true);
    expect(b.asleep(at(60)), false, reason: 'the screens look too');
    expect(await b.shouldAsk(at(60)), true, reason: 'the change may still have been saving when it rang');
    expect(await b.shouldAsk(at(170)), false, reason: 'the same ring is not a new one');
    v = '1800';
    expect(await b.shouldAsk(at(190)), true);
    expect(await b.shouldAsk(at(3001)), true, reason: 'the hourly look');
  });

  test('a ring before the first look at the bell is not missed', () async {
    final b = Bell(read: (_) async => '1700')..learn(given, t0);
    expect(await b.shouldAsk(at(20)), true);
  });

  test('a bell that does not answer, or another person: as before', () async {
    final b = Bell(read: (_) async => null)..learn(given, t0);
    expect(await b.shouldAsk(at(20)), true);
    b.forget();
    expect(b.asleep(at(20)), false);
  });

  test('opening the app wakes the screens', () {
    final b = Bell(read: (_) async => '0')..learn(given, t0)..wake(at(10));
    expect(b.asleep(at(60)), false);
    expect(b.asleep(at(131)), true);
  });
}
