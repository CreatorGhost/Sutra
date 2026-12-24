package app.sutra.memory;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.os.SystemClock;
import android.view.View;
import java.util.Arrays;

/** The waveform. While recording, each pair of bars follows one pitch band of the voice, as tall as that
 *  band is loud. Drawn every frame, easing towards what the mic last heard, so it
 *  flows instead of jumping. While transcribing, a slow ripple. */
final class Wave extends View {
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
        paint.setColor(0xFFF0623F);
        paint.setStrokeCap(Paint.Cap.ROUND);
    }

    void listenTo(Take t) { take = t; Arrays.fill(shown, 0f); last = 0; invalidate(); }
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
