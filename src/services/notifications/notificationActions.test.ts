import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getPlatform: vi.fn(),
  registerPlugin: vi.fn(),
  showNotification: vi.fn(),
  addMailNotificationListener: vi.fn(),
  getPendingNotificationActions: vi.fn(),
  acknowledgeNotificationAction: vi.fn(),
  showNotificationActionToast: vi.fn(),
  getSetting: vi.fn(),
  checkPermissions: vi.fn(),
  requestPermissions: vi.fn(),
  addListener: vi.fn(),
  schedule: vi.fn(),
  start: vi.fn(),
  getThreadById: vi.fn(),
  getMessagesForThread: vi.fn(),
  isAiAvailable: vi.fn(),
  summarizeInboxThread: vi.fn(),
  generateSmartReplies: vi.fn(),
  archiveThread: vi.fn(),
  markThreadRead: vi.fn(),
  sendEmail: vi.fn(),
  getDefaultSignature: vi.fn(),
  upsertContact: vi.fn(),
  getAllAccounts: vi.fn(),
  iosInvoke: vi.fn(),
  showToast: vi.fn(),
  executeUnsubscribe: vi.fn(),
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: { getPlatform: mocks.getPlatform },
  registerPlugin: mocks.registerPlugin,
}));
vi.mock("@capacitor/local-notifications", () => ({
  LocalNotifications: {
    checkPermissions: mocks.checkPermissions,
    requestPermissions: mocks.requestPermissions,
    addListener: mocks.addListener,
    schedule: mocks.schedule,
  },
}));
vi.mock("../db/settings", () => ({
  getSetting: mocks.getSetting,
  setSetting: vi.fn(async () => {}),
  addSettingChangeListener: vi.fn(),
}));
vi.mock("../db/threads", () => ({ getThreadById: mocks.getThreadById }));
vi.mock("../db/messages", () => ({ getMessagesForThread: mocks.getMessagesForThread }));
vi.mock("../db/signatures", () => ({ getDefaultSignature: mocks.getDefaultSignature }));
vi.mock("../db/contacts", () => ({ upsertContact: mocks.upsertContact }));
vi.mock("../db/accounts", () => ({ getAllAccounts: mocks.getAllAccounts }));
vi.mock("../ai/providerManager", () => ({ isAiAvailable: mocks.isAiAvailable }));
vi.mock("../ai/aiService", () => ({
  summarizeInboxThread: mocks.summarizeInboxThread,
  generateSmartReplies: mocks.generateSmartReplies,
}));
vi.mock("../emailActions", () => ({
  archiveThread: mocks.archiveThread,
  markThreadRead: mocks.markThreadRead,
  sendEmail: mocks.sendEmail,
}));
vi.mock("../unsubscribe/unsubscribeManager", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../unsubscribe/unsubscribeManager")>();
  return {
    ...actual,
    executeUnsubscribe: mocks.executeUnsubscribe,
  };
});
vi.mock("@/platform/ios", () => ({
  iosNative: {
    addListener: (...args: unknown[]) => mocks.addMailNotificationListener(...args),
    getPendingNotificationActions: () => mocks.getPendingNotificationActions(),
    acknowledgeNotificationAction: (options: unknown) => mocks.acknowledgeNotificationAction(options),
  },
}));
vi.mock("@/stores/toastStore", () => ({
  useToastStore: { getState: () => ({ showToast: mocks.showToast }) },
}));
vi.mock("../backgroundCheckers", () => ({ createBackgroundChecker: () => ({ start: mocks.start }) }));
vi.mock("../../router/navigate", () => ({ navigateToLabel: vi.fn() }));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  mocks.getPlatform.mockReturnValue("android");
  mocks.registerPlugin.mockReturnValue({
    showNotification: mocks.showNotification,
    addListener: mocks.addMailNotificationListener,
    getPendingNotificationActions: mocks.getPendingNotificationActions,
    acknowledgeNotificationAction: mocks.acknowledgeNotificationAction,
    showNotificationActionToast: mocks.showNotificationActionToast,
  });
  mocks.showNotification.mockResolvedValue(undefined);
  mocks.addMailNotificationListener.mockResolvedValue({ remove: vi.fn() });
  mocks.getPendingNotificationActions.mockResolvedValue({ actions: [] });
  mocks.acknowledgeNotificationAction.mockResolvedValue(undefined);
  mocks.showNotificationActionToast.mockResolvedValue(undefined);
  mocks.getSetting.mockResolvedValue(null);
  mocks.checkPermissions.mockResolvedValue({ display: "granted" });
  mocks.requestPermissions.mockResolvedValue({ display: "granted" });
  mocks.addListener.mockResolvedValue({ remove: vi.fn() });
  mocks.getThreadById.mockResolvedValue({ subject: "Happy Thanksgiving", last_message_at: 123, message_count: 1 });
  mocks.getMessagesForThread.mockResolvedValue([
    {
      id: "msg-1",
      account_id: "account-1",
      thread_id: "thread-1",
      from_address: "brian@example.com",
      from_name: "Brian Baraty",
      reply_to: null,
      subject: "Happy Thanksgiving",
      snippet: "Wishing you and your family a restful holiday.",
      body_text: "Wishing you and your family a restful holiday.",
      message_id_header: "<msg-1@example.com>",
      references_header: null,
    },
  ]);
  mocks.isAiAvailable.mockResolvedValue(true);
  mocks.summarizeInboxThread.mockResolvedValue("Brian wishes you a Happy Thanksgiving.");
  mocks.generateSmartReplies.mockResolvedValue([
    "Happy Thanksgiving to you too!",
    "Thanks Brian, have a great holiday!",
    "Thanks, looking forward to the on-site!",
  ]);
  mocks.archiveThread.mockResolvedValue({ success: true });
  mocks.markThreadRead.mockResolvedValue({ success: true });
  mocks.sendEmail.mockResolvedValue({ success: true });
  mocks.getDefaultSignature.mockResolvedValue(null);
  mocks.upsertContact.mockResolvedValue(undefined);
  mocks.getAllAccounts.mockResolvedValue([
    { id: "account-1", email: "jason@example.com" },
  ]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Android notification actions and AI quick replies", () => {
  it("attaches AI-generated smart replies to Android notifications", async () => {
    vi.useFakeTimers();
    const { queueNewEmailNotification } = await import("./notificationManager");

    queueNewEmailNotification(
      "Brian Baraty",
      "Happy Thanksgiving",
      "thread-1",
      "account-1",
      "brian@example.com",
      "Wishing you a restful holiday.",
      1704067200000,
    );
    await vi.advanceTimersByTimeAsync(2000);
    await vi.dynamicImportSettled();

    expect(mocks.generateSmartReplies).toHaveBeenCalledWith(
      "thread-1",
      "account-1",
      expect.arrayContaining([expect.objectContaining({ id: "msg-1" })]),
    );
    expect(mocks.showNotification).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title: "Brian Baraty",
      smartReplies: [
        "Happy Thanksgiving to you too!",
        "Thanks Brian, have a great holiday!",
        "Thanks, looking forward to the on-site!",
      ],
    }));
  });

  it("skips AI smart replies for no-reply senders", async () => {
    vi.useFakeTimers();
    const { queueNewEmailNotification } = await import("./notificationManager");

    queueNewEmailNotification(
      "Vercel",
      "Your Vercel security code: 489208",
      "thread-1",
      "account-1",
      "no-reply@vercel.com",
      "Security code 489208",
      1704067200000,
    );
    await vi.advanceTimersByTimeAsync(2000);
    await vi.dynamicImportSettled();

    expect(mocks.generateSmartReplies).not.toHaveBeenCalled();
    expect(mocks.showNotification).toHaveBeenCalledExactlyOnceWith(expect.not.objectContaining({
      smartReplies: expect.anything(),
    }));
  });

  it("archives, marks as read, and sends replies from Android notification actions", async () => {
    const { initNotifications, handleAndroidNotificationAction } = await import("./notificationManager");
    const { useAccountStore } = await import("../../stores/accountStore");
    useAccountStore.setState({
      accounts: [{ id: "account-1", email: "jason@example.com", displayName: "Jason", avatarUrl: null, isActive: true }],
    });

    await initNotifications();
    expect(mocks.addMailNotificationListener).toHaveBeenCalledWith("mailNotificationAction", expect.any(Function));

    await handleAndroidNotificationAction({
      id: "act-1",
      action: "archive",
      context: { accountId: "account-1", threadId: "thread-1" },
    });
    expect(mocks.archiveThread).toHaveBeenCalledExactlyOnceWith("account-1", "thread-1", ["msg-1"]);
    expect(mocks.showNotificationActionToast).toHaveBeenCalledWith({ action: "archive", outcome: "success" });
    expect(mocks.acknowledgeNotificationAction).toHaveBeenCalledWith({ id: "act-1", outcome: "success" });

    // Duplicate action ID should be ignored
    await handleAndroidNotificationAction({
      id: "act-1",
      action: "archive",
      context: { accountId: "account-1", threadId: "thread-1" },
    });
    expect(mocks.archiveThread).toHaveBeenCalledOnce();

    await handleAndroidNotificationAction({
      id: "act-2",
      action: "mark_read",
      context: { accountId: "account-1", threadId: "thread-1" },
    });
    expect(mocks.markThreadRead).toHaveBeenCalledExactlyOnceWith("account-1", "thread-1", ["msg-1"], true);
    expect(mocks.showNotificationActionToast).toHaveBeenCalledWith({ action: "mark_read", outcome: "success" });
    expect(mocks.acknowledgeNotificationAction).toHaveBeenCalledWith({ id: "act-2", outcome: "success" });

    await handleAndroidNotificationAction({
      id: "act-3",
      action: "reply",
      replyText: "Happy Thanksgiving to you too!",
      context: { accountId: "account-1", threadId: "thread-1", fromAddress: "brian@example.com", subject: "Happy Thanksgiving" },
    });
    expect(mocks.sendEmail).toHaveBeenCalledExactlyOnceWith("account-1", expect.any(String), "thread-1");
    const rawBase64Url = mocks.sendEmail.mock.calls[0]?.[1] as string;
    const decoded = Buffer.from(rawBase64Url.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    expect(decoded).toContain("From: jason@example.com");
    expect(decoded).toContain("To: brian@example.com");
    expect(decoded).toContain("Subject: Re: Happy Thanksgiving");
    expect(decoded).toContain("In-Reply-To: <msg-1@example.com>");
    expect(decoded).toContain("Happy Thanksgiving to you too!");
    expect(mocks.markThreadRead).toHaveBeenCalledTimes(2);
    expect(mocks.upsertContact).toHaveBeenCalledWith("brian@example.com", null);
    expect(mocks.showNotificationActionToast).toHaveBeenCalledWith({ action: "reply", outcome: "success" });
    expect(mocks.acknowledgeNotificationAction).toHaveBeenCalledWith({ id: "act-3", outcome: "success" });
  });

  it("drains pending notification actions on startup", async () => {
    mocks.getPendingNotificationActions.mockResolvedValue({
      actions: [
        {
          id: "pending-1",
          action: "mark_read",
          context: { accountId: "account-1", threadId: "thread-1" },
        },
      ],
    });
    const { initNotifications } = await import("./notificationManager");
    await initNotifications();
    await vi.waitFor(() => {
      expect(mocks.markThreadRead).toHaveBeenCalledExactlyOnceWith("account-1", "thread-1", ["msg-1"], true);
      expect(mocks.showNotificationActionToast).toHaveBeenCalledWith({ action: "mark_read", outcome: "success" });
      expect(mocks.acknowledgeNotificationAction).toHaveBeenCalledWith({ id: "pending-1", outcome: "success" });
    });
  });

  it("selects toast outcomes for success, queued, and failed notification actions", async () => {
    const { notificationActionToastOutcome, handleAndroidNotificationAction } = await import("./notificationManager");

    expect(notificationActionToastOutcome({ success: true })).toBe("success");
    expect(notificationActionToastOutcome({ success: true, queued: true })).toBe("queued");
    expect(notificationActionToastOutcome({ success: false })).toBe("failed");
    expect(notificationActionToastOutcome({ success: false, queued: true })).toBe("failed");
    expect(notificationActionToastOutcome(null)).toBe("failed");

    mocks.archiveThread.mockResolvedValueOnce({ success: true, queued: true });
    await handleAndroidNotificationAction({
      id: "queued-archive",
      action: "archive",
      context: { accountId: "account-1", threadId: "thread-1" },
    });
    expect(mocks.showNotificationActionToast).toHaveBeenCalledWith({ action: "archive", outcome: "queued" });

    mocks.markThreadRead.mockResolvedValueOnce({ success: false, error: "offline server" });
    await handleAndroidNotificationAction({
      id: "failed-read",
      action: "mark_read",
      context: { accountId: "account-1", threadId: "thread-1" },
    });
    expect(mocks.showNotificationActionToast).toHaveBeenCalledWith({ action: "mark_read", outcome: "failed" });

    mocks.sendEmail.mockRejectedValueOnce(new Error("network down"));
    await handleAndroidNotificationAction({
      id: "thrown-reply",
      action: "reply",
      replyText: "Thanks!",
      context: { accountId: "account-1", threadId: "thread-1", fromAddress: "brian@example.com", subject: "Hello" },
    });
    expect(mocks.showNotificationActionToast).toHaveBeenCalledWith({ action: "reply", outcome: "failed" });

    await handleAndroidNotificationAction({
      id: "missing-context",
      action: "mark_read",
      context: {},
    });
    expect(mocks.showNotificationActionToast).toHaveBeenCalledWith({ action: "mark_read", outcome: "failed" });
    expect(mocks.markThreadRead).toHaveBeenCalledTimes(1);
  });

  it("executes unsubscribe action and archives after one-click success", async () => {
    mocks.executeUnsubscribe.mockResolvedValue({ method: "http_post", success: true });
    const { handleMailNotificationAction } = await import("./notificationManager");
    await handleMailNotificationAction({
      id: "unsub-1",
      action: "unsubscribe",
      context: {
        accountId: "account-1",
        threadId: "thread-1",
        fromAddress: "news@example.com",
        subject: "Weekly digest",
        listUnsubscribe: "<https://news.example.com/unsub>",
        listUnsubscribePost: "List-Unsubscribe=One-Click",
      },
    });

    expect(mocks.executeUnsubscribe).toHaveBeenCalledWith(
      "account-1",
      "thread-1",
      "news@example.com",
      null,
      "<https://news.example.com/unsub>",
      "List-Unsubscribe=One-Click",
    );
    expect(mocks.archiveThread).toHaveBeenCalledWith("account-1", "thread-1", ["msg-1"]);
    expect(mocks.showNotificationActionToast).toHaveBeenCalledWith({ action: "unsubscribe", outcome: "success" });
    expect(mocks.acknowledgeNotificationAction).toHaveBeenCalledWith({ id: "unsub-1", outcome: "success" });
  });
});

describe("iOS notification actions (shared handler)", () => {
  beforeEach(() => {
    mocks.getPlatform.mockReturnValue("ios");
  });

  const context = { accountId: "account-1", threadId: "thread-1", fromAddress: "brian@example.com", subject: "Happy Thanksgiving" };

  it("attaches NEW_MAIL_UNSUBSCRIBE on iOS when the email has an actionable List-Unsubscribe header", async () => {
    vi.useFakeTimers();
    const { queueNewEmailNotification } = await import("./notificationManager");
    queueNewEmailNotification(
      "Newsletter",
      "Weekly digest",
      "thread-unsub",
      "account-1",
      "news@example.com",
      "Top stories",
      1704067200000,
      undefined,
      { listUnsubscribe: "<https://news.example.com/unsub>", listUnsubscribePost: "List-Unsubscribe=One-Click" },
    );
    await vi.advanceTimersByTimeAsync(2000);
    await vi.dynamicImportSettled();

    expect(mocks.schedule).toHaveBeenCalledOnce();
    expect(mocks.schedule.mock.calls[0]?.[0].notifications[0]).toMatchObject({
      actionTypeId: "NEW_MAIL_UNSUBSCRIBE",
      extra: expect.objectContaining({
        threadId: "thread-unsub",
        listUnsubscribe: "<https://news.example.com/unsub>",
        listUnsubscribePost: "List-Unsubscribe=One-Click",
      }),
    });
  });

  it("attaches the native NEW_MAIL category to iOS mail notifications with a thread", async () => {
    vi.useFakeTimers();
    const { queueNewEmailNotification } = await import("./notificationManager");
    queueNewEmailNotification("Brian Baraty", "Happy Thanksgiving", "thread-1", "account-1", "brian@example.com", "Hi", 1704067200000);
    await vi.advanceTimersByTimeAsync(2000);
    await vi.dynamicImportSettled();

    expect(mocks.schedule).toHaveBeenCalledOnce();
    expect(mocks.schedule.mock.calls[0]?.[0].notifications[0]).toMatchObject({
      actionTypeId: "NEW_MAIL",
      extra: expect.objectContaining({ threadId: "thread-1", accountId: "account-1" }),
    });
    // No Android-only plugin, no AI quick replies on iOS.
    expect(mocks.showNotification).not.toHaveBeenCalled();
    expect(mocks.generateSmartReplies).not.toHaveBeenCalled();
  });

  it("does not attach the category to notifications without a thread", async () => {
    const { notifySnoozeReturn } = await import("./notificationManager");
    await import("./notificationManager").then((m) => m.initNotifications());
    notifySnoozeReturn("Snoozed subject");
    await vi.waitFor(() => expect(mocks.schedule).toHaveBeenCalled());
    expect(mocks.schedule.mock.calls[0]?.[0].notifications[0]).not.toHaveProperty("actionTypeId");
  });

  it("listens for native actions and drains pending ones, then reports each outcome and shows an in-app toast", async () => {
    mocks.getPendingNotificationActions.mockResolvedValue({
      actions: [{ id: "ios-pending", action: "archive", context }],
    });
    const { initNotifications } = await import("./notificationManager");
    await initNotifications();
    expect(mocks.addMailNotificationListener).toHaveBeenCalledWith("mailNotificationAction", expect.any(Function));
    await vi.waitFor(() => {
      expect(mocks.archiveThread).toHaveBeenCalledExactlyOnceWith("account-1", "thread-1", ["msg-1"]);
      expect(mocks.acknowledgeNotificationAction).toHaveBeenCalledWith({ id: "ios-pending", outcome: "success" });
    });
    expect(mocks.showToast).toHaveBeenCalledWith({ message: "Archived" });
    expect(mocks.showNotificationActionToast).not.toHaveBeenCalled();

    // Live event delivered by the native plugin.
    const listener = mocks.addMailNotificationListener.mock.calls.find(([name]) => name === "mailNotificationAction")?.[1] as (event: unknown) => void;
    listener({ id: "ios-live", action: "mark_read", context });
    await vi.waitFor(() => {
      expect(mocks.markThreadRead).toHaveBeenCalledWith("account-1", "thread-1", ["msg-1"], true);
      expect(mocks.acknowledgeNotificationAction).toHaveBeenCalledWith({ id: "ios-live", outcome: "success" });
    });
    expect(mocks.showToast).toHaveBeenCalledWith({ message: "Marked as read" });
  });

  it("uses the three-state wording for every action", async () => {
    const { notificationActionToastMessage } = await import("./notificationManager");
    expect([
      notificationActionToastMessage("archive", "success"),
      notificationActionToastMessage("archive", "queued"),
      notificationActionToastMessage("archive", "failed"),
      notificationActionToastMessage("mark_read", "success"),
      notificationActionToastMessage("mark_read", "queued"),
      notificationActionToastMessage("mark_read", "failed"),
      notificationActionToastMessage("reply", "success"),
      notificationActionToastMessage("reply", "queued"),
      notificationActionToastMessage("reply", "failed"),
    ]).toEqual([
      "Archived", "Will archive when online", "Couldn't archive",
      "Marked as read", "Will mark as read when online", "Couldn't mark as read",
      "Reply sent", "Will send reply when online", "Couldn't send reply",
    ]);
  });

  it("reports queued and failed outcomes back to the native side", async () => {
    const { handleMailNotificationAction } = await import("./notificationManager");

    mocks.archiveThread.mockResolvedValueOnce({ success: true, queued: true });
    await handleMailNotificationAction({ id: "q", action: "archive", context });
    expect(mocks.showToast).toHaveBeenLastCalledWith({ message: "Will archive when online" });
    expect(mocks.acknowledgeNotificationAction).toHaveBeenLastCalledWith({ id: "q", outcome: "queued" });

    mocks.markThreadRead.mockResolvedValueOnce({ success: false });
    await handleMailNotificationAction({ id: "f", action: "mark_read", context });
    expect(mocks.showToast).toHaveBeenLastCalledWith({ message: "Couldn't mark as read" });
    expect(mocks.acknowledgeNotificationAction).toHaveBeenLastCalledWith({ id: "f", outcome: "failed" });

    await handleMailNotificationAction({ id: "empty", action: "reply", replyText: "   ", context });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.showToast).toHaveBeenLastCalledWith({ message: "Couldn't send reply" });
  });

  it("sends the inline reply text and marks the thread read", async () => {
    const { useAccountStore } = await import("../../stores/accountStore");
    useAccountStore.setState({
      accounts: [{ id: "account-1", email: "jason@example.com", displayName: "Jason", avatarUrl: null, isActive: true }],
    });
    const { handleMailNotificationAction } = await import("./notificationManager");
    await handleMailNotificationAction({ id: "r", action: "reply", replyText: "On my way", context });
    expect(mocks.sendEmail).toHaveBeenCalledExactlyOnceWith("account-1", expect.any(String), "thread-1");
    expect(mocks.markThreadRead).toHaveBeenCalledOnce();
    expect(mocks.showToast).toHaveBeenLastCalledWith({ message: "Reply sent" });
    expect(mocks.acknowledgeNotificationAction).toHaveBeenLastCalledWith({ id: "r", outcome: "success" });
  });

  it("runs an action Capacitor routed before the native handler attached, and still opens the thread on tap", async () => {
    const { useAccountStore } = await import("../../stores/accountStore");
    useAccountStore.setState({
      accounts: [{ id: "account-1", email: "jason@example.com", displayName: "Jason", avatarUrl: null, isActive: true }],
    });
    const { initNotifications } = await import("./notificationManager");
    await initNotifications();
    const listener = mocks.addListener.mock.calls.find(([name]) => name === "localNotificationActionPerformed")?.[1] as (event: unknown) => void;
    listener({ actionId: "archive", notification: { id: 7, extra: context } });
    await vi.waitFor(() => expect(mocks.archiveThread).toHaveBeenCalledOnce());

    const { navigateToLabel } = await import("../../router/navigate");
    (await import("../appReady")).markAppReady();
    listener({ actionId: "tap", notification: { id: 8, extra: context } });
    await vi.waitFor(() => expect(navigateToLabel).toHaveBeenCalledWith("inbox", { threadId: "thread-1" }));
  });
});
