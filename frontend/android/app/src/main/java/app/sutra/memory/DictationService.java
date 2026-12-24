package app.sutra.memory;

import android.Manifest;
import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.InputMethod;
import android.annotation.SuppressLint;
import android.content.BroadcastReceiver;
import android.content.ClipData;
import android.content.ClipDescription;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.content.res.Configuration;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.drawable.GradientDrawable;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PersistableBundle;
import android.os.SystemClock;
import android.text.InputType;
import android.util.Log;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.SurroundingText;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import androidx.annotation.RequiresApi;
import androidx.core.content.ContextCompat;
import java.io.ByteArrayOutputStream;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Voice typing in any app. While a text field and the keyboard are open, a mic bubble floats at the screen
 * edge: tap it to talk (✕ cancels, ✓ types it), or hold it and let go when done. Deepgram
 * transcribes while you talk, and the words go in at the cursor. Drag the bubble to move it, or onto "Snooze" to hide it for 10 minutes.
 *
 * An accessibility service because that is the only way Android lets an app do this: it can see that a text
 * field has focus, draw over other apps without a second permission, use the mic there, and insert text.
 */
public class DictationService extends AccessibilityService implements SharedPreferences.OnSharedPreferenceChangeListener {
    /** The running service, if the user has turned it on. Main thread. */
    static DictationService instance;
    /** Set when Sutra sends the user to Accessibility settings, to bring them back once it's on. */
    static boolean returnToApp;
    static final String EXTRA_OPEN = "sutra.open";

    private static final String TAG = "SutraDictation";
    private static final int MAX_MS = 5 * 60_000;
    private static final int WARN_MS = 4 * 60_000;
    private static final int HOLD_MS = 300;
    private static final int DARK = 0xF2202024, PAPER = 0xFFFFFFFF, INK = 0xFF111113, MINT = 0xFFB4E5CC, CORAL = 0xFFF0623F;

    private enum State { IDLE, RECORDING, WORKING, ERROR, NOTICE }

    private final Handler ui = new Handler(Looper.getMainLooper());
    private final ExecutorService net = Executors.newCachedThreadPool();
    private DictationStore store;
    private WindowManager wm;
    private WindowManager.LayoutParams at;
    private LinearLayout bar;
    private ImageView cancel, retry, done, bubble;
    private Wave wave;
    private TextView label, snoozeTarget;
    private boolean attached;

    private State state = State.IDLE;
    private boolean holding;
    private Take take;
    private long startedAt;
    private boolean warned;
    /** Audio not transcribed yet, kept in memory for Retry. */
    private volatile byte[] audio;
    /** Goes up on every start and cancel, so a late answer to an abandoned dictation is dropped. */
    private int job;
    private String targetPackage;

    // ---- lifecycle ----

    @Override
    protected void onServiceConnected() {
        store = new DictationStore(this);
        wm = (WindowManager) getSystemService(WINDOW_SERVICE);
        build();
        store.prefs.registerOnSharedPreferenceChangeListener(this);
        ContextCompat.registerReceiver(this, screenOff, new IntentFilter(Intent.ACTION_SCREEN_OFF), ContextCompat.RECEIVER_NOT_EXPORTED);
        instance = this;
        if (returnToApp) {
            returnToApp = false;
            openSutra(null);
        }
        check();
    }

    @Override
    public boolean onUnbind(Intent intent) {
        instance = null;
        job++;
        if (take != null) take.cancel();
        ui.removeCallbacksAndMessages(null);
        detach();
        if (store != null) {
            store.prefs.unregisterOnSharedPreferenceChangeListener(this);
            unregisterReceiver(screenOff);
        }
        net.shutdown();
        return super.onUnbind(intent);
    }

    @Override public void onInterrupt() {}

    private final BroadcastReceiver screenOff = new BroadcastReceiver() {
        @Override public void onReceive(Context c, Intent i) { if (state == State.RECORDING) finish(); }
    };

    @Override
    public void onSharedPreferenceChanged(SharedPreferences p, String key) {
        if ("size".equals(key) && state == State.IDLE) { detach(); build(); }
        check();
        if (store.snoozed()) ui.postDelayed(checkNow, DictationStore.SNOOZE_MS + 500);
    }

    @Override
    public void onConfigurationChanged(Configuration c) {
        super.onConfigurationChanged(c);
        if (attached) { place(); wm.updateViewLayout(bar, at); }
    }

    // ---- when to show the bubble ----

    private boolean checkQueued;
    private final Runnable checkNow = this::check;

    @Override
    public void onAccessibilityEvent(AccessibilityEvent e) {
        if (Build.VERSION.SDK_INT < 33 && e.getEventType() == AccessibilityEvent.TYPE_VIEW_FOCUSED) lastFocused = e.getSource();
        checkSoon();
    }

    /** Android 13+: told when a field starts or stops taking text, like a keyboard is. */
    @RequiresApi(33)
    @Override
    public InputMethod onCreateInputMethod() {
        return new InputMethod(this) {
            @Override public void onStartInput(EditorInfo field, boolean restarting) { checkSoon(); }
            @Override public void onFinishInput() { checkSoon(); }
        };
    }

    private void checkSoon() {
        if (checkQueued) return;
        checkQueued = true;
        ui.postDelayed(() -> { checkQueued = false; check(); }, 120);
    }

    private void check() {
        // A dictation in progress keeps its controls; a drag in progress keeps its position.
        if (instance == null || state != State.IDLE || snoozeTarget != null) return;
        boolean show = store.enabled() && !store.snoozed() && keyboard() != null && openField() != null;
        if (show) render(); else detach();
    }

    /** Where the on-screen keyboard is, or null when it's closed. */
    private Rect keyboard() {
        for (AccessibilityWindowInfo w : getWindows()) {
            if (w.getType() != AccessibilityWindowInfo.TYPE_INPUT_METHOD) continue;
            Rect r = new Rect();
            w.getBoundsInScreen(r);
            if (r.height() > dp(60)) return r;
        }
        return null;
    }

    /** The app whose text field is taking input now, or null when there is none we may type in. */
    private String openField() {
        if (Build.VERSION.SDK_INT >= 33) {
            InputMethod im = getInputMethod();
            EditorInfo f = im == null || !im.getCurrentInputStarted() ? null : im.getCurrentInputEditorInfo();
            if (f == null || f.inputType == InputType.TYPE_NULL || !typable(f.inputType)) return null;
            int action = f.imeOptions & EditorInfo.IME_MASK_ACTION;
            noteKind(f.inputType, action == EditorInfo.IME_ACTION_SEARCH || action == EditorInfo.IME_ACTION_GO);
            return f.packageName;
        }
        AccessibilityNodeInfo n = focusedNode();
        if (n == null || !n.isEditable() || n.isPassword() || !typable(n.getInputType()) || n.getPackageName() == null) return null;
        noteKind(n.getInputType(), false);
        return n.getPackageName().toString();
    }

    private boolean searchField, emailField;

    private void noteKind(int inputType, boolean search) {
        int v = (inputType & InputType.TYPE_MASK_CLASS) == InputType.TYPE_CLASS_TEXT ? inputType & InputType.TYPE_MASK_VARIATION : 0;
        searchField = search || v == InputType.TYPE_TEXT_VARIATION_URI;
        emailField = v == InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS || v == InputType.TYPE_TEXT_VARIATION_WEB_EMAIL_ADDRESS;
    }

    private AccessibilityNodeInfo lastFocused;

    private AccessibilityNodeInfo focusedNode() {
        AccessibilityNodeInfo n = findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
        if (n != null && n.isEditable()) return n;
        // Browsers don't answer findFocus() for fields on a page; their focus event names the field.
        return lastFocused != null && lastFocused.refresh() && lastFocused.isFocused() ? lastFocused : n;
    }

    /** Never passwords, and not number, phone or date fields. */
    private static boolean typable(int inputType) {
        int kind = inputType & InputType.TYPE_MASK_CLASS, variation = inputType & InputType.TYPE_MASK_VARIATION;
        if (kind == InputType.TYPE_CLASS_NUMBER || kind == InputType.TYPE_CLASS_PHONE || kind == InputType.TYPE_CLASS_DATETIME) return false;
        return kind != InputType.TYPE_CLASS_TEXT || (variation != InputType.TYPE_TEXT_VARIATION_PASSWORD
            && variation != InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD && variation != InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD);
    }

    // ---- dictating ----

    private void start(boolean hold) {
        if (state != State.IDLE) return;
        if (store.apiKey() == null || ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            openSutra("dictation"); // the setup screen says what's missing
            return;
        }
        targetPackage = openField();
        try {
            take = new Take(new Deepgram.Live(store.apiKey(), store.language(), store.words()));
        } catch (RuntimeException e) { // another app or a call has the mic, or it was just revoked
            Log.w(TAG, "couldn't start recording", e);
            notice("The microphone isn't available");
            return;
        }
        take.start();
        job++;
        audio = null;
        holding = hold;
        warned = false;
        startedAt = System.currentTimeMillis();
        buzz();
        go(State.RECORDING);
        wave.listenTo(take);
        ui.post(meter);
    }

    private final Runnable meter = new Runnable() {
        @Override public void run() {
            if (state != State.RECORDING || take == null) return;
            long ms = System.currentTimeMillis() - startedAt;
            if (ms >= MAX_MS) { finish(); return; }
            if (ms >= WARN_MS && !warned) { warned = true; buzz(); }
            ui.postDelayed(this, 500);
        }
    };

    private void finish() {
        if (state != State.RECORDING) return;
        final Take t = take;
        take = null;
        holding = false;
        transcribe(() -> {
            t.end();
            audio = t.pcm.toByteArray();
            if (audio.length < Deepgram.RATE / 2) { t.live.cancel(); return ""; } // under a quarter second: a slip
            return t.live.finish(6000);
        });
    }

    /** `live` answers with the text, or null when the whole recording has to be uploaded instead. */
    private void transcribe(Callable<String> live) {
        final int mine = ++job;
        final String key = store.apiKey(), language = store.language();
        go(State.WORKING);
        net.execute(() -> {
            String text = null, error = null;
            long from = SystemClock.uptimeMillis();
            boolean streamed = false;
            try {
                text = live.call();
                streamed = text != null;
                if (text == null) text = Deepgram.transcribe(key == null ? "" : key, audio, language, store.words());
            } catch (Deepgram.Failure e) {
                error = e.getMessage();
            } catch (Exception e) {
                Log.w(TAG, "transcribe", e);
                error = "Something went wrong";
            }
            Log.i(TAG, (streamed ? "streamed" : "uploaded") + ", ready in " + (SystemClock.uptimeMillis() - from) + " ms" + (error == null ? "" : ": " + error));
            final String t = text, err = error;
            final CharSequence before = err == null && Build.VERSION.SDK_INT >= 33 ? beforeCursor() : null;
            ui.post(() -> {
                if (mine != job || instance == null) return;
                if (err != null) { label.setText(err); go(State.ERROR); return; }
                audio = null;
                deliver(DictationText.clean(Deepgram.HINGLISH.equals(language) ? Hinglish.roman(t) : t, store.snippets()), before);
            });
        });
    }

    /** One recording: mic → Deepgram as it's spoken, and kept in memory in case that connection fails.
     *  Audio is never written to storage. */
    private static final class Take extends Thread {
        final Deepgram.Live live;
        final ByteArrayOutputStream pcm = new ByteArrayOutputStream();
        private final AudioRecord mic;
        /** Keeps listening for about 200 ms after ✓ or letting go: people tap on their last syllable. */
        private static final int TAIL = 6;
        private volatile boolean stop, cancelled;
        /** The latest VoiceBands levels, for the waveform. */
        volatile float[] levels = new float[VoiceBands.BANDS];

        @SuppressLint("MissingPermission") // checked in start()
        Take(Deepgram.Live live) {
            super("dictation");
            this.live = live;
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

        /** Stops the mic and waits for the last of the audio. Not on the main thread. */
        void end() throws InterruptedException { stop = true; join(); }
        void cancel() { cancelled = true; stop = true; live.cancel(); }
    }

    private void cancel() {
        job++;
        if (take != null) { take.cancel(); take = null; }
        audio = null;
        holding = false;
        go(State.IDLE);
    }

    // ---- typing the words ----

    /** The character before the cursor, for spacing. Not on the main thread: when the field is Sutra's own,
     *  that thread is the one that answers, and asking from it stalls for two seconds. */
    @RequiresApi(33)
    private CharSequence beforeCursor() {
        InputMethod im = getInputMethod();
        InputMethod.AccessibilityInputConnection c = im == null ? null : im.getCurrentInputConnection();
        SurroundingText s = c == null ? null : c.getSurroundingText(1, 0, 0);
        return s == null || s.getSelectionStart() <= 0 ? null : s.getText().subSequence(0, Math.min(s.getSelectionStart(), s.getText().length()));
    }

    private void deliver(String text, CharSequence before) {
        if (text.isEmpty()) { notice("Didn't hear anything"); return; }
        try { store.addHistory(text); } catch (RuntimeException e) { Log.w(TAG, "history not saved"); }
        // Only into the app it was dictated for: switching apps meanwhile must not send words elsewhere.
        if (targetPackage != null && targetPackage.equals(openField()) && insert(SpokenFormat.fit(text, searchField, emailField), before)) { go(State.IDLE); return; }
        ClipData clip = ClipData.newPlainText("Sutra", text);
        if (Build.VERSION.SDK_INT >= 33) {
            PersistableBundle x = new PersistableBundle();
            x.putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true);
            clip.getDescription().setExtras(x);
        }
        ((ClipboardManager) getSystemService(CLIPBOARD_SERVICE)).setPrimaryClip(clip);
        notice("Copied. Paste it where you want it");
    }

    private boolean insert(String text, CharSequence beforeCursor) {
        if (Build.VERSION.SDK_INT >= 33) {
            // The same channel a keyboard uses, so it works in chats, browsers and Compose alike.
            InputMethod im = getInputMethod();
            InputMethod.AccessibilityInputConnection c = im == null ? null : im.getCurrentInputConnection();
            if (c == null) return false;
            c.commitText(DictationText.spaced(beforeCursor, text), 1, null);
            return true;
        }
        // Older Android: rewrite the field with the words at the cursor.
        AccessibilityNodeInfo field = focusedNode();
        if (field == null) return false;
        CharSequence now = field.isShowingHintText() || field.getText() == null ? "" : field.getText();
        int a = field.getTextSelectionStart(), b = field.getTextSelectionEnd();
        if (a < 0 || b < 0 || Math.max(a, b) > now.length()) a = b = now.length();
        CharSequence before = now.subSequence(0, Math.min(a, b));
        String put = DictationText.spaced(before, text);
        Bundle args = new Bundle();
        args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, before + put + now.subSequence(Math.max(a, b), now.length()));
        if (!field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) return false;
        Bundle caret = new Bundle();
        caret.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, before.length() + put.length());
        caret.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, before.length() + put.length());
        field.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, caret);
        return true;
    }

    private void openSutra(String section) {
        Intent i = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        if (section != null) i.putExtra(EXTRA_OPEN, section);
        startActivity(i);
    }

    // ---- the bubble ----

    private void go(State s) {
        state = s;
        if (s == State.IDLE) check(); else render();
    }

    private void notice(String text) {
        label.setText(text);
        go(State.NOTICE);
        ui.postDelayed(() -> { if (state == State.NOTICE) go(State.IDLE); }, 3000);
    }

    private void render() {
        boolean rec = state == State.RECORDING, free = rec && !holding;
        show(cancel, free || state == State.WORKING || state == State.ERROR);
        show(wave, rec || state == State.WORKING);
        show(label, state == State.ERROR || state == State.NOTICE);
        show(retry, state == State.ERROR && audio != null);
        show(done, free);
        show(bubble, state == State.IDLE || (rec && holding));
        bubble.setBackground(round(rec ? CORAL : DARK));
        wave.setWorking(state == State.WORKING);
        // On the left edge the held bubble must stay under the finger, with the wave to its right.
        bar.setLayoutDirection(holding && !store.onRight() ? View.LAYOUT_DIRECTION_RTL : View.LAYOUT_DIRECTION_LTR);
        place();
        if (attached) wm.updateViewLayout(bar, at);
        else { wm.addView(bar, at); attached = true; }
    }

    private static void show(View v, boolean on) { v.setVisibility(on ? View.VISIBLE : View.GONE); }

    private void detach() {
        if (snoozeTarget != null) { wm.removeView(snoozeTarget); snoozeTarget = null; }
        if (attached) { wm.removeView(bar); attached = false; }
    }

    private int screenW() { return getResources().getDisplayMetrics().widthPixels; }
    private int screenH() { return getResources().getDisplayMetrics().heightPixels; }

    private void place() {
        at.gravity = Gravity.TOP | (store.onRight() ? Gravity.RIGHT : Gravity.LEFT);
        at.x = dp(2);
        int y = (int) (store.y() * screenH());
        Rect kb = keyboard();
        int floor = (kb != null && kb.top > screenH() / 4 ? kb.top : screenH()) - dp(72);
        at.y = Math.max(dp(32), Math.min(y, floor));
    }

    @SuppressLint("RtlHardcoded")
    private void build() {
        bar = new LinearLayout(this);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        int pad = dp(8); // room for the shadows
        bar.setPadding(pad, pad, pad, pad);
        cancel = button(R.drawable.ic_dictation_close, DARK, PAPER, "Cancel dictation", v -> cancel());
        wave = new Wave(this);
        wave.setBackground(round(PAPER));
        wave.setContentDescription("Listening");
        add(wave, 76, 40);
        label = new TextView(this);
        label.setTextColor(INK);
        label.setTextSize(14);
        label.setMaxWidth(dp(220));
        label.setGravity(Gravity.CENTER_VERTICAL);
        label.setPadding(dp(14), dp(8), dp(14), dp(8));
        label.setBackground(round(PAPER));
        label.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        add(label, 0, 0);
        retry = button(R.drawable.ic_dictation_retry, MINT, INK, "Try again", v -> { if (audio != null) transcribe(() -> null); });
        done = button(R.drawable.ic_dictation_check, MINT, INK, "Done, type it", v -> finish());
        bubble = button(R.drawable.ic_dictation_mic, DARK, PAPER, "Speak to type. Hold to talk, drag to move", v -> start(false));

        at = new WindowManager.LayoutParams(WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN, PixelFormat.TRANSLUCENT);
        at.setTitle("Sutra voice typing");
    }

    private ImageView button(int icon, int fill, int tint, String says, View.OnClickListener onClick) {
        ImageView b = new ImageView(this);
        b.setImageResource(icon);
        b.setImageTintList(ColorStateList.valueOf(tint));
        b.setBackground(round(fill));
        int p = dp(12 * store.size());
        b.setPadding(p, p, p, p);
        b.setContentDescription(says);
        b.setOnClickListener(onClick);
        add(b, 48, 48);
        return b;
    }

    /** 0 = as big as its content (text stays readable whatever the bubble size). */
    @SuppressLint("ClickableViewAccessibility") // taps still go through performClick
    private void add(View v, int w, int h) {
        float s = store.size();
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(w == 0 ? -2 : dp(w * s), h == 0 ? -2 : dp(h * s));
        p.leftMargin = p.rightMargin = dp(4);
        v.setOnTouchListener(touch);
        v.setElevation(dp(3));
        bar.addView(v, p);
    }

    private GradientDrawable round(int color) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(color);
        d.setCornerRadius(dp(100));
        if (color == DARK) d.setStroke(dp(1), 0x40FFFFFF); // visible on dark apps too
        return d;
    }

    private int dp(float v) { return Math.round(v * getResources().getDisplayMetrics().density); }
    private void buzz() { bar.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS); }

    /** Tap, hold and drag, on every part of the bar. */
    private final View.OnTouchListener touch = new View.OnTouchListener() {
        private float downX, downY;
        private int fromX, fromY;
        private boolean dragging;
        private boolean held;
        private final Runnable hold = () -> { held = true; start(true); };

        @SuppressLint("ClickableViewAccessibility")
        @Override
        public boolean onTouch(View v, MotionEvent e) {
            float dx = e.getRawX() - downX, dy = e.getRawY() - downY;
            switch (e.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    downX = e.getRawX();
                    downY = e.getRawY();
                    fromX = at.x;
                    fromY = at.y;
                    dragging = held = false;
                    v.setAlpha(0.8f);
                    if (v == bubble && state == State.IDLE) ui.postDelayed(hold, HOLD_MS);
                    return true;
                case MotionEvent.ACTION_MOVE:
                    if (held) return true; // talking: a finger drifts
                    if (!dragging && Math.hypot(dx, dy) > ViewConfiguration.get(DictationService.this).getScaledTouchSlop()) {
                        dragging = true;
                        ui.removeCallbacks(hold);
                        if (state == State.IDLE) showSnoozeTarget();
                    }
                    if (dragging && attached) {
                        at.x = fromX + (int) (store.onRight() ? -dx : dx);
                        at.y = fromY + (int) dy;
                        wm.updateViewLayout(bar, at);
                    }
                    return true;
                case MotionEvent.ACTION_UP:
                case MotionEvent.ACTION_CANCEL:
                    v.setAlpha(1f);
                    ui.removeCallbacks(hold);
                    if (held) { if (holding) finish(); }
                    else if (dragging) drop(e.getRawX(), e.getRawY());
                    else if (e.getActionMasked() == MotionEvent.ACTION_UP) v.performClick();
                    return true;
                default:
                    return false;
            }
        }
    };

    private void drop(float x, float y) {
        boolean snooze = snoozeTarget != null && Math.abs(x - screenW() / 2f) < dp(90) && Math.abs(y - snoozeY()) < dp(56);
        if (snoozeTarget != null) { wm.removeView(snoozeTarget); snoozeTarget = null; }
        if (snooze) {
            buzz();
            store.snooze(true); // the preference listener hides the bubble
            return;
        }
        store.place(x > screenW() / 2f, Math.max(0f, Math.min(1f, at.y / (float) screenH())));
        if (attached) { place(); wm.updateViewLayout(bar, at); }
        check(); // the keyboard may have closed during the drag
    }

    private int snoozeY() {
        Rect kb = keyboard();
        return (kb != null && kb.top > screenH() / 4 ? kb.top : screenH()) - dp(48);
    }

    private void showSnoozeTarget() {
        snoozeTarget = new TextView(this);
        snoozeTarget.setText("Drop here to hide for 10 min");
        snoozeTarget.setTextColor(PAPER);
        snoozeTarget.setTextSize(13);
        snoozeTarget.setPadding(dp(16), dp(10), dp(16), dp(10));
        snoozeTarget.setBackground(round(DARK));
        WindowManager.LayoutParams p = new WindowManager.LayoutParams(-2, -2, WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT);
        p.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
        p.y = snoozeY() - dp(20);
        wm.addView(snoozeTarget, p);
    }

    /** The waveform. While recording, each pair of bars follows one pitch band of the voice, as tall as that
     *  band is loud. Drawn every frame, easing towards what the mic last heard, so it
     *  flows instead of jumping. While transcribing, a slow ripple. */
    private static final class Wave extends View {
        private static final int BARS = VoiceBands.BANDS * 2 - 1;
        /** Pitch band per bar, from the middle out: mixed, so neighbours differ as in a real waveform. */
        private static final int[] BAND = {2, 0, 3, 1, 4, 6, 5, 7};
        private static final float RISE_MS = 45, FALL_MS = 150;
        private final float[] shown = new float[VoiceBands.BANDS];
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private Take take;
        private boolean working;
        private long last;

        Wave(Context c) {
            super(c);
            paint.setColor(CORAL);
            paint.setStrokeCap(Paint.Cap.ROUND);
        }

        void listenTo(Take t) { take = t; java.util.Arrays.fill(shown, 0f); last = 0; invalidate(); }
        void setWorking(boolean on) {
            working = on;
            setContentDescription(on ? "Typing it out" : "Listening");
            invalidate();
        }

        @Override
        protected void onDraw(Canvas c) {
            long now = SystemClock.uptimeMillis();
            float dt = last == 0 ? 16 : Math.min(100, now - last), w = getWidth(), h = getHeight();
            last = now;
            float[] heard = take == null ? null : take.levels;
            for (int i = 0; i < shown.length; i++) {
                float to = working ? 0.22f + 0.16f * (float) Math.sin(now / 160.0 - i * 0.9) : heard == null ? 0 : heard[i];
                shown[i] += (to - shown[i]) * (1 - (float) Math.exp(-dt / (to > shown[i] ? RISE_MS : FALL_MS)));
            }
            float gap = w * 0.70f / (BARS - 1), thick = gap * 0.52f, tallest = h * 0.68f;
            paint.setStrokeWidth(thick);
            for (int i = 0; i < BARS; i++) {
                int out = Math.abs(i - BARS / 2);
                // The outline tapers to the ends, as a waveform's does; silence is a row of dots.
                float taper = 1 - 0.4f * out / (BARS / 2f), half = Math.max(0.01f, (tallest * shown[working ? out : BAND[out]] * taper - thick) / 2), x = w * 0.15f + i * gap;
                c.drawLine(x, h / 2 - half, x, h / 2 + half, paint);
            }
            if (isShown()) postInvalidateOnAnimation();
        }
    }
}
