import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getPlatform: vi.fn(),
  registerPlugin: vi.fn(),
  clearThreadNotificationsNative: vi.fn(),
  showNotificationNative: vi.fn(),
  getSetting: vi.fn(),
  getVipSenders: vi.fn(),
  getDb: vi.fn(),
  schedule: vi.fn(),
  checkPermissions: vi.fn(),
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: { getPlatform: mocks.getPlatform },
  registerPlugin: mocks.registerPlugin,
}));
vi.mock("@capacitor/local-notifications", () => ({
  LocalNotifications: {
    checkPermissions: mocks.checkPermissions,
    requestPermissions: vi.fn(async () => ({ display: "granted" })),
    addListener: vi.fn(async () => ({ remove: vi.fn() })),
    schedule: mocks.schedule,
  },
}));
vi.mock("../db/settings", () => ({
  getSetting: mocks.getSetting,
  setSetting: vi.fn(async () => {}),
  addSettingChangeListener: vi.fn(),
}));
vi.mock("../db/notificationVips", () => ({
  getVipSenders: mocks.getVipSenders,
}));
vi.mock("../db/connection", () => ({
  getDb: mocks.getDb,
}));
vi.mock("../db/threads", () => ({ getThreadById: vi.fn() }));
vi.mock("../db/messages", () => ({ getMessagesForThread: vi.fn(async () => []) }));
vi.mock("../ai/providerManager", () => ({ isAiAvailable: vi.fn(async () => false) }));
vi.mock("../ai/aiService", () => ({ summarizeInboxThread: vi.fn(), generateSmartReplies: vi.fn() }));
vi.mock("../backgroundCheckers", () => ({ createBackgroundChecker: () => ({ start: vi.fn() }) }));

const originalNotification = globalThis.Notification;
const originalSupermail = typeof window !== "undefined" ? window.supermail : undefined;

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  mocks.getSetting.mockResolvedValue(null);
  mocks.getVipSenders.mockResolvedValue(new Set<string>());
  mocks.checkPermissions.mockResolvedValue({ display: "granted" });
  mocks.clearThreadNotificationsNative.mockResolvedValue(undefined);
  mocks.showNotificationNative.mockResolvedValue(undefined);
  mocks.registerPlugin.mockReturnValue({
    showNotification: mocks.showNotificationNative,
    clearThreadNotifications: mocks.clearThreadNotificationsNative,
    log: vi.fn(async () => {}),
    addListener: vi.fn(async () => ({ remove: vi.fn() })),
  });
});

afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(globalThis, "Notification", {
    value: originalNotification,
    configurable: true,
    writable: true,
  });
  if (typeof window !== "undefined") {
    window.supermail = originalSupermail;
  }
});

describe("clearThreadNotifications", () => {
  it("Android: clears active native notifications by threadId and IMAP/message IDs", async () => {
    mocks.getPlatform.mockReturnValue("android");
    const { clearThreadNotifications } = await import("./notificationManager");

    await clearThreadNotifications("acc-1", "thread-1", [
      { id: "msg-1", imap_folder: "INBOX", imap_uid: 42 },
      { id: "msg-2", imap_folder: null, imap_uid: null },
    ]);

    expect(mocks.clearThreadNotificationsNative).toHaveBeenCalledExactlyOnceWith({
      accountId: "acc-1",
      threadId: "thread-1",
      messageIds: ["msg-1", "imap:INBOX:42", "imap-acc-1-INBOX-42", "msg-2"],
    });
  });

  it("iOS: clears delivered native notifications via SuiteMailIOS", async () => {
    mocks.getPlatform.mockReturnValue("ios");
    const { clearThreadNotifications } = await import("./notificationManager");

    await clearThreadNotifications("acc-ios", "thread-ios");

    expect(mocks.clearThreadNotificationsNative).toHaveBeenCalledExactlyOnceWith({
      accountId: "acc-ios",
      threadId: "thread-ios",
    });
  });

  it("Electron desktop: invokes clear_thread_notifications IPC", async () => {
    mocks.getPlatform.mockReturnValue("web");
    const invoke = vi.fn(async () => 1);
    window.supermail = {
      isElectron: true,
      invoke,
      on: vi.fn(),
    } as unknown as typeof window.supermail;

    const { clearThreadNotifications } = await import("./notificationManager");
    await clearThreadNotifications("acc-1", "thread-9");

    expect(invoke).toHaveBeenCalledExactlyOnceWith("clear_thread_notifications", {
      accountId: "acc-1",
      threadId: "thread-9",
    });
    expect(mocks.clearThreadNotificationsNative).not.toHaveBeenCalled();
  });

  it("Web/Linux desktop: closes matching active Web Notification instances without closing other threads", async () => {
    mocks.getPlatform.mockReturnValue("web");
    window.supermail = undefined;

    const closeSpies: ReturnType<typeof vi.fn>[] = [];
    class FakeNotification {
      static permission: NotificationPermission = "granted";
      onclick: (() => void) | null = null;
      onclose: (() => void) | null = null;
      close: () => void;
      constructor(public title: string, public options?: NotificationOptions) {
        const spy = vi.fn();
        closeSpies.push(spy);
        this.close = spy;
      }
    }
    Object.defineProperty(globalThis, "Notification", {
      value: FakeNotification,
      configurable: true,
      writable: true,
    });

    const { sendEmailNotification, clearThreadNotifications } = await import("./notificationManager");
    await sendEmailNotification("Alice", "Hello", { accountId: "acc-1", threadId: "t-1" });
    await sendEmailNotification("Bob", "Other", { accountId: "acc-1", threadId: "t-2" });

    expect(closeSpies).toHaveLength(2);
    await clearThreadNotifications("acc-1", "t-1");

    expect(closeSpies[0]).toHaveBeenCalledTimes(1);
    expect(closeSpies[1]).not.toHaveBeenCalled();
  });

  it("prunes a queued notification from the pending batch before it flushes", async () => {
    vi.useFakeTimers();
    mocks.getPlatform.mockReturnValue("android");

    const { queueNewEmailNotification, clearThreadNotifications } = await import("./notificationManager");
    queueNewEmailNotification("Alice", "Quick question", "t-queued", "acc-1", "alice@example.com", "Hey there");
    await vi.advanceTimersByTimeAsync(100);

    await clearThreadNotifications("acc-1", "t-queued");
    await vi.advanceTimersByTimeAsync(5_000);

    expect(mocks.showNotificationNative).not.toHaveBeenCalled();
  });

  it("ignores empty accountId or threadId", async () => {
    mocks.getPlatform.mockReturnValue("android");
    const { clearThreadNotifications } = await import("./notificationManager");

    await clearThreadNotifications("", "t-1");
    await clearThreadNotifications("acc-1", "   ");

    expect(mocks.clearThreadNotificationsNative).not.toHaveBeenCalled();
  });
});
