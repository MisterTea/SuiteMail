package com.suitemail.app;

import android.accounts.Account;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import androidx.annotation.NonNull;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import com.getcapacitor.JSArray;
import com.google.android.gms.auth.api.identity.AuthorizationRequest;
import com.google.android.gms.auth.api.identity.AuthorizationResult;
import com.google.android.gms.auth.api.identity.ClearTokenRequest;
import com.google.android.gms.auth.api.identity.Identity;
import com.google.android.gms.common.api.Scope;
import com.google.android.gms.tasks.Tasks;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Executes Archive / Mark as read / Reply notification actions natively in the background on
 * Android so tapping a notification button works immediately without waiting for the user to
 * reopen the app.
 */
public class NotificationActionWorker extends Worker {
    private static final String TAG = "NotificationActionWorker";
    private static final String GMAIL_URL = "https://gmail.googleapis.com/gmail/v1/users/me";
    private static final long CLAIM_LEASE_MS = 60_000L;
    private static final Object EXECUTION_LOCK = new Object();

    private enum ExecutionStatus {
        SUCCESS,
        FAILED,
        RETRY,
        DEFERRED_TO_JS
    }

    private static final class HttpResponse {
        final int status;
        final String body;

        HttpResponse(int status, String body) {
            this.status = status;
            this.body = body;
        }
    }

    private static final class TransientAuthException extends IOException {
        TransientAuthException(String message, Throwable cause) {
            super(message, cause);
        }
    }

    private final Context context;
    private final BackgroundMailStore mailStore;

    public NotificationActionWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
        this.context = context;
        this.mailStore = new BackgroundMailStore(context);
    }

    @NonNull
    @Override
    public Result doWork() {
        if (isStopped() || BackgroundMailScheduler.foreground) return Result.success();
        File dbFile = new File(context.getFilesDir(), "suitemail.db");
        if (!dbFile.exists()) return Result.success();

        synchronized (EXECUTION_LOCK) {
            boolean shouldRetry = false;
            byte[] deviceKey = BackgroundMailWorker.loadDeviceKey(context);

            while (!isStopped() && !BackgroundMailScheduler.foreground) {
                JSArray batch = MailNotifications.claimPendingActions(context, CLAIM_LEASE_MS);
                if (batch.length() == 0) break;

                boolean progressed = false;
                for (int i = 0; i < batch.length(); i++) {
                    JSONObject item = batch.optJSONObject(i);
                    if (item == null) continue;
                    String id = item.optString("id", "");
                    String action = item.optString("action", "");
                    long createdAt = item.optLong("createdAt", 0L);

                    if (isStopped() || BackgroundMailScheduler.foreground) {
                        handOffOrRelease(id);
                        // Release or hand off any remaining claimed items in this batch so none are stranded.
                        for (int j = i + 1; j < batch.length(); j++) {
                            JSONObject rest = batch.optJSONObject(j);
                            if (rest != null) handOffOrRelease(rest.optString("id", ""));
                        }
                        return BackgroundMailScheduler.foreground ? Result.success() : Result.retry();
                    }

                    ExecutionStatus status = executeAction(item, deviceKey);
                    long now = System.currentTimeMillis();
                    switch (status) {
                        case SUCCESS:
                            MailNotifications.acknowledgePendingAction(context, id);
                            progressed = true;
                            if (!BackgroundMailScheduler.foreground && NotificationActionRules.shouldShowBackgroundToast(createdAt, now)) {
                                MailNotifications.showActionToast(context, action, MailNotifications.TOAST_OUTCOME_SUCCESS);
                            }
                            break;
                        case FAILED:
                            MailNotifications.acknowledgePendingAction(context, id);
                            progressed = true;
                            if (!BackgroundMailScheduler.foreground && NotificationActionRules.shouldShowBackgroundToast(createdAt, now)) {
                                MailNotifications.showActionToast(context, action, MailNotifications.TOAST_OUTCOME_FAILED);
                            }
                            break;
                        case RETRY:
                            MailNotifications.releasePendingAction(context, id);
                            shouldRetry = true;
                            break;
                        case DEFERRED_TO_JS:
                            MailNotifications.releasePendingAction(context, id);
                            break;
                    }
                }
                if (!progressed) break;
            }

            return (shouldRetry && !BackgroundMailScheduler.foreground) ? Result.retry() : Result.success();
        }
    }

    private void handOffOrRelease(String actionId) {
        if (actionId == null || actionId.isEmpty()) return;
        if (SuiteMailPlugin.canDeliverLiveToForeground()) {
            com.getcapacitor.JSObject payload = MailNotifications.handOffPendingActionToJs(context, actionId, 120_000L);
            if (payload != null) {
                android.util.Log.i("SuiteMailDb", "NotificationActionWorker handed action " + actionId + " to foreground JS");
                try {
                    CrashReporter.recordBreadcrumb(context, "bg_fg_handoff", "NotificationActionWorker -> JS (" + actionId + ")");
                } catch (Throwable ignored) {}
                SuiteMailPlugin.deliverNotificationAction(payload);
                return;
            }
        }
        MailNotifications.releasePendingAction(context, actionId);
    }

    private ExecutionStatus executeAction(JSONObject item, byte[] deviceKey) {
        String action = item.optString("action", "");
        JSONObject ctx = item.optJSONObject("context");
        String accountId = ctx != null ? ctx.optString("accountId", "").trim() : "";
        String threadId = ctx != null ? ctx.optString("threadId", "").trim() : "";
        if (accountId.isEmpty() || threadId.isEmpty()) {
            return ExecutionStatus.FAILED;
        }

        JSONObject account;
        try {
            JSONArray rows = AppDatabase.select(
                context,
                "SELECT id, email, provider, imap_host, imap_port, imap_security, imap_username, imap_password, "
                    + "smtp_host, smtp_port, smtp_security, "
                    + "auth_method, oauth_provider, oauth_client_id, oauth_client_secret, oauth_tenant, "
                    + "access_token, refresh_token, token_expires_at, accept_invalid_certs "
                    + "FROM accounts WHERE id = $1 AND is_active = 1 LIMIT 1",
                accountId
            );
            if (rows.length() == 0) return ExecutionStatus.FAILED;
            account = rows.getJSONObject(0);
        } catch (Exception e) {
            android.util.Log.w(TAG, "Could not load account " + accountId + " for notification action", e);
            return ExecutionStatus.RETRY;
        }

        String provider = AppDatabase.string(account, "provider");
        if ("unsubscribe".equals(action)) {
            return executeUnsubscribeAction(account, provider, ctx, deviceKey);
        }
        if ("gmail_api".equals(provider)) {
            return executeGmailAction(account, item, ctx);
        }
        if ("imap".equals(provider)) {
            return executeImapAction(account, item, ctx, deviceKey);
        }
        if ("msgraph".equals(provider) || "ews".equals(provider)) {
            return executeMicrosoftAction(account, provider, item, ctx, deviceKey);
        }
        return ExecutionStatus.DEFERRED_TO_JS;
    }

    private ExecutionStatus executeUnsubscribeAction(JSONObject account, String provider, JSONObject ctx, byte[] deviceKey) {
        String accountId = AppDatabase.string(account, "id");
        String email = AppDatabase.string(account, "email");
        String threadId = ctx.optString("threadId", "").trim();
        String listUnsubscribe = ctx.optString("listUnsubscribe", "").trim();
        String listUnsubscribePost = ctx.optString("listUnsubscribePost", "").trim();
        String fromAddress = ctx.optString("fromAddress", "").trim();
        String fromName = "";

        if (listUnsubscribe.isEmpty() || fromAddress.isEmpty()) {
            try {
                JSONArray rows = AppDatabase.select(
                    context,
                    "SELECT list_unsubscribe, list_unsubscribe_post, from_address, from_name FROM messages "
                        + "WHERE account_id = $1 AND thread_id = $2 AND list_unsubscribe IS NOT NULL "
                        + "ORDER BY date DESC LIMIT 1",
                    accountId, threadId
                );
                if (rows.length() > 0) {
                    JSONObject row = rows.getJSONObject(0);
                    if (listUnsubscribe.isEmpty()) listUnsubscribe = AppDatabase.string(row, "list_unsubscribe");
                    if (listUnsubscribePost.isEmpty()) listUnsubscribePost = AppDatabase.string(row, "list_unsubscribe_post");
                    if (fromAddress.isEmpty()) fromAddress = AppDatabase.string(row, "from_address");
                    fromName = AppDatabase.string(row, "from_name");
                }
            } catch (Exception ignored) {}
        }

        NotificationActionRules.UnsubscribeTarget target =
            NotificationActionRules.parseUnsubscribe(listUnsubscribe, listUnsubscribePost);
        if (!target.hasActionableTarget()) return ExecutionStatus.FAILED;

        boolean transientHttpFailure = false;
        if (target.canRunOneClickPost()) {
            try {
                HttpURLConnection conn = (HttpURLConnection) new URL(target.httpUrl).openConnection();
                conn.setRequestMethod("POST");
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(10_000);
                conn.setReadTimeout(10_000);
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
                byte[] payload = "List-Unsubscribe=One-Click".getBytes(StandardCharsets.UTF_8);
                conn.setFixedLengthStreamingMode(payload.length);
                try (OutputStream out = conn.getOutputStream()) {
                    out.write(payload);
                }
                int status = conn.getResponseCode();
                conn.disconnect();
                if (status >= 200 && status < 300) {
                    recordUnsubscribeSuccess(accountId, threadId, fromAddress, fromName, "http_post", target.httpUrl);
                    bestEffortArchiveAfterUnsubscribe(account, provider, ctx, deviceKey);
                    return ExecutionStatus.SUCCESS;
                }
                if (status == 429 || status == 408 || (status >= 500 && status < 600)) {
                    transientHttpFailure = true;
                }
            } catch (IOException io) {
                transientHttpFailure = true;
            }
        }

        if (target.mailtoAddress != null) {
            String[] mailto = NotificationActionRules.parseMailtoUnsubscribe(target.mailtoAddress);
            if (mailto != null && "gmail_api".equals(provider) && email != null && !email.isEmpty()) {
                try {
                    String domain = email.contains("@") ? email.substring(email.indexOf('@') + 1) : "suitemail.local";
                    NotificationActionRules.ReplyTarget sendTarget =
                        new NotificationActionRules.ReplyTarget(mailto[0], mailto[1], null, null);
                    String mime = NotificationActionRules.buildReplyMime(
                        email, sendTarget, "unsubscribe", null, domain, System.currentTimeMillis(), UUID.randomUUID().toString()
                    );
                    JSONObject body = new JSONObject().put("raw", NotificationActionRules.base64Url(mime));
                    HttpResponse sendResp = gmailRequest(email, "/messages/send", "POST", body.toString());
                    if (sendResp.status >= 200 && sendResp.status < 300) {
                        recordUnsubscribeSuccess(accountId, threadId, fromAddress, fromName, "mailto", target.mailtoAddress);
                        bestEffortArchiveAfterUnsubscribe(account, provider, ctx, deviceKey);
                        return ExecutionStatus.SUCCESS;
                    }
                    return ExecutionStatus.FAILED;
                } catch (TransientAuthException transientErr) {
                    return ExecutionStatus.RETRY;
                } catch (Exception ignored) {
                    return ExecutionStatus.FAILED;
                }
            }
            if (mailto != null) {
                return ExecutionStatus.DEFERRED_TO_JS;
            }
        }

        return transientHttpFailure ? ExecutionStatus.RETRY : ExecutionStatus.FAILED;
    }

    private void recordUnsubscribeSuccess(
        String accountId,
        String threadId,
        String fromAddress,
        String fromName,
        String method,
        String url
    ) {
        if (fromAddress == null || fromAddress.isEmpty()) return;
        try {
            long nowSec = System.currentTimeMillis() / 1000L;
            AppDatabase.transaction(
                context,
                new Object[]{
                    "INSERT INTO unsubscribe_actions (id, account_id, thread_id, from_address, from_name, method, unsubscribe_url, status, unsubscribed_at) "
                        + "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) "
                        + "ON CONFLICT(account_id, from_address) DO UPDATE SET "
                        + "status = $8, unsubscribed_at = $9, method = $6, thread_id = $3",
                    UUID.randomUUID().toString(),
                    accountId,
                    threadId,
                    fromAddress.trim().toLowerCase(Locale.US),
                    (fromName == null || fromName.isEmpty()) ? null : fromName,
                    method,
                    url,
                    "unsubscribed",
                    nowSec
                }
            );
        } catch (Exception ignored) {}
    }

    private void bestEffortArchiveAfterUnsubscribe(JSONObject account, String provider, JSONObject ctx, byte[] deviceKey) {
        try {
            JSONObject archiveItem = new JSONObject().put("action", "archive");
            if ("gmail_api".equals(provider)) {
                executeGmailAction(account, archiveItem, ctx);
            } else if ("imap".equals(provider)) {
                executeImapAction(account, archiveItem, ctx, deviceKey);
            } else if ("msgraph".equals(provider) || "ews".equals(provider)) {
                executeMicrosoftAction(account, provider, archiveItem, ctx, deviceKey);
            }
        } catch (Exception ignored) {}
    }

    private ExecutionStatus executeGmailAction(JSONObject account, JSONObject item, JSONObject ctx) {
        String accountId = AppDatabase.string(account, "id");
        String email = AppDatabase.string(account, "email");
        String action = item.optString("action", "");
        String threadId = ctx.optString("threadId", "").trim();
        if (email == null || email.isEmpty()) return ExecutionStatus.FAILED;

        try {
            String labelToRemove = NotificationActionRules.labelToRemove(action);
            if (labelToRemove != null) {
                String body = new JSONObject()
                    .put("removeLabelIds", new JSONArray().put(labelToRemove))
                    .toString();
                HttpResponse response = gmailRequest(email, threadPath(threadId) + "/modify", "POST", body);
                String outcome = NotificationActionRules.outcomeForHttpStatus(response.status, false);
                if (MailNotifications.TOAST_OUTCOME_SUCCESS.equals(outcome)) {
                    applyLocalDbSuccess(accountId, threadId, action);
                    mailStore.removeLabel(accountId, threadId, labelToRemove);
                    return ExecutionStatus.SUCCESS;
                }
                return MailNotifications.TOAST_OUTCOME_QUEUED.equals(outcome)
                    ? ExecutionStatus.RETRY
                    : ExecutionStatus.FAILED;
            }

            if ("reply".equals(action)) {
                String replyText = item.optString("replyText", "").trim();
                if (replyText.isEmpty()) return ExecutionStatus.FAILED;

                String metadataPath = threadPath(threadId)
                    + "?format=metadata"
                    + "&metadataHeaders=Message-ID"
                    + "&metadataHeaders=References"
                    + "&metadataHeaders=Subject"
                    + "&metadataHeaders=From"
                    + "&metadataHeaders=Reply-To";
                HttpResponse threadResp = gmailRequest(email, metadataPath, "GET", null);
                if (threadResp.status < 200 || threadResp.status >= 300) {
                    String outcome = NotificationActionRules.outcomeForHttpStatus(threadResp.status, false);
                    return MailNotifications.TOAST_OUTCOME_QUEUED.equals(outcome)
                        ? ExecutionStatus.RETRY
                        : ExecutionStatus.FAILED;
                }

                JSONObject threadJson = new JSONObject(threadResp.body);
                NotificationActionRules.ReplyTarget target = NotificationActionRules.replyTarget(
                    threadJson,
                    email,
                    ctx.optString("fromAddress", ""),
                    ctx.optString("subject", "")
                );
                if (target == null) return ExecutionStatus.FAILED;

                String signatureHtml = loadDefaultSignature(accountId);
                String domain = email.contains("@") ? email.substring(email.lastIndexOf('@') + 1) : "suitemail.local";
                String mime = NotificationActionRules.buildReplyMime(
                    email,
                    target,
                    replyText,
                    signatureHtml,
                    domain,
                    System.currentTimeMillis(),
                    UUID.randomUUID().toString()
                );
                String sendBody = new JSONObject()
                    .put("raw", NotificationActionRules.base64Url(mime))
                    .put("threadId", threadId)
                    .toString();

                HttpResponse sendResp;
                try {
                    sendResp = gmailRequest(email, "/messages/send", "POST", sendBody);
                } catch (TransientAuthException e) {
                    return ExecutionStatus.RETRY;
                } catch (IOException e) {
                    android.util.Log.w(TAG, "Gmail reply send failed", e);
                    return ExecutionStatus.FAILED;
                }

                String outcome = NotificationActionRules.outcomeForHttpStatus(sendResp.status, true);
                if (MailNotifications.TOAST_OUTCOME_SUCCESS.equals(outcome)) {
                    try {
                        String readBody = new JSONObject()
                            .put("removeLabelIds", new JSONArray().put("UNREAD"))
                            .toString();
                        gmailRequest(email, threadPath(threadId) + "/modify", "POST", readBody);
                        applyLocalDbSuccess(accountId, threadId, "mark_read");
                        mailStore.removeLabel(accountId, threadId, "UNREAD");
                    } catch (Exception ignored) {
                        // Best-effort mark as read after replying.
                    }
                    return ExecutionStatus.SUCCESS;
                }
                return ExecutionStatus.FAILED;
            }
            return ExecutionStatus.FAILED;
        } catch (IOException e) {
            android.util.Log.w(TAG, "Transient failure running Gmail notification action " + action, e);
            return ExecutionStatus.RETRY;
        } catch (Exception e) {
            android.util.Log.w(TAG, "Failed running Gmail notification action " + action, e);
            return ExecutionStatus.FAILED;
        }
    }

    private JSONObject buildImapOrSmtpConfig(JSONObject account, byte[] deviceKey, boolean smtp) throws Exception {
        String accountEmail = AppDatabase.string(account, "email");
        String host = AppDatabase.string(account, smtp ? "smtp_host" : "imap_host");
        if (host == null || host.isEmpty()) return null;
        String authMethod = "oauth2".equals(AppDatabase.string(account, "auth_method")) ? "oauth2" : "password";
        String password = "oauth2".equals(authMethod)
            ? BackgroundMailWorker.ensureOAuthToken(context, account, deviceKey)
            : BackgroundMailWorker.decryptWithKey(AppDatabase.string(account, "imap_password"), deviceKey);
        if (password == null) password = "";
        String username = AppDatabase.string(account, "imap_username");
        if (username == null || username.isEmpty()) username = accountEmail;
        int defaultPort = smtp ? 465 : 993;
        return new JSONObject()
            .put("host", host)
            .put("port", account.optInt(smtp ? "smtp_port" : "imap_port", defaultPort))
            .put("security", BackgroundMailWorker.mapImapSecurity(AppDatabase.string(account, smtp ? "smtp_security" : "imap_security")))
            .put("username", username)
            .put("password", password)
            .put("auth_method", authMethod)
            .put("accept_invalid_certs", account.optInt("accept_invalid_certs", 0) != 0);
    }

    private ExecutionStatus executeImapAction(JSONObject account, JSONObject item, JSONObject ctx, byte[] deviceKey) {
        String action = item.optString("action", "");
        String accountId = AppDatabase.string(account, "id");
        String accountEmail = AppDatabase.string(account, "email");
        String threadId = ctx.optString("threadId", "").trim();

        try {
            if ("mark_read".equals(action)) {
                JSONObject config = buildImapOrSmtpConfig(account, deviceKey, false);
                if (config == null) return ExecutionStatus.FAILED;
                Map<String, List<Integer>> byFolder = resolveImapMessageRefs(accountId, threadId, ctx.optString("messageId", ""));
                if (byFolder.isEmpty()) return ExecutionStatus.DEFERRED_TO_JS;
                ExecutionStatus flagStatus = setImapSeen(config, byFolder);
                if (flagStatus == ExecutionStatus.SUCCESS) {
                    applyLocalDbSuccess(accountId, threadId, "mark_read");
                }
                return flagStatus;
            }

            if ("archive".equals(action)) {
                JSONObject config = buildImapOrSmtpConfig(account, deviceKey, false);
                if (config == null || accountEmail == null || accountEmail.isEmpty()) return ExecutionStatus.FAILED;
                List<String> updatedLabels = resolveArchivedLabels(accountId, threadId);
                ExecutionStatus sidecarStatus = pushImapSidecarLabels(config, accountEmail, threadId, updatedLabels);
                if (sidecarStatus != ExecutionStatus.SUCCESS) return sidecarStatus;
                applyLocalDbSuccess(accountId, threadId, "imap_archive");
                return ExecutionStatus.SUCCESS;
            }

            if ("reply".equals(action)) {
                String replyText = item.optString("replyText", "").trim();
                if (replyText.isEmpty() || accountEmail == null || accountEmail.isEmpty()) return ExecutionStatus.FAILED;
                JSONObject smtpConfig = buildImapOrSmtpConfig(account, deviceKey, true);
                if (smtpConfig == null) return ExecutionStatus.FAILED;
                NotificationActionRules.ReplyTarget target = resolveLocalReplyTarget(accountId, threadId, ctx);
                if (target == null) return ExecutionStatus.FAILED;
                String rawBase64Url = buildReplyBase64Url(accountId, accountEmail, target, replyText);
                JSONObject sendArgs = new JSONObject()
                    .put("config", smtpConfig)
                    .put("raw_email", rawBase64Url);
                JSONObject reply = new JSONObject(SuiteMailPlugin.coreCall(context, "smtp_send_email", sendArgs));
                if (reply.has("error")) {
                    android.util.Log.w(TAG, "SMTP notification reply failed: " + reply.optString("error"));
                    return ExecutionStatus.FAILED;
                }
                try {
                    JSONObject imapConfig = buildImapOrSmtpConfig(account, deviceKey, false);
                    Map<String, List<Integer>> byFolder = resolveImapMessageRefs(accountId, threadId, ctx.optString("messageId", ""));
                    if (imapConfig != null && !byFolder.isEmpty()) {
                        setImapSeen(imapConfig, byFolder);
                    }
                    applyLocalDbSuccess(accountId, threadId, "mark_read");
                } catch (Exception ignored) {}
                return ExecutionStatus.SUCCESS;
            }

            return ExecutionStatus.FAILED;
        } catch (BackgroundMailWorker.Reconnect e) {
            return ExecutionStatus.FAILED;
        } catch (Exception e) {
            android.util.Log.w(TAG, "Failed running IMAP " + action + " notification action", e);
            return "reply".equals(action) ? ExecutionStatus.FAILED : ExecutionStatus.RETRY;
        }
    }

    private ExecutionStatus setImapSeen(JSONObject config, Map<String, List<Integer>> byFolder) throws Exception {
        for (Map.Entry<String, List<Integer>> entry : byFolder.entrySet()) {
            JSONArray uids = new JSONArray();
            for (Integer uid : entry.getValue()) uids.put(uid);
            JSONObject args = new JSONObject()
                .put("config", config)
                .put("folder", entry.getKey())
                .put("uids", uids)
                .put("flags", new JSONArray().put("Seen"))
                .put("add", true);
            JSONObject reply = new JSONObject(SuiteMailPlugin.coreCall(context, "imap_set_flags", args));
            if (reply.has("error")) {
                String err = reply.optString("error", "");
                return isAuthError(err) ? ExecutionStatus.FAILED : ExecutionStatus.RETRY;
            }
        }
        return ExecutionStatus.SUCCESS;
    }

    private List<String> resolveArchivedLabels(String accountId, String threadId) {
        List<String> labels = new ArrayList<>();
        try {
            JSONArray rows = AppDatabase.select(
                context,
                "SELECT label_id FROM thread_labels WHERE account_id = $1 AND thread_id = $2",
                accountId, threadId
            );
            for (int i = 0; i < rows.length(); i++) {
                String labelId = AppDatabase.string(rows.getJSONObject(i), "label_id");
                if (labelId != null && !labelId.isEmpty() && !"INBOX".equals(labelId) && !labels.contains(labelId)) {
                    labels.add(labelId);
                }
            }
        } catch (Exception ignored) {}
        if (!labels.contains("archive")) labels.add("archive");
        return labels;
    }

    private ExecutionStatus pushImapSidecarLabels(
        JSONObject config,
        String accountEmail,
        String threadId,
        List<String> labels
    ) throws Exception {
        JSONObject listReply = new JSONObject(SuiteMailPlugin.coreCall(
            context, "imap_list_folders", new JSONObject().put("config", config)
        ));
        if (listReply.has("error")) {
            return isAuthError(listReply.optString("error", "")) ? ExecutionStatus.FAILED : ExecutionStatus.RETRY;
        }
        JSONArray folders = listReply.optJSONArray("value");
        String sidecarFolder = null;
        boolean hasProtonFolders = false;
        boolean hasProtonLabels = false;
        String delimiter = "/";
        if (folders != null) {
            for (int i = 0; i < folders.length(); i++) {
                JSONObject f = folders.optJSONObject(i);
                if (f == null) continue;
                String rawPath = f.optString("raw_path", "");
                String path = f.optString("path", "");
                String name = f.optString("name", "");
                if (i == 0 && !f.optString("delimiter", "").isEmpty()) {
                    delimiter = f.optString("delimiter", "/");
                }
                if ("Folders".equals(rawPath)) hasProtonFolders = true;
                if ("Labels".equals(rawPath)) hasProtonLabels = true;
                if (NotificationActionRules.isSidecarFolder(path) || NotificationActionRules.isSidecarFolder(name)) {
                    sidecarFolder = !rawPath.isEmpty() ? rawPath : path;
                    break;
                }
            }
        }
        if (sidecarFolder == null) {
            sidecarFolder = (hasProtonFolders && hasProtonLabels) ? ("Folders" + delimiter + ".metadata") : ".metadata";
            // Best-effort create; server may report already-exists.
            SuiteMailPlugin.coreCall(
                context, "imap_create_folder",
                new JSONObject().put("config", config).put("folder", sidecarFolder)
            );
        }
        String sidecarMime = NotificationActionRules.buildSidecarEmail(
            accountEmail, threadId, labels, System.currentTimeMillis()
        );
        JSONObject appendArgs = new JSONObject()
            .put("config", config)
            .put("folder", sidecarFolder)
            .put("flags", "(\\Seen)")
            .put("raw_message", NotificationActionRules.base64Url(sidecarMime));
        JSONObject appendReply = new JSONObject(SuiteMailPlugin.coreCall(context, "imap_append_message", appendArgs));
        if (appendReply.has("error")) {
            return isAuthError(appendReply.optString("error", "")) ? ExecutionStatus.FAILED : ExecutionStatus.RETRY;
        }
        return ExecutionStatus.SUCCESS;
    }

    private ExecutionStatus executeMicrosoftAction(
        JSONObject account,
        String provider,
        JSONObject item,
        JSONObject ctx,
        byte[] deviceKey
    ) {
        String action = item.optString("action", "");
        String accountId = AppDatabase.string(account, "id");
        String accountEmail = AppDatabase.string(account, "email");
        String threadId = ctx.optString("threadId", "").trim();
        boolean isEws = "ews".equals(provider);

        try {
            String token = BackgroundMailWorker.ensureOAuthToken(context, account, deviceKey);
            if (token == null || token.isEmpty()) return ExecutionStatus.FAILED;

            if ("mark_read".equals(action) || "archive".equals(action)) {
                Set<String> messageIds = resolveDbMessageIds(accountId, threadId);
                String contextMessageId = ctx.optString("messageId", "").trim();
                if (!contextMessageId.isEmpty()) messageIds.add(contextMessageId);
                if (messageIds.isEmpty()) return ExecutionStatus.DEFERRED_TO_JS;

                String cmd;
                if ("mark_read".equals(action)) {
                    cmd = isEws ? "ews_update_flags" : "msgraph_update_flags";
                } else {
                    cmd = isEws ? "ews_move_message" : "msgraph_move_message";
                }
                for (String messageId : messageIds) {
                    JSONObject args = new JSONObject()
                        .put("token", token)
                        .put("messageId", messageId);
                    if (isEws) args.put("anchor", accountEmail);
                    if ("mark_read".equals(action)) {
                        args.put("isRead", true);
                    } else {
                        args.put("destination", "archive");
                    }
                    JSONObject reply = new JSONObject(SuiteMailPlugin.coreCall(context, cmd, args));
                    if (reply.has("error")) {
                        String err = reply.optString("error", "");
                        return isAuthError(err) ? ExecutionStatus.FAILED : ExecutionStatus.RETRY;
                    }
                }
                applyLocalDbSuccess(accountId, threadId, action);
                return ExecutionStatus.SUCCESS;
            }

            if ("reply".equals(action)) {
                String replyText = item.optString("replyText", "").trim();
                if (replyText.isEmpty() || accountEmail == null || accountEmail.isEmpty()) return ExecutionStatus.FAILED;
                NotificationActionRules.ReplyTarget target = resolveLocalReplyTarget(accountId, threadId, ctx);
                if (target == null) return ExecutionStatus.FAILED;
                String rawBase64Url = buildReplyBase64Url(accountId, accountEmail, target, replyText);
                JSONObject sendArgs = new JSONObject()
                    .put("token", token)
                    .put("rawBase64Url", rawBase64Url);
                if (isEws) sendArgs.put("anchor", accountEmail);
                String sendCmd = isEws ? "ews_send_mime" : "msgraph_send_mime";
                JSONObject reply = new JSONObject(SuiteMailPlugin.coreCall(context, sendCmd, sendArgs));
                if (reply.has("error")) {
                    android.util.Log.w(TAG, provider + " notification reply failed: " + reply.optString("error"));
                    return ExecutionStatus.FAILED;
                }
                try {
                    Set<String> messageIds = resolveDbMessageIds(accountId, threadId);
                    String contextMessageId = ctx.optString("messageId", "").trim();
                    if (!contextMessageId.isEmpty()) messageIds.add(contextMessageId);
                    String flagCmd = isEws ? "ews_update_flags" : "msgraph_update_flags";
                    for (String messageId : messageIds) {
                        JSONObject flagArgs = new JSONObject()
                            .put("token", token)
                            .put("messageId", messageId)
                            .put("isRead", true);
                        if (isEws) flagArgs.put("anchor", accountEmail);
                        SuiteMailPlugin.coreCall(context, flagCmd, flagArgs);
                    }
                    applyLocalDbSuccess(accountId, threadId, "mark_read");
                } catch (Exception ignored) {}
                return ExecutionStatus.SUCCESS;
            }

            return ExecutionStatus.FAILED;
        } catch (BackgroundMailWorker.Reconnect e) {
            return ExecutionStatus.FAILED;
        } catch (Exception e) {
            android.util.Log.w(TAG, "Failed running " + provider + " " + action + " notification action", e);
            return "reply".equals(action) ? ExecutionStatus.FAILED : ExecutionStatus.RETRY;
        }
    }

    private NotificationActionRules.ReplyTarget resolveLocalReplyTarget(String accountId, String threadId, JSONObject ctx) {
        JSONObject lastMessage = null;
        try {
            JSONArray rows = AppDatabase.select(
                context,
                "SELECT reply_to, from_address, subject, message_id_header, references_header "
                    + "FROM messages WHERE account_id = $1 AND thread_id = $2 ORDER BY date DESC LIMIT 1",
                accountId, threadId
            );
            if (rows.length() > 0) lastMessage = rows.getJSONObject(0);
        } catch (Exception ignored) {}
        return NotificationActionRules.replyTargetFromDbOrContext(
            lastMessage,
            ctx.optString("fromAddress", ""),
            ctx.optString("subject", "")
        );
    }

    private String buildReplyBase64Url(
        String accountId,
        String accountEmail,
        NotificationActionRules.ReplyTarget target,
        String replyText
    ) {
        String signatureHtml = loadDefaultSignature(accountId);
        String domain = accountEmail.contains("@")
            ? accountEmail.substring(accountEmail.lastIndexOf('@') + 1)
            : "suitemail.local";
        String mime = NotificationActionRules.buildReplyMime(
            accountEmail,
            target,
            replyText,
            signatureHtml,
            domain,
            System.currentTimeMillis(),
            UUID.randomUUID().toString()
        );
        return NotificationActionRules.base64Url(mime);
    }

    private Map<String, List<Integer>> resolveImapMessageRefs(String accountId, String threadId, String contextMessageId) {
        Map<String, List<Integer>> grouped = new LinkedHashMap<>();
        Set<String> seen = new LinkedHashSet<>();

        for (String id : resolveDbMessageIds(accountId, threadId)) {
            addImapRef(grouped, seen, NotificationActionRules.parseImapMessageRef(id, accountId));
        }
        addImapRef(grouped, seen, NotificationActionRules.parseImapMessageRef(contextMessageId, accountId));
        addImapRef(grouped, seen, NotificationActionRules.parseImapMessageRef(threadId, accountId));
        return grouped;
    }

    private static void addImapRef(
        Map<String, List<Integer>> grouped,
        Set<String> seen,
        NotificationActionRules.ImapMessageRef ref
    ) {
        if (ref == null) return;
        String key = ref.folder + ":" + ref.uid;
        if (!seen.add(key)) return;
        List<Integer> uids = grouped.get(ref.folder);
        if (uids == null) {
            uids = new ArrayList<>();
            grouped.put(ref.folder, uids);
        }
        uids.add(ref.uid);
    }

    private Set<String> resolveDbMessageIds(String accountId, String threadId) {
        Set<String> ids = new LinkedHashSet<>();
        try {
            JSONArray rows = AppDatabase.select(
                context,
                "SELECT id FROM messages WHERE account_id = $1 AND thread_id = $2",
                accountId,
                threadId
            );
            for (int i = 0; i < rows.length(); i++) {
                String id = AppDatabase.string(rows.getJSONObject(i), "id");
                if (id != null && !id.isEmpty()) ids.add(id);
            }
        } catch (Exception ignored) {}
        return ids;
    }

    private void applyLocalDbSuccess(String accountId, String threadId, String action) {
        if (BackgroundMailScheduler.foreground) {
            android.util.Log.w("SuiteMailDb", "NotificationActionWorker skipped local DB write for " + action + " because app is foreground");
            try {
                CrashReporter.recordBreadcrumb(context, "bg_fg_guard", "NotificationActionWorker skipped DB write (" + action + ")");
            } catch (Throwable ignored) {}
            return;
        }
        try {
            if ("mark_read".equals(action)) {
                AppDatabase.transaction(
                    context,
                    new Object[]{"UPDATE threads SET is_read = 1 WHERE account_id = $1 AND id = $2", accountId, threadId},
                    new Object[]{"UPDATE messages SET is_read = 1 WHERE account_id = $1 AND thread_id = $2", accountId, threadId}
                );
            } else if ("archive".equals(action)) {
                AppDatabase.transaction(
                    context,
                    new Object[]{"DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'INBOX'", accountId, threadId}
                );
            } else if ("imap_archive".equals(action)) {
                AppDatabase.transaction(
                    context,
                    new Object[]{"DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'INBOX'", accountId, threadId},
                    new Object[]{"INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, 'archive')", accountId, threadId}
                );
            }
        } catch (Exception e) {
            android.util.Log.w(TAG, "Local DB update after background " + action + " failed", e);
        }
    }

    private String loadDefaultSignature(String accountId) {
        try {
            JSONArray rows = AppDatabase.select(
                context,
                "SELECT body_html FROM signatures WHERE account_id = $1 AND is_default = 1 LIMIT 1",
                accountId
            );
            if (rows.length() > 0) {
                return AppDatabase.string(rows.getJSONObject(0), "body_html");
            }
        } catch (Exception ignored) {}
        return null;
    }

    private static boolean isAuthError(String err) {
        if (err == null) return false;
        String lower = err.toLowerCase(Locale.US);
        return lower.contains("401") || lower.contains("403")
            || lower.contains("unauthorized") || lower.contains("auth") || lower.contains("login");
    }

    private boolean debuggable() {
        return (context.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
    }

    private String gmailToken(String email, String invalidToken) throws TransientAuthException {
        SharedPreferences prefs = BackgroundMailScheduler.prefs(context);
        if (debuggable() && prefs.contains(BackgroundMailWorker.DEBUG_ACCESS_TOKEN)) {
            return prefs.getString(BackgroundMailWorker.DEBUG_ACCESS_TOKEN, "");
        }
        try {
            if (invalidToken != null) {
                Tasks.await(
                    Identity.getAuthorizationClient(context)
                        .clearToken(ClearTokenRequest.builder().setToken(invalidToken).build()),
                    20,
                    TimeUnit.SECONDS
                );
            }
            AuthorizationRequest request = AuthorizationRequest.builder()
                .setAccount(new Account(email, "com.google"))
                .setRequestedScopes(Collections.singletonList(new Scope(GoogleAccountsPlugin.MAIL_SCOPE)))
                .build();
            AuthorizationResult result = Tasks.await(
                Identity.getAuthorizationClient(context).authorize(request),
                30,
                TimeUnit.SECONDS
            );
            if (result.hasResolution() || result.getAccessToken() == null) {
                throw new TransientAuthException("Gmail authorization requires user interaction", null);
            }
            return result.getAccessToken();
        } catch (TransientAuthException e) {
            throw e;
        } catch (Exception e) {
            throw new TransientAuthException("Could not obtain Gmail access token", e);
        }
    }

    private HttpResponse gmailRequest(String email, String path, String method, String jsonBody) throws IOException {
        String token = gmailToken(email, null);
        HttpResponse response = executeHttp(path, method, token, jsonBody);
        if (response.status == 401) {
            token = gmailToken(email, token);
            response = executeHttp(path, method, token, jsonBody);
        }
        return response;
    }

    private HttpResponse executeHttp(String path, String method, String token, String jsonBody) throws IOException {
        SharedPreferences prefs = BackgroundMailScheduler.prefs(context);
        String base = debuggable() ? prefs.getString(BackgroundMailWorker.DEBUG_GMAIL_URL, GMAIL_URL) : GMAIL_URL;
        HttpURLConnection connection = (HttpURLConnection) new URL(base + path).openConnection();
        connection.setConnectTimeout(15_000);
        connection.setReadTimeout(25_000);
        connection.setInstanceFollowRedirects(false);
        connection.setRequestMethod(method);
        connection.setRequestProperty("Authorization", "Bearer " + token);
        if (jsonBody != null) {
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
            byte[] bytes = jsonBody.getBytes(StandardCharsets.UTF_8);
            connection.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream out = connection.getOutputStream()) {
                out.write(bytes);
            }
        }
        try {
            int status = connection.getResponseCode();
            InputStream stream = status < 400 ? connection.getInputStream() : connection.getErrorStream();
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            if (stream != null) {
                try (InputStream input = stream) {
                    byte[] buffer = new byte[8192];
                    int count;
                    while ((count = input.read(buffer)) != -1) {
                        bytes.write(buffer, 0, count);
                    }
                }
            }
            return new HttpResponse(status, bytes.toString("UTF-8"));
        } finally {
            connection.disconnect();
        }
    }

    private static String threadPath(String threadId) throws Exception {
        return "/threads/" + URLEncoder.encode(threadId, "UTF-8").replace("+", "%20");
    }
}
