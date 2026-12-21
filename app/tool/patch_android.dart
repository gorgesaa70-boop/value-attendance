// Run once after `flutter create --platforms=android,web .`:
//   dart run tool/patch_android.dart
// Adds the Android permissions the app needs and the app label. Idempotent.
import 'dart:io';

void main() {
  final f = File('android/app/src/main/AndroidManifest.xml');
  if (!f.existsSync()) {
    stderr.writeln('android/ not found — run: flutter create --platforms=android,web --org com.jph.realestatehr .');
    exit(1);
  }
  var xml = f.readAsStringSync();
  const perms = [
    'android.permission.INTERNET',
    'android.permission.ACCESS_FINE_LOCATION',
    'android.permission.ACCESS_COARSE_LOCATION',
    // «السماح طول الوقت»: the in-shift follow-up keeps reading the location with the app in the background
    'android.permission.ACCESS_BACKGROUND_LOCATION',
    // the office Wi-Fi next to the location (the access point the phone is connected to)
    'android.permission.ACCESS_WIFI_STATE',
    // + the access points around (connected or not): asking Android for a fresh Wi-Fi scan
    'android.permission.CHANGE_WIFI_STATE',
    'android.permission.CAMERA',
    // in-shift location follow-up (foreground service with a visible notification)
    'android.permission.FOREGROUND_SERVICE',
    'android.permission.FOREGROUND_SERVICE_LOCATION',
    'android.permission.POST_NOTIFICATIONS',
    'android.permission.WAKE_LOCK',
    // ringing alerts over the lock screen (permission / visit requests, overdue return)
    'android.permission.USE_FULL_SCREEN_INTENT',
    'android.permission.VIBRATE',
    // automatic update: the new APK is downloaded and handed to the Android installer
    'android.permission.REQUEST_INSTALL_PACKAGES',
    // first start: «الظهور فوق التطبيقات» and «بطارية غير مقيدة»
    'android.permission.SYSTEM_ALERT_WINDOW',
    'android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS',
    // optional app lock: fingerprint / face, or the device PIN / pattern / password (local_auth)
    'android.permission.USE_BIOMETRIC',
  ];
  for (final p in perms) {
    if (!xml.contains('"$p"')) {
      xml = xml.replaceFirst('<application', '<uses-permission android:name="$p"/>\n    <application');
    }
  }
  // VA-03: the release app speaks HTTPS only (the API, the OTA update and every integration are https). Plain http for a
  // local/LAN API is allowed in DEBUG builds only (src/debug manifest below), never in the release manifest.
  xml = xml.replaceAll('android:usesCleartextTraffic="true"', 'android:usesCleartextTraffic="false"');
  if (!xml.contains('usesCleartextTraffic')) {
    xml = xml.replaceFirst('<application', '<application\n        android:usesCleartextTraffic="false"');
  }
  // VA-04: nothing of the app (the sign-in token, cached data) goes into Google / adb backups or device-to-device transfer
  if (!xml.contains('android:allowBackup')) {
    xml = xml.replaceFirst('<application', '<application\n        android:allowBackup="false"\n        android:fullBackupContent="false"'
        '\n        android:dataExtractionRules="@xml/data_extraction_rules"');
  }
  xml = xml.replaceAll('android:allowBackup="true"', 'android:allowBackup="false"');
  // the app's name under its icon: فاليو نيفو on an Arabic phone, VALUNIVO otherwise
  xml = xml.replaceFirst(RegExp(r'android:label="[^"]*"'), 'android:label="@string/app_name"');
  for (final (dir, name) in const [('values', 'VALUNIVO'), ('values-ar', 'فاليو نيفو')]) {
    final d = Directory('android/app/src/main/res/$dir')..createSync(recursive: true);
    File('${d.path}/strings.xml').writeAsStringSync('<?xml version="1.0" encoding="utf-8"?>\n<resources>\n'
        '    <string name="app_name">$name</string>\n</resources>\n');
  }
  // the ringing alert opens the app over the lock screen
  if (!xml.contains('android:showWhenLocked')) {
    xml = xml.replaceFirst('android:name=".MainActivity"', 'android:name=".MainActivity"\n            android:showWhenLocked="true"\n            android:turnScreenOn="true"');
  }
  // in-shift follow-up in the background (flutter_background_service): a location foreground service, so it keeps
  // running from check-in to check-out with the app closed (Android 14 needs the service type declared)
  if (!xml.contains('xmlns:tools')) {
    xml = xml.replaceFirst('<manifest xmlns:android="http://schemas.android.com/apk/res/android"',
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android"\n    xmlns:tools="http://schemas.android.com/tools"');
  }
  if (!xml.contains('flutter_background_service.BackgroundService')) {
    xml = xml.replaceFirst('</application>', '''
        <service
            android:name="id.flutter.flutter_background_service.BackgroundService"
            android:foregroundServiceType="location"
            tools:replace="android:foregroundServiceType"/>
    </application>''');
  }
    // automatic update (ota_update): file provider for the downloaded APK + install result receiver
  if (!xml.contains('OtaUpdateFileProvider')) {
    xml = xml.replaceFirst('</application>', '''
        <provider
            android:name="sk.fourq.otaupdate.OtaUpdateFileProvider"
            android:authorities="\${applicationId}.ota_update_provider"
            android:exported="false"
            android:grantUriPermissions="true">
            <meta-data android:name="android.support.FILE_PROVIDER_PATHS" android:resource="@xml/ota_filepaths"/>
        </provider>
        <receiver android:name="sk.fourq.otaupdate.InstallResultReceiver" android:exported="false">
            <intent-filter><action android:name="\${applicationId}.ACTION_INSTALL_COMPLETE"/></intent-filter>
        </receiver>
    </application>''');
  }
  Directory('android/app/src/main/res/xml').createSync(recursive: true);
  // Android 12+: no cloud backup and no device transfer of any app data (VA-04)
  File('android/app/src/main/res/xml/data_extraction_rules.xml').writeAsStringSync('<?xml version="1.0" encoding="utf-8"?>\n'
      '<data-extraction-rules>\n'
      '    <cloud-backup>\n'
      '        <exclude domain="root" path="."/>\n        <exclude domain="file" path="."/>\n        <exclude domain="database" path="."/>\n'
      '        <exclude domain="sharedpref" path="."/>\n        <exclude domain="external" path="."/>\n'
      '    </cloud-backup>\n'
      '    <device-transfer>\n'
      '        <exclude domain="root" path="."/>\n        <exclude domain="file" path="."/>\n        <exclude domain="database" path="."/>\n'
      '        <exclude domain="sharedpref" path="."/>\n        <exclude domain="external" path="."/>\n'
      '    </device-transfer>\n'
      '</data-extraction-rules>\n');
  // debug builds only: plain http to a local API (VA-03 — the release manifest above stays https-only)
  final dbg = File('android/app/src/debug/AndroidManifest.xml');
  if (dbg.existsSync()) {
    var d = dbg.readAsStringSync();
    if (!d.contains('usesCleartextTraffic')) {
      if (!d.contains('xmlns:tools')) {
        d = d.replaceFirst('xmlns:android="http://schemas.android.com/apk/res/android"',
            'xmlns:android="http://schemas.android.com/apk/res/android"\n    xmlns:tools="http://schemas.android.com/tools"');
      }
      d = d.replaceFirst('</manifest>', '    <application android:usesCleartextTraffic="true" tools:replace="android:usesCleartextTraffic"/>\n</manifest>');
      dbg.writeAsStringSync(d);
    }
  }
  File('android/app/src/main/res/xml/ota_filepaths.xml').writeAsStringSync('<?xml version="1.0" encoding="utf-8"?>\n'
      '<paths xmlns:android="http://schemas.android.com/apk/res/android">\n'
      '    <files-path name="internal_apk_storage" path="ota_update/"/>\n'
      '</paths>\n');
  f.writeAsStringSync(xml);
  // regression guard (VA-03 / VA-04): the build stops if the release manifest ever allows cleartext or backups again
  final app = RegExp(r'<application[^>]*>', dotAll: true).firstMatch(xml)?.group(0) ?? '';
  if (!app.contains('android:usesCleartextTraffic="false"') || !app.contains('android:allowBackup="false"') ||
      xml.contains('usesCleartextTraffic="true"') || xml.contains('android:debuggable="true"')) {
    stderr.writeln('SECURITY: release AndroidManifest must have usesCleartextTraffic="false" and allowBackup="false" (and no debuggable)');
    exit(1);
  }
  stdout.writeln('AndroidManifest.xml patched: ${perms.length} permissions, label, https only, no backup.');

  // local_auth (the optional app lock) needs the activity to be a FlutterFragmentActivity
  final acts = Directory('android/app/src/main').existsSync()
      ? Directory('android/app/src/main').listSync(recursive: true).whereType<File>().where((f) => f.path.endsWith('MainActivity.kt') || f.path.endsWith('MainActivity.java'))
      : const <File>[];
  for (final a in acts) {
    var src = a.readAsStringSync();
    if (!src.contains('FlutterFragmentActivity')) {
      src = src.replaceAll('io.flutter.embedding.android.FlutterActivity', 'io.flutter.embedding.android.FlutterFragmentActivity')
          .replaceAll(RegExp(r'\bFlutterActivity\b'), 'FlutterFragmentActivity');
      a.writeAsStringSync(src);
    }
    if (!a.readAsStringSync().contains('FlutterFragmentActivity')) {
      stderr.writeln('${a.path}: could not switch to FlutterFragmentActivity');
      exit(1);
    }
    stdout.writeln('${a.path}: FlutterFragmentActivity (app lock)');
  }
  if (acts.isEmpty) {
    stderr.writeln('MainActivity not found — the app lock needs FlutterFragmentActivity');
    exit(1);
  }

  // flutter_local_notifications needs core library desugaring
  for (final path in ['android/app/build.gradle.kts', 'android/app/build.gradle']) {
    final g = File(path);
    if (!g.existsSync()) continue;
    var t = g.readAsStringSync();
    final kts = path.endsWith('.kts');
    if (!t.contains('CoreLibraryDesugaringEnabled')) {
      t = t.replaceFirst(RegExp(r'compileOptions\s*\{'),
          kts ? 'compileOptions {\n        isCoreLibraryDesugaringEnabled = true' : 'compileOptions {\n        coreLibraryDesugaringEnabled true');
    }
    if (!t.contains('desugar_jdk_libs')) {
      final dep = kts ? 'coreLibraryDesugaring("com.android.tools:desugar_jdk_libs:2.1.4")' : "coreLibraryDesugaring 'com.android.tools:desugar_jdk_libs:2.1.4'";
      if (RegExp(r'^dependencies\s*\{', multiLine: true).hasMatch(t)) {
        t = t.replaceFirst(RegExp(r'^dependencies\s*\{', multiLine: true), 'dependencies {\n    $dep');
      } else {
        t += '\ndependencies {\n    $dep\n}\n';
      }
    }
    // one fixed release key (android/key.properties, written by CI from the repository secret) so every
    // update installs over the previous app; without it the build stays debug-signed as before
    if (kts && !t.contains('key.properties')) {
      t = 'import java.util.Properties\n' + t;
      t = t.replaceFirst(RegExp(r'^android\s*\{', multiLine: true),
          'val keyProps = Properties().apply { val kf = rootProject.file("key.properties"); if (kf.exists()) kf.inputStream().use { load(it) } }\n\n'
          'android {\n'
          '    signingConfigs {\n'
          '        create("release") {\n'
          '            if (keyProps.isNotEmpty()) {\n'
          '                storeFile = file(keyProps.getProperty("storeFile"))\n'
          '                storePassword = keyProps.getProperty("storePassword")\n'
          '                keyAlias = keyProps.getProperty("keyAlias")\n'
          '                keyPassword = keyProps.getProperty("keyPassword")\n'
          '                storeType = "pkcs12"\n'
          '            }\n'
          '        }\n'
          '    }');
      t = t.replaceFirst('signingConfig = signingConfigs.getByName("debug")',
          'signingConfig = if (keyProps.isNotEmpty()) signingConfigs.getByName("release") else signingConfigs.getByName("debug")');
    }
    // the plugins are compiled against Android API 37 (targetSdk, what changes the app's behaviour, stays Flutter's own)
    t = t.replaceFirst(RegExp(r'compileSdk\s*=\s*flutter\.compileSdkVersion'), 'compileSdk = 37');
    // app id registered in Firebase (push notifications)
    t = t.replaceFirst(RegExp(r'applicationId\s*=?\s*"[^"]*"'), kts ? 'applicationId = "com.jph.valueattendance"' : 'applicationId "com.jph.valueattendance"');
    g.writeAsStringSync(t);
    stdout.writeln('$path patched: core library desugaring, applicationId.');
  }

  // sound used by system notifications (RawResourceAndroidNotificationSound('notification'))
  final snd = File('assets/sounds/notification.WAV');
  if (snd.existsSync()) {
    Directory('android/app/src/main/res/raw').createSync(recursive: true);
    snd.copySync('android/app/src/main/res/raw/notification.wav');
    stdout.writeln('notification sound copied to res/raw.');
  }
  // 2026-12-06 (owner): the ringing tone of the ringing alerts and «Valunivo Call» (RingAlert: raw resource 'ring_work')
  final ring = File('assets/sounds/ring_work.mp3');
  if (ring.existsSync()) {
    Directory('android/app/src/main/res/raw').createSync(recursive: true);
    ring.copySync('android/app/src/main/res/raw/ring_work.mp3');
    // the sounds are named only in code (RawResourceAndroidNotificationSound): never removed by resource shrinking
    File('android/app/src/main/res/raw/keep.xml').writeAsStringSync('<?xml version="1.0" encoding="utf-8"?>\n'
        '<resources xmlns:tools="http://schemas.android.com/tools" tools:keep="@raw/notification,@raw/ring_work" />\n');
    stdout.writeln('ringing tone copied to res/raw.');
  }

  // launcher icon + web icons = the original JPH app logo (tool/icons, made from assets/images/logo.png)
  for (final d in ['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi']) {
    final f = File('tool/icons/android/$d.png');
    final dir = Directory('android/app/src/main/res/mipmap-$d');
    if (f.existsSync() && dir.existsSync()) f.copySync('${dir.path}/ic_launcher.png');
  }
  // Android 8+: an adaptive icon, so the launcher shows the whole logo on its own glass (#292B2D) in its own shape,
  // with no extra white plate behind a shrunken picture
  for (final d in ['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi']) {
    final dir = Directory('android/app/src/main/res/mipmap-$d');
    if (!dir.existsSync()) continue;
    for (final l in ['fg', 'bg']) {
      final f = File('tool/icons/android/adaptive/${d}_$l.png');
      if (f.existsSync()) f.copySync('${dir.path}/ic_launcher_${l == 'fg' ? 'foreground' : 'background'}.png');
    }
  }
  final any = Directory('android/app/src/main/res/mipmap-anydpi-v26')..createSync(recursive: true);
  const adaptiveXml = '<?xml version="1.0" encoding="utf-8"?>\n'
      '<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n'
      '    <background android:drawable="@mipmap/ic_launcher_background"/>\n'
      '    <foreground android:drawable="@mipmap/ic_launcher_foreground"/>\n'
      '</adaptive-icon>\n';
  File('${any.path}/ic_launcher.xml').writeAsStringSync(adaptiveXml);
  File('${any.path}/ic_launcher_round.xml').writeAsStringSync(adaptiveXml);
  for (final n in ['Icon-192', 'Icon-512', 'Icon-maskable-192', 'Icon-maskable-512']) {
    final f = File('tool/icons/web/$n.png');
    if (f.existsSync() && Directory('web/icons').existsSync()) f.copySync('web/icons/$n.png');
  }
  if (File('tool/icons/web/favicon.png').existsSync() && Directory('web').existsSync()) {
    File('tool/icons/web/favicon.png').copySync('web/favicon.png');
  }
  final wm = File('web/manifest.json');
  if (wm.existsSync()) {
    wm.writeAsStringSync(wm.readAsStringSync()
        .replaceAll(RegExp(r'"name":\s*"[^"]*"'), '"name": "VALUNIVO — فاليو نيفو"')
        .replaceAll(RegExp(r'"short_name":\s*"[^"]*"'), '"short_name": "VALUNIVO"')
        .replaceAll(RegExp(r'"description":\s*"[^"]*"'), '"description": "A New Level of Value - قيمة بمستوى جديد | HR - CRM - Finance"'));
  }
  stdout.writeln('launcher + web icons set to the app logo.');

  // no white launch screen: the native splash uses the app's dark background
  for (final path in ['android/app/src/main/res/drawable/launch_background.xml', 'android/app/src/main/res/drawable-v21/launch_background.xml']) {
    final f = File(path);
    if (f.existsSync()) {
      f.writeAsStringSync('<?xml version="1.0" encoding="utf-8"?>\n'
          '<layer-list xmlns:android="http://schemas.android.com/apk/res/android">\n'
          '    <item><shape android:shape="rectangle"><solid android:color="#FF1B1B1A"/></shape></item>\n'
          '</layer-list>\n');
    }
  }
  for (final path in ['android/app/src/main/res/values/styles.xml', 'android/app/src/main/res/values-night/styles.xml']) {
    final f = File(path);
    if (f.existsSync()) {
      f.writeAsStringSync(f.readAsStringSync().replaceAll('?android:colorBackground', '@android:color/black'));
    }
  }

  final web = File('web/index.html');
  if (web.existsSync()) {
    var h = web.readAsStringSync();
    if (!h.contains('background:#1B1B1A')) h = h.replaceFirst('</head>', '<style>html,body{background:#1B1B1A;}</style>\n</head>');
    h = h.replaceFirst(RegExp(r'<title>[^<]*</title>'), '<title>VALUNIVO — فاليو نيفو</title>');
    h = h.replaceFirst(RegExp(r'<meta name="apple-mobile-web-app-title" content="[^"]*">'), '<meta name="apple-mobile-web-app-title" content="VALUNIVO">');
    if (!h.contains('dir="rtl"')) h = h.replaceFirst('<html>', '<html lang="ar" dir="rtl">');
    // the link preview (WhatsApp / Facebook / Telegram …): the app's name, its tagline and its logo — not «A new Flutter project.»
    const tag = 'A New Level of Value - قيمة بمستوى جديد | HR - CRM - Finance';
    const site = 'https://jaurea.com/valunivo/';
    h = h.replaceFirst(RegExp(r'<meta name="description" content="[^"]*">'), '<meta name="description" content="$tag">');
    if (!h.contains('og:title')) {
      h = h.replaceFirst('</head>', '<meta property="og:type" content="website">\n'
          '<meta property="og:site_name" content="VALUNIVO">\n'
          '<meta property="og:title" content="VALUNIVO — فاليو نيفو">\n'
          '<meta property="og:description" content="$tag">\n'
          '<meta property="og:url" content="$site">\n'
          '<meta property="og:image" content="${site}icons/Icon-512.png">\n'
          '<meta property="og:image:width" content="512">\n<meta property="og:image:height" content="512">\n'
          '<meta name="twitter:card" content="summary">\n'
          '<meta name="twitter:title" content="VALUNIVO — فاليو نيفو">\n'
          '<meta name="twitter:description" content="$tag">\n'
          '<meta name="twitter:image" content="${site}icons/Icon-512.png">\n</head>');
    }
    web.writeAsStringSync(h);
    stdout.writeln('web/index.html patched: title, lang, dir.');
  }
}
