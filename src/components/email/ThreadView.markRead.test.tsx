import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act } from "@testing-library/react";
import type { Thread } from "@/stores/threadStore";

const mocks = vi.hoisted(() => ({
  markThreadRead: vi.fn().mockResolvedValue({ success: true }),
  getSetting: vi.fn().mockResolvedValue(null),
  getMessagesForThread: vi.fn().mockResolvedValue([]),
  getAllowlistedSenders: vi.fn().mockResolvedValue([]),
  clearThreadNotifications: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: { getPlatform: () => "web", isNativePlatform: () => false },
  registerPlugin: vi.fn(() => ({})),
}));
vi.mock("@/services/emailActions", () => ({ markThreadRead: mocks.markThreadRead }));
vi.mock("@/services/db/settings", () => ({ getSetting: mocks.getSetting, setSetting: vi.fn() }));
vi.mock("@/services/db/messages", () => ({ getMessagesForThread: mocks.getMessagesForThread }));
vi.mock("@/services/db/imageAllowlist", () => ({
  addImageAllowlistChangeListener: () => () => {},
  getAllowlistedSenders: mocks.getAllowlistedSenders,
}));
vi.mock("@/services/notifications/notificationManager", () => ({
  clearThreadNotifications: mocks.clearThreadNotifications,
}));
vi.mock("./ActionBar", () => ({ ActionBar: () => null }));
vi.mock("./MessageItem", () => ({ MessageItem: () => null }));
vi.mock("./ThreadSummary", () => ({ ThreadSummary: () => null }));
vi.mock("./SmartReplySuggestions", () => ({ SmartReplySuggestions: () => null }));
vi.mock("./InlineReply", () => ({ InlineReply: () => null }));
vi.mock("./ContactSidebar", () => ({ ContactSidebar: () => null }));
vi.mock("@/components/tasks/TaskSidebar", () => ({ TaskSidebar: () => null }));
vi.mock("@/components/tasks/AiTaskExtractDialog", () => ({ AiTaskExtractDialog: () => null }));
vi.mock("./RawMessageModal", () => ({ RawMessageModal: () => null }));
vi.mock("./MessageSyncingPopover", () => ({ MessageSyncingPopover: () => null }));

import { ThreadView } from "./ThreadView";

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "t1",
    accountId: "acc-1",
    subject: "Unread email",
    snippet: "Hello",
    lastMessageAt: 1700000000,
    messageCount: 1,
    isRead: false,
    isStarred: false,
    isPinned: false,
    isMuted: false,
    hasAttachments: false,
    labelIds: ["INBOX", "UNREAD"],
    fromName: "Alice",
    fromAddress: "alice@example.com",
    ...overrides,
  };
}

describe("ThreadView auto-mark-as-read delay", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mocks.getSetting.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits 2 seconds by default before marking an opened email as read", async () => {
    render(<ThreadView thread={makeThread({ id: "t1", isRead: false })} />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1999);
    });
    expect(mocks.markThreadRead).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(mocks.markThreadRead).toHaveBeenCalledExactlyOnceWith("acc-1", "t1", [], true);
  });

  it("keeps the email unread when switching to another thread before 2 seconds", async () => {
    const { rerender } = render(<ThreadView thread={makeThread({ id: "t1", isRead: false })} />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(mocks.markThreadRead).not.toHaveBeenCalled();

    rerender(<ThreadView thread={makeThread({ id: "t2", isRead: false })} />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    // t1 was cancelled; t2 still has 500ms remaining
    expect(mocks.markThreadRead).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(mocks.markThreadRead).toHaveBeenCalledExactlyOnceWith("acc-1", "t2", [], true);
  });

  it("keeps the email unread when closing the thread before 2 seconds", async () => {
    const { unmount } = render(<ThreadView thread={makeThread({ id: "t1", isRead: false })} />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    unmount();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(mocks.markThreadRead).not.toHaveBeenCalled();
  });

  it("still respects explicit instant and manual settings", async () => {
    mocks.getSetting.mockImplementation(async (key: string) =>
      key.startsWith("mark_as_read_behavior") ? "instant" : null,
    );
    const { unmount } = render(<ThreadView thread={makeThread({ id: "t-instant", isRead: false })} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.markThreadRead).toHaveBeenCalledExactlyOnceWith("acc-1", "t-instant", [], true);
    unmount();

    mocks.markThreadRead.mockClear();
    mocks.getSetting.mockImplementation(async (key: string) =>
      key.startsWith("mark_as_read_behavior") ? "manual" : null,
    );
    render(<ThreadView thread={makeThread({ id: "t-manual", isRead: false })} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(mocks.markThreadRead).not.toHaveBeenCalled();
  });
});
