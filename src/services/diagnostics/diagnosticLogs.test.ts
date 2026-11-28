import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/platform", () => ({
  platformInvoke: vi.fn(async () => ""),
}));

vi.mock("@/services/db/accounts", () => ({
  getAllAccounts: vi.fn(async () => [
    {
      id: "acc-1",
      email: "alice@proton.me",
      provider: "imap",
      auth_method: "password",
      imap_host: "127.0.0.1",
      last_sync_at: 1795866000,
    },
  ]),
}));

import {
  redactSensitiveText,
  recordDiagnosticLog,
  clearDiagnosticLogs,
  getDiagnosticLogEntries,
  buildDiagnosticLogPackage,
} from "./diagnosticLogs";

describe("diagnosticLogs", () => {
  beforeEach(() => {
    clearDiagnosticLogs();
  });

  it("redacts bearer tokens and passwords", () => {
    const input = 'Authorization: Bearer ya29.secret_token {"password":"my-secret","access_token":"tok123"}';
    const redacted = redactSensitiveText(input);
    expect(redacted).not.toContain("ya29.secret_token");
    expect(redacted).not.toContain("my-secret");
    expect(redacted).not.toContain("tok123");
    expect(redacted).toContain("Bearer [REDACTED]");
    expect(redacted).toContain('"password":"[REDACTED]"');
  });

  it("records logs and packages them with masked account info", async () => {
    recordDiagnosticLog("error", ["Sync failed:", new Error("boom")]);
    expect(getDiagnosticLogEntries()).toHaveLength(1);

    const pkg = await buildDiagnosticLogPackage();
    expect(pkg.filename).toMatch(/^suitemail-logs-\d{8}T\d{6}Z\.txt$/);
    expect(pkg.content).toContain("=== SuiteMail Diagnostic Log Package ===");
    expect(pkg.content).toContain("a***@proton.me");
    expect(pkg.content).not.toContain("alice@proton.me");
    expect(pkg.content).toContain("[ERROR] Sync failed: Error: boom");
  });
});
