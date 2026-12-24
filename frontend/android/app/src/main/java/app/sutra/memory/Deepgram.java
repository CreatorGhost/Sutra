package app.sutra.memory;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.TimeUnit;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;
import org.json.JSONException;
import org.json.JSONObject;

/** Deepgram for voice typing: live over a WebSocket while the user talks ({@link Live}), so the text is
 *  ready about when they stop; and as one upload when that connection failed. */
final class Deepgram {
    static final int RATE = 16_000;
    static final String HINGLISH = "hinglish";

    /** A failure with a message fit to show. */
    static final class Failure extends Exception {
        Failure(String message) { super(message); }
    }

    private static final OkHttpClient HTTP = new OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS).readTimeout(45, TimeUnit.SECONDS).writeTimeout(45, TimeUnit.SECONDS)
        .pingInterval(5, TimeUnit.SECONDS).build(); // pings notice a dead live connection

    private Deepgram() {}

    private static HttpUrl.Builder url(String path) { return new HttpUrl.Builder().scheme("https").host("api.deepgram.com").addPathSegments("v1/" + path); }

    private static HttpUrl.Builder listen(String language, List<String> words) {
        // Nova-3's Hindi model follows Hinglish best (tested against "multi"): Hindi words come back in
        // Devanagari, English ones in Latin, and Hinglish.roman() turns the former into English letters.
        HttpUrl.Builder u = url("listen").addQueryParameter("model", "nova-3").addQueryParameter("smart_format", "true")
            .addQueryParameter("language", HINGLISH.equals(language) ? "hi" : language);
        for (String w : words) u.addQueryParameter("keyterm", w);
        return u;
    }

    /** One dictation, transcribed as it's spoken. Audio sent before it connects is queued. */
    static final class Live extends WebSocketListener {
        private final WebSocket socket;
        private final StringBuilder text = new StringBuilder();
        private boolean done, failed;

        Live(String key, String language, List<String> words) {
            HttpUrl u = listen(language, words).addQueryParameter("encoding", "linear16")
                .addQueryParameter("sample_rate", String.valueOf(RATE)).addQueryParameter("channels", "1")
                .addQueryParameter("endpointing", "false").build(); // no cutting at pauses: better punctuation
            socket = HTTP.newWebSocket(new Request.Builder().url(u).header("Authorization", "Token " + key).build(), this);
        }

        void send(byte[] pcm, int n) { if (!socket.send(ByteString.of(pcm, 0, n))) fail(); }

        /** Call when the audio is over. Blocks for the last words; null if the connection didn't hold. */
        synchronized String finish(long maxMs) {
            if (!socket.send("{\"type\":\"CloseStream\"}")) failed = true;
            long end = System.nanoTime() + maxMs * 1_000_000L;
            try {
                for (long left; !done && !failed && (left = (end - System.nanoTime()) / 1_000_000L) > 0; ) wait(left);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
            socket.cancel();
            return done ? text.toString().trim() : null;
        }

        void cancel() { socket.cancel(); }

        private synchronized void fail() { if (!done) failed = true; notifyAll(); }

        @Override public synchronized void onMessage(WebSocket s, String message) {
            try {
                JSONObject o = new JSONObject(message);
                String type = o.optString("type");
                if ("Results".equals(type) && o.optBoolean("is_final")) {
                    String t = o.getJSONObject("channel").getJSONArray("alternatives").getJSONObject(0).getString("transcript").trim();
                    if (!t.isEmpty()) text.append(text.length() > 0 ? " " : "").append(t);
                } else if ("Metadata".equals(type)) { // the last message: everything has been transcribed
                    done = true;
                    notifyAll();
                }
            } catch (JSONException e) { fail(); }
        }
        @Override public void onClosing(WebSocket s, int code, String reason) { s.close(1000, null); fail(); }
        @Override public void onFailure(WebSocket s, Throwable t, Response r) { fail(); }
    }

    /** The whole dictation in one upload: 16-bit mono PCM at RATE. Blocking. */
    static String transcribe(String key, byte[] pcm, String language, List<String> words) throws Failure {
        Request r = new Request.Builder().url(listen(language, words).build()).header("Authorization", "Token " + key)
            .post(RequestBody.create(wav(pcm), MediaType.get("audio/wav"))).build();
        String body;
        try {
            body = call(r);
        } catch (IOException first) {
            try { body = call(r); } // a dropped connection (Wi-Fi to mobile) often works the second time
            catch (IOException e) { throw new Failure("No connection"); }
        }
        try {
            return new JSONObject(body).getJSONObject("results").getJSONArray("channels").getJSONObject(0)
                .getJSONArray("alternatives").getJSONObject(0).getString("transcript").trim();
        } catch (JSONException e) {
            throw new Failure("Deepgram sent an unreadable answer");
        }
    }

    static void checkKey(String key) throws Failure {
        try { call(new Request.Builder().url(url("auth/token").build()).header("Authorization", "Token " + key).build()); }
        catch (IOException e) { throw new Failure("Couldn't reach Deepgram to check the key. Check your connection and try again."); }
        catch (IllegalArgumentException e) { throw new Failure("That doesn't look like a Deepgram key"); } // e.g. a pasted emoji
    }

    private static String call(Request r) throws IOException, Failure {
        try (Response a = HTTP.newCall(r).execute()) {
            int code = a.code();
            if (code == 401 || code == 403) throw new Failure("Deepgram didn't accept the key");
            if (code == 402) throw new Failure("Your Deepgram account is out of credit");
            if (code == 429 || code >= 500) throw new Failure("Deepgram is busy");
            if (code != 200) throw new Failure("Deepgram couldn't transcribe this (" + code + ")");
            return a.body().string();
        }
    }

    static byte[] wav(byte[] pcm) {
        return ByteBuffer.allocate(44 + pcm.length).order(ByteOrder.LITTLE_ENDIAN)
            .put("RIFF".getBytes(StandardCharsets.US_ASCII)).putInt(36 + pcm.length).put("WAVEfmt ".getBytes(StandardCharsets.US_ASCII))
            .putInt(16).putShort((short) 1).putShort((short) 1).putInt(RATE).putInt(RATE * 2).putShort((short) 2).putShort((short) 16)
            .put("data".getBytes(StandardCharsets.US_ASCII)).putInt(pcm.length).put(pcm).array();
    }
}
