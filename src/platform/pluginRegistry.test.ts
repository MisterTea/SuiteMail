import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const registerPlugin = vi.hoisted(() => vi.fn((name: string) => ({ plugin: name, status: async () => ({}), runDueScheduledSends: async () => ({ sent: 0, failed: 0 }) })));
vi.mock("@capacitor/core", () => ({ Capacitor: { getPlatform: () => "android" }, registerPlugin }));

beforeEach(() => {
  registerPlugin.mockClear();
  vi.resetModules();
});

describe("registerPluginOnce", () => {
  it("registers a plugin name once and shares the proxy", async () => {
    const { registerPluginOnce } = await import("./pluginRegistry");
    const first = registerPluginOnce("BackgroundMail");
    const second = registerPluginOnce("BackgroundMail");
    expect(second).toBe(first);
    registerPluginOnce("SuiteMail");
    expect(registerPlugin.mock.calls.map(([name]) => name)).toEqual(["BackgroundMail", "SuiteMail"]);
  });

  it("registers BackgroundMail once even though background sync and scheduled send both use it", async () => {
    const sync = await import("@/services/gmail/androidBackgroundSync");
    const send = await import("@/services/snooze/nativeScheduledSend");
    expect(registerPlugin.mock.calls.filter(([name]) => name === "BackgroundMail")).toHaveLength(0);
    await sync.getBackgroundMailStatus();
    await send.runNativeScheduledSends();
    expect(registerPlugin.mock.calls.filter(([name]) => name === "BackgroundMail")).toHaveLength(1);
  });
});

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(entry) && !/\.test\./.test(entry) ? [path] : [];
  });
}

describe("plugin registration sites", () => {
  it("never calls registerPlugin directly outside the shared registry, so no plugin can register twice", () => {
    const root = join(process.cwd(), "src");
    const offenders = sources(root)
      .filter((file) => relative(root, file) !== join("platform", "pluginRegistry.ts"))
      .filter((file) => /\bregisterPlugin\s*[<(]/.test(readFileSync(file, "utf8")))
      .map((file) => relative(root, file));
    expect(offenders).toEqual([]);
  });
});
