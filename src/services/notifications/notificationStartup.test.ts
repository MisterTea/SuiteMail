import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getPlatform: vi.fn(),
  registerPlugin: vi.fn(),
  showNotification: vi.fn(),
  claimGmailArrival: vi.fn(),
  addMailNotificationListener: vi.fn(),
  getSetting: vi.fn(),
  checkPermissions: vi.fn(),
  requestPermissions: vi.fn(),
  addListener: vi.fn(),
  schedule: vi.fn(),
  start: vi.fn(),
  getThreadById: vi.fn(),
  isAiAvailable: vi.fn(),
  summarizeInboxThread: vi.fn(),
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: { getPlatform: mocks.getPlatform },
  registerPlugin: mocks.registerPlugin,
}));
vi.mock("@capacitor/local-notifications", () => ({ LocalNotifications: {
  checkPermissions: mocks.checkPermissions,
  requestPermissions: mocks.requestPermissions,
  addListener: mocks.addListener,
  schedule: mocks.schedule,
} }));
vi.mock("../db/settings", () => ({
  getSetting: mocks.getSetting,
  setSetting: vi.fn(async () => {}),
  addSettingChangeListener: vi.fn(),
}));
vi.mock("../db/threads", () => ({ getThreadById: mocks.getThreadById }));
vi.mock("../ai/providerManager", () => ({ isAiAvailable: mocks.isAiAvailable }));
vi.mock("../ai/aiService", () => ({ summarizeInboxThread: mocks.summarizeInboxThread }));
vi.mock("../backgroundCheckers", () => ({ createBackgroundChecker: () => ({ start: mocks.start }) }));
vi.mock("../../router/navigate", () => ({ navigateToLabel: vi.fn() }));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  mocks.getPlatform.mockReturnValue("android");
  mocks.registerPlugin.mockReturnValue({
    showNotification: mocks.showNotification,
    claimGmailArrival: mocks.claimGmailArrival,
    addListener: mocks.addMailNotificationListener,
  });
  mocks.showNotification.mockResolvedValue(undefined);
  mocks.addMailNotificationListener.mockResolvedValue({ remove: vi.fn() });
  mocks.getSetting.mockResolvedValue(null);
  mocks.checkPermissions.mockResolvedValue({ display: "prompt" });
  mocks.requestPermissions.mockResolvedValue({ display: "granted" });
  mocks.addListener.mockResolvedValue({ remove: vi.fn() });
});

afterEach(() => vi.unstubAllGlobals());

describe("notification startup", () => {
  it("requests Android notification permission once during startup", async () => {
    const { initNotifications } = await import("./notificationManager");
    await initNotifications();
    await initNotifications();

    expect(mocks.requestPermissions).toHaveBeenCalledOnce();
    expect(mocks.addMailNotificationListener).toHaveBeenCalledWith("mailNotificationOpened", expect.any(Function));
    expect(mocks.addListener).toHaveBeenCalledWith("localNotificationActionPerformed", expect.any(Function));
    expect(mocks.start).toHaveBeenCalledOnce();
  });

  it("does not request Android permission when already granted", async () => {
    mocks.checkPermissions.mockResolvedValue({ display: "granted" });
    const { initNotifications } = await import("./notificationManager");
    await initNotifications();

    expect(mocks.checkPermissions).toHaveBeenCalledOnce();
    expect(mocks.requestPermissions).not.toHaveBeenCalled();
  });

  it("does not request permission when notifications are disabled", async () => {
    mocks.getSetting.mockResolvedValue("false");
    const { initNotifications } = await import("./notificationManager");
    await initNotifications();

    expect(mocks.checkPermissions).not.toHaveBeenCalled();
    expect(mocks.requestPermissions).not.toHaveBeenCalled();
  });

  it("continues startup if requesting permission fails", async () => {
    mocks.requestPermissions.mockRejectedValue(new Error("Permission request unavailable"));
    const { initNotifications } = await import("./notificationManager");
    await expect(initNotifications()).resolves.toBeUndefined();
    await vi.waitFor(() => expect(mocks.requestPermissions).toHaveBeenCalledOnce());

    expect(mocks.start).toHaveBeenCalledOnce();
  });

  it("requests iOS notification permission and schedules local notifications on iOS", async () => {
    mocks.getPlatform.mockReturnValue("ios");
    const { initNotifications, sendEmailNotification } = await import("./notificationManager");
    await initNotifications();

    expect(mocks.requestPermissions).toHaveBeenCalledOnce();
    expect(mocks.addListener).toHaveBeenCalledWith("localNotificationActionPerformed", expect.any(Function));

    mocks.checkPermissions.mockResolvedValue({ display: "granted" });
    await sendEmailNotification("Brian Baraty", "Happy Thanksgiving", { accountId: "account-1", threadId: "thread-1" });
    expect(mocks.schedule).toHaveBeenCalledOnce();
    expect(mocks.showNotification).not.toHaveBeenCalled();
  });

  it("still requests desktop notification permission during startup", async () => {
    mocks.getPlatform.mockReturnValue("web");
    const requestPermission = vi.fn().mockResolvedValue("granted");
    vi.stubGlobal("Notification", { permission: "default", requestPermission });
    const { initNotifications } = await import("./notificationManager");
    await initNotifications();

    expect(requestPermission).toHaveBeenCalledOnce();
    expect(mocks.requestPermissions).not.toHaveBeenCalled();
  });
});

describe("Android new mail notifications", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.checkPermissions.mockResolvedValue({ display: "granted" });
    mocks.getThreadById.mockResolvedValue({ subject: "Quick question", last_message_at: 123, message_count: 1 });
    mocks.isAiAvailable.mockResolvedValue(true);
  });

  afterEach(() => vi.useRealTimers());

  it("suppresses a pending notification only for the mailbox switched off before delivery", async () => {
    const settings: Record<string, string> = { notifications_enabled: "false", "notifications_enabled:account-1": "true", "notifications_enabled:account-2": "true" };
    mocks.getSetting.mockImplementation(async (key: string) => settings[key] ?? null);
    const { queueNewEmailNotification } = await import("./notificationManager");

    queueNewEmailNotification("Alice", "Muted mailbox", "thread-1", "account-1");
    queueNewEmailNotification("Bob", "Enabled mailbox", "thread-2", "account-2");
    queueNewEmailNotification("Carol", "Legacy disabled mailbox", "thread-3", "account-3");
    await vi.advanceTimersByTimeAsync(1000);
    settings["notifications_enabled:account-1"] = "false";
    await vi.advanceTimersByTimeAsync(1000);

    expect(mocks.showNotification).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      body: "Enabled mailbox",
      group: "mailbox:account-2",
    }));
  });

  it("excludes Gmail arrivals already claimed by the background worker from the foreground batch", async () => {
    const claimedIds = new Set(["background-message"]);
    mocks.claimGmailArrival.mockImplementation(async ({ messageId }: { messageId: string }) => {
      if (claimedIds.has(messageId)) return { claimed: false };
      claimedIds.add(messageId);
      return { claimed: true };
    });
    const { queueNewEmailNotification } = await import("./notificationManager");

    queueNewEmailNotification("Alice", "Already alerted", "thread-1", "account-1", undefined, "", undefined, "background-message");
    queueNewEmailNotification("Alice", "New reply", "thread-1", "account-1", undefined, "", undefined, "reply-message");
    queueNewEmailNotification("Alice", "New reply", "thread-1", "account-1", undefined, "", undefined, "reply-message");
    await vi.advanceTimersByTimeAsync(2000);

    expect(mocks.claimGmailArrival).toHaveBeenCalledTimes(3);
    expect(mocks.claimGmailArrival).toHaveBeenCalledWith({ accountId: "account-1", messageId: "background-message" });
    expect(mocks.showNotification).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title: "Alice",
      body: "New reply",
    }));
  });

  it("waits for the inbox summary before posting with the email timestamp and thread context", async () => {
    mocks.summarizeInboxThread.mockImplementation(() => new Promise((resolve) => {
      setTimeout(() => resolve("Christian asks to meet on Tuesday."), 8_000);
    }));
    const { queueNewEmailNotification } = await import("./notificationManager");
    const emailTime = 1704067200000;

    queueNewEmailNotification("Christian", "Quick question", "thread-1", "account-1", "sender@example.com", "Hi, are you free Tuesday?", emailTime);
    await vi.advanceTimersByTimeAsync(2000);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(7_999);
    expect(mocks.showNotification).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(mocks.showNotification).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title: "Christian",
      group: "mailbox:account-1",
      body: "Quick question — Christian asks to meet on Tuesday.",
      largeBody: "Quick question\nChristian asks to meet on Tuesday.",
      timestamp: emailTime,
      extra: { threadId: "thread-1", accountId: "account-1", fromAddress: "sender@example.com", subject: "Quick question" },
    }));
  });

  it("shows the message preview when the summary takes too long", async () => {
    mocks.summarizeInboxThread.mockImplementation(() => new Promise(() => {}));
    const { queueNewEmailNotification } = await import("./notificationManager");

    queueNewEmailNotification("Christian", "Quick question", "thread-1", "account-1", undefined, "  Hi,\nare you free Tuesday?  ", 1704067200);
    await vi.advanceTimersByTimeAsync(2000);
    await vi.dynamicImportSettled();
    expect(mocks.summarizeInboxThread).toHaveBeenCalledOnce();
    expect(mocks.showNotification).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20_000);

    expect(mocks.showNotification).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      largeBody: "Quick question\nHi, are you free Tuesday?",
      timestamp: 1704067200000,
    }));
  });

  it("delivers seven notifications individually and keeps mailbox batches separate", async () => {
    const { queueNewEmailNotification } = await import("./notificationManager");
    const { useAccountStore } = await import("../../stores/accountStore");
    useAccountStore.setState({
      accounts: [
        { id: "account-1", email: "personal@example.com", displayName: null, avatarUrl: null, isActive: true },
        { id: "account-2", email: "work@example.com", displayName: null, avatarUrl: null, isActive: true },
      ],
    });

    queueNewEmailNotification("Carol", "Work mail", "thread-1", "account-2", "carol@example.com", "", 1704068400000);
    await vi.advanceTimersByTimeAsync(500);
    for (let index = 0; index < 7; index++) {
      queueNewEmailNotification("Alice", `Mail ${index}`, `personal-${index}`, "account-1", "alice@example.com", "", 1704067200000 + index);
    }
    await vi.advanceTimersByTimeAsync(1500);

    expect(mocks.showNotification).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title: "Carol",
      body: "Work mail",
      timestamp: 1704068400000,
      group: "mailbox:account-2",
      groupTitle: "work@example.com",
      extra: expect.objectContaining({ accountId: "account-2", threadId: "thread-1" }),
    }));

    await vi.advanceTimersByTimeAsync(500);

    expect(mocks.showNotification).toHaveBeenCalledTimes(8);
    for (let index = 0; index < 7; index++) {
      expect(mocks.showNotification).toHaveBeenCalledWith(expect.objectContaining({
        title: "Alice",
        body: `Mail ${index}`,
        timestamp: 1704067200000 + index,
        group: "mailbox:account-1",
        groupTitle: "personal@example.com",
        extra: expect.objectContaining({ accountId: "account-1", threadId: `personal-${index}` }),
      }));
    }
  });

  it("summarizes eight arrivals in a long sync using the newest email timestamp", async () => {
    const { queueNewEmailNotification } = await import("./notificationManager");
    const { useAccountStore } = await import("../../stores/accountStore");
    useAccountStore.setState({
      accounts: [{ id: "account-1", email: "personal@example.com", displayName: null, avatarUrl: null, isActive: true }],
    });

    for (let index = 0; index < 8; index++) {
      queueNewEmailNotification("Alice", `Mail ${index}`, `thread-${index}`, "account-1", "alice@example.com", "", 1704068400000 - index);
      await vi.advanceTimersByTimeAsync(1500);
    }

    expect(mocks.showNotification).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2000);

    expect(mocks.showNotification).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title: "personal@example.com",
      body: "You have 8 new emails in account personal@example.com",
      timestamp: 1704068400000,
      group: "mailbox:account-1",
      extra: { accountId: "account-1" },
    }));
  });

  it("schedules iOS emails grouped per inbox with thread actions", async () => {
    mocks.getPlatform.mockReturnValue("ios");
    const { queueNewEmailNotification } = await import("./notificationManager");

    queueNewEmailNotification("Alice", "First", "thread-1", "account-1");
    queueNewEmailNotification("Bob", "Second", "thread-2", "account-1");
    queueNewEmailNotification("Carol", "Work", "thread-3", "account-2");
    await vi.advanceTimersByTimeAsync(2000);

    const notifications = mocks.schedule.mock.calls.map(([request]) => request.notifications[0]);
    expect(notifications).toHaveLength(3);
    expect(notifications).toEqual(expect.arrayContaining([
      expect.objectContaining({ title: "Alice", body: "First", group: "mailbox:account-1", threadIdentifier: "mailbox:account-1", actionTypeId: expect.any(String), extra: expect.objectContaining({ threadId: "thread-1" }) }),
      expect.objectContaining({ title: "Bob", body: "Second", group: "mailbox:account-1", threadIdentifier: "mailbox:account-1", actionTypeId: expect.any(String), extra: expect.objectContaining({ threadId: "thread-2" }) }),
      expect.objectContaining({ title: "Carol", body: "Work", group: "mailbox:account-2", threadIdentifier: "mailbox:account-2", actionTypeId: expect.any(String), extra: expect.objectContaining({ threadId: "thread-3" }) }),
    ]));
  });

  it("keeps the email timestamp when desktop native delivery is unavailable", async () => {
    mocks.getPlatform.mockReturnValue("web");
    const invoke = vi.fn().mockResolvedValue(false);
    vi.stubGlobal("supermail", { isElectron: true, invoke, on: vi.fn() });
    const notificationCtor = vi.fn();
    function MockNotification(this: { onclick?: () => void }, title: string, options?: NotificationOptions) {
      notificationCtor(title, options);
    }
    MockNotification.permission = "granted";
    vi.stubGlobal("Notification", MockNotification);

    const { queueNewEmailNotification } = await import("./notificationManager");
    queueNewEmailNotification("Christian", "Quick question", "thread-1", "account-1", "sender@example.com", "Hi", 1704067200000);
    await vi.advanceTimersByTimeAsync(2000);

    expect(invoke).toHaveBeenCalledExactlyOnceWith("show_grouped_mail_notification", expect.objectContaining({
      group: undefined,
      accountId: "account-1",
      threadId: "thread-1",
    }));
    expect(notificationCtor).toHaveBeenCalledExactlyOnceWith("Christian", {
      body: "Quick question",
      timestamp: 1704067200000,
    });
  });

  it("opens the grouped desktop notification in its mailbox", async () => {
    mocks.getPlatform.mockReturnValue("web");
    const invoke = vi.fn().mockResolvedValue(true);
    const on = vi.fn();
    vi.stubGlobal("supermail", { isElectron: true, invoke, on });
    const notificationCtor = vi.fn();
    vi.stubGlobal("Notification", Object.assign(notificationCtor, { permission: "granted" }));

    const { initNotifications, sendEmailNotification } = await import("./notificationManager");
    const { useAccountStore } = await import("../../stores/accountStore");
    const { navigateToLabel } = await import("../../router/navigate");
    useAccountStore.setState({
      accounts: [{ id: "account-2", email: "work@example.com", displayName: null, avatarUrl: null, isActive: true }],
    });
    await initNotifications();
    await sendEmailNotification("Work mail", "2 new emails", { accountId: "account-2" });

    expect(invoke).toHaveBeenCalledExactlyOnceWith("show_grouped_mail_notification", {
      title: "Work mail",
      body: "2 new emails",
      group: "mailbox:account-2",
      groupTitle: "work@example.com",
      accountId: "account-2",
      threadId: undefined,
    });
    expect(notificationCtor).not.toHaveBeenCalled();
    expect(on).toHaveBeenCalledExactlyOnceWith("supermail:mail-notification-opened", expect.any(Function));
    (await import("../appReady")).markAppReady();
    on.mock.calls[0][1]({ accountId: "account-2" });
    expect(invoke).toHaveBeenLastCalledWith("show_main_window");
    await vi.waitFor(() => expect(navigateToLabel).toHaveBeenCalledExactlyOnceWith("inbox"));
    expect(useAccountStore.getState().activeAccountId).toBe("account-2");
  });
});
