package com.suitemail.app;

import android.content.Context;
import android.os.SystemClock;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.google.mlkit.genai.common.DownloadCallback;
import com.google.mlkit.genai.common.FeatureStatus;
import com.google.mlkit.genai.common.GenAiException;
import com.google.mlkit.genai.prompt.*;
import com.google.mlkit.genai.prompt.java.GenerativeModelFutures;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.BooleanSupplier;

/** On-device inference only. Never substitutes a cloud provider or a smaller model. */
final class AiCoreBridge {
    static final AiCoreBridge INSTANCE = new AiCoreBridge();
    private static final long DOWNLOAD_BUDGET_MS = TimeUnit.MINUTES.toMillis(8);
    private GenerativeModelFutures model;
    private final Object modelOperations = new Object();
    private volatile ModelDownload activeDownload;

    static GenerationConfig fullConfiguration() {
        ModelConfig.Builder config = new ModelConfig.Builder();
        config.setPreference(ModelPreference.FULL);
        config.setReleaseStage(ModelReleaseStage.STABLE);
        GenerationConfig.Builder generation = new GenerationConfig.Builder();
        generation.setModelConfig(config.build());
        return generation.build();
    }

    private synchronized GenerativeModelFutures client() {
        if (model == null) model = GenerativeModelFutures.from(Generation.INSTANCE.getClient(fullConfiguration()));
        return model;
    }

    Object invoke(String command, JSObject args, Context context) throws Exception {
        if (command.equals("aicore_prepare")) {
            ModelDownload download = activeDownload;
            if (download != null) return download.status;
            int status = client().checkStatus().get(30, TimeUnit.SECONDS);
            if (status == FeatureStatus.DOWNLOADABLE || status == FeatureStatus.DOWNLOADING) {
                AiCoreModelWorker.schedule(context);
                download = activeDownload;
                if (download != null) return download.status;
                return status == FeatureStatus.DOWNLOADING ? describe(status) : queued(context);
            }
            return describe(status);
        }
        if (command.equals("aicore_is_available")) {
            ModelDownload download = activeDownload;
            if (download != null) return download.status;
            try {
                int status = client().checkStatus().get(30, TimeUnit.SECONDS);
                return status == FeatureStatus.DOWNLOADABLE && AiCoreModelWorker.isPending(context)
                    ? queued(context) : describe(status);
            }
            catch (Exception e) {
                if (e instanceof InterruptedException) Thread.currentThread().interrupt();
                JSObject result = describe(FeatureStatus.UNAVAILABLE);
                result.put("message", "AiCore FULL is unavailable on this device. Update Android AiCore and try again.");
                return result;
            }
        }
        synchronized (modelOperations) {
            return generate(args);
        }
    }

    boolean downloadModel(Context context, BooleanSupplier canDownload) throws Exception {
        if (!canDownload.getAsBoolean()) return false;
        int status = client().checkStatus().get(30, TimeUnit.SECONDS);
        if (status == FeatureStatus.AVAILABLE || status == FeatureStatus.UNAVAILABLE) return true;
        if (status != FeatureStatus.DOWNLOADABLE || !canDownload.getAsBoolean()) return false;

        try (ModelDownloadNotification progress = new ModelDownloadNotification(
                context, ModelDownloadNotification.AICORE, "Downloading AiCore model")) {
            ModelDownload download = new ModelDownload(progress);
            activeDownload = download;
            progress.update(-1);
            try {
                if (!canDownload.getAsBoolean()) return false;
                var future = client().download(download);
                try {
                    long deadline = SystemClock.elapsedRealtime() + DOWNLOAD_BUDGET_MS;
                    while (canDownload.getAsBoolean() && SystemClock.elapsedRealtime() < deadline) {
                        try {
                            future.get(1, TimeUnit.SECONDS);
                        } catch (TimeoutException waiting) {
                            continue;
                        }
                        if (download.failure != null) throw download.failure;
                        return client().checkStatus().get(30, TimeUnit.SECONDS) == FeatureStatus.AVAILABLE;
                    }
                    return false;
                } finally {
                    if (!future.isDone()) future.cancel(true);
                }
            } finally {
                activeDownload = null;
            }
        }
    }

    private Object generate(JSObject args) throws Exception {
        int status = client().checkStatus().get(30, TimeUnit.SECONDS);
        if (status != FeatureStatus.AVAILABLE) throw new IllegalStateException(message(status));
        String system = args.getString("systemPrompt", "");
        String prompt = args.getString("prompt", "");
        GenerateContentRequest.Builder request;
        if (!system.isEmpty() && client().isSystemPromptAvailable().get(30, TimeUnit.SECONDS)) {
            request = new GenerateContentRequest.Builder(new SystemInstruction(system), new TextPart(prompt));
        } else {
            request = new GenerateContentRequest.Builder(new TextPart(
                system.isEmpty() ? prompt : system + "\n\n" + prompt));
        }
        Integer maxTokens = args.getInteger("maxTokens");
        if (maxTokens != null && maxTokens > 0) request.setMaxOutputTokens(Math.min(maxTokens, 4096));
        GenerateContentResponse response = client().generateContent(request.build()).get(180, TimeUnit.SECONDS);
        if (response.getCandidates().isEmpty() || response.getCandidates().get(0).getText().trim().isEmpty()) {
            throw new IllegalStateException("AiCore returned no text. Try a shorter request.");
        }
        return response.getCandidates().get(0).getText();
    }

    private static JSObject queued(Context context) {
        JSObject result = describe(FeatureStatus.DOWNLOADABLE);
        result.put("status", "queued");
        result.put("message", ModelDownloadNetwork.activeWifi(context) == null
            ? "AiCore setup will start on unmetered Wi-Fi." : "AiCore setup is queued.");
        return result;
    }

    private static final class ModelDownload implements DownloadCallback {
        private final ModelDownloadNotification notification;
        private volatile JSObject status = describe(FeatureStatus.DOWNLOADING);
        private volatile GenAiException failure;
        private long totalBytes;
        private long downloadedBytes;
        private boolean completed;

        ModelDownload(ModelDownloadNotification notification) {
            this.notification = notification;
        }

        @Override public synchronized void onDownloadStarted(long bytesToDownload) {
            totalBytes = bytesToDownload;
            updateProgress(downloadedBytes);
        }

        @Override public synchronized void onDownloadProgress(long totalBytesDownloaded) {
            updateProgress(totalBytesDownloaded);
        }

        @Override public synchronized void onDownloadCompleted() {
            completed = true;
            JSObject finishing = describe(FeatureStatus.DOWNLOADING);
            finishing.put("downloadPercentage", 100);
            finishing.put("message", "Finishing AiCore setup…");
            status = finishing;
            notification.update(100);
        }

        @Override public void onDownloadFailed(GenAiException error) {
            failure = error;
        }

        private void updateProgress(long bytes) {
            if (completed) return;
            downloadedBytes = Math.max(downloadedBytes, bytes);
            JSObject progress = describe(FeatureStatus.DOWNLOADING);
            progress.put("downloadedBytes", downloadedBytes);
            if (totalBytes > 0) {
                int percentage = (int) Math.min(100, downloadedBytes * 100.0 / totalBytes);
                progress.put("downloadPercentage", percentage);
                notification.update(percentage);
            }
            status = progress;
        }
    }

    static JSObject describe(int status) {
        JSObject result = new JSObject();
        result.put("available", status == FeatureStatus.AVAILABLE);
        JSArray supported = new JSArray();
        if (status != FeatureStatus.UNAVAILABLE) supported.put("full");
        result.put("supported_models", supported);
        result.put("status", status == FeatureStatus.AVAILABLE ? "available" : status == FeatureStatus.DOWNLOADABLE
            ? "downloadable" : status == FeatureStatus.DOWNLOADING ? "downloading" : "unavailable");
        result.put("message", message(status));
        return result;
    }

    private static String message(int status) {
        if (status == FeatureStatus.AVAILABLE) return "AiCore FULL is ready.";
        if (status == FeatureStatus.DOWNLOADABLE) return "Download the on-device model using Set up AiCore.";
        if (status == FeatureStatus.DOWNLOADING) return "Downloading the on-device model…";
        return "AiCore FULL is not supported or is not ready on this device.";
    }
}
