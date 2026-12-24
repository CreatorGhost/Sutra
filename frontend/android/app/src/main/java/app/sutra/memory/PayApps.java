package app.sutra.memory;

import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;

/** PURE: is this package an Indian bank or UPI app? By name, since there's no category for it. Narrow on
 *  purpose: a wrong yes turns voice typing off. The phone's own wallet (Samsung, Google) opens by itself from
 *  a swipe or the lock screen, and doesn't mind the bubble. */
final class PayApps {
    private PayApps() {}

    private static final Set<String> KNOWN = new HashSet<>(Arrays.asList(
        "com.dreamplug.androidapp", "com.mobikwik_new", "com.freecharge.android", "com.sbi.lotusintouch", "com.snapwork.hdfc",
        "com.axis.mobile", "com.naviapp", "com.fss.indus"));
    private static final Set<String> WORDS = new HashSet<>(Arrays.asList("upi", "upiapp", "bhim"));

    static boolean is(String pkg) {
        String p = pkg.toLowerCase(java.util.Locale.ROOT);
        if (KNOWN.contains(p) || p.contains("bank") || p.contains("paisa") || p.contains("paytm") || p.contains("phonepe")) return true;
        for (String part : p.split("[._]")) if (WORDS.contains(part)) return true;
        return false;
    }
}
