import { useEffect, useState } from "react";
import type { McpStatus } from "@/platform";
import { Button } from "@/components/ui/Button";

function buildStdioConfig(cliPath: string, cliArgs?: string[]): string {
  return JSON.stringify(
    {
      mcpServers: {
        suitemail: {
          command: cliPath,
          args: cliArgs && cliArgs.length > 0 ? cliArgs : ["mcp"],
        },
      },
    },
    null,
    2,
  );
}

function buildHttpConfig(url: string, token: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        suitemail: {
          url,
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
      },
    },
    null,
    2,
  );
}

export function McpServerSettings() {
  const mcp = typeof window !== "undefined" ? window.supermail?.mcp : undefined;
  const [status, setStatus] = useState<McpStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [copied, setCopied] = useState<"" | "stdio" | "http" | "token">("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!mcp) return;
    let active = true;
    void mcp
      .getStatus()
      .then((s) => {
        if (active) setStatus(s);
      })
      .catch((e) => {
        if (active) setError(e instanceof Error ? e.message : String(e));
      });
    const off = mcp.onStatusChanged((next) => {
      if (active) setStatus(next);
    });
    return () => {
      active = false;
      off();
    };
  }, [mcp]);

  if (!mcp) return null;

  const copyText = async (kind: "stdio" | "http" | "token", text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(kind);
      setTimeout(() => setCopied((cur) => (cur === kind ? "" : cur)), 2000);
    } catch {
      setError("Could not copy to clipboard.");
    }
  };

  const toggleEnabled = async (next: boolean) => {
    setBusy(true);
    setError("");
    try {
      setStatus(await mcp.setEnabled(next));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const rotateToken = async () => {
    setBusy(true);
    setError("");
    try {
      setStatus(await mcp.rotateToken());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <p className="text-sm text-text-secondary">
        Let external AI agents (Antigravity, Claude Desktop, Claude Code, Cursor)
        search and manage your SuiteMail inbox using the Model Context Protocol.
      </p>
      <label className="flex items-center gap-2 text-sm text-text-primary cursor-pointer">
        <input
          type="checkbox"
          checked={Boolean(status?.enabled)}
          disabled={busy || !status}
          onChange={(e) => void toggleEnabled(e.target.checked)}
        />
        <span>Enable MCP Server</span>
      </label>
      <p className="text-xs text-text-secondary">
        Mutating email actions (sending, moving, labeling, deleting) are marked
        as destructive in MCP so your AI chat client can ask for confirmation in
        chat before running them.
      </p>

      {error || status?.error ? (
        <p role="alert" className="text-xs text-danger">
          {error || status?.error}
        </p>
      ) : null}

      {status?.enabled ? (
        <div className="space-y-3 pt-1">
          <p role="status" className="text-xs font-mono text-text-secondary">
            {status.running && status.url
              ? `Running on ${status.url} (${status.connectedSessions} active ${status.connectedSessions === 1 ? "client" : "clients"})`
              : "Starting MCP server…"}
          </p>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void copyText("stdio", buildStdioConfig(status.cliPath, status.cliArgs))}
            >
              {copied === "stdio" ? "Copied stdio config" : "Copy stdio config"}
            </Button>
            {status.url ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void copyText("http", buildHttpConfig(status.url!, status.token))}
              >
                {copied === "http" ? "Copied HTTP config" : "Copy HTTP config"}
              </Button>
            ) : null}
            <Button variant="secondary" size="sm" onClick={() => setShowToken((v) => !v)}>
              {showToken ? "Hide token" : "Reveal token"}
            </Button>
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => void rotateToken()}>
              Rotate token
            </Button>
          </div>

          {showToken ? (
            <div className="flex items-center gap-2 text-xs font-mono text-text-primary break-all">
              <span>{status.token}</span>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void copyText("token", status.token)}
              >
                {copied === "token" ? "Copied" : "Copy"}
              </Button>
            </div>
          ) : null}

          <details className="text-xs">
            <summary className="cursor-pointer text-text-secondary">
              Stdio client config (Antigravity / Claude / Cursor)
            </summary>
            <pre className="mt-2 p-2 rounded bg-bg-tertiary overflow-x-auto text-text-primary">
              <code>{buildStdioConfig(status.cliPath, status.cliArgs)}</code>
            </pre>
          </details>
        </div>
      ) : null}
    </div>
  );
}
