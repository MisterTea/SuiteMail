import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/services/db/connection", () => ({
  getDb: vi.fn(),
}));

vi.mock("@/services/db/labels", () => ({
  getLabelsForAccount: vi.fn().mockResolvedValue([
    { id: "lbl-work", name: "Work", type: "user" },
    { id: "lbl-news", name: "Newsletters", type: "user" },
  ]),
}));

const mockEmailActions = {
  addThreadLabel: vi.fn(),
  removeThreadLabel: vi.fn(),
  markThreadRead: vi.fn(),
  starThread: vi.fn(),
  archiveThread: vi.fn(),
  trashThread: vi.fn(),
};

vi.mock("@/services/emailActions", () => ({
  addThreadLabel: vi.fn((...args) => mockEmailActions.addThreadLabel(...args)),
  removeThreadLabel: vi.fn((...args) => mockEmailActions.removeThreadLabel(...args)),
  markThreadRead: vi.fn((...args) => mockEmailActions.markThreadRead(...args)),
  starThread: vi.fn((...args) => mockEmailActions.starThread(...args)),
  archiveThread: vi.fn((...args) => mockEmailActions.archiveThread(...args)),
  trashThread: vi.fn((...args) => mockEmailActions.trashThread(...args)),
}));

import { getDb } from "@/services/db/connection";
import {
  getAffectedEmailsForFilter,
  applyFilterActionsToThreads,
} from "./filterEngine";
import { createMockDb } from "@/test/mocks";

const mockDb = createMockDb();

describe("filter preview and execution", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getDb).mockResolvedValue(mockDb as unknown as Awaited<ReturnType<typeof getDb>>);
  });

  describe("getAffectedEmailsForFilter", () => {
    it("returns matching emails with computed action changes assuming highest priority", async () => {
      mockDb.select.mockResolvedValueOnce([
        {
          id: "msg-1",
          thread_id: "thread-1",
          from_name: "GitHub",
          from_address: "notifications@github.com",
          to_addresses: "user@example.com",
          subject: "Issue #42 updated",
          snippet: "Someone commented on your issue",
          date: 1774000000000,
          is_read: 0,
          is_starred: 0,
          body_text: "Issue #42 has a new comment",
          body_html: "<p>Issue #42</p>",
          attachment_count: 0,
        },
        {
          id: "msg-2",
          thread_id: "thread-2",
          from_name: "Amazon",
          from_address: "shipment@amazon.com",
          to_addresses: "user@example.com",
          subject: "Your order has shipped",
          snippet: "Tracking number #12345",
          date: 1773900000000,
          is_read: 1,
          is_starred: 1,
          body_text: "Your Amazon package is on the way",
          body_html: "<p>Amazon package</p>",
          attachment_count: 1,
        },
      ]);

      const affected = await getAffectedEmailsForFilter(
        "acc-1",
        { from: "github.com" },
        { markRead: true, archive: true, applyLabel: "lbl-work" },
      );

      expect(affected).toHaveLength(1);
      expect(affected[0]?.id).toBe("msg-1");
      expect(affected[0]?.fromAddress).toBe("notifications@github.com");
      expect(affected[0]?.actionChanges).toContain("Apply label 'Work'");
      expect(affected[0]?.actionChanges).toContain("Archive from Inbox");
      expect(affected[0]?.actionChanges).toContain("Mark as read");
    });

    it("matches on hasAttachment criteria correctly", async () => {
      mockDb.select.mockResolvedValueOnce([
        {
          id: "msg-1",
          thread_id: "thread-1",
          from_name: "Alice",
          from_address: "alice@example.com",
          to_addresses: "user@example.com",
          subject: "Notes without attachment",
          snippet: "Just some notes",
          date: 1774000000000,
          is_read: 0,
          is_starred: 0,
          body_text: "Hello",
          body_html: null,
          attachment_count: 0,
        },
        {
          id: "msg-2",
          thread_id: "thread-2",
          from_name: "Bob",
          from_address: "bob@example.com",
          to_addresses: "user@example.com",
          subject: "Presentation with PDF",
          snippet: "Slides attached",
          date: 1774000100000,
          is_read: 0,
          is_starred: 0,
          body_text: "Please see attached PDF",
          body_html: null,
          attachment_count: 1,
        },
      ]);

      const affected = await getAffectedEmailsForFilter(
        "acc-1",
        { hasAttachment: true },
        { star: true },
      );

      expect(affected).toHaveLength(1);
      expect(affected[0]?.id).toBe("msg-2");
      expect(affected[0]?.hasAttachments).toBe(true);
      expect(affected[0]?.actionChanges).toContain("Star email");
    });

    it("returns empty list if no messages match criteria", async () => {
      mockDb.select.mockResolvedValueOnce([
        {
          id: "msg-1",
          thread_id: "thread-1",
          from_name: "Alice",
          from_address: "alice@example.com",
          to_addresses: "user@example.com",
          subject: "Hello",
          snippet: "Hi there",
          date: 1774000000000,
          is_read: 0,
          is_starred: 0,
          body_text: "Hi",
          body_html: null,
          attachment_count: 0,
        },
      ]);

      const affected = await getAffectedEmailsForFilter(
        "acc-1",
        { from: "unknown-sender@domain.org" },
        { markRead: true },
      );

      expect(affected).toHaveLength(0);
    });

    it("pushes criteria into SQL WHERE without selecting body columns and paginates bounded chunks", async () => {
      const page1 = Array.from({ length: 200 }, (_, i) => ({
        id: `msg-${i}`,
        thread_id: `thread-${i}`,
        from_name: "GitHub",
        from_address: "notifications@github.com",
        to_addresses: "user@example.com",
        subject: `PR #${i}`,
        snippet: "Merged",
        date: 1774000000000 - i,
        is_read: 0,
        is_starred: 0,
        attachment_count: 1,
      }));
      const page2 = [
        {
          id: "msg-200",
          thread_id: "thread-200",
          from_name: "GitHub",
          from_address: "notifications@github.com",
          to_addresses: "user@example.com",
          subject: "PR #200",
          snippet: "Merged",
          date: 1773999000000,
          is_read: 0,
          is_starred: 0,
          attachment_count: 1,
        },
      ];
      mockDb.select.mockResolvedValueOnce(page1).mockResolvedValueOnce(page2);

      const affected = await getAffectedEmailsForFilter(
        "acc-1",
        { from: "github.com", body: "merged", hasAttachment: true },
        { archive: true },
        Number.POSITIVE_INFINITY,
      );

      expect(affected).toHaveLength(201);
      expect(mockDb.select).toHaveBeenCalledTimes(2);
      const [firstSql, firstParams] = mockDb.select.mock.calls[0] as [string, unknown[]];
      const selectClause = firstSql.slice(0, firstSql.indexOf("FROM messages"));
      expect(selectClause).not.toContain("body_text");
      expect(selectClause).not.toContain("body_html");
      expect(firstSql).toContain("INSTR(LOWER(COALESCE(m.from_name, '') || ' ' || COALESCE(m.from_address, '')), LOWER($2)) > 0");
      expect(firstSql).toContain("INSTR(LOWER(COALESCE(m.body_text, '') || ' ' || COALESCE(m.body_html, '')), LOWER($3)) > 0");
      expect(firstSql).toContain("EXISTS (SELECT 1 FROM attachments");
      expect(firstSql).toContain("LIMIT $4 OFFSET $5");
      expect(firstParams).toEqual(["acc-1", "github.com", "merged", 200, 0]);
      const [, secondParams] = mockDb.select.mock.calls[1] as [string, unknown[]];
      expect(secondParams).toEqual(["acc-1", "github.com", "merged", 200, 200]);
    });
  });

  describe("applyFilterActionsToThreads", () => {
    it("applies computed filter actions across target threads", async () => {
      await applyFilterActionsToThreads(
        "acc-1",
        {
          applyLabel: "lbl-work",
          archive: true,
          markRead: true,
          star: true,
        },
        ["thread-1", "thread-2"],
      );

      expect(mockEmailActions.addThreadLabel).toHaveBeenCalledWith("acc-1", "thread-1", "lbl-work");
      expect(mockEmailActions.addThreadLabel).toHaveBeenCalledWith("acc-1", "thread-2", "lbl-work");
      expect(mockEmailActions.archiveThread).toHaveBeenCalledWith("acc-1", "thread-1", [], { silent: true });
      expect(mockEmailActions.archiveThread).toHaveBeenCalledWith("acc-1", "thread-2", [], { silent: true });
      expect(mockEmailActions.removeThreadLabel).not.toHaveBeenCalled();
      expect(mockEmailActions.markThreadRead).toHaveBeenCalledWith("acc-1", "thread-1", [], true);
      expect(mockEmailActions.markThreadRead).toHaveBeenCalledWith("acc-1", "thread-2", [], true);
      expect(mockEmailActions.starThread).toHaveBeenCalledWith("acc-1", "thread-1", [], true);
      expect(mockEmailActions.starThread).toHaveBeenCalledWith("acc-1", "thread-2", [], true);
    });
  });
});
