import { DatabaseSync } from "node:sqlite";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/services/db/connection";
import { refreshMail } from "@/services/gmail/refreshMail";
import { useAccountStore } from "@/stores/accountStore";
import { UnifiedMailbox } from "./UnifiedMailbox";

vi.mock("@/services/db/connection", () => ({ getDb: vi.fn() }));
vi.mock("@/services/gmail/syncManager", () => ({ triggerSync: vi.fn() }));
vi.mock("@/hooks/useRouteNavigation", () => ({ useSelectedThreadId: () => null }));
vi.mock("@/router/navigate", () => ({ navigateToThread: vi.fn(), navigateToLabel: vi.fn() }));

let sqlite: DatabaseSync;

beforeEach(() => {
  sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE accounts (id TEXT, email TEXT);
    CREATE TABLE send_as_aliases (account_id TEXT, email TEXT);
    CREATE TABLE labels (account_id TEXT, id TEXT, imap_folder_path TEXT);
    CREATE TABLE thread_labels (account_id TEXT, thread_id TEXT, label_id TEXT);
    CREATE TABLE threads (account_id TEXT, id TEXT, subject TEXT, snippet TEXT, last_message_at INTEGER,
      is_read INTEGER, is_starred INTEGER DEFAULT 0, is_pinned INTEGER DEFAULT 0, is_filtered INTEGER DEFAULT 1, is_snoozed INTEGER DEFAULT 0);
    CREATE TABLE messages (account_id TEXT, thread_id TEXT, id TEXT, from_name TEXT, from_address TEXT,
      to_addresses TEXT, snippet TEXT, date INTEGER, imap_folder TEXT);
    INSERT INTO accounts VALUES ('work', 'me@work.test'), ('home', 'me@home.test');
    INSERT INTO send_as_aliases VALUES ('work', 'alias@work.test');
    INSERT INTO labels VALUES ('home', 'SENT', 'sent-folder');
  `);
  vi.mocked(getDb).mockResolvedValue({
    select: async (sql: string, params: unknown[] = []) => sqlite.prepare(sql).all(
      Object.fromEntries(params.map((value, i) => [`$${i + 1}`, value])) as never,
    ),
  } as unknown as Awaited<ReturnType<typeof getDb>>);
  useAccountStore.setState({
    accounts: [
      { id: "work", email: "me@work.test", displayName: null, avatarUrl: null, isActive: true, provider: "gmail_api" },
      { id: "home", email: "me@home.test", displayName: null, avatarUrl: null, isActive: true, provider: "imap" },
    ],
    activeAccountId: "work",
  });
});

afterEach(() => sqlite.close());

describe("All Accounts", () => {
  it("shows the received preview of mixed conversations and keeps sent-only mail in Sent", async () => {
    sqlite.exec(`
      INSERT INTO threads (account_id, id, subject, snippet, last_message_at, is_read) VALUES
        ('work', 'mixed', 'Mixed conversation', 'My reply', 20, 1),
        ('work', 'sent', 'Sent from my account', 'Outgoing mail', 30, 1),
        ('home', 'folder-sent', 'Stored in the sent folder', 'Outgoing mail', 40, 1);
      INSERT INTO thread_labels VALUES
        ('work', 'mixed', 'INBOX'), ('work', 'mixed', 'SENT'),
        ('work', 'sent', 'INBOX'), ('work', 'sent', 'SENT'),
        ('home', 'folder-sent', 'INBOX'), ('home', 'folder-sent', 'SENT');
      INSERT INTO messages VALUES
        ('work', 'mixed', 'received', 'Customer', 'customer@example.test', NULL, 'Customer message', 10, NULL),
        ('work', 'mixed', 'reply', 'Me', 'ALIAS@work.test', NULL, 'My reply', 20, NULL),
        ('work', 'sent', 'outgoing', 'Me', 'me@work.test', NULL, 'Outgoing mail', 30, NULL),
        ('home', 'folder-sent', 'copied', 'Me', 'other@example.test', NULL, 'Outgoing mail', 40, 'sent-folder');
    `);
    render(<UnifiedMailbox />);
    fireEvent.click(screen.getByRole("button", { name: "Inbox", exact: true }));
    const conversation = await screen.findByRole("button", { name: /Mixed conversation/ });
    expect(within(conversation).getByText("Customer")).toBeInTheDocument();
    expect(within(conversation).getByText("Customer message")).toBeInTheDocument();
    expect(screen.queryByText("My reply")).toBeNull();
    expect(screen.queryByText("Sent from my account")).toBeNull();
    expect(screen.queryByText("Stored in the sent folder")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Sent", exact: true }));
    expect(await screen.findByText("Sent from my account")).toBeInTheDocument();
    expect(screen.getByText("Stored in the sent folder")).toBeInTheDocument();
  });

  it("defaults to Unread and keeps newly read rows until refresh or leaving the tab", async () => {
    sqlite.exec(`
      INSERT INTO threads (account_id, id, subject, last_message_at, is_read) VALUES
        ('work', 'shared', 'Unread at work', 30, 0),
        ('home', 'shared', 'Already read at home', 20, 1),
        ('home', 'unread', 'Unread at home', 10, 0);
      INSERT INTO thread_labels VALUES
        ('work', 'shared', 'INBOX'), ('home', 'shared', 'INBOX'), ('home', 'unread', 'INBOX');
    `);
    render(<UnifiedMailbox />);
    const folders = within(screen.getByLabelText("Mail folders"));
    const unread = folders.getByRole("button", { name: "Unread" });
    expect(folders.getAllByRole("button").slice(0, 2)).toEqual([unread, folders.getByRole("button", { name: "Inbox" })]);
    expect(unread).toHaveAttribute("aria-pressed", "true");
    expect(await screen.findByText("Unread at work")).toHaveClass("font-semibold");
    expect(screen.getByText("Unread at home")).toBeInTheDocument();
    expect(screen.queryByText("Already read at home")).toBeNull();

    sqlite.exec("UPDATE threads SET is_read = 1 WHERE account_id = 'work'");
    act(() => window.dispatchEvent(new Event("suitemail-thread-changed")));
    await waitFor(() => expect(screen.getByText("Unread at work")).not.toHaveClass("font-semibold"));
    expect(screen.queryByText("Already read at home")).toBeNull();

    await act(() => refreshMail(["work", "home"]));
    await waitFor(() => expect(screen.queryByText("Unread at work")).toBeNull());
    expect(screen.getByText("Unread at home")).toBeInTheDocument();

    sqlite.exec("UPDATE threads SET is_read = 1 WHERE account_id = 'home'");
    act(() => window.dispatchEvent(new Event("suitemail-sync-done")));
    await waitFor(() => expect(screen.getByText("Unread at home")).not.toHaveClass("font-semibold"));
    fireEvent.click(folders.getByRole("button", { name: "Inbox" }));
    fireEvent.click(unread);
    expect(await screen.findByText("No conversations found.")).toBeInTheDocument();
  });

  it("drops archived conversations from Unread after a reload and shows them in All mail", async () => {
    sqlite.exec(`
      INSERT INTO threads (account_id, id, subject, last_message_at, is_read) VALUES
        ('work', 'shared', 'Archived at work', 30, 0),
        ('work', 'retained', 'Opened at work', 20, 0),
        ('home', 'shared', 'Still in the inbox at home', 10, 0);
      INSERT INTO thread_labels VALUES
        ('work', 'shared', 'INBOX'), ('work', 'retained', 'INBOX'), ('home', 'shared', 'INBOX');
    `);
    render(<UnifiedMailbox />);
    expect(await screen.findByText("Archived at work")).toBeInTheDocument();
    expect(screen.getByText("Opened at work")).toHaveClass("font-semibold");

    sqlite.exec("UPDATE threads SET is_read = 1 WHERE account_id = 'work' AND id = 'retained'");
    act(() => window.dispatchEvent(new Event("suitemail-thread-changed")));
    await waitFor(() => expect(screen.getByText("Opened at work")).not.toHaveClass("font-semibold"));

    sqlite.exec("DELETE FROM thread_labels WHERE account_id = 'work' AND label_id = 'INBOX'");
    act(() => window.dispatchEvent(new Event("suitemail-sync-done")));
    await waitFor(() => expect(screen.queryByText("Archived at work")).not.toBeInTheDocument());
    expect(screen.queryByText("Opened at work")).not.toBeInTheDocument();
    expect(screen.getByText("Still in the inbox at home")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "All mail", exact: true }));
    expect(await screen.findByText("Archived at work")).toHaveClass("font-semibold");
    expect(screen.getByText("Opened at work")).toBeInTheDocument();
  });

  it("does not show spam mail in any All Accounts view", async () => {
    sqlite.exec(`
      INSERT INTO threads (account_id, id, subject, snippet, last_message_at, is_read, is_starred) VALUES
        ('work', 'ham', 'Legit email', 'Hello', 30, 0, 1),
        ('work', 'spam-unread', 'Unread spam offer', 'Buy now', 40, 0, 1),
        ('home', 'spam-inbox', 'Inbox spam offer', 'Win prize', 50, 1, 0);
      INSERT INTO thread_labels VALUES
        ('work', 'ham', 'INBOX'),
        ('work', 'ham', 'SENT'),
        ('work', 'ham', 'DRAFT'),
        ('work', 'spam-unread', 'SPAM'),
        ('work', 'spam-unread', 'SENT'),
        ('work', 'spam-unread', 'DRAFT'),
        ('home', 'spam-inbox', 'SPAM'),
        ('home', 'spam-inbox', 'INBOX');
      INSERT INTO messages VALUES
        ('work', 'ham', 'm-ham', 'Colleague', 'colleague@example.test', NULL, 'Hello', 30, NULL),
        ('work', 'spam-unread', 'm-spam-1', 'Spammer', 'spam@bad.test', NULL, 'Buy now', 40, NULL),
        ('home', 'spam-inbox', 'm-spam-2', 'Spammer', 'spam2@bad.test', NULL, 'Win prize', 50, NULL);
    `);
    render(<UnifiedMailbox />);

    // Default Unread view
    expect(await screen.findByText("Legit email")).toBeInTheDocument();
    expect(screen.queryByText("Unread spam offer")).toBeNull();
    expect(screen.queryByText("Inbox spam offer")).toBeNull();

    const folders = within(screen.getByLabelText("Mail folders"));
    for (const folderName of ["Inbox", "All mail", "Starred", "Sent", "Drafts"]) {
      fireEvent.click(folders.getByRole("button", { name: folderName, exact: true }));
      expect(await screen.findByText("Legit email")).toBeInTheDocument();
      expect(screen.queryByText("Unread spam offer")).toBeNull();
      expect(screen.queryByText("Inbox spam offer")).toBeNull();
    }
  });
});
