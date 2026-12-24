package app.sutra.memory;

import static org.junit.Assert.assertEquals;

import java.util.Collections;
import org.junit.Test;

public class SpokenFormatTest {
    private static void is(String said, String typed) { assertEquals(typed, DictationText.clean(said, Collections.emptyList())); }

    @Test public void emails() {
        is("My email is rahul dot sharma at Gmail dot com.", "My email is rahul.sharma@gmail.com.");
        is("mera email hai rahul at the rate Gmail dot com, us par bhej dena.", "Mera email hai rahul@gmail.com, us par bhej dena.");
        is("Email Rahul@therateGmail.com.", "Email rahul@gmail.com.");
        is("write to priya underscore k 23 at yahoo dot co dot in", "Write to priya_k23@yahoo.co.in");
        is("Meet me at the office at 6.", "Meet me at the office at 6.");
    }

    @Test public void links() {
        is("Open GitHub dot com slash sutra slash docs.", "Open github.com/sutra/docs.");
        is("Look at example dot com", "Look at example.com");
        is("github dot com", "github.com");
        is("Version 2 dot 1 is out. Connect the dot in the middle.", "Version 2.1 is out. Connect the dot in the middle.");
    }

    @Test public void linksWithSeveralWords() {
        is("The link is GitHub dot com slash creator ghost.", "The link is github.com/creatorghost.");
        is("Open GitHub dot com slash creator ghost slash sutra and check it.", "Open github.com/creatorghost/sutra and check it.");
        is("ye dekho GitHub dot com slash creator ghost slash sutra abhi.", "Ye dekho github.com/creatorghost/sutra abhi.");
        is("Go to example dot com slash terms of service slash India please.", "Go to example.com/termsofservice/india please.");
        is("Read docs dot Python dot org slash getting started slash index dot HTML.", "Read docs.python.org/gettingstarted/index.html.");
        is("github dot com slash creator dash ghost, thanks", "github.com/creator-ghost, thanks");
        is(Hinglish.roman("Open GitHub dot com slash creator ghost slash सूत्र and check it."), "Open github.com/creatorghost/sutra and check it.");
        // Deepgram's English mode does part of it.
        is("Open github.com slash creatorghost/sutra and check it.", "Open github.com/creatorghost/sutra and check it.");
        // Where the link ends.
        is("github dot com slash sutra stop my new project", "github.com/sutra my new project");
        is("github dot com slash sutra our new project lives there", "github.com/sutra our new project lives there");
        is("Use github dot com slash one and gitlab dot com slash two words", "Use github.com/one and gitlab.com/twowords");
        is("Yes slash no is fine. See example dot com. Slash is a word.", "Yes slash no is fine. See example.com. Slash is a word.");
    }

    @Test public void code() {
        is("Rename it to Camel Case user profile id.", "Rename it to userProfileId.");
        is("Snake Case Max retry count.", "max_retry_count.");
        is("add snake case user id in the config", "Add user_id in the config");
        is("use constant case api key stop everywhere", "Use API_KEY everywhere");
        is("Run back tick NPM run build back tick in the terminal.", "Run `npm run build` in the terminal.");
        is("In any case user names matter.", "In any case user names matter.");
    }

    @Test public void writing() {
        is("Send hashtag launch update, bullet point fix login. Bullet point ship build,", "Send #launch update\n• Fix login\n• Ship build,");
        is("He said quote see you soon unquote and left.", "He said “see you soon” and left.");
        is("Call me open bracket after 6 close bracket", "Call me (after 6)");
    }

    @Test public void fitsTheField() {
        assertEquals("Best biryani near me", SpokenFormat.fit("Best biryani near me.", true, false));
        assertEquals("rahul@gmail.com", SpokenFormat.fit("My email is Rahul@gmail.com.", false, true));
        assertEquals("See you.", SpokenFormat.fit("See you.", false, false));
    }
}
