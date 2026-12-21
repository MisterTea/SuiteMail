import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { UnifiedMailbox } from "./UnifiedMailbox";
import type { Thread } from "@/stores/threadStore";

const mocks = vi.hoisted(() => ({
  getUnifiedThreads: vi.fn(),
  mapDbThread: vi.fn(),
  archiveThread: vi.fn().mockResolvedValue({ success: true }),
  starThread: vi.fn().mockResolvedValue({ success: true }),
  permanentDeleteThread: vi.fn().mockResolvedValue({ success: true }),
  deleteThread: vi.fn().mockResolvedValue(undefined),
  navigateToThread: vi.fn(),
  navigateToLabel: vi.fn(),
  openThreadDraft: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock("@/platform/ios", () => ({ isIOS: () => false }));
vi.mock("./IOSDrafts", () => ({
  IOSDrafts: () => null,
  useIOSDrafts: () => [],
}));
vi.mock("./MailListScrollArea", () => ({
  MailListScrollArea: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("../email/ThreadViewLoader", () => ({
  ThreadViewLoader: () => <div data-testid="thread-view-loader" />,
}));
vi.mock("@/hooks/useNativePhone", () => ({ useNativePhone: () => false }));
vi.mock("@/hooks/useRouteNavigation", () => ({
  useSelectedThreadId: () => null,
}));
vi.mock("@/router/navigate", () => ({
  navigateToThread: mocks.navigateToThread,
  navigateToLabel: mocks.navigateToLabel,
}));
vi.mock("@/services/draft/openThreadDraft", () => ({
  openThreadDraft: mocks.openThreadDraft,
}));
vi.mock("@/services/db/unifiedMail", () => ({
  getUnifiedThreads: mocks.getUnifiedThreads,
}));
vi.mock("@/services/db/threads", () => ({
  getThreadById: vi.fn(),
  deleteThread: mocks.deleteThread,
}));
vi.mock("@/services/db/mapThread", () => ({
  mapDbThread: mocks.mapDbThread,
}));
vi.mock("@/services/sync/pendingInboxRemovals", () => ({
  isPendingInboxRemoval: () => false,
}));
vi.mock("@/services/emailActions", () => ({
  archiveThread: mocks.archiveThread,
  starThread: mocks.starThread,
  permanentDeleteThread: mocks.permanentDeleteThread,
}));
vi.mock("@/stores/accountStore", () => ({
  useAccountStore: (selector: (s: unknown) => unknown) =>
    selector({
      accounts: [
        { id: "acct-1", email: "work@example.com", provider: "gmail_api", isActive: true },
        { id: "acct-2", email: "personal@example.com", provider: "imap", isActive: true },
      ],
    }),
}));
vi.mock("@/stores/uiStore", () => ({
  useUIStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ readingPanePosition: "right", accountSyncProgress: {} }),
    { getState: () => ({ toggleMobileSidebar: vi.fn() }) },
  ),
}));
vi.mock("@/stores/threadStore", () => ({
  useThreadStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({}),
    { getState: () => ({ selectThread: vi.fn(), removeThreads: vi.fn() }) },
  ),
}));
vi.mock("@/stores/toastStore", () => ({
  useToastStore: { getState: () => ({ showToast: mocks.showToast }) },
}));

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "t1",
    accountId: "acct-1",
    subject: "Quarterly report",
    snippet: "Please review the attached numbers",
    lastMessageAt: 1700000000,
    messageCount: 1,
    isRead: false,
    isStarred: false,
    isPinned: false,
    isMuted: false,
    hasAttachments: false,
    labelIds: ["INBOX"],
    fromName: "Alice",
    fromAddress: "alice@example.com",
    ...overrides,
  };
}

describe("UnifiedMailbox swipe gestures", () => {
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    vi.clearAllMocks();
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    const thread1 = makeThread({ id: "t1", accountId: "acct-1", subject: "Work email" });
    const thread2 = makeThread({
      id: "t2",
      accountId: "acct-2",
      subject: "Personal email",
      fromName: "Bob",
      fromAddress: "bob@example.com",
    });
    mocks.getUnifiedThreads.mockResolvedValue([thread1, thread2]);
    mocks.mapDbThread.mockImplementation(async (row: Thread) => row);
  });

  afterEach(() => {
    window.matchMedia = originalMatchMedia;
  });

  it.each(["Unread", "Inbox"])("archives an email when swiped left past threshold in %s and removes it from the list", async (folder) => {
    render(<UnifiedMailbox />);
    fireEvent.click(screen.getByRole("button", { name: folder, exact: true }));

    const rowButton = await screen.findByRole("button", { name: /Work email/ });
    fireEvent.touchStart(rowButton, { touches: [{ clientX: 220, clientY: 100 }] });
    fireEvent.touchMove(rowButton, { touches: [{ clientX: 100, clientY: 100 }] });

    expect(screen.getByText("Archive")).toBeInTheDocument();

    fireEvent.touchEnd(rowButton);
    fireEvent.transitionEnd(rowButton, { propertyName: "transform" });

    await waitFor(() => {
      expect(mocks.archiveThread).toHaveBeenCalledWith("acct-1", "t1", []);
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /Work email/ })).not.toBeInTheDocument();
    });
    expect(mocks.navigateToThread).not.toHaveBeenCalled();
  });

  it("stars an email when swiped right past threshold", async () => {
    render(<UnifiedMailbox />);

    const rowButton = await screen.findByRole("button", { name: /Personal email/ });
    fireEvent.touchStart(rowButton, { touches: [{ clientX: 100, clientY: 100 }] });
    fireEvent.touchMove(rowButton, { touches: [{ clientX: 220, clientY: 100 }] });

    expect(screen.getByText("Star")).toBeInTheDocument();

    fireEvent.touchEnd(rowButton);
    fireEvent.transitionEnd(rowButton, { propertyName: "transform" });

    await waitFor(() => {
      expect(mocks.starThread).toHaveBeenCalledWith("acct-2", "t2", [], true);
    });
    await waitFor(() => {
      expect(screen.getByLabelText("Starred")).toBeInTheDocument();
    });
  });

  it("does not trigger swipe actions during vertical scrolling with horizontal drift", async () => {
    render(<UnifiedMailbox />);

    const rowButton = await screen.findByRole("button", { name: /Work email/ });
    fireEvent.touchStart(rowButton, { touches: [{ clientX: 200, clientY: 100 }] });
    fireEvent.touchMove(rowButton, { touches: [{ clientX: 185, clientY: 130 }] });
    fireEvent.touchMove(rowButton, { touches: [{ clientX: 80, clientY: 220 }] });
    fireEvent.touchEnd(rowButton);

    expect(screen.queryByText("Archive")).not.toBeInTheDocument();
    expect(mocks.archiveThread).not.toHaveBeenCalled();
    expect(mocks.starThread).not.toHaveBeenCalled();
  });

  it("still opens a thread normally on click", async () => {
    render(<UnifiedMailbox />);

    const rowButton = await screen.findByRole("button", { name: /Work email/ });
    fireEvent.click(rowButton);

    expect(mocks.navigateToThread).toHaveBeenCalledWith(JSON.stringify(["acct-1", "t1"]));
  });

  it("archives an email on desktop click-and-drag left past threshold and removes it from the list", async () => {
    render(<UnifiedMailbox />);

    const rowButton = await screen.findByRole("button", { name: /Work email/ });
    fireEvent.mouseDown(rowButton, { button: 0, clientX: 220, clientY: 100 });
    fireEvent.mouseMove(window, { clientX: 100, clientY: 100 });

    expect(screen.getByText("Archive")).toBeInTheDocument();

    fireEvent.mouseUp(window);
    fireEvent.click(rowButton, { detail: 1 });
    fireEvent.transitionEnd(rowButton, { propertyName: "transform" });

    await waitFor(() => {
      expect(mocks.archiveThread).toHaveBeenCalledWith("acct-1", "t1", []);
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /Work email/ })).not.toBeInTheDocument();
    });
    expect(mocks.navigateToThread).not.toHaveBeenCalled();
  });
});
