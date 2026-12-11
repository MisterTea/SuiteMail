import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getPlatform: vi.fn(() => "web"),
  getAccountNotificationPreferences: vi.fn(),
  areMailboxNotificationsEnabled: vi.fn(),
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: { getPlatform: mocks.getPlatform },
  registerPlugin: vi.fn(() => ({})),
}));

vi.mock("./notificationPreferences", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./notificationPreferences")>();
  return {
    ...actual,
    getAccountNotificationPreferences: mocks.getAccountNotificationPreferences,
    areMailboxNotificationsEnabled: mocks.areMailboxNotificationsEnabled,
  };
});

describe("Cross-wave mail notification grouping (> 7 threshold)", () => {
  const invoke = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    invoke.mockReset();
    invoke.mockResolvedValue(true);
    mocks.getPlatform.mockReturnValue("web");
    mocks.areMailboxNotificationsEnabled.mockResolvedValue(true);
    mocks.getAccountNotificationPreferences.mockResolvedValue({
      enabled: true,
      quietHoursEnabled: false,
      quietStart: "22:00",
      quietEnd: "07:00",
      vipBypass: false,
      digest: false,
    });
    Object.defineProperty(globalThis, "Notification", {
      value: Object.assign(vi.fn(), { permission: "granted" }),
      configurable: true,
      writable: true,
    });
    Object.defineProperty(window, "supermail", {
      value: { isElectron: true, invoke, on: vi.fn(() => () => {}) },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (window as { supermail?: unknown }).supermail;
  });

  it("collapses multiple waves totaling > 7 into a single grouped summary and clears prior banners", async () => {
    const { useAccountStore } = await import("@/stores/accountStore");
    useAccountStore.setState({
      accounts: [
        {
          id: "acc-proton",
          email: "alice@proton.me",
          displayName: "Alice",
          avatarUrl: null,
          isActive: true,
          provider: "imap",
        },
      ],
    });
    const { queueNewEmailNotification } = await import("./notificationManager");

    // Wave 1: 4 emails (<= 7) -> 4 individual notifications
    for (let i = 1; i <= 4; i++) {
      queueNewEmailNotification(`Sender ${i}`, `Subject ${i}`, `t-${i}`, "acc-proton");
    }
    await vi.advanceTimersByTimeAsync(2_500);

    const wave1Shows = invoke.mock.calls.filter(([cmd]) => cmd === "show_grouped_mail_notification");
    expect(wave1Shows).toHaveLength(4);
    expect(invoke).not.toHaveBeenCalledWith("clear_account_notifications", expect.anything());

    // Wave 2: 5 seconds later, 5 more emails arrive -> total 9 (> 7)
    // Should clear the prior 4 notifications and post ONE grouped summary for 9 emails
    await vi.advanceTimersByTimeAsync(5_000);
    for (let i = 5; i <= 9; i++) {
      queueNewEmailNotification(`Sender ${i}`, `Subject ${i}`, `t-${i}`, "acc-proton");
    }
    await vi.advanceTimersByTimeAsync(2_500);

    expect(invoke).toHaveBeenCalledWith("clear_account_notifications", { accountId: "acc-proton" });
    const allShows = invoke.mock.calls.filter(([cmd]) => cmd === "show_grouped_mail_notification");
    expect(allShows).toHaveLength(5); // 4 individual from wave 1 + 1 grouped summary
    expect(allShows[4][1]).toMatchObject({
      title: "alice@proton.me",
      body: "You have 9 new emails in account alice@proton.me",
      accountId: "acc-proton",
    });

    // Wave 3: 5 seconds later, 3 more emails arrive -> total 12 (> 7)
    // Should replace the earlier summary with a single summary for 12 emails
    await vi.advanceTimersByTimeAsync(5_000);
    for (let i = 10; i <= 12; i++) {
      queueNewEmailNotification(`Sender ${i}`, `Subject ${i}`, `t-${i}`, "acc-proton");
    }
    await vi.advanceTimersByTimeAsync(2_500);

    const afterWave3 = invoke.mock.calls.filter(([cmd]) => cmd === "show_grouped_mail_notification");
    expect(afterWave3).toHaveLength(6);
    expect(afterWave3[5][1]).toMatchObject({
      title: "alice@proton.me",
      body: "You have 12 new emails in account alice@proton.me",
      accountId: "acc-proton",
    });
  });
});
