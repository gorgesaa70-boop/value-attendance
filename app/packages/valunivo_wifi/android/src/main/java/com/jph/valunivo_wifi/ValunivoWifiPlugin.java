package com.jph.valunivo_wifi;

import android.content.ActivityNotFoundException;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.net.wifi.ScanResult;
import android.net.wifi.WifiInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.SystemClock;
import android.provider.Settings;

import androidx.annotation.NonNull;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

import io.flutter.embedding.engine.plugins.FlutterPlugin;
import io.flutter.plugin.common.MethodCall;
import io.flutter.plugin.common.MethodChannel;

/**
 * The office Wi-Fi next to the location. Registered in every engine (the app and the background service).
 *  - current: the access point the phone is connected to;
 *  - scan: the access points the phone can hear around it (connected or not), with their signal and how old the
 *    reading is. Android throttles new scans (4 per 2 minutes in the foreground, fewer in the background), so the
 *    system's latest results are read every time and a new scan is only asked for — never waited on;
 *  - openBackgroundSettings: the phone maker's own «autostart / background» settings page (Xiaomi, Huawei, Oppo,
 *    Vivo, Realme, Samsung…), which kill a background follow-up that the standard battery setting does not cover.
 */
public class ValunivoWifiPlugin implements FlutterPlugin, MethodChannel.MethodCallHandler {
  private MethodChannel channel;
  private Context context;

  @Override
  public void onAttachedToEngine(@NonNull FlutterPluginBinding binding) {
    context = binding.getApplicationContext();
    channel = new MethodChannel(binding.getBinaryMessenger(), "valunivo/wifi");
    channel.setMethodCallHandler(this);
  }

  @Override
  public void onDetachedFromEngine(@NonNull FlutterPluginBinding binding) {
    if (channel != null) channel.setMethodCallHandler(null);
    channel = null;
  }

  @Override
  public void onMethodCall(@NonNull MethodCall call, @NonNull MethodChannel.Result result) {
    switch (call.method) {
      case "current":
        result.success(current());
        return;
      case "scan":
        result.success(scan(Boolean.TRUE.equals(call.argument("request"))));
        return;
      case "manufacturer":
        result.success(Build.MANUFACTURER == null ? "" : Build.MANUFACTURER.toLowerCase(Locale.ROOT));
        return;
      case "openBackgroundSettings":
        result.success(openBackgroundSettings());
        return;
      default:
        result.notImplemented();
    }
  }

  private WifiManager wifi() {
    return (WifiManager) context.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
  }

  @SuppressWarnings("deprecation")
  private Map<String, Object> current() {
    try {
      WifiManager wm = wifi();
      if (wm == null || !wm.isWifiEnabled()) return null;
      WifiInfo info = wm.getConnectionInfo();
      if (info == null || info.getNetworkId() == -1) return null;
      Map<String, Object> m = new HashMap<>();
      m.put("bssid", info.getBSSID());
      m.put("ssid", info.getSSID());
      m.put("rssi", info.getRssi());
      return m;
    } catch (Exception e) {
      return null;
    }
  }

  /** null = could not read (no permission / location off / no Wi-Fi hardware); an empty list = nothing heard */
  @SuppressWarnings("deprecation")
  private List<Map<String, Object>> scan(boolean request) {
    try {
      WifiManager wm = wifi();
      if (wm == null) return null;
      if (request) {
        try {
          wm.startScan(); // throttled by Android: returns false then, and the latest system results are used
        } catch (Exception ignored) {
        }
      }
      List<ScanResult> list = wm.getScanResults();
      if (list == null) return null;
      long nowUs = SystemClock.elapsedRealtime() * 1000L;
      List<Map<String, Object>> out = new ArrayList<>();
      for (ScanResult r : list) {
        if (r == null || r.BSSID == null) continue;
        Map<String, Object> m = new HashMap<>();
        m.put("bssid", r.BSSID);
        m.put("ssid", r.SSID == null ? "" : r.SSID);
        m.put("rssi", r.level);
        long age = r.timestamp > 0 ? Math.max(0L, (nowUs - r.timestamp) / 1000000L) : 0L;
        m.put("ageSec", (int) Math.min(age, Integer.MAX_VALUE));
        out.add(m);
      }
      return out;
    } catch (SecurityException e) {
      return null;
    } catch (Exception e) {
      return null;
    }
  }

  /** the maker's autostart / background page; else the app's own settings page. true = a page was opened */
  private boolean openBackgroundSettings() {
    String maker = Build.MANUFACTURER == null ? "" : Build.MANUFACTURER.toLowerCase(Locale.ROOT);
    String[][] pages = {
        // Xiaomi / Redmi / POCO (MIUI, HyperOS): «التشغيل التلقائي»
        {"xiaomi", "com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"},
        {"redmi", "com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"},
        {"poco", "com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"},
        // Huawei / Honor: «تشغيل التطبيقات»
        {"huawei", "com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"},
        {"huawei", "com.huawei.systemmanager", "com.huawei.systemmanager.optimize.process.ProtectActivity"},
        {"honor", "com.hihonor.systemmanager", "com.hihonor.systemmanager.startupmgr.ui.StartupNormalAppListActivity"},
        {"honor", "com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"},
        // Oppo / Realme / OnePlus (ColorOS): «التشغيل التلقائي»
        {"oppo", "com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"},
        {"oppo", "com.coloros.safecenter", "com.coloros.safecenter.startupapp.StartupAppListActivity"},
        {"oppo", "com.oppo.safe", "com.oppo.safe.permission.startup.StartupAppListActivity"},
        {"realme", "com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"},
        {"realme", "com.coloros.safecenter", "com.coloros.safecenter.startupapp.StartupAppListActivity"},
        {"oneplus", "com.oneplus.security", "com.oneplus.security.chainlaunch.view.ChainLaunchAppListActivity"},
        // Vivo / iQOO: «التشغيل التلقائي» / «استهلاك الطاقة في الخلفية»
        {"vivo", "com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"},
        {"vivo", "com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.BgStartUpManager"},
        {"vivo", "com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity"},
        // Samsung: «البطارية» (التطبيقات اللي مبتنامش)
        {"samsung", "com.samsung.android.lool", "com.samsung.android.sm.battery.ui.BatteryActivity"},
        {"samsung", "com.samsung.android.lool", "com.samsung.android.sm.ui.battery.BatteryActivity"},
        // Asus, Letv, Infinix / Tecno / itel (Transsion)
        {"asus", "com.asus.mobilemanager", "com.asus.mobilemanager.entry.FunctionActivity"},
        {"letv", "com.letv.android.letvsafe", "com.letv.android.letvsafe.AutobootManageActivity"},
        {"infinix", "com.transsion.phonemaster", "com.cyin.himgr.autostart.AutoStartActivity"},
        {"tecno", "com.transsion.phonemaster", "com.cyin.himgr.autostart.AutoStartActivity"},
        {"itel", "com.transsion.phonemaster", "com.cyin.himgr.autostart.AutoStartActivity"},
    };
    for (String[] p : pages) {
      if (!maker.contains(p[0])) continue;
      Intent i = new Intent();
      i.setComponent(new ComponentName(p[1], p[2]));
      if (start(i)) return true;
    }
    Intent details = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + context.getPackageName()));
    return start(details);
  }

  private boolean start(Intent i) {
    try {
      i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
      context.startActivity(i);
      return true;
    } catch (ActivityNotFoundException | SecurityException e) {
      return false;
    } catch (Exception e) {
      return false;
    }
  }
}
