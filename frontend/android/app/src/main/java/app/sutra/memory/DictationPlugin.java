package app.sutra.memory;

import android.Manifest;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Settings;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import org.json.JSONArray;

/** JS bridge for voice typing's setup, settings and history (Settings → Voice typing). */
@CapacitorPlugin(name = "Dictation", permissions = @Permission(alias = "mic", strings = Manifest.permission.RECORD_AUDIO))
public class DictationPlugin extends Plugin {
    private DictationStore store;

    @Override
    public void load() {
        store = new DictationStore(getContext());
        open(getActivity().getIntent());
    }

    @Override
    protected void handleOnNewIntent(Intent intent) { open(intent); }

    /** The bubble was tapped before setup was finished: show that screen. */
    private void open(Intent i) {
        String section = i == null ? null : i.getStringExtra(DictationService.EXTRA_OPEN);
        if (section == null) return;
        i.removeExtra(DictationService.EXTRA_OPEN);
        notifyListeners("open", new JSObject().put("section", section), true);
    }

    @PluginMethod
    public void status(PluginCall call) {
        boolean on = DictationService.instance != null || listed(Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
        call.resolve(new JSObject()
            .put("supported", Build.VERSION.SDK_INT >= 26)
            .put("running", on)
            .put("whyOff", on ? null : whyOff())
            .put("battery", batteryFree())
            .put("shortcut", shortcutOn())
            .put("brand", Build.MANUFACTURER.toLowerCase(java.util.Locale.ROOT))
            .put("fromPlay", store.fromPlay)
            .put("mic", getPermissionState("mic") == PermissionState.GRANTED)
            .put("hasKey", store.apiKey() != null)
            .put("restricted", restricted())
            .put("offInPayApps", store.offInPayApps())
            .put("stayOn", store.stayOn())
            .put("enabled", store.enabled())
            .put("snoozed", store.snoozed())
            .put("language", store.language())
            .put("size", store.size())
            .put("words", store.wordsText())
            .put("snippets", store.snippetsJson())
            .put("keepHistory", store.keepHistory()));
    }

    /** Android 13+ blocks Accessibility for an app installed from a file (not a store) until the user picks
     *  "Allow restricted settings" in its app info. No app can lift that, or even ask whether it's lifted: go
     *  by how Sutra was installed, and by whether the bubble has ever been on. */
    private boolean restricted() {
        if (Build.VERSION.SDK_INT < 33 || store.wasOn()) return false;
        try {
            int from = getContext().getPackageManager().getInstallSourceInfo(getContext().getPackageName()).getPackageSource();
            return from == PackageInstaller.PACKAGE_SOURCE_LOCAL_FILE || from == PackageInstaller.PACKAGE_SOURCE_DOWNLOADED_FILE;
        } catch (PackageManager.NameNotFoundException e) {
            return false;
        }
    }

    /** Android 15+ draws the app behind the status and navigation bars and ignores their colours: paint what's
     *  behind them instead. */
    @PluginMethod
    public void barColor(PluginCall call) {
        final int color;
        try { color = Color.parseColor(call.getString("color", "")); }
        catch (IllegalArgumentException e) { call.reject("not a colour"); return; }
        getActivity().runOnUiThread(() -> getActivity().getWindow().getDecorView().setBackgroundColor(color));
        call.resolve();
    }

    /** Is the bubble's service in one of Android's accessibility lists? */
    private boolean listed(String setting) {
        try {
            String v = Settings.Secure.getString(getContext().getContentResolver(), setting);
            return v != null && v.contains(getContext().getPackageName() + "/");
        } catch (SecurityException e) {
            return false; // not readable on this phone
        }
    }

    /** Android's floating shortcut button for the service. A tap on it turns voice typing off. */
    private boolean shortcutOn() { return listed("accessibility_button_targets"); }

    /** "user", "pay", or "phone": stopped by the phone (battery saving, a cleaner, Force stop). Null: never on. */
    private String whyOff() {
        String last = store.last();
        return "on".equals(last) ? "phone" : last;
    }

    private boolean batteryFree() {
        PowerManager pm = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
        return Build.VERSION.SDK_INT < 23 || pm.isIgnoringBatteryOptimizations(getContext().getPackageName());
    }

    @PluginMethod
    public void askBattery(PluginCall call) {
        launch(call, new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.fromParts("package", getContext().getPackageName(), null)));
    }

    /** Turns the accessibility service off, for apps (banks, UPI) that refuse to work while one is on. */
    @PluginMethod
    public void turnOff(PluginCall call) {
        if (DictationService.instance != null) DictationService.instance.disableSelf();
        DictationService.instance = null;
        status(call);
    }

    @PluginMethod
    public void set(PluginCall call) {
        SharedPreferences.Editor e = store.prefs.edit();
        if (call.hasOption("enabled")) e.putBoolean("enabled", call.getBoolean("enabled", true));
        if (call.hasOption("stayOn")) e.putBoolean("stayOn", call.getBoolean("stayOn", true));
        if (call.hasOption("offInPayApps")) e.putBoolean("offInPayApps", call.getBoolean("offInPayApps", true));
        if (call.hasOption("language")) e.putString("language", call.getString("language", Deepgram.HINGLISH));
        if (call.hasOption("size")) e.putFloat("size", Math.max(0.7f, Math.min(1.4f, call.getFloat("size", 1f))));
        if (call.hasOption("words")) e.putString("words", call.getString("words", ""));
        if (call.hasOption("snippets")) e.putString("snippets", call.getArray("snippets", new JSArray()).toString());
        if (call.hasOption("keepHistory")) {
            boolean keep = call.getBoolean("keepHistory", true);
            e.putBoolean("keepHistory", keep);
            if (!keep) e.remove("history");
        }
        if (call.hasOption("snoozed") && !call.getBoolean("snoozed", false)) e.remove("snoozeUntil");
        e.apply();
        status(call);
    }

    /** Checks the key with Deepgram before saving it. An empty key removes it. */
    @PluginMethod
    public void setKey(PluginCall call) {
        final String key = call.getString("key", "").trim();
        new Thread(() -> {
            try {
                if (!key.isEmpty()) Deepgram.checkKey(key);
                store.setApiKey(key);
                status(call);
            } catch (Deepgram.Failure | RuntimeException e) {
                call.reject(e.getMessage());
            }
        }).start();
    }

    @PluginMethod
    public void requestMic(PluginCall call) {
        if (getPermissionState("mic") == PermissionState.DENIED) { openAppInfo(call); return; } // Android won't ask again
        requestPermissionForAlias("mic", call, "micAnswered");
    }

    @PermissionCallback
    private void micAnswered(PluginCall call) { status(call); }

    @PluginMethod
    public void openAccessibility(PluginCall call) {
        DictationService.returnToApp = true;
        // The extras make Settings scroll to and highlight Sutra where the phone supports it.
        String me = new ComponentName(getContext(), DictationService.class).flattenToString();
        Bundle args = new Bundle();
        args.putString(":settings:fragment_args_key", me);
        launch(call, new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)
            .putExtra(":settings:fragment_args_key", me).putExtra(":settings:show_fragment_args", args));
    }

    @PluginMethod
    public void openAppInfo(PluginCall call) {
        launch(call, new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", getContext().getPackageName(), null)));
    }

    private void launch(PluginCall call, Intent i) {
        try { getActivity().startActivity(i); call.resolve(); }
        catch (RuntimeException e) { call.reject("Couldn't open your phone's settings. Open them yourself and look for Sutra."); }
    }

    @PluginMethod
    public void history(PluginCall call) {
        JSONArray items = store.history();
        call.resolve(new JSObject().put("items", items));
    }

    @PluginMethod
    public void clearHistory(PluginCall call) { store.clearHistory(); call.resolve(); }
}
