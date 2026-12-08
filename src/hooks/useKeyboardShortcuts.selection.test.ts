import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook } from "@testing-library/react";
import { setVisibleMailList } from "@/services/mailListCursor";

const state = vi.hoisted(() => ({
  threads: [] as { id: string; isStarred: boolean; isPinned: boolean; isMuted: boolean }[],
  selected: null as string | null,
  multi: new Set<string>(),
}));

const navigateToThread = vi.hoisted(() => vi.fn());
const archiveThread = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("@/stores/uiStore", () => ({
  useUIStore: { getState: () => ({ inboxViewMode: "unified", readingPanePosition: "right", toggleSidebar: vi.fn(), setSyncingFolder: vi.fn() }) },
}));
vi.mock("@/stores/threadStore", () => ({
  useThreadStore: {
    getState: () => ({
      threads: state.threads,
      selectedThreadIds: state.multi,
      removeThread: vi.fn(),
      updateThread: vi.fn(),
      clearMultiSelect: vi.fn(),
      selectAll: vi.fn(),
      selectAllFromHere: vi.fn(),
    }),
  },
}));
vi.mock("@/stores/composerStore", () => ({
  useComposerStore: { getState: () => ({ isOpen: false, openComposer: vi.fn(), closeComposer: vi.fn() }) },
}));
vi.mock("@/stores/accountStore", () => ({
  useAccountStore: { getState: () => ({ activeAccountId: "acct", accounts: [] }) },
}));
vi.mock("@/stores/shortcutStore", () => ({
  useShortcutStore: {
    getState: () => ({
      keyMap: {
        "nav.next": "j",
        "nav.prev": "k",
        "nav.open": "o",
        "action.archive": "e",
      },
    }),
  },
}));
vi.mock("@/stores/contextMenuStore", () => ({
  useContextMenuStore: { getState: () => ({ menuType: null, closeMenu: vi.fn() }) },
}));
vi.mock("@/router/navigate", () => ({
  navigateToLabel: vi.fn(),
  navigateToThread: (id: string) => {
    state.selected = id;
    navigateToThread(id);
  },
  navigateBack: vi.fn(),
  getActiveLabel: () => "inbox",
  getSelectedThreadId: () => state.selected,
}));
vi.mock("@/services/emailActions", () => ({
  archiveThread,
  trashThread: vi.fn(),
  permanentDeleteThread: vi.fn(),
  starThread: vi.fn(),
  spamThread: vi.fn(),
}));
vi.mock("@/services/db/threads", () => ({
  pinThread: vi.fn(),
  unpinThread: vi.fn(),
  muteThread: vi.fn(),
  unmuteThread: vi.fn(),
}));
vi.mock("@/services/gmail/draftDeletion", () => ({ deleteDraftsForThread: vi.fn() }));
vi.mock("@/services/gmail/tokenManager", () => ({ getGmailClient: vi.fn() }));
vi.mock("@/services/db/messages", () => ({ getMessagesForThread: vi.fn() }));
vi.mock("@/components/email/MessageItem", () => ({ parseUnsubscribeUrl: vi.fn() }));
vi.mock("@/platform", () => ({ platformOpenUrl: vi.fn() }));
vi.mock("@/services/gmail/refreshMail", () => ({ refreshMail: vi.fn() }));

import { useKeyboardShortcuts } from "./useKeyboardShortcuts";

function press(key: string) {
  window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
}

function addRow(id: string) {
  const row = document.createElement("div");
  row.setAttribute("data-thread-id", id);
  const button = document.createElement("button");
  button.textContent = id;
  row.appendChild(button);
  document.body.appendChild(row);
  return button;
}

function focusRow(id: string) {
  return addRow(id).focus();
}

describe("keyboard selection", () => {
  afterEach(() => setVisibleMailList([]));

  beforeEach(() => {
    vi.clearAllMocks();
    document.body.replaceChildren();
    state.threads = [
      { id: "jordan", isStarred: false, isPinned: false, isMuted: false },
      { id: "priya", isStarred: false, isPinned: false, isMuted: false },
      { id: "sam", isStarred: false, isPinned: false, isMuted: false },
    ];
    state.selected = "jordan";
    state.multi = new Set();
    setVisibleMailList(["priya", "jordan", "sam"]);
  });

  it("moves j through the visible list and focuses that row", async () => {
    for (const id of ["priya", "jordan", "sam"]) addRow(id);
    (document.activeElement as HTMLElement | null)?.blur();
    renderHook(() => useKeyboardShortcuts());
    press("j");
    expect(navigateToThread).toHaveBeenCalledWith("sam");
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    expect(document.activeElement?.textContent).toBe("sam");
  });

  it("archives the focused row, not a different open thread", async () => {
    focusRow("priya");
    renderHook(() => useKeyboardShortcuts());
    press("e");
    expect(archiveThread).toHaveBeenCalledWith("acct", "priya", []);
    expect(navigateToThread).toHaveBeenCalledWith("priya");
  });

  it("opens the focused row with o when it is not the open conversation", () => {
    focusRow("sam");
    renderHook(() => useKeyboardShortcuts());
    press("o");
    expect(navigateToThread).toHaveBeenCalledWith("sam");
    expect(archiveThread).not.toHaveBeenCalled();
  });
});
