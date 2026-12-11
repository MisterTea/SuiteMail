package com.suitemail.app;

import android.content.Intent;
import android.net.Uri;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Logger;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.lang.ref.WeakReference;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(name = "SuiteMail")
public class SuiteMailPlugin extends Plugin {
    static { System.loadLibrary("supermail_android"); }
    private static native String nativeCall(String command, String arguments);
    private static volatile WeakReference<SuiteMailPlugin> activeInstance = new WeakReference<>(null);
    private OAuthLoginDialog oauthLogin;
    private StartupTelemetry startupTelemetry;
    private final AiCoreBridge aiCore = AiCoreBridge.INSTANCE;
    private final ExecutorService executor = Executors.newCachedThreadPool();

    private static final Object DATABASE = new Object();
    private static volatile boolean databaseReady = false;

    private static void initDatabase(android.content.Context context) throws Exception {
        synchronized (DATABASE) {
            if (databaseReady) return;
            JSObject args = new JSObject();
            args.put("path", context.getFilesDir().getAbsolutePath() + "/suitemail.db");
            JSObject result = new JSObject(nativeCall("db_init", args.toString()));
            if (result.has("error")) throw new IllegalStateException(result.getString("error"));
            databaseReady = true;
        }
    }

    /**
     * Raw database command on the app's own Rust connection, initializing it first when WorkManager
     * cold-started this process without the WebView. Use AppDatabase instead of calling this directly.
     */
    static String databaseCall(android.content.Context context, String command, String args) throws Exception {
        initDatabase(context);
        return nativeCall(command, args);
    }

    static void stopIdleWatchers() {
        nativeCall("imap_idle_stop_all", "{}");
    }

    /** Calls any Rust core command from native background workers, configuring Proton Bridge if needed. */
    static String coreCall(android.content.Context context, String command, org.json.JSONObject args) throws Exception {
        if (command.startsWith("imap_") || command.startsWith("smtp_")) {
            org.json.JSONObject config = args.optJSONObject("config");
            if (config != null && ProtonBridge.isEmbeddedHost(config.optString("host"))) {
                JSObject jsConfig = JSObject.fromJSONObject(config);
                ProtonBridge.configure(context, jsConfig, command.startsWith("smtp_"));
                args.put("config", jsConfig);
            }
        }
        return nativeCall(command, args.toString());
    }

    @Override public void load() {
        activeInstance = new WeakReference<>(this);
        startupTelemetry = StartupTelemetry.forProcess(getContext());
        try {
            initDatabase(getContext());
        } catch (Exception e) {
            startupTelemetry.record(false);
            throw new IllegalStateException("Cannot initialize SuiteMail database", e);
        }
        if (getActivity() != null) {
            deliverNotificationIntent(getActivity().getIntent());
        }
    }

    @Override protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        deliverNotificationIntent(intent);
    }

    private void deliverNotificationIntent(Intent intent) {
        if (intent == null || !intent.hasExtra(MailNotifications.EXTRA_NOTIFICATION_CONTEXT)) return;
        String raw = intent.getStringExtra(MailNotifications.EXTRA_NOTIFICATION_CONTEXT);
        intent.removeExtra(MailNotifications.EXTRA_NOTIFICATION_CONTEXT);
        try {
            JSObject context = raw != null && !raw.isEmpty() ? new JSObject(raw) : new JSObject();
            notifyListeners("mailNotificationOpened", context, true);
        } catch (Exception e) {
            Logger.error("SuiteMail", "Could not parse mail notification context", e);
        }
    }

    static boolean canDeliverLiveToForeground() {
        return BackgroundMailScheduler.foreground && activeInstance.get() != null;
    }

    static void deliverNotificationAction(JSObject payload) {
        SuiteMailPlugin plugin = activeInstance.get();
        if (plugin != null && payload != null) {
            plugin.notifyListeners("mailNotificationAction", payload, true);
        }
    }

    @PluginMethod public void claimGmailArrival(PluginCall call) {
        boolean claimed = MailNotifications.canPost(getContext()) && MailNotifications.claimGmailArrival(
            getContext(), call.getString("accountId", ""), call.getString("messageId", "")
        );
        call.resolve(new JSObject().put("claimed", claimed));
    }

    @PluginMethod public void showNotification(PluginCall call) {
        int id = call.getInt("id", (int) (System.currentTimeMillis() % 1_000_000_000L));
        String title = call.getString("title", "SuiteMail");
        String body = call.getString("body", "");
        String largeBody = call.getString("largeBody");
        long timestamp = call.getData().optLong("timestamp", -1L);
        String group = call.getString("group");
        String groupTitle = call.getString("groupTitle");
        JSObject extra = call.getObject("extra", new JSObject());
        JSArray smartRepliesRaw = call.getArray("smartReplies");
        List<String> smartReplies = MailNotifications.extractSmartReplies(smartRepliesRaw);
        try {
            MailNotifications.show(getContext(), id, title, body, largeBody, timestamp, group, groupTitle, extra, smartReplies);
            call.resolve();
        } catch (Exception e) {
            call.reject("Cannot show mail notification", e);
        }
    }

    @PluginMethod public void clearAccountNotifications(PluginCall call) {
        String accountId = call.getString("accountId", "");
        try {
            MailNotifications.cancelAccountNotifications(getContext(), accountId);
            call.resolve();
        } catch (Exception e) {
            call.reject("Cannot clear account notifications", e);
        }
    }

    @PluginMethod public void clearThreadNotifications(PluginCall call) {
        String accountId = call.getString("accountId", "");
        String threadId = call.getString("threadId", "");
        JSArray rawMessageIds = call.getArray("messageIds");
        List<String> messageIds = new ArrayList<>();
        if (rawMessageIds != null) {
            for (int i = 0; i < rawMessageIds.length(); i++) {
                Object item = rawMessageIds.opt(i);
                if (item instanceof String) {
                    String trimmed = ((String) item).trim();
                    if (!trimmed.isEmpty()) messageIds.add(trimmed);
                }
            }
        }
        try {
            MailNotifications.cancelThreadNotifications(getContext(), accountId, threadId, messageIds);
            call.resolve();
        } catch (Exception e) {
            call.reject("Cannot clear mail notifications", e);
        }
    }

    @PluginMethod public void getPendingNotificationActions(PluginCall call) {
        try {
            JSObject result = new JSObject();
            result.put("actions", MailNotifications.claimPendingActions(getContext(), 120_000L));
            call.resolve(result);
        } catch (Exception e) {
            call.reject("Cannot read pending notification actions", e);
        }
    }

    @PluginMethod public void acknowledgeNotificationAction(PluginCall call) {
        String id = call.getString("id", "");
        try {
            MailNotifications.acknowledgePendingAction(getContext(), id);
            call.resolve();
        } catch (Exception e) {
            call.reject("Cannot acknowledge notification action", e);
        }
    }

    @PluginMethod public void showNotificationActionToast(PluginCall call) {
        String action = call.getString("action", "");
        String outcome = call.getString("outcome", "");
        try {
            MailNotifications.showActionToast(getContext(), action, outcome);
            call.resolve();
        } catch (Exception e) {
            call.reject("Cannot show notification action toast", e);
        }
    }

    @PluginMethod public void invoke(PluginCall call) {
        String command = call.getString("command");
        if (command == null) { call.reject("Missing command"); return; }
        if ("db_init".equals(command)) { call.reject("Database initialization is managed by SuiteMail."); return; }
        JSObject args = call.getObject("args", new JSObject());
        if ("android_device_info".equals(command)) {
            JSObject info = new JSObject();
            info.put("isEmulator", isEmulator());
            JSObject result = new JSObject();
            result.put("value", info);
            call.resolve(result);
            return;
        }
        if ("oauth_webview_login".equals(command)) {
            getActivity().runOnUiThread(() -> {
                if (oauthLogin != null) { call.reject("Finish the current sign-in first."); return; }
                String authUrl = args.getString("authUrl", "");
                String redirect = args.getString("redirectPrefix", "");
                String state = args.getString("state", "");
                Uri auth = Uri.parse(authUrl);
                // This window is for Microsoft public-client authentication only.
                if (!"https".equals(auth.getScheme()) || !"login.microsoftonline.com".equals(auth.getHost())
                    || !"https://login.microsoftonline.com/common/oauth2/nativeclient".equals(redirect)
                    || state.isEmpty() || !state.equals(auth.getQueryParameter("state"))
                    || !redirect.equals(auth.getQueryParameter("redirect_uri"))) {
                    call.reject("Invalid Microsoft sign-in request."); return;
                }
                try {
                    oauthLogin = new OAuthLoginDialog(getActivity(), call, authUrl, redirect, state,
                        () -> oauthLogin = null);
                } catch (Exception e) { call.reject("Cannot open Microsoft sign-in.", e); }
            });
            return;
        }
        executor.execute(() -> {
            try {
                if (command.equals("close_splashscreen") || command.equals("get_startup_telemetry") || command.equals("set_startup_telemetry")) {
                    boolean value;
                    if (command.equals("close_splashscreen")) {
                        value = startupTelemetry.finishStartup(
                            Boolean.TRUE.equals(args.opt("hasConfiguredAccounts")),
                            Boolean.TRUE.equals(args.opt("startupSucceeded"))
                        );
                    } else if (command.equals("get_startup_telemetry")) {
                        value = startupTelemetry.isEnabled();
                    } else {
                        if (!(args.opt("enabled") instanceof Boolean)) throw new IllegalArgumentException("Expected a telemetry consent boolean");
                        value = startupTelemetry.setEnabled(args.getBoolean("enabled"));
                        if (value) CrashReporter.uploadPendingAsync(getContext());
                    }
                    JSObject result = new JSObject();
                    result.put("value", value);
                    call.resolve(result);
                    return;
                }
                if (command.equals("summarize_mail")) {
                    String body = args.optString("body");
                    MailSummarizer.Summary summary = MailSummarizer.summarize(
                        getContext(), args.optString("subject"), body, args.optString("modelBody", body),
                        args.optBoolean("useModel", true), args.optBoolean("preview", false));
                    JSObject value = new JSObject();
                    value.put("text", summary.text());
                    value.put("generated", summary.generated());
                    JSObject result = new JSObject();
                    result.put("value", value);
                    call.resolve(result);
                    return;
                }
                if (command.equals("record_breadcrumb")) {
                    CrashReporter.recordBreadcrumb(getContext(), args.optString("category", "event"), args.optString("detail", ""));
                    JSObject result = new JSObject();
                    result.put("value", true);
                    call.resolve(result);
                    return;
                }
                if (command.equals("report_js_error")) {
                    CrashReporter.recordJsError(getContext(), args.optString("summary", ""), args.optString("stack", ""));
                    JSObject result = new JSObject();
                    result.put("value", true);
                    call.resolve(result);
                    return;
                }
                if (command.equals("is_debug_build")) {
                    JSObject result = new JSObject();
                    result.put("value", CrashReporter.isDebugBuild(getContext()));
                    call.resolve(result);
                    return;
                }
                if (command.equals("trigger_test_crash")) {
                    CrashReporter.triggerTestCrash(getContext());
                    JSObject result = new JSObject();
                    result.put("value", true);
                    call.resolve(result);
                    return;
                }
                if (command.equals("aicore_is_available") || command.equals("aicore_generate") || command.equals("aicore_prepare")) {
                    JSObject result = new JSObject();
                    result.put("value", aiCore.invoke(command, args, getContext()));
                    call.resolve(result);
                    return;
                }
                if (command.equals("mediapipe_model_status") || command.equals("mediapipe_model_download")) {
                    String status = command.equals("mediapipe_model_download")
                        ? MailSummaryModelWorker.requestDownload(getContext())
                        : MailSummaryModelWorker.status(getContext());
                    JSObject result = new JSObject();
                    result.put("value", status);
                    call.resolve(result);
                    return;
                }
                if (command.equals("proton_available")) {
                    JSObject result = new JSObject();
                    result.put("value", !Logger.shouldLog() && ProtonBridge.isAvailable());
                    call.resolve(result);
                    return;
                }
                if (command.equals("proton_login") || command.equals("proton_remove") || command.equals("proton_status") || command.equals("proton_repair")) {
                    JSObject result = new JSObject();
                    result.put("value", ProtonBridge.invoke(getContext(), command.substring(7), args));
                    call.resolve(result);
                    return;
                }
                if (command.equals("log_diagnostic")) {
                    String level = args.optString("level", "error");
                    String msg = args.optString("message", "");
                    if ("warn".equals(level)) {
                        android.util.Log.w("SuiteMailJs", msg);
                    } else if ("info".equals(level)) {
                        android.util.Log.i("SuiteMailJs", msg);
                    } else if ("log".equals(level)) {
                        android.util.Log.d("SuiteMailJs", msg);
                    } else {
                        android.util.Log.e("SuiteMailJs", msg);
                    }
                    JSObject result = new JSObject();
                    result.put("value", true);
                    call.resolve(result);
                    return;
                }
                if (command.equals("get_recent_logs")) {
                    JSObject result = new JSObject();
                    result.put("value", readRecentNativeLogs());
                    call.resolve(result);
                    return;
                }
                if (command.equals("export_diagnostic_logs")) {
                    String filename = args.optString("filename", "suitemail-logs.txt");
                    String content = args.optString("content", "");
                    exportDiagnosticLogsFile(filename, content);
                    JSObject result = new JSObject();
                    result.put("value", true);
                    call.resolve(result);
                    return;
                }
                boolean isProtonImap = false;
                if (command.equals("imap_idle_start") && !BackgroundMailScheduler.foreground) {
                    call.reject("IMAP IDLE requires the app to be active.");
                    return;
                }
                if (command.startsWith("imap_") || command.startsWith("smtp_")) {
                    JSObject config = args.getJSObject("config");
                    if (config != null && ProtonBridge.isEmbeddedHost(config.optString("host"))) {
                        isProtonImap = true;
                        ProtonBridge.configure(getContext(), config, command.startsWith("smtp_"));
                        args.put("config", config);
                    }
                }
                JSObject envelope = new JSObject(nativeCall(command, args.toString()));
                if (envelope.has("error")) {
                    String err = envelope.getString("error");
                    if (command.startsWith("imap_") || command.startsWith("smtp_") || command.startsWith("proton_")) {
                        android.util.Log.w("SuiteMailImap", command + (isProtonImap ? " [proton]" : "") + " failed: " + err);
                    }
                    call.reject(err);
                } else {
                    if (isProtonImap) {
                        String extra = "";
                        if ("imap_delta_check".equals(command)) {
                            org.json.JSONArray arr = envelope.optJSONArray("value");
                            int folders = arr == null ? 0 : arr.length();
                            int newUids = 0;
                            if (arr != null) {
                                for (int i = 0; i < arr.length(); i++) {
                                    org.json.JSONObject item = arr.optJSONObject(i);
                                    org.json.JSONArray nu = item == null ? null : item.optJSONArray("new_uids");
                                    if (nu != null) newUids += nu.length();
                                }
                            }
                            extra = " (folders=" + folders + ", new_uids=" + newUids + ")";
                        }
                        android.util.Log.i("SuiteMailImap", command + " [proton] ok" + extra);
                    }
                    call.resolve(envelope);
                }
            } catch (Exception e) {
                Throwable cause = e.getCause() != null ? e.getCause() : e;
                String msg = cause.getMessage() != null ? cause.getMessage() : "Native call failed";
                if (command.startsWith("imap_") || command.startsWith("smtp_") || command.startsWith("proton_")) {
                    android.util.Log.w("SuiteMailImap", command + " threw: " + msg, cause);
                }
                call.reject(msg, e);
            }
        });
    }

    private String readRecentNativeLogs() {
        StringBuilder combined = new StringBuilder();
        String lastCrash = CrashReporter.readLastCrashSummary(getContext());
        if (lastCrash != null && !lastCrash.isEmpty()) {
            combined.append("=== Last Recorded Crash ===\n").append(lastCrash).append("\n\n");
        }
        Process process = null;
        try {
            int pid = android.os.Process.myPid();
            process = new ProcessBuilder(
                "logcat", "-d", "-v", "time", "-t", "400", "--pid=" + pid,
                "-s", "SuiteMailJs", "SuiteMailProton", "SuiteMailImap", "SuiteMailBackfill",
                "SuiteMailDb", "BackgroundMailWorker", "NotificationActionWorker", "AndroidRuntime", "WM-WorkerWrapper", "SuiteMailCrash"
            ).redirectErrorStream(true).start();
            try (java.io.BufferedReader reader = new java.io.BufferedReader(
                new java.io.InputStreamReader(process.getInputStream(), java.nio.charset.StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) {
                    if (combined.length() + line.length() + 1 > 100_000) break;
                    combined.append(line).append('\n');
                }
            }
            process.waitFor(3, java.util.concurrent.TimeUnit.SECONDS);
            return combined.toString();
        } catch (Exception e) {
            combined.append("Failed to read logcat: ").append(e.getMessage());
            return combined.toString();
        } finally {
            if (process != null) process.destroy();
        }
    }

    private void exportDiagnosticLogsFile(String rawFilename, String content) throws Exception {
        String safeName = rawFilename.replaceAll("[^A-Za-z0-9._-]", "_");
        if (!safeName.endsWith(".txt")) safeName = safeName + ".txt";
        java.io.File logDir = new java.io.File(getContext().getCacheDir(), "diagnostic-logs");
        if (!logDir.exists() && !logDir.mkdirs()) {
            throw new java.io.IOException("Could not create diagnostic log directory");
        }
        java.io.File outFile = new java.io.File(logDir, safeName);
        try (java.io.FileOutputStream fos = new java.io.FileOutputStream(outFile)) {
            fos.write(content.getBytes(java.nio.charset.StandardCharsets.UTF_8));
        }
        Uri uri = androidx.core.content.FileProvider.getUriForFile(
            getContext(),
            getContext().getPackageName() + ".fileprovider",
            outFile
        );
        Intent share = new Intent(Intent.ACTION_SEND);
        share.setType("text/plain");
        share.putExtra(Intent.EXTRA_SUBJECT, "SuiteMail Diagnostic Logs");
        share.putExtra(Intent.EXTRA_STREAM, uri);
        share.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        Intent chooser = Intent.createChooser(share, "Share diagnostic logs");
        chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getActivity().runOnUiThread(() -> getActivity().startActivity(chooser));
    }

    static boolean isEmulator() {
        return android.os.Build.FINGERPRINT.startsWith("generic")
            || android.os.Build.FINGERPRINT.contains("emulator")
            || android.os.Build.MODEL.contains("Emulator")
            || android.os.Build.MODEL.contains("Android SDK built for")
            || android.os.Build.PRODUCT.contains("sdk")
            || android.os.Build.HARDWARE.contains("goldfish")
            || android.os.Build.HARDWARE.contains("ranchu");
    }

    @PluginMethod public void openUrl(PluginCall call) {
        try {
            Uri uri = Uri.parse(call.getString("url", ""));
            String scheme = uri.getScheme();
            if (!"https".equals(scheme) && !"http".equals(scheme) && !"mailto".equals(scheme)) {
                call.reject("Unsupported URL scheme"); return;
            }
            getActivity().startActivity(new Intent(Intent.ACTION_VIEW, uri));
            call.resolve();
        } catch (Exception e) { call.reject("Cannot open URL", e); }
    }

    @PluginMethod public void renderPdfPages(PluginCall call) {
        String data = call.getString("data", "");
        int startPage = call.getInt("startPage", 0);
        int maxPages = call.getInt("maxPages", PdfPreviewRenderer.DEFAULT_MAX_PAGES);
        int maxWidth = call.getInt("maxWidth", PdfPreviewRenderer.DEFAULT_MAX_WIDTH);
        executor.execute(() -> {
            try {
                JSObject result = PdfPreviewRenderer.renderPages(getContext(), data, startPage, maxPages, maxWidth);
                call.resolve(result);
            } catch (SecurityException e) {
                call.reject("This PDF is password-protected and cannot be previewed.", e);
            } catch (Exception e) {
                Logger.error("SuiteMail", "Failed to render PDF preview", e);
                call.reject("Could not render PDF preview.", e);
            }
        });
    }

    @Override protected void handleOnDestroy() {
        if (activeInstance.get() == this) {
            activeInstance = new WeakReference<>(null);
        }
        if (oauthLogin != null) getActivity().runOnUiThread(() -> {
            if (oauthLogin != null) oauthLogin.cancel();
        });
        executor.shutdownNow();
    }
}
