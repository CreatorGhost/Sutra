package app.sutra.memory;

import android.annotation.SuppressLint;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.SystemClock;
import android.util.Log;
import java.io.ByteArrayOutputStream;

/** One dictation: mic → Deepgram as it's spoken, kept in memory in case that connection fails. Audio is
 *  never written to storage. */
final class Take extends Thread {
    static final int MAX_MS = 5 * 60_000;
    private static final String TAG = "SutraDictation";
    /** Keeps listening for about 200 ms after ✓ or letting go: people tap on their last syllable. */
    private static final int TAIL = 6;

    private final DictationStore store;
    private final String key, language;
    private final Deepgram.Live live;
    private final ByteArrayOutputStream pcm = new ByteArrayOutputStream();
    private final AudioRecord mic;
    private volatile boolean stop, cancelled;
    private byte[] audio;
    /** The latest VoiceBands levels, for the waveform. */
    volatile float[] levels = new float[VoiceBands.BANDS];

    /** Starts listening. Throws when the mic can't be had: another app or a call has it. The caller has
     *  checked for the key and the mic permission. */
    @SuppressLint("MissingPermission")
    Take(DictationStore store) {
        super("dictation");
        this.store = store;
        key = store.apiKey();
        language = store.language();
        live = new Deepgram.Live(key, language, store.words());
        int min = AudioRecord.getMinBufferSize(Deepgram.RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        AudioRecord m = null;
        try {
            m = new AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, Deepgram.RATE, AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT, Math.max(min, Deepgram.RATE)); // half a second, so a busy phone drops nothing
            m.startRecording();
            if (m.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) throw new IllegalStateException("not recording");
        } catch (RuntimeException e) {
            if (m != null) m.release();
            live.cancel();
            throw e;
        }
        mic = m;
        start();
    }

    @Override public void run() {
        byte[] buf = new byte[1024]; // 32 ms: quick enough for the waveform, and fine for Deepgram
        VoiceBands voice = new VoiceBands(Deepgram.RATE);
        float loudest = 0;
        for (int n, tail = TAIL; !cancelled && !(stop && tail-- <= 0) && (n = mic.read(buf, 0, buf.length)) > 0; ) {
            pcm.write(buf, 0, n);
            live.send(buf, n);
            levels = voice.levels(buf, n);
            for (float l : levels) loudest = Math.max(loudest, l);
        }
        mic.release();
        // For "it didn't hear me": says whether the mic gave us sound. Never the words.
        Log.i(TAG, "recorded " + pcm.size() / (Deepgram.RATE / 500) + " ms, loudest " + Math.round(loudest * 100) + "%");
    }

    /** Stops listening and returns the text, ready to type ("" when nothing was said). Blocking: not on the
     *  main thread. After a Failure, call it again to retry with the same audio. */
    String text() throws Deepgram.Failure, InterruptedException {
        long from = SystemClock.uptimeMillis();
        String t = null;
        if (audio == null) {
            stop = true;
            join();
            audio = pcm.toByteArray();
            if (audio.length < Deepgram.RATE / 2) { live.cancel(); return ""; } // under a quarter second: a slip
            t = live.finish(6000);
        }
        boolean streamed = t != null;
        if (!streamed) t = Deepgram.transcribe(key, audio, language, store.words());
        Log.i(TAG, (streamed ? "streamed" : "uploaded") + ", ready in " + (SystemClock.uptimeMillis() - from) + " ms");
        return DictationText.clean(Deepgram.HINGLISH.equals(language) ? Hinglish.roman(t) : t, store.snippets());
    }

    void cancel() { cancelled = true; stop = true; live.cancel(); }
}
