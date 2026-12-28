package com.suitemail.app;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;

public class NotificationActionRulesTest {
    @Test public void mapsActionsToGmailLabelsToRemove() {
        assertEquals("UNREAD", NotificationActionRules.labelToRemove("mark_read"));
        assertEquals("INBOX", NotificationActionRules.labelToRemove("archive"));
        assertNull(NotificationActionRules.labelToRemove("reply"));
        assertNull(NotificationActionRules.labelToRemove("unknown"));
    }

    @Test public void classifiesHttpOutcomesWithoutDuplicatingSends() {
        assertEquals("success", NotificationActionRules.outcomeForHttpStatus(200, false));
        assertEquals("success", NotificationActionRules.outcomeForHttpStatus(204, true));
        assertEquals("queued", NotificationActionRules.outcomeForHttpStatus(429, false));
        assertEquals("queued", NotificationActionRules.outcomeForHttpStatus(503, false));
        assertEquals("failed", NotificationActionRules.outcomeForHttpStatus(503, true));
        assertEquals("failed", NotificationActionRules.outcomeForHttpStatus(429, true));
        assertEquals("failed", NotificationActionRules.outcomeForHttpStatus(400, false));
        assertEquals("failed", NotificationActionRules.outcomeForHttpStatus(404, false));
    }

    @Test public void limitsBackgroundToastToRecentTaps() {
        long now = 1_700_000_020_000L;
        assertTrue(NotificationActionRules.shouldShowBackgroundToast(now - 2_000L, now));
        assertTrue(NotificationActionRules.shouldShowBackgroundToast(now - 15_000L, now));
        assertFalse(NotificationActionRules.shouldShowBackgroundToast(now - 15_001L, now));
        assertFalse(NotificationActionRules.shouldShowBackgroundToast(0L, now));
        assertFalse(NotificationActionRules.shouldShowBackgroundToast(now + 1_000L, now));
    }

    @Test public void parsesBothImapMessageIdFormats() {
        NotificationActionRules.ImapMessageRef bg = NotificationActionRules.parseImapMessageRef("imap:INBOX:42", "acc-1");
        assertNotNull(bg);
        assertEquals("INBOX", bg.folder);
        assertEquals(42, bg.uid);

        NotificationActionRules.ImapMessageRef db = NotificationActionRules.parseImapMessageRef("imap-acc-1-Work/Sub-Folder-123", "acc-1");
        assertNotNull(db);
        assertEquals("Work/Sub-Folder", db.folder);
        assertEquals(123, db.uid);

        assertNull(NotificationActionRules.parseImapMessageRef("imap:INBOX:0", "acc-1"));
        assertNull(NotificationActionRules.parseImapMessageRef("imap-other-INBOX-12", "acc-1"));
        assertNull(NotificationActionRules.parseImapMessageRef("not-imap", "acc-1"));
    }

    @Test public void removesLabelFromCachedBackgroundThread() throws Exception {
        JSONObject thread = new JSONObject().put(
            "messages",
            new JSONArray()
                .put(new JSONObject().put("id", "m1").put("labelIds", new JSONArray().put("INBOX").put("UNREAD")))
                .put(new JSONObject().put("id", "m2").put("labelIds", new JSONArray().put("INBOX")))
        );

        assertTrue(NotificationActionRules.removeLabelFromCachedThread(thread, "UNREAD"));
        assertEquals(1, thread.getJSONArray("messages").getJSONObject(0).getJSONArray("labelIds").length());
        assertEquals("INBOX", thread.getJSONArray("messages").getJSONObject(0).getJSONArray("labelIds").getString(0));
        assertFalse(NotificationActionRules.removeLabelFromCachedThread(thread, "UNREAD"));
    }

    @Test public void picksReplyTargetSkippingOwnMessagesAndBuildsMime() throws Exception {
        JSONObject incoming = new JSONObject()
            .put("labelIds", new JSONArray().put("INBOX").put("UNREAD"))
            .put("payload", new JSONObject().put("headers", new JSONArray()
                .put(new JSONObject().put("name", "From").put("value", "Alice <alice@example.com>"))
                .put(new JSONObject().put("name", "Reply-To").put("value", "reply@example.com"))
                .put(new JSONObject().put("name", "Subject").put("value", "Dinner tonight?"))
                .put(new JSONObject().put("name", "Message-ID").put("value", "<m1@example.com>"))));
        JSONObject mine = new JSONObject()
            .put("labelIds", new JSONArray().put("SENT"))
            .put("payload", new JSONObject().put("headers", new JSONArray()
                .put(new JSONObject().put("name", "From").put("value", "me@example.com"))));
        JSONObject thread = new JSONObject().put("messages", new JSONArray().put(incoming).put(mine));

        NotificationActionRules.ReplyTarget target = NotificationActionRules.replyTarget(
            thread, "me@example.com", null, null
        );
        assertNotNull(target);
        assertEquals("reply@example.com", target.recipient);
        assertEquals("Re: Dinner tonight?", target.subject);
        assertEquals("<m1@example.com>", target.inReplyTo);
        assertEquals("<m1@example.com>", target.references);

        String mime = NotificationActionRules.buildReplyMime(
            "me@example.com", target, "Sounds great!", null, "example.com", 1_704_067_200_000L, "1234-5678"
        );
        assertTrue(mime.contains("To: reply@example.com\r\n"));
        assertTrue(mime.contains("Subject: Re: Dinner tonight?\r\n"));
        assertTrue(mime.contains("In-Reply-To: <m1@example.com>\r\n"));
        String encoded = NotificationActionRules.base64Url(mime);
        assertFalse(encoded.contains("+"));
        assertFalse(encoded.contains("/"));
        assertFalse(encoded.contains("="));
    }

    @Test public void buildsReplyTargetFromLocalDbOrContextAndBuildsImapSidecar() throws Exception {
        JSONObject row = new JSONObject()
            .put("reply_to", "")
            .put("from_address", "Bob <bob@example.com>")
            .put("subject", "Re: Status")
            .put("message_id_header", "<msg-2@example.com>")
            .put("references_header", "<msg-1@example.com>");
        NotificationActionRules.ReplyTarget target = NotificationActionRules.replyTargetFromDbOrContext(
            row, "fallback@example.com", "Fallback"
        );
        assertNotNull(target);
        assertEquals("bob@example.com", target.recipient);
        assertEquals("Re: Status", target.subject);
        assertEquals("<msg-2@example.com>", target.inReplyTo);
        assertEquals("<msg-1@example.com> <msg-2@example.com>", target.references);

        NotificationActionRules.ReplyTarget fallback = NotificationActionRules.replyTargetFromDbOrContext(
            null, "Carol <carol@example.com>", "Hello"
        );
        assertNotNull(fallback);
        assertEquals("carol@example.com", fallback.recipient);
        assertEquals("Re: Hello", fallback.subject);

        assertTrue(NotificationActionRules.isSidecarFolder(".metadata"));
        assertTrue(NotificationActionRules.isSidecarFolder("Folders/.metadata"));
        assertFalse(NotificationActionRules.isSidecarFolder("INBOX"));

        String sidecar = NotificationActionRules.buildSidecarEmail(
            "me@example.com", "thread-9", java.util.Arrays.asList("archive"), 1_704_067_200_000L
        );
        assertTrue(sidecar.contains("Subject: SuperMail-Personal-Metadata: thread-9\r\n"));
        assertTrue(sidecar.contains("X-SuperMail-Sidecar: true\r\n"));
        assertTrue(sidecar.contains("\"personalLabels\":[\"archive\"]"));
    }

    @Test public void backgroundMailStoreRemoveLabelIsSafeUnderConcurrentAccess() throws Exception {
        java.io.File dir = java.nio.file.Files.createTempDirectory("bg-mail-store-concurrency").toFile();
        try {
            BackgroundMailStore store = new BackgroundMailStore(dir);
            JSONObject thread = new JSONObject().put(
                "messages",
                new JSONArray().put(new JSONObject().put("id", "m1").put("labelIds", new JSONArray().put("INBOX").put("UNREAD")))
            );
            store.put("acc_1", "thread_1", thread);

            int threads = 8;
            java.util.concurrent.ExecutorService pool = java.util.concurrent.Executors.newFixedThreadPool(threads);
            java.util.concurrent.CountDownLatch start = new java.util.concurrent.CountDownLatch(1);
            java.util.concurrent.CountDownLatch done = new java.util.concurrent.CountDownLatch(threads);
            java.util.concurrent.atomic.AtomicReference<Throwable> failure = new java.util.concurrent.atomic.AtomicReference<>();

            for (int i = 0; i < threads; i++) {
                final int idx = i;
                pool.submit(() -> {
                    try {
                        start.await();
                        if (idx % 2 == 0) {
                            store.removeLabel("acc_1", "thread_1", "UNREAD");
                        } else {
                            JSONArray listed = store.list(10);
                            assertEquals(1, listed.length());
                        }
                    } catch (Throwable t) {
                        failure.compareAndSet(null, t);
                    } finally {
                        done.countDown();
                    }
                });
            }
            start.countDown();
            assertTrue(done.await(10, java.util.concurrent.TimeUnit.SECONDS));
            pool.shutdownNow();
            assertNull("Unexpected concurrent error: " + failure.get(), failure.get());

            JSONArray finalEntries = store.list(10);
            assertEquals(1, finalEntries.length());
            JSONArray finalLabels = finalEntries.getJSONObject(0)
                .getJSONObject("thread")
                .getJSONArray("messages")
                .getJSONObject(0)
                .getJSONArray("labelIds");
            assertEquals(1, finalLabels.length());
            assertEquals("INBOX", finalLabels.getString(0));
        } finally {
            for (java.io.File f : dir.listFiles() != null ? dir.listFiles() : new java.io.File[0]) f.delete();
            dir.delete();
        }
    }

    @Test public void parsesUnsubscribeHeadersAndValidatesHttpsUrls() {
        NotificationActionRules.UnsubscribeTarget oneClick = NotificationActionRules.parseUnsubscribe(
            "<https://news.example.com/unsub?id=42>, <mailto:unsub@example.com?subject=Leave%20list>",
            "List-Unsubscribe=One-Click"
        );
        assertTrue(oneClick.hasActionableTarget());
        assertTrue(oneClick.canRunOneClickPost());
        assertFalse(oneClick.requiresBrowserOnly());
        assertEquals("https://news.example.com/unsub?id=42", oneClick.httpUrl);
        assertEquals("unsub@example.com?subject=Leave%20list", oneClick.mailtoAddress);

        String[] mailto = NotificationActionRules.parseMailtoUnsubscribe(oneClick.mailtoAddress);
        assertNotNull(mailto);
        assertEquals("unsub@example.com", mailto[0]);
        assertEquals("Leave list", mailto[1]);

        NotificationActionRules.UnsubscribeTarget browserOnly = NotificationActionRules.parseUnsubscribe(
            "<https://news.example.com/preferences>",
            ""
        );
        assertTrue(browserOnly.hasActionableTarget());
        assertFalse(browserOnly.canRunOneClickPost());
        assertTrue(browserOnly.requiresBrowserOnly());

        assertFalse(NotificationActionRules.isSafeUnsubscribeUrl("http://news.example.com/unsub"));
        assertFalse(NotificationActionRules.isSafeUnsubscribeUrl("https://127.0.0.1/unsub"));
        assertFalse(NotificationActionRules.isSafeUnsubscribeUrl("https://localhost/unsub"));
        assertFalse(NotificationActionRules.isSafeUnsubscribeUrl("https://192.168.1.5/unsub"));
        assertTrue(NotificationActionRules.isSafeUnsubscribeUrl("https://news.example.com/unsub"));
    }
}
