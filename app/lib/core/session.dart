import 'dart:convert';
import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'api.dart';
import 'device_id.dart';
import 'shift_tracker.dart';
import 'token_store.dart';

/// Signed-in user, permissions and the API client. Permissions only shape the UI —
/// the server enforces every one of them independently.
class Session extends ChangeNotifier {
  final ApiClient api;
  Map<String, dynamic>? me;
  Map<String, dynamic>? company;
  Set<String> permissions = {};
  bool mustChangePassword = false;
  bool restoring = true;

  Session(this.api) {
    api.onUnauthorized = () {
      if (api.token != null) _clear();
    };
    // the server refused something: re-read the permissions (at most once a minute) so the screens follow a change
    // an administrator made — the server enforces the new permissions from the very next request anyway
    api.onForbidden = () {
      final now = DateTime.now();
      if (api.token == null || (_permsReadAt != null && now.difference(_permsReadAt!) < const Duration(minutes: 1))) return;
      _permsReadAt = now;
      refreshMe().catchError((_) {});
    };
  }
  DateTime? _permsReadAt;

  bool get signedIn => api.token != null && me != null;
  String get id => me?['id']?.toString() ?? '';
  String get name => me?['full_name']?.toString() ?? '';
  String get role => me?['role_key']?.toString() ?? '';
  /// «تم التصفيه»: every page is closed except his attendance report (the server refuses the rest anyway)
  bool get settled => me?['settled'] == true;
  bool has(String p) => permissions.contains(p);
  bool get managesTeam => me?['manages_team'] == true || role == 'sales_manager';
  bool get gpsRequired => company?['gps_required'] == true;
  bool get allowPin => company?['allow_pin'] == true;
  bool get canUsePin => allowPin && (role == 'sales_employee' || role == 'sales_manager');

  bool get isOwner => role == 'owner';
  String get positionKey => me?['position_key']?.toString() ?? '';
  /// the owner or the administrative officer («مسؤول إداري») by stable role key — the server's isOwnerOrAdminOfficer
  /// (COALESCE(position_key, role_key)). Only decides whether a menu entry is worth showing: each of those screens
  /// then asks the server what this person may actually do, and the server refuses anyone else.
  bool get ownerOrAdminOfficer =>
      !settled && me?['partner'] != true && (isOwner || (positionKey.isNotEmpty ? positionKey : role) == 'admin_officer');
  bool get canApprove => has('request.approve_manager') || has('request.approve_hr');
  bool get seesTeam => has('employee.read_all') || has('employee.read_team');
  bool get seesReports => has('report.read_all') || has('report.read_team');
  bool get seesPayroll => has('report.payroll') || has('finance.read');
  bool get configuresKpi => has('kpi.config');
  bool get isAdmin => has('org.manage') || has('attendance.config') || has('settings.manage') || has('roles.manage');

  bool _watching = false;
  Future<void> restore() async {
    // coming back to the app re-reads the permissions (an administrator may have changed them meanwhile)
    if (!_watching) {
      _watching = true;
      WidgetsBinding.instance.addObserver(_ResumeRefresh(this));
    }
    try {
      final p = await SharedPreferences.getInstance();
      final tok = await TokenStore.read();
      if (tok != null) {
        api.token = tok;
        // open instantly from the last known profile; refresh from the server in the background
        final cached = p.getString('me_cache');
        if (cached != null) {
          try {
            _apply(jsonDecode(cached) as Map<String, dynamic>);
            refreshMe().catchError((_) {});
            return;
          } catch (_) {}
        }
        await refreshMe();
      }
    } catch (e) {
      // only a refused session signs out; no internet / server hiccup keeps the person signed in
      if (e is ApiException && e.status == 401) api.token = null;
    } finally {
      restoring = false;
      notifyListeners();
    }
  }

  Future<void> login(String identifier, String password) async {
    String? device;
    try { device = await DeviceId.get(); } catch (_) {}
    final label = await DeviceId.labelFull();
    // a new sign-in: until the server says who this is, nothing remembered for anyone else is used or kept
    api.owner = null;
    final r = await api.post('/auth/login', {'identifier': identifier, 'password': password,
      if (device != null) 'deviceId': device, 'deviceLabel': label});
    api.token = r['token'] as String;
    try { await TokenStore.write(api.token!); } catch (_) {}
    await refreshMe();
  }

  Future<void> refreshMe() async {
    final r = await api.get('/me');
    try { (await SharedPreferences.getInstance()).setString('me_cache', jsonEncode(r)); } catch (_) {}
    _apply(r);
  }

  void _apply(Map<String, dynamic> r) {
    me = r['employee'] as Map<String, dynamic>;
    api.owner = me?['id']?.toString(); // offline copies and queued actions are filed under this person
    company = r['company'] as Map<String, dynamic>?;
    permissions = ((r['permissions'] as List?) ?? const []).map((e) => e.toString()).toSet();
    mustChangePassword = me?['must_change_password'] == true;
    notifyListeners();
  }

  Future<void> changePassword(String current, String next) async {
    await api.post('/auth/change-password', {'currentPassword': current, 'newPassword': next});
    mustChangePassword = false;
    await refreshMe();
  }

  Future<void> logout() async {
    // send anything recorded offline first, but never let a slow network keep the user signed in
    try { await api.flushQueue().timeout(const Duration(seconds: 6)); } catch (_) {}
    try { await api.post('/auth/logout').timeout(const Duration(seconds: 4)); } catch (_) {}
    await api.clearOfflineOnSignOut();
    await _clear();
  }

  /// The session ended — signed out, expired or revoked (a 401). Nothing this person read stays on the phone for
  /// whoever signs in next; their queued actions stay tagged with them and are sent only when they sign in again.
  Future<void> _clear() async {
    await ShiftTracker.instance.stop();
    api.token = null;
    api.owner = null;
    api.clearCache();
    me = null;
    permissions = {};
    try {
      await TokenStore.clear();
      final p = await SharedPreferences.getInstance();
      await p.remove('me_cache');
    } catch (_) {}
    await ApiClient.clearOfflineReads();
    notifyListeners();
  }
}

class _ResumeRefresh with WidgetsBindingObserver {
  final Session s;
  DateTime? _at;
  _ResumeRefresh(this.s);
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state != AppLifecycleState.resumed || s.api.token == null) return;
    final now = DateTime.now();
    if (_at != null && now.difference(_at!) < const Duration(minutes: 2)) return;
    _at = now;
    s.refreshMe().catchError((_) {});
  }
}
