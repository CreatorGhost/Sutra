package app.sutra.memory;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class VoiceBandsTest {
    private static float[] tone(double hz, double loud) {
        byte[] pcm = new byte[6400];
        for (int i = 0; i < pcm.length / 2; i++) {
            short v = (short) (loud * 32767 * Math.sin(2 * Math.PI * hz * i / 16000));
            pcm[2 * i] = (byte) v;
            pcm[2 * i + 1] = (byte) (v >> 8);
        }
        return new VoiceBands(16000).levels(pcm, pcm.length);
    }
    private static int tallest(float[] l) { int b = 0; for (int i = 1; i < l.length; i++) if (l[i] > l[b]) b = i; return b; }

    @Test public void followsPitchAndLoudness() {
        assertTrue(tallest(tone(140, 0.05)) <= 1);
        assertTrue(tallest(tone(4500, 0.03)) >= 6);
        assertTrue(tone(400, 0.1)[2] > tone(400, 0.01)[2] + 0.3);
        for (float f : tone(400, 0)) assertEquals(0f, f, 0f);
    }
}
