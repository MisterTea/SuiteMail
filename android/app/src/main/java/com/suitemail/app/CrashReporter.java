package com.suitemail.app;

import android.app.ActivityManager;
import android.app.ApplicationExitInfo;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.os.Build;
import android.util.Log;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.Comparator;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

/**
 * Captures Android crashes (uncaught JVM exceptions, Android 11+ ApplicationExitInfo OOM/native/ANR
 * kills, WebView renderer crashes, and fatal JS errors) along with sanitized breadcrumbs, persists
 * them to disk, and uploads pending reports to the SuiteMail telemetry Worker when diagnostics are
 * opted in.
 */
final class CrashReporter {
    private static final String TAG = "SuiteMailCrash";
    private static final String ENDPOINT = "https://suitemail-telemetry.jgmath2000.workers.dev/v1/crash";
    private static final String TELEMETRY_PREFS = "startup_telemetry";
    private static final String TELEMETRY_ENABLED = "enabled";
    private static final String CRASH_PREFS = "crash_reporter";
    private static final String LAST_EXIT_TS = "last_exit_timestamp";
    private static final String CRASH_DIR = "crashes";
    private static final String BREADCRUMBS_FILE = "breadcrumbs.txt";
    private static final String LAST_CRASH_FILE = "last-crash.txt";
    private static final int MAX_BREADCRUMBS = 40;
    private static final int MAX_BREADCRUMB_LEN = 160;
    private static final int MAX_PENDING_FILES = 5;
    private static final int MAX_JS_ERRORS_PER_SESSION = 5;
    private static final int NETWORK_TIMEOUT_MS = 5000;
    private static final int MAX_SUMMARY_LEN = 500;
    private static final int MAX_STACK_LEN = 8192;
    private static final int MAX_BREADCRUMBS_TEXT_LEN = 4096;

    private static final Pattern EMAIL_PATTERN = Pattern.compile(
        "[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}"
    );
    private static final Pattern BEARER_PATTERN = Pattern.compile(
        "Bearer\\s+[A-Za-z0-9._~+/=-]+", Pattern.CASE_INSENSITIVE
    );
    private static final Pattern JSON_SECRET_PATTERN = Pattern.compile(
        "\"(password|access_token|refresh_token|client_secret|token|authorization)\"\\s*:\\s*\"[^\"]*\"",
        Pattern.CASE_INSENSITIVE
    );
    private static final Pattern KV_SECRET_PATTERN = Pattern.compile(
        "(password|access_token|refresh_token|client_secret|token)=([^&\\s]+)",
        Pattern.CASE_INSENSITIVE
    );

    private static final AtomicBoolean installed = new AtomicBoolean(false);
    private static final AtomicBoolean nextCrashIsDevTest = new AtomicBoolean(false);
    private static final AtomicInteger jsErrorsThisSession = new AtomicInteger(0);
    private static final ArrayDeque<String> breadcrumbs = new ArrayDeque<>();
    private static final ExecutorService ioExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "SuiteMailCrashIO");
        t.setDaemon(true);
        return t;
    });

    private CrashReporter() {}

    static void install(Context context) {
        if (!installed.compareAndSet(false, true)) return;
        Context appContext = context.getApplicationContext();

        // Snapshot breadcrumbs left by the previous session before starting fresh.
        String previousBreadcrumbs = readTextFile(new File(crashDir(appContext), BREADCRUMBS_FILE), MAX_BREADCRUMBS_TEXT_LEN);
        writeTextFile(new File(crashDir(appContext), BREADCRUMBS_FILE), "");

        Thread.UncaughtExceptionHandler previousHandler = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler((thread, throwable) -> {
            try {
                persistUncaughtException(appContext, thread, throwable);
            } catch (Throwable ignored) {
                // Never interfere with default crash handling.
            }
            if (previousHandler != null) {
                previousHandler.uncaughtException(thread, throwable);
            }
        });

        ioExecutor.execute(() -> {
            try {
                collectHistoricalExitReasons(appContext, previousBreadcrumbs);
            } catch (Throwable e) {
                Log.w(TAG, "Could not collect historical exit reasons", e);
            }
            uploadPendingSync(appContext);
        });
    }

    static void recordBreadcrumb(Context context, String category, String detail) {
        String cleanCategory = truncate(sanitize(category == null ? "event" : category).replace('\n', ' ').trim(), 48);
        String cleanDetail = detail == null ? "" : truncate(sanitize(detail).replace('\n', ' ').trim(), MAX_BREADCRUMB_LEN);
        String line = utcTimestamp() + " " + cleanCategory + (cleanDetail.isEmpty() ? "" : ": " + cleanDetail);
        String snapshot;
        synchronized (breadcrumbs) {
            breadcrumbs.addLast(line);
            while (breadcrumbs.size() > MAX_BREADCRUMBS) {
                breadcrumbs.removeFirst();
            }
            snapshot = formatBreadcrumbsLocked();
        }
        Context appContext = context.getApplicationContext();
        ioExecutor.execute(() -> writeTextFile(new File(crashDir(appContext), BREADCRUMBS_FILE), snapshot));
    }

    static void recordWebViewRenderGone(Context context, boolean didCrash, int rendererPriority) {
        Context appContext = context.getApplicationContext();
        String summary = "WebView render process gone (didCrash=" + didCrash + ", priority=" + rendererPriority + ")";
        String crumbs = snapshotBreadcrumbs();
        saveReport(appContext, "webview_render_gone", summary, "", crumbs);
        uploadPendingAsync(appContext);
    }

    static void recordJsError(Context context, String summary, String stack) {
        if (jsErrorsThisSession.incrementAndGet() > MAX_JS_ERRORS_PER_SESSION) return;
        Context appContext = context.getApplicationContext();
        String cleanSummary = summary == null || summary.trim().isEmpty() ? "Uncaught JS error" : summary;
        String crumbs = snapshotBreadcrumbs();
        ioExecutor.execute(() -> {
            saveReport(appContext, "js_error", cleanSummary, stack == null ? "" : stack, crumbs);
            uploadPendingSync(appContext);
        });
    }

    static void uploadPendingAsync(Context context) {
        Context appContext = context.getApplicationContext();
        ioExecutor.execute(() -> uploadPendingSync(appContext));
    }

    static String readLastCrashSummary(Context context) {
        return readTextFile(new File(crashDir(context.getApplicationContext()), LAST_CRASH_FILE), 8192);
    }

    static String sanitize(String input) {
        if (input == null || input.isEmpty()) return "";
        String out = BEARER_PATTERN.matcher(input).replaceAll("Bearer [REDACTED]");
        out = JSON_SECRET_PATTERN.matcher(out).replaceAll("\"$1\":\"[REDACTED]\"");
        out = KV_SECRET_PATTERN.matcher(out).replaceAll("$1=[REDACTED]");
        out = EMAIL_PATTERN.matcher(out).replaceAll("[EMAIL]");
        return out;
    }

    static String truncate(String input, int maxLen) {
        if (input == null) return "";
        if (input.length() <= maxLen) return input;
        return input.substring(0, Math.max(0, maxLen - 1)) + "…";
    }

    static JSONObject buildPayload(
        String version,
        String kind,
        String osVersion,
        String summary,
        String stack,
        String breadcrumbsText
    ) throws Exception {
        JSONObject payload = new JSONObject();
        payload.put("version", version == null || version.isEmpty() ? "0.0.0" : version);
        payload.put("platform", "android");
        payload.put("kind", kind);
        payload.put("osVersion", truncate(sanitize(osVersion), 64));
        payload.put("summary", truncate(sanitize(summary).replace('\r', ' ').trim(), MAX_SUMMARY_LEN));
        payload.put("stack", truncate(sanitize(stack), MAX_STACK_LEN));
        payload.put("breadcrumbs", truncate(sanitize(breadcrumbsText), MAX_BREADCRUMBS_TEXT_LEN));
        return payload;
    }

    private static void persistUncaughtException(Context context, Thread thread, Throwable throwable) {
        StringWriter sw = new StringWriter();
        throwable.printStackTrace(new PrintWriter(sw));
        String threadName = thread != null ? thread.getName() : "unknown";
        String summary = "[" + threadName + "] " + throwable.getClass().getName()
            + (throwable.getMessage() != null ? ": " + throwable.getMessage() : "");
        boolean devTest = nextCrashIsDevTest.getAndSet(false);
        saveReport(context, "java_uncaught", summary, sw.toString(), snapshotBreadcrumbs(), devTest);
    }

    static boolean isDebugBuild(Context context) {
        return (context.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
    }

    static void triggerTestCrash(Context context) {
        if (!isDebugBuild(context)) {
            throw new IllegalStateException("Developer crash test is disabled in release builds.");
        }
        recordBreadcrumb(context, "developer", "trigger_test_crash");
        nextCrashIsDevTest.set(true);
        Thread crashThread = new Thread(() -> {
            try { Thread.sleep(100); } catch (InterruptedException ignored) {}
            throw new RuntimeException("Developer test crash (Android)");
        }, "SuiteMailDevCrash");
        crashThread.start();
    }

    private static void collectHistoricalExitReasons(Context context, String previousBreadcrumbs) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return;
        ActivityManager am = context.getSystemService(ActivityManager.class);
        if (am == null) return;
        List<ApplicationExitInfo> exits = am.getHistoricalProcessExitReasons(context.getPackageName(), 0, 5);
        if (exits == null || exits.isEmpty()) return;

        SharedPreferences prefs = context.getSharedPreferences(CRASH_PREFS, Context.MODE_PRIVATE);
        long lastSeen = prefs.getLong(LAST_EXIT_TS, 0L);
        long newest = lastSeen;

        for (ApplicationExitInfo info : exits) {
            long ts = info.getTimestamp();
            if (ts <= lastSeen) continue;
            if (ts > newest) newest = ts;

            int reason = info.getReason();
            if (!isCrashExitReason(reason)) continue;

            String reasonName = exitReasonName(reason);
            long pssMb = info.getPss() / 1024L;
            long rssMb = info.getRss() / 1024L;
            String desc = info.getDescription();
            String summary = reasonName
                + " (status=" + info.getStatus()
                + ", pss=" + pssMb + "MB, rss=" + rssMb + "MB)"
                + (desc != null && !desc.isEmpty() ? ": " + desc : "");

            String trace = "";
            try (InputStream is = info.getTraceInputStream()) {
                if (is != null) {
                    trace = readStream(is, MAX_STACK_LEN);
                }
            } catch (Exception ignored) {
                // Trace stream is optional and may not be present for LMK kills.
            }

            saveReport(context, "exit_info", summary, trace, previousBreadcrumbs);
        }

        if (newest > lastSeen) {
            prefs.edit().putLong(LAST_EXIT_TS, newest).apply();
        }
    }

    private static boolean isCrashExitReason(int reason) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return false;
        return reason == ApplicationExitInfo.REASON_CRASH
            || reason == ApplicationExitInfo.REASON_CRASH_NATIVE
            || reason == ApplicationExitInfo.REASON_ANR
            || reason == ApplicationExitInfo.REASON_LOW_MEMORY
            || reason == ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE
            || reason == ApplicationExitInfo.REASON_SIGNALED;
    }

    private static String exitReasonName(int reason) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return "UNKNOWN";
        switch (reason) {
            case ApplicationExitInfo.REASON_CRASH: return "REASON_CRASH";
            case ApplicationExitInfo.REASON_CRASH_NATIVE: return "REASON_CRASH_NATIVE";
            case ApplicationExitInfo.REASON_ANR: return "REASON_ANR";
            case ApplicationExitInfo.REASON_LOW_MEMORY: return "REASON_LOW_MEMORY";
            case ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE: return "REASON_EXCESSIVE_RESOURCE_USAGE";
            case ApplicationExitInfo.REASON_SIGNALED: return "REASON_SIGNALED";
            default: return "REASON_" + reason;
        }
    }

    static void saveReport(Context context, String kind, String summary, String stack, String breadcrumbsText) {
        saveReport(context, kind, summary, stack, breadcrumbsText, false);
    }

    static void saveReport(Context context, String kind, String summary, String stack, String breadcrumbsText, boolean devTest) {
        try {
            String version = appVersion(context);
            String osVersion = "Android " + Build.VERSION.RELEASE + " (API " + Build.VERSION.SDK_INT + ")";
            JSONObject payload = buildPayload(version, kind, osVersion, summary, stack, breadcrumbsText);

            File dir = crashDir(context);
            String json = payload.toString();
            String prefix = devTest ? "pending-dev-" : "pending-";
            File pending = new File(dir, prefix + System.currentTimeMillis() + "-" + Math.abs(json.hashCode()) + ".json");
            writeTextFile(pending, json);

            String readable = utcTimestamp() + " [" + kind + "] " + payload.optString("summary")
                + (payload.optString("stack").isEmpty() ? "" : "\n" + payload.optString("stack"))
                + (payload.optString("breadcrumbs").isEmpty() ? "" : "\n--- Breadcrumbs ---\n" + payload.optString("breadcrumbs"));
            writeTextFile(new File(dir, LAST_CRASH_FILE), readable);

            prunePendingFiles(dir);
        } catch (Throwable e) {
            Log.w(TAG, "Failed to persist crash report", e);
        }
    }

    private static void uploadPendingSync(Context context) {
        boolean allowRegular = canUpload(context);
        boolean debuggable = isDebugBuild(context);
        File dir = crashDir(context);
        File[] files = dir.listFiles((d, name) -> name.startsWith("pending-") && name.endsWith(".json"));
        if (files == null || files.length == 0) return;
        Arrays.sort(files, Comparator.comparing(File::getName));

        for (File file : files) {
            boolean isDevFile = file.getName().startsWith("pending-dev-");
            if (!(isDevFile && debuggable) && !allowRegular) continue;
            String json = readTextFile(file, 16384);
            if (json.isEmpty()) {
                file.delete();
                continue;
            }
            int status = postCrash(json);
            if ((status >= 200 && status < 300) || status == 400 || status == 413) {
                file.delete();
            } else {
                // Stop on transient network/5xx/429 failure and retry on next launch.
                break;
            }
        }
    }

    private static boolean canUpload(Context context) {
        boolean debuggable = (context.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        if (debuggable) return false;
        SharedPreferences prefs = context.getSharedPreferences(TELEMETRY_PREFS, Context.MODE_PRIVATE);
        return prefs.getBoolean(TELEMETRY_ENABLED, false);
    }

    private static int postCrash(String json) {
        HttpsURLConnection connection = null;
        try {
            byte[] body = json.getBytes(StandardCharsets.UTF_8);
            connection = (HttpsURLConnection) new URL(ENDPOINT).openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(NETWORK_TIMEOUT_MS);
            connection.setReadTimeout(NETWORK_TIMEOUT_MS);
            connection.setRequestMethod("POST");
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setDoOutput(true);
            connection.setFixedLengthStreamingMode(body.length);
            try (OutputStream out = connection.getOutputStream()) {
                out.write(body);
            }
            return connection.getResponseCode();
        } catch (Exception e) {
            return -1;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static void prunePendingFiles(File dir) {
        File[] files = dir.listFiles((d, name) -> name.startsWith("pending-") && name.endsWith(".json"));
        if (files == null || files.length <= MAX_PENDING_FILES) return;
        Arrays.sort(files, Comparator.comparing(File::getName));
        for (int i = 0; i < files.length - MAX_PENDING_FILES; i++) {
            files[i].delete();
        }
    }

    private static String snapshotBreadcrumbs() {
        synchronized (breadcrumbs) {
            return formatBreadcrumbsLocked();
        }
    }

    private static String formatBreadcrumbsLocked() {
        if (breadcrumbs.isEmpty()) return "";
        StringBuilder sb = new StringBuilder();
        for (String line : breadcrumbs) {
            if (sb.length() > 0) sb.append('\n');
            sb.append(line);
        }
        return truncate(sb.toString(), MAX_BREADCRUMBS_TEXT_LEN);
    }

    private static File crashDir(Context context) {
        File dir = new File(context.getFilesDir(), CRASH_DIR);
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    private static String appVersion(Context context) {
        try {
            return context.getPackageManager().getPackageInfo(context.getPackageName(), 0).versionName;
        } catch (Exception e) {
            return "0.0.0";
        }
    }

    private static String utcTimestamp() {
        SimpleDateFormat fmt = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US);
        fmt.setTimeZone(TimeZone.getTimeZone("UTC"));
        return fmt.format(new Date());
    }

    private static void writeTextFile(File file, String content) {
        try (FileOutputStream fos = new FileOutputStream(file)) {
            fos.write(content.getBytes(StandardCharsets.UTF_8));
        } catch (Exception ignored) {
            // Best effort.
        }
    }

    private static String readTextFile(File file, int maxChars) {
        if (!file.exists()) return "";
        try (FileInputStream fis = new FileInputStream(file)) {
            return readStream(fis, maxChars);
        } catch (Exception e) {
            return "";
        }
    }

    private static String readStream(InputStream is, int maxChars) throws Exception {
        StringBuilder sb = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
            char[] buf = new char[1024];
            int n;
            while ((n = reader.read(buf)) != -1) {
                int remaining = maxChars - sb.length();
                if (remaining <= 0) break;
                sb.append(buf, 0, Math.min(n, remaining));
            }
        }
        return sb.toString();
    }
}
