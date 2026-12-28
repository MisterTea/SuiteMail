import { afterEach, describe, expect, it, vi } from "vitest";
import { useAccountStore } from "@/stores/accountStore";
import * as piEmailTools from "./piEmailTools";
import { callSuiteMailMcpTool, listSuiteMailMcpTools } from "./mcpBridge";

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
});
