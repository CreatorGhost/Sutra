package app.sutra.memory;

import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** PURE: spoken shorthand → what people mean to type. "rahul at the rate gmail dot com" → rahul@gmail.com,
 *  "github dot com slash sutra" → github.com/sutra, "snake case user id" → user_id, "bullet point fix
 *  login" → "• fix login", "back tick npm run build back tick" → `npm run build`. */
final class SpokenFormat {
    private SpokenFormat() {}

    private static final int I = Pattern.CASE_INSENSITIVE;
    private static final String WORD = "[\\p{L}\\p{N}]+", DOT = "(?:\\s+dot\\s+|\\s*\\.\\s*)";
    private static final String DOMAIN = "[\\p{L}\\p{N}-]+(?:" + DOT + "[\\p{L}\\p{N}-]+)*?" + DOT + "(?:com|org|net|in|io|dev|ai|app|co|edu|gov|me|xyz)\\b";
    private static final String LOCAL = WORD + "(?:(?:" + DOT + "|\\s+(?:underscore|dash|hyphen)\\s+)" + WORD + ")*(?:\\s+\\d+)?";

    private static final Pattern AT_THE_RATE = Pattern.compile("(" + LOCAL + ")(?:\\s+at\\s+the\\s+rate(?:\\s+of)?\\s+|@the\\s*rate\\s*(?:of)?\\s*)(" + DOMAIN + ")", I);
    // A bare "at" is an email only at a mail provider: "look at example dot com" is a sentence.
    private static final Pattern AT_MAIL = Pattern.compile("(" + LOCAL + ")\\s+at\\s+((?:gmail|googlemail|yahoo|outlook|hotmail|live|icloud|proton|protonmail|rediffmail|zoho)" + DOT + "(?:com|in|me|co" + DOT + "in)\\b)", I);
    private static final Pattern LINK = Pattern.compile("\\b(?!(?:the|a|an|this|that|each|every|one|first|last)\\s+dot)((?:[\\p{L}\\p{N}-]+\\s+dot\\s+)+(?:com|org|net|in|io|dev|ai|app|co|edu|gov|me|xyz)\\b)", I);
    // A web address and what follows its first "slash", up to a pause.
    private static final Pattern PATH = Pattern.compile("(?<=\\.(?:com|org|net|in|io|dev|ai|app|co|edu|gov|me|xyz))(?:\\s+slash\\s+|(?=/\\S+\\s+slash\\s))((?:[^\\s,.!?;:।]|\\s|\\.(?=\\S))+)", I);
    private static final Pattern DOMAIN_IN = Pattern.compile("\\S\\.(?:com|org|net|in|io|dev|ai|app|co|edu|gov|me|xyz)\\b", I);
    // Words that carry on the sentence after a link: "…slash sutra and check it", "…slash sutra abhi".
    private static final Pattern PATH_END = Pattern.compile("\\s+(?:stop|and|or|to|for|from|with|please|then|now|today|tomorrow|if|when|because|is|it|has|you|i|we"
        + "|ko|me|mein|main|hai|hain|ka|ki|ke|se|aur|karo|kar|par|pe|abhi|aaj|kal|dekho|dekh|bhej|bhejo|bhai|yaar|wala|wali|phir|toh|jaldi)\\b.*", I);
    private static final Pattern TICKS = Pattern.compile("\\bback\\s?tick[,.]?\\s+(.+?)[,.]?\\s+back\\s?tick\\b", I);
    private static final Pattern QUOTES = Pattern.compile("\\b(?:open\\s+)?quote[,.]?\\s+(.+?)[,.]?\\s+(?:unquote|(?:close|end)\\s+quote)\\b", I);
    private static final Pattern CASES = Pattern.compile("\\b(camel|pascal|snake|kebab|constant)\\s+case\\s+(" + WORD + "(?:\\s+" + WORD + "){0,5})", I);
    // Where a name ends when no pause marks it: "snake case user id in the config".
    private static final Pattern NAME_END = Pattern.compile("\\s+(?:stop|in|to|for|and|or|the|from|with|please|ko|me|mein|hai|ka|ki|ke|se|aur|karo|kar|par|pe)\\b.*", I);
    private static final Pattern BULLET = Pattern.compile("[,.]?\\s*\\bbullet\\s+point[,:.]?\\s+", I);

    static String apply(String s) {
        s = email(AT_THE_RATE, s);
        s = email(AT_MAIL, s);
        s = paths(link(LINK, s));
        s = s.replaceAll("(?i)(\\d)\\s+dot\\s+(?=\\d)", "$1.");

        Matcher m = TICKS.matcher(s);
        StringBuffer b = new StringBuffer();
        while (m.find()) m.appendReplacement(b, Matcher.quoteReplacement("`" + m.group(1).toLowerCase(Locale.ROOT) + "`"));
        s = m.appendTail(b).toString();
        s = QUOTES.matcher(s).replaceAll("“$1”");

        m = CASES.matcher(s);
        b = new StringBuffer();
        while (m.find()) {
            String all = m.group(2), name = NAME_END.matcher(all).replaceFirst(""), rest = all.substring(name.length()).replaceFirst("(?i)^\\s+stop\\b", "");
            m.appendReplacement(b, Matcher.quoteReplacement(cased(m.group(1).toLowerCase(Locale.ROOT), name) + rest));
        }
        s = m.appendTail(b).toString();

        s = s.replaceAll("(?i)\\bhash\\s?tag\\s+(?=[\\p{L}\\p{N}])", "#")
            .replaceAll("(?i)(?<=[\\p{L}\\p{N}])\\s+underscore\\s+(?=[\\p{L}\\p{N}])", "_")
            .replaceAll("(?i)\\bopen\\s+(?:paren|parenthesis|bracket)\\s+", "(")
            .replaceAll("(?i)\\s+close\\s+(?:paren|parenthesis|bracket)\\b", ")");
        return BULLET.matcher(s).replaceAll("\n• ").replaceFirst("^\n", "");
    }

    /** Fits the text to the field: a search doesn't end in a full stop, an email address has no spaces. */
    static String fit(String s, boolean search, boolean emailField) {
        if (emailField && s.indexOf('@') > 0) {
            Matcher m = Pattern.compile("\\S+@\\S+").matcher(s); // "my email is rahul@gmail.com" → just the address
            if (m.find()) return m.group().replaceAll("[.,!?]+$", "").toLowerCase(Locale.ROOT);
        }
        return search || emailField ? s.replaceAll("[.,\\s]+$", "") : s;
    }

    private static String email(Pattern p, String s) {
        Matcher m = p.matcher(s);
        StringBuffer b = new StringBuffer();
        while (m.find()) m.appendReplacement(b, Matcher.quoteReplacement(symbols(m.group(1)) + "@" + symbols(m.group(2))));
        return m.appendTail(b).toString();
    }

    private static String link(Pattern p, String s) {
        Matcher m = p.matcher(s);
        StringBuffer b = new StringBuffer();
        while (m.find()) m.appendReplacement(b, Matcher.quoteReplacement(symbols(m.group(1))));
        return m.appendTail(b).toString();
    }

    /** "github.com slash creator ghost slash sutra and check it" → "github.com/creatorghost/sutra and check it". */
    private static String paths(String s) {
        Matcher m = PATH.matcher(s);
        StringBuffer b = new StringBuffer();
        while (m.find()) m.appendReplacement(b, Matcher.quoteReplacement(path(m.group(1))));
        return m.appendTail(b).toString();
    }

    private static String path(String said) {
        String[] parts = said.split("(?i)\\s+slash\\s+", -1);
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < parts.length; i++) {
            String part = parts[i];
            if (i < parts.length - 1 && words(part) <= 4 && !DOMAIN_IN.matcher(part).find()) { // between two slashes: all of it
                out.append(slashed(part));
                continue;
            }
            // The last part: the words up to where the sentence goes on. Still long? Then it's a sentence, not
            // a name, and only its first word belongs to the link.
            String name = PATH_END.matcher(part).replaceFirst("");
            if (words(name) > 3) name = part.split("\\s+")[0];
            StringBuilder rest = new StringBuilder(part.substring(name.length()).replaceFirst("(?i)^\\s+stop\\b", ""));
            for (int k = i + 1; k < parts.length; k++) rest.append(" slash ").append(parts[k]);
            return out.append(slashed(name)).append(paths(rest.toString())).toString(); // there may be another link in it
        }
        return out.toString();
    }

    private static String slashed(String part) { return (part.startsWith("/") ? "" : "/") + symbols(part); }

    /** "index dot html" is one word. */
    private static int words(String s) { return s.replaceAll("(?i)\\s+(?:dot|dash|hyphen|underscore)\\s+", "-").trim().split("\\s+").length; }

    private static String symbols(String s) {
        return s.toLowerCase(Locale.ROOT).replaceAll("\\s+dot\\s+|\\s*\\.\\s*", ".").replaceAll("\\s+underscore\\s+", "_")
            .replaceAll("\\s+(?:dash|hyphen)\\s+", "-").replaceAll("\\s+slash\\s+", "/").replaceAll("\\s+", "");
    }

    private static String cased(String style, String words) {
        String[] w = words.trim().toLowerCase(Locale.ROOT).split("\\s+");
        if (style.equals("snake")) return String.join("_", w);
        if (style.equals("kebab")) return String.join("-", w);
        if (style.equals("constant")) return String.join("_", w).toUpperCase(Locale.ROOT);
        StringBuilder b = new StringBuilder();
        for (String x : w) b.append(b.length() == 0 && style.equals("camel") ? x : x.substring(0, 1).toUpperCase(Locale.ROOT) + x.substring(1));
        return b.toString();
    }
}
