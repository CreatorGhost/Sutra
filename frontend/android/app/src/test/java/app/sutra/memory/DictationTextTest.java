package app.sutra.memory;

import static org.junit.Assert.assertEquals;

import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import org.junit.Test;

public class DictationTextTest {
    private static final List<String[]> NONE = Collections.emptyList();

    @Test public void spokenBreaks() {
        assertEquals("See you at 6.\nAlso, call Mom.", DictationText.clean("See you at 6. New line. Also, call Mom.", NONE));
        assertEquals("Hi,\n\nThanks", DictationText.clean("Hi, new paragraph, Thanks", NONE));
        assertEquals("Be there at 6\nAlso call Mom", DictationText.clean("Be there at 6 new line also call Mom", NONE));
        assertEquals("We launched a new line of shoes.", DictationText.clean("We launched a new line of shoes.", NONE));
        assertEquals("", DictationText.clean(null, NONE));
    }

    @Test public void snippets() {
        List<String[]> s = Arrays.asList(new String[] {"my email", "a$b@x.in"}, new String[] {"घर", "Home"});
        assertEquals("a$b@x.in", DictationText.clean("My email.", s));
        assertEquals("Write to a$b@x.in, please.", DictationText.clean("Write to my email, please.", s));
        assertEquals("My emails", DictationText.clean("my emails", s));
        assertEquals("घरेलू काम", DictationText.clean("घरेलू काम", s));
    }

    @Test public void spacing() {
        assertEquals(" see you", DictationText.spaced("Yes!", "see you"));
        assertEquals("see you", DictationText.spaced("Yes! ", "see you"));
        assertEquals("see you", DictationText.spaced("", "see you"));
        assertEquals("see you", DictationText.spaced("(", "see you"));
        assertEquals(", ok", DictationText.spaced("Yes", ", ok"));
    }
}
