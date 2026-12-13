import { beforeEach, describe, expect, it, vi } from "vitest";

const mockSelect = vi.fn(async () => [] as unknown[]);
const mockExecute = vi.fn(async () => ({ rowsAffected: 1, lastInsertId: 0 }));
const mockDb = { select: mockSelect, execute: mockExecute };

vi.mock("@/services/db/connection", () => ({
  getDb: vi.fn(async () => mockDb),
  withTransaction: vi.fn(async (fn: (db: typeof mockDb) => Promise<void>) => fn(mockDb)),
}));

vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async () => "1"),
  setSetting: vi.fn(async () => undefined),
}));

import { getSetting, setSetting } from "@/services/db/settings";
import {
  indexStoredMessage,
  removeThreadFromRecipientIndex,
  resetRecipientIndexState,
  searchRecipientSuggestions,
} from "./recipientIndex";

function sqlOf(call: unknown[]): string {
  return String(call[0]);
}

describe("recipient index", () => {
  beforeEach(() => {
    resetRecipientIndexState();
    mockSelect.mockReset();
    mockExecute.mockReset();
    mockSelect.mockImplementation(async () => []);
    mockExecute.mockImplementation(async () => ({ rowsAffected: 1, lastInsertId: 0 }));
    vi.mocked(getSetting).mockReset();
    vi.mocked(getSetting).mockResolvedValue("1");
    vi.mocked(setSetting).mockClear();
  });

  it("records recipients as sent-to when the message is from this mailbox", async () => {
    mockSelect.mockImplementation(async (sql: string) => {
      if (sql.includes("SELECT 1 AS ok")) return [];
      if (sql.includes("FROM accounts")) return [{ email: "me@example.com" }];
      if (sql.includes("send_as_aliases")) return [{ email: "alias@example.com" }];
      if (sql.includes("display_name, last_seen_at")) return [];
      return [];
    });

    await indexStoredMessage({
      accountId: "acc-1",
      messageId: "m-1",
      fromAddress: "Alias <alias@example.com>",
      fromName: "Alias",
      toAddresses: "Ann <ann@example.com>, me@example.com",
      ccAddresses: "Bob <bob@example.com>",
      bccAddresses: null,
      replyTo: null,
      date: 1_700_000_000_000,
    });

    const sightings = mockExecute.mock.calls.filter((call) => sqlOf(call).includes("mailbox_address_sightings"));
    expect(sightings.map((call) => call[1])).toEqual([
      ["acc-1", "m-1", "ann@example.com", 1],
      ["acc-1", "m-1", "bob@example.com", 1],
    ]);
    expect(mockExecute.mock.calls.some((call) => sqlOf(call).includes("INSERT INTO mailbox_addresses"))).toBe(true);
    expect(mockExecute.mock.calls.some((call) =>
      sqlOf(call).includes("mailbox_address_tokens") && Array.isArray(call[1]) && call[1].includes("ann"),
    )).toBe(true);
  });

  it("remembers a sender without counting them as someone this mailbox emailed", async () => {
    mockSelect.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM accounts")) return [{ email: "me@example.com" }];
      if (sql.includes("send_as_aliases")) return [];
      if (sql.includes("display_name, last_seen_at")) return [];
      return [];
    });

    await indexStoredMessage({
      accountId: "acc-1",
      messageId: "m-2",
      fromAddress: "alice@example.com",
      fromName: "Alice",
      toAddresses: "me@example.com",
      ccAddresses: null,
      bccAddresses: null,
      replyTo: null,
      date: 1_700_000_000_000,
    });

    const sightings = mockExecute.mock.calls.filter((call) => sqlOf(call).includes("mailbox_address_sightings"));
    expect(sightings.map((call) => call[1])).toEqual([
      ["acc-1", "m-2", "alice@example.com", 0],
    ]);
  });

  it("does not count a message twice and skips a message that was already indexed", async () => {
    mockExecute.mockImplementation(async (sql: string) => ({
      rowsAffected: sql.includes("mailbox_address_sightings") ? 0 : 1,
      lastInsertId: 0,
    }));
    mockSelect.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM accounts")) return [{ email: "me@example.com" }];
      return [];
    });

    await indexStoredMessage({
      accountId: "acc-1",
      messageId: "m-3",
      fromAddress: "alice@example.com",
      fromName: "Alice",
      toAddresses: null,
      ccAddresses: null,
      bccAddresses: null,
      replyTo: null,
      date: 1_700_000_000_000,
    });
    expect(mockExecute.mock.calls.some((call) => sqlOf(call).includes("INSERT INTO mailbox_addresses"))).toBe(false);

    mockExecute.mockClear();
    mockSelect.mockImplementation(async (sql: string) => {
      if (sql.includes("SELECT 1 AS ok")) return [{ ok: 1 }];
      return [];
    });
    await indexStoredMessage({
      accountId: "acc-1",
      messageId: "m-3",
      fromAddress: "alice@example.com",
      fromName: "Alice",
      toAddresses: null,
      ccAddresses: null,
      bccAddresses: null,
      replyTo: null,
      date: 1_700_000_000_000,
    });
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it("merges this mailbox's history with contacts and leaves other mailboxes out", async () => {
    const now = Date.now();
    mockSelect.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes("FROM accounts")) return [{ email: "me@example.com" }];
      if (sql.includes("send_as_aliases")) return [];
      if (sql.includes("mailbox_address_tokens")) return [];
      if (sql.includes("FROM mailbox_addresses\n")) {
        expect(params[0]).toBe("acc-1");
        return [{
          email: "ann@example.com",
          display_name: "Ann",
          seen_count: 4,
          sent_to_count: 4,
          last_seen_at: now,
        }];
      }
      if (sql.includes("contact_name_tokens")) {
        return [{
          email: "andy@example.com",
          display_name: "Andy",
          frequency: 2,
          last_contacted_at: Math.floor(now / 1000),
        }];
      }
      return [];
    });

    const results = await searchRecipientSuggestions({
      accountId: "acc-1",
      query: "an",
      excludeEmails: [],
    });
    expect(results.map((row) => row.email)).toEqual(["ann@example.com", "andy@example.com"]);
    expect(results[0]).toEqual({ email: "ann@example.com", displayName: "Ann" });
    expect(mockSelect.mock.calls.some((call) => sqlOf(call).includes("hidden_recipient_suggestions"))).toBe(true);

    mockSelect.mockClear();
    const own = await searchRecipientSuggestions({ accountId: "acc-1", query: "me" });
    expect(own).toEqual([]);
  });

  it("builds the mailbox and contact indexes once", async () => {
    vi.mocked(getSetting).mockResolvedValue(null);
    mockSelect.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM messages")) return [];
      if (sql.includes("FROM contacts") && !sql.includes("frequency")) {
        return [{ email: "pat@example.com", display_name: "Pat Example" }];
      }
      if (sql.includes("FROM accounts")) return [{ email: "me@example.com" }];
      return [];
    });

    await searchRecipientSuggestions({ accountId: "acc-1", query: "pa" });
    expect(setSetting).toHaveBeenCalledWith("recipient_mailbox_index_v2:acc-1", "1", { skipNotify: true });
    expect(setSetting).toHaveBeenCalledWith("recipient_contact_tokens_v1", "1", { skipNotify: true });
    expect(mockSelect.mock.calls.some((call) =>
      sqlOf(call).includes("FROM messages") && sqlOf(call).includes("label_id IN ('SPAM', 'TRASH')"),
    )).toBe(true);
    expect(mockExecute.mock.calls.some((call) =>
      sqlOf(call).includes("contact_name_tokens") && Array.isArray(call[1]) && call[1][0] === "pat",
    )).toBe(true);

    vi.mocked(setSetting).mockClear();
    await searchRecipientSuggestions({ accountId: "acc-1", query: "pa" });
    expect(setSetting).not.toHaveBeenCalled();
  });

  it("does not index a message marked as spam via flag or thread label", async () => {
    await indexStoredMessage({
      accountId: "acc-1",
      threadId: "t-spam",
      messageId: "m-spam-1",
      fromAddress: "spammer@evil.example",
      fromName: "Spammer",
      toAddresses: "me@example.com",
      ccAddresses: null,
      bccAddresses: null,
      replyTo: null,
      date: 1_700_000_000_000,
      isSpam: true,
    });
    expect(mockSelect).not.toHaveBeenCalled();
    expect(mockExecute).not.toHaveBeenCalled();

    mockSelect.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM thread_labels") && sql.includes("label_id IN ('SPAM', 'TRASH')")) {
        return [{ ok: 1 }];
      }
      return [];
    });

    await indexStoredMessage({
      accountId: "acc-1",
      threadId: "t-spam",
      messageId: "m-spam-2",
      fromAddress: "spammer@evil.example",
      fromName: "Spammer",
      toAddresses: "me@example.com",
      ccAddresses: null,
      bccAddresses: null,
      replyTo: null,
      date: 1_700_000_000_000,
    });
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it("removes indexed sightings and addresses when a thread is marked as spam", async () => {
    mockSelect.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM mailbox_address_indexed_messages")) {
        return [{ message_id: "m-10" }];
      }
      if (sql.includes("FROM mailbox_address_sightings")) {
        return [{ email: "spammer@evil.example", seen_delta: 1, sent_delta: 0 }];
      }
      return [];
    });

    await removeThreadFromRecipientIndex("acc-1", "t-10");

    expect(mockExecute.mock.calls.some((call) =>
      sqlOf(call).includes("DELETE FROM mailbox_address_sightings") && Array.isArray(call[1]) && call[1].includes("m-10"),
    )).toBe(true);
    expect(mockExecute.mock.calls.some((call) =>
      sqlOf(call).includes("DELETE FROM mailbox_address_indexed_messages") && Array.isArray(call[1]) && call[1].includes("m-10"),
    )).toBe(true);
    expect(mockExecute.mock.calls.some((call) =>
      sqlOf(call).includes("UPDATE mailbox_addresses") && Array.isArray(call[1]) && call[1].includes("spammer@evil.example"),
    )).toBe(true);
    expect(mockExecute.mock.calls.some((call) =>
      sqlOf(call).includes("DELETE FROM mailbox_addresses") && Array.isArray(call[1]) && call[1].includes("spammer@evil.example"),
    )).toBe(true);
    expect(mockExecute.mock.calls.some((call) =>
      sqlOf(call).includes("DELETE FROM mailbox_address_tokens") && Array.isArray(call[1]) && call[1].includes("spammer@evil.example"),
    )).toBe(true);
  });
});
