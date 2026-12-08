package com.suitemail.app;

import android.content.Context;
import android.content.SharedPreferences;
import androidx.work.*;
import java.util.concurrent.TimeUnit;

public final class BackgroundMailScheduler {
    static final String NAME = "suitemail-periodic-gmail";
    static final String TAG = "suitemail-background-mail";
    static final String BACKFILL_NAME = "suitemail-gmail-backfill";
    static final String BACKFILL_TAG = "suitemail-gmail-backfill";
    static final int INTERVAL_MINUTES = 15;
    static final String PUSH_ONLY = "gmail_push_only";
    static volatile boolean foreground = false;
    static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences("background_mail", Context.MODE_PRIVATE);
    }
    static boolean enabled(Context context) { return prefs(context).getBoolean("enabled", true); }
    static Constraints constraints() {
        return new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build();
    }
    static void schedule(Context context) {
        if (!enabled(context)) return;
        PeriodicWorkRequest work = new PeriodicWorkRequest.Builder(BackgroundMailWorker.class, INTERVAL_MINUTES, TimeUnit.MINUTES)
            .setInitialDelay(INTERVAL_MINUTES, TimeUnit.MINUTES).setConstraints(constraints())
            .setBackoffCriteria(BackoffPolicy.LINEAR, 30, TimeUnit.SECONDS).addTag(TAG).build();
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(NAME, ExistingPeriodicWorkPolicy.UPDATE, work);
    }
    static final String PUSH_NAME = "suitemail-gmail-push";
    static void schedulePush(Context context) {
        if (foreground || !enabled(context)) return;
        OneTimeWorkRequest work = new OneTimeWorkRequest.Builder(BackgroundMailWorker.class)
            .setInputData(new Data.Builder().putBoolean(PUSH_ONLY, true).build())
            .setConstraints(constraints()).setBackoffCriteria(BackoffPolicy.LINEAR, 30, TimeUnit.SECONDS).addTag(TAG).build();
        // One wake-up drains Gmail history for every opted-in account, including collapsed push messages.
        WorkManager.getInstance(context).enqueueUniqueWork(PUSH_NAME, ExistingWorkPolicy.KEEP, work);
    }
    static final String SCHEDULED_SEND = "suitemail-scheduled-send";
    static final String NOTIFICATION_ACTIONS = "suitemail-notification-actions";
    /** Notification actions must run even when periodic background sync is off. */
    static OneTimeWorkRequest buildNotificationActionsRequest() {
        return new OneTimeWorkRequest.Builder(NotificationActionWorker.class)
            .setConstraints(constraints())
            .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            .setBackoffCriteria(BackoffPolicy.LINEAR, 30, TimeUnit.SECONDS)
            .build();
    }
    static void scheduleNotificationActions(Context context) {
        if (foreground) return;
        WorkManager.getInstance(context).enqueueUniqueWork(
            NOTIFICATION_ACTIONS,
            ExistingWorkPolicy.APPEND_OR_REPLACE,
            buildNotificationActionsRequest()
        );
    }
    static void cancelBackgroundWorkForForeground(Context context) {
        WorkManager wm = WorkManager.getInstance(context);
        wm.cancelUniqueWork(NOTIFICATION_ACTIONS);
        wm.cancelUniqueWork(BACKFILL_NAME);
        wm.cancelUniqueWork(PUSH_NAME);
    }
    /** Scheduled mail must go out even when background sync is off or the battery is low, so it has its own job. */
    static void scheduleScheduledSend(Context context) {
        PeriodicWorkRequest work = new PeriodicWorkRequest.Builder(ScheduledSendWorker.class,15,TimeUnit.MINUTES)
            .setConstraints(new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()).build();
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(SCHEDULED_SEND,ExistingPeriodicWorkPolicy.KEEP,work);
    }
    static Constraints backfillConstraints() {
        // Expedited WorkRequests only support network and storage constraints (not battery-not-low).
        return new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build();
    }
    static OneTimeWorkRequest buildBackfillRequest() {
        return new OneTimeWorkRequest.Builder(BackgroundBackfillWorker.class)
            .setConstraints(backfillConstraints())
            .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            .setBackoffCriteria(BackoffPolicy.LINEAR, 30, TimeUnit.SECONDS)
            .addTag(BACKFILL_TAG)
            .build();
    }
    static void scheduleBackfill(Context context) {
        if (foreground || !enabled(context)) return;
        WorkManager.getInstance(context).enqueueUniqueWork(BACKFILL_NAME, ExistingWorkPolicy.KEEP, buildBackfillRequest());
    }
    static void setEnabled(Context context, boolean enabled) {
        prefs(context).edit().putBoolean("enabled",enabled).commit();
        if (enabled) {
            schedule(context);
            scheduleBackfill(context);
        } else {
            WorkManager.getInstance(context).cancelAllWorkByTag(TAG);
            WorkManager.getInstance(context).cancelAllWorkByTag(BACKFILL_TAG);
        }
    }
}
