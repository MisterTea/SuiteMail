package com.suitemail.app;

import android.content.Context;
import android.content.pm.InstallSourceInfo;
import android.content.pm.PackageManager;
import android.os.Build;

/** Detects whether this installation came from the Google Play Store. */
final class InstallSource {
    static final String PLAY_STORE_PACKAGE = "com.android.vending";

    private InstallSource() {}

    static boolean isPlayStoreInstaller(String installerPackage) {
        return PLAY_STORE_PACKAGE.equals(installerPackage);
    }

    @SuppressWarnings("deprecation")
    static String installerPackage(Context context) {
        if (context == null) return null;
        try {
            PackageManager pm = context.getPackageManager();
            String packageName = context.getPackageName();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                InstallSourceInfo info = pm.getInstallSourceInfo(packageName);
                if (info == null) return null;
                String installing = info.getInstallingPackageName();
                return installing != null ? installing : info.getInitiatingPackageName();
            }
            return pm.getInstallerPackageName(packageName);
        } catch (Exception ignored) {
            return null;
        }
    }

    static boolean isInstalledFromPlayStore(Context context) {
        return isPlayStoreInstaller(installerPackage(context));
    }
}
