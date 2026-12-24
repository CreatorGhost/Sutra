package app.sutra.memory;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.media.AudioRecordingConfiguration;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.List;

/**
 * JS bridge to start/stop the microphone foreground service and pin the capture route. While it runs it
 * also tells JS ("micInterruption" event) when the system silences our recording — a phone call, or
 * another app taking the mic — and when it gives it back, and when the audio route changes (a headset
 * unplugged). The WebView's audio track often doesn't say so itself; the recording just goes quiet.
 */
@CapacitorPlugin(name = "ForegroundMic")
public class ForegroundMicPlugin extends Plugin {
    private Object recordingCallback; // AudioManager.AudioRecordingCallback (API 29+), kept untyped for older APIs
    private BroadcastReceiver noisyReceiver;
    private boolean silenced = false;

    @PluginMethod
    public void start(PluginCall call) {
        Intent i = new Intent(getContext(), MicForegroundService.class);
        try {
            if (Build.VERSION.SDK_INT >= 26) {
                getContext().startForegroundService(i);
            } else {
                getContext().startService(i);
            }
        } catch (RuntimeException e) {
            // API 31+: not allowed from the background (ForegroundServiceStartNotAllowedException).
            call.reject("the system didn't allow it: " + e.getClass().getSimpleName());
            return;
        }
        watchInterruptions();
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        unwatchInterruptions();
        getContext().stopService(new Intent(getContext(), MicForegroundService.class));
        call.resolve();
    }

    private void notifyState(String state) {
        JSObject o = new JSObject();
        o.put("state", state);
        notifyListeners("micInterruption", o);
    }

    private void watchInterruptions() {
        unwatchInterruptions();
        AudioManager am = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
        if (am != null && Build.VERSION.SDK_INT >= 29) {
            // Our own recordings only (that's all a normal app is shown); silenced = the system gave the
            // mic to someone else, e.g. a phone call.
            AudioManager.AudioRecordingCallback cb = new AudioManager.AudioRecordingCallback() {
                @Override
                public void onRecordingConfigChanged(List<AudioRecordingConfiguration> configs) {
                    if (configs == null || configs.isEmpty()) return;
                    boolean now = false;
                    for (AudioRecordingConfiguration c : configs) if (c.isClientSilenced()) now = true;
                    if (now != silenced) {
                        silenced = now;
                        notifyState(now ? "interrupted" : "resumed");
                    }
                }
            };
            try {
                am.registerAudioRecordingCallback(cb, new Handler(Looper.getMainLooper()));
                recordingCallback = cb;
            } catch (RuntimeException e) {
                // best-effort
            }
        }
        noisyReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                notifyState("routeChanged");
            }
        };
        try {
            ContextCompat.registerReceiver(getContext(), noisyReceiver,
                new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY), ContextCompat.RECEIVER_NOT_EXPORTED);
        } catch (RuntimeException e) {
            noisyReceiver = null;
        }
    }

    private void unwatchInterruptions() {
        silenced = false;
        AudioManager am = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
        if (am != null && recordingCallback != null && Build.VERSION.SDK_INT >= 29) {
            try { am.unregisterAudioRecordingCallback((AudioManager.AudioRecordingCallback) recordingCallback); } catch (RuntimeException e) { /* gone */ }
        }
        recordingCallback = null;
        if (noisyReceiver != null) {
            try { getContext().unregisterReceiver(noisyReceiver); } catch (RuntimeException e) { /* not registered */ }
            noisyReceiver = null;
        }
    }

    @Override
    protected void handleOnDestroy() {
        unwatchInterruptions();
        super.handleOnDestroy();
    }

    /**
     * Pin audio capture to the BUILT-IN mic so Chromium's WebRTC capture does not select a
     * Bluetooth HFP/SCO "communication" device (e.g. a paired watch or carkit). Those devices are
     * flagged preferred-microphone-for-calls, but the SCO link can't be realized in the WebView,
     * so Chromium fails with "Unable to select communication device" and getUserMedia rejects with
     * NotReadableError. Forcing the built-in mic (the same device the native recorder uses) makes
     * device selection succeed. Best-effort: never throws to JS.
     */
    @PluginMethod
    public void routeToBuiltinMic(PluginCall call) {
        try {
            AudioManager am = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
            if (am != null) {
                if (Build.VERSION.SDK_INT >= 31) {
                    am.clearCommunicationDevice();
                    for (AudioDeviceInfo d : am.getAvailableCommunicationDevices()) {
                        if (d.getType() == AudioDeviceInfo.TYPE_BUILTIN_MIC) {
                            am.setCommunicationDevice(d);
                            break;
                        }
                    }
                } else {
                    am.setMode(AudioManager.MODE_NORMAL);
                    am.stopBluetoothSco();
                    am.setBluetoothScoOn(false);
                }
            }
        } catch (Exception e) {
            // best-effort; leave the route as-is
        }
        call.resolve();
    }
}
