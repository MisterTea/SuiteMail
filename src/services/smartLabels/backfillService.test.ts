import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { MIGRATIONS } from "@/services/db/migrations";

const mockSelect = vi.fn();
const { mockGetDb } = vi.hoisted(() => ({
  mockGetDb: vi.fn(),
}));

vi.mock("@/services/db/connection", () => ({
  getDb: mockGetDb,
}));

vi.mock("./smartLabelService", () => ({
  matchSmartLabels: vi.fn(),
}));

vi.mock("@/services/emailActions", () => ({
  addThreadLabel: vi.fn(() => Promise.resolve({ success: true })),
}));

import { matchSmartLabels } from "./smartLabelService";
import { addThreadLabel } from "@/services/emailActions";
import { backfillSmartLabels } from "./backfillService";

describe("backfillSmartLabels", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSelect.mockReset();
    vi.mocked(matchSmartLabels).mockReset();
    mockGetDb.mockResolvedValue({ select: mockSelect, execute: vi.fn() });
  });

  it("loads the latest inbox message and its attachment status from the mailbox schema", async () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(MIGRATIONS[0]!.sql);
      sqlite.exec(`
        INSERT INTO accounts (id, email) VALUES ('acc-1', 'owner@example.com');
        INSERT INTO threads (id, account_id, subject, last_message_at, has_attachments) VALUES
          ('t1', 'acc-1', 'Interview request', 10, 1),
          ('t2', 'acc-1', 'Inline image', 10, 1),
          ('archived', 'acc-1', 'Archived', 12, 0);
        INSERT INTO thread_labels (account_id, thread_id, label_id) VALUES
          ('acc-1', 't1', 'INBOX'), ('acc-1', 't2', 'INBOX'), ('acc-1', 'archived', 'Label_1');
        INSERT INTO messages (id, account_id, thread_id, from_address, date) VALUES
          ('m1', 'acc-1', 't1', 'first@example.com', 10),
          ('m2', 'acc-1', 't1', 'latest@example.com', 10),
          ('m3', 'acc-1', 't2', 'inline@example.com', 10),
          ('m4', 'acc-1', 'archived', 'archived@example.com', 12);
        INSERT INTO attachments (id, account_id, message_id, is_inline) VALUES
          ('file', 'acc-1', 'm2', 0), ('image', 'acc-1', 'm3', 1);
      `);
      mockSelect.mockImplementation(async (sql: string, params: SQLInputValue[]) =>
        sqlite.prepare(sql.replace(/\$\d+/g, "?")).all(...params),
      );
      vi.mocked(matchSmartLabels).mockResolvedValueOnce([
        { threadId: "t1", labelIds: ["interviews"] },
      ]).mockResolvedValueOnce([]);

      await expect(backfillSmartLabels("acc-1", 1)).resolves.toBe(1);

      expect(matchSmartLabels).toHaveBeenCalledTimes(2);
      expect(matchSmartLabels).toHaveBeenNthCalledWith(1, "acc-1", [
        expect.objectContaining({ id: "m2", threadId: "t1", hasAttachments: true }),
      ]);
      expect(matchSmartLabels).toHaveBeenNthCalledWith(2, "acc-1", [
        expect.objectContaining({ id: "m3", threadId: "t2", hasAttachments: false }),
      ]);
      expect(addThreadLabel).toHaveBeenCalledWith("acc-1", "t1", "interviews");
    } finally {
      sqlite.close();
    }
  });

  it("processes inbox threads in batches", async () => {
    const batch1 = Array.from({ length: 50 }, (_, i) => ({
      thread_id: `t${i}`,
      subject: `Subject ${i}`,
      snippet: `Snippet ${i}`,
      from_address: `sender${i}@example.com`,
      from_name: `Sender ${i}`,
      body_text: null,
      body_html: null,
      to_addresses: null,
      has_attachments: 0,
      id: `msg-${i}`,
    }));

    mockSelect
      .mockResolvedValueOnce(batch1)
      .mockResolvedValueOnce([]); // second batch empty

    vi.mocked(matchSmartLabels).mockResolvedValue([
      { threadId: "t0", labelIds: ["label-1"] },
    ]);

    const count = await backfillSmartLabels("acc-1", 50);

    expect(count).toBe(1);
    expect(matchSmartLabels).toHaveBeenCalledTimes(1);
    expect(addThreadLabel).toHaveBeenCalledWith("acc-1", "t0", "label-1");
  });

  it("returns 0 when no threads in inbox", async () => {
    mockSelect.mockResolvedValueOnce([]);

    const count = await backfillSmartLabels("acc-1");

    expect(count).toBe(0);
    expect(matchSmartLabels).not.toHaveBeenCalled();
  });

  it("counts total labels applied across batches", async () => {
    const batch1 = [
      { thread_id: "t1", subject: "A", snippet: "a", from_address: "a@b.com", from_name: null, body_text: null, body_html: null, to_addresses: null, has_attachments: 0, id: "m1" },
      { thread_id: "t2", subject: "B", snippet: "b", from_address: "b@b.com", from_name: null, body_text: null, body_html: null, to_addresses: null, has_attachments: 0, id: "m2" },
    ];

    mockSelect
      .mockResolvedValueOnce(batch1)
      .mockResolvedValueOnce([]); // terminates because batch1.length < batchSize

    vi.mocked(matchSmartLabels).mockResolvedValue([
      { threadId: "t1", labelIds: ["label-a", "label-b"] },
      { threadId: "t2", labelIds: ["label-c"] },
    ]);

    const count = await backfillSmartLabels("acc-1", 50);

    expect(count).toBe(3);
  });

  it("stops when batch returns fewer than batchSize rows", async () => {
    const smallBatch = [
      { thread_id: "t1", subject: "A", snippet: "a", from_address: "a@b.com", from_name: null, body_text: null, body_html: null, to_addresses: null, has_attachments: 0, id: "m1" },
    ];

    mockSelect.mockResolvedValueOnce(smallBatch);
    vi.mocked(matchSmartLabels).mockResolvedValue([]);

    await backfillSmartLabels("acc-1", 50);

    // Should only call select once (batch was < 50)
    expect(mockSelect).toHaveBeenCalledTimes(1);
  });
});
