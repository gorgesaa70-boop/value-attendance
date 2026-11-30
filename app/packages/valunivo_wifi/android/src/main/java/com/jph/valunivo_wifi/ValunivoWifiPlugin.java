package com.jph.valunivo_wifi;

import android.content.Context;
import android.net.wifi.WifiInfo;
import android.net.wifi.WifiManager;

import androidx.annotation.NonNull;

import java.util.HashMap;
import java.util.Map;

import io.flutter.embedding.engine.plugins.FlutterPlugin;
import io.flutter.plugin.common.MethodCall;
import io.flutter.plugin.common.MethodChannel;

/** The Wi-Fi access point the phone is connected to. Registered in every engine (the app and the background service). */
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
  @SuppressWarnings("deprecation")
  public void onMethodCall(@NonNull MethodCall call, @NonNull MethodChannel.Result result) {
    if (!"current".equals(call.method)) {
      result.notImplemented();
      return;
    }
    try {
      WifiManager wm = (WifiManager) context.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
      if (wm == null || !wm.isWifiEnabled()) {
        result.success(null);
        return;
      }
      WifiInfo info = wm.getConnectionInfo();
      if (info == null || info.getNetworkId() == -1) {
        result.success(null);
        return;
      }
      Map<String, Object> m = new HashMap<>();
      m.put("bssid", info.getBSSID());
      m.put("ssid", info.getSSID());
      m.put("rssi", info.getRssi());
      result.success(m);
    } catch (Exception e) {
      result.success(null);
    }
  }
}
