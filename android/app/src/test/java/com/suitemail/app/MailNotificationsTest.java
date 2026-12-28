package com.suitemail.app;

import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;
import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;

public class MailNotificationsTest {
    @Test public void normalizesValidTimestampsToMilliseconds() {
        assertEquals(1704067200000L, MailNotifications.normalizeTimestampMs(1704067200000L));
        assertEquals(1704067200000L, MailNotifications.normalizeTimestampMs(1704067200L));
    }

    @Test public void rejectsMissingOrNonPositiveTimestamps() {
        assertEquals(-1L, MailNotifications.normalizeTimestampMs(0L));
        assertEquals(-1L, MailNotifications.normalizeTimestampMs(-500L));
    }

    @Test public void detectsThreadContextForNotificationActions() throws Exception {
        assertTrue(MailNotifications.hasThreadContext(
            new JSONObject().put("accountId", "acc-1").put("threadId", "thread-1")
        ));
        assertFalse(MailNotifications.hasThreadContext(
            new JSONObject().put("accountId", "acc-1")
        ));
        assertFalse(MailNotifications.hasThreadContext(
            new JSONObject().put("accountId", "acc-1").put("threadId", "   ")
        ));
        assertFalse(MailNotifications.hasThreadContext(null));
    }

    @Test public void normalizesAndCapsSmartReplies() {
        CharSequence[] normalized = MailNotifications.normalizeSmartReplies(Arrays.asList(
            "  Sounds good!  ",
            "",
            null,
            "Sounds   good!",
            "I'll take a look\ntomorrow.",
            "Thanks for the update.",
            "Fourth option ignored"
        ));
        assertEquals(3, normalized.length);
        assertEquals("Sounds good!", normalized[0].toString());
        assertEquals("I'll take a look tomorrow.", normalized[1].toString());
        assertEquals("Thanks for the update.", normalized[2].toString());
        assertEquals(0, MailNotifications.normalizeSmartReplies(Collections.emptyList()).length);
        assertEquals(0, MailNotifications.normalizeSmartReplies(null).length);
    }

    @Test public void mapsIntentActionsAndGeneratesUniqueRequestCodes() {
        assertEquals("archive", MailNotifications.mapIntentAction(MailNotifications.ACTION_ARCHIVE));
        assertEquals("mark_read", MailNotifications.mapIntentAction(MailNotifications.ACTION_MARK_READ));
        assertEquals("reply", MailNotifications.mapIntentAction(MailNotifications.ACTION_REPLY));
        assertNull(MailNotifications.mapIntentAction("com.suitemail.app.action.UNKNOWN"));
        assertNull(MailNotifications.mapIntentAction(null));

        Set<Integer> codes = new HashSet<>();
        for (int id = 10; id <= 12; id++) {
            codes.add(MailNotifications.requestCode(id, MailNotifications.SLOT_OPEN));
            codes.add(MailNotifications.requestCode(id, MailNotifications.SLOT_ARCHIVE));
            codes.add(MailNotifications.requestCode(id, MailNotifications.SLOT_MARK_READ));
            codes.add(MailNotifications.requestCode(id, MailNotifications.SLOT_REPLY));
        }
        assertEquals(12, codes.size());
    }

    @Test public void providesDistinctNonZeroIconsForWatchActions() {
        int archiveIcon = MailNotifications.actionIconRes("archive");
        int markReadIcon = MailNotifications.actionIconRes("mark_read");
        int replyIcon = MailNotifications.actionIconRes("reply");
        int unsubscribeIcon = MailNotifications.actionIconRes("unsubscribe");
        assertNotEquals(0, archiveIcon);
        assertNotEquals(0, markReadIcon);
        assertNotEquals(0, replyIcon);
        assertNotEquals(0, unsubscribeIcon);
        assertEquals(4, new HashSet<>(Arrays.asList(archiveIcon, markReadIcon, replyIcon, unsubscribeIcon)).size());
        assertEquals(0, MailNotifications.actionIconRes("unknown"));
        assertEquals(0, MailNotifications.actionIconRes(null));
    }

    @Test public void selectsToastMessageNamesForEachActionOutcome() {
        assertEquals("notification_toast_archived", MailNotifications.toastMessageName("archive", "success"));
        assertEquals("notification_toast_archive_queued", MailNotifications.toastMessageName("archive", "queued"));
        assertEquals("notification_toast_archive_failed", MailNotifications.toastMessageName("archive", "failed"));
        assertEquals("notification_toast_marked_read", MailNotifications.toastMessageName("mark_read", "success"));
        assertEquals("notification_toast_mark_read_queued", MailNotifications.toastMessageName("mark_read", "queued"));
        assertEquals("notification_toast_mark_read_failed", MailNotifications.toastMessageName("mark_read", "failed"));
        assertEquals("notification_toast_replied", MailNotifications.toastMessageName("reply", "success"));
        assertEquals("notification_toast_reply_queued", MailNotifications.toastMessageName("reply", "queued"));
        assertEquals("notification_toast_reply_failed", MailNotifications.toastMessageName("reply", "failed"));
        assertEquals("notification_toast_unsubscribed", MailNotifications.toastMessageName("unsubscribe", "success"));
        assertEquals("notification_toast_unsubscribe_queued", MailNotifications.toastMessageName("unsubscribe", "queued"));
        assertEquals("notification_toast_unsubscribe_failed", MailNotifications.toastMessageName("unsubscribe", "failed"));
        assertEquals("unsubscribe", MailNotifications.mapIntentAction(MailNotifications.ACTION_UNSUBSCRIBE));
        assertNull(MailNotifications.toastMessageName("unknown", "success"));
        assertNull(MailNotifications.toastMessageName("archive", "nope"));
        assertNull(MailNotifications.toastMessageName(null, "success"));
        assertNull(MailNotifications.toastMessageName("archive", null));
    }

    @Test public void matchesThreadNotificationsByThreadOrMessageId() {
        Set<String> messageIds = new HashSet<>(Arrays.asList("msg-1", "imap:INBOX:42"));

        assertTrue(MailNotifications.matchesThreadNotification("acc-1", "thread-1", null, "acc-1", "thread-1", Collections.emptySet()));
        assertTrue(MailNotifications.matchesThreadNotification("acc-1", "other-thread", "msg-1", "acc-1", "thread-1", messageIds));
        assertTrue(MailNotifications.matchesThreadNotification("acc-1", "imap:INBOX:42", "imap:INBOX:42", "acc-1", "thread-1", messageIds));

        assertFalse(MailNotifications.matchesThreadNotification("acc-2", "thread-1", "msg-1", "acc-1", "thread-1", messageIds));
        assertFalse(MailNotifications.matchesThreadNotification("acc-1", "thread-2", "msg-2", "acc-1", "thread-1", messageIds));
        assertFalse(MailNotifications.matchesThreadNotification("acc-1", null, null, "acc-1", "thread-1", messageIds));
        assertFalse(MailNotifications.matchesThreadNotification("acc-1", "thread-1", null, "", "thread-1", messageIds));
    }
}
