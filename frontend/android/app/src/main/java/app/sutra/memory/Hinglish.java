package app.sutra.memory;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * PURE: Devanagari → Hinglish the way people type it ("मैं कल नहीं आ पाऊंगा" → "main kal nahi aa paunga").
 * Same method as src/shared/hinglish.ts (used for meetings), with chattier spelling: a list of common words
 * whose everyday spelling isn't regular, and rules for the rest. Latin text passes through untouched.
 */
final class Hinglish {
    private Hinglish() {}

    private static final Map<String, String> CONS = map(
        "क", "k", "ख", "kh", "ग", "g", "घ", "gh", "ङ", "n", "च", "ch", "छ", "chh", "ज", "j", "झ", "jh", "ञ", "n",
        "ट", "t", "ठ", "th", "ड", "d", "ढ", "dh", "ण", "n", "त", "t", "थ", "th", "द", "d", "ध", "dh", "न", "n",
        "प", "p", "फ", "ph", "ब", "b", "भ", "bh", "म", "m", "य", "y", "र", "r", "ल", "l", "ळ", "l", "व", "v",
        "श", "sh", "ष", "sh", "स", "s", "ह", "h",
        "\u0958", "q", "\u0959", "kh", "\u095A", "gh", "\u095B", "z", "\u095C", "d", "\u095D", "dh", "\u095E", "f");
    private static final Map<String, String> NUKTA = map("k", "q", "j", "z", "ph", "f");
    private static final Map<String, String> VOWELS = map(
        "अ", "a", "आ", "aa", "इ", "i", "ई", "ee", "उ", "u", "ऊ", "oo", "ऋ", "ri", "ए", "e", "ऐ", "ai", "ओ", "o", "औ", "au", "ऑ", "o", "ऍ", "e");
    private static final Map<String, String> SIGNS = map(
        "ा", "aa", "ि", "i", "ी", "ee", "ु", "u", "ू", "oo", "ृ", "ri", "े", "e", "ै", "ai", "ो", "o", "ौ", "au", "ॉ", "o", "ॅ", "e");

    /** Keys without nukta or chandrabindu (see plain()), so each spelling needs one entry. */
    private static final Map<String, String> COMMON = map(
        "यह", "ye", "वह", "wo", "वो", "wo", "हम", "hum", "नहीं", "nahi", "हां", "haan", "क्यों", "kyun", "मैंने", "maine",
        "भाई", "bhai", "मम्मी", "mummy", "छह", "chhe", "छः", "chhe", "ज्यादा", "zyada", "वाला", "wala", "वाले", "wale", "वाली", "wali",
        "वापस", "wapas", "वहां", "wahan", "वही", "wahi", "वहीं", "wahin", "वैसे", "waise", "वक्त", "waqt", "वजह", "wajah", "वरना", "warna",
        "रुपये", "rupaye", "रुपए", "rupaye", "बहन", "behen", "पहले", "pehle", "पहला", "pehla", "रहने", "rehne", "रहना", "rehna",
        "कहना", "kehna", "कहने", "kehne", "जगह", "jagah", "मतलब", "matlab", "थैंक्यू", "thank you", "ओके", "ok", "प्लीज", "please",
        "सॉरी", "sorry", "हैलो", "hello", "टेंशन", "tension", "मीटिंग", "meeting", "फोन", "phone", "ऑफिस", "office", "सूत्र", "sutra");

    private static final class Unit {
        final String c;
        String cons, v;
        boolean inherent, nasal;
        Unit(String cons, String v, boolean inherent) { this.c = cons; this.cons = cons; this.v = v; this.inherent = inherent; }
    }

    static String roman(String text) {
        StringBuilder out = new StringBuilder(), word = new StringBuilder();
        for (int i = 0; i <= text.length(); i++) {
            char ch = i < text.length() ? text.charAt(i) : ' ';
            boolean letter = ch >= '\u0900' && ch <= '\u0963' || ch >= '\u0970' && ch <= '\u097F';
            if (i < text.length() && (letter || ch == '\u200d' || ch == '\u200c')) { if (letter) word.append(ch); continue; }
            if (word.length() > 0) { out.append(word(word.toString())); word.setLength(0); }
            if (i == text.length()) break;
            if (ch == '।' || ch == '॥') out.append('.');
            else if (ch >= '०' && ch <= '९') out.append((char) ('0' + ch - '०'));
            else out.append(ch);
        }
        return out.toString();
    }

    private static String plain(String w) { return w.replace("\u093C", "").replace('ँ', 'ं').replace('\u095B', 'ज').replace('\u095E', 'फ'); }

    private static String word(String w) {
        String known = COMMON.get(plain(w));
        if (known != null) return known;
        List<Unit> u = parse(w);
        dropSilent(u);
        return spell(u);
    }

    private static List<Unit> parse(String w) {
        List<Unit> u = new ArrayList<>();
        for (int i = 0; i < w.length(); i++) {
            String ch = w.substring(i, i + 1);
            Unit last = u.isEmpty() ? null : u.get(u.size() - 1);
            if (CONS.containsKey(ch)) {
                if (ch.equals("ञ") && last != null && last.cons.equals("j") && last.v.isEmpty()) { // ज्ञ is said "gy"
                    last.cons = "gy"; last.v = "a"; last.inherent = true;
                } else u.add(new Unit(CONS.get(ch), "a", true));
            } else if (VOWELS.containsKey(ch)) u.add(new Unit("", VOWELS.get(ch), false));
            else if (last == null) continue;
            else if (SIGNS.containsKey(ch)) { last.v = SIGNS.get(ch); last.inherent = false; }
            else if (ch.equals("्")) { last.v = ""; last.inherent = false; }
            else if (ch.equals("\u093C")) { if (NUKTA.containsKey(last.cons)) last.cons = NUKTA.get(last.cons); }
            else if (ch.equals("ं") || ch.equals("ँ")) last.nasal = true;
        }
        return u;
    }

    /** The unwritten "a" Hindi doesn't say: करते → karte, समझना → samajhna, मित्र keeps it. */
    private static void dropSilent(List<Unit> u) {
        int n = u.size();
        if (n > 1) {
            Unit end = u.get(n - 1), prev = u.get(n - 2);
            if (end.inherent && !end.nasal && !(prev.v.isEmpty() && !prev.inherent)) end.v = "";
        }
        for (int i = n - 2; i >= 1; i--) {
            Unit cur = u.get(i);
            if (cur.inherent && !cur.nasal && !u.get(i - 1).v.isEmpty() && !u.get(i + 1).c.isEmpty() && !u.get(i + 1).v.isEmpty()) cur.v = "";
        }
    }

    private static String spell(List<Unit> units) {
        int lastVowel = -1;
        for (int i = 0; i < units.size(); i++) if (!units.get(i).v.isEmpty()) lastVowel = i;
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < units.size(); i++) {
            Unit u = units.get(i);
            boolean end = i == units.size() - 1;
            String before = i == 0 ? "" : units.get(i - 1).v, v = u.v;
            if (u.c.isEmpty() && !before.isEmpty()) { // two vowels in a row: गई gayi, कोई koi, लिए liye, हुआ hua
                if (v.equals("ee")) v = before.equals("a") ? "yi" : "i";
                else if (v.equals("e") && !before.startsWith("u") && !before.equals("oo")) v = "ye";
                else if (v.equals("oo")) v = "u";
                else if (v.equals("aa")) v = "a";
            } else if (end && !u.c.isEmpty()) { // क्या kya, भी bhi, तू tu
                if (v.equals("aa")) v = "a";
                else if (v.equals("ee")) v = "i";
                else if (v.equals("oo") && !u.nasal) v = "u";
            } else if (v.equals("aa") && i < lastVowel && !u.c.isEmpty()) v = "a"; // खाना khana, but काम kaam
            if (u.nasal) {
                if (end && v.equals("e")) v = "ei"; // में mein, करें karein
                v += !end && units.get(i + 1).cons.matches("p|ph|b|bh|m") ? "m" : "n";
            }
            out.append(u.cons).append(v);
        }
        return out.toString().replace("chchh", "cch").replaceAll("chh$", "ch"); // अच्छा accha, कुछ kuch
    }

    private static Map<String, String> map(String... kv) {
        Map<String, String> m = new HashMap<>();
        for (int i = 0; i < kv.length; i += 2) m.put(kv[i], kv[i + 1]);
        return m;
    }
}
