import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { navigateToLabel, isNavigationPending } from "@/router/navigate";
import { EmailList } from "./EmailList";
import { useAccountStore } from "@/stores/accountStore";
import { useThreadStore } from "@/stores/threadStore";
import { useUIStore } from "@/stores/uiStore";
import { useSmartFolderStore } from "@/stores/smartFolderStore";
import { useActiveLabel, useSelectedThreadId, useActiveCategory } from "@/hooks/useRouteNavigation";
import { getDb } from "@/services/db/connection";
import { getThreadById, getThreadsForAccount, type DbThread } from "@/services/db/threads";
import { refreshMail } from "@/services/gmail/refreshMail";
import { triggerSync } from "@/services/gmail/syncManager";

vi.mock("@/services/gmail/syncManager", () => ({
  triggerSync: vi.fn(),
}));

vi.mock("@/hooks/useRouteNavigation", () => ({
  useActiveLabel: vi.fn(),
  useSelectedThreadId: vi.fn(),
  useActiveCategory: vi.fn(),
}));

vi.mock("@/router/navigate", () => ({
  navigateToThread: vi.fn(),
  navigateToLabel: vi.fn(),
  isNavigationPending: vi.fn(() => false),
}));

vi.mock("@/services/db/connection", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/services/db/connection")>(),
  getDb: vi.fn(),
}));

vi.mock("@/services/db/threads", () => ({
  getThreadById: vi.fn(),
  getThreadsForAccount: vi.fn().mockResolvedValue([]),
  getThreadsForCategory: vi.fn().mockResolvedValue([]),
  getThreadsForLabels: vi.fn().mockResolvedValue([]),
  getThreadsForOtherInbox: vi.fn().mockResolvedValue([]),
  getThreadLabelIds: vi.fn().mockResolvedValue([]),
  deleteThread: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/services/db/threadCategories", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/services/db/threadCategories")>(),
  getCategoriesForThreads: vi.fn().mockResolvedValue(new Map()),
  getCategoryUnreadCounts: vi.fn().mockResolvedValue(new Map()),
}));

vi.mock("@/services/db/followUpReminders", () => ({
  getActiveFollowUpThreadIds: vi.fn().mockResolvedValue(new Set()),
}));

vi.mock("@/services/db/bundleRules", () => ({
  getBundleRules: vi.fn().mockResolvedValue([]),
  getHeldThreadIds: vi.fn().mockResolvedValue(new Set()),
  getBundleSummaries: vi.fn().mockResolvedValue(new Map()),
}));

describe("EmailList focused and other empty states", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useUIStore.setState({ accountSyncProgress: {}, accountSyncError: {}, readFilter: "all", inboxViewMode: "unified" });
    useSmartFolderStore.setState({ folders: [] });
    useThreadStore.getState().setThreads([]);
    useAccountStore.setState({
      accounts: [{ id: "acc1", email: "user@domain.com", displayName: "User", avatarUrl: null, isActive: true, provider: "ews" }],
      activeAccountId: "acc1",
    });
    useThreadStore.setState({
      threads: [],
      hasMore: false,
      isInitialLoading: false,
      isLoadingMore: false,
      unreadCounts: {},
      selectedThreadIds: new Set(),
      searchQuery: "",
      searchThreadIds: null,
    });
    vi.mocked(useSelectedThreadId).mockReturnValue(null);
    vi.mocked(useActiveCategory).mockReturnValue("All");
  });

  it("resets the mail list scroll when the inbox category changes", async ({ onTestFinished }) => {
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      disconnect() {}
    });
    onTestFinished(() => vi.unstubAllGlobals());
    vi.mocked(useActiveLabel).mockReturnValue("inbox");
    useAccountStore.setState(({ accounts }) => ({ accounts: [{ ...accounts[0]!, provider: "gmail_api" }] }));
    useUIStore.setState({ inboxViewMode: "split" });
    const { container, rerender } = render(<EmailList />);
    await screen.findByRole("button", { name: "Check for new mail" });
    const pane = container.querySelector("[data-email-scroll]")!;
    pane.scrollTop = 300;

    vi.mocked(useActiveCategory).mockReturnValue("Updates");
    await act(async () => rerender(<EmailList />));
    expect(pane.scrollTop).toBe(0);
  });

  it("explains an empty inbox when the last sync failed", async () => {
    vi.mocked(useActiveLabel).mockReturnValue("inbox");
    useAccountStore.setState({
      accounts: [{ id: "acc1", email: "user@gmail.com", displayName: "User", avatarUrl: null, isActive: true, provider: "gmail_api" }],
      activeAccountId: "acc1",
    });
    useUIStore.getState().setAccountSyncError("acc1", "Sync failed: Gmail is temporarily unavailable. Saved mail stays on this device, and sync will keep trying.");
    render(<EmailList />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Gmail is temporarily unavailable");
    expect(screen.getByRole("button", { name: "Check for new mail" })).toBeEnabled();
  });

  it.each(["focused", "other"])("keeps the empty %s inbox quiet", async (label) => {
    vi.mocked(useActiveLabel).mockReturnValue(label);
    render(<EmailList />);
    expect(await screen.findByRole("button", { name: "Check for new mail" })).toBeEnabled();
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    expect(screen.queryByText(/caught up|inbox zero/i)).not.toBeInTheDocument();
  });

  it("syncs the EWS account when checking for new mail from an empty Focused inbox", async () => {
    vi.mocked(useActiveLabel).mockReturnValue("focused");
    let finishSync!: () => void;
    vi.mocked(triggerSync).mockReturnValueOnce(new Promise<void>((resolve) => {
      finishSync = resolve;
    }));
    render(<EmailList />);

    const checkButton = await screen.findByRole("button", { name: "Check for new mail" });
    fireEvent.click(checkButton);
    expect(triggerSync).toHaveBeenCalledExactlyOnceWith(["acc1"]);
    expect(checkButton).toBeDisabled();
    expect(screen.getByRole("status")).toBeEmptyDOMElement();

    await act(async () => finishSync());
    expect(checkButton).toBeEnabled();
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it.each(["ews", "gmail_api", "imap"])("shows %s progress only after messages are synced", async (provider) => {
    vi.mocked(useActiveLabel).mockReturnValue(provider === "ews" ? "focused" : "inbox");
    useAccountStore.setState(({ accounts }) => ({ accounts: [{ ...accounts[0]!, provider }] }));
    const { setAccountSyncing } = useUIStore.getState();
    setAccountSyncing("acc1", true, { phase: "labels", current: 0, total: 0 });
    render(<EmailList />);

    expect(screen.getByRole("status")).toBeEmptyDOMElement();

    act(() => setAccountSyncing("acc1", true, { phase: "messages", current: 0, total: 0 }));
    expect(screen.getByRole("status")).toBeEmptyDOMElement();

    act(() => {
      setAccountSyncing("acc1", true, { phase: "messages", current: 40, total: 0 });
      setAccountSyncing("another-account", true, { phase: "messages", current: 80, total: 0 });
    });
    expect(screen.getByRole("status")).toHaveTextContent("user@domain.com 40 messages synced");

    fireEvent.click(screen.getByRole("button", { name: "user@domain.com 40 messages synced" }));
    expect(screen.getByRole("dialog", { name: "Sync Activity Log" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close sync log" }));
    expect(screen.queryByRole("dialog", { name: "Sync Activity Log" })).not.toBeInTheDocument();

    act(() => setAccountSyncing("acc1", false));
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    expect(await screen.findByRole("button", { name: "Check for new mail" })).toBeEnabled();
  });

  it("shows a determinate progress bar only when a delta sync is large enough", async () => {
    vi.mocked(useActiveLabel).mockReturnValue("inbox");
    useAccountStore.setState(({ accounts }) => ({ accounts: [{ ...accounts[0]!, provider: "gmail_api" }] }));
    const { setAccountSyncing } = useUIStore.getState();
    render(<EmailList />);

    // Small sync: no progress bar
    act(() => setAccountSyncing("acc1", true, { phase: "messages", current: 5, total: 0 }));
    expect(screen.getByRole("status")).toHaveTextContent("user@domain.com 5 messages synced");
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();

    // Large sync with known total: determinate progress bar from 0% -> 50% -> 100%
    act(() => setAccountSyncing("acc1", true, { phase: "messages", current: 0, total: 60 }));
    expect(screen.getByRole("status")).toHaveTextContent("user@domain.com 0 of 60 messages (0%)");
    const bar = screen.getByRole("progressbar", { name: "Syncing mail" });
    expect(bar).toHaveAttribute("aria-valuenow", "0");

    act(() => setAccountSyncing("acc1", true, { phase: "messages", current: 30, total: 60 }));
    expect(screen.getByRole("status")).toHaveTextContent("user@domain.com 30 of 60 messages (50%)");
    expect(bar).toHaveAttribute("aria-valuenow", "50");

    // Large sync without known total: indeterminate progress bar
    act(() => setAccountSyncing("acc1", true, { phase: "messages", current: 25, total: 0 }));
    expect(screen.getByRole("status")).toHaveTextContent("user@domain.com 25 messages synced");
    expect(screen.getByRole("progressbar", { name: "Syncing mail" })).not.toHaveAttribute("aria-valuenow");

    act(() => setAccountSyncing("acc1", false));
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
  });

  it("shows the syncing mailbox progress even when viewing a different mailbox", () => {
    vi.mocked(useActiveLabel).mockReturnValue("inbox");
    useAccountStore.setState({
      accounts: [
        { id: "acc1", email: "work@domain.com", displayName: "Work", avatarUrl: null, isActive: true, provider: "imap" },
        { id: "acc2", email: "personal@gmail.com", displayName: "Personal", avatarUrl: null, isActive: true, provider: "gmail_api" },
      ],
      activeAccountId: "acc1",
    });
    const { setAccountSyncing } = useUIStore.getState();
    render(<EmailList />);

    act(() => setAccountSyncing("acc2", true, { phase: "messages", current: 16, total: 64 }));
    expect(screen.getByRole("status")).toHaveTextContent("personal@gmail.com 16 of 64 messages (25%)");
    expect(screen.getByRole("progressbar", { name: "Syncing mail" })).toHaveAttribute("aria-valuenow", "25");

    act(() => setAccountSyncing("acc2", false));
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("shows initial sync progress from the moment a mailbox is added until sync completes", async () => {
    vi.mocked(useActiveLabel).mockReturnValue("inbox");
    useAccountStore.getState().addAccount({
      id: "new", email: "new@example.com", displayName: null, avatarUrl: null, isActive: true, provider: "gmail_api",
    });
    render(<EmailList />);

    expect(screen.getByRole("heading", { name: "Syncing your mailbox" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Check for new mail" })).not.toBeInTheDocument();
    const setup = screen.getByRole("progressbar", { name: "Preparing mailbox" });
    const importing = screen.getByRole("progressbar", { name: "Importing mail" });
    expect(setup).not.toHaveAttribute("aria-valuenow");
    expect(importing).toHaveAttribute("aria-valuenow", "0");

    const { setAccountSyncing } = useUIStore.getState();
    act(() => setAccountSyncing("new", true, { phase: "threads", current: 25, total: 100 }));
    expect(setup).toHaveAttribute("aria-valuenow", "100");
    expect(importing).toHaveAttribute("aria-valuenow", "25");
    expect(importing).toHaveAccessibleDescription("25 of about 100 conversations");

    act(() => setAccountSyncing("new", true, { phase: "threads", current: 25, total: 100, paused: true }));
    expect(screen.getByText("Waiting to continue syncing.")).toBeInTheDocument();
    expect(importing).toHaveAttribute("aria-valuenow", "25");

    act(() => {
      setAccountSyncing("new", false);
      useAccountStore.setState(({ accounts }) => ({
        accounts: accounts.map((account) => ({ ...account, initialSyncPending: false })),
      }));
    });
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Check for new mail" })).toBeEnabled();
  });

  it.each(["focused", "other"])("opens Inbox when switching from EWS %s to Gmail", async (label) => {
    vi.mocked(useActiveLabel).mockReturnValue(label);
    render(<EmailList />);
    expect(navigateToLabel).not.toHaveBeenCalled();

    act(() => {
      useAccountStore.setState({
        accounts: [{ id: "gmail", email: "user@gmail.com", displayName: "User", avatarUrl: null, isActive: true, provider: "gmail" }],
        activeAccountId: "gmail",
      });
    });

    await waitFor(() => expect(navigateToLabel).toHaveBeenCalledWith("inbox"));
  });

  it("opens Focused for an EWS account on Inbox", async () => {
    vi.mocked(useActiveLabel).mockReturnValue("inbox");
    render(<EmailList />);
    await waitFor(() => expect(navigateToLabel).toHaveBeenCalledWith("focused"));
  });

  it("preserves the selected thread when normalizing EWS Focused to Gmail Inbox", async () => {
    vi.mocked(useActiveLabel).mockReturnValue("focused");
    vi.mocked(useSelectedThreadId).mockReturnValue("thread-texas-fishing");
    render(<EmailList />);

    act(() => {
      useAccountStore.setState({
        accounts: [{ id: "gmail", email: "user@gmail.com", displayName: "User", avatarUrl: null, isActive: true, provider: "gmail_api" }],
        activeAccountId: "gmail",
      });
    });

    await waitFor(() => expect(navigateToLabel).toHaveBeenCalledWith("inbox", { threadId: "thread-texas-fishing" }));
  });

  it("does not override an in-flight route navigation when switching providers", async () => {
    vi.mocked(useActiveLabel).mockReturnValue("focused");
    vi.mocked(isNavigationPending).mockReturnValue(true);
    try {
      render(<EmailList />);
      act(() => {
        useAccountStore.setState({
          accounts: [{ id: "gmail", email: "user@gmail.com", displayName: "User", avatarUrl: null, isActive: true, provider: "gmail_api" }],
          activeAccountId: "gmail",
        });
      });
      await waitFor(() => expect(useThreadStore.getState().isLoading).toBe(false));
      expect(navigateToLabel).not.toHaveBeenCalled();
    } finally {
      vi.mocked(isNavigationPending).mockReturnValue(false);
    }
  });

  it("does not present the unfiltered list as search results while a search is pending", async () => {
    vi.mocked(useActiveLabel).mockReturnValue("inbox");
    render(<EmailList />);
    await screen.findByText("0 conversations");
    act(() => useThreadStore.getState().setSearch("Roadmap", null));
    expect(await screen.findByText("Searching…")).toBeInTheDocument();
    expect(screen.queryByText(/matching conversations?$/)).not.toBeInTheDocument();
    expect(screen.queryByTestId("search-results-badge")).not.toBeInTheDocument();

    act(() => useThreadStore.getState().setSearch("Roadmap", new Set()));
    expect(screen.getByText("0 matching conversations")).toBeInTheDocument();
    expect(screen.queryByTestId("search-results-badge")).not.toBeInTheDocument();
  });

  it.each(["smart folder", "list filter"])("keeps opened read mail in the Unread %s until a manual refresh", async (view) => {
    const isSmartFolder = view === "smart folder";
    const row: DbThread = {
      id: "t1", account_id: "acc1", subject: "Roadmap", snippet: null,
      last_message_at: 100, message_count: 1, is_read: 0, is_starred: 0,
      is_important: 0, has_attachments: 0, is_snoozed: 0, snooze_until: null,
      is_pinned: 0, is_muted: 0, from_name: "Taylor", from_address: null, is_filtered: 1,
    };
    const select = vi.fn(async () => row.is_read ? [] : [{
      message_id: "m1", account_id: row.account_id, thread_id: row.id,
      subject: row.subject, from_name: row.from_name, from_address: row.from_address,
      snippet: row.snippet, date: row.last_message_at,
    }]);
    vi.mocked(getDb).mockResolvedValue({ select } as unknown as Awaited<ReturnType<typeof getDb>>);
    vi.mocked(getThreadById).mockImplementation(async () => row);
    vi.mocked(getThreadsForAccount).mockImplementation(async () => [row]);
    vi.mocked(useActiveLabel).mockReturnValue(isSmartFolder ? "smart-folder:sf-unread" : "all");
    useSmartFolderStore.setState({
      folders: [{
        id: "sf-unread", accountId: null, name: "Unread", query: "is:unread",
        icon: "MailOpen", color: null, isDefault: true, sortOrder: 0,
      }],
    });
    if (!isSmartFolder) useUIStore.setState({ readFilter: "unread" });

    const { rerender, container } = render(<EmailList />);
    expect(await screen.findByRole("button", { name: "Unread email from Taylor: Roadmap" })).toBeInTheDocument();
    const cardRow = container.querySelector<HTMLElement>('[data-thread-id="t1"]');
    if (cardRow) cardRow.scrollIntoView = vi.fn();
    vi.mocked(useSelectedThreadId).mockReturnValue("t1");
    rerender(<EmailList />);

    row.is_read = 1;
    act(() => useThreadStore.getState().updateThread("t1", { isRead: true }));
    vi.mocked(useSelectedThreadId).mockReturnValue(null);
    rerender(<EmailList />);
    expect(screen.getByRole("button", { name: "Taylor: Roadmap" })).toBeInTheDocument();

    const query = isSmartFolder ? select : getThreadsForAccount;
    act(() => window.dispatchEvent(new Event("suitemail-sync-done")));
    await waitFor(() => expect(query).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(useThreadStore.getState().isLoading).toBe(false));
    expect(screen.getByRole("button", { name: "Taylor: Roadmap" })).toBeInTheDocument();

    await act(() => refreshMail(["acc1"]));
    expect(await screen.findByText("0 conversations")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Taylor: Roadmap" })).not.toBeInTheDocument();
    vi.mocked(getThreadsForAccount).mockResolvedValue([]);
  });

  it("passes readFilter to SQL queries and preserves loaded pagination depth across sync reloads", async () => {
    const makeRow = (i: number): DbThread => ({
      id: `t-${i}`, account_id: "acc1", subject: `Thread ${i}`, snippet: null,
      last_message_at: 1000 - i, message_count: 1, is_read: 0, is_starred: 0,
      is_important: 0, has_attachments: 0, is_snoozed: 0, snooze_until: null,
      is_pinned: 0, is_muted: 0, from_name: `Sender ${i}`, from_address: null, is_filtered: 1,
    });
    const allUnread = Array.from({ length: 75 }, (_, i) => makeRow(i));
    vi.mocked(getThreadsForAccount).mockImplementation(async (_acc, _label, limit = 50, offset = 0) =>
      allUnread.slice(offset, offset + limit),
    );
    vi.mocked(useActiveLabel).mockReturnValue("inbox");
    useUIStore.setState({ readFilter: "unread" });

    const { container } = render(<EmailList />);
    expect(await screen.findByText("50+ conversations")).toBeInTheDocument();
    expect(getThreadsForAccount).toHaveBeenCalledWith("acc1", "INBOX", 50, 0, "unread");

    // Scroll to bottom to load page 2 (total 75)
    const scrollArea = container.querySelector<HTMLElement>("[data-email-scroll]")!;
    Object.defineProperty(scrollArea, "scrollHeight", { value: 1000, configurable: true });
    Object.defineProperty(scrollArea, "clientHeight", { value: 600, configurable: true });
    Object.defineProperty(scrollArea, "scrollTop", { value: 350, configurable: true });
    fireEvent.scroll(scrollArea);
    expect(await screen.findByText("75 conversations")).toBeInTheDocument();

    // Sync event for a different account should not trigger a reload
    const callsBeforeOther = vi.mocked(getThreadsForAccount).mock.calls.length;
    act(() => window.dispatchEvent(new CustomEvent("suitemail-sync-done", { detail: { accountId: "other-acc" } })));
    await new Promise((r) => setTimeout(r, 600));
    expect(vi.mocked(getThreadsForAccount).mock.calls.length).toBe(callsBeforeOther);

    // Sync event for the active account should reload all 75 loaded threads instead of truncating to 50
    act(() => window.dispatchEvent(new CustomEvent("suitemail-sync-done", { detail: { accountId: "acc1" } })));
    await waitFor(() => expect(vi.mocked(getThreadsForAccount).mock.calls.length).toBe(callsBeforeOther + 1));
    expect(vi.mocked(getThreadsForAccount).mock.lastCall).toEqual(["acc1", "INBOX", 75, 0, "unread"]);
    expect(screen.getByText("75 conversations")).toBeInTheDocument();

    vi.mocked(getThreadsForAccount).mockResolvedValue([]);
  });

  it("clears multi-select message selection when changing mailbox label", async () => {
    vi.mocked(useActiveLabel).mockReturnValue("inbox");
    const { rerender } = render(<EmailList />);
    await waitFor(() => expect(useThreadStore.getState().isLoading).toBe(false));

    act(() => {
      useThreadStore.setState({ selectedThreadIds: new Set(["t-1", "t-2"]) });
    });
    expect(useThreadStore.getState().selectedThreadIds.size).toBe(2);

    vi.mocked(useActiveLabel).mockReturnValue("sent");
    rerender(<EmailList />);
    await waitFor(() => expect(useThreadStore.getState().selectedThreadIds.size).toBe(0));
  });
});
