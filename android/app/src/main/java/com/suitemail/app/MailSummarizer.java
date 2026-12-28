package com.suitemail.app;

import android.content.Context;
import android.util.Log;
import com.google.mediapipe.tasks.text.textsummarizer.TextSummarizer;
import com.google.mediapipe.tasks.text.textsummarizer.TextSummarizer.TextSummarizerOptions;
import java.io.File;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.regex.Pattern;

final class MailSummarizer {
    private static final int MAX_BODY_CHARS = 6_000;
    private static final int PREVIEW_CHARS = 160;
    private static final int THREAD_CHARS = 600;
    private static final long TIMEOUT_MS = 12_000;
    private static final Pattern BOILERPLATE = Pattern.compile(
        "(?i)^(?:you (?:are receiving|received) this (?:email|message) because\\b"
            + "|(?:manage|change|update) (?:your )?(?:email |notification )?preferences\\b"
            + "|unsubscribe\\b|(?:view|read) (?:this|the email|in browser)\\b).*");
    private static final Pattern REPLY_PREFIX = Pattern.compile("(?i)^(?:re:\\s*)+");
    private static final Pattern ONLY_GREETING = Pattern.compile(
        "(?i)^(?:hi|hello|hey|dear|greetings|howdy|good\\s+(?:morning|afternoon|evening|day))(?:,?\\s+[\\p{L}'.&-]+){0,4}\\s*[!,.]?$");
    private static final Pattern LINE_GREETING = Pattern.compile(
        "(?i)^(?:hi|hello|hey|dear|greetings|howdy|good\\s+(?:morning|afternoon|evening|day))\\b[^\\r\\n]{0,60}[!,.:]?\\s*(?:\\R)+");
    private static final Pattern INLINE_GREETING = Pattern.compile(
        "(?i)^(?:hi|hello|hey|dear|greetings|howdy|good\\s+(?:morning|afternoon|evening|day))\\b[^.!?\\r\\n]{0,40}[,!]\\s+");
    private static final Pattern VOCATIVE_GREETING = Pattern.compile(
        "^(?!(?:Yes|No|Sure|Ok|Okay|Thanks|Thank|Sorry|Please|Note|FYI|Update|Reminder|Warning|Important|"
            + "However|Unfortunately|Actually|Also|Just|Well|Great|Awesome|Perfect|Sounds|Agreed|Confirmed|Done|Attached)\\b)"
            + "[A-Z][\\p{L}'.-]*(?:\\s+(?:(?:and|&)\\s+)?[A-Z][\\p{L}'.-]*){0,3}\\s*[,!]\\s*(?:\\R)+");
    private static final ThreadPoolExecutor inference = new ThreadPoolExecutor(
        0, 1, 15, TimeUnit.SECONDS, new ArrayBlockingQueue<>(1));

    record Summary(String text, boolean generated) {}

    private MailSummarizer() {}

    static Summary summarize(Context context, String subject, String body, boolean useModel, boolean preview) {
        return summarize(context, subject, body, body, useModel, preview);
    }

    static Summary summarize(Context context, String subject, String body, String modelBody, boolean useModel, boolean preview) {
        String content = cleanBody(body);
        File model = useModel && !content.isEmpty() ? MailSummaryModelWorker.availableModel(context) : null;
        if (model != null) {
            String summary = generate(context.getApplicationContext(), model, subject, cleanBody(modelBody));
            if (!summary.isEmpty()) {
                return new Summary(MailNotificationPreview.limit(summary, preview ? PREVIEW_CHARS : THREAD_CHARS), true);
            }
        }
        return new Summary(MailNotificationPreview.summarize(subject, content), false);
    }

    static String stripReplyPrefix(String subject) {
        if (subject == null) return "";
        String trimmed = subject.trim();
        String stripped = REPLY_PREFIX.matcher(trimmed).replaceFirst("").trim();
        return stripped.isEmpty() ? trimmed : stripped;
    }

    static String stripLeadingGreeting(String text) {
        if (text == null) return "";
        String trimmed = text.trim();
        if (trimmed.isEmpty() || ONLY_GREETING.matcher(trimmed).matches()) return trimmed;
        String stripped;
        if (LINE_GREETING.matcher(trimmed).find()) {
            stripped = LINE_GREETING.matcher(trimmed).replaceFirst("");
        } else if (INLINE_GREETING.matcher(trimmed).find()) {
            stripped = INLINE_GREETING.matcher(trimmed).replaceFirst("");
        } else {
            stripped = VOCATIVE_GREETING.matcher(trimmed).replaceFirst("");
        }
        stripped = stripped.trim();
        return stripped.isEmpty() ? trimmed : stripped;
    }

    static String formatSingleMessageForModel(String sender, String body) {
        String cleaned = cleanBody(body);
        if (cleaned.isEmpty()) return "";
        String withoutGreeting = stripLeadingGreeting(cleaned);
        String from = sender == null ? "" : sender.trim();
        if (from.isEmpty() || "New mail".equalsIgnoreCase(from)) {
            from = "Unknown";
        }
        return "From: " + from + "\n" + withoutGreeting;
    }

    static String buildModelInput(String subject, String content) {
        String trimmedSubject = subject == null ? "" : subject.trim();
        if (trimmedSubject.isEmpty()) return content;
        if (content.startsWith("From: ")) {
            return "Subject: " + trimmedSubject + "\n\n" + content;
        }
        return trimmedSubject + "\n\n" + content;
    }

    static String cleanBody(String body) {
        if (body == null) return "";
        StringBuilder content = new StringBuilder();
        boolean blankPending = false;
        String[] lines = MailNotificationPreview.limitPrefix(body, MAX_BODY_CHARS).split("\\R");
        for (int i = 0; i < lines.length; i++) {
            String trimmed = lines[i].trim();
            if (MailNotificationPreview.isQuotedHistory(trimmed)) break;
            if (trimmed.regionMatches(true, 0, "On ", 0, 3)
                    && i + 1 < lines.length
                    && MailNotificationPreview.isQuotedHistory(trimmed + " " + lines[i + 1].trim())) {
                break;
            }
            if (trimmed.isEmpty()) {
                if (content.length() > 0) blankPending = true;
                continue;
            }
            if (trimmed.startsWith(">") || BOILERPLATE.matcher(trimmed).matches()) continue;
            if (content.length() > 0) content.append(blankPending ? "\n\n" : "\n");
            blankPending = false;
            content.append(trimmed);
        }
        return content.toString();
    }

    private static String generate(Context context, File model, String subject, String content) {
        Future<String> request;
        try {
            request = inference.submit(() -> {
                TextSummarizerOptions options = TextSummarizerOptions.builder()
                    .setModelPath(model.getAbsolutePath())
                    .setMode(TextSummarizerOptions.Mode.TLDR)
                    .build();
                try (TextSummarizer summarizer = TextSummarizer.createFromOptions(context, options)) {
                    String input = buildModelInput(subject, content);
                    String summary = summarizer.summarize(input).getSummary();
                    return summary == null ? "" : summary.replaceAll("\\s+", " ").trim();
                }
            });
        } catch (RejectedExecutionException busy) {
            return "";
        }
        try {
            return request.get(TIMEOUT_MS, TimeUnit.MILLISECONDS);
        } catch (InterruptedException interrupted) {
            request.cancel(false);
            Thread.currentThread().interrupt();
        } catch (TimeoutException timeout) {
            request.cancel(false);
        } catch (ExecutionException failure) {
            Log.w("MailSummarizer", "Local summary unavailable: " + failure.getCause().getClass().getSimpleName());
        }
        return "";
    }
}
