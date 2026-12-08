import { describe, it, expect, vi, beforeEach } from "vitest";
import { askMyInbox } from "./askInbox";

vi.mock("@/services/db/search", () => ({
  searchMessages: vi.fn(),
}));

vi.mock("./aiService", () => ({
  askInbox: vi.fn(),
}));

vi.mock("./embeddingService", () => ({
  searchSimilarMessages: vi.fn(async () => []),
}));

import { searchMessages } from "@/services/db/search";
import { askInbox as callAskInbox } from "./aiService";

describe("askMyInbox", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("searches inbox messages and synthesizes an answer via callAskInbox", async () => {
    vi.mocked(searchMessages).mockResolvedValueOnce([
      {
        message_id: "m-99",
        account_id: "acc-1",
        thread_id: "t-99",
        subject: "Invoice #1042",
        from_name: "Billing",
        from_address: "billing@acme.com",
        snippet: "Invoice attached for payment.",
        date: 1773500000000,
        rank: 0,
      },
    ]);
    vi.mocked(callAskInbox).mockResolvedValueOnce("Your invoice #1042 was sent on March 14.");

    const result = await askMyInbox("Where is my invoice?", "acc-1");

    expect(searchMessages).toHaveBeenCalledWith("invoice", "acc-1", 15);
    expect(result.answer).toBe("Your invoice #1042 was sent on March 14.");
    expect(result.sourceMessages).toHaveLength(1);
  });

  it("returns a helpful message when no relevant emails are found", async () => {
    vi.mocked(searchMessages).mockResolvedValueOnce([]);

    const result = await askMyInbox("Where is my dental insurance?", "acc-1");

    expect(result.answer).toContain("couldn't find any relevant emails");
    expect(result.sourceMessages).toHaveLength(0);
    expect(callAskInbox).not.toHaveBeenCalled();
  });
});
