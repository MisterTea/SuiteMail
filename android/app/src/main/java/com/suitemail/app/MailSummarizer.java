package com.suitemail.app;

import android.content.Context;
import android.util.AtomicFile;
import android.util.Log;
import com.google.mediapipe.tasks.text.textsummarizer.TextSummarizer;
import com.google.mediapipe.tasks.text.textsummarizer.TextSummarizer.TextSummarizerOptions;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.regex.Pattern;

final class MailSummarizer {
    private static final String MODEL_ASSET = "summarization_quant_200m_2modes.litertlm";
    private static final String MODEL_FILE = "mail-summary-8b2d4ef0.litertlm";
    private static final long MODEL_SIZE = 117_587_968;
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
        String content = cleanBody(body);
        if (useModel && !content.isEmpty()) {
            String summary = generate(context.getApplicationContext(), subject, content);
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

    private static String generate(Context context, String subject, String content) {
        Future<String> request;
        try {
            request = inference.submit(() -> {
                TextSummarizerOptions options = TextSummarizerOptions.builder()
                    .setModelPath(modelFile(context).getAbsolutePath())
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

    private static File modelFile(Context context) throws IOException {
        File models = context.getNoBackupFilesDir();
        File model = new File(models, MODEL_FILE);
        if (model.length() == MODEL_SIZE) return model;

        // LiteRT-LM needs a standalone model file. Extract the bundled asset once.
        AtomicFile destination = new AtomicFile(model);
        try (InputStream input = context.getAssets().open(MODEL_ASSET)) {
            FileOutputStream output = destination.startWrite();
            try {
                byte[] buffer = new byte[64 * 1024];
                long size = 0;
                int count;
                while ((count = input.read(buffer)) != -1) {
                    output.write(buffer, 0, count);
                    size += count;
                }
                if (size != MODEL_SIZE) throw new IOException("Incomplete bundled summary model");
                destination.finishWrite(output);
            } catch (IOException | RuntimeException failure) {
                destination.failWrite(output);
                throw failure;
            }
        }
        if (model.length() != MODEL_SIZE) throw new IOException("Could not install the bundled summary model");
        return model;
    }
}
