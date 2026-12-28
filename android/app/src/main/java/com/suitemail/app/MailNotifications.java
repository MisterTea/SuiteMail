package com.suitemail.app;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.service.notification.StatusBarNotification;
import android.widget.Toast;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.RemoteInput;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import java.util.ArrayList;
import java.util.Collection;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONObject;

final class MailNotifications {
    static final String CHANNEL_ID = "default";
    static final String EXTRA_NOTIFICATION_CONTEXT = "suitemail.notification.context";
    static final String EXTRA_NOTIFICATION_ID = "suitemail.notification.id";
    static final String EXTRA_NOTIFICATION_GROUP = "suitemail.notification.group";
    static final String EXTRA_ACCOUNT_ID = "suitemail.notification.account_id";
    static final String EXTRA_THREAD_ID = "suitemail.notification.thread_id";
    static final String EXTRA_MESSAGE_ID = "suitemail.notification.message_id";

    static final String ACTION_ARCHIVE = "com.suitemail.app.action.NOTIFICATION_ARCHIVE";
    static final String ACTION_MARK_READ = "com.suitemail.app.action.NOTIFICATION_MARK_READ";
    static final String ACTION_REPLY = "com.suitemail.app.action.NOTIFICATION_REPLY";
    static final String ACTION_UNSUBSCRIBE = "com.suitemail.app.action.NOTIFICATION_UNSUBSCRIBE";
    static final String KEY_REPLY_TEXT = "suitemail.notification.reply_text";

    private static final String PREFS_NAME = "suitemail_notification_actions";
    private static final String PREFS_PENDING_KEY = "pending_actions";
    private static final int MAX_SMART_REPLIES = 3;
    private static final int MAX_SMART_REPLY_LENGTH = 200;
    private static final int MAX_PENDING_ACTIONS = 50;
    private static final String GMAIL_NOTIFIED_IDS = "gmail_notified_message_ids:";
    private static final String LEGACY_NOTIFIED_IDS = "notified_message_ids";
    private static final int MAX_GMAIL_NOTIFIED_IDS = 200;

    static final int SLOT_OPEN = 0;
    static final int SLOT_ARCHIVE = 1;
    static final int SLOT_MARK_READ = 2;
    static final int SLOT_REPLY = 3;

    private MailNotifications() {}

    static long normalizeTimestampMs(long timestamp) {
        if (timestamp <= 0) return -1L;
        return timestamp < 10_000_000_000L ? timestamp * 1000L : timestamp;
    }

    static int requestCode(int notificationId, int slot) {
        return notificationId * 4 + (slot & 3);
    }

    static boolean hasThreadContext(JSONObject extra) {
        if (extra == null) return false;
        String accountId = extra.optString("accountId", "").trim();
        String threadId = extra.optString("threadId", "").trim();
        return !accountId.isEmpty() && !threadId.isEmpty();
    }

    static CharSequence[] normalizeSmartReplies(List<String> replies) {
        if (replies == null || replies.isEmpty()) return new CharSequence[0];
        Set<String> unique = new LinkedHashSet<>();
        for (String reply : replies) {
            if (reply == null) continue;
            String cleaned = reply.replaceAll("\\s+", " ").trim();
            if (cleaned.isEmpty()) continue;
            if (cleaned.length() > MAX_SMART_REPLY_LENGTH) {
                cleaned = cleaned.substring(0, MAX_SMART_REPLY_LENGTH).trim();
            }
            unique.add(cleaned);
            if (unique.size() >= MAX_SMART_REPLIES) break;
        }
        return unique.toArray(new CharSequence[0]);
    }

    static List<String> extractSmartReplies(JSArray raw) {
        List<String> replies = new ArrayList<>();
        if (raw == null) return replies;
        for (int i = 0; i < raw.length(); i++) {
            Object item = raw.opt(i);
            if (item instanceof String) {
                replies.add((String) item);
            }
        }
        return replies;
    }

    static String mapIntentAction(String intentAction) {
        if (ACTION_ARCHIVE.equals(intentAction)) return "archive";
        if (ACTION_MARK_READ.equals(intentAction)) return "mark_read";
        if (ACTION_REPLY.equals(intentAction)) return "reply";
        if (ACTION_UNSUBSCRIBE.equals(intentAction)) return "unsubscribe";
        return null;
    }

    static int actionIconRes(String action) {
        if (action == null) return 0;
        switch (action) {
            case "archive":
                return R.drawable.ic_notification_archive;
            case "mark_read":
                return R.drawable.ic_notification_mark_read;
            case "reply":
                return R.drawable.ic_notification_reply;
            case "unsubscribe":
                return R.drawable.ic_notification_unsubscribe;
            default:
                return 0;
        }
    }

    static final String TOAST_OUTCOME_SUCCESS = "success";
    static final String TOAST_OUTCOME_QUEUED = "queued";
    static final String TOAST_OUTCOME_FAILED = "failed";

    /** Resource name for the toast, or null when the action/outcome is unknown. */
    static String toastMessageName(String action, String outcome) {
        if (action == null || outcome == null) return null;
        switch (action) {
            case "archive":
                if (TOAST_OUTCOME_QUEUED.equals(outcome)) return "notification_toast_archive_queued";
                if (TOAST_OUTCOME_FAILED.equals(outcome)) return "notification_toast_archive_failed";
                if (TOAST_OUTCOME_SUCCESS.equals(outcome)) return "notification_toast_archived";
                return null;
            case "mark_read":
                if (TOAST_OUTCOME_QUEUED.equals(outcome)) return "notification_toast_mark_read_queued";
                if (TOAST_OUTCOME_FAILED.equals(outcome)) return "notification_toast_mark_read_failed";
                if (TOAST_OUTCOME_SUCCESS.equals(outcome)) return "notification_toast_marked_read";
                return null;
            case "reply":
                if (TOAST_OUTCOME_QUEUED.equals(outcome)) return "notification_toast_reply_queued";
                if (TOAST_OUTCOME_FAILED.equals(outcome)) return "notification_toast_reply_failed";
                if (TOAST_OUTCOME_SUCCESS.equals(outcome)) return "notification_toast_replied";
                return null;
            case "unsubscribe":
                if (TOAST_OUTCOME_QUEUED.equals(outcome)) return "notification_toast_unsubscribe_queued";
                if (TOAST_OUTCOME_FAILED.equals(outcome)) return "notification_toast_unsubscribe_failed";
                if (TOAST_OUTCOME_SUCCESS.equals(outcome)) return "notification_toast_unsubscribed";
                return null;
            default:
                return null;
        }
    }

    static int toastMessageRes(String action, String outcome) {
        String name = toastMessageName(action, outcome);
        if (name == null) return 0;
        switch (name) {
            case "notification_toast_archived":
                return R.string.notification_toast_archived;
            case "notification_toast_archive_queued":
                return R.string.notification_toast_archive_queued;
            case "notification_toast_archive_failed":
                return R.string.notification_toast_archive_failed;
            case "notification_toast_marked_read":
                return R.string.notification_toast_marked_read;
            case "notification_toast_mark_read_queued":
                return R.string.notification_toast_mark_read_queued;
            case "notification_toast_mark_read_failed":
                return R.string.notification_toast_mark_read_failed;
            case "notification_toast_replied":
                return R.string.notification_toast_replied;
            case "notification_toast_reply_queued":
                return R.string.notification_toast_reply_queued;
            case "notification_toast_reply_failed":
                return R.string.notification_toast_reply_failed;
            case "notification_toast_unsubscribed":
                return R.string.notification_toast_unsubscribed;
            case "notification_toast_unsubscribe_queued":
                return R.string.notification_toast_unsubscribe_queued;
            case "notification_toast_unsubscribe_failed":
                return R.string.notification_toast_unsubscribe_failed;
            default:
                return 0;
        }
    }

    /** Posts a short text toast on the main thread. Safe to call from a receiver or worker. */
    static void showActionToast(Context context, String action, String outcome) {
        if (context == null) return;
        int resId = toastMessageRes(action, outcome);
        if (resId == 0) return;
        Context app = context.getApplicationContext();
        if (app == null) app = context;
        final Context toastContext = app;
        final String message = toastContext.getString(resId);
        new Handler(Looper.getMainLooper()).post(() ->
            Toast.makeText(toastContext, message, Toast.LENGTH_SHORT).show()
        );
    }

    private static void ensureChannel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null || manager.getNotificationChannel(CHANNEL_ID) != null) return;
        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID,
            "Default",
            NotificationManager.IMPORTANCE_DEFAULT
        );
        channel.setDescription("Default");
        manager.createNotificationChannel(channel);
    }

    static boolean canPost(Context context) {
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED;
        }
        return true;
    }

    // The worker and Capacitor bridge run in the same process. Keep the lookup and write under one lock.
    static synchronized boolean claimGmailArrival(Context context, String accountId, String messageId) {
        if (accountId.isEmpty() || messageId.isEmpty()) return false;

        SharedPreferences prefs = BackgroundMailScheduler.prefs(context);
        String key = GMAIL_NOTIFIED_IDS + accountId;
        JSONArray claimed = readArray(prefs, key);
        if (containsMessage(claimed, messageId)
            || containsMessage(readArray(prefs, LEGACY_NOTIFIED_IDS), messageId)) return false;

        claimed.put(messageId);
        while (claimed.length() > MAX_GMAIL_NOTIFIED_IDS) claimed.remove(0);
        return prefs.edit().putString(key, claimed.toString()).commit();
    }

    private static boolean containsMessage(JSONArray ids, String messageId) {
        for (int i = 0; i < ids.length(); i++) {
            if (messageId.equals(ids.optString(i))) return true;
        }
        return false;
    }

    static void show(
        Context context,
        int id,
        String title,
        String body,
        String largeBody,
        long timestampMs,
        String group,
        String groupTitle,
        JSObject extra
    ) {
        show(context, id, title, body, largeBody, timestampMs, group, groupTitle, extra, null);
    }

    static void show(
        Context context,
        int id,
        String title,
        String body,
        String largeBody,
        long timestampMs,
        String group,
        String groupTitle,
        JSObject extra,
        List<String> smartReplies
    ) {
        if (!canPost(context)) return;
        ensureChannel(context);

        String extraJson = extra != null ? extra.toString() : "{}";
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_ID)
            .setContentTitle(title)
            .setContentText(body)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setCategory(NotificationCompat.CATEGORY_EMAIL)
            .setAutoCancel(true)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setDefaults(Notification.DEFAULT_ALL);

        if (largeBody != null && !largeBody.isEmpty()) {
            builder.setStyle(new NotificationCompat.BigTextStyle().bigText(largeBody));
        }
        Bundle notifExtras = new Bundle();
        notifExtras.putString(EXTRA_NOTIFICATION_CONTEXT, extraJson);
        if (extra != null) {
            String accountId = extra.optString("accountId", "").trim();
            String threadId = extra.optString("threadId", "").trim();
            String messageId = extra.optString("messageId", "").trim();
            if (!accountId.isEmpty()) notifExtras.putString(EXTRA_ACCOUNT_ID, accountId);
            if (!threadId.isEmpty()) notifExtras.putString(EXTRA_THREAD_ID, threadId);
            if (!messageId.isEmpty()) notifExtras.putString(EXTRA_MESSAGE_ID, messageId);
        }
        builder.addExtras(notifExtras);
        boolean grouped = group != null && !group.isEmpty();
        // Android otherwise automatically groups four or more notifications from the app.
        builder.setGroup(grouped ? group : "mail:" + id);

        long when = normalizeTimestampMs(timestampMs);
        if (when > 0) {
            builder.setWhen(when);
            builder.setShowWhen(true);
        }

        Intent intent = new Intent(context, MainActivity.class);
        intent.setAction(Intent.ACTION_MAIN);
        intent.addCategory(Intent.CATEGORY_LAUNCHER);
        intent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        intent.putExtra(EXTRA_NOTIFICATION_CONTEXT, extraJson);

        PendingIntent pendingIntent = PendingIntent.getActivity(
            context,
            requestCode(id, SLOT_OPEN),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        builder.setContentIntent(pendingIntent);

        if (hasThreadContext(extra)) {
            addThreadActions(context, builder, id, group, extra, extraJson, normalizeSmartReplies(smartReplies));
        }

        NotificationManagerCompat manager = NotificationManagerCompat.from(context);
        manager.notify(id, builder.build());
        if (grouped) {
            String mailboxLabel = groupTitle != null ? groupTitle.trim() : "";
            NotificationCompat.Builder summaryBuilder = new NotificationCompat.Builder(context, CHANNEL_ID)
                .setContentTitle(mailboxLabel.isEmpty() ? context.getString(R.string.app_name) : mailboxLabel)
                .setSubText(mailboxLabel.isEmpty() ? null : mailboxLabel)
                .setSmallIcon(R.drawable.ic_launcher_foreground)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setShowWhen(false)
                .setGroup(group)
                .setGroupSummary(true)
                .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN);
            manager.notify(group, 0, summaryBuilder.build());
        }
    }

    static NotificationActionRules.UnsubscribeTarget unsubscribeTarget(JSONObject extra) {
        if (extra == null) return new NotificationActionRules.UnsubscribeTarget(null, null, false);
        return NotificationActionRules.parseUnsubscribe(
            extra.optString("listUnsubscribe", ""),
            extra.optString("listUnsubscribePost", "")
        );
    }

    private static void addThreadActions(
        Context context,
        NotificationCompat.Builder builder,
        int notificationId,
        String group,
        JSONObject extra,
        String extraJson,
        CharSequence[] choices
    ) {
        NotificationCompat.Action.WearableExtender wearableActionExtender =
            new NotificationCompat.Action.WearableExtender()
                .setAvailableOffline(false)
                .setHintDisplayActionInline(true);

        PendingIntent archiveIntent = PendingIntent.getBroadcast(
            context,
            requestCode(notificationId, SLOT_ARCHIVE),
            actionIntent(context, ACTION_ARCHIVE, notificationId, group, extraJson),
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        builder.addAction(
            new NotificationCompat.Action.Builder(
                actionIconRes("archive"),
                context.getString(R.string.notification_action_archive),
                archiveIntent
            )
                .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_ARCHIVE)
                .setShowsUserInterface(false)
                .extend(wearableActionExtender)
                .build()
        );

        PendingIntent markReadIntent = PendingIntent.getBroadcast(
            context,
            requestCode(notificationId, SLOT_MARK_READ),
            actionIntent(context, ACTION_MARK_READ, notificationId, group, extraJson),
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        builder.addAction(
            new NotificationCompat.Action.Builder(
                actionIconRes("mark_read"),
                context.getString(R.string.notification_action_mark_read),
                markReadIntent
            )
                .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_MARK_AS_READ)
                .setShowsUserInterface(false)
                .extend(wearableActionExtender)
                .build()
        );

        NotificationActionRules.UnsubscribeTarget unsubTarget = unsubscribeTarget(extra);
        if (unsubTarget.hasActionableTarget()) {
            PendingIntent unsubIntent;
            boolean showsUi = unsubTarget.requiresBrowserOnly();
            if (showsUi) {
                Intent viewIntent = new Intent(Intent.ACTION_VIEW, Uri.parse(unsubTarget.httpUrl));
                viewIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                unsubIntent = PendingIntent.getActivity(
                    context,
                    requestCode(notificationId, SLOT_REPLY),
                    viewIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
                );
            } else {
                unsubIntent = PendingIntent.getBroadcast(
                    context,
                    requestCode(notificationId, SLOT_REPLY),
                    actionIntent(context, ACTION_UNSUBSCRIBE, notificationId, group, extraJson),
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
                );
            }
            builder.addAction(
                new NotificationCompat.Action.Builder(
                    actionIconRes("unsubscribe"),
                    context.getString(R.string.notification_action_unsubscribe),
                    unsubIntent
                )
                    .setShowsUserInterface(showsUi)
                    .extend(wearableActionExtender)
                    .build()
            );
            return;
        }

        int replyFlags = PendingIntent.FLAG_UPDATE_CURRENT
            | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ? PendingIntent.FLAG_MUTABLE : 0);
        PendingIntent replyIntent = PendingIntent.getBroadcast(
            context,
            requestCode(notificationId, SLOT_REPLY),
            actionIntent(context, ACTION_REPLY, notificationId, group, extraJson),
            replyFlags
        );
        RemoteInput.Builder remoteInput = new RemoteInput.Builder(KEY_REPLY_TEXT)
            .setLabel(context.getString(R.string.notification_action_reply_hint))
            .setAllowFreeFormInput(true);
        if (choices.length > 0) {
            remoteInput.setChoices(choices);
        }
        builder.addAction(
            new NotificationCompat.Action.Builder(
                actionIconRes("reply"),
                context.getString(R.string.notification_action_reply),
                replyIntent
            )
                .addRemoteInput(remoteInput.build())
                .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_REPLY)
                .setShowsUserInterface(false)
                .setAllowGeneratedReplies(choices.length == 0)
                .extend(wearableActionExtender)
                .build()
        );
    }

    private static Intent actionIntent(
        Context context,
        String action,
        int notificationId,
        String group,
        String extraJson
    ) {
        Intent intent = new Intent(context, MailNotificationActionReceiver.class);
        intent.setAction(action);
        intent.putExtra(EXTRA_NOTIFICATION_ID, notificationId);
        if (group != null && !group.isEmpty()) {
            intent.putExtra(EXTRA_NOTIFICATION_GROUP, group);
        }
        intent.putExtra(EXTRA_NOTIFICATION_CONTEXT, extraJson);
        return intent;
    }

    static void cancelNotification(Context context, int notificationId, String group) {
        NotificationManagerCompat compat = NotificationManagerCompat.from(context);
        if (notificationId >= 0) {
            compat.cancel(notificationId);
        }
        if (group == null || group.isEmpty()) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;
        int remainingChildren = 0;
        for (StatusBarNotification active : manager.getActiveNotifications()) {
            Notification notification = active.getNotification();
            if (notification == null) continue;
            if (!group.equals(notification.getGroup())) continue;
            boolean isSummary = (notification.flags & Notification.FLAG_GROUP_SUMMARY) != 0;
            if (!isSummary && active.getId() != notificationId) {
                remainingChildren++;
            }
        }
        if (remainingChildren == 0) {
            compat.cancel(group, 0);
        }
    }

    static boolean matchesThreadNotification(
        String notifAccountId,
        String notifThreadId,
        String notifMessageId,
        String targetAccountId,
        String targetThreadId,
        Set<String> targetMessageIds
    ) {
        String cleanTargetAccount = targetAccountId == null ? "" : targetAccountId.trim();
        String cleanTargetThread = targetThreadId == null ? "" : targetThreadId.trim();
        if (cleanTargetAccount.isEmpty()) return false;

        String cleanNotifAccount = notifAccountId == null ? "" : notifAccountId.trim();
        if (!cleanTargetAccount.equals(cleanNotifAccount)) return false;

        String cleanNotifThread = notifThreadId == null ? "" : notifThreadId.trim();
        String cleanNotifMessage = notifMessageId == null ? "" : notifMessageId.trim();
        if (!cleanTargetThread.isEmpty() && cleanTargetThread.equals(cleanNotifThread)) {
            return true;
        }
        if (targetMessageIds != null && !targetMessageIds.isEmpty()) {
            if (!cleanNotifMessage.isEmpty() && targetMessageIds.contains(cleanNotifMessage)) {
                return true;
            }
            if (!cleanNotifThread.isEmpty() && targetMessageIds.contains(cleanNotifThread)) {
                return true;
            }
        }
        return false;
    }

    private static boolean matchesThreadNotificationExtras(
        Bundle extras,
        String targetAccountId,
        String targetThreadId,
        Set<String> targetMessageIds
    ) {
        if (extras == null) return false;
        String notifAccountId = extras.getString(EXTRA_ACCOUNT_ID, "");
        String notifThreadId = extras.getString(EXTRA_THREAD_ID, "");
        String notifMessageId = extras.getString(EXTRA_MESSAGE_ID, "");
        if (notifAccountId.isEmpty() || (notifThreadId.isEmpty() && notifMessageId.isEmpty())) {
            String rawContext = extras.getString(EXTRA_NOTIFICATION_CONTEXT, "");
            if (!rawContext.isEmpty()) {
                try {
                    JSONObject parsed = new JSONObject(rawContext);
                    if (notifAccountId.isEmpty()) notifAccountId = parsed.optString("accountId", "");
                    if (notifThreadId.isEmpty()) notifThreadId = parsed.optString("threadId", "");
                    if (notifMessageId.isEmpty()) notifMessageId = parsed.optString("messageId", "");
                } catch (Exception ignored) {}
            }
        }
        return matchesThreadNotification(
            notifAccountId,
            notifThreadId,
            notifMessageId,
            targetAccountId,
            targetThreadId,
            targetMessageIds
        );
    }

    static void cancelAccountNotifications(Context context, String accountId) {
        if (context == null || accountId == null || accountId.trim().isEmpty()) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;
        StatusBarNotification[] activeList = manager.getActiveNotifications();
        if (activeList == null || activeList.length == 0) return;

        String targetGroup = "mailbox:" + accountId.trim();
        NotificationManagerCompat compat = NotificationManagerCompat.from(context);
        for (StatusBarNotification active : activeList) {
            Notification notification = active.getNotification();
            if (notification == null) continue;
            if (targetGroup.equals(notification.getGroup())) {
                compat.cancel(active.getTag(), active.getId());
            }
        }
    }

    static void cancelThreadNotifications(
        Context context,
        String accountId,
        String threadId,
        Collection<String> messageIds
    ) {
        if (context == null || accountId == null || accountId.trim().isEmpty()) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;

        Set<String> messageIdSet = new HashSet<>();
        if (messageIds != null) {
            for (String messageId : messageIds) {
                if (messageId == null) continue;
                String trimmed = messageId.trim();
                if (!trimmed.isEmpty()) messageIdSet.add(trimmed);
            }
        }

        StatusBarNotification[] activeList = manager.getActiveNotifications();
        if (activeList == null || activeList.length == 0) return;

        NotificationManagerCompat compat = NotificationManagerCompat.from(context);
        Set<String> cancelledKeys = new HashSet<>();
        Set<String> affectedGroups = new HashSet<>();

        for (StatusBarNotification active : activeList) {
            Notification notification = active.getNotification();
            if (notification == null) continue;
            if ((notification.flags & Notification.FLAG_GROUP_SUMMARY) != 0) continue;
            if (!matchesThreadNotificationExtras(notification.extras, accountId, threadId, messageIdSet)) continue;

            compat.cancel(active.getTag(), active.getId());
            if (active.getKey() != null) {
                cancelledKeys.add(active.getKey());
            }
            String group = notification.getGroup();
            if (group != null && !group.isEmpty()) {
                affectedGroups.add(group);
            }
        }

        for (String group : affectedGroups) {
            int remainingChildren = 0;
            for (StatusBarNotification active : activeList) {
                if (active.getKey() != null && cancelledKeys.contains(active.getKey())) continue;
                Notification notification = active.getNotification();
                if (notification == null) continue;
                if (!group.equals(notification.getGroup())) continue;
                if ((notification.flags & Notification.FLAG_GROUP_SUMMARY) == 0) {
                    remainingChildren++;
                }
            }
            if (remainingChildren == 0) {
                compat.cancel(group, 0);
            }
        }
    }

    static synchronized JSObject enqueuePendingAction(
        Context context,
        String action,
        String contextJson,
        String replyText
    ) {
        return enqueuePendingAction(context, action, contextJson, replyText, 0L);
    }

    static synchronized JSObject enqueuePendingAction(
        Context context,
        String action,
        String contextJson,
        String replyText,
        long claimForMs
    ) {
        long now = System.currentTimeMillis();
        JSObject payload = new JSObject();
        payload.put("id", UUID.randomUUID().toString());
        payload.put("action", action);
        payload.put("createdAt", now);
        if (claimForMs > 0L) {
            payload.put("inFlightUntil", now + claimForMs);
        }
        if (replyText != null) {
            payload.put("replyText", replyText);
        }
        try {
            payload.put("context", contextJson != null && !contextJson.isEmpty() ? new JSObject(contextJson) : new JSObject());
        } catch (Exception ignored) {
            payload.put("context", new JSObject());
        }

        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        JSONArray queue = pruneExpired(readArray(prefs, PREFS_PENDING_KEY), now);
        queue.put(payload);
        while (queue.length() > MAX_PENDING_ACTIONS) {
            queue.remove(0);
        }
        prefs.edit().putString(PREFS_PENDING_KEY, queue.toString()).commit();
        return payload;
    }

    static synchronized boolean hasPendingActions(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        return pruneExpired(readArray(prefs, PREFS_PENDING_KEY), System.currentTimeMillis()).length() > 0;
    }

    static synchronized JSArray readPendingActions(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        JSONArray queue = pruneExpired(readArray(prefs, PREFS_PENDING_KEY), System.currentTimeMillis());
        JSArray result = new JSArray();
        for (int i = 0; i < queue.length(); i++) {
            JSONObject item = queue.optJSONObject(i);
            if (item == null) continue;
            try {
                result.put(new JSObject(item.toString()));
            } catch (Exception ignored) {}
        }
        return result;
    }

    /**
     * Atomically claims all pending actions that are not currently owned by another runner
     * (native background worker or JS) for `claimForMs` milliseconds.
     */
    static synchronized JSArray claimPendingActions(Context context, long claimForMs) {
        long now = System.currentTimeMillis();
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        JSONArray queue = pruneExpired(readArray(prefs, PREFS_PENDING_KEY), now);
        JSArray claimed = new JSArray();
        boolean changed = false;
        for (int i = 0; i < queue.length(); i++) {
            JSONObject item = queue.optJSONObject(i);
            if (item == null) continue;
            long inFlightUntil = item.optLong("inFlightUntil", 0L);
            if (inFlightUntil > now) continue;
            try {
                item.put("inFlightUntil", now + claimForMs);
                claimed.put(new JSObject(item.toString()));
                changed = true;
            } catch (Exception ignored) {}
        }
        if (changed) {
            prefs.edit().putString(PREFS_PENDING_KEY, queue.toString()).commit();
        }
        return claimed;
    }

    static synchronized JSObject handOffPendingActionToJs(Context context, String actionId, long claimForMs) {
        if (actionId == null || actionId.isEmpty()) return null;
        long now = System.currentTimeMillis();
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        JSONArray queue = readArray(prefs, PREFS_PENDING_KEY);
        JSObject handed = null;
        for (int i = 0; i < queue.length(); i++) {
            JSONObject item = queue.optJSONObject(i);
            if (item != null && actionId.equals(item.optString("id", ""))) {
                try {
                    item.put("inFlightUntil", now + claimForMs);
                    handed = new JSObject(item.toString());
                } catch (Exception ignored) {}
                break;
            }
        }
        if (handed != null) {
            prefs.edit().putString(PREFS_PENDING_KEY, queue.toString()).commit();
        }
        return handed;
    }

    static synchronized void releasePendingAction(Context context, String actionId) {
        if (actionId == null || actionId.isEmpty()) return;
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        JSONArray queue = readArray(prefs, PREFS_PENDING_KEY);
        boolean changed = false;
        for (int i = 0; i < queue.length(); i++) {
            JSONObject item = queue.optJSONObject(i);
            if (item != null && actionId.equals(item.optString("id", ""))) {
                item.remove("inFlightUntil");
                changed = true;
            }
        }
        if (changed) {
            prefs.edit().putString(PREFS_PENDING_KEY, queue.toString()).commit();
        }
    }

    static synchronized void acknowledgePendingAction(Context context, String actionId) {
        if (actionId == null || actionId.isEmpty()) return;
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        JSONArray queue = readArray(prefs, PREFS_PENDING_KEY);
        JSONArray updated = new JSONArray();
        for (int i = 0; i < queue.length(); i++) {
            JSONObject item = queue.optJSONObject(i);
            if (item != null && !actionId.equals(item.optString("id", ""))) {
                updated.put(item);
            }
        }
        prefs.edit().putString(PREFS_PENDING_KEY, updated.toString()).commit();
    }

    private static JSONArray pruneExpired(JSONArray queue, long now) {
        long cutoff = now - NotificationActionRules.MAX_PENDING_AGE_MS;
        JSONArray fresh = new JSONArray();
        for (int i = 0; i < queue.length(); i++) {
            JSONObject item = queue.optJSONObject(i);
            if (item == null) continue;
            long createdAt = item.optLong("createdAt", now);
            if (createdAt >= cutoff) {
                fresh.put(item);
            }
        }
        return fresh;
    }

    private static JSONArray readArray(SharedPreferences prefs, String key) {
        String raw = prefs.getString(key, "[]");
        try {
            return new JSONArray(raw);
        } catch (Exception ignored) {
            return new JSONArray();
        }
    }
}
