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
import { classifyThreadsBySmartLabels, summarizeInboxThread, summarizeThread } from "./aiService";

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

describe("classifyThreadsBySmartLabels", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const threads = [
    { id: "t1", subject: "Software Engineer Position", snippet: "We're hiring...", fromAddress: "recruiter@company.com" },
    { id: "t2", subject: "Your order shipped", snippet: "Package tracking...", fromAddress: "orders@shop.com" },
    { id: "t3", subject: "Team standup notes", snippet: "Meeting recap...", fromAddress: "pm@work.com" },
  ];

  const labelRules = [
    { labelId: "label-jobs", description: "Job applications and career opportunities" },
    { labelId: "label-orders", description: "Shopping orders and delivery updates" },
  ];

  it("parses valid AI response into assignments map", async () => {
    mockComplete.mockResolvedValueOnce("t1:label-jobs\nt2:label-orders");

    const result = await classifyThreadsBySmartLabels(threads, labelRules);

    expect(result.get("t1")).toEqual(["label-jobs"]);
    expect(result.get("t2")).toEqual(["label-orders"]);
    expect(result.has("t3")).toBe(false);
  });

  it("supports multi-label assignments", async () => {
    mockComplete.mockResolvedValueOnce("t1:label-jobs,label-orders");

    const result = await classifyThreadsBySmartLabels(threads, labelRules);

    expect(result.get("t1")).toEqual(["label-jobs", "label-orders"]);
  });

  it("ignores invalid thread IDs", async () => {
    mockComplete.mockResolvedValueOnce("invalid-id:label-jobs\nt1:label-jobs");

    const result = await classifyThreadsBySmartLabels(threads, labelRules);

    expect(result.size).toBe(1);
    expect(result.has("invalid-id")).toBe(false);
    expect(result.get("t1")).toEqual(["label-jobs"]);
  });

  it("ignores invalid label IDs", async () => {
    mockComplete.mockResolvedValueOnce("t1:label-jobs,fake-label");

    const result = await classifyThreadsBySmartLabels(threads, labelRules);

    expect(result.get("t1")).toEqual(["label-jobs"]);
  });

  it("skips threads where all labels are invalid", async () => {
    mockComplete.mockResolvedValueOnce("t1:fake-label");

    const result = await classifyThreadsBySmartLabels(threads, labelRules);

    expect(result.size).toBe(0);
  });

  it("handles empty AI response", async () => {
    mockComplete.mockResolvedValueOnce("");

    const result = await classifyThreadsBySmartLabels(threads, labelRules);

    expect(result.size).toBe(0);
  });

  it("handles blank lines and whitespace in response", async () => {
    mockComplete.mockResolvedValueOnce("\n  t1:label-jobs  \n\n  t2:label-orders\n");

    const result = await classifyThreadsBySmartLabels(threads, labelRules);

    expect(result.size).toBe(2);
    expect(result.get("t1")).toEqual(["label-jobs"]);
    expect(result.get("t2")).toEqual(["label-orders"]);
  });

  it("passes label definitions and thread data to AI", async () => {
    mockComplete.mockResolvedValueOnce("");

    await classifyThreadsBySmartLabels(threads, labelRules);

    expect(mockComplete).toHaveBeenCalledTimes(1);
    const callArgs = mockComplete.mock.calls[0]![0] as { userContent: string };
    expect(callArgs.userContent).toContain("label-jobs");
    expect(callArgs.userContent).toContain("Job applications");
    expect(callArgs.userContent).toContain("t1");
    expect(callArgs.userContent).toContain("recruiter@company.com");
  });
});
