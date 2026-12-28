package com.suitemail.app;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Base64;
import static org.junit.Assert.*;

public class BackgroundMailWorkerTest {
    private static JSONObject added(String id,String threadId) throws Exception {
        return new JSONObject().put("messagesAdded",new JSONArray().put(new JSONObject().put("message",
            new JSONObject().put("id",id).put("threadId",threadId))));
    }

    @Test public void fetchesNewConversationsAsOneMessageAndRepliesAsThreads() throws Exception {
        JSONObject changes=new JSONObject().put("history",new JSONArray()
            .put(added("new1","new1"))      // brand-new conversation
            .put(added("reply1","old1"))    // reply in an existing thread
            .put(added("new2","new2"))
            .put(added("reply2","new2")));  // new conversation that already has a reply
        assertEquals(Arrays.asList("new2","old1","m:new1"),BackgroundMailWorker.downloadsFor(changes));
    }

    @Test public void ordersThreadsByLatestActivityAndIgnoresEmptyPages() throws Exception {
        JSONObject changes=new JSONObject().put("history",new JSONArray()
            .put(added("a2","a1")).put(added("b1","b1")).put(added("a3","a1")));
        assertEquals(Arrays.asList("a1","m:b1"),BackgroundMailWorker.downloadsFor(changes));
        assertTrue(BackgroundMailWorker.downloadsFor(new JSONObject().put("historyId","9")).isEmpty());
    }

    @Test public void wrapsASingleMessageAsAPartialThread() throws Exception {
        JSONObject message=new JSONObject().put("id","t1").put("threadId","t1").put("historyId","42");
        JSONObject thread=BackgroundMailWorker.singleMessageThread(message);
        assertEquals("t1",thread.getString("id"));
        assertEquals("42",thread.getString("historyId"));
        assertTrue(thread.getBoolean("partial"));
        assertEquals("t1",thread.getJSONArray("messages").getJSONObject(0).getString("id"));
    }

    @Test public void schedulesBackgroundSyncEveryFifteenMinutes() {
        assertEquals(15, BackgroundMailScheduler.INTERVAL_MINUTES);
    }

    @Test public void parsesSenderHeadersAndQuietHours() {
        String[] named = BackgroundMailWorker.parseSender("\"Brian Baraty\" <Brian@Example.com>");
        assertEquals("Brian Baraty", named[0]);
        assertEquals("brian@example.com", named[1]);

        String[] bare = BackgroundMailWorker.parseSender("alice@example.com");
        assertEquals("alice@example.com", bare[0]);
        assertEquals("alice@example.com", bare[1]);

        assertTrue(BackgroundMailWorker.isWithinQuietHours("22:00", "07:00", 23, 30));
        assertTrue(BackgroundMailWorker.isWithinQuietHours("22:00", "07:00", 6, 45));
        assertFalse(BackgroundMailWorker.isWithinQuietHours("22:00", "07:00", 12, 0));
        assertTrue(BackgroundMailWorker.isWithinQuietHours("09:00", "17:00", 12, 0));
        assertFalse(BackgroundMailWorker.isWithinQuietHours("09:00", "17:00", 18, 0));
    }

    @Test public void extractsOnlyUnreadInboxMessagesNotFromSelf() throws Exception {
        JSONObject msg = new JSONObject()
            .put("id", "m1")
            .put("threadId", "t1")
            .put("internalDate", "1704067200000")
            .put("snippet", "Hello   there")
            .put("labelIds", new JSONArray().put("INBOX").put("UNREAD"))
            .put("payload", new JSONObject().put("headers", new JSONArray()
                .put(new JSONObject().put("name", "From").put("value", "Brian Baraty <brian@example.com>"))
                .put(new JSONObject().put("name", "Subject").put("value", "Happy Thanksgiving"))));
        BackgroundMailWorker.NotifiableMessage note = BackgroundMailWorker.extractNotifiableMessage(
            BackgroundMailWorker.singleMessageThread(msg), "me@example.com"
        );
        assertNotNull(note);
        assertEquals("m1", note.messageId);
        assertEquals("t1", note.threadId);
        assertEquals("Brian Baraty", note.fromName);
        assertEquals("brian@example.com", note.fromAddress);
        assertEquals("Happy Thanksgiving", note.subject);
        assertEquals("Hello there", note.snippet);
        assertEquals(1704067200000L, note.timestampMs);

        // Self-sent should be ignored
        assertNull(BackgroundMailWorker.extractNotifiableMessage(
            BackgroundMailWorker.singleMessageThread(msg), "brian@example.com"
        ));

        // Read message should be ignored
        msg.put("labelIds", new JSONArray().put("INBOX"));
        assertNull(BackgroundMailWorker.extractNotifiableMessage(
            BackgroundMailWorker.singleMessageThread(msg), "me@example.com"
        ));
    }

    @Test public void summarizesTheGmailBodyBeforeShowingAnIndividualNotification() throws Exception {
        String update = "The Lakeway planning board approved the factory expansion on Tuesday.";
        String body = "Good morning, Lake Travis & Westlake!\n" + update
            + "\nOn Monday, Pat wrote:\n> The planning board has rejected the Lakeway factory expansion.";
        JSONObject payload = new JSONObject().put("mimeType", "multipart/alternative")
            .put("headers", new JSONArray().put(new JSONObject().put("name", "Subject").put("value", "Lakeway development")))
            .put("parts", new JSONArray().put(new JSONObject().put("mimeType", "text/plain")
                .put("body", new JSONObject().put("data", Base64.getUrlEncoder().encodeToString(body.getBytes(StandardCharsets.UTF_8))))));
        JSONObject message = new JSONObject().put("id", "m1").put("threadId", "t1")
            .put("labelIds", new JSONArray().put("INBOX").put("UNREAD"))
            .put("snippet", "Good morning, Lake Travis!").put("payload", payload);
        BackgroundMailWorker.NotifiableMessage note = BackgroundMailWorker.extractNotifiableMessage(message, "me@example.com");

        assertEquals(update, note.preview(null, BackgroundMailWorker.SummaryMode.HEURISTIC));
        assertEquals("Good morning, Lake Travis!", note.preview(null, BackgroundMailWorker.SummaryMode.NONE));
    }

    @Test public void fallsBackToTheProviderPreviewWhenTheBodyHasOnlyAGreeting() throws Exception {
        JSONObject message = new JSONObject().put("id", "g1").put("subject", "Inbox update")
            .put("bodyPreview", "Hello, team!").put("bodyContent", "Hello, team!").put("bodyContentType", "text");
        BackgroundMailWorker.NotifiableMessage note =
            BackgroundMailWorker.extractGraphNotifiableMessage(message, "me@example.com", null);
        assertEquals("Hello, team!", note.preview(null, BackgroundMailWorker.SummaryMode.HEURISTIC));
    }

    @Test public void resolvesSenderForSummaryFromNameOrAddress() {
        BackgroundMailWorker.NotifiableMessage named = new BackgroundMailWorker.NotifiableMessage(
            "m1", "t1", "Brian Baraty", "brian@example.com", "Hi", "snippet", 0L, () -> "");
        assertEquals("Brian Baraty", named.senderForSummary());

        BackgroundMailWorker.NotifiableMessage bareAddress = new BackgroundMailWorker.NotifiableMessage(
            "m2", "t2", "press@rahewitt.com", "press@rahewitt.com", "Hi", "snippet", 0L, () -> "");
        assertEquals("press@rahewitt.com", bareAddress.senderForSummary());

        BackgroundMailWorker.NotifiableMessage fallback = new BackgroundMailWorker.NotifiableMessage(
            "m3", "t3", "New mail", "sender@example.com", "Hi", "snippet", 0L, () -> "");
        assertEquals("sender@example.com", fallback.senderForSummary());

        BackgroundMailWorker.NotifiableMessage unknown = new BackgroundMailWorker.NotifiableMessage(
            "m4", "t4", "New mail", "", "Hi", "snippet", 0L, () -> "");
        assertEquals("Unknown", unknown.senderForSummary());
    }

    @Test public void encryptsAndDecryptsCredentialsWithAesGcm() throws Exception {
        byte[] key = new byte[32];
        for (int i = 0; i < key.length; i++) key[i] = (byte) (i + 1);
        String encrypted = BackgroundMailWorker.encryptWithKey("s3cr3t-password", key);
        assertTrue(encrypted.contains(":"));
        assertEquals("s3cr3t-password", BackgroundMailWorker.decryptWithKey(encrypted, key));
        // Plaintext values pass through unchanged
        assertEquals("plain-value", BackgroundMailWorker.decryptWithKey("plain-value", key));
    }

    @Test public void extractsNotifiableImapAndGraphMessages() throws Exception {
        JSONObject imapMsg = new JSONObject()
            .put("uid", 42)
            .put("folder", "INBOX")
            .put("from_address", "alice@example.com")
            .put("from_name", "Alice")
            .put("subject", "Hello IMAP")
            .put("snippet", "Checking   in")
            .put("date", 1704067200000L)
            .put("is_read", false)
            .put("is_draft", false);
        BackgroundMailWorker.NotifiableMessage imapNote =
            BackgroundMailWorker.extractImapNotifiableMessage(imapMsg, "me@example.com");
        assertNotNull(imapNote);
        assertEquals("imap:INBOX:42", imapNote.messageId);
        assertEquals("Alice", imapNote.fromName);
        assertEquals("alice@example.com", imapNote.fromAddress);
        assertEquals("Hello IMAP", imapNote.subject);
        assertEquals("Checking in", imapNote.snippet);

        // Read IMAP message ignored
        imapMsg.put("is_read", true);
        assertNull(BackgroundMailWorker.extractImapNotifiableMessage(imapMsg, "me@example.com"));

        JSONObject graphMsg = new JSONObject()
            .put("id", "g1")
            .put("conversationId", "conv1")
            .put("parentFolderId", "inbox-folder")
            .put("subject", "Hello Graph")
            .put("bodyPreview", "Meeting   tomorrow")
            .put("isRead", false)
            .put("isDraft", false)
            .put("from", new JSONObject().put("name", "Bob").put("address", "bob@example.com"));
        BackgroundMailWorker.NotifiableMessage graphNote =
            BackgroundMailWorker.extractGraphNotifiableMessage(graphMsg, "me@example.com", "inbox-folder");
        assertNotNull(graphNote);
        assertEquals("g1", graphNote.messageId);
        assertEquals("conv1", graphNote.threadId);
        assertEquals("Bob", graphNote.fromName);
        assertEquals("bob@example.com", graphNote.fromAddress);
        assertEquals("Hello Graph", graphNote.subject);
        assertEquals("Meeting tomorrow", graphNote.snippet);

        // Non-inbox folder ignored
        assertNull(BackgroundMailWorker.extractGraphNotifiableMessage(graphMsg, "me@example.com", "other-folder"));
    }

    @Test public void selectsBatchEntriesWithinQuotaBurstAndRaisesRunCap() throws Exception {
        assertEquals(80, BackgroundMailWorker.MAX_DOWNLOADS_PER_RUN);

        // 20 single messages (60 units each) -> 16 fit in 1,000-unit burst (960 units).
        JSONArray messages = new JSONArray();
        for (int i = 0; i < 20; i++) messages.put("m:msg" + i);
        assertEquals(16, BackgroundMailWorker.selectBatchEntries(messages, 80, BackgroundMailWorker.GMAIL_BURST_UNITS).size());
        assertEquals(5, BackgroundMailWorker.selectBatchEntries(messages, 5, BackgroundMailWorker.GMAIL_BURST_UNITS).size());

        // 12 full threads (120 units each) -> 8 fit in 1,000-unit burst (960 units).
        JSONArray threads = new JSONArray();
        for (int i = 0; i < 12; i++) threads.put("thread" + i);
        assertEquals(8, BackgroundMailWorker.selectBatchEntries(threads, 80, BackgroundMailWorker.GMAIL_BURST_UNITS).size());
    }

    @Test public void buildsMultipartBatchBodyForMixedMessagesAndThreads() {
        String body = BackgroundMailWorker.buildBatchBody("b_test", Arrays.asList("m:msg1", "thread2"));
        assertTrue(body.contains("--b_test\r\nContent-Type: application/http\r\nContent-ID: <0>\r\n\r\nGET /gmail/v1/users/me/messages/msg1?format=full\r\n\r\n"));
        assertTrue(body.contains("--b_test\r\nContent-Type: application/http\r\nContent-ID: <1>\r\n\r\nGET /gmail/v1/users/me/threads/thread2?format=full\r\n\r\n"));
        assertTrue(body.endsWith("--b_test--\r\n"));
    }
}
