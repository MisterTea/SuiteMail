package com.suitemail.app;

import androidx.annotation.NonNull;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

public final class GmailPushMessagingService extends FirebaseMessagingService {
    @Override public void onMessageReceived(@NonNull RemoteMessage message) {
        if ("gmail_changed".equals(message.getData().get("kind"))) {
            BackgroundMailPlugin.notifyGmailChanged();
            BackgroundMailScheduler.schedulePush(this);
        }
    }

    @Override public void onNewToken(@NonNull String token) {
        GmailPushRegistration.saveToken(this, token);
        BackgroundMailScheduler.schedulePush(this);
    }
}
