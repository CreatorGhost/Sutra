package app.sutra.memory;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.util.Log;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.List;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Voice typing's settings and history. The Deepgram key and everything dictated are encrypted with a
 *  key that never leaves the Android Keystore. */
final class DictationStore {
    static final long SNOOZE_MS = 10 * 60_000L;
    private static final String ALIAS = "sutra_dictation";
    private static final int HISTORY_MAX = 50;
    private static final int WORDS_MAX = 100; // Deepgram takes 500 tokens of key terms per request

    final SharedPreferences prefs;
    final boolean fromPlay;

    DictationStore(Context c) {
        prefs = c.getSharedPreferences("sutra_dictation", Context.MODE_PRIVATE);
        fromPlay = "com.android.vending".equals(installer(c));
    }

    @SuppressWarnings("deprecation") // the replacement is Android 11+
    private static String installer(Context c) {
        try { return c.getPackageManager().getInstallerPackageName(c.getPackageName()); }
        catch (IllegalArgumentException e) { return null; }
    }

    boolean enabled() { return prefs.getBoolean("enabled", true); }
    boolean snoozed() { return prefs.getLong("snoozeUntil", 0) > System.currentTimeMillis(); }
    /** The bubble has been on at least once, so Android's block for apps from a file is lifted. */
    boolean wasOn() { return prefs.getBoolean("wasOn", false); }
    /** Bank and UPI apps only object to accessibility apps from outside the Play Store. */
    boolean offInPayApps() { return prefs.getBoolean("offInPayApps", !fromPlay); }

    /** A quiet, permanent notification, so "clear all" and battery savers leave the bubble alone. */
    boolean stayOn() { return prefs.getBoolean("stayOn", true); }

    /** What last happened to the bubble's service: "on", "user" (its switch, or Android's floating shortcut
     *  button), or "pay". Still "on" while Android says it's off = the phone stopped Sutra. */
    String last() { return prefs.getString("last", null); }
    void setLast(String what) { prefs.edit().putString("last", what).commit(); } // now: the process may be about to go
    void snooze(boolean on) { prefs.edit().putLong("snoozeUntil", on ? System.currentTimeMillis() + SNOOZE_MS : 0).apply(); }
    String language() { return prefs.getString("language", Deepgram.HINGLISH); }
    float size() { return prefs.getFloat("size", 1f); }
    boolean onRight() { return prefs.getBoolean("onRight", true); }
    float y() { return prefs.getFloat("y", 0.3f); }
    void place(boolean right, float y) { prefs.edit().putBoolean("onRight", right).putFloat("y", y).apply(); }

    String apiKey() { return decrypt(prefs.getString("apiKey", null)); }
    void setApiKey(String key) {
        SharedPreferences.Editor e = prefs.edit();
        if (key == null || key.isEmpty()) e.remove("apiKey"); else e.putString("apiKey", encrypt(key));
        e.apply();
    }

    /** One word or phrase per line. */
    String wordsText() { return prefs.getString("words", ""); }
    List<String> words() {
        List<String> out = new ArrayList<>();
        for (String w : wordsText().split("\n")) {
            if (!w.trim().isEmpty() && out.size() < WORDS_MAX) out.add(w.trim());
        }
        return out;
    }

    JSONArray snippetsJson() { return array(prefs.getString("snippets", null)); }
    List<String[]> snippets() {
        List<String[]> out = new ArrayList<>();
        JSONArray a = snippetsJson();
        for (int i = 0; i < a.length(); i++) {
            JSONObject o = a.optJSONObject(i);
            if (o != null) out.add(new String[] {o.optString("say"), o.optString("type")});
        }
        return out;
    }

    boolean keepHistory() { return prefs.getBoolean("keepHistory", true); }
    synchronized JSONArray history() { return array(decrypt(prefs.getString("history", null))); }
    synchronized void addHistory(String text) {
        if (!keepHistory()) return;
        JSONArray next = new JSONArray(), old = history();
        try {
            next.put(new JSONObject().put("at", System.currentTimeMillis()).put("text", text));
            for (int i = 0; i < old.length() && next.length() < HISTORY_MAX; i++) next.put(old.get(i));
        } catch (JSONException e) { return; }
        prefs.edit().putString("history", encrypt(next.toString())).apply();
    }
    synchronized void clearHistory() { prefs.edit().remove("history").apply(); }

    private static JSONArray array(String json) {
        try { return json == null ? new JSONArray() : new JSONArray(json); } catch (JSONException e) { return new JSONArray(); }
    }

    private static SecretKey secret() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        SecretKey k = (SecretKey) ks.getKey(ALIAS, null);
        if (k != null) return k;
        KeyGenerator g = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        g.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return g.generateKey();
    }

    private static String encrypt(String s) {
        try {
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.ENCRYPT_MODE, secret());
            byte[] iv = c.getIV(), body = c.doFinal(s.getBytes(StandardCharsets.UTF_8));
            return Base64.encodeToString(iv, Base64.NO_WRAP) + "." + Base64.encodeToString(body, Base64.NO_WRAP);
        } catch (Exception e) {
            // Never fall back to storing it readable.
            throw new IllegalStateException("This phone's secure storage isn't available", e);
        }
    }

    private static String decrypt(String s) {
        if (s == null) return null;
        try {
            String[] p = s.split("\\.");
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.DECRYPT_MODE, secret(), new GCMParameterSpec(128, Base64.decode(p[0], Base64.NO_WRAP)));
            return new String(c.doFinal(Base64.decode(p[1], Base64.NO_WRAP)), StandardCharsets.UTF_8);
        } catch (Exception e) {
            Log.w("SutraDictation", "couldn't decrypt a saved value: " + e.getClass().getSimpleName());
            return null;
        }
    }
}
