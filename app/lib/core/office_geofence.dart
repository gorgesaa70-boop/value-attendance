import 'dart:math' as math;

/// The phone's own «left the office» check — the same rules as the server's in-shift tracking
/// (api/src/lib/geo.ts: officeSignedDistanceM + trackingPlace), so the phone never rings for a reading the server
/// would not call an exit, and both use the office's saved outline (polygon) when there is one:
///   - the office is its outline when the server sent a valid one (≥ 3 points), else its circle (lat, lng, radius);
///   - a reading weaker than [weakFixM] (or with no accuracy) says nothing: never an exit, never a proof of staying;
///   - within the company's away margin of the office = inside;
///   - outside only when the WHOLE accuracy circle is beyond the office + margin (GPS jitter near the edge is never an
///     exit);
///   - anything else: unknown.
/// This is only the phone's early ring; the server's records stay the authority (attendance and tracking).

const double _r = 6371000.0, _rad = math.pi / 180;

/// a point within this distance (m) of the outline / circle counts as on the boundary = inside (server: 0.05 m)
const double boundaryToleranceM = 0.05;

/// the server's weak-reading limit when the config does not carry one (WEAK_GPS_M)
const double defaultWeakFixM = 200;

double haversineM(double lat1, double lng1, double lat2, double lng2) {
  final dLat = (lat2 - lat1) * _rad, dLng = (lng2 - lng1) * _rad;
  final x = math.pow(math.sin(dLat / 2), 2) + math.cos(lat1 * _rad) * math.cos(lat2 * _rad) * math.pow(math.sin(dLng / 2), 2);
  return 2 * _r * math.asin(math.sqrt(x));
}

/// the outline the server sent for an office (`polygon`: [{lat, lng}, …]); null = use the circle
List<(double, double)>? officePolygon(Map<String, dynamic> office) {
  final raw = office['polygon'];
  if (raw is! List || raw.length < 3) return null;
  final pts = <(double, double)>[];
  for (final v in raw) {
    if (v is! Map) return null;
    final lat = v['lat'], lng = v['lng'];
    if (lat is! num || lng is! num) return null;
    pts.add((lat.toDouble(), lng.toDouble()));
  }
  return pts;
}

/// 'polygon' or 'circle' — what the check below actually uses for this office
String geofenceMethod(Map<String, dynamic> office) => officePolygon(office) != null ? 'polygon' : 'circle';

double _segDist(double px, double py, double ax, double ay, double bx, double by) {
  final dx = bx - ax, dy = by - ay;
  final len2 = dx * dx + dy * dy;
  final t = len2 == 0 ? 0.0 : (((px - ax) * dx + (py - ay) * dy) / len2).clamp(0.0, 1.0).toDouble();
  final ex = px - (ax + t * dx), ey = py - (ay + t * dy);
  return math.sqrt(ex * ex + ey * ey);
}

/// signed distance (m) to an outline: ≤ 0 inside (on the boundary = 0), > 0 outside — the server's projection
double signedDistanceToPolygonM(double lat, double lng, List<(double, double)> poly) {
  final oLat = poly.map((p) => p.$1).reduce((a, b) => a + b) / poly.length;
  final oLng = poly.map((p) => p.$2).reduce((a, b) => a + b) / poly.length;
  (double, double) project(double la, double ln) => ((ln - oLng) * _rad * _r * math.cos(oLat * _rad), (la - oLat) * _rad * _r);
  final p = project(lat, lng);
  final xy = poly.map((v) => project(v.$1, v.$2)).toList();
  var min = double.infinity;
  var inside = false;
  for (var i = 0, j = xy.length - 1; i < xy.length; j = i++) {
    final (xi, yi) = xy[i];
    final (xj, yj) = xy[j];
    min = math.min(min, _segDist(p.$1, p.$2, xi, yi, xj, yj));
    if ((yi > p.$2) != (yj > p.$2) && p.$1 < (xj - xi) * (p.$2 - yi) / (yj - yi) + xi) inside = !inside;
  }
  if (min <= boundaryToleranceM) return 0;
  return inside ? -min : min;
}

/// signed distance (m) to one office: its outline when it has one, else its circle (distance − radius)
double officeSignedDistanceM(double lat, double lng, Map<String, dynamic> office) {
  final poly = officePolygon(office);
  if (poly != null) return signedDistanceToPolygonM(lat, lng, poly);
  final d = haversineM(lat, lng, (office['lat'] as num).toDouble(), (office['lng'] as num).toDouble()) -
      (office['radiusM'] as num).toDouble();
  return d.abs() <= boundaryToleranceM ? 0 : d;
}

enum OfficePlace { inside, outside, unknown }

/// one in-shift reading against the active offices (the server's trackingPlace)
OfficePlace trackingPlace(double lat, double lng, double? accuracyM, List<Map<String, dynamic>> offices,
    {required double marginM, double weakFixM = defaultWeakFixM}) {
  if (offices.isEmpty) return OfficePlace.unknown;
  if (accuracyM == null || accuracyM.isNaN || accuracyM > weakFixM) return OfficePlace.unknown;
  final d = offices.map((o) => officeSignedDistanceM(lat, lng, o)).reduce(math.min);
  if (d <= marginM) return OfficePlace.inside;
  if (d > marginM + accuracyM) return OfficePlace.outside;
  return OfficePlace.unknown;
}
