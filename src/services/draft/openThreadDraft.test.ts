import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  deleteMessage: vi.fn(),
  getMessagesForThread: vi.fn(),
  deleteThread: vi.fn(),
  getThreadLabelIds: vi.fn(),
  setThreadLabels: vi.fn(),
  removeThreads: vi.fn(),
  loadForwardAttachments: vi.fn().mockResolvedValue([]),
  openComposer: vi.fn(),
  setLastSavedAt: vi.fn(),
  listDrafts: vi.fn().mockResolvedValue([]),
}));

vi.mock("../db/messages", () => ({ deleteMessage: db.deleteMessage, getMessagesForThread: db.getMessagesForThread }));
vi.mock("../db/threads", () => ({ deleteThread: db.deleteThread, getThreadLabelIds: db.getThreadLabelIds, setThreadLabels: db.setThreadLabels }));
vi.mock("../gmail/tokenManager", () => ({ getGmailClient: vi.fn(async () => ({ listDrafts: db.listDrafts })) }));
vi.mock("../attachments/loadForwardAttachments", () => ({ loadForwardAttachments: db.loadForwardAttachments }));
vi.mock("@/stores/threadStore", () => ({ useThreadStore: { getState: () => ({ removeThreads: db.removeThreads }) } }));
vi.mock("@/stores/composerStore", () => ({
  useComposerStore: {
    getState: () => ({
      openComposer: db.openComposer,
      setLastSavedAt: db.setLastSavedAt,
    }),
  },
}));
vi.mock("@/stores/accountStore", () => ({
  useAccountStore: {
    getState: () => ({
      accounts: [{ id: "acc-1", provider: "gmail_api" }],
    }),
  },
}));

import { deleteStoredDraft, openThreadDraft } from "./openThreadDraft";

describe("openThreadDraft", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.loadForwardAttachments.mockResolvedValue([]);
    db.listDrafts.mockResolvedValue([]);
  });

  it("loads draft attachments, preserves quoted-comma recipients, and restores reply threading headers", async () => {
    const parentMsg = {
      id: "msg-parent",
      account_id: "acc-1",
      thread_id: "t-reply",
      message_id_header: "<parent@example.test>",
      subject: "Q3 Review",
      to_addresses: "me@example.test",
      cc_addresses: null,
      bcc_addresses: null,
      in_reply_to_header: null,
      references_header: null,
      body_html: "<p>Parent</p>",
      body_text: "Parent",
      date: 1700000000,
    };
    const draftMsg = {
      id: "msg-draft",
      account_id: "acc-1",
      thread_id: "t-reply",
      message_id_header: "<draft@example.test>",
      subject: "Re: Q3 Review",
      to_addresses: '"Doe, Jane" <jane.doe@example.test>',
      cc_addresses: '"Smith, Bob" <bob.smith@example.test>',
      bcc_addresses: null,
      in_reply_to_header: "<parent@example.test>",
      references_header: "<root@example.test> <parent@example.test>",
      body_html: "<p>Draft reply</p>",
      body_text: "Draft reply",
      date: 1700000100,
    };
    const attachment = {
      id: "att-1",
      filename: "contract.txt",
      mimeType: "text/plain",
      size: 12,
      content: "SGVsbG8gd29ybGQ=",
    };
    db.getMessagesForThread.mockResolvedValue([parentMsg, draftMsg]);
    db.listDrafts.mockResolvedValue([{ id: "g-draft-1", message: { id: "msg-draft" } }]);
    db.loadForwardAttachments.mockResolvedValue([attachment]);

    await openThreadDraft({
      id: "t-reply",
      accountId: "acc-1",
      subject: "Re: Q3 Review",
      snippet: "",
      lastMessageAt: 1700000100,
      messageCount: 2,
      isUnread: false,
      isStarred: false,
      labelIds: ["INBOX", "DRAFT"],
      senders: [],
      hasAttachments: true,
    } as never);

    expect(db.loadForwardAttachments).toHaveBeenCalledWith("acc-1", "msg-draft");
    expect(db.openComposer).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc-1",
        mode: "replyAll",
        to: ['"Doe, Jane" <jane.doe@example.test>'],
        cc: ['"Smith, Bob" <bob.smith@example.test>'],
        bcc: [],
        subject: "Re: Q3 Review",
        threadId: "t-reply",
        inReplyToMessageId: "msg-parent",
        referencesHeader: "<root@example.test> <parent@example.test>",
        draftId: "g-draft-1",
        draftMessageId: "msg-draft",
        attachments: [attachment],
      }),
    );
  });
});

describe("deleteStoredDraft", () => {
  beforeEach(() => vi.clearAllMocks());

  it("removes a draft-only thread from the local mailbox and the list", async () => {
    db.getMessagesForThread.mockResolvedValue([]);
    await deleteStoredDraft("acc-1", "t-draft", "m-draft");
    expect(db.deleteMessage).toHaveBeenCalledWith("acc-1", "m-draft");
    expect(db.deleteThread).toHaveBeenCalledWith("acc-1", "t-draft");
    expect(db.removeThreads).toHaveBeenCalledWith(["t-draft"]);
  });

  it("keeps a conversation with other messages but takes it out of Drafts", async () => {
    db.getMessagesForThread.mockResolvedValue([{ id: "m-original" }]);
    db.getThreadLabelIds.mockResolvedValue(["INBOX", "DRAFT"]);
    await deleteStoredDraft("acc-1", "t-reply", "m-draft");
    expect(db.deleteMessage).toHaveBeenCalledWith("acc-1", "m-draft");
    expect(db.deleteThread).not.toHaveBeenCalled();
    expect(db.setThreadLabels).toHaveBeenCalledWith("acc-1", "t-reply", ["INBOX"]);
  });
});
