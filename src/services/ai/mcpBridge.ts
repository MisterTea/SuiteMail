import type { McpRendererRequest, PlatformMcpBridge } from "@/platform";
import { whenAppReady } from "@/services/appReady";
import { useAccountStore } from "@/stores/accountStore";
import { useUIStore } from "@/stores/uiStore";
import { executePiEmailTool, isMutableTool, PI_EMAIL_TOOLS } from "./piEmailTools";

export interface SuiteMailMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
  };
}

export interface SuiteMailMcpCallResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

const META_TOOLS: SuiteMailMcpTool[] = [
  {
    name: "get_mail_state",
    description:
      "Return the active SuiteMail account, configured accounts list, and current mailbox view. Call this first to inspect available accounts.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
];

function normalizeInputSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object") {
    return { type: "object", properties: {} };
  }
  const cloned = JSON.parse(JSON.stringify(schema)) as Record<string, unknown>;
  if (cloned.type !== "object") cloned.type = "object";
  if (!cloned.properties || typeof cloned.properties !== "object") {
    cloned.properties = {};
  }
  return cloned;
}

export function listSuiteMailMcpTools(): SuiteMailMcpTool[] {
  const tools: SuiteMailMcpTool[] = [...META_TOOLS];
  for (const spec of PI_EMAIL_TOOLS) {
    if (spec.type !== "function") continue;
    const fn = spec.function;
    const mutable = isMutableTool(fn.name);
    tools.push({
      name: fn.name,
      description: fn.description ?? fn.name,
      inputSchema: normalizeInputSchema(fn.parameters),
      annotations: {
        readOnlyHint: !mutable,
        destructiveHint: mutable,
      },
    });
  }
  return tools;
}

export function formatMailState(): string {
  const accountState = useAccountStore.getState();
  const uiState = useUIStore.getState();
  const active =
    accountState.accounts.find((a) => a.id === accountState.activeAccountId) ??
    accountState.accounts[0];
  const lines: string[] = [];
  if (active) {
    lines.push(`Active account: ${active.email} (id: ${active.id}, provider: ${active.provider})`);
  } else {
    lines.push("No email accounts configured yet.");
  }
  if (accountState.accounts.length > 0) {
    lines.push(
      "Configured accounts:\n" +
        accountState.accounts
          .map((a) => `- ${a.id === active?.id ? "[active] " : ""}${a.email} (id: ${a.id})`)
          .join("\n"),
    );
  }
  lines.push(`Inbox view: ${uiState.inboxViewMode}, status: ${uiState.isOnline ? "online" : "offline"}`);
  return lines.join("\n\n");
}

function resolveAccountId(args: Record<string, unknown>): string | undefined {
  const state = useAccountStore.getState();
  const requested = typeof args.account_id === "string" ? args.account_id.trim() : "";
  if (requested) {
    const match = state.accounts.find(
      (a) => a.id === requested || a.email.toLowerCase() === requested.toLowerCase(),
    );
    if (match) return match.id;
  }
  return state.activeAccountId ?? state.accounts[0]?.id;
}

export async function callSuiteMailMcpTool(
  name: string,
  args: Record<string, unknown>,
): Promise<SuiteMailMcpCallResult> {
  try {
    if (name === "get_mail_state") {
      return { content: [{ type: "text", text: formatMailState() }] };
    }
    const accountId = resolveAccountId(args);
    if (!accountId) {
      return {
        content: [{ type: "text", text: "No SuiteMail account is configured." }],
        isError: true,
      };
    }
    // External MCP clients handle destructive confirmations in chat via
    // tool annotations (destructiveHint: true), so skip the in-app popover.
    const result = await executePiEmailTool(name, args, accountId, {
      onConsentRequest: async () => true,
    });
    return {
      content: [{ type: "text", text: result.text }],
      ...(result.consentRefused ? { isError: true } : {}),
    };
  } catch (err) {
    return {
      content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      isError: true,
    };
  }
}

async function handleRequest(
  request: McpRendererRequest,
  mcp: PlatformMcpBridge,
): Promise<void> {
  try {
    if (request.method === "list_tools") {
      mcp.sendResponse({ id: request.id, ok: true, result: listSuiteMailMcpTools() });
      return;
    }
    if (request.method === "read_state") {
      await whenAppReady();
      mcp.sendResponse({ id: request.id, ok: true, result: formatMailState() });
      return;
    }
    if (request.method === "call_tool") {
      await whenAppReady();
      const name = typeof request.params?.name === "string" ? request.params.name : "";
      const rawArgs = request.params?.arguments;
      const args =
        rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {};
      const result = await callSuiteMailMcpTool(name, args);
      mcp.sendResponse({ id: request.id, ok: true, result });
      return;
    }
    mcp.sendResponse({
      id: request.id,
      ok: false,
      error: `Unsupported MCP renderer method: ${String(request.method)}`,
    });
  } catch (err) {
    mcp.sendResponse({
      id: request.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export function initSuiteMailMcpBridge(): () => void {
  const mcp = typeof window !== "undefined" ? window.supermail?.mcp : undefined;
  if (!mcp) return () => {};
  const unsubscribe = mcp.onRequest((request) => {
    void handleRequest(request, mcp);
  });
  mcp.notifyReady?.();
  return unsubscribe;
}
