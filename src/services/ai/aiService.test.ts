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
        modelBody: "From: William Baxter\nI'll be free by 10:30.\n\nFrom: Jason\nThanks, William.",
        useModel: true,
        preview: false,
      });
    } finally {
      platform.mockRestore();
    }
  });

  it("merges consecutive follow-ups from the same sender and strips Re: and wrapped quote headers", async () => {
    const platform = vi.spyOn(Capacitor, "getPlatform").mockReturnValue("android");
    try {
      vi.mocked(getMailboxAiBoolean).mockResolvedValue(true);
      vi.mocked(platformInvoke).mockResolvedValue({
        text: "David Collins followed up to ask if Jason wants to hear more.",
        generated: true,
      });
      const followUpThread = [
        {
          subject: "Re: Jason, quick question on webAI",
          from_name: "David Collins",
          from_address: "dcollins@vortexcapcd.com",
          body_text: [
            "Hello Jason ,",
            "",
            "Just wanted to bring my previous email back to the top of your inbox. Would you be open to a brief discussion this week or next?",
            "",
            "On Fri, Nov 13, 2026 2:12:44 PM David Collins",
            "<dcollins@vortexcapcd.com> wrote:",
            "> Good day Jason,",
          ].join("\n"),
        },
        {
          subject: "Re: Jason, quick question on webAI",
          from_name: "David Collins",
          from_address: "dcollins@vortexcapcd.com",
          body_text: [
            "Hi Jason,",
            "",
            "Just wanted to follow up. Want to hear more?",
            "",
            "On Mon, Nov 30, 2026 2:34:36 PM David Collins",
            "<dcollins@vortexcapcd.com> wrote:",
            "> Hello Jason ,",
          ].join("\n"),
        },
      ] as DbMessage[];

      vi.mocked(getMessagesForThread).mockResolvedValue(followUpThread);
      await summarizeInboxThread(
        { accountId: "mailbox", id: "david-thread", subject: "Re: Jason, quick question on webAI", lastMessageAt: 2, messageCount: 2 },
        new AbortController().signal,
      );

      expect(platformInvoke).toHaveBeenLastCalledWith("summarize_mail", {
        subject: "Jason, quick question on webAI",
        body: [
          "Hello Jason ,\n\nJust wanted to bring my previous email back to the top of your inbox. Would you be open to a brief discussion this week or next?",
          "Hi Jason,\n\nJust wanted to follow up. Want to hear more?",
        ].join("\n\n"),
        modelBody: [
          "From: David Collins",
          "Just wanted to bring my previous email back to the top of your inbox. Would you be open to a brief discussion this week or next?",
          "",
          "Just wanted to follow up. Want to hear more?",
        ].join("\n"),
        useModel: true,
        preview: true,
      });
    } finally {
      platform.mockRestore();
    }
  });

  it("strips recipient greetings including bare vocatives before sending to Android model", async () => {
    const platform = vi.spyOn(Capacitor, "getPlatform").mockReturnValue("android");
    try {
      vi.mocked(getMailboxAiBoolean).mockResolvedValue(true);
      vi.mocked(platformInvoke).mockResolvedValue({
        text: "press@rahewitt.com asks how to test for a lost friendship.",
        generated: true,
      });
      const listenerQuestion = [
        {
          subject: "Episode 190 question: how would you test for a lost friendship?",
          from_name: null,
          from_address: "press@rahewitt.com",
          body_text: "Patrick and Jason,\n\nHow would you test for a lost friendship?",
        },
      ] as DbMessage[];

      vi.mocked(getMessagesForThread).mockResolvedValue(listenerQuestion);
      await summarizeInboxThread(
        {
          accountId: "mailbox",
          id: "ep190",
          subject: "Episode 190 question: how would you test for a lost friendship?",
          lastMessageAt: 1,
          messageCount: 1,
        },
        new AbortController().signal,
      );

      expect(platformInvoke).toHaveBeenLastCalledWith("summarize_mail", {
        subject: "Episode 190 question: how would you test for a lost friendship?",
        body: "Patrick and Jason,\n\nHow would you test for a lost friendship?",
        modelBody: "From: press@rahewitt.com\nHow would you test for a lost friendship?",
        useModel: true,
        preview: true,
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
