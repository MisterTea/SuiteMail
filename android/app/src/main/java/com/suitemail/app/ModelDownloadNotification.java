package com.suitemail.app;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.os.Build;
import android.os.SystemClock;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;

final class ModelDownloadNotification implements AutoCloseable {
    static final int AICORE = 0x534D4149;
    static final int MEDIAPIPE = 0x534D4D4D;
    private static final String CHANNEL = "model_downloads";

    private final Context context;
    private final NotificationManagerCompat notifications;
    private final int id;
    private final String title;
    private int lastPercentage = -2;
    private long lastUpdate;
    private boolean closed;

    ModelDownloadNotification(Context context, int id, String title) {
        this.context = context;
        this.id = id;
        this.title = title;
        notifications = NotificationManagerCompat.from(context);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                CHANNEL, "AI model downloads", NotificationManager.IMPORTANCE_LOW);
            channel.setShowBadge(false);
            notifications.createNotificationChannel(channel);
        }
    }

    synchronized void update(int percentage) {
        long now = SystemClock.elapsedRealtime();
        if (closed || percentage == lastPercentage ||
                (lastPercentage >= 0 && percentage < 100 && now - lastUpdate < 1_000) ||
                !notifications.areNotificationsEnabled()) return;
        try {
            notifications.notify(id, new NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(android.R.drawable.stat_sys_download)
                .setContentTitle(title)
                .setContentText(percentage < 0 ? "Downloading…" : percentage + "% downloaded")
                .setProgress(100, Math.max(0, percentage), percentage < 0)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .build());
            lastPercentage = percentage;
            lastUpdate = now;
        } catch (SecurityException ignored) {
            // Notification permission can change while a download is running.
        }
    }

    @Override public synchronized void close() {
        closed = true;
        notifications.cancel(id);
    }
}
