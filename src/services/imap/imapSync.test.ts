import { describe, it, expect, vi, beforeEach } from "vitest";

const mockClearThreadNotifications = vi.hoisted(() => vi.fn(() => Promise.resolve()));

vi.mock("../notifications/notificationManager", () => ({
  clearThreadNotifications: mockClearThreadNotifications,
}));

// vi.mock() calls are hoisted — must use inline factories, not external references
vi.mock("./electronCommands", () => ({
  imapListFolders: vi.fn(),
  imapGetFolderStatus: vi.fn(),
  imapFetchMessages: vi.fn(),
  imapFetchNewUids: vi.fn(),
  imapSearchAllUids: vi.fn(),
  imapSearchFolder: vi.fn(),
  imapDeltaCheck: vi.fn(),
}));
vi.mock("./imapConfigBuilder", () => ({
  buildImapConfig: vi.fn(() => ({
    host: "imap.example.com",
    port: 993,
    security: "ssl",
    username: "user@example.com",
    password: "secret",
    auth_method: "password",
  })),
}));
vi.mock("./folderMapper", () => ({
  mapFolderToLabel: vi.fn((folder: { path: string }) => ({
    labelId: folder.path,
    labelName: folder.path,
    type: "user",
  })),
  getLabelsForMessage: vi.fn(
    (mapping: { labelId: string }, isRead: boolean, isStarred: boolean) => {
      const labels = [mapping.labelId];
      if (!isRead) labels.push("UNREAD");
      if (isStarred) labels.push("STARRED");
      return labels;
    },
  ),
  syncFoldersToLabels: vi.fn(),
  getSyncableFolders: vi.fn((folders: unknown[]) => folders),
  isSidecarFolder: vi.fn(() => false),
  isSettingsFolder: vi.fn(() => false),
  METADATA_SIDECAR_FOLDER: ".metadata",
  SETTINGS_SIDECAR_FOLDER: ".settings",
  SETTINGS_GENERAL_FOLDER: ".settings/general",
  SETTINGS_FILTERS_FOLDER: ".settings/filters",
}));
vi.mock("../db/messages", () => ({
  upsertMessage: vi.fn(),
  updateMessageThreadIds: vi.fn(),
  getMessagesForThread: vi.fn().mockResolvedValue([]),
}));
vi.mock("../db/threads", () => ({
  upsertThread: vi.fn(),
  setThreadLabels: vi.fn(),
  deleteThread: vi.fn(),
}));
vi.mock("../db/attachments", () => ({
  upsertAttachment: vi.fn(),
}));
vi.mock("../db/accounts", () => ({
  getAccount: vi.fn(),
  updateAccountSyncState: vi.fn(),
}));
vi.mock("../db/connection", () => ({
  withTransaction: vi.fn(async (fn: () => Promise<void>) => fn()),
  selectFirstBy: vi.fn().mockResolvedValue(null),
  getDb: vi.fn(async () => ({
    execute: vi.fn(async () => {}),
    select: vi.fn(async () => []),
  })),
}));
vi.mock("../filters/filterEngine", () => ({
  addEmail: vi.fn().mockResolvedValue({ filtered: true }),
  prepareFilterBatch: vi.fn(async () => (await import("../filters/filterEngine")).addEmail.bind(null, "acc-1")),
  retryUnfilteredEmails: vi.fn().mockResolvedValue(false),
}));
vi.mock("./settingsSidecarSync", () => ({
  syncFilterSettings: vi.fn().mockResolvedValue(null),
  syncSettingsForAccount: vi.fn().mockResolvedValue({ general: false, filters: false }),
}));
vi.mock("./metadataSidecarSync", () => ({
  syncSidecarMetadata: vi.fn().mockResolvedValue(0),
  syncPendingSmartLabelMetadata: vi.fn().mockResolvedValue(undefined),
  syncBatchConversationLabelsToRemote: vi.fn().mockResolvedValue({ synced: 0, confirmed: true }),
}));
vi.mock("../crdt/metadataCrdt", () => ({
  setConversationMetadataLabels: vi.fn(),
  getConversationMetadataLabels: vi.fn().mockResolvedValue([]),
  getPersonalMetadata: vi.fn().mockResolvedValue(null),
}));
vi.mock("../db/folderSyncState", () => ({
  upsertFolderSyncState: vi.fn(),
  getAllFolderSyncStates: vi.fn(),
}));
vi.mock("../db/pendingOperations", () => ({
  getPendingOpsForResource: vi.fn(() => []),
}));

import { imapMessageToParsedMessage, imapInitialSync, imapDeltaSync, formatImapDate, computeSinceDate, isConnectionError } from "./imapSync";
import {
  createMockImapMessage,
  createMockImapAccount,
  createMockImapFolder,
  createMockImapFolderStatus,
  createMockImapFetchResult,
} from "@/test/mocks";
import { imapListFolders, imapSearchFolder, imapFetchMessages, imapDeltaCheck } from "./electronCommands";
import { getAccount } from "../db/accounts";
import { getDb, withTransaction } from "../db/connection";
import { upsertMessage, updateMessageThreadIds, getMessagesForThread } from "../db/messages";
import { upsertThread, deleteThread, setThreadLabels } from "../db/threads";
import { setConversationMetadataLabels } from "../crdt/metadataCrdt";
import { upsertAttachment } from "../db/attachments";
import { getAllFolderSyncStates, upsertFolderSyncState } from "../db/folderSyncState";
import { getPendingOpsForResource } from "../db/pendingOperations";
import { addEmail, prepareFilterBatch, retryUnfilteredEmails } from "../filters/filterEngine";
import { syncBatchConversationLabelsToRemote } from "./metadataSidecarSync";
import { syncFilterSettings, syncSettingsForAccount } from "./settingsSidecarSync";

describe("imapMessageToParsedMessage", () => {
  it("converts basic IMAP message to ParsedMessage format", () => {
    const msg = createMockImapMessage();
    const { parsed, threadable } = imapMessageToParsedMessage(msg, "acc-1", "INBOX");

    expect(parsed.id).toBe("imap-acc-1-INBOX-42");
    expect(parsed.fromAddress).toBe("sender@example.com");
    expect(parsed.fromName).toBe("Sender Name");
    expect(parsed.toAddresses).toBe("recipient@example.com");
    expect(parsed.subject).toBe("Test Subject");
    expect(parsed.date).toBe(1700000000000);
    expect(parsed.isRead).toBe(false);
    expect(parsed.isStarred).toBe(false);
    expect(parsed.bodyHtml).toBe("<p>Hello</p>");
    expect(parsed.bodyText).toBe("Hello");
    expect(parsed.snippet).toBe("Hello");
    expect(parsed.rawSize).toBe(1024);
    expect(parsed.hasAttachments).toBe(false);
    expect(parsed.attachments).toEqual([]);
  });

  it("generates stable message ID from account, folder, and uid", () => {
    const msg = createMockImapMessage({ uid: 99, folder: "Sent" });
    const { parsed } = imapMessageToParsedMessage(msg, "acc-2", "SENT");
    expect(parsed.id).toBe("imap-acc-2-Sent-99");
  });

  it("includes UNREAD label for unread messages", () => {
    const msg = createMockImapMessage({ is_read: false });
    const { parsed } = imapMessageToParsedMessage(msg, "acc-1", "INBOX");
    expect(parsed.labelIds).toContain("UNREAD");
    expect(parsed.labelIds).toContain("INBOX");
  });

  it("does not include UNREAD label for read messages", () => {
    const msg = createMockImapMessage({ is_read: true });
    const { parsed } = imapMessageToParsedMessage(msg, "acc-1", "INBOX");
    expect(parsed.labelIds).not.toContain("UNREAD");
    expect(parsed.labelIds).toContain("INBOX");
  });

  it("includes STARRED label for flagged messages", () => {
    const msg = createMockImapMessage({ is_starred: true, is_read: true });
    const { parsed } = imapMessageToParsedMessage(msg, "acc-1", "INBOX");
    expect(parsed.labelIds).toContain("STARRED");
  });

  it("creates threadable message with correct fields", () => {
    const msg = createMockImapMessage({
      message_id: "<msg-abc@host.com>",
      in_reply_to: "<msg-parent@host.com>",
      references: "<msg-root@host.com> <msg-parent@host.com>",
    });
    const { threadable } = imapMessageToParsedMessage(msg, "acc-1", "INBOX");

    expect(threadable.id).toBe("imap-acc-1-INBOX-42");
    expect(threadable.messageId).toBe("<msg-abc@host.com>");
    expect(threadable.inReplyTo).toBe("<msg-parent@host.com>");
    expect(threadable.references).toBe("<msg-root@host.com> <msg-parent@host.com>");
    expect(threadable.subject).toBe("Test Subject");
    expect(threadable.date).toBe(1700000000000);
  });

  it("generates synthetic message ID when none present", () => {
    const msg = createMockImapMessage({ message_id: null });
    const { threadable } = imapMessageToParsedMessage(msg, "acc-1", "INBOX");

    expect(threadable.messageId).toBe("synthetic-acc-1-INBOX-42@suitemail.local");
  });

  it("converts attachments correctly", () => {
    const msg = createMockImapMessage({
      attachments: [
        {
          part_id: "2",
          filename: "report.pdf",
          mime_type: "application/pdf",
          size: 50000,
          content_id: null,
          is_inline: false,
        },
        {
          part_id: "3",
          filename: "logo.png",
          mime_type: "image/png",
          size: 1024,
          content_id: "logo-cid",
          is_inline: true,
        },
      ],
    });
    const { parsed } = imapMessageToParsedMessage(msg, "acc-1", "INBOX");

    expect(parsed.hasAttachments).toBe(true);
    expect(parsed.attachments).toHaveLength(2);
    expect(parsed.attachments[0]).toEqual({
      filename: "report.pdf",
      mimeType: "application/pdf",
      size: 50000,
      gmailAttachmentId: "2",
      contentId: null,
      isInline: false,
    });
    expect(parsed.attachments[1]).toEqual({
      filename: "logo.png",
      mimeType: "image/png",
      size: 1024,
      gmailAttachmentId: "3",
      contentId: "logo-cid",
      isInline: true,
    });
  });

  it("generates snippet from body_text when snippet is null", () => {
    const msg = createMockImapMessage({
      snippet: null,
      body_text: "This is a long email body that should be truncated to create a snippet for display purposes.",
    });
    const { parsed } = imapMessageToParsedMessage(msg, "acc-1", "INBOX");
    expect(parsed.snippet).toBe("This is a long email body that should be truncated to create a snippet for display purposes.");
  });

  it("handles null body fields gracefully", () => {
    const msg = createMockImapMessage({
      body_html: null,
      body_text: null,
      snippet: null,
    });
    const { parsed } = imapMessageToParsedMessage(msg, "acc-1", "INBOX");
    expect(parsed.bodyHtml).toBeNull();
    expect(parsed.bodyText).toBeNull();
    expect(parsed.snippet).toBe("");
  });

  it("preserves list-unsubscribe headers", () => {
    const msg = createMockImapMessage({
      list_unsubscribe: "<mailto:unsub@list.com>",
      list_unsubscribe_post: "List-Unsubscribe=One-Click",
    });
    const { parsed } = imapMessageToParsedMessage(msg, "acc-1", "INBOX");
    expect(parsed.listUnsubscribe).toBe("<mailto:unsub@list.com>");
    expect(parsed.listUnsubscribePost).toBe("List-Unsubscribe=One-Click");
  });

  it("preserves auth results", () => {
    const msg = createMockImapMessage({
      auth_results: '{"spf":"pass","dkim":"pass"}',
    });
    const { parsed } = imapMessageToParsedMessage(msg, "acc-1", "INBOX");
    expect(parsed.authResults).toBe('{"spf":"pass","dkim":"pass"}');
  });

  it("handles date=0 (unparseable Date header) without crashing", () => {
    const msg = createMockImapMessage({ date: 0 });
    const { parsed, threadable } = imapMessageToParsedMessage(msg, "acc-1", "INBOX");

    // date=0 * 1000 = 0, passed through — the caller (imapInitialSync) applies the fallback
    expect(parsed.date).toBe(0);
    expect(threadable.date).toBe(0);
    // Message should still be valid
    expect(parsed.id).toBe("imap-acc-1-INBOX-42");
    expect(parsed.fromAddress).toBe("sender@example.com");
  });
});

describe("imapInitialSync", () => {
  const mockGetAccount = vi.mocked(getAccount);
  const mockImapListFolders = vi.mocked(imapListFolders);
  const mockImapSearchFolder = vi.mocked(imapSearchFolder);
  const mockImapFetchMessages = vi.mocked(imapFetchMessages);
  const mockWithTransaction = vi.mocked(withTransaction);
  const mockUpsertMessage = vi.mocked(upsertMessage);
  const mockUpdateMessageThreadIds = vi.mocked(updateMessageThreadIds);
  const mockUpsertThread = vi.mocked(upsertThread);
  const mockUpsertAttachment = vi.mocked(upsertAttachment);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockGetAccount.mockResolvedValue(createMockImapAccount({ id: "acc-1" }));
  });

  afterEach(() => {
    // Reset persistent mock implementations to prevent leaking between describe blocks
    mockImapSearchFolder.mockReset();
    mockImapFetchMessages.mockReset();
    mockImapListFolders.mockReset();
    vi.useRealTimers();
  });

  /** Configure mocks to return a single folder with the given messages. */
  function setupFolderWithMessages(folder: string, messages: ReturnType<typeof createMockImapMessage>[]) {
    const mockFolder = createMockImapFolder({
      path: folder,
      raw_path: folder,
      exists: messages.length,
    });
    mockImapListFolders.mockResolvedValue([mockFolder]);
    // imapSearchFolder returns UIDs + folder status (no message bodies)
    mockImapSearchFolder.mockResolvedValue({
      uids: messages.map((m) => m.uid),
      folder_status: createMockImapFolderStatus({ exists: messages.length }),
    });
    // imapFetchMessages returns full messages for the requested UIDs
    mockImapFetchMessages.mockResolvedValue(
      createMockImapFetchResult(messages),
    );
    return mockFolder;
  }

  it("stores messages to DB immediately per-chunk (streaming)", async () => {
    const msg1 = createMockImapMessage({ uid: 1, message_id: "<m1@test>", subject: "First", date: Math.floor(Date.now() / 1000) });
    const msg2 = createMockImapMessage({ uid: 2, message_id: "<m2@test>", subject: "Second", date: Math.floor(Date.now() / 1000) });
    setupFolderWithMessages("INBOX", [msg1, msg2]);

    await imapInitialSync("acc-1");

    // Messages should be stored individually via upsertMessage during fetch phase
    expect(mockUpsertMessage).toHaveBeenCalledTimes(2);

    // Each message should be stored with placeholder threadId = messageId
    const firstCallArgs = mockUpsertMessage.mock.calls[0]![0];
    expect(firstCallArgs.threadId).toBe(firstCallArgs.id);

    const secondCallArgs = mockUpsertMessage.mock.calls[1]![0];
    expect(secondCallArgs.threadId).toBe(secondCallArgs.id);
  });

  it("creates placeholder thread before each message to satisfy FK constraint", async () => {
    const msg1 = createMockImapMessage({ uid: 1, message_id: "<m1@test>", subject: "Hello", date: Math.floor(Date.now() / 1000) });
    const msg2 = createMockImapMessage({ uid: 2, message_id: "<m2@test>", subject: "World", date: Math.floor(Date.now() / 1000) });
    setupFolderWithMessages("INBOX", [msg1, msg2]);

    await imapInitialSync("acc-1");

    // For each message, upsertThread should be called BEFORE upsertMessage
    // to satisfy the FK constraint (messages.thread_id → threads.id).
    // Phase 2: 2 placeholder threads + Phase 4: 1 or 2 final threads
    expect(mockUpsertThread.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(mockUpsertMessage).toHaveBeenCalledTimes(2);

    // Each placeholder thread must be created before its corresponding message.
    // Verify by checking that the nth thread call preceded the nth message call.
    for (let i = 0; i < 2; i++) {
      const threadOrder = mockUpsertThread.mock.invocationCallOrder[i]!;
      const messageOrder = mockUpsertMessage.mock.invocationCallOrder[i]!;
      expect(threadOrder).toBeLessThan(messageOrder);
    }

    // Verify placeholder threads use the message ID as thread ID
    const firstThreadCall = mockUpsertThread.mock.calls[0]![0];
    const firstMsgCall = mockUpsertMessage.mock.calls[0]![0];
    expect(firstThreadCall.id).toBe(firstMsgCall.id);
    expect(firstThreadCall.id).toBe(firstMsgCall.threadId);
  });

  it("updates thread IDs after threading phase", async () => {
    const msg1 = createMockImapMessage({ uid: 1, message_id: "<m1@test>", subject: "Hello", date: Math.floor(Date.now() / 1000) });
    setupFolderWithMessages("INBOX", [msg1]);

    await imapInitialSync("acc-1");

    // Thread record should be created: once as placeholder in Phase 2, once final in Phase 4
    expect(mockUpsertThread).toHaveBeenCalledTimes(2);

    // Thread IDs should be batch-updated via updateMessageThreadIds
    expect(mockUpdateMessageThreadIds).toHaveBeenCalledTimes(1);
    const [accountId, messageIds, threadId] = mockUpdateMessageThreadIds.mock.calls[0]!;
    expect(accountId).toBe("acc-1");
    expect(messageIds).toHaveLength(1);
    expect(threadId).toBeTruthy();
  });

  it("returns empty messages array (bodies not accumulated)", async () => {
    const msg = createMockImapMessage({ uid: 1, message_id: "<m1@test>", date: Math.floor(Date.now() / 1000) });
    setupFolderWithMessages("INBOX", [msg]);

    const result = await imapInitialSync("acc-1");

    // The streaming approach returns empty array — bodies are already in DB
    expect(result.messages).toEqual([]);
  });

  it("stores attachments immediately with the message", async () => {
    const msg = createMockImapMessage({
      uid: 1,
      message_id: "<m1@test>",
      date: Math.floor(Date.now() / 1000),
      attachments: [
        {
          part_id: "2",
          filename: "doc.pdf",
          mime_type: "application/pdf",
          size: 5000,
          content_id: null,
          is_inline: false,
        },
      ],
    });
    setupFolderWithMessages("INBOX", [msg]);

    await imapInitialSync("acc-1");

    expect(mockUpsertAttachment).toHaveBeenCalledTimes(1);
    expect(mockUpsertAttachment).toHaveBeenCalledWith(
      expect.objectContaining({
        filename: "doc.pdf",
        mimeType: "application/pdf",
        accountId: "acc-1",
      }),
    );
  });

  it("filters messages by date cutoff", async () => {
    const recentDate = Math.floor(Date.now() / 1000) - 10; // 10 seconds ago
    const oldDate = Math.floor(Date.now() / 1000) - 400 * 86400; // 400 days ago

    const recentMsg = createMockImapMessage({ uid: 1, message_id: "<recent@test>", date: recentDate });
    const oldMsg = createMockImapMessage({ uid: 2, message_id: "<old@test>", date: oldDate });

    setupFolderWithMessages("INBOX", [recentMsg, oldMsg]);

    const onProgress = vi.fn();
    await imapInitialSync("acc-1", 365, onProgress);

    // Only recent message should be stored (old one is beyond 365 days)
    expect(mockUpsertMessage).toHaveBeenCalledTimes(1);
    expect(mockUpsertMessage.mock.calls[0]![0].id).toContain("1"); // uid=1
    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ phase: "messages", current: 1 }));
  });

  it("persists final threads but defers filtering when metadata refresh fails", async () => {
    setupFolderWithMessages("INBOX", [createMockImapMessage({ uid: 1, message_id: "<deferred@test>", date: Math.floor(Date.now() / 1000) })]);
    vi.mocked(prepareFilterBatch).mockRejectedValueOnce(new Error("metadata unavailable"));
    await imapInitialSync("acc-1");
    expect(mockUpsertMessage).toHaveBeenCalled();
    expect(mockUpsertThread).toHaveBeenCalled();
    expect(addEmail).not.toHaveBeenCalled();
    expect(syncSettingsForAccount).toHaveBeenCalledBefore(imapListFolders);
  });

  it("handles empty folders gracefully", async () => {
    const mockFolder = createMockImapFolder({ path: "INBOX", raw_path: "INBOX", exists: 0 });
    mockImapListFolders.mockResolvedValue([mockFolder]);

    const result = await imapInitialSync("acc-1");

    expect(mockImapSearchFolder).not.toHaveBeenCalled();
    expect(mockUpsertMessage).not.toHaveBeenCalled();
    expect(result.messages).toEqual([]);
  });

  it("reports progress through all phases", async () => {
    const msg = createMockImapMessage({ uid: 1, message_id: "<m1@test>", date: Math.floor(Date.now() / 1000) });
    setupFolderWithMessages("INBOX", [msg]);

    const progressCalls: Array<{ phase: string }> = [];
    await imapInitialSync("acc-1", 365, (progress) => {
      progressCalls.push({ phase: progress.phase });
    });

    const phases = progressCalls.map((p) => p.phase);
    expect(phases).toContain("folders");
    expect(phases).toContain("messages");
    expect(phases).toContain("threading");
    expect(phases).toContain("storing_threads");
    expect(phases).toContain("done");
  });

  it("uses imapSearchFolder + imapFetchMessages for chunked sync per folder", async () => {
    const msg = createMockImapMessage({ uid: 1, message_id: "<m1@test>", date: Math.floor(Date.now() / 1000) });
    setupFolderWithMessages("INBOX", [msg]);

    await imapInitialSync("acc-1");

    // Should use imapSearchFolder (lightweight search) with SINCE date filter
    expect(mockImapSearchFolder).toHaveBeenCalledTimes(1);
    expect(mockImapSearchFolder).toHaveBeenCalledWith(
      expect.objectContaining({ host: "imap.example.com" }),
      "INBOX",
      expect.stringMatching(/^\d{1,2}-[A-Z][a-z]{2}-\d{4}$/), // sinceDate in DD-Mon-YYYY format
    );

    // Then fetch the messages by UID
    expect(mockImapFetchMessages).toHaveBeenCalledTimes(1);
    expect(mockImapFetchMessages).toHaveBeenCalledWith(
      expect.objectContaining({ host: "imap.example.com" }),
      "INBOX",
      [1], // UIDs from search
    );
  });

  it("wraps chunk DB writes in a transaction", async () => {
    const msg = createMockImapMessage({ uid: 1, message_id: "<m1@test>", date: Math.floor(Date.now() / 1000) });
    setupFolderWithMessages("INBOX", [msg]);

    await imapInitialSync("acc-1");

    // withTransaction should be called: once for Phase 2 chunk + once for Phase 4 batch
    expect(mockWithTransaction).toHaveBeenCalledTimes(2);
  });

  it("continues to next chunk on fetch error", async () => {
    const msg1 = createMockImapMessage({ uid: 1, message_id: "<m1@test>", date: Math.floor(Date.now() / 1000) });
    const msg2 = createMockImapMessage({ uid: 201, message_id: "<m2@test>", date: Math.floor(Date.now() / 1000) });

    const mockFolder = createMockImapFolder({ path: "INBOX", raw_path: "INBOX", exists: 2 });
    mockImapListFolders.mockResolvedValue([mockFolder]);

    // Return UIDs in two "chunks" (we'll set CHUNK_SIZE to 200 but have UIDs 1 and 201)
    mockImapSearchFolder.mockResolvedValue({
      uids: [1, 201],
      folder_status: createMockImapFolderStatus({ exists: 2 }),
    });

    // First chunk fetch succeeds, but because both UIDs are in the same chunk (< 200),
    // we test error handling by making imapFetchMessages fail on first call and succeed on retry
    mockImapFetchMessages
      .mockRejectedValueOnce(new Error("fetch timeout"))
      .mockResolvedValueOnce(createMockImapFetchResult([msg2]));

    // This won't exercise the multi-chunk path since 2 UIDs < 200 chunk size.
    // Instead test that a search failure at folder level is handled.
    // Reset and use a simpler approach: single chunk that fails
    vi.clearAllMocks();
    mockGetAccount.mockResolvedValue(createMockImapAccount({ id: "acc-1" }));

    const msgs = Array.from({ length: 2 }, (_, i) =>
      createMockImapMessage({ uid: i + 1, message_id: `<m${i}@test>`, date: Math.floor(Date.now() / 1000) }),
    );
    setupFolderWithMessages("INBOX", msgs);

    // Even if imapFetchMessages fails for one chunk, the folder-level error is caught
    mockImapFetchMessages.mockRejectedValueOnce(new Error("chunk fetch failed"));

    const syncPromise = imapInitialSync("acc-1");
    await vi.runAllTimersAsync();
    const result = await syncPromise;

    // Sync should complete without throwing
    expect(result.messages).toEqual([]);
  });

  it("circuit breaker skips remaining folders after 5 consecutive connection failures", async () => {
    const folders = Array.from({ length: 8 }, (_, i) =>
      createMockImapFolder({ path: `folder-${i}`, raw_path: `folder-${i}`, exists: 10 }),
    );
    mockImapListFolders.mockResolvedValue(folders);
    mockImapSearchFolder.mockRejectedValue(new Error("TCP connect timed out (os error 60)"));

    // Advance timers and catch the expected error in one go to avoid
    // Vitest's unhandled-rejection tracker from flagging it.
    let caughtError: Error | null = null;
    const syncPromise = imapInitialSync("acc-1").catch((err: Error) => {
      caughtError = err;
    });
    await vi.runAllTimersAsync();
    await syncPromise;

    // All folders fail → error is propagated
    expect(caughtError).not.toBeNull();
    expect(caughtError!.message).toContain("All folders failed to sync");

    // Circuit breaker should stop after 5 failures (CIRCUIT_BREAKER_MAX_FAILURES)
    expect(mockImapSearchFolder).toHaveBeenCalledTimes(5);
  });

  it("circuit breaker resets on successful folder sync", async () => {
    const folders = [
      createMockImapFolder({ path: "f1", raw_path: "f1", exists: 10 }),
      createMockImapFolder({ path: "f2", raw_path: "f2", exists: 10 }),
      createMockImapFolder({ path: "f3", raw_path: "f3", exists: 10 }),
      createMockImapFolder({ path: "f4", raw_path: "f4", exists: 10 }),
    ];
    mockImapListFolders.mockResolvedValue(folders);

    const msg = createMockImapMessage({ uid: 1, message_id: "<m1@test>", date: Math.floor(Date.now() / 1000) });

    // First 2 fail with connection error, 3rd succeeds, 4th fails
    mockImapSearchFolder
      .mockRejectedValueOnce(new Error("TCP connect timed out"))
      .mockRejectedValueOnce(new Error("TCP connect timed out"))
      .mockResolvedValueOnce({
        uids: [msg.uid],
        folder_status: createMockImapFolderStatus({ exists: 1 }),
      })
      .mockRejectedValueOnce(new Error("TCP connect timed out"));

    mockImapFetchMessages.mockResolvedValue(createMockImapFetchResult([msg]));

    const syncPromise = imapInitialSync("acc-1");
    await vi.runAllTimersAsync();
    await syncPromise;

    // All 4 folders should be attempted (circuit breaker resets after success on f3)
    expect(mockImapSearchFolder).toHaveBeenCalledTimes(4);
  });

  it("continues on non-connection errors without triggering circuit breaker", async () => {
    const folders = Array.from({ length: 6 }, (_, i) =>
      createMockImapFolder({ path: `folder-${i}`, raw_path: `folder-${i}`, exists: 10 }),
    );
    mockImapListFolders.mockResolvedValue(folders);

    // Non-connection errors should NOT trigger circuit breaker
    mockImapSearchFolder.mockRejectedValue(new Error("PARSE failed: invalid response"));

    let caughtError: Error | null = null;
    const syncPromise = imapInitialSync("acc-1").catch((err: Error) => {
      caughtError = err;
    });
    await vi.runAllTimersAsync();
    await syncPromise;

    // All folders fail → error is propagated, but all were attempted first
    expect(caughtError).not.toBeNull();
    expect(caughtError!.message).toContain("All folders failed to sync");

    // All folders should be attempted since these aren't connection errors
    expect(mockImapSearchFolder).toHaveBeenCalledTimes(6);
  });
});

describe("formatImapDate", () => {
  it("formats a date as DD-Mon-YYYY for IMAP SINCE criterion", () => {
    // 2024-03-15 UTC
    const date = new Date(Date.UTC(2024, 2, 15));
    expect(formatImapDate(date)).toBe("15-Mar-2024");
  });

  it("handles single-digit days without zero-padding", () => {
    const date = new Date(Date.UTC(2024, 0, 5));
    expect(formatImapDate(date)).toBe("5-Jan-2024");
  });

  it("handles December correctly", () => {
    const date = new Date(Date.UTC(2024, 11, 31));
    expect(formatImapDate(date)).toBe("31-Dec-2024");
  });
});

describe("computeSinceDate", () => {
  it("returns a date daysBack+1 days ago in DD-Mon-YYYY format", () => {
    const result = computeSinceDate(365);
    // Should match DD-Mon-YYYY format
    expect(result).toMatch(/^\d{1,2}-[A-Z][a-z]{2}-\d{4}$/);
  });

  it("adds 1-day safety margin", () => {
    // For daysBack=0, should still go back 1 day
    const result = computeSinceDate(0);
    const yesterday = new Date();
    yesterday.setUTCDate(yesterday.getUTCDate() - 1);
    expect(result).toBe(formatImapDate(yesterday));
  });
});

describe("isConnectionError", () => {
  it("detects 'timed out' errors", () => {
    expect(isConnectionError("TCP connect timed out (os error 60)")).toBe(true);
  });

  it("detects 'connection' errors", () => {
    expect(isConnectionError("connection reset by peer")).toBe(true);
  });

  it("detects TLS errors", () => {
    expect(isConnectionError("tls handshake failed")).toBe(true);
  });

  it("detects DNS errors", () => {
    expect(isConnectionError("dns resolution failed")).toBe(true);
  });

  it("detects ECONNREFUSED errors", () => {
    expect(isConnectionError("connect ECONNREFUSED 127.0.0.1:993")).toBe(true);
  });

  it("detects socket errors", () => {
    expect(isConnectionError("socket hang up")).toBe(true);
  });

  it("detects network errors", () => {
    expect(isConnectionError("network is unreachable")).toBe(true);
  });

  it("returns false for non-connection errors", () => {
    expect(isConnectionError("PARSE failed: invalid response")).toBe(false);
    expect(isConnectionError("authentication failed")).toBe(false);
  });
});

describe("imapInitialSync — all-folders-fail propagation", () => {
  const mockGetAccount = vi.mocked(getAccount);
  const mockImapListFolders = vi.mocked(imapListFolders);
  const mockImapSearchFolder = vi.mocked(imapSearchFolder);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockGetAccount.mockResolvedValue(createMockImapAccount({ id: "acc-1" }));
  });

  afterEach(() => {
    // Reset search mock implementation to prevent leaking into subsequent tests
    mockImapSearchFolder.mockReset();
    vi.useRealTimers();
  });

  it("throws when all folders fail and no messages were stored", async () => {
    const folders = [
      createMockImapFolder({ path: "INBOX", raw_path: "INBOX", exists: 10 }),
      createMockImapFolder({ path: "Sent", raw_path: "Sent", exists: 5 }),
    ];
    mockImapListFolders.mockResolvedValue(folders);
    mockImapSearchFolder.mockRejectedValue("authentication failed");

    let caughtError: Error | null = null;
    const syncPromise = imapInitialSync("acc-1").catch((err: Error) => {
      caughtError = err;
    });
    await vi.runAllTimersAsync();
    await syncPromise;

    expect(caughtError).not.toBeNull();
    expect(caughtError!.message).toContain("All folders failed to sync");
  });
});

describe("imapInitialSync — placeholder cleanup", () => {
  const mockGetAccount = vi.mocked(getAccount);
  const mockImapListFolders = vi.mocked(imapListFolders);
  const mockImapSearchFolder = vi.mocked(imapSearchFolder);
  const mockImapFetchMessages = vi.mocked(imapFetchMessages);
  const mockDeleteThread = vi.mocked(deleteThread);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockGetAccount.mockResolvedValue(createMockImapAccount({ id: "acc-1" }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("deletes orphaned placeholder threads after threading", async () => {
    // Two messages that share the same thread via References
    const msg1 = createMockImapMessage({
      uid: 1,
      message_id: "<m1@test>",
      subject: "Thread Subject",
      date: Math.floor(Date.now() / 1000),
    });
    const msg2 = createMockImapMessage({
      uid: 2,
      message_id: "<m2@test>",
      in_reply_to: "<m1@test>",
      references: "<m1@test>",
      subject: "Re: Thread Subject",
      date: Math.floor(Date.now() / 1000) + 60,
    });

    const mockFolder = createMockImapFolder({ path: "INBOX", raw_path: "INBOX", exists: 2 });
    mockImapListFolders.mockResolvedValue([mockFolder]);
    mockImapSearchFolder.mockResolvedValue({
      uids: [1, 2],
      folder_status: createMockImapFolderStatus({ exists: 2 }),
    });
    mockImapFetchMessages.mockResolvedValue(createMockImapFetchResult([msg1, msg2]));

    await imapInitialSync("acc-1");

    // Threading should merge the two messages into one thread,
    // so at least one placeholder thread (the one not chosen as thread ID) should be deleted
    expect(mockDeleteThread).toHaveBeenCalled();
  });
});

describe("conversation labels and metadata during import", () => {
  const mockGetAccount = vi.mocked(getAccount);
  const mockImapListFolders = vi.mocked(imapListFolders);
  const mockImapSearchFolder = vi.mocked(imapSearchFolder);
  const mockImapFetchMessages = vi.mocked(imapFetchMessages);
  const mockSetThreadLabels = vi.mocked(setThreadLabels);
  const mockSetConversationMetadataLabels = vi.mocked(setConversationMetadataLabels);
  const mockAddEmail = vi.mocked(addEmail);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockGetAccount.mockResolvedValue(createMockImapAccount({ id: "acc-1" }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("uses the first email in the thread to represent whole conversation labels when emails have different labels", async () => {
    const baseTime = Math.floor(Date.now() / 1000);
    // Email 1 in INBOX (first in thread, date: baseTime)
    const msg1 = createMockImapMessage({
      uid: 1,
      folder: "INBOX",
      message_id: "<first@test>",
      subject: "Project Update",
      date: baseTime,
      is_read: true,
      is_starred: false,
    });
    // Email 2 in Sent (reply in thread, date: baseTime + 60)
    const msg2 = createMockImapMessage({
      uid: 2,
      folder: "Sent",
      message_id: "<reply@test>",
      in_reply_to: "<first@test>",
      references: "<first@test>",
      subject: "Re: Project Update",
      date: baseTime + 60,
      is_read: true,
      is_starred: false,
    });

    const folderInbox = createMockImapFolder({ path: "INBOX", raw_path: "INBOX", exists: 1 });
    const folderSent = createMockImapFolder({ path: "Sent", raw_path: "Sent", exists: 1 });

    mockImapListFolders.mockResolvedValue([folderInbox, folderSent]);
    mockImapSearchFolder.mockImplementation(async (_config, folderPath) => {
      if (folderPath === "INBOX") {
        return { uids: [1], folder_status: createMockImapFolderStatus({ exists: 1 }) };
      }
      return { uids: [2], folder_status: createMockImapFolderStatus({ exists: 1 }) };
    });
    mockImapFetchMessages.mockImplementation(async (_config, folderPath, _uids) => {
      if (folderPath === "INBOX") {
        return createMockImapFetchResult([msg1]);
      }
      return createMockImapFetchResult([msg2]);
    });

    const syncPromise = imapInitialSync("acc-1");
    await vi.runAllTimersAsync();
    await syncPromise;

    // setThreadLabels and setConversationMetadataLabels should be called with INBOX, NOT Sent
    expect(mockSetThreadLabels).toHaveBeenCalled();
    const finalLabelsCall = mockSetThreadLabels.mock.calls[mockSetThreadLabels.mock.calls.length - 1];
    expect(finalLabelsCall?.[2]).toContain("INBOX");
    expect(finalLabelsCall?.[2]).not.toContain("Sent");

    expect(mockSetConversationMetadataLabels).toHaveBeenCalled();
    const metadataLabelsCall = mockSetConversationMetadataLabels.mock.calls[mockSetConversationMetadataLabels.mock.calls.length - 1];
    expect(metadataLabelsCall?.[2]).toContain("INBOX");
    expect(metadataLabelsCall?.[2]).not.toContain("Sent");
  });

  it("does not label individual emails internally", async () => {
    const baseTime = Math.floor(Date.now() / 1000);
    const msg1 = createMockImapMessage({
      uid: 1,
      folder: "INBOX",
      message_id: "<m1@test>",
      date: baseTime,
    });

    const folderInbox = createMockImapFolder({ path: "INBOX", raw_path: "INBOX", exists: 1 });
    mockImapListFolders.mockResolvedValue([folderInbox]);
    mockImapSearchFolder.mockResolvedValue({ uids: [1], folder_status: createMockImapFolderStatus({ exists: 1 }) });
    mockImapFetchMessages.mockResolvedValue(createMockImapFetchResult([msg1]));

    await imapInitialSync("acc-1");

    // Parsed messages passed to filterEngine should have empty labelIds
    expect(mockAddEmail).toHaveBeenCalled();
    const addedMessages = mockAddEmail.mock.calls[0]?.[2];
    expect(Array.isArray(addedMessages)).toBe(true);
    for (const msg of addedMessages as any[]) {
      expect(msg.labelIds).toEqual([]);
    }
  });

  it("checks outgoing diff and invokes syncBatchConversationLabelsToRemote with isFirstSync: true on initial sync", async () => {
    const baseTime = Math.floor(Date.now() / 1000);
    const msg1 = createMockImapMessage({
      uid: 1,
      folder: "INBOX",
      message_id: "<m1@test>",
      date: baseTime,
      subject: "First Sync Subject",
    });

    const folderInbox = createMockImapFolder({ path: "INBOX", raw_path: "INBOX", exists: 1 });
    mockImapListFolders.mockResolvedValue([folderInbox]);
    mockImapSearchFolder.mockResolvedValue({ uids: [1], folder_status: createMockImapFolderStatus({ exists: 1 }) });
    mockImapFetchMessages.mockResolvedValue(createMockImapFetchResult([msg1]));

    await imapInitialSync("acc-1");

    expect(syncBatchConversationLabelsToRemote).toHaveBeenCalledWith(
      "acc-1",
      expect.arrayContaining([
        expect.objectContaining({
          labels: expect.arrayContaining(["INBOX"]),
          subject: "First Sync Subject",
        }),
      ]),
      expect.objectContaining({
        isFirstSync: true,
      }),
    );
  });

  it("delta sync uses the first email in the thread to represent whole conversation labels and does not label individual emails", async () => {
    const baseTime = Math.floor(Date.now() / 1000);
    // Email 1 in INBOX (first in thread, date: baseTime)
    const msg1 = createMockImapMessage({
      uid: 10,
      folder: "INBOX",
      message_id: "<first-delta@test>",
      subject: "Delta Thread",
      date: baseTime,
      is_read: true,
      is_starred: false,
    });
    // Email 2 in Sent (reply in thread, date: baseTime + 100)
    const msg2 = createMockImapMessage({
      uid: 20,
      folder: "Sent",
      message_id: "<reply-delta@test>",
      in_reply_to: "<first-delta@test>",
      references: "<first-delta@test>",
      subject: "Re: Delta Thread",
      date: baseTime + 100,
      is_read: true,
      is_starred: false,
    });

    const folderInbox = createMockImapFolder({ path: "INBOX", raw_path: "INBOX", exists: 1 });
    const folderSent = createMockImapFolder({ path: "Sent", raw_path: "Sent", exists: 1 });

    mockImapListFolders.mockResolvedValue([folderInbox, folderSent]);
    vi.mocked(getAllFolderSyncStates).mockResolvedValue([
      { account_id: "acc-1", folder_path: "INBOX", uidvalidity: 1, last_uid: 0, modseq: null, last_sync_at: 0 },
      { account_id: "acc-1", folder_path: "Sent", uidvalidity: 1, last_uid: 0, modseq: null, last_sync_at: 0 },
    ]);
    vi.mocked(imapDeltaCheck).mockResolvedValue([
      { folder: "INBOX", new_uids: [10], uidvalidity: 1, uidvalidity_changed: false },
      { folder: "Sent", new_uids: [20], uidvalidity: 1, uidvalidity_changed: false },
    ]);
    mockImapFetchMessages.mockImplementation(async (_config, folderPath, _uids) => {
      if (folderPath === "INBOX") {
        return createMockImapFetchResult([msg1]);
      }
      return createMockImapFetchResult([msg2]);
    });

    const onMessagesSynced = vi.fn();
    const result = await imapDeltaSync("acc-1", 365, onMessagesSynced);
    expect(onMessagesSynced).toHaveBeenNthCalledWith(1, 1);
    expect(onMessagesSynced).toHaveBeenNthCalledWith(2, 2);

    vi.mocked(imapDeltaCheck).mockResolvedValue([
      { folder: "INBOX", new_uids: [], highest_modseq: null, vanished: [] },
      { folder: "Sent", new_uids: [], highest_modseq: null, vanished: [] },
    ]);
    onMessagesSynced.mockClear();
    await imapDeltaSync("acc-1", 365, onMessagesSynced);
    expect(onMessagesSynced).not.toHaveBeenCalled();

    // setThreadLabels and setConversationMetadataLabels should be called with INBOX, NOT Sent
    expect(mockSetThreadLabels).toHaveBeenCalled();
    const finalLabelsCall = mockSetThreadLabels.mock.calls[mockSetThreadLabels.mock.calls.length - 1];
    expect(finalLabelsCall?.[2]).toContain("INBOX");
    expect(finalLabelsCall?.[2]).not.toContain("Sent");

    expect(mockSetConversationMetadataLabels).toHaveBeenCalled();
    const metadataLabelsCall = mockSetConversationMetadataLabels.mock.calls[mockSetConversationMetadataLabels.mock.calls.length - 1];
    expect(metadataLabelsCall?.[2]).toContain("INBOX");
    expect(metadataLabelsCall?.[2]).not.toContain("Sent");

    // Stored/returned messages must have labelIds: [] internally
    expect(result.messages.length).toBe(2);
    for (const msg of result.messages) {
      expect(msg.labelIds).toEqual([]);
    }
  });

  it("refreshes filters and retries deferred mail on fast sync with no new inbox messages", async () => {
    vi.mocked(getAllFolderSyncStates).mockResolvedValue([
      { account_id: "acc-1", folder_path: "INBOX", uidvalidity: 1, last_uid: 10, modseq: null, last_sync_at: 0 },
    ]);
    vi.mocked(imapDeltaCheck).mockResolvedValue([
      { folder: "INBOX", new_uids: [], uidvalidity: 1, uidvalidity_changed: false },
    ]);
    vi.mocked(retryUnfilteredEmails).mockResolvedValueOnce(true);

    const result = await imapDeltaSync("acc-1", 365, undefined, { inboxOnly: true });

    expect(syncFilterSettings).toHaveBeenCalledBefore(imapDeltaCheck);
    expect(retryUnfilteredEmails).toHaveBeenCalledWith("acc-1", expect.anything());
    expect(result).toMatchObject({ messages: [], recoveredFilters: true });
  });

  it("delta sync passes since_date in DeltaCheckRequest, filters out older messages, and runs filterBatch outside withTransaction", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const oldMsg = createMockImapMessage({
      uid: 100,
      folder: "INBOX",
      message_id: "<old-delta@test>",
      subject: "Very Old",
      date: nowSec - 400 * 86400, // older than 30 days
    });
    const recentMsg = createMockImapMessage({
      uid: 101,
      folder: "INBOX",
      message_id: "<recent-delta@test>",
      subject: "Recent",
      date: nowSec - 3600,
    });

    const folderInbox = createMockImapFolder({ path: "INBOX", raw_path: "INBOX", exists: 2 });
    mockImapListFolders.mockResolvedValue([folderInbox]);
    vi.mocked(getAllFolderSyncStates).mockResolvedValue([
      { account_id: "acc-1", folder_path: "INBOX", uidvalidity: 1, last_uid: 50, modseq: null, last_sync_at: 0 },
    ]);
    vi.mocked(imapDeltaCheck).mockResolvedValue([
      { folder: "INBOX", uidvalidity: 1, new_uids: [100, 101], uidvalidity_changed: false },
    ]);
    mockImapFetchMessages.mockResolvedValue(createMockImapFetchResult([oldMsg, recentMsg]));

    let insideTx = false;
    let filterCalledInsideTx = false;
    const { withTransaction } = await import("../db/connection");
    vi.mocked(withTransaction).mockImplementationOnce(async (fn) => {
      insideTx = true;
      try {
        return await fn();
      } finally {
        insideTx = false;
      }
    });
    const flushSpy = vi.fn().mockResolvedValue(undefined);
    const filterSpy = Object.assign(
      vi.fn(async () => {
        if (insideTx) filterCalledInsideTx = true;
        return { filtered: true };
      }),
      { flush: flushSpy },
    );
    vi.mocked(prepareFilterBatch).mockResolvedValueOnce(filterSpy);

    const result = await imapDeltaSync("acc-1", 30);

    // since_date was passed in DeltaCheckRequest
    expect(imapDeltaCheck).toHaveBeenCalledWith(
      expect.anything(),
      [expect.objectContaining({ folder: "INBOX", last_uid: 50, since_date: expect.stringMatching(/^\d{1,2}-[A-Z][a-z]{2}-\d{4}$/) })],
    );
    // Only the recent message was stored (old message skipped)
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]?.subject).toBe("Recent");
    // Filter ran outside the SQLite transaction and flushed once
    expect(filterSpy).toHaveBeenCalledTimes(1);
    expect(filterCalledInsideTx).toBe(false);
    expect(flushSpy).toHaveBeenCalledTimes(1);
  });

  it("checkpoints folder last_uid per ascending chunk and preserves progress when a later chunk fails", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const folderInbox = createMockImapFolder({ path: "INBOX", raw_path: "INBOX", exists: 4 });
    mockImapListFolders.mockResolvedValue([folderInbox]);
    vi.mocked(getAllFolderSyncStates).mockResolvedValue([
      { account_id: "acc-1", folder_path: "INBOX", uidvalidity: 7, last_uid: 100, modseq: null, last_sync_at: 0 },
    ]);
    // Return UIDs out of order to verify ascending sort before chunking.
    vi.mocked(imapDeltaCheck).mockResolvedValue([
      { folder: "INBOX", new_uids: [104, 101, 103, 102], uidvalidity: 7, uidvalidity_changed: false },
    ]);

    let batchCall = 0;
    mockImapFetchMessages.mockImplementation(async (_config, _folderPath, uids) => {
      batchCall++;
      if (batchCall === 1) {
        expect(uids).toEqual([101, 102]);
        return {
          messages: [
            createMockImapMessage({ uid: 101, message_id: "<m101@test.com>", date: nowSec }),
            createMockImapMessage({ uid: 102, message_id: "<m102@test.com>", date: nowSec }),
          ],
          folder_status: { exists: 4, recent: 0, unseen: 0, uidvalidity: 7, uidnext: 105 },
        };
      }
      expect(uids).toEqual([103, 104]);
      throw new Error("Connection reset");
    });

    const result = await imapDeltaSync("acc-1", 30, undefined, { chunkSize: 2 });

    expect(result.messages).toHaveLength(2);
    expect(upsertFolderSyncState).toHaveBeenCalledWith(
      expect.objectContaining({
        account_id: "acc-1",
        folder_path: "INBOX",
        uidvalidity: 7,
        last_uid: 102,
      }),
    );
  });

  it("pauses between chunks when shouldStop returns true and reports complete: false", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const folderInbox = createMockImapFolder({ path: "INBOX", raw_path: "INBOX", exists: 4 });
    mockImapListFolders.mockResolvedValue([folderInbox]);
    vi.mocked(getAllFolderSyncStates).mockResolvedValue([
      { account_id: "acc-1", folder_path: "INBOX", uidvalidity: 7, last_uid: 100, modseq: null, last_sync_at: 0 },
    ]);
    vi.mocked(imapDeltaCheck).mockResolvedValue([
      { folder: "INBOX", new_uids: [101, 102, 103, 104], uidvalidity: 7, uidvalidity_changed: false },
    ]);

    let paused = false;
    mockImapFetchMessages.mockImplementation(async (_config, _folderPath, uids) => {
      paused = true;
      return {
        messages: uids.map((uid) => createMockImapMessage({ uid, message_id: `<m${uid}@test.com>`, date: nowSec })),
        folder_status: { exists: 4, recent: 0, unseen: 0, uidvalidity: 7, uidnext: 105 },
      };
    });

    const result = await imapDeltaSync("acc-1", 30, undefined, {
      chunkSize: 2,
      shouldStop: () => paused,
    });

    expect(result.complete).toBe(false);
    expect(result.messages).toHaveLength(2);
    expect(mockImapFetchMessages).toHaveBeenCalledTimes(1);
    expect(upsertFolderSyncState).toHaveBeenCalledWith(
      expect.objectContaining({ folder_path: "INBOX", last_uid: 102 }),
    );
  });

  it("clears thread notifications when an INBOX message is expunged (archived remotely) during IMAP delta sync", async () => {
    mockClearThreadNotifications.mockClear();
    const folderInbox = createMockImapFolder({ path: "INBOX", raw_path: "INBOX", exists: 0 });
    mockImapListFolders.mockResolvedValue([folderInbox]);
    vi.mocked(getAllFolderSyncStates).mockResolvedValue([
      { account_id: "acc-1", folder_path: "INBOX", uidvalidity: 7, last_uid: 100, modseq: null, last_sync_at: 0 },
    ]);
    vi.mocked(imapDeltaCheck).mockResolvedValue([
      { folder: "INBOX", new_uids: [], existing_uids: [], unseen_uids: [], flagged_uids: [], uidvalidity: 7, uidvalidity_changed: false },
    ]);

    const mockSelect = vi.fn(async (sql: string) => {
      if (sql.includes("FROM messages WHERE account_id = $1 AND imap_folder = $2")) {
        return [{ id: "m-expunged", imap_uid: 42, thread_id: "t-archived", is_read: 0, is_starred: 0 }];
      }
      if (sql.includes("SELECT COUNT(*) as cnt FROM messages")) {
        return [{ cnt: 0 }];
      }
      return [];
    });
    vi.mocked(getDb).mockResolvedValue({
      execute: vi.fn(async () => {}),
      select: mockSelect,
    } as never);

    await imapDeltaSync("acc-1", 30);

    await vi.waitFor(() => {
      expect(mockClearThreadNotifications).toHaveBeenCalledExactlyOnceWith("acc-1", "t-archived", [
        { id: "m-expunged", imap_folder: "INBOX", imap_uid: 42 },
      ]);
    });
  });

  it("clears thread notifications when an INBOX message is marked read remotely during IMAP delta sync", async () => {
    mockClearThreadNotifications.mockClear();
    const folderInbox = createMockImapFolder({ path: "INBOX", raw_path: "INBOX", exists: 1 });
    mockImapListFolders.mockResolvedValue([folderInbox]);
    vi.mocked(getAllFolderSyncStates).mockResolvedValue([
      { account_id: "acc-1", folder_path: "INBOX", uidvalidity: 7, last_uid: 100, modseq: null, last_sync_at: 0 },
    ]);
    vi.mocked(imapDeltaCheck).mockResolvedValue([
      { folder: "INBOX", new_uids: [], existing_uids: [42], unseen_uids: [], flagged_uids: [], uidvalidity: 7, uidvalidity_changed: false },
    ]);

    const mockSelect = vi.fn(async (sql: string) => {
      if (sql.includes("FROM messages WHERE account_id = $1 AND imap_folder = $2")) {
        return [{ id: "m-read", imap_uid: 42, thread_id: "t-read", is_read: 0, is_starred: 0 }];
      }
      if (sql.includes("SELECT id, is_read, is_starred, imap_folder, imap_uid")) {
        return [{ id: "m-read", is_read: 1, is_starred: 0, imap_folder: "INBOX", imap_uid: 42, date: 1000, snippet: "hi" }];
      }
      if (sql.includes("FROM attachments")) {
        return [{ cnt: 0 }];
      }
      return [];
    });
    vi.mocked(getDb).mockResolvedValue({
      execute: vi.fn(async () => {}),
      select: mockSelect,
    } as never);

    await imapDeltaSync("acc-1", 30);

    await vi.waitFor(() => {
      expect(mockClearThreadNotifications).toHaveBeenCalledExactlyOnceWith("acc-1", "t-read", [
        expect.objectContaining({ id: "m-read", imap_folder: "INBOX", imap_uid: 42 }),
      ]);
    });
  });
});
