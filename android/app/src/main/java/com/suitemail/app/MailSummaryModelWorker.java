package com.suitemail.app;

import android.content.Context;
import android.net.Network;
import android.os.SystemClock;
import android.util.Log;
import androidx.annotation.NonNull;
import androidx.work.BackoffPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.OneTimeWorkRequest;
import androidx.work.Operation;
import androidx.work.WorkInfo;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Locale;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;
import java.util.function.LongConsumer;

/** Installs the pinned model in app-private storage so it survives updates. */
public class MailSummaryModelWorker extends Worker {
    private static final String MODEL_URL = "https://storage.googleapis.com/mediapipe-models/text_summarizer/200m/latest/"
        + "summarization_quant_200m_2modes.litertlm?generation=1786566818453053";
    private static final String MODEL_SHA256 = "8b2d4ef09236adb9ead3127325526ba1aa5a59feb7c5de2d3f5958f27479de59";
    // Older APKs extracted this exact model to the same path.
    private static final String MODEL_FILE = "mail-summary-8b2d4ef0.litertlm";
    private static final long MODEL_SIZE = 117_587_968;
    private static final String WORK_NAME = "download-" + MODEL_FILE;

    public MailSummaryModelWorker(@NonNull Context context, @NonNull WorkerParameters parameters) {
        super(context, parameters);
    }

    static File availableModel(Context context) {
        File model = new File(context.getNoBackupFilesDir(), MODEL_FILE);
        return model.isFile() && model.length() == MODEL_SIZE ? model : null;
    }

    static void schedule(Context context) {
        if (availableModel(context) != null) return;
        enqueueDownload(context);
    }

    static String requestDownload(Context context) throws Exception {
        if (availableModel(context) == null) {
            enqueueDownload(context).getResult().get(10, TimeUnit.SECONDS);
        }
        return status(context);
    }

    static String status(Context context) throws Exception {
        if (availableModel(context) != null) return "ready";
        var work = WorkManager.getInstance(context).getWorkInfosForUniqueWork(WORK_NAME)
            .get(10, TimeUnit.SECONDS);
        if (availableModel(context) != null) return "ready";
        for (WorkInfo download : work) {
            if (download.getState() == WorkInfo.State.RUNNING) return "downloading";
            if (download.getState() == WorkInfo.State.ENQUEUED) {
                return ModelDownloadNetwork.activeWifi(context) == null ? "waiting_for_wifi" : "queued";
            }
        }
        return "missing";
    }

    private static Operation enqueueDownload(Context context) {
        OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(MailSummaryModelWorker.class)
            .setConstraints(ModelDownloadNetwork.constraints()
                .setRequiresStorageNotLow(true)
                .build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build();
        return WorkManager.getInstance(context).enqueueUniqueWork(WORK_NAME, ExistingWorkPolicy.KEEP, request);
    }

    @NonNull @Override public Result doWork() {
        Context context = getApplicationContext();
        if (availableModel(context) != null) return Result.success();
        Network wifi = ModelDownloadNetwork.activeWifi(context);
        if (wifi == null || isStopped()) return Result.retry();
        try (ModelDownloadNotification progress = new ModelDownloadNotification(
                context, ModelDownloadNotification.MEDIAPIPE, "Downloading MediaPipe summary model")) {
            progress.update(0);
            HttpURLConnection connection = (HttpURLConnection) wifi.openConnection(new URL(MODEL_URL));
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(15_000);
            connection.setReadTimeout(30_000);
            try {
                if (isStopped() || !wifi.equals(ModelDownloadNetwork.activeWifi(context))) return Result.retry();
                if (connection.getResponseCode() != HttpURLConnection.HTTP_OK) return Result.retry();
                try (InputStream input = connection.getInputStream()) {
                    install(input, new File(context.getNoBackupFilesDir(), MODEL_FILE), MODEL_SIZE, MODEL_SHA256,
                        new BooleanSupplier() {
                            private long nextNetworkCheck;

                            @Override public boolean getAsBoolean() {
                                if (isStopped()) return true;
                                long now = SystemClock.elapsedRealtime();
                                if (now < nextNetworkCheck) return false;
                                nextNetworkCheck = now + 250;
                                return !wifi.equals(ModelDownloadNetwork.activeWifi(context));
                            }
                        },
                        bytes -> progress.update((int) (bytes * 100 / MODEL_SIZE)));
                }
            } finally {
                connection.disconnect();
            }
            return Result.success();
        } catch (IOException failure) {
            if (!isStopped()) Log.w("MailSummaryModel", "Model download will retry: " + failure.getClass().getSimpleName());
            return Result.retry();
        }
    }

    static synchronized void install(InputStream input, File model, long expectedSize, String expectedHash,
                                     BooleanSupplier stopped, LongConsumer progress) throws IOException {
        File download = new File(model.getPath() + ".download");
        MessageDigest digest;
        try {
            digest = MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
        try {
            try (FileOutputStream output = new FileOutputStream(download)) {
                byte[] buffer = new byte[64 * 1024];
                long size = 0;
                int count;
                while (!stopped.getAsBoolean() && (count = input.read(buffer)) != -1) {
                    size += count;
                    if (size > expectedSize) throw new IOException("Model download exceeded the expected size");
                    output.write(buffer, 0, count);
                    digest.update(buffer, 0, count);
                    progress.accept(size);
                }
                if (stopped.getAsBoolean() || size != expectedSize) throw new IOException("Incomplete model download");
                StringBuilder hash = new StringBuilder();
                for (byte value : digest.digest()) hash.append(String.format(Locale.ROOT, "%02x", value));
                if (!expectedHash.contentEquals(hash)) throw new IOException("Model download checksum mismatch");
                output.getFD().sync();
            }
            if (stopped.getAsBoolean()) throw new IOException("Model download was stopped");
            Files.move(download.toPath(), model.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        } finally {
            Files.deleteIfExists(download.toPath());
        }
    }
}
