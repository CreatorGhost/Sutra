package app.sutra.memory;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;
import androidx.core.app.NotificationCompat;

/** Foreground service (type microphone) that keeps Sutra capturing while the screen is off. */
public class MicForegroundService extends Service {
    public static final String CHANNEL_ID = "sutra_capture";
    public static final int NOTIF_ID = 4711;

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        createChannel();
        // Audio is kept only until it's transcribed: encrypted on this phone while it waits for a
        // paired computer, in memory only otherwise. ("Never stored" wasn't true while paired.)
        Notification n = new NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Sutra is listening")
            .setContentText("Recording this conversation · audio is kept only until it's transcribed")
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build();
        try {
            if (Build.VERSION.SDK_INT >= 30) {
                startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
            } else {
                startForeground(NOTIF_ID, n);
            }
        } catch (RuntimeException e) {
            // API 31+ refuses a microphone foreground service started from the background
            // (ForegroundServiceStartNotAllowedException / SecurityException). Don't crash the app or
            // leave a half-started service behind; capture carries on while Sutra is on screen.
            Log.w("SutraMic", "couldn't start the foreground service", e);
            stopSelf();
            return START_NOT_STICKY;
        }
        // NOT sticky: if the system kills the app, recording is over — a restart with a null intent
        // would only show a ghost "Sutra is listening" notification with nothing recording.
        return START_NOT_STICKY;
    }

    /** Swiped away from recents: the WebView doing the recording is gone, so is the reason to run. */
    @Override
    public void onTaskRemoved(Intent rootIntent) {
        stopForegroundCompat();
        stopSelf();
        super.onTaskRemoved(rootIntent);
    }

    private void stopForegroundCompat() {
        try {
            if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE);
            else stopForeground(true);
        } catch (RuntimeException e) {
            // not in the foreground
        }
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(
                CHANNEL_ID, "Sutra capture", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("Shown while Sutra is actively recording.");
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
