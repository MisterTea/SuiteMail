import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getPlatform: vi.fn(),
  registerPlugin: vi.fn(),
  addMailNotificationListener: vi.fn(),
  addListener: vi.fn(),
  getSetting: vi.fn(),
  getThreadById: vi.fn(),
  navigateToLabel: vi.fn(),
  syncMailboxForOpen: vi.fn(),
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: { getPlatform: mocks.getPlatform },
  registerPlugin: mocks.registerPlugin,
}));
vi.mock("@capacitor/local-notifications", () => ({ LocalNotifications: {
  checkPermissions: vi.fn(async () => ({ display: "granted" })),
  requestPermissions: vi.fn(async () => ({ display: "granted" })),
  addListener: mocks.addListener,
  schedule: vi.fn(),
} }));
vi.mock("../db/settings", () => ({ getSetting: mocks.getSetting, setSetting: vi.fn(async () => {}), addSettingChangeListener: vi.fn() }));
vi.mock("../db/threads", () => ({ getThreadById: mocks.getThreadById }));
vi.mock("../ai/providerManager", () => ({ isAiAvailable: vi.fn() }));
vi.mock("../ai/aiService", () => ({ summarizeInboxThread: vi.fn() }));
vi.mock("../backgroundCheckers", () => ({ createBackgroundChecker: () => ({ start: vi.fn() }) }));
vi.mock("../../router/navigate", () => ({ navigateToLabel: mocks.navigateToLabel }));
vi.mock("../gmail/syncManager", () => ({ syncMailboxForOpen: mocks.syncMailboxForOpen }));

const ACCOUNT = { id: "a1", email: "me@example.com", displayName: null, avatarUrl: null, isActive: true, provider: "gmail_api" };
const OTHER_ACCOUNT = { ...ACCOUNT, id: "a2", email: "other@example.com" };
const context = { accountId: "a1", threadId: "t1", subject: "Lunch?", fromAddress: "friend@example.com" };

async function setup(platform: "android" | "ios") {
  vi.resetModules();
  mocks.getPlatform.mockReturnValue(platform);
  const { useAccountStore } = await import("@/stores/accountStore");
  const { useUIStore } = await import("@/stores/uiStore");
  useAccountStore.setState({ accounts: [ACCOUNT, OTHER_ACCOUNT], activeAccountId: OTHER_ACCOUNT.id });
  useUIStore.setState({ readFilter: "all" });
  const appReady = await import("../appReady");
  const manager = await import("./notificationManager");
  const hints = await import("./openHints");
  await manager.initNotifications();
  return { useAccountStore, useUIStore, appReady, hints, manager };
}

function localNotificationListener() {
  return mocks.addListener.mock.calls.find(([name]) => name === "localNotificationActionPerformed")![1] as (event: unknown) => void;
}
function nativeOpenListener() {
  return mocks.addMailNotificationListener.mock.calls.find(([name]) => name === "mailNotificationOpened")![1] as (ctx: unknown) => void;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.registerPlugin.mockReturnValue({ showNotification: vi.fn(), log: vi.fn(async () => {}), addListener: mocks.addMailNotificationListener });
  mocks.addMailNotificationListener.mockResolvedValue({ remove: vi.fn() });
  mocks.addListener.mockResolvedValue({ remove: vi.fn() });
  mocks.getSetting.mockResolvedValue(null);
  mocks.syncMailboxForOpen.mockResolvedValue(undefined);
});

describe("opening a notification", () => {
  it("Android: a tap delivered during cold start waits for app startup before navigating", async () => {
    const { appReady, useAccountStore, manager } = await setup("android");
    nativeOpenListener()(context);
    await Promise.resolve();
    expect(mocks.navigateToLabel).not.toHaveBeenCalled();
    expect(manager.getStartupNotificationAccountId()).toBe(ACCOUNT.id);

    appReady.markAppReady();
    await vi.waitFor(() => expect(mocks.navigateToLabel).toHaveBeenCalledWith("inbox", { threadId: "t1" }));
    expect(useAccountStore.getState().activeAccountId).toBe("a1");
  });

  it("iOS: a cold-start tap switches mailboxes before requesting the thread", async () => {
    const { appReady, useAccountStore, hints } = await setup("ios");
    mocks.navigateToLabel.mockImplementation(() => {
      expect(useAccountStore.getState().activeAccountId).toBe(ACCOUNT.id);
    });
    nativeOpenListener()(context);
    await Promise.resolve();
    expect(useAccountStore.getState().activeAccountId).toBe(OTHER_ACCOUNT.id);
    expect(mocks.navigateToLabel).not.toHaveBeenCalled();

    appReady.markAppReady();
    await vi.waitFor(() => expect(mocks.navigateToLabel).toHaveBeenCalledExactlyOnceWith("inbox", { threadId: "t1" }));
    expect(hints.getThreadHint(ACCOUNT.id, "t1")?.subject).toBe("Lunch?");
  });

  it("iOS: opens the receiving inbox for a grouped notification and syncs that mailbox", async () => {
    const { appReady, useAccountStore } = await setup("ios");
    appReady.markAppReady();
    nativeOpenListener()({ accountId: ACCOUNT.id });
    await vi.waitFor(() => expect(mocks.navigateToLabel).toHaveBeenCalledExactlyOnceWith("inbox"));
    expect(useAccountStore.getState().activeAccountId).toBe(ACCOUNT.id);
    await vi.waitFor(() => expect(mocks.syncMailboxForOpen).toHaveBeenCalledExactlyOnceWith(ACCOUNT.id));
  });

  it("Android: records the startup notification account for a cold-start grouped notification", async () => {
    const { appReady, useAccountStore, manager } = await setup("android");
    nativeOpenListener()({ accountId: ACCOUNT.id });
    await Promise.resolve();
    expect(manager.getStartupNotificationAccountId()).toBe(ACCOUNT.id);
    expect(mocks.syncMailboxForOpen).not.toHaveBeenCalled();

    appReady.markAppReady();
    await vi.waitFor(() => expect(mocks.navigateToLabel).toHaveBeenCalledExactlyOnceWith("inbox"));
    expect(useAccountStore.getState().activeAccountId).toBe(ACCOUNT.id);
  });

  it("iOS: a tap through Capacitor's localNotificationActionPerformed opens the thread", async () => {
    const { appReady } = await setup("ios");
    appReady.markAppReady();
    localNotificationListener()({ actionId: "tap", notification: { id: 1, extra: context } });
    await vi.waitFor(() => expect(mocks.navigateToLabel).toHaveBeenCalledWith("inbox", { threadId: "t1" }));
  });

  it("opens an Exchange notification's thread under the receiving mailbox's Focused view", async () => {
    const { appReady, useAccountStore } = await setup("android");
    useAccountStore.setState({ accounts: [{ ...ACCOUNT, provider: "ews" }, OTHER_ACCOUNT] });
    appReady.markAppReady();
    nativeOpenListener()(context);

    await vi.waitFor(() => expect(mocks.navigateToLabel).toHaveBeenCalledExactlyOnceWith("focused", { threadId: "t1" }));
    expect(useAccountStore.getState().activeAccountId).toBe(ACCOUNT.id);
  });

  it("remembers the notification's subject and sender for the loading screen", async () => {
    const { appReady, hints } = await setup("android");
    appReady.markAppReady();
    nativeOpenListener()(context);
    await vi.waitFor(() => expect(mocks.navigateToLabel).toHaveBeenCalled());
    expect(hints.getThreadHint("a1", "t1")).toEqual({ subject: "Lunch?", fromAddress: "friend@example.com" });
  });

  it("a tap for an account that was removed lands in the inbox instead of nowhere", async () => {
    const { appReady } = await setup("android");
    appReady.markAppReady();
    nativeOpenListener()({ ...context, accountId: "gone-account" });
    await vi.waitFor(() => expect(mocks.navigateToLabel).toHaveBeenCalledExactlyOnceWith("inbox"));
  });

  it("a summary notification with only an account opens that account's inbox", async () => {
    const { appReady } = await setup("android");
    appReady.markAppReady();
    nativeOpenListener()({ accountId: "a1" });
    await vi.waitFor(() => expect(mocks.navigateToLabel).toHaveBeenCalledWith("inbox"));
  });

  it("clears the unread filter when opening a notification for an already-read email", async () => {
    const { appReady, useUIStore } = await setup("android");
    useUIStore.setState({ readFilter: "unread" });
    mocks.getThreadById.mockResolvedValueOnce({ id: "t1", account_id: "a1", is_read: 1, latest_message_id: "m1" });
    appReady.markAppReady();

    nativeOpenListener()(context);
    await vi.waitFor(() => expect(mocks.navigateToLabel).toHaveBeenCalledWith("inbox", { threadId: "t1" }));
    expect(useUIStore.getState().readFilter).toBe("all");
  });

  it("keeps the unread filter when opening a notification for an unread email", async () => {
    const { appReady, useUIStore } = await setup("android");
    useUIStore.setState({ readFilter: "unread" });
    mocks.getThreadById.mockResolvedValueOnce({ id: "t1", account_id: "a1", is_read: 0, latest_message_id: "m1" });
    appReady.markAppReady();

    nativeOpenListener()(context);
    await vi.waitFor(() => expect(mocks.navigateToLabel).toHaveBeenCalledWith("inbox", { threadId: "t1" }));
    expect(useUIStore.getState().readFilter).toBe("unread");
  });

  it("clears the read filter when opening a notification for an unread email", async () => {
    const { appReady, useUIStore } = await setup("android");
    useUIStore.setState({ readFilter: "read" });
    mocks.getThreadById.mockResolvedValueOnce({ id: "t1", account_id: "a1", is_read: 0, latest_message_id: "m1" });
    appReady.markAppReady();

    nativeOpenListener()(context);
    await vi.waitFor(() => expect(mocks.navigateToLabel).toHaveBeenCalledWith("inbox", { threadId: "t1" }));
    expect(useUIStore.getState().readFilter).toBe("all");
  });

  it("switches accounts only after resolving the read-filter lookup so navigation isn't raced", async () => {
    const { appReady, useAccountStore, useUIStore } = await setup("android");
    useUIStore.setState({ readFilter: "unread" });
    let resolveLookup: ((row: unknown) => void) | undefined;
    mocks.getThreadById.mockImplementationOnce(() => new Promise((resolve) => { resolveLookup = resolve; }));
    appReady.markAppReady();

    nativeOpenListener()(context);
    await vi.waitFor(() => expect(resolveLookup).toBeDefined());
    expect(useAccountStore.getState().activeAccountId).toBe(OTHER_ACCOUNT.id);
    expect(mocks.navigateToLabel).not.toHaveBeenCalled();

    resolveLookup!({ id: "t1", account_id: "a1", is_read: 1, latest_message_id: "m1" });
    await vi.waitFor(() => expect(mocks.navigateToLabel).toHaveBeenCalledWith("inbox", { threadId: "t1" }));
    expect(useAccountStore.getState().activeAccountId).toBe(ACCOUNT.id);
    expect(useUIStore.getState().readFilter).toBe("all");
  });

  it("gives up waiting for startup after the timeout so a failed startup can't swallow the tap", async () => {
    vi.useFakeTimers();
    try {
      await setup("android");
      nativeOpenListener()(context);
      await vi.advanceTimersByTimeAsync(20_001);
      expect(mocks.navigateToLabel).toHaveBeenCalledWith("inbox", { threadId: "t1" });
    } finally {
      vi.useRealTimers();
    }
  });
});
