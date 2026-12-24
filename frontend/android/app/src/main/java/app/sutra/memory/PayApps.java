package app.sutra.memory;

import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;

/** PURE: is this package a payment or banking app? By name, since there's no category for it. */
final class PayApps {
    private PayApps() {}

    private static final Set<String> KNOWN = new HashSet<>(Arrays.asList(
        "com.dreamplug.androidapp", "com.mobikwik_new", "com.freecharge.android", "com.sbi.lotusintouch", "com.snapwork.hdfc",
        "com.axis.mobile", "com.google.android.apps.walletnfcrel", "com.samsung.android.spay", "com.naviapp", "com.fss.indus"));
    private static final Set<String> WORDS = new HashSet<>(Arrays.asList("upi", "upiapp", "pay", "payments", "money", "wallet", "bhim"));

    static boolean is(String pkg) {
        String p = pkg.toLowerCase(java.util.Locale.ROOT);
        if (p.startsWith("com.android.")) return false; // parts of the system, e.g. its wallet shortcut
        if (KNOWN.contains(p) || p.contains("bank") || p.contains("paisa") || p.contains("paytm") || p.contains("phonepe")) return true;
        for (String part : p.split("[._]")) if (WORDS.contains(part)) return true;
        return false;
    }
}
