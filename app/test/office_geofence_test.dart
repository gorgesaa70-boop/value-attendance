// The phone's own «left the office» check uses the same rules as the server's tracking (api/src/lib/geo.ts):
// the saved outline when there is one, else the circle; weak readings and readings whose accuracy circle still
// touches the office + margin are never an exit.
import 'package:flutter_test/flutter_test.dart';
import 'package:jph_real_estate_hr/core/office_geofence.dart';

// a ≈ 40 m square (the server tests' coordinates) and a circle office around its centre
const square = [
  {'lat': 30.0, 'lng': 31.0}, {'lat': 30.0, 'lng': 31.000416}, {'lat': 30.00036, 'lng': 31.000416}, {'lat': 30.00036, 'lng': 31.0},
];
final polyOffice = <String, dynamic>{'lat': 30.00018, 'lng': 31.000208, 'radiusM': 500, 'polygon': square};
final circleOffice = <String, dynamic>{'lat': 30.00018, 'lng': 31.000208, 'radiusM': 60, 'polygon': null};
const inside = (30.00018, 31.000208);   // ≈ 20 m from every side
const out5 = (29.999955, 31.000208);    // 5 m south of the square
const out300 = (29.9975, 31.000208);    // ≈ 280 m south
const southEdge = (30.0, 31.000208);    // on the south side

void main() {
  test('the outline is used when the server sent one, else the circle', () {
    expect(geofenceMethod(polyOffice), 'polygon');
    expect(geofenceMethod(circleOffice), 'circle');
    expect(geofenceMethod({...polyOffice, 'polygon': [square[0], square[1]]}), 'circle', reason: 'fewer than 3 points is not an outline');
    expect(geofenceMethod({...polyOffice, 'polygon': [...square.take(2), {'lat': 'x', 'lng': 1}]}), 'circle', reason: 'a bad point');
  });

  test('polygon: inside < 0, on the boundary = 0, outside > 0', () {
    expect(officeSignedDistanceM(inside.$1, inside.$2, polyOffice), lessThan(-15));
    expect(officeSignedDistanceM(southEdge.$1, southEdge.$2, polyOffice), 0);
    expect(officeSignedDistanceM(out5.$1, out5.$2, polyOffice), closeTo(5, 0.6));
    // the 500 m circle of the same office would call the 280 m point inside — the outline decides
    expect(officeSignedDistanceM(out300.$1, out300.$2, polyOffice), greaterThan(250));
  });

  test('circle fallback: distance minus radius', () {
    expect(officeSignedDistanceM(inside.$1, inside.$2, circleOffice), closeTo(-60, 0.5));
    expect(officeSignedDistanceM(out300.$1, out300.$2, circleOffice), closeTo(238, 1));
  });

  test('tracking place: inside, outside only when the whole accuracy circle is beyond, unknown otherwise', () {
    final offices = [polyOffice];
    expect(trackingPlace(inside.$1, inside.$2, 10, offices, marginM: 0), OfficePlace.inside);
    expect(trackingPlace(southEdge.$1, southEdge.$2, 10, offices, marginM: 0), OfficePlace.inside, reason: 'on the boundary = inside');
    expect(trackingPlace(out300.$1, out300.$2, 10, offices, marginM: 0), OfficePlace.outside);
    expect(trackingPlace(out5.$1, out5.$2, 10, offices, marginM: 0), OfficePlace.unknown, reason: 'GPS jitter near the edge is never an exit');
    expect(trackingPlace(out5.$1, out5.$2, 3, offices, marginM: 0), OfficePlace.outside, reason: 'a precise fix fully outside');
    expect(trackingPlace(out5.$1, out5.$2, 3, offices, marginM: 10), OfficePlace.inside, reason: 'within the away margin');
  });

  test('a weak or missing accuracy never counts as leaving; no office = unknown', () {
    expect(trackingPlace(out300.$1, out300.$2, 250, [polyOffice], marginM: 0), OfficePlace.unknown);
    expect(trackingPlace(out300.$1, out300.$2, 120, [polyOffice], marginM: 0, weakFixM: 100), OfficePlace.unknown, reason: 'the server\'s weak limit');
    expect(trackingPlace(out300.$1, out300.$2, null, [polyOffice], marginM: 0), OfficePlace.unknown);
    expect(trackingPlace(out300.$1, out300.$2, 10, const [], marginM: 0), OfficePlace.unknown);
  });

  test('several offices: inside any one of them is inside', () {
    final far = <String, dynamic>{'lat': 29.9975, 'lng': 31.000208, 'radiusM': 50, 'polygon': null};
    expect(trackingPlace(out300.$1, out300.$2, 10, [polyOffice, far], marginM: 0), OfficePlace.inside);
  });
}
