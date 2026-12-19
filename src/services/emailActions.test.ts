import { describe, it, expect, beforeEach, vi } from "vitest";

// Mock dependencies
vi.mock("@/stores/uiStore", () => ({
  useUIStore: {
    getState: vi.fn(() => ({ isOnline: true })),
  },
}));

vi.mock("@/stores/threadStore", () => ({
  useThreadStore: {
    getState: vi.fn(() => ({
      updateThread: vi.fn(),
      removeThread: vi.fn(),
    })),
  },
}));

vi.mock("@/services/email/providerFactory", () => ({
  getEmailProvider: vi.fn(),
}));

vi.mock("@/services/db/accounts", () => ({
  getAccount: vi.fn(),
}));

vi.mock("@/services/db/pendingOperations", () => ({
  enqueuePendingOperation: vi.fn(() => Promise.resolve("op-1")),
  cancelPendingOperation: vi.fn(() => Promise.resolve(true)),
  getPendingOpsCount: vi.fn(() => Promise.resolve(0)),
}));

vi.mock("@/services/db/connection", () => ({
  getDb: vi.fn(() =>
    Promise.resolve({
      execute: vi.fn(() => Promise.resolve()),
      select: vi.fn(() => Promise.resolve([])),
    }),
  ),
}));

const mockGetPlatform = vi.hoisted(() => vi.fn(() => "web"));
const mockClearThreadNotifications = vi.hoisted(() => vi.fn(() => Promise.resolve()));

vi.mock("@capacitor/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@capacitor/core")>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      getPlatform: mockGetPlatform,
    },
  };
});

vi.mock("@/services/notifications/notificationManager", () => ({
  clearThreadNotifications: mockClearThreadNotifications,
}));

vi.mock("@/router/navigate", () => ({
  navigateToThread: vi.fn(),
  navigateBack: vi.fn(),
  getSelectedThreadId: vi.fn(() => null),
}));

import { useUIStore } from "@/stores/uiStore";
import { useThreadStore } from "@/stores/threadStore";
import { getEmailProvider } from "@/services/email/providerFactory";
import { getAccount } from "@/services/db/accounts";
import { getDb } from "@/services/db/connection";
import { enqueuePendingOperation } from "@/services/db/pendingOperations";
import {
  archiveThread,
  removeThreadAndAdvance,
  trashThread,
  permanentDeleteThread,
  starThread,
  markThreadRead,
  spamThread,
  moveThread,
  executeEmailAction,
  executeQueuedAction,
} from "./emailActions";
import { navigateToThread, navigateBack, getSelectedThreadId } from "@/router/navigate";
import { createMockEmailProvider, createMockUIStoreState, createMockThreadStoreState } from "@/test/mocks";
import {
  isPendingInboxRemoval,
  resetPendingInboxRemovals,
} from "@/services/sync/pendingInboxRemovals";

const mockProvider = createMockEmailProvider();

const mockUpdateThread = vi.fn();
const mockRemoveThread = vi.fn();

describe("emailActions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetPlatform.mockReturnValue("web");
    mockClearThreadNotifications.mockResolvedValue(undefined);
    vi.mocked(getAccount).mockResolvedValue(null);
    vi.mocked(getEmailProvider).mockResolvedValue(mockProvider as never);
    vi.mocked(useUIStore.getState).mockReturnValue(createMockUIStoreState() as never);
    vi.mocked(useThreadStore.getState).mockReturnValue(createMockThreadStoreState({
      updateThread: mockUpdateThread,
      removeThread: mockRemoveThread,
    }) as never);
  });

  it("blocks Gmail permanent deletion before touching local data or the offline queue", async () => {
    vi.mocked(getAccount).mockResolvedValue({ provider: "gmail_api" } as Awaited<ReturnType<typeof getAccount>>);
    vi.mocked(useUIStore.getState).mockReturnValue(createMockUIStoreState({ isOnline: false }) as never);

    await expect(permanentDeleteThread("acct-1", "t1", ["m1"])).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("open Trash in Gmail"),
    });
    await expect(executeQueuedAction("acct-1", "permanentDelete", { threadId: "t1", messageIds: ["m1"] }))
      .rejects.toThrow("open Trash in Gmail");

    expect(mockRemoveThread).not.toHaveBeenCalled();
    expect(getDb).not.toHaveBeenCalled();
    expect(enqueuePendingOperation).not.toHaveBeenCalled();
    expect(getEmailProvider).not.toHaveBeenCalled();
  });

  describe("online execution", () => {
    it("archives a thread via provider", async () => {
      const result = await archiveThread("acct-1", "t1", ["m1"]);
      expect(result.success).toBe(true);
      expect(result.queued).toBeUndefined();
      expect(mockRemoveThread).toHaveBeenCalledWith("t1");
      expect(mockProvider.archive).toHaveBeenCalledWith("t1", ["m1"]);
    });

    it("trashes a thread via provider", async () => {
      const result = await trashThread("acct-1", "t1", ["m1"]);
      expect(result.success).toBe(true);
      expect(mockProvider.trash).toHaveBeenCalledWith("t1", ["m1"]);
    });

    it("stars a thread via provider", async () => {
      const result = await starThread("acct-1", "t1", ["m1"], true);
      expect(result.success).toBe(true);
      expect(mockUpdateThread).toHaveBeenCalledWith("t1", { isStarred: true });
      expect(mockProvider.star).toHaveBeenCalledWith("t1", ["m1"], true);
    });

    it("marks thread read via provider", async () => {
      const result = await markThreadRead("acct-1", "t1", ["m1"], true);
      expect(result.success).toBe(true);
      expect(mockUpdateThread).toHaveBeenCalledWith("t1", { isRead: true });
      expect(mockProvider.markRead).toHaveBeenCalledWith("t1", ["m1"], true);
    });

    it("reports spam via provider", async () => {
      const result = await spamThread("acct-1", "t1", ["m1"], true);
      expect(result.success).toBe(true);
      expect(mockRemoveThread).toHaveBeenCalledWith("t1");
      expect(mockProvider.spam).toHaveBeenCalledWith("t1", ["m1"], true);
    });
  });

  describe("offline queueing", () => {
    beforeEach(() => {
      vi.mocked(useUIStore.getState).mockReturnValue({ isOnline: false } as never);
    });

    it("queues archive when offline", async () => {
      const result = await archiveThread("acct-1", "t1", ["m1"]);
      expect(result.success).toBe(true);
      expect(result.queued).toBe(true);
      expect(mockProvider.archive).not.toHaveBeenCalled();
      expect(enqueuePendingOperation).toHaveBeenCalledWith(
        "acct-1",
        "archive",
        "t1",
        expect.objectContaining({ threadId: "t1", messageIds: ["m1"] }),
      );
    });

    it("still applies optimistic UI update when offline", async () => {
      await starThread("acct-1", "t1", ["m1"], true);
      expect(mockUpdateThread).toHaveBeenCalledWith("t1", { isStarred: true });
    });
  });

  describe("network error → queue fallback", () => {
    it("queues on retryable network error", async () => {
      vi.mocked(useUIStore.getState).mockReturnValue({ isOnline: true } as never);
      mockProvider.archive.mockRejectedValueOnce(new Error("Failed to fetch"));

      const result = await archiveThread("acct-1", "t1", ["m1"]);
      expect(result.success).toBe(true);
      expect(result.queued).toBe(true);
      expect(enqueuePendingOperation).toHaveBeenCalled();
    });
  });

  describe("permanent error → revert", () => {
    it("reverts star on permanent error", async () => {
      vi.mocked(useUIStore.getState).mockReturnValue({ isOnline: true } as never);
      mockProvider.star.mockRejectedValueOnce(new Error("Invalid request"));

      const result = await starThread("acct-1", "t1", ["m1"], true);
      expect(result.success).toBe(false);
      expect(result.error).toBeTruthy();
      // Revert: set starred to false
      expect(mockUpdateThread).toHaveBeenCalledWith("t1", { isStarred: false });
    });

    it("reverts markRead on permanent error", async () => {
      vi.mocked(useUIStore.getState).mockReturnValue({ isOnline: true } as never);
      mockProvider.markRead.mockRejectedValueOnce(new Error("Bad request"));

      const result = await markThreadRead("acct-1", "t1", ["m1"], true);
      expect(result.success).toBe(false);
      // Revert: set read to false
      expect(mockUpdateThread).toHaveBeenCalledWith("t1", { isRead: false });
    });
  });

  describe("auto-advance after removal", () => {
    const threads = [
      { id: "t1" },
      { id: "t2" },
      { id: "t3" },
    ];

    it("navigates to next thread when archiving the viewed thread", async () => {
      vi.mocked(getSelectedThreadId).mockReturnValue("t2");
      vi.mocked(useThreadStore.getState).mockReturnValue(createMockThreadStoreState({
        threads,
        updateThread: mockUpdateThread,
        removeThread: mockRemoveThread,
      }) as never);

      await archiveThread("acct-1", "t2", ["m1"]);
      expect(navigateToThread).toHaveBeenCalledWith("t3");
    });

    it("navigates to previous thread when archiving the last thread", async () => {
      vi.mocked(getSelectedThreadId).mockReturnValue("t3");
      vi.mocked(useThreadStore.getState).mockReturnValue(createMockThreadStoreState({
        threads,
        updateThread: mockUpdateThread,
        removeThread: mockRemoveThread,
      }) as never);

      await archiveThread("acct-1", "t3", ["m1"]);
      expect(navigateToThread).toHaveBeenCalledWith("t2");
    });

    it("does not navigate when archiving a non-viewed thread", async () => {
      vi.mocked(getSelectedThreadId).mockReturnValue("t1");
      vi.mocked(useThreadStore.getState).mockReturnValue(createMockThreadStoreState({
        threads,
        updateThread: mockUpdateThread,
        removeThread: mockRemoveThread,
      }) as never);

      await archiveThread("acct-1", "t2", ["m1"]);
      expect(navigateToThread).not.toHaveBeenCalled();
    });

    it("does not navigate when archiving the only thread", async () => {
      vi.mocked(getSelectedThreadId).mockReturnValue("t1");
      vi.mocked(useThreadStore.getState).mockReturnValue(createMockThreadStoreState({
        threads: [{ id: "t1" }],
        updateThread: mockUpdateThread,
        removeThread: mockRemoveThread,
      }) as never);

      await archiveThread("acct-1", "t1", ["m1"]);
      expect(navigateToThread).not.toHaveBeenCalled();
    });

    it("closes the reading pane when archiving the only viewed thread on desktop", async () => {
      vi.mocked(getSelectedThreadId).mockReturnValue("t1");
      vi.mocked(useThreadStore.getState).mockReturnValue(createMockThreadStoreState({
        threads: [{ id: "t1" }],
        updateThread: mockUpdateThread,
        removeThread: mockRemoveThread,
      }) as never);

      await archiveThread("acct-1", "t1", ["m1"]);
      expect(navigateBack).toHaveBeenCalledTimes(1);
    });

    describe("removeThreadAndAdvance (snooze and other removals)", () => {
      it("advances to the next thread when the snoozed thread is the one being viewed", () => {
        vi.mocked(getSelectedThreadId).mockReturnValue("t2");
        vi.mocked(useThreadStore.getState).mockReturnValue(createMockThreadStoreState({
          threads,
          updateThread: mockUpdateThread,
          removeThread: mockRemoveThread,
        }) as never);

        removeThreadAndAdvance("t2");
        expect(mockRemoveThread).toHaveBeenCalledWith("t2");
        expect(navigateToThread).toHaveBeenCalledWith("t3");
        expect(navigateBack).not.toHaveBeenCalled();
      });

      it("closes the reading pane when nothing is left to advance to", () => {
        vi.mocked(getSelectedThreadId).mockReturnValue("t1");
        vi.mocked(useThreadStore.getState).mockReturnValue(createMockThreadStoreState({
          threads: [{ id: "t1" }],
          updateThread: mockUpdateThread,
          removeThread: mockRemoveThread,
        }) as never);

        removeThreadAndAdvance("t1");
        expect(navigateToThread).not.toHaveBeenCalled();
        expect(navigateBack).toHaveBeenCalledTimes(1);
      });

      it("leaves the pane alone when a different thread is removed", () => {
        vi.mocked(getSelectedThreadId).mockReturnValue("t1");
        vi.mocked(useThreadStore.getState).mockReturnValue(createMockThreadStoreState({
          threads,
          updateThread: mockUpdateThread,
          removeThread: mockRemoveThread,
        }) as never);

        removeThreadAndAdvance("t3");
        expect(mockRemoveThread).toHaveBeenCalledWith("t3");
        expect(navigateToThread).not.toHaveBeenCalled();
        expect(navigateBack).not.toHaveBeenCalled();
      });

      it("leaves the viewed thread open on mobile when a different thread is removed", () => {
        const originalWidth = window.innerWidth;
        Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
        try {
          vi.mocked(getSelectedThreadId).mockReturnValue("t1");
          vi.mocked(useThreadStore.getState).mockReturnValue(createMockThreadStoreState({
            threads,
            updateThread: mockUpdateThread,
            removeThread: mockRemoveThread,
          }) as never);

          removeThreadAndAdvance("t3");
          expect(mockRemoveThread).toHaveBeenCalledWith("t3");
          expect(navigateToThread).not.toHaveBeenCalled();
          expect(navigateBack).not.toHaveBeenCalled();
        } finally {
          Object.defineProperty(window, "innerWidth", { value: originalWidth, configurable: true });
        }
      });

      it("navigates back on mobile when the viewed thread itself is removed", () => {
        const originalWidth = window.innerWidth;
        Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
        try {
          vi.mocked(getSelectedThreadId).mockReturnValue("t2");
          vi.mocked(useThreadStore.getState).mockReturnValue(createMockThreadStoreState({
            threads,
            updateThread: mockUpdateThread,
            removeThread: mockRemoveThread,
          }) as never);

          removeThreadAndAdvance("t2");
          expect(mockRemoveThread).toHaveBeenCalledWith("t2");
          expect(navigateToThread).not.toHaveBeenCalled();
          expect(navigateBack).toHaveBeenCalledTimes(1);
        } finally {
          Object.defineProperty(window, "innerWidth", { value: originalWidth, configurable: true });
        }
      });

      it("navigates back on a landscape phone when the viewed thread is removed", () => {
        const originalWidth = window.innerWidth;
        const originalHeight = window.innerHeight;
        Object.defineProperty(window, "innerWidth", { value: 915, configurable: true });
        Object.defineProperty(window, "innerHeight", { value: 412, configurable: true });
        try {
          vi.mocked(getSelectedThreadId).mockReturnValue("t2");
          vi.mocked(useThreadStore.getState).mockReturnValue(createMockThreadStoreState({
            threads,
            updateThread: mockUpdateThread,
            removeThread: mockRemoveThread,
          }) as never);

          removeThreadAndAdvance("t2");
          expect(mockRemoveThread).toHaveBeenCalledWith("t2");
          expect(navigateToThread).not.toHaveBeenCalled();
          expect(navigateBack).toHaveBeenCalledTimes(1);
        } finally {
          Object.defineProperty(window, "innerWidth", { value: originalWidth, configurable: true });
          Object.defineProperty(window, "innerHeight", { value: originalHeight, configurable: true });
        }
      });

      it("does not navigateBack on mobile when removing a thread while on the list view", () => {
        const originalWidth = window.innerWidth;
        Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
        try {
          vi.mocked(getSelectedThreadId).mockReturnValue(null);
          vi.mocked(useThreadStore.getState).mockReturnValue(createMockThreadStoreState({
            threads,
            updateThread: mockUpdateThread,
            removeThread: mockRemoveThread,
          }) as never);

          removeThreadAndAdvance("t1", "acct-1");
          expect(navigateBack).not.toHaveBeenCalled();
        } finally {
          Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
        }
      });

      it("navigatesBack when removing the currently viewed unified thread", () => {
        vi.mocked(getSelectedThreadId).mockReturnValue(JSON.stringify(["acct-1", "t1"]));
        vi.mocked(useThreadStore.getState).mockReturnValue(createMockThreadStoreState({
          threads: [],
          updateThread: mockUpdateThread,
          removeThread: mockRemoveThread,
        }) as never);

        removeThreadAndAdvance("t1", "acct-1");
        expect(navigateBack).toHaveBeenCalledTimes(1);
      });
    });

    it("navigates on trash action", async () => {
      vi.mocked(getSelectedThreadId).mockReturnValue("t1");
      vi.mocked(useThreadStore.getState).mockReturnValue(createMockThreadStoreState({
        threads,
        updateThread: mockUpdateThread,
        removeThread: mockRemoveThread,
      }) as never);

      await trashThread("acct-1", "t1", ["m1"]);
      expect(navigateToThread).toHaveBeenCalledWith("t2");
    });

    it("navigates on spam action", async () => {
      vi.mocked(getSelectedThreadId).mockReturnValue("t1");
      vi.mocked(useThreadStore.getState).mockReturnValue(createMockThreadStoreState({
        threads,
        updateThread: mockUpdateThread,
        removeThread: mockRemoveThread,
      }) as never);

      await spamThread("acct-1", "t1", ["m1"], true);
      expect(navigateToThread).toHaveBeenCalledWith("t2");
    });

    it("navigates on permanentDelete action", async () => {
      vi.mocked(getSelectedThreadId).mockReturnValue("t2");
      vi.mocked(useThreadStore.getState).mockReturnValue(createMockThreadStoreState({
        threads,
        updateThread: mockUpdateThread,
        removeThread: mockRemoveThread,
      }) as never);

      await permanentDeleteThread("acct-1", "t2", ["m1"]);
      expect(navigateToThread).toHaveBeenCalledWith("t3");
    });

    it("navigates on moveToFolder action", async () => {
      vi.mocked(getSelectedThreadId).mockReturnValue("t2");
      vi.mocked(useThreadStore.getState).mockReturnValue(createMockThreadStoreState({
        threads,
        updateThread: mockUpdateThread,
        removeThread: mockRemoveThread,
      }) as never);

      await moveThread("acct-1", "t2", ["m1"], "Archive");
      expect(navigateToThread).toHaveBeenCalledWith("t3");
    });
  });

  describe("executeEmailAction with draft actions", () => {
    it("sends a message via provider", async () => {
      const result = await executeEmailAction("acct-1", {
        type: "sendMessage",
        rawBase64Url: "base64data",
        threadId: "t1",
      });
      expect(result.success).toBe(true);
      expect(mockProvider.sendMessage).toHaveBeenCalledWith("base64data", "t1");
    });

    it("creates a draft via provider", async () => {
      const result = await executeEmailAction("acct-1", {
        type: "createDraft",
        rawBase64Url: "base64data",
      });
      expect(result.success).toBe(true);
      expect(mockProvider.createDraft).toHaveBeenCalledWith("base64data", undefined);
    });
  });

  describe("pending inbox removal guard", () => {
    beforeEach(() => {
      resetPendingInboxRemovals();
    });

    it("marks thread as pending inbox removal while archive is in flight and during grace window", async () => {
      let resolveArchive: (() => void) | undefined;
      mockProvider.archive.mockImplementationOnce(
        () => new Promise<void>((resolve) => { resolveArchive = resolve; }),
      );

      const promise = archiveThread("acct-1", "t1", ["m1"]);
      // Synchronously marked before DB update or provider call resolves
      expect(isPendingInboxRemoval("acct-1", "t1")).toBe(true);

      await vi.waitFor(() => expect(resolveArchive).toBeDefined());
      expect(isPendingInboxRemoval("acct-1", "t1")).toBe(true);

      resolveArchive!();
      const result = await promise;
      expect(result.success).toBe(true);
      // Still guarded during post-commit grace window
      expect(isPendingInboxRemoval("acct-1", "t1")).toBe(true);
      resetPendingInboxRemovals();
    });

    it("clears pending inbox removal on permanent archive failure", async () => {
      mockProvider.archive.mockRejectedValueOnce(new Error("Invalid request"));

      const result = await archiveThread("acct-1", "t1", ["m1"]);
      expect(result.success).toBe(false);
      expect(isPendingInboxRemoval("acct-1", "t1")).toBe(false);
    });

    it("clears pending inbox removal when addLabel restores INBOX", async () => {
      await archiveThread("acct-1", "t1", ["m1"]);
      expect(isPendingInboxRemoval("acct-1", "t1")).toBe(true);

      await executeEmailAction("acct-1", { type: "addLabel", threadId: "t1", labelId: "INBOX" });
      expect(isPendingInboxRemoval("acct-1", "t1")).toBe(false);
    });

    it("resolves a label display name to its canonical label ID before calling provider.addLabel", async () => {
      vi.mocked(getDb).mockResolvedValue({
        execute: vi.fn(() => Promise.resolve()),
        select: vi.fn((sql: string) =>
          sql.includes("FROM labels")
            ? Promise.resolve([{ id: "Label_42", account_id: "acct-1", name: "news", type: "user" }])
            : Promise.resolve([]),
        ),
      } as never);

      const result = await executeEmailAction("acct-1", {
        type: "addLabel",
        threadId: "t1",
        labelId: "news",
      });

      expect(result.success).toBe(true);
      expect(mockProvider.addLabel).toHaveBeenCalledWith("t1", "Label_42");
    });
  });

  describe("notification clearing", () => {
    it("clears thread notifications when archiving a thread", async () => {
      await archiveThread("acct-1", "t1", []);
      await vi.waitFor(() => {
        expect(mockClearThreadNotifications).toHaveBeenCalledExactlyOnceWith("acct-1", "t1");
      });
    });

    it("clears thread notifications when archiving offline", async () => {
      vi.mocked(useUIStore.getState).mockReturnValue(createMockUIStoreState({ isOnline: false }) as never);
      const result = await archiveThread("acct-1", "t1", []);
      expect(result.queued).toBe(true);
      await vi.waitFor(() => {
        expect(mockClearThreadNotifications).toHaveBeenCalledExactlyOnceWith("acct-1", "t1");
      });
    });

    it("clears thread notifications when marking read, but not when marking unread", async () => {
      await markThreadRead("acct-1", "t1", [], false);
      await new Promise((r) => setTimeout(r, 0));
      expect(mockClearThreadNotifications).not.toHaveBeenCalled();

      await markThreadRead("acct-1", "t1", [], true);
      await vi.waitFor(() => {
        expect(mockClearThreadNotifications).toHaveBeenCalledExactlyOnceWith("acct-1", "t1");
      });
    });

    it("clears thread notifications when removing the INBOX label, but not other labels", async () => {
      await executeEmailAction("acct-1", { type: "removeLabel", threadId: "t1", labelId: "Work" });
      await new Promise((r) => setTimeout(r, 0));
      expect(mockClearThreadNotifications).not.toHaveBeenCalled();

      await executeEmailAction("acct-1", { type: "removeLabel", threadId: "t1", labelId: "INBOX" });
      await vi.waitFor(() => {
        expect(mockClearThreadNotifications).toHaveBeenCalledExactlyOnceWith("acct-1", "t1");
      });
    });

    it("passes SQLite message IMAP metadata when archiving on Android/iOS", async () => {
      mockGetPlatform.mockReturnValue("android");
      vi.mocked(getDb).mockResolvedValue({
        execute: vi.fn(() => Promise.resolve()),
        select: vi.fn(() =>
          Promise.resolve([
            { id: "m1", imap_folder: "INBOX", imap_uid: 42 },
          ]),
        ),
      } as never);

      await archiveThread("acct-1", "t1", ["m1", "m2"]);
      await vi.waitFor(() => {
        expect(mockClearThreadNotifications).toHaveBeenCalledExactlyOnceWith("acct-1", "t1", [
          { id: "m1", imap_folder: "INBOX", imap_uid: 42 },
          { id: "m2" },
        ]);
      });
    });
  });
});
