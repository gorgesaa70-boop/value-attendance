import 'package:flutter_test/flutter_test.dart';
import 'package:latlong2/latlong.dart';
import 'package:jph_real_estate_hr/jph/pages/multi_company/office_map.dart';

void main() {
  test('reads a saved outline, ignores a missing or broken one', () {
    expect(officePolygon({'polygon': null}), isNull);
    expect(officePolygon({'polygon': [{'lat': 30, 'lng': 31}, {'lat': 30.1, 'lng': 31}]}), isNull);
    expect(officePolygon({'polygon': [{'lat': 30, 'lng': 31}, {'lat': 'x', 'lng': 31}, {'lat': 30, 'lng': 31.1}]}), isNull);
    final p = officePolygon({'polygon': [{'lat': 30, 'lng': 31}, {'lat': '30.001', 'lng': 31}, {'lat': 30.001, 'lng': 31.001}]});
    expect(p, hasLength(3));
    expect(p![1].latitude, closeTo(30.001, 1e-9));
  });

  test('the fallback circle holds the whole outline', () {
    // a ~100 m square
    final sq = [const LatLng(30, 31), const LatLng(30.0009, 31), const LatLng(30.0009, 31.00104), const LatLng(30, 31.00104)];
    final c = polygonCenter(sq);
    expect(c.latitude, closeTo(30.00045, 1e-9));
    final r = coveringRadius(c, sq);
    const d = Distance();
    for (final p in sq) {
      expect(d.as(LengthUnit.Meter, c, p), lessThan(r));
    }
    expect(r, inInclusiveRange(70, 90));
    expect(coveringRadius(c, [c, c, c]), 15);
  });
}
