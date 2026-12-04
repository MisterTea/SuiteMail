package com.suitemail.app;

import org.json.JSONArray;
import org.json.JSONObject;

/** Pure release selection shared by the updater and JVM tests. */
final class AndroidUpdateRelease {
    final String version, body, url;
    final long code;

    AndroidUpdateRelease(String version, String body, String url, long code) {
        this.version = version; this.body = body; this.url = url; this.code = code;
    }

    static long versionCode(String version) {
        if (!version.matches("[0-9]+\\.[0-9]+\\.[0-9]+")) return -1;
        try {
            String[] parts = version.split("\\.");
            long major = Long.parseLong(parts[0]), minor = Long.parseLong(parts[1]), patch = Long.parseLong(parts[2]);
            if (major > 2146 || minor > 999 || patch > 999) return -1;
            return 1 + major * 1000000 + minor * 1000 + patch;
        } catch (NumberFormatException e) { return -1; }
    }

    static String versionName(long versionCode) {
        if (versionCode < 1) return null;
        long encoded = versionCode - 1;
        long major = encoded / 1_000_000L;
        if (major > 2146) return null;
        long minor = (encoded / 1_000L) % 1_000L;
        long patch = encoded % 1_000L;
        return major + "." + minor + "." + patch;
    }

    static AndroidUpdateRelease select(JSONArray releases, long installed, AndroidUpdateRelease best,
                                       String[] supportedAbis) throws Exception {
        for (int i = 0; i < releases.length(); i++) {
            JSONObject release = releases.getJSONObject(i);
            if (release.optBoolean("draft") || release.optBoolean("prerelease")) continue;
            String tag = release.optString("tag_name");
            if (!tag.startsWith("v")) continue;
            String version = tag.substring(1);
            long code = versionCode(version);
            if (code <= installed || (best != null && code <= best.code)) continue;
            JSONArray assets = release.optJSONArray("assets");
            if (assets == null) continue;
            String prefix = "SuiteMail-" + version + "-android";
            String downloadBase = "https://github.com/MisterTea/SuiteMail/releases/download/" + tag + "/";
            String url = null;
            for (String abi : supportedAbis) {
                url = findApk(assets, downloadBase, prefix + "-" + abi + ".apk");
                if (url != null) break;
            }
            if (url == null) url = findApk(assets, downloadBase, prefix + ".apk");
            if (url != null) {
                best = new AndroidUpdateRelease(version, release.optString("body", ""), url, code);
            }
        }
        return best;
    }

    private static String findApk(JSONArray assets, String downloadBase, String name) throws Exception {
        String expectedUrl = downloadBase + name;
        for (int i = 0; i < assets.length(); i++) {
            JSONObject asset = assets.getJSONObject(i);
            if (name.equals(asset.optString("name")) && "uploaded".equals(asset.optString("state"))
                && expectedUrl.equals(asset.optString("browser_download_url"))) return expectedUrl;
        }
        return null;
    }
}
