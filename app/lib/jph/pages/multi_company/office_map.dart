import 'package:flutter/material.dart' hide Text;
import 'package:flutter/widgets.dart' as fw;
import 'package:flutter_map/flutter_map.dart';
import 'package:latlong2/latlong.dart';
import 'package:jph_real_estate_hr/jph/l10n/tx_text.dart';
import '../../theme/app_colors.dart';
import '../../widgets/glass_ui.dart';

/// The saved outline of an office (`work_locations.polygon`, a list of {lat,lng}), or null when it uses its circle.
List<LatLng>? officePolygon(Map<String, dynamic> o) {
  final raw = o['polygon'];
  if (raw is! List || raw.length < 3) return null;
  final pts = <LatLng>[];
  for (final v in raw) {
    if (v is! Map) return null;
    final lat = num.tryParse('${v['lat']}'), lng = num.tryParse('${v['lng']}');
    if (lat == null || lng == null) return null;
    pts.add(LatLng(lat.toDouble(), lng.toDouble()));
  }
  return pts;
}

/// Middle of the outline (mean of its corners — fine at office scale).
LatLng polygonCenter(List<LatLng> pts) => LatLng(
      pts.map((p) => p.latitude).reduce((a, b) => a + b) / pts.length,
      pts.map((p) => p.longitude).reduce((a, b) => a + b) / pts.length,
    );

/// The smallest circle around [center] that holds the whole outline, plus a small margin, kept in 5–5000 m:
/// the fallback the server uses for anyone whose app has not got the outline yet.
int coveringRadius(LatLng center, List<LatLng> pts, {int margin = 15}) {
  const d = Distance();
  var m = 0.0;
  for (final p in pts) {
    final x = d.as(LengthUnit.Meter, center, p);
    if (x > m) m = x;
  }
  return (m.ceil() + margin).clamp(5, 5000);
}

/// Office map: satellite photo (Esri World Imagery) or street map (OpenStreetMap), the saved outlines / circles,
/// and — while editing — the outline being drawn.
class OfficeMap extends StatefulWidget {
  final List<Map<String, dynamic>> offices;
  final LatLng? pick;
  final double? radius;
  final List<LatLng>? draft;
  final void Function(LatLng)? onTap;
  final bool satelliteFirst;

  const OfficeMap({super.key, this.offices = const [], this.pick, this.radius, this.draft, this.onTap, this.satelliteFirst = true});

  @override
  State<OfficeMap> createState() => _OfficeMapState();
}

class _OfficeMapState extends State<OfficeMap> {
  late bool _satellite = widget.satelliteFirst;

  static const _esri = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
  static const _esriLabels =
      'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}';
  static const _osm = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';

  LatLng _center(Map<String, dynamic> o) => LatLng((o['lat'] as num).toDouble(), (o['lng'] as num).toDouble());

  @override
  Widget build(BuildContext context) {
    final offices = widget.offices.where((o) => o['lat'] is num && o['lng'] is num).toList();
    final outlines = <List<LatLng>>[for (final o in offices) if (officePolygon(o) != null) officePolygon(o)!];
    final circles = [for (final o in offices) if (officePolygon(o) == null) o];
    final draft = widget.draft ?? const <LatLng>[];

    // what to frame: the outline being drawn, else the office being edited, else every office
    final frame = <LatLng>[
      ...draft,
      if (draft.isEmpty && widget.pick != null) widget.pick!,
      if (draft.isEmpty && widget.pick == null) ...[for (final p in outlines) ...p, for (final o in circles) _center(o)],
    ];
    final distinct = frame.map((p) => '${p.latitude},${p.longitude}').toSet().length;

    return FlutterMap(
      options: MapOptions(
        initialCenter: frame.isNotEmpty ? frame.first : const LatLng(30.0444, 31.2357), // Cairo by default
        initialZoom: frame.isEmpty ? 11 : 18,
        initialCameraFit: distinct >= 2
            ? CameraFit.bounds(bounds: LatLngBounds.fromPoints(frame), padding: const EdgeInsets.all(36), maxZoom: 19)
            : null,
        maxZoom: 20,
        onTap: widget.onTap == null ? null : (_, p) => widget.onTap!(p),
      ),
      children: [
        if (_satellite) ...[
          TileLayer(urlTemplate: _esri, maxNativeZoom: 19, maxZoom: 20, userAgentPackageName: 'com.jph.valueattendance'),
          TileLayer(urlTemplate: _esriLabels, maxNativeZoom: 19, maxZoom: 20, userAgentPackageName: 'com.jph.valueattendance'),
        ] else
          TileLayer(urlTemplate: _osm, maxNativeZoom: 19, maxZoom: 20, userAgentPackageName: 'com.jph.valueattendance'),
        CircleLayer(circles: [
          for (final o in circles)
            CircleMarker(
              point: _center(o),
              radius: (o['radius_m'] as num? ?? 100).toDouble(),
              useRadiusInMeter: true,
              color: AppColors.primary.withOpacity(0.18),
              borderColor: AppColors.primary,
              borderStrokeWidth: 2,
            ),
          if (widget.pick != null && widget.radius != null && draft.isEmpty)
            CircleMarker(point: widget.pick!, radius: widget.radius!, useRadiusInMeter: true,
                color: AppColors.secondary.withOpacity(0.2), borderColor: AppColors.secondary, borderStrokeWidth: 2),
        ]),
        PolygonLayer(polygons: [
          for (final p in outlines)
            Polygon(points: p, color: Ar.green.withOpacity(0.22), borderColor: Ar.green, borderStrokeWidth: 3),
          if (draft.length >= 3)
            Polygon(points: draft, color: Ar.amber.withOpacity(0.25), borderColor: Ar.amber, borderStrokeWidth: 3),
        ]),
        if (draft.length == 2) PolylineLayer(polylines: [Polyline(points: draft, color: Ar.amber, strokeWidth: 3)]),
        MarkerLayer(markers: [
          for (final o in circles)
            Marker(point: _center(o), width: 36, height: 36, child: const Icon(Icons.location_on, color: AppColors.primary, size: 36)),
          for (final p in outlines)
            Marker(point: polygonCenter(p), width: 30, height: 30, child: const Icon(Icons.apartment_rounded, color: Colors.white, size: 26)),
          if (widget.pick != null && draft.isEmpty)
            Marker(point: widget.pick!, width: 36, height: 36, child: const Icon(Icons.location_on, color: AppColors.secondary, size: 36)),
          for (var i = 0; i < draft.length; i++)
            Marker(
              point: draft[i],
              width: 24,
              height: 24,
              child: Container(
                alignment: Alignment.center,
                decoration: BoxDecoration(color: Ar.amber, shape: BoxShape.circle, border: Border.all(color: Colors.white, width: 2)),
                child: fw.Text('${i + 1}', style: const TextStyle(color: Colors.black, fontSize: 11, fontWeight: FontWeight.w700)),
              ),
            ),
        ]),
        Align(
          alignment: AlignmentDirectional.topStart,
          child: Padding(
            padding: const EdgeInsets.all(8),
            child: Material(
              color: Colors.black.withOpacity(0.55),
              borderRadius: BorderRadius.circular(20),
              child: InkWell(
                borderRadius: BorderRadius.circular(20),
                onTap: () => setState(() => _satellite = !_satellite),
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
                  child: Row(mainAxisSize: MainAxisSize.min, children: [
                    Icon(_satellite ? Icons.map_outlined : Icons.satellite_alt_outlined, color: Colors.white, size: 18),
                    const SizedBox(width: 6),
                    Text(_satellite ? 'خريطة الشوارع' : 'صورة القمر الصناعي', style: const TextStyle(color: Colors.white, fontSize: 12)),
                  ]),
                ),
              ),
            ),
          ),
        ),
        SimpleAttributionWidget(source: fw.Text(_satellite ? 'Esri, Maxar, Earthstar Geographics' : 'OpenStreetMap')),
      ],
    );
  }
}
