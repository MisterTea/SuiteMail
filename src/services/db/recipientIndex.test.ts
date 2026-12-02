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
      if (sql.includes("FROM mailbox_addresses")) {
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
    expect(setSetting).toHaveBeenCalledWith("recipient_mailbox_index_v1:acc-1", "1", { skipNotify: true });
    expect(setSetting).toHaveBeenCalledWith("recipient_contact_tokens_v1", "1", { skipNotify: true });
    expect(mockExecute.mock.calls.some((call) =>
      sqlOf(call).includes("contact_name_tokens") && Array.isArray(call[1]) && call[1][0] === "pat",
    )).toBe(true);

    vi.mocked(setSetting).mockClear();
    await searchRecipientSuggestions({ accountId: "acc-1", query: "pa" });
    expect(setSetting).not.toHaveBeenCalled();
  });
});
