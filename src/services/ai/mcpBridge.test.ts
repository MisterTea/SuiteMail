import { afterEach, describe, expect, it, vi } from "vitest";
import type { McpRendererRequest, McpRendererResponse } from "@/platform";
import { markAppReady } from "@/services/appReady";
import { useAccountStore } from "@/stores/accountStore";
import * as piEmailTools from "./piEmailTools";
import {
  callSuiteMailMcpTool,
  initSuiteMailMcpBridge,
  listSuiteMailMcpTools,
} from "./mcpBridge";

describe("SuiteMail renderer MCP bridge", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useAccountStore.setState({ accounts: [], activeAccountId: null });
  });

  it("exposes get_mail_state and all PI_EMAIL_TOOLS with readOnly/destructive annotations", () => {
    const tools = listSuiteMailMcpTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain("get_mail_state");
    expect(names).toContain("search_emails");
    expect(names).toContain("send_email");
    expect(names).toContain("delete_emails");

    const search = tools.find((t) => t.name === "search_emails")!;
    expect(search.annotations.readOnlyHint).toBe(true);
    expect(search.annotations.destructiveHint).toBe(false);

    const send = tools.find((t) => t.name === "send_email")!;
    expect(send.annotations.readOnlyHint).toBe(false);
    expect(send.annotations.destructiveHint).toBe(true);
  });

  it("delegates mutating email confirmation to the MCP chat client without in-app consent popups", async () => {
    useAccountStore.setState({
      accounts: [
        {
          id: "acc-1",
          email: "alice@example.com",
          displayName: "Alice",
          provider: "gmail",
          isActive: true,
        } as never,
      ],
      activeAccountId: "acc-1",
    });

    const execSpy = vi
      .spyOn(piEmailTools, "executePiEmailTool")
      .mockImplementation(async (_name, _args, _accountId, options) => {
        const ok = await options?.onConsentRequest?.({
          id: "c-1",
          type: "send_email",
          tool: "send_email",
          title: "Confirm Sending Email",
          description: "Send email",
          args: {},
        });
        return { text: ok ? "Email sent" : "Refused", consentRefused: !ok };
      });

    const result = await callSuiteMailMcpTool("send_email", {
      to: "bob@example.com",
      subject: "Hi",
      body: "Hello",
    });

    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toBe("Email sent");
  });

  it("returns an error when no SuiteMail account is configured", async () => {
    const result = await callSuiteMailMcpTool("search_emails", { query: "test" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/No SuiteMail account/i);
  });

  it("notifies main process when the MCP bridge is ready and responds to requests", async () => {
    let listener: ((req: McpRendererRequest) => void) | null = null;
    const responses: McpRendererResponse[] = [];
    const notifyReady = vi.fn();

    const prevSupermail = window.supermail;
    window.supermail = {
      mcp: {
        getStatus: vi.fn(),
        setEnabled: vi.fn(),
        rotateToken: vi.fn(),
        notifyReady,
        notifyToolsChanged: vi.fn(),
        onRequest: (cb) => {
          listener = cb;
          return () => {
            listener = null;
          };
        },
        sendResponse: (res) => responses.push(res),
        onStatusChanged: () => () => {},
      },
    };

    try {
      const cleanup = initSuiteMailMcpBridge();
      expect(notifyReady).toHaveBeenCalledTimes(1);
      expect(listener).not.toBeNull();

      listener!({ id: "req-1", method: "list_tools" });
      await vi.waitFor(() => expect(responses).toHaveLength(1));
      expect(responses[0]).toMatchObject({ id: "req-1", ok: true });

      markAppReady();
      listener!({ id: "req-2", method: "read_state" });
      await vi.waitFor(() => expect(responses).toHaveLength(2));
      expect(responses[1]).toMatchObject({ id: "req-2", ok: true });

      cleanup();
    } finally {
      window.supermail = prevSupermail;
    }
  });
});
