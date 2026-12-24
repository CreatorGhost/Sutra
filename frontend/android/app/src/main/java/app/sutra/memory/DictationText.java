package app.sutra.memory;

import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** PURE text rules for voice typing. Tested in DictationTextTest. */
final class DictationText {
    private DictationText() {}

    // Not after "a", "the"… or before "of", so "a new line of shoes" stays put.
    private static final Pattern BREAK = Pattern.compile(
        "(?<!\\b(?:a|an|the|this|that|our|your|my|his|her|their|one|another|whole|brand|ek|ye|wo)\\s)\\s*\\bnew (line|paragraph)\\b(?!\\s+(?:of|for|in|is|was)\\b)[.,!?]?\\s*",
        Pattern.CASE_INSENSITIVE);
    private static final Pattern SENTENCE = Pattern.compile("(^|[.!?]\\s+|\\n(?:• )?)(\\p{Ll})(?!\\S*(?:[@/_`]|\\.\\S|\\p{Lu}))"); // not rahul@…, github.com, user_id

    /** Spoken "new line" / "new paragraph", then the user's snippets ({say, type} pairs). */
    static String clean(String raw, List<String[]> snippets) {
        Matcher m = BREAK.matcher(raw == null ? "" : raw.trim());
        StringBuffer sb = new StringBuffer();
        while (m.find()) {
            m.appendReplacement(sb, "line".equalsIgnoreCase(m.group(1)) ? "\n" : "\n\n");
        }
        // Hindi has no capitals, so Hinglish sentences arrive without them.
        m = SENTENCE.matcher(SpokenFormat.apply(m.appendTail(sb).toString()));
        sb = new StringBuffer();
        while (m.find()) m.appendReplacement(sb, m.group(1) + m.group(2).toUpperCase(java.util.Locale.ROOT));
        String text = m.appendTail(sb).toString();
        for (String[] s : snippets) {
            String say = s[0].trim();
            if (say.isEmpty()) continue;
            // The snippet was the whole dictation: drop the full stop the transcriber added.
            if (text.replaceAll("[.,!?।\\s]+$", "").equalsIgnoreCase(say)) return s[1];
            text = Pattern.compile("(?<![\\p{L}\\p{M}\\p{N}])" + Pattern.quote(say) + "(?![\\p{L}\\p{M}\\p{N}])",
                    Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE)
                .matcher(text).replaceAll(Matcher.quoteReplacement(s[1]));
        }
        return text;
    }

    /** What to insert after `before` (the text left of the cursor): adds the space people expect. */
    static String spaced(CharSequence before, String text) {
        if (before == null || before.length() == 0 || text.isEmpty()) return text;
        char last = before.charAt(before.length() - 1);
        char first = text.charAt(0);
        boolean glue = Character.isWhitespace(last) || "([{\"'“‘/@#".indexOf(last) >= 0
            || Character.isWhitespace(first) || ".,!?;:)]}।".indexOf(first) >= 0;
        return glue ? text : " " + text;
    }
}
