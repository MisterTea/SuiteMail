import { describe, expect, it, vi } from "vitest";
import { formatLogEntry, installConsoleForwarding, logCategory, redactLogText } from "./iosLog";

describe("iOS log forwarding", () => {
  it("redacts tokens, auth headers, secrets and message bodies", () => {
    const text = redactLogText(
      'Authorization: Bearer ya29.a0AfH6SMBx-secret {"access_token":"ya29.abc","refresh_token":"1//0gLongRefreshTokenValue1234567","client_secret":"GOCSPX-abc123"} ' +
      '{"bodyHtml":"<p>private mail</p>","bodyText":"private \\"quoted\\" mail","subject":"kept"}',
    );
    expect(text).not.toMatch(/ya29|1\/\/0g|GOCSPX|private/);
    expect(text).toContain("Authorization: [redacted]");
    expect(redactLogText("token Bearer abc.def")).toBe("token Bearer [redacted]");
    expect(text).toContain('"subject":"kept"');
  });

  it("truncates long messages", () => {
    expect(redactLogText("x".repeat(5000)).length).toBeLessThan(2100);
  });

  it("categorizes by module prefix and keywords", () => {
    expect(logCategory("[syncManager] Sync failed for account a")).toBe("sync");
    expect(logCategory("[quota] Gmail rate limited")).toBe("quota");
    expect(logCategory("[gmail] Batch of 25 calls")).toBe("gmail");
    expect(logCategory("Failed to show notification")).toBe("notifications");
    expect(logCategory("something else")).toBe("app");
    expect(formatLogEntry("error", ["[sync] x", new Error("boom")]).message).toContain("Error: boom");
  });

  it("batches console output to the native sink", async () => {
    vi.useFakeTimers();
    const send = vi.fn().mockResolvedValue(undefined);
    const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
    const restore = installConsoleForwarding(send);
    console.warn("[gmail] one");
    console.warn("[sync] two");
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(send).toHaveBeenCalledWith([
      { level: "warn", category: "gmail", message: "[gmail] one" },
      { level: "warn", category: "sync", message: "[sync] two" },
    ]);
    restore();
    quiet.mockRestore();
    vi.useRealTimers();
  });

  it("ignores synchronous failures from the native log sink", async () => {
    vi.useFakeTimers();
    const send = vi.fn(() => { throw new Error("Native logger unavailable"); });
    const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
    const restore = installConsoleForwarding(send);
    try {
      console.warn("queued log");
      await vi.advanceTimersByTimeAsync(300);
      expect(send).toHaveBeenCalledOnce();
    } finally {
      restore();
      quiet.mockRestore();
      vi.useRealTimers();
    }
  });
});
