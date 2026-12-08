import { describe, it, expect, vi, beforeEach } from "vitest";
import { runPiEmailAgent } from "@/services/ai/piEmailAgent";
import { clearProviderClients } from "@/services/ai/providerManager";
import { setSetting } from "@/services/db/settings";

// Track API calls to configured AI provider endpoint
const providerCalls: { url: string; body: unknown }[] = [];

// Ollama provider reaches the local server through platformFetch
vi.mock("@/platform", async () => {
  const actual = await vi.importActual<typeof import("@/platform")>("@/platform");
  return {
    ...actual,
    platformFetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body ? JSON.parse(init.body as string) : null;
      providerCalls.push({ url, body });

      const turn = providerCalls.length;

      // Turn 1: User asks question -> model calls search_emails via Pi harness
      if (turn === 1) {
        return new Response(
          JSON.stringify({
            id: "chatcmpl-pi-agent-1",
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model: body?.model || "llama3.2",
            choices: [
              {
                index: 0,
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: JSON.stringify({
                    tool: "search_emails",
                    parameters: { query: "flight San Francisco" },
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      // Turn 2: Tool result returned -> model calls get_thread to get full confirmation details
      if (turn === 2) {
        return new Response(
          JSON.stringify({
            id: "chatcmpl-pi-agent-2",
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model: body?.model || "llama3.2",
            choices: [
              {
                index: 0,
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: JSON.stringify({
                    tool: "get_thread",
                    parameters: { thread_id: "thread-flight-sf-2026" },
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      // Turn 3: Full thread returned -> model synthesizes final answer
      return new Response(
        JSON.stringify({
          id: "chatcmpl-pi-agent-3",
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: body?.model || "llama3.2",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: {
                role: "assistant",
                content:
                  "Your flight to San Francisco is scheduled for March 25, 2026 at 09:15 AM (Flight UA-402, Confirmation #SF-9042). The confirmation email was sent by United Airlines (reservations@united.com).",
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }),
  };
});

// Mock Database with memory tables for system test
const dbMemory = {
  settings: new Map<string, string>(),
  threads: new Map<string, Record<string, unknown>>(),
  messages: new Map<string, Record<string, unknown>>(),
};

vi.mock("@/services/db/connection", () => ({
  getDb: vi.fn(() =>
    Promise.resolve({
      execute: vi.fn(async (sql: string, params: unknown[]) => {
        if (sql.includes("INSERT INTO settings")) {
          dbMemory.settings.set(params[0] as string, params[1] as string);
        }
        return { rowsAffected: 1 };
      }),
      select: vi.fn(async (sql: string, params: unknown[]) => {
        if (sql.includes("SELECT value FROM settings WHERE key")) {
          const val = dbMemory.settings.get(params[0] as string);
          return val !== undefined ? [{ value: val }] : [];
        }

        if (sql.includes("WHERE account_id = $1 AND thread_id = $2")) {
          return Array.from(dbMemory.messages.values()).filter(
            (m) => m.account_id === params[0] && m.thread_id === params[1],
          );
        }

        if (sql.includes("FROM messages") || sql.includes("FROM messages_fts")) {
          const msgs = Array.from(dbMemory.messages.values());
          return msgs.map((m) => ({
            message_id: m.id,
            account_id: m.account_id,
            thread_id: m.thread_id,
            subject: m.subject,
            from_name: m.from_name,
            from_address: m.from_address,
            snippet: m.snippet,
            date: m.date,
            rank: -1,
          }));
        }

        return [];
      }),
    }),
  ),
}));

describe("System Test: Pi Harness with Active AI Provider and SQLite Tool Calling", () => {
  const accountId = "user-system-account";

  beforeEach(async () => {
    clearProviderClients();
    providerCalls.length = 0;
    dbMemory.settings.clear();
    dbMemory.threads.clear();
    dbMemory.messages.clear();

    // 1. Configure SuperMail to use Ollama provider
    await setSetting("ai_provider", "ollama");
    await setSetting("ollama_server_url", "http://localhost:11434");
    await setSetting("ollama_model", "llama3.2");

    // 2. Populate SQLite database with sample flight booking emails
    dbMemory.threads.set("thread-flight-sf-2026", {
      id: "thread-flight-sf-2026",
      account_id: accountId,
      subject: "United Airlines Flight Confirmation - San Francisco (SFO)",
      snippet: "Your flight UA-402 to San Francisco is confirmed for March 25, 2026.",
      last_message_at: 1774426500000,
    });

    dbMemory.messages.set("msg-flight-sf-001", {
      id: "msg-flight-sf-001",
      account_id: accountId,
      thread_id: "thread-flight-sf-2026",
      from_name: "United Airlines",
      from_address: "reservations@united.com",
      to_addresses: "user@example.com",
      subject: "United Airlines Flight Confirmation - San Francisco (SFO)",
      snippet: "Your flight UA-402 to San Francisco is confirmed for March 25, 2026.",
      date: 1774426500000,
      is_read: 1,
      is_starred: 1,
      body_text:
        "Dear Customer,\n\nYour flight UA-402 from Chicago (ORD) to San Francisco (SFO) is confirmed for March 25, 2026 at 09:15 AM.\nBooking Reference: #SF-9042.\nSeat: 14A.\n\nThank you for flying with United.",
      body_html: "<p>Dear Customer, your flight UA-402...</p>",
    });
  });

  it("answers natural language email questions using Pi harness with the configured provider and local SQLite tools", async () => {
    const question = "When is my flight to San Francisco and who sent the confirmation?";

    const result = await runPiEmailAgent({ question, accountId });

    expect(result.answer).toContain("March 25, 2026");
    expect(result.answer).toContain("United Airlines");
    expect(result.answer).toContain("UA-402");
    expect(result.answer).toContain("#SF-9042");

    expect(result.sourceMessages).toHaveLength(1);
    expect(result.sourceMessages[0]?.message_id).toBe("msg-flight-sf-001");
    expect(result.sourceMessages[0]?.from_address).toBe("reservations@united.com");

    expect(providerCalls.length).toBe(3);

    const firstCall = providerCalls[0];
    expect(firstCall?.url).toContain("http://localhost:11434/v1/chat/completions");
    expect((firstCall?.body as { model?: string })?.model).toBe("llama3.2");

    const secondCall = providerCalls[1];
    expect(JSON.stringify(secondCall?.body)).toContain("msg-flight-sf-001");

    const thirdCall = providerCalls[2];
    expect(JSON.stringify(thirdCall?.body)).toContain("#SF-9042");
    expect(JSON.stringify(thirdCall?.body)).toContain("Booking Reference");
  });
});
