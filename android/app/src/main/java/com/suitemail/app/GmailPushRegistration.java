package com.suitemail.app;

import android.content.Context;
import com.google.android.gms.tasks.Tasks;
import com.google.firebase.FirebaseApp;
import com.google.firebase.messaging.FirebaseMessaging;
import java.io.InputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

final class GmailPushRegistration {
    static final String SETTINGS_PREFIX = "gmail_push:";
    private static final String TOPIC = "projects/suiteleaf/topics/suitemail-mailbox-changes";
    private static final String RELAY = "https://suitemail-push-relay.jgmath2000.workers.dev/v1/registrations";
    private static final String WATCH = "https://www.googleapis.com/gmail/v1/users/me/watch";
    private static final String TOKEN = "gmail_push_fcm_token";

    private GmailPushRegistration() {}

    static void saveToken(Context context, String token) {
        BackgroundMailScheduler.prefs(context).edit().putString(TOKEN, token).apply();
    }

    static boolean enabled(String state) {
        try {
            return state != null && new JSONObject(state).optBoolean("enabled");
        } catch (JSONException invalid) {
            return false;
        }
    }

    static void renew(Context context, String accountId, String gmailToken, String saved) throws Exception {
        if (!enabled(saved)) return;
        JSONObject state = new JSONObject(saved);
        String registeredToken = state.getString("token");
        String deviceToken = BackgroundMailScheduler.prefs(context).getString(TOKEN, registeredToken);
        boolean due = state.getLong("expiration") <= System.currentTimeMillis() + TimeUnit.DAYS.toMillis(1);
        if (due && !FirebaseApp.getApps(context).isEmpty()) {
            try {
                deviceToken = Tasks.await(FirebaseMessaging.getInstance().getToken(), 3, TimeUnit.SECONDS);
                saveToken(context, deviceToken);
            } catch (InterruptedException failure) {
                Thread.currentThread().interrupt();
                throw failure;
            } catch (Exception ignored) { /* The last token still works when Firebase is temporarily unreachable. */ }
        }
        if (!due && deviceToken.equals(registeredToken)) return;
        post(RELAY, "PUT", "Registration " + state.getString("key"), new JSONObject().put("token", deviceToken));
        state.put("token", deviceToken);
        if (due) {
            JSONObject watch = post(WATCH, "POST", "Bearer " + gmailToken, new JSONObject().put("topicName", TOPIC)
                .put("labelIds", new JSONArray().put("INBOX")).put("labelFilterBehavior", "include"));
            state.put("expiration", watch.getLong("expiration"));
        }
        AppDatabase.transaction(context, new Object[] {
            "UPDATE settings SET value=$1 WHERE key=$2 AND value=$3", state.toString(), SETTINGS_PREFIX + accountId, saved,
        });
    }

    private static JSONObject post(String url, String method, String authorization, JSONObject payload) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        connection.setRequestMethod(method);
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(5000);
        connection.setReadTimeout(5000);
        connection.setRequestProperty("Authorization", authorization);
        connection.setRequestProperty("Content-Type", "application/json");
        connection.setDoOutput(true);
        try {
            try (java.io.OutputStream out = connection.getOutputStream()) {
                out.write(payload.toString().getBytes(StandardCharsets.UTF_8));
            }
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) throw new IOException("Gmail push renewal failed");
            if (status == 204) return new JSONObject();
            try (InputStream input = connection.getInputStream(); ByteArrayOutputStream data = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[1024];
                for (int read; (read = input.read(buffer)) != -1;) {
                    if (data.size() + read > 4096) throw new IOException("Invalid watch response");
                    data.write(buffer, 0, read);
                }
                return new JSONObject(data.toString("UTF-8"));
            }
        } finally {
            connection.disconnect();
        }
    }
}
