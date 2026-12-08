import { describe, it, expect, vi, beforeEach } from "vitest";
import { runPiEmailAgent } from "./piEmailAgent";

// Mock executePiEmailTool
vi.mock("./piEmailTools", async () => {
  const actual = await vi.importActual<typeof import("./piEmailTools")>("./piEmailTools");
  return {
    ...actual,
    executePiEmailTool: vi.fn(),
  };
});

import { executePiEmailTool } from "./piEmailTools";

// Mock settings (configured to use OpenAI)
vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn((key: string) => {
    if (key === "ai_provider") return Promise.resolve("openai");
    if (key === "openai_model") return Promise.resolve("gpt-4o-mini");
    return Promise.resolve(null);
  }),
  getSecureSetting: vi.fn(async (key: string) => {
    if (key === "openai_api_key") return "sk-test";
    return null;
  }),
}));

// Mock OpenAI
const mockCreateChatCompletion = vi.fn();
vi.mock("openai", () => {
  return {
    default: class MockOpenAI {
      chat = {
        completions: {
          create: mockCreateChatCompletion,
        },
      };
    },
  };
});

describe("piEmailAgent - Agentic Loop Consent Termination", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("stops agentic loop immediately when consent is refused for send_email", async () => {
    mockCreateChatCompletion.mockResolvedValueOnce({
      choices: [
        {
          message: {
            role: "assistant",
            content: JSON.stringify({
              tool: "send_email",
              parameters: {
                to: ["boss@example.com"],
                subject: "Project Status",
                body: "We are on track.",
              },
            }),
          },
        },
      ],
    });

    vi.mocked(executePiEmailTool).mockResolvedValueOnce({
      text: "Consent was refused by the user for sending email. Action was cancelled.",
      consentRefused: true,
    });

    const onConsentRequest = vi.fn().mockResolvedValue(false);

    const result = await runPiEmailAgent({
      question: "Send an update to boss@example.com",
      accountId: "acc-1",
      onConsentRequest,
      maxSteps: 5,
    });

    expect(result.consentRefused).toBe(true);
    expect(result.answer).toContain("User refused consent for 'send_email'");
    expect(result.toolCallsExecuted).toHaveLength(1);
    expect(result.toolCallsExecuted[0]?.tool).toBe("send_email");
    expect(mockCreateChatCompletion).toHaveBeenCalledTimes(1);
  });

  it("stops agentic loop immediately when consent is refused for delete_emails", async () => {
    mockCreateChatCompletion.mockResolvedValueOnce({
      choices: [
        {
          message: {
            role: "assistant",
            content: JSON.stringify({
              tool: "delete_emails",
              parameters: {
                thread_ids: ["thread-spam-123"],
                permanent: true,
              },
            }),
          },
        },
      ],
    });

    vi.mocked(executePiEmailTool).mockResolvedValueOnce({
      text: "Consent was refused by the user for deleting emails. Action was cancelled.",
      consentRefused: true,
    });

    const result = await runPiEmailAgent({
      question: "Permanently delete spam email thread 123",
      accountId: "acc-1",
    });

    expect(result.consentRefused).toBe(true);
    expect(result.answer).toContain("User refused consent for 'delete_emails'");
    expect(mockCreateChatCompletion).toHaveBeenCalledTimes(1);
  });

  it("stops agentic loop for fenced JSON tool invocation when consent is refused", async () => {
    mockCreateChatCompletion.mockResolvedValueOnce({
      choices: [
        {
          message: {
            role: "assistant",
            content:
              '```json\n{"tool": "relabel_emails", "parameters": {"thread_ids": ["t-1"], "add_labels": ["Archive"]}}\n```',
          },
        },
      ],
    });

    vi.mocked(executePiEmailTool).mockResolvedValueOnce({
      text: "Consent was refused by user.",
      consentRefused: true,
    });

    const result = await runPiEmailAgent({
      question: "Relabel thread 1 to Archive",
      accountId: "acc-1",
    });

    expect(result.consentRefused).toBe(true);
    expect(result.answer).toContain("User refused consent for 'relabel_emails'");
    expect(mockCreateChatCompletion).toHaveBeenCalledTimes(1);
  });

  it("continues the agentic loop when consent is approved", async () => {
    mockCreateChatCompletion.mockResolvedValueOnce({
      choices: [
        {
          message: {
            role: "assistant",
            content: JSON.stringify({
              tool: "send_email",
              parameters: {
                to: ["friend@example.com"],
                subject: "Coffee",
                body: "Want to get coffee?",
              },
            }),
          },
        },
      ],
    });

    vi.mocked(executePiEmailTool).mockResolvedValueOnce({
      text: "Email sent successfully to friend@example.com.",
    });

    mockCreateChatCompletion.mockResolvedValueOnce({
      choices: [
        {
          message: {
            role: "assistant",
            content: "I have sent the email inviting friend@example.com to coffee.",
          },
        },
      ],
    });

    const onConsentRequest = vi.fn().mockResolvedValue(true);

    const result = await runPiEmailAgent({
      question: "Send email to friend@example.com about coffee",
      accountId: "acc-1",
      onConsentRequest,
    });

    expect(result.consentRefused).toBeFalsy();
    expect(result.answer).toBe("I have sent the email inviting friend@example.com to coffee.");
    expect(mockCreateChatCompletion).toHaveBeenCalledTimes(2);
  });
});
