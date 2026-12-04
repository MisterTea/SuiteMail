package com.suitemail.app;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;

public class AndroidUpdateReleaseTest {
    private static final String[] ARM64 = {"arm64-v8a"};
    private static final String[] X86_64 = {"x86_64"};

    private JSONObject release(String version, String... abis) throws Exception {
        JSONArray assets = new JSONArray();
        if (abis.length == 0) abis = new String[]{""};
        for (String abi : abis) {
            String name = "SuiteMail-" + version + "-android" + (abi.isEmpty() ? "" : "-" + abi) + ".apk";
            assets.put(new JSONObject().put("state", "uploaded").put("name", name).put(
                "browser_download_url", "https://github.com/MisterTea/SuiteMail/releases/download/v" + version + "/" + name));
        }
        return new JSONObject().put("tag_name", "v" + version).put("assets", assets);
    }
    @Test public void comparesVersionsNumerically() {
        assertTrue(AndroidUpdateRelease.versionCode("0.10.0") > AndroidUpdateRelease.versionCode("0.9.99"));
        assertEquals(1001, AndroidUpdateRelease.versionCode("0.1.0"));
        assertEquals(-1, AndroidUpdateRelease.versionCode("0.2.0-beta"));
        assertEquals(-1, AndroidUpdateRelease.versionCode("0.1000.0"));
        assertEquals(-1, AndroidUpdateRelease.versionCode("999999999999999999999.0.0"));
    }
    @Test public void decodesVersionCodesBackToVersionNames() {
        assertEquals("0.1.0", AndroidUpdateRelease.versionName(AndroidUpdateRelease.versionCode("0.1.0")));
        assertEquals("0.1.22", AndroidUpdateRelease.versionName(AndroidUpdateRelease.versionCode("0.1.22")));
        assertEquals("2.15.999", AndroidUpdateRelease.versionName(AndroidUpdateRelease.versionCode("2.15.999")));
        assertNull(AndroidUpdateRelease.versionName(0));
        assertNull(AndroidUpdateRelease.versionName(-5));
        assertNull(AndroidUpdateRelease.versionName(2_147_000_001L));
    }
    @Test public void picksHighestEligibleVersionRegardlessOfOrder() throws Exception {
        JSONArray releases = new JSONArray().put(release("0.2.0")).put(release("0.10.0")).put(release("0.3.0"));
        assertEquals("0.10.0", AndroidUpdateRelease.select(releases, 1001, null, ARM64).version);
    }
    @Test public void ignoresDraftPrereleaseMissingAndUntrustedAssets() throws Exception {
        JSONArray releases = new JSONArray().put(release("0.2.0").put("draft", true))
            .put(release("0.3.0").put("prerelease", true)).put(release("0.4.0").put("assets", new JSONArray()));
        JSONObject untrusted = release("0.5.0");
        untrusted.getJSONArray("assets").getJSONObject(0).put("browser_download_url", "https://example.com/app.apk");
        releases.put(untrusted).put(release("0.1.0"));
        assertNull(AndroidUpdateRelease.select(releases, 1001, null, ARM64));
    }
    @Test public void preservesHigherCandidateAcrossPages() throws Exception {
        AndroidUpdateRelease best = AndroidUpdateRelease.select(new JSONArray().put(release("0.5.0")), 1001, null, ARM64);
        assertSame(best, AndroidUpdateRelease.select(new JSONArray().put(release("0.2.0")), 1001, best, ARM64));
    }
    @Test public void selectsTheMatchingApkRegardlessOfAssetOrder() throws Exception {
        JSONArray releases = new JSONArray().put(release("0.2.0", "", "x86_64", "arm64-v8a"));
        assertTrue(AndroidUpdateRelease.select(releases, 1001, null, ARM64).url.endsWith("-android-arm64-v8a.apk"));
        assertTrue(AndroidUpdateRelease.select(releases, 1001, null, X86_64).url.endsWith("-android-x86_64.apk"));
    }
    @Test public void usesDeviceAbiPreferenceWhenMoreThanOneIsSupported() throws Exception {
        JSONArray releases = new JSONArray().put(release("0.2.0", "arm64-v8a", "x86_64"));
        String[] preferredAbis = {"x86_64", "arm64-v8a"};
        assertTrue(AndroidUpdateRelease.select(releases, 1001, null, preferredAbis).url.endsWith("-android-x86_64.apk"));
    }
    @Test public void skipsIncompatibleReleaseAndFallsBackToOlderUniversalApk() throws Exception {
        JSONArray releases = new JSONArray().put(release("0.3.0", "x86_64")).put(release("0.2.0"));
        AndroidUpdateRelease compatible = AndroidUpdateRelease.select(releases, 1001, null, ARM64);
        assertEquals("0.2.0", compatible.version);
        assertTrue(compatible.url.endsWith("-android.apk"));
    }
    @Test public void offersNoUpdateWhenOnlyTheOtherArchitectureIsAvailable() throws Exception {
        assertNull(AndroidUpdateRelease.select(new JSONArray().put(release("0.2.0", "x86_64")), 1001, null, ARM64));
        assertNull(AndroidUpdateRelease.select(new JSONArray().put(release("0.2.0", "arm64-v8a")), 1001, null, X86_64));
    }
    @Test public void rejectsAnAssetWhoseUrlPointsToTheOtherArchitecture() throws Exception {
        JSONObject release = release("0.2.0", "arm64-v8a", "x86_64");
        JSONArray assets = release.getJSONArray("assets");
        String x86Url = assets.getJSONObject(1).getString("browser_download_url");
        assets.getJSONObject(0).put("browser_download_url", x86Url);
        JSONArray releases = new JSONArray().put(release);
        assertNull(AndroidUpdateRelease.select(releases, 1001, null, ARM64));
        assertEquals(x86Url, AndroidUpdateRelease.select(releases, 1001, null, X86_64).url);
    }
}
