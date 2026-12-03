import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/services/db/smartLabelRules", () => ({
  getEnabledSmartLabelRules: vi.fn(),
}));

vi.mock("@/services/filters/filterEngine", () => ({
  messageMatchesFilter: vi.fn(),
}));

vi.mock("@/services/ai/aiService", () => ({
  classifyMessageBySmartLabel: vi.fn(),
}));

import { getEnabledSmartLabelRules } from "@/services/db/smartLabelRules";
import { messageMatchesFilter } from "@/services/filters/filterEngine";
import { classifyMessageBySmartLabel } from "@/services/ai/aiService";
import { matchSmartLabels } from "./smartLabelService";
import { saveSmartLabelResponses } from "./smartLabelMetadata";

vi.mock("./smartLabelMetadata", () => ({ saveSmartLabelResponses: vi.fn() }));
vi.mock("@/services/imap/metadataSidecarSync", () => ({ syncPendingSmartLabelMetadata: vi.fn() }));
import type { ParsedMessage } from "@/services/gmail/messageParser";

function makeMessage(overrides: Partial<ParsedMessage> = {}): ParsedMessage {
  return {
    id: "msg-1",
    threadId: "t1",
    fromAddress: "sender@example.com",
    fromName: "Sender",
    toAddresses: "me@example.com",
    ccAddresses: null,
    bccAddresses: null,
    replyTo: null,
    subject: "Test Subject",
    snippet: "Test snippet",
    date: Date.now(),
    isRead: false,
    isStarred: false,
    bodyHtml: null,
    bodyText: "Test body",
    rawSize: 100,
    internalDate: Date.now(),
    labelIds: ["INBOX"],
    hasAttachments: false,
    attachments: [],
    listUnsubscribe: null,
    listUnsubscribePost: null,
    authResults: null,
    ...overrides,
  };
}

const interviewRule = {
  id: "r1",
  account_id: "acc-1",
  label_id: "label-interviews",
  ai_description: "Interview requests",
  criteria_json: null,
  is_enabled: 1,
  sort_order: 0,
  created_at: 100,
};

const orderRule = {
  ...interviewRule,
  id: "r2",
  label_id: "label-orders",
  ai_description: "Order confirmations",
};

describe("matchSmartLabels", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("returns no matches or evaluations when no rules exist", async () => {
    vi.mocked(getEnabledSmartLabelRules).mockResolvedValue([]);
    await expect(matchSmartLabels("acc-1", [makeMessage()])).resolves.toEqual([]);
    expect(classifyMessageBySmartLabel).not.toHaveBeenCalled();
    expect(saveSmartLabelResponses).not.toHaveBeenCalled();
  });

  it("checks each rule for each message, stores every full response, and applies only affirmative AI matches", async () => {
    const messages = [makeMessage(), makeMessage({ id: "msg-2", subject: "Order" })];
    vi.mocked(getEnabledSmartLabelRules).mockResolvedValue([interviewRule, orderRule]);
    vi.mocked(classifyMessageBySmartLabel)
      .mockResolvedValueOnce({ matches: true, response: "Yes\nThe sender requests an interview." })
      .mockResolvedValueOnce({ matches: false, response: "No\nThere is no purchase." })
      .mockResolvedValueOnce({ matches: null, response: "Unknown." })
      .mockResolvedValueOnce({ matches: true, response: "Yes\nThe subject says order." });

    const result = await matchSmartLabels("acc-1", [...messages, messages[0]!]);

    expect(result).toEqual([{ threadId: "t1", labelIds: ["label-interviews", "label-orders"] }]);
    expect(classifyMessageBySmartLabel).toHaveBeenCalledTimes(4);
    expect(classifyMessageBySmartLabel).toHaveBeenNthCalledWith(
      3, { fromAddress: "sender@example.com", subject: "Order", snippet: "Test snippet" }, "Interview requests",
    );
    expect(saveSmartLabelResponses).toHaveBeenNthCalledWith(1, "acc-1", "t1", "msg-1", [
      expect.objectContaining({ ruleId: "r1", matches: true, response: "Yes\nThe sender requests an interview." }),
      expect.objectContaining({ ruleId: "r2", matches: false, response: "No\nThere is no purchase." }),
    ]);
    expect(saveSmartLabelResponses).toHaveBeenNthCalledWith(2, "acc-1", "t1", "msg-2", [
      expect.objectContaining({ ruleId: "r1", matches: null, response: "Unknown." }),
      expect.objectContaining({ ruleId: "r2", matches: true, response: "Yes\nThe subject says order." }),
    ]);
  });

  it("keeps a criteria match and evaluates the other rules when a model call fails", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      vi.mocked(getEnabledSmartLabelRules).mockResolvedValue([
        { ...interviewRule, criteria_json: JSON.stringify({ from: "recruiter" }) },
        orderRule,
      ]);
      vi.mocked(messageMatchesFilter).mockReturnValue(true);
      vi.mocked(classifyMessageBySmartLabel)
        .mockRejectedValueOnce(new Error("AI error"))
        .mockResolvedValueOnce({ matches: false, response: "No\nNo order is mentioned." });

      await expect(matchSmartLabels("acc-1", [makeMessage()])).resolves.toEqual([
        { threadId: "t1", labelIds: ["label-interviews"] },
      ]);
      expect(classifyMessageBySmartLabel).toHaveBeenCalledTimes(2);
      expect(saveSmartLabelResponses).toHaveBeenCalledWith("acc-1", "t1", "msg-1", [
        expect.objectContaining({ ruleId: "r2", matches: false }),
      ]);
    } finally {
      consoleError.mockRestore();
    }
  });
});
