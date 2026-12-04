package com.suitemail.app;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import androidx.activity.result.ActivityResultCaller;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.IntentSenderRequest;
import androidx.activity.result.contract.ActivityResultContracts;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import com.google.android.play.core.appupdate.AppUpdateInfo;
import com.google.android.play.core.appupdate.AppUpdateManager;
import com.google.android.play.core.appupdate.AppUpdateManagerFactory;
import com.google.android.play.core.appupdate.AppUpdateOptions;
import com.google.android.play.core.install.model.AppUpdateType;
import com.google.android.play.core.install.model.UpdateAvailability;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONObject;

/** Checks for and launches Google Play Store updates via Play In-App Updates. */
final class PlayStoreUpdater {
    static final long FOUR_HOURS = 4 * 60 * 60 * 1000L;

    private final AtomicBoolean checking = new AtomicBoolean();
    private final AtomicBoolean installing = new AtomicBoolean();
    private volatile AppUpdateInfo availableInfo;
    private volatile String availableVersion;
    private ActivityResultLauncher<IntentSenderRequest> updateLauncher;
    private PluginCall pendingInstallCall;

    private AppUpdateManager manager(Context context) {
        return AppUpdateManagerFactory.create(context.getApplicationContext());
    }

    private SharedPreferences prefs(Context context) {
        return context.getSharedPreferences("android-updater", 0);
    }

    void registerLauncher(ActivityResultCaller caller) {
        if (caller == null || updateLauncher != null) return;
        updateLauncher = caller.registerForActivityResult(
            new ActivityResultContracts.StartIntentSenderForResult(),
            result -> {
                PluginCall call = pendingInstallCall;
                pendingInstallCall = null;
                installing.set(false);
                if (call == null) return;
                // Cancellation is retryable; a completed immediate update restarts the app.
                call.resolve();
            }
        );
    }

    void check(Context context, PluginCall call) {
        if (!checking.compareAndSet(false, true)) {
            call.reject("An update check is already running.");
            return;
        }
        long now = System.currentTimeMillis();
        long due = prefs(context).getLong("next_check", 0);
        boolean manual = call.getBoolean("manual", false);
        boolean startup = call.getBoolean("startup", false);
        if (!manual && !startup && !(BackgroundMailScheduler.foreground && now >= due)) {
            checking.set(false);
            resolveAvailable(call);
            return;
        }
        prefs(context).edit().putLong("next_check", now + FOUR_HOURS).apply();
        manager(context).getAppUpdateInfo()
            .addOnSuccessListener(info -> {
                int availability = info.updateAvailability();
                if (availability == UpdateAvailability.UPDATE_AVAILABLE
                    || availability == UpdateAvailability.DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS) {
                    availableInfo = info;
                    String decoded = AndroidUpdateRelease.versionName(info.availableVersionCode());
                    availableVersion = decoded != null ? decoded : String.valueOf(info.availableVersionCode());
                } else {
                    availableInfo = null;
                    availableVersion = null;
                }
                checking.set(false);
                resolveAvailable(call);
            })
            .addOnFailureListener(error -> {
                checking.set(false);
                call.reject("Cannot check for updates: " + error.getMessage(), error);
            });
    }

    void install(Context context, Activity activity, PluginCall call) {
        AppUpdateInfo info = availableInfo;
        if (info == null) {
            call.reject("Check for an update first.");
            return;
        }
        if (!installing.compareAndSet(false, true)) {
            call.reject("An update is already being installed.");
            return;
        }
        if (activity == null) {
            installing.set(false);
            call.reject("Cannot install update: Activity is unavailable.");
            return;
        }
        activity.runOnUiThread(() -> {
            try {
                if (updateLauncher != null && info.isUpdateTypeAllowed(AppUpdateType.IMMEDIATE)) {
                    pendingInstallCall = call;
                    boolean started = manager(context).startUpdateFlowForResult(
                        info,
                        updateLauncher,
                        AppUpdateOptions.newBuilder(AppUpdateType.IMMEDIATE).build()
                    );
                    if (started) return;
                    pendingInstallCall = null;
                }
                openPlayStoreListing(context, activity, call);
            } catch (Exception e) {
                pendingInstallCall = null;
                openPlayStoreListing(context, activity, call);
            }
        });
    }

    void onResume(Context context, Activity activity) {
        if (context == null || activity == null || updateLauncher == null) return;
        manager(context).getAppUpdateInfo().addOnSuccessListener(info -> {
            if (info.updateAvailability() == UpdateAvailability.DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS
                && info.isUpdateTypeAllowed(AppUpdateType.IMMEDIATE)) {
                activity.runOnUiThread(() -> {
                    try {
                        manager(context).startUpdateFlowForResult(
                            info,
                            updateLauncher,
                            AppUpdateOptions.newBuilder(AppUpdateType.IMMEDIATE).build()
                        );
                    } catch (Exception ignored) {}
                });
            }
        });
    }

    private void openPlayStoreListing(Context context, Activity activity, PluginCall call) {
        String packageName = context.getPackageName();
        try {
            activity.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=" + packageName)));
            installing.set(false);
            call.resolve();
        } catch (ActivityNotFoundException ignored) {
            try {
                activity.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("https://play.google.com/store/apps/details?id=" + packageName)));
                installing.set(false);
                call.resolve();
            } catch (Exception e) {
                installing.set(false);
                call.reject("Cannot open Google Play Store: " + e.getMessage(), e);
            }
        } catch (Exception e) {
            installing.set(false);
            call.reject("Cannot open Google Play Store: " + e.getMessage(), e);
        }
    }

    private void resolveAvailable(PluginCall call) {
        JSObject result = new JSObject();
        String version = availableVersion;
        if (version == null) {
            result.put("value", JSONObject.NULL);
        } else {
            JSObject value = new JSObject();
            value.put("version", version);
            value.put("body", JSONObject.NULL);
            result.put("value", value);
        }
        call.resolve(result);
    }
}
