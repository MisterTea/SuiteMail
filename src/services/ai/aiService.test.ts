import { describe, it, expect, beforeEach, vi } from "vitest";

const mockComplete = vi.fn();

vi.mock("./providerManager", () => ({
  getActiveProvider: vi.fn(() => ({
    complete: mockComplete,
    testConnection: vi.fn(() => Promise.resolve(true)),
  })),
}));

vi.mock("@/services/db/aiCache", () => ({
  getAiCache: vi.fn(() => Promise.resolve(null)),
  setAiCache: vi.fn(),
}));

vi.mock("@/platform", () => ({ platformInvoke: vi.fn() }));
vi.mock("@/services/db/messages", () => ({ getMessagesForThread: vi.fn() }));
vi.mock("./mailboxAiSettings", () => ({ getMailboxAiBoolean: vi.fn() }));

import { Capacitor } from "@capacitor/core";
import { platformInvoke } from "@/platform";
import { getMessagesForThread, type DbMessage } from "@/services/db/messages";
import type { GmailMessage } from "@/services/gmail/client";
import { parseGmailMessage } from "@/services/gmail/messageParser";
import { getMailboxAiBoolean } from "./mailboxAiSettings";
import { classifyMessageBySmartLabel, summarizeInboxThread, summarizeThread } from "./aiService";

describe("Android email summaries", () => {
  const thread = { accountId: "mailbox", id: "thread", subject: "Science fair", lastMessageAt: 1, messageCount: 1 };
  const body = "The science fair starts Friday at 6 p.m.";
  const messages = [{ subject: thread.subject, from_name: "School Office", body_text: `${body}\n--\nSchool Office` }] as DbMessage[];

  it("uses the built-in summarizer for inbox and full thread summaries, independent of the AI provider", async () => {
    const platform = vi.spyOn(Capacitor, "getPlatform").mockReturnValue("android");
    try {
      mockComplete.mockClear();
      vi.mocked(getMessagesForThread).mockResolvedValue(messages);
      vi.mocked(platformInvoke).mockResolvedValue({ text: body, generated: true });

      vi.mocked(getMailboxAiBoolean).mockResolvedValue(true);
      expect(await summarizeInboxThread(thread, new AbortController().signal)).toBe(body);
      expect(platformInvoke).toHaveBeenLastCalledWith("summarize_mail", {
        subject: thread.subject, body, modelBody: `From: School Office\n${body}`, useModel: true, preview: true,
      });

      vi.mocked(getMailboxAiBoolean).mockResolvedValue(false);
      vi.mocked(platformInvoke).mockResolvedValue({ text: body, generated: false });
      expect(await summarizeThread(thread.id, thread.accountId, messages)).toBe(body);
      expect(platformInvoke).toHaveBeenLastCalledWith("summarize_mail", {
        subject: thread.subject, body, useModel: false, preview: false,
      });
      expect(mockComplete).not.toHaveBeenCalled();
    } finally {
      platform.mockRestore();
    }
  });
  it("sends decoded authored text with its sender even when the message only has a Gmail snippet", async () => {
    const platform = vi.spyOn(Capacitor, "getPlatform").mockReturnValue("android");
    try {
      vi.mocked(getMailboxAiBoolean).mockResolvedValue(true);
      vi.mocked(platformInvoke).mockResolvedValue({ text: "William is free at 10:30.", generated: true });
      const conversation = [
        { fromName: "William Baxter", snippet: "Hey Jason, I&#39;ll be free by 10:30." },
        { fromName: "Jason", snippet: "Thanks, William." },
      ].map(({ fromName, snippet }) => ({
        subject: "Visit the lab?",
        from_name: fromName,
        snippet: parseGmailMessage({ snippet, internalDate: "0" } as GmailMessage).snippet,
      })) as DbMessage[];

      await summarizeThread(thread.id, thread.accountId, conversation);

      expect(platformInvoke).toHaveBeenLastCalledWith("summarize_mail", {
        subject: "Visit the lab?",
        body: "Hey Jason, I'll be free by 10:30.\n\nThanks, William.",
        modelBody: "From: William Baxter\nHey Jason, I'll be free by 10:30.\n\nFrom: Jason\nThanks, William.",
        useModel: true,
        preview: false,
      });
    } finally {
      platform.mockRestore();
    }
  });
});

describe("classifyMessageBySmartLabel", () => {
  const email = {
    fromAddress: "recruiter@example.com",
    subject: "Panel interview",
    snippet: "Could you send us your availability?",
  };

  it.each([
    ["Yes\nThe recruiter asks for panel interview availability.", true],
    ["  NO: It is a shipping confirmation.\r\nTracking is included.", false],
    ["The answer is yes.", null],
    ["Yes/no", null],
    ["Yesterday was the interview.", null],
    ["", null],
  ])("reads only the leading decision and preserves the full response %j", async (response, matches) => {
    mockComplete.mockResolvedValueOnce(response);
    await expect(classifyMessageBySmartLabel(email, "Interview requests")).resolves.toEqual({ response, matches });
  });

  it("sends only one email and rule per call", async () => {
    mockComplete.mockClear();
    mockComplete.mockResolvedValueOnce("Yes\nIt asks to schedule an interview.");
    await classifyMessageBySmartLabel(email, "Interview requests");
    expect(mockComplete).toHaveBeenCalledExactlyOnceWith({
      systemPrompt: expect.stringContaining("Yes or No"),
      userContent: JSON.stringify({ description: "Interview requests", email }),
    });
  });
});
