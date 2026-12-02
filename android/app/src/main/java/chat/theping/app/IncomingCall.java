package chat.theping.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.os.Build;
import android.provider.Settings;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.Person;
import com.getcapacitor.CapConfig;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import org.json.JSONObject;

/**
 * A Ping call ringing like a phone call: a call-style notification on the
 * "calls" channel, whose sound is the phone's own ringtone, repeating until
 * it is answered or declined, the caller gives up, or the ring times out.
 * Over the lock screen its full-screen intent opens IncomingCallActivity.
 */
final class IncomingCall {

    static final String CHANNEL = "calls";
    static final String EXTRA_URL = "ping_url";
    static final String EXTRA_NOTIFICATION = "ping_notification";
    static final String EXTRA_CALLER = "ping_caller";
    static final String EXTRA_CALLEE = "ping_callee";
    static final String ACTION_DECLINE = "chat.theping.app.DECLINE_CALL";
    // Matches the caller's ring timeout in useCall (RING_MS).
    static final long RING_MS = 35_000;

    private IncomingCall() {}

    static int idFor(String caller) {
        return ("call-" + caller).hashCode();
    }

    static void ring(Context ctx, Map<String, String> data) {
        String caller = data.get("caller");
        String url = data.get("url");
        if (caller == null || url == null || !url.startsWith("/")) return;
        // In the foreground the app's own call screen is already ringing.
        if (MainActivity.inForeground) return;
        ensureChannel(ctx);

        boolean video = "1".equals(data.get("video"));
        String from = data.get("name"); // the caller's handle; FCM reserves "from"
        String name = "@" + (from != null ? from : "someone");
        String callee = data.get("callee"); // me: Decline tells the caller as this id
        int id = idFor(caller);

        PendingIntent answer = PendingIntent.getActivity(ctx, id, open(ctx, withAnswer(url), id), FLAGS);
        PendingIntent screen = PendingIntent.getActivity(ctx, id + 1, IncomingCallActivity.intent(ctx, name, video, url, id, caller, callee), FLAGS);
        PendingIntent decline = PendingIntent.getBroadcast(
            ctx,
            id + 2,
            new Intent(ctx, CallActionReceiver.class)
                .setAction(ACTION_DECLINE)
                .putExtra(EXTRA_NOTIFICATION, id)
                .putExtra(EXTRA_CALLER, caller)
                .putExtra(EXTRA_CALLEE, callee),
            FLAGS
        );

        Person person = new Person.Builder().setName(name).setImportant(true).build();
        Notification n = new NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_ping)
            .setContentTitle(name)
            .setContentText(video ? "Ping video call" : "Ping voice call")
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setAutoCancel(false)
            .setTimeoutAfter(RING_MS)
            .setFullScreenIntent(screen, true)
            .setContentIntent(screen)
            .setStyle(NotificationCompat.CallStyle.forIncomingCall(person, decline, answer).setIsVideo(video))
            .build();
        // Repeat the ringtone until someone acts, like a phone call.
        n.flags |= Notification.FLAG_INSISTENT;
        try {
            NotificationManagerCompat.from(ctx).notify(id, n);
        } catch (SecurityException notAllowed) {
            // Notifications are off for Ping: there is nothing to ring with.
        }
    }

    static void stop(Context ctx, String caller) {
        if (caller != null) cancel(ctx, idFor(caller));
    }

    static void cancel(Context ctx, int id) {
        if (id != 0) NotificationManagerCompat.from(ctx).cancel(id);
    }

    /**
     * Declined here: tell the caller, whose app otherwise rings on to "No answer".
     * The site's /call-declined sends them the same "end" its own Decline does.
     * Blocking network call; run it off the main thread.
     */
    static void declined(Context ctx, String caller, String callee) {
        if (caller == null || callee == null || callee.isEmpty()) return; // a push from before callee was sent
        String base = CapConfig.loadDefault(ctx).getServerUrl();
        if (base == null) return;
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(base + "/call-declined").openConnection();
            c.setRequestMethod("POST");
            c.setConnectTimeout(8000);
            c.setReadTimeout(8000);
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "application/json");
            String body = new JSONObject().put("caller", caller).put("callee", callee).toString();
            c.getOutputStream().write(body.getBytes(StandardCharsets.UTF_8));
            c.getResponseCode();
        } catch (Exception offline) {
            // Their side still stops at "No answer" when the ring runs out.
        } finally {
            if (c != null) c.disconnect();
        }
    }

    /** Opens the app on a call link (the caller's chat, ?call=<caller>). */
    static Intent open(Context ctx, String url, int id) {
        return new Intent(ctx, MainActivity.class)
            .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP)
            .putExtra(EXTRA_URL, url)
            .putExtra(EXTRA_NOTIFICATION, id);
    }

    /** The same link, marked as already answered so the app picks up when it rings. */
    static String withAnswer(String url) {
        return url + (url.contains("?") ? "&" : "?") + "answer=1";
    }

    private static final int FLAGS = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;

    private static void ensureChannel(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (nm == null || nm.getNotificationChannel(CHANNEL) != null) return;
        NotificationChannel ch = new NotificationChannel(CHANNEL, "Calls", NotificationManager.IMPORTANCE_HIGH);
        ch.setDescription("Incoming Ping calls");
        // The phone's own ringtone, whichever one is chosen in Settings.
        ch.setSound(
            Settings.System.DEFAULT_RINGTONE_URI,
            new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()
        );
        ch.enableVibration(true);
        ch.setVibrationPattern(new long[] { 0, 1000, 1000 });
        ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        nm.createNotificationChannel(ch);
    }
}
