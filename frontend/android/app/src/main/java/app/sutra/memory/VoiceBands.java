package app.sutra.memory;

/** PURE: how loud the voice is in each pitch band, low to high, 0–1. Drives the waveform: each pitch
 *  moves its own bars, and speaking up makes them all taller. */
final class VoiceBands {
    static final int BANDS = 8;
    private static final double LOW = 140, HIGH = 5200;
    // Loudness range shown, in dB below full scale. Phone mics differ: raise QUIET if silence flickers.
    private static final double QUIET = -58, LOUD = -10, TILT = 2.5; // speech has less energy the higher it goes

    private final double[] b0 = new double[BANDS], a1 = new double[BANDS], a2 = new double[BANDS];
    private final double[] z1 = new double[BANDS], z2 = new double[BANDS];

    VoiceBands(int rate) {
        for (int i = 0; i < BANDS; i++) { // band-pass filters (RBJ), evenly spaced by ear
            double w = 2 * Math.PI * LOW * Math.pow(HIGH / LOW, i / (double) (BANDS - 1)) / rate, alpha = Math.sin(w) / 6; // narrow enough that bars differ
            b0[i] = alpha / (1 + alpha);
            a1[i] = -2 * Math.cos(w) / (1 + alpha);
            a2[i] = (1 - alpha) / (1 + alpha);
        }
    }

    /** `n` bytes of 16-bit mono PCM. */
    float[] levels(byte[] pcm, int n) {
        float[] out = new float[BANDS];
        for (int i = 0; i < BANDS; i++) {
            double sum = 0;
            for (int k = 0; k + 1 < n; k += 2) {
                double x = (short) ((pcm[k] & 0xff) | (pcm[k + 1] << 8)) / 32768.0, y = b0[i] * x + z1[i];
                z1[i] = z2[i] - a1[i] * y;
                z2[i] = -b0[i] * x - a2[i] * y;
                sum += y * y;
            }
            double db = 10 * Math.log10(sum / Math.max(1, n / 2) + 1e-12) + TILT * i;
            out[i] = (float) Math.pow(Math.max(0, Math.min(1, (db - QUIET) / (LOUD - QUIET))), 1.7); // more contrast
        }
        return out;
    }
}
