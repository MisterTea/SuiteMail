package com.suitemail.app;

import android.content.Context;
import android.util.Log;
import androidx.annotation.NonNull;
import androidx.work.BackoffPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.OneTimeWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import java.util.concurrent.TimeUnit;

public class AiCoreModelWorker extends Worker {
    private static final String WORK_NAME = "download-aicore-full";

    public AiCoreModelWorker(@NonNull Context context, @NonNull WorkerParameters parameters) {
        super(context, parameters);
    }

    static void schedule(Context context) throws Exception {
        OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(AiCoreModelWorker.class)
            .setConstraints(ModelDownloadNetwork.constraints().setRequiresStorageNotLow(true).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build();
        WorkManager.getInstance(context).enqueueUniqueWork(WORK_NAME, ExistingWorkPolicy.KEEP, request)
            .getResult().get(10, TimeUnit.SECONDS);
    }

    static boolean isPending(Context context) throws Exception {
        return WorkManager.getInstance(context).getWorkInfosForUniqueWork(WORK_NAME)
            .get(10, TimeUnit.SECONDS).stream().anyMatch(work -> !work.getState().isFinished());
    }

    @NonNull @Override public Result doWork() {
        Context context = getApplicationContext();
        try {
            return AiCoreBridge.INSTANCE.downloadModel(context,
                () -> !isStopped() && ModelDownloadNetwork.activeWifi(context) != null)
                ? Result.success() : Result.retry();
        } catch (InterruptedException stopped) {
            Thread.currentThread().interrupt();
            return Result.retry();
        } catch (Exception failure) {
            if (!isStopped()) Log.w("AiCoreModel", "Model setup will retry: " + failure.getClass().getSimpleName());
            return Result.retry();
        }
    }
}
