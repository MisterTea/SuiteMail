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

    static String cleanBody(String body) {
        StringBuilder content = new StringBuilder();
        for (String line : MailNotificationPreview.limitPrefix(body, MAX_BODY_CHARS).split("\\R")) {
            String trimmed = line.trim();
            if (MailNotificationPreview.isQuotedHistory(trimmed)) break;
            if (trimmed.isEmpty() || trimmed.startsWith(">") || BOILERPLATE.matcher(trimmed).matches()) continue;
            if (content.length() > 0) content.append('\n');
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
                    String input = subject.trim().isEmpty() ? content : subject + "\n\n" + content;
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
