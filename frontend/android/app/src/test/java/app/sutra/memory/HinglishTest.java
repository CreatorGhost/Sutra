package app.sutra.memory;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class HinglishTest {
    private static void is(String dev, String roman) { assertEquals(roman, Hinglish.roman(dev)); }

    @Test public void everydaySentences() {
        is("अरे यार, मैं कल meeting में नहीं आ पाऊंगा, Please client को बता देना कि report Monday तक मिल जाएगी.",
            "are yaar, main kal meeting mein nahi aa paunga, Please client ko bata dena ki report Monday tak mil jayegi.");
        is("मैं छह बजे तक घर पहुंच जाऊँगा, खाना मत बनाना, हम बाहर से order कर लेंगे.",
            "main chhe baje tak ghar pahunch jaunga, khana mat banana, hum bahar se order kar lenge.");
        is("भाई मुझे समझ नहीं आ रहा कि यह bug क्यों आ रहा है?", "bhai mujhe samajh nahi aa raha ki ye bug kyun aa raha hai?");
        is("हाँ ठीक है, चलो शाम को मिलते हैं। तुम कहाँ हो? कितने लोग आएंगे?", "haan theek hai, chalo shaam ko milte hain. tum kahan ho? kitne log aayenge?");
        is("क्या हुआ? पैसे नहीं हैं, अच्छा रहने दो, ज़्यादा मत सोचो", "kya hua? paise nahi hain, accha rehne do, zyada mat socho");
        is("मैंने उसको फ़ोन किया था, लेकिन उसने उठाया नहीं, इसलिए तुमसे कुछ पूछ लूँ", "maine usko phone kiya tha, lekin usne uthaya nahi, isliye tumse kuch pooch loon");
    }

    @Test public void vowelPairs() {
        is("हुई गई नई कोई लिए दिए चाहिए जाइए गए हुए आओ जाओ", "hui gayi nayi koi liye diye chahiye jaiye gaye hue aao jao");
    }

    @Test public void leavesEnglishAlone() {
        is("Let's ship Friday, 5 PM.", "Let's ship Friday, 5 PM.");
        is("१५ minutes", "15 minutes");
        is("", "");
    }
}
