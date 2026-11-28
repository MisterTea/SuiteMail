/**
 * A tapped notification can point at a thread the app hasn't synced yet. Runs ensureThreadAvailable (what the thread
 * view's loading state calls) against e2e/fakeGmail.ts with a real SQLite schema, checking that it fetches only that
 * thread through the normal pipeline and that the thread is visible in the mail lists afterwards.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS, splitStatements } from "../db/migrations";
import { FakeGmail } from "../../../e2e/fakeGmail";
import { GmailClient } from "./client";

const ACCOUNT = "gmail-notification-sim";

vi.mock("./tokenManager", () => {
  const clients = new Map<string, GmailClient>();
  return {
    getGmailClient: vi.fn(async (accountId: string) => {
      if (!clients.has(accountId)) clients.set(accountId, new GmailClient(accountId, "client", { accessToken: "token", refreshToken: "refresh", expiresAt: 4_000_000_000 }));
      return clients.get(accountId)!;
    }),
  };
});
vi.mock("../calendar/providerFactory", () => ({ hasCalendarSupport: vi.fn().mockResolvedValue(false), getCalendarProvider: vi.fn() }));
vi.mock("../notifications/notificationManager", () => ({ shouldNotifyForMessage: vi.fn().mockReturnValue(false), queueNewEmailNotification: vi.fn() }));
vi.mock("@/services/ai/embeddingIndexer", () => ({ indexBatchForAccount: vi.fn().mockResolvedValue({ indexedCount: 0 }) }));
vi.mock("@/services/ai/categorizationManager", () => ({ categorizeNewThreads: vi.fn() }));
vi.mock("@/services/smartLabels/smartLabelManager", () => ({ applySmartLabelsToMessages: vi.fn() }));
vi.mock("../sync/outgoingSyncGuard", () => ({ checkOutgoingSyncAllowed: vi.fn().mockResolvedValue(true), buildOutgoingSyncRequest: vi.fn(), LARGE_DIFF_THRESHOLD: 5 }));

function bind(values: unknown[] = []): (string | number | null)[] {
  return values.map((value) => value === undefined ? null : typeof value === "boolean" ? Number(value) : value as string | number | null);
}

const gmail = new FakeGmail();
let sqlite: DatabaseSync;
let offline = false;

function threadRow(threadId: string) {
  return sqlite.prepare("SELECT * FROM threads WHERE account_id = ? AND id = ?").get(ACCOUNT, threadId) as { is_filtered: number; message_count: number } | undefined;
}

describe("opening a notification for a thread that hasn't synced (FakeGmail)", () => {
  beforeAll(async () => {
    sqlite = new DatabaseSync(":memory:");
    for (const migration of MIGRATIONS) {
      for (const statement of splitStatements(migration.sql)) {
        try { sqlite.exec(statement); } catch (error) { if (!String(error).includes("duplicate column")) throw error; }
      }
    }
    sqlite.prepare("INSERT INTO accounts (id, email, display_name, provider, is_active) VALUES (?, ?, ?, 'gmail_api', 1)").run(ACCOUNT, gmail.email, "Sim");
    (window as unknown as { supermail: unknown }).supermail = {
      db: {
        select: async (query: string, values?: unknown[]) => sqlite.prepare(query.replace(/\$(\d+)/g, "?$1")).all(...bind(values)),
        execute: async (query: string, values?: unknown[]) => {
          const result = sqlite.prepare(query.replace(/\$(\d+)/g, "?$1")).run(...bind(values));
          return { rowsAffected: Number(result.changes), lastInsertId: Number(result.lastInsertRowid) };
        },
      },
    };
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
      if (offline) throw new TypeError("Failed to fetch");
      const url = String(input instanceof Request ? input.url : input);
      const headers = Object.fromEntries(new Headers(init.headers).entries());
      const response = gmail.handle(init.method ?? "GET", url, headers, typeof init.body === "string" ? init.body : "");
      return new Response(response.status === 204 ? null : response.body, { status: response.status, headers: response.headers });
    });
    gmail.seed({ threadCount: 12, recentThreads: 6, now: Date.now() });
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
  });

  beforeEach(() => {
    offline = false;
    gmail.resetLog();
  });

  afterAll(() => vi.unstubAllGlobals());

  it("fetches only that thread, stores it filtered, and lists it in the inbox", async () => {
    const { ensureThreadAvailable } = await import("../threadAvailability");
    const { getThreadsForAccount } = await import("../db/threads");
    const message = gmail.deliver({ subject: "Tapped from a notification" });
    expect(threadRow(message.threadId)).toBeUndefined();

    await expect(ensureThreadAvailable(ACCOUNT, message.threadId)).resolves.toBe("ready");

    const thread = threadRow(message.threadId)!;
    expect(thread.is_filtered).toBe(1);
    expect(thread.message_count).toBe(1);
    const body = sqlite.prepare("SELECT body_cached FROM messages WHERE account_id = ? AND thread_id = ?").get(ACCOUNT, message.threadId) as { body_cached: number };
    expect(body.body_cached).toBe(1);
    expect((await getThreadsForAccount(ACCOUNT, "INBOX", 100, 0)).map((t) => t.id)).toContain(message.threadId);
    // One targeted fetch: nothing but threads.get for this thread.
    const paths = gmail.calls.map((call) => call.path);
    expect(paths).toEqual([`/gmail/v1/users/me/threads/${message.threadId}?format=full`]);
  });

  it("makes no network calls once the thread is stored", async () => {
    const { ensureThreadAvailable } = await import("../threadAvailability");
    const message = gmail.deliver({ subject: "Already synced" });
    await ensureThreadAvailable(ACCOUNT, message.threadId);
    gmail.resetLog();
    await expect(ensureThreadAvailable(ACCOUNT, message.threadId)).resolves.toBe("ready");
    expect(gmail.calls).toHaveLength(0);
  });

  it("filters a thread that a background download stored without filtering", async () => {
    const { ensureThreadAvailable } = await import("../threadAvailability");
    const message = gmail.deliver({ subject: "Stored by native code" });
    await ensureThreadAvailable(ACCOUNT, message.threadId);
    sqlite.prepare("UPDATE threads SET is_filtered = 0 WHERE account_id = ? AND id = ?").run(ACCOUNT, message.threadId);
    gmail.resetLog();

    await expect(ensureThreadAvailable(ACCOUNT, message.threadId)).resolves.toBe("ready");
    expect(threadRow(message.threadId)!.is_filtered).toBe(1);
    expect(gmail.calls).toHaveLength(0);
  });

  it("opens a thread that was archived remotely, though it no longer shows in the inbox", async () => {
    const { ensureThreadAvailable } = await import("../threadAvailability");
    const { getThreadsForAccount } = await import("../db/threads");
    const message = gmail.deliver({ subject: "Archived elsewhere" });
    gmail.modifyThread(message.threadId, [], ["INBOX"]);

    await expect(ensureThreadAvailable(ACCOUNT, message.threadId)).resolves.toBe("ready");
    expect(threadRow(message.threadId)!.is_filtered).toBe(1);
    expect((await getThreadsForAccount(ACCOUNT, "INBOX", 100, 0)).map((t) => t.id)).not.toContain(message.threadId);
  });

  it("reports a thread deleted on the server as gone and stores nothing", async () => {
    const { ensureThreadAvailable } = await import("../threadAvailability");
    const message = gmail.deliver({ subject: "Deleted before the tap" });
    gmail.deleteMessage(message.id);

    await expect(ensureThreadAvailable(ACCOUNT, message.threadId)).resolves.toBe("gone");
    expect(threadRow(message.threadId)).toBeUndefined();
  });

  it("rejects when the fetch fails, and succeeds on retry", async () => {
    const { ensureThreadAvailable } = await import("../threadAvailability");
    const message = gmail.deliver({ subject: "Offline at first" });
    offline = true;
    await expect(ensureThreadAvailable(ACCOUNT, message.threadId)).rejects.toThrow();
    expect(threadRow(message.threadId)).toBeUndefined();

    offline = false;
    await expect(ensureThreadAvailable(ACCOUNT, message.threadId)).resolves.toBe("ready");
    expect(threadRow(message.threadId)!.is_filtered).toBe(1);
  });
});
