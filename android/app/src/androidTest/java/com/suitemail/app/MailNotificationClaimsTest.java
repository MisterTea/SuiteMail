package com.suitemail.app;

import android.content.Context;
import android.content.SharedPreferences;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import org.junit.Test;
import org.junit.runner.RunWith;

import static org.junit.Assert.*;

@RunWith(AndroidJUnit4.class)
public class MailNotificationClaimsTest {
    @Test public void onlyOneCallerClaimsTheSameGmailArrival() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        SharedPreferences prefs = BackgroundMailScheduler.prefs(context);
        String accountId = UUID.randomUUID().toString();
        String secondAccountId = UUID.randomUUID().toString();
        String messageId = UUID.randomUUID().toString();
        CountDownLatch start = new CountDownLatch(1);
        ExecutorService callers = Executors.newFixedThreadPool(2);
        try {
            Future<Boolean> background = callers.submit(() -> {
                start.await();
                return MailNotifications.claimGmailArrival(context, accountId, messageId);
            });
            Future<Boolean> foreground = callers.submit(() -> {
                start.await();
                return MailNotifications.claimGmailArrival(context, accountId, messageId);
            });
            start.countDown();

            assertNotEquals(background.get(5, TimeUnit.SECONDS), foreground.get(5, TimeUnit.SECONDS));
            assertFalse(MailNotifications.claimGmailArrival(context, accountId, messageId));
            assertTrue(MailNotifications.claimGmailArrival(context, secondAccountId, messageId));
        } finally {
            callers.shutdownNow();
            prefs.edit().remove("gmail_notified_message_ids:" + accountId)
                .remove("gmail_notified_message_ids:" + secondAccountId).commit();
        }
    }
}
