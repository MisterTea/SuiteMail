import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  selectedThreadId: null as string | null,
  getThreadById: vi.fn(),
  ensureThreadAvailable: vi.fn(),
  filterStoredThread: vi.fn(),
}));

vi.mock("@/hooks/useRouteNavigation", () => ({ useSelectedThreadId: () => mocks.selectedThreadId }));
vi.mock("@/services/db/threads", () => ({ getThreadById: mocks.getThreadById, getThreadLabelIds: async () => ["INBOX"] }));
vi.mock("@/services/threadAvailability", () => ({ ensureThreadAvailable: mocks.ensureThreadAvailable }));
vi.mock("@/services/gmail/sync", () => ({ filterStoredThread: mocks.filterStoredThread }));
vi.mock("@/router/navigate", () => ({ navigateToLabel: vi.fn() }));
vi.mock("../email/ThreadViewLoader", () => ({ ThreadViewLoader: ({ thread }: { thread: { id: string } }) => <div data-testid="thread-view">{thread.id}</div> }));

import { ReadingPane } from "./ReadingPane";
import { useAccountStore } from "@/stores/accountStore";
import { useThreadStore } from "@/stores/threadStore";

const row = (filtered: number) => ({
  id: "t1", account_id: "a1", subject: "Hello", snippet: "hi", last_message_at: 1, message_count: 1, is_read: 0, is_starred: 0,
  is_pinned: 0, is_muted: 0, has_attachments: 0, is_filtered: filtered, from_name: "Sender", from_address: "s@example.com", label_ids: "INBOX",
});

beforeEach(() => {
  vi.resetAllMocks();
  mocks.selectedThreadId = null;
  mocks.filterStoredThread.mockResolvedValue(true);
  useThreadStore.setState({ threads: [], threadMap: new Map() });
  useAccountStore.setState({ activeAccountId: "a1", accounts: [{ id: "a1", email: "me@example.com", displayName: null, avatarUrl: null, isActive: true, provider: "gmail_api" }] });
});

describe("ReadingPane deep links", () => {
  it("shows the empty state when no thread is selected", () => {
    render(<ReadingPane />);
    expect(screen.getByText("Select an email to read")).toBeInTheDocument();
  });

  it("shows the loading state instead of an empty pane for a thread that isn't stored yet, then swaps to it", async () => {
    mocks.selectedThreadId = "t1";
    mocks.getThreadById.mockResolvedValueOnce(undefined);
    mocks.ensureThreadAvailable.mockImplementation(async () => {
      mocks.getThreadById.mockResolvedValue(row(1));
      return "ready";
    });
    render(<ReadingPane />);

    expect(await screen.findByTestId("thread-view")).toHaveTextContent("t1");
    expect(mocks.ensureThreadAvailable).toHaveBeenCalledWith("a1", "t1");
    expect(screen.queryByText("Select an email to read")).toBeNull();
  });

  it("keeps the loading state visible while the fetch is outstanding", async () => {
    mocks.selectedThreadId = "t1";
    mocks.getThreadById.mockResolvedValue(undefined);
    mocks.ensureThreadAvailable.mockReturnValue(new Promise(() => {}));
    render(<ReadingPane />);
    expect(await screen.findByTestId("thread-loading")).toBeInTheDocument();
    expect(screen.queryByTestId("thread-view")).toBeNull();
  });

  it("shows the thread right away, and filters it, when it is stored but not filtered", async () => {
    mocks.selectedThreadId = "t1";
    mocks.getThreadById.mockResolvedValue(row(0));
    render(<ReadingPane />);
    expect(await screen.findByTestId("thread-view")).toBeInTheDocument();
    await act(async () => {});
    expect(mocks.filterStoredThread).toHaveBeenCalledWith("a1", "t1");
    expect(mocks.ensureThreadAvailable).not.toHaveBeenCalled();
  });

  it("shows the gone message for a thread deleted remotely", async () => {
    mocks.selectedThreadId = "t1";
    mocks.getThreadById.mockResolvedValue(undefined);
    mocks.ensureThreadAvailable.mockResolvedValue("gone");
    render(<ReadingPane />);
    expect(await screen.findByText("This message is no longer available")).toBeInTheDocument();
  });
});
