import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gmailPushEnabled, setGmailPushEnabled } from "./mobileGmailPush";

const mocks = vi.hoisted(() => ({
  account: vi.fn(), setting: vi.fn(), setSetting: vi.fn(), sql: vi.fn(), pushToken: vi.fn(),
  permission: vi.fn(), identity: vi.fn(), gmail: vi.fn(), fetch: vi.fn(),
}));
vi.mock("@capacitor/core", () => ({ Capacitor: { getPlatform: () => "android" } }));
vi.mock("@/platform/androidBackgroundMail", () => ({
  androidBackgroundMail: () => ({ pushToken: mocks.pushToken, status: async () => ({ enabled: true }) }),
}));
vi.mock("@/platform/ios", () => ({ iosNative: {} }));
vi.mock("../db/accounts", () => ({ getAccount: mocks.account }));
vi.mock("../db/connection", () => ({ getDb: async () => ({ execute: mocks.sql }) }));
vi.mock("../db/settings", () => ({ getSetting: mocks.setting, setSetting: mocks.setSetting }));
vi.mock("../notifications/notificationManager", () => ({ requestMailNotificationPermission: mocks.permission }));
vi.mock("./androidGoogleAuth", () => ({ authorizeAndroidPushIdentity: mocks.identity }));
vi.mock("./tokenManager", () => ({ getGmailClient: async () => ({ request: mocks.gmail }) }));
vi.mock("./client", () => ({ GmailApiError: class extends Error {} }));

const topic = "projects/suiteleaf/topics/suitemail-mailbox-changes";
const accountId = "mailbox";

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.account.mockResolvedValue({ id: accountId, email: "mailbox@gmail.com", provider: "gmail_api", is_active: 1 });
  mocks.setting.mockResolvedValue(null);
  mocks.pushToken.mockResolvedValue({ platform: "android", token: "native-token" });
  mocks.permission.mockResolvedValue(true);
  mocks.identity.mockResolvedValue({ kind: "id-token", token: "identity-only" });
});

afterEach(() => vi.unstubAllGlobals());

describe("mobile Gmail push", () => {
  it("registers the phone using identity proof and starts the Gmail watch from the device", async () => {
    const expiration = Date.now() + 86_400_000;
    mocks.fetch.mockResolvedValueOnce(Response.json({ topic, platforms: ["android"] })).mockResolvedValueOnce(new Response(null, { status: 204 }));
    mocks.gmail.mockResolvedValue({ expiration: String(expiration) });
    await setGmailPushEnabled(accountId, true);
    expect(mocks.identity).toHaveBeenCalledWith("mailbox@gmail.com");
    expect(mocks.fetch.mock.calls[1]?.[1]?.headers.Authorization).toBe("Bearer identity-only");
    expect(JSON.parse(mocks.fetch.mock.calls[1]?.[1]?.body)).toMatchObject({
      platform: "android", token: "native-token", email: "mailbox@gmail.com", identityKind: "id-token",
    });
    expect(mocks.gmail).toHaveBeenCalledWith("/watch", { method: "POST", body: JSON.stringify({ topicName: topic, labelIds: ["INBOX"], labelFilterBehavior: "include" }) });
    expect(JSON.parse(mocks.setSetting.mock.lastCall?.[1])).toMatchObject({ enabled: true, expiration });
  });

  it("cleans up the device registration if Gmail declines the watch", async () => {
    mocks.fetch.mockResolvedValueOnce(Response.json({ topic, platforms: ["android"] }))
      .mockResolvedValueOnce(new Response(null, { status: 204 })).mockResolvedValueOnce(new Response(null, { status: 204 }));
    mocks.gmail.mockRejectedValue(new Error("watch failed"));
    await expect(setGmailPushEnabled(accountId, true)).rejects.toThrow("watch failed");
    expect(mocks.fetch.mock.lastCall?.[1]).toMatchObject({ method: "DELETE" });
    expect(JSON.parse(mocks.setSetting.mock.lastCall?.[1]).enabled).toBe(false);
    expect(mocks.sql).toHaveBeenCalledOnce();
  });

  it("checks provider availability before prompting for identity or permissions", async () => {
    mocks.fetch.mockResolvedValue(Response.json({ topic, platforms: [] }));
    await expect(setGmailPushEnabled(accountId, true)).rejects.toThrow("not available");
    expect(mocks.permission).not.toHaveBeenCalled();
    expect(mocks.identity).not.toHaveBeenCalled();
    expect(await gmailPushEnabled(accountId)).toBe(false);
  });
});
