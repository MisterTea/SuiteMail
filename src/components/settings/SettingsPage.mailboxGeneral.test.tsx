import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor, fireEvent } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  tab: "mailbox-general" as string,
  platform: "web",
  settings: {} as Record<string, string>,
  navigateToLabel: vi.fn(),
  navigateToSettings: vi.fn(),
  forceFullSync: vi.fn(async () => {}),
  triggerSync: vi.fn(async () => {}),
  resyncAccount: vi.fn(async () => {}),
  reauthorizeAccount: vi.fn(async () => {}),
  deleteAccount: vi.fn(async () => {}),
  getMetadataHistory: vi.fn(async (_accountId: string) => []),
  gmailPushEnabled: vi.fn(async (_accountId: string) => false),
  setGmailPushEnabled: vi.fn(async (_accountId: string, _enabled: boolean) => {}),
  getAccount: vi.fn(async (id: string) => ({
    id,
    email: id === "acc-2" ? "personal@example.com" : "work@example.com",
    provider: id === "acc-2" ? "imap" : "gmail_api",
    caldav_url: null,
    caldav_username: null,
    caldav_password: null,
  })),
  getAllowlistForAccount: vi.fn(async (accountId: string) =>
    accountId === "acc-1"
      ? [{ id: "a1", account_id: "acc-1", sender_address: "trusted@work.com" }]
      : [{ id: "a2", account_id: "acc-2", sender_address: "trusted@personal.com" }],
  ),
  addImageAllowlistChangeListener: vi.fn((_listener: (change: { accountId: string }) => void) => () => {}),
  removeFromAllowlist: vi.fn(async (_accountId: string, _address: string) => {}),
  getAliasesForAccount: vi.fn(async (accountId: string) =>
    accountId === "acc-1"
      ? [{ id: "al1", account_id: "acc-1", email: "alias@work.com", display_name: "Work Alias", is_primary: 1, is_default: 1, verification_status: "accepted" }]
      : [],
  ),
}));

vi.mock("@tanstack/react-router", () => ({
  useParams: () => ({ tab: mocks.tab }),
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: { getPlatform: () => mocks.platform },
  registerPlugin: vi.fn(() => ({})),
}));

vi.mock("@/hooks/useNativePhone", () => ({
  useNativePhone: () => false,
}));

vi.mock("@/platform", () => ({
  isElectron: () => false,
  platformInvoke: vi.fn(),
}));

vi.mock("@/router/navigate", () => ({
  navigateToLabel: (...args: unknown[]) => mocks.navigateToLabel(...args),
  navigateToSettings: (...args: unknown[]) => mocks.navigateToSettings(...args),
}));

vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (key: string) => mocks.settings[key] ?? null),
  setSetting: vi.fn(async (key: string, value: string) => {
    mocks.settings[key] = value;
  }),
  getSecureSetting: vi.fn(async (key: string) => mocks.settings[key] ?? null),
  setSecureSetting: vi.fn(async (key: string, value: string) => {
    mocks.settings[key] = value;
  }),
}));

vi.mock("@/services/db/accounts", () => ({
  deleteAccount: mocks.deleteAccount,
  getAllAccounts: vi.fn(async () => []),
  getAccount: mocks.getAccount,
  updateAccountCalDav: vi.fn(async () => {}),
}));

vi.mock("@/services/db/imageAllowlist", () => ({
  addImageAllowlistChangeListener: mocks.addImageAllowlistChangeListener,
  getAllowlistForAccount: mocks.getAllowlistForAccount,
  addToAllowlist: vi.fn(async () => {}),
  removeFromAllowlist: mocks.removeFromAllowlist,
}));

vi.mock("@/services/db/notificationVips", () => ({ getAllVipSenders: vi.fn(async () => []) }));
vi.mock("@/services/db/metadataHistory", () => ({
  getMetadataHistory: mocks.getMetadataHistory,
  getMetadataChangesPastHour: vi.fn(async () => []),
}));
vi.mock("@/services/gmail/mobileGmailPush", () => ({
  gmailPushEnabled: mocks.gmailPushEnabled,
  setGmailPushEnabled: mocks.setGmailPushEnabled,
}));
vi.mock("@/services/db/signatures", () => ({ getSignaturesForAccount: vi.fn(async () => []) }));
vi.mock("@/services/db/templates", () => ({ getTemplatesForAccount: vi.fn(async () => []) }));

vi.mock("@/services/db/sendAsAliases", () => ({
  getAliasesForAccount: mocks.getAliasesForAccount,
  setDefaultAlias: vi.fn(async () => {}),
  mapDbAlias: (row: {
    id: string;
    account_id: string;
    email: string;
    display_name: string | null;
    is_primary: number;
    is_default: number;
    verification_status: string;
  }) => ({
    id: row.id,
    accountId: row.account_id,
    email: row.email,
    displayName: row.display_name,
    isPrimary: row.is_primary === 1,
    isDefault: row.is_default === 1,
    verificationStatus: row.verification_status,
  }),
}));

vi.mock("@/services/gmail/tokenManager", () => ({
  removeClient: vi.fn(),
  reauthorizeAccount: mocks.reauthorizeAccount,
  getEnvGmailCredentials: vi.fn(() => undefined),
}));

vi.mock("@/services/gmail/syncManager", () => ({
  triggerSync: mocks.triggerSync,
  forceFullSync: mocks.forceFullSync,
  resyncAccount: mocks.resyncAccount,
}));

vi.mock("@/services/ai/providerManager", () => ({
  getActiveProviderName: vi.fn(async () => "claude"),
  isAiAvailable: vi.fn(async () => true),
  clearProviderClients: vi.fn(),
}));

vi.mock("@/services/ai/androidHostAi", () => ({
  isAndroidAiRuntime: () => false,
  isAndroidEmulator: vi.fn(async () => false),
  resolveOllamaServerUrl: vi.fn(async (url: string | null) => url ?? "http://localhost:11434"),
}));

vi.mock("@/services/ai/llamaServer", () => ({
  DEFAULT_PI_SERVER_URL: "http://127.0.0.1:8080",
  loadPiServerUrl: vi.fn(async () => "http://127.0.0.1:8080"),
  piServerPort: () => 8080,
}));

vi.mock("@/services/attachments/cacheManager", () => ({
  getCacheSize: vi.fn(async () => 0),
  clearAllCache: vi.fn(async () => {}),
}));

vi.mock("@/services/crypto/pgpService", () => ({
  getPgpIdentity: vi.fn(async () => null),
}));

vi.mock("@/services/calendar/autoDiscovery", () => ({
  discoverCalDavSettings: vi.fn(async () => ({})),
  testCalDavConnection: vi.fn(async () => ({ success: true, message: "ok" })),
}));

vi.mock("@/services/calendar/providerFactory", () => ({
  removeCalendarProvider: vi.fn(),
}));

vi.mock("@/services/db/pendingOperations", () => ({
  getPendingOpsCount: vi.fn(async (accountId: string) => accountId === "acc-1" ? 7 : 8),
  getFailedOpsCount: vi.fn(async (accountId: string) => accountId === "acc-1" ? 1 : 2),
  retryFailedOperations: vi.fn(async () => {}),
  clearFailedOperations: vi.fn(async () => {}),
}));

import { SettingsPage } from "./SettingsPage";
import { useAccountStore } from "@/stores/accountStore";
import { getSettingsGroup, SETTINGS_GROUPS } from "@/constants/settingsGroups";
import { clearFailedOperations, retryFailedOperations } from "@/services/db/pendingOperations";

describe("Mailbox General and Accounts settings reorganization", () => {
  beforeEach(() => {
    mocks.settings = {};
    mocks.platform = "web";
    vi.clearAllMocks();
    useAccountStore.setState({
      accounts: [
        { id: "acc-1", email: "work@example.com", displayName: "Work", avatarUrl: null, isActive: true, provider: "gmail_api" },
        { id: "acc-2", email: "personal@example.com", displayName: "Personal", avatarUrl: null, isActive: true, provider: "imap" },
      ],
      activeAccountId: "acc-1",
    });
  });

  it("sets mailbox-general as the first tab of Mailbox settings", () => {
    expect(SETTINGS_GROUPS.mailbox.firstTab).toBe("mailbox-general");
    expect(getSettingsGroup("mailbox-general")).toBe("mailbox");
  });

  it.each([
    ["general", "about", "About"],
    ["mailbox-general", "composing", "Composing"],
  ])("resets scroll when switching from %s to %s", async (from, to, heading) => {
    mocks.tab = from;
    const { rerender } = render(<SettingsPage />);
    const pane = screen.getByRole("heading", { name: "General", level: 2 }).closest(".overflow-y-auto")!;
    pane.scrollTop = 300;

    await act(async () => rerender(<SettingsPage />));
    expect(pane.scrollTop).toBe(300);

    mocks.tab = to;
    await act(async () => rerender(<SettingsPage />));
    expect(screen.getByRole("heading", { name: heading, level: 2 }).closest(".overflow-y-auto")!.scrollTop).toBe(0);
  });

  it("removes Trusted image senders from General settings > General", async () => {
    mocks.tab = "general";
    render(<SettingsPage />);
    expect(screen.getByRole("heading", { name: "General settings" })).toBeInTheDocument();
    expect(screen.queryByText(/Trusted image senders/i)).not.toBeInTheDocument();
    expect(screen.queryByText("Metadata & Audit History")).not.toBeInTheDocument();
  });

  it("keeps mailbox controls out of General > Accounts", () => {
    mocks.tab = "accounts";
    render(<SettingsPage />);
    expect(screen.getByRole("heading", { name: "General settings" })).toBeInTheDocument();
    expect(screen.queryByText("Mail Accounts")).not.toBeInTheDocument();
    expect(screen.queryByText("Send-As Aliases")).not.toBeInTheDocument();
    expect(screen.queryByText("Calendar (CalDAV)")).not.toBeInTheDocument();
    expect(screen.getByText("Address Book Sync (Google & CardDAV)")).toBeInTheDocument();
    expect(screen.getByText(/syncs contacts from all connected mailboxes/i)).toBeInTheDocument();
    expect(screen.queryByText("Sync Period")).not.toBeInTheDocument();
    expect(screen.queryByText("Sync & Offline")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sync now" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Full resync" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Faster Gmail Alerts" })).not.toBeInTheDocument();
  });

  it("runs sync actions for the selected mailbox", async () => {
    mocks.tab = "mailbox-general";
    render(<SettingsPage />);
    expect(screen.getByRole("heading", { name: "Sync Period" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Sync & Offline" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sync now" })).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /Check Work every 15 seconds/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Sync now" }));
    await waitFor(() => expect(mocks.triggerSync).toHaveBeenCalledExactlyOnceWith(["acc-1"]));

    act(() => useAccountStore.setState({ activeAccountId: "acc-2" }));
    fireEvent.click(screen.getByRole("button", { name: "Full resync" }));
    await waitFor(() => expect(mocks.forceFullSync).toHaveBeenCalledExactlyOnceWith(["acc-2"]));
  });

  it("saves different sync periods for each mailbox and falls back to the previous shared value", async () => {
    mocks.tab = "mailbox-general";
    mocks.settings["sync_period_days"] = "90";
    render(<SettingsPage />);

    const workPeriod = screen.getByRole("combobox", { name: "Sync emails from" });
    await waitFor(() => expect(workPeriod).toHaveValue("90"));
    fireEvent.change(workPeriod, { target: { value: "30" } });
    await waitFor(() => expect(workPeriod).toHaveValue("30"));
    expect(mocks.settings["sync_period_days:acc-1"]).toBe("30");

    act(() => useAccountStore.setState({ activeAccountId: "acc-2" }));
    const personalPeriod = screen.getByRole("combobox", { name: "Sync emails from" });
    await waitFor(() => expect(personalPeriod).toHaveValue("90"));
    fireEvent.change(personalPeriod, { target: { value: "180" } });
    await waitFor(() => expect(personalPeriod).toHaveValue("180"));
    expect(mocks.settings["sync_period_days:acc-2"]).toBe("180");
    expect(mocks.settings["sync_period_days"]).toBe("90");
  });

  it("shows offline counts and targets retry and clear for the selected mailbox", async () => {
    mocks.tab = "mailbox-general";
    render(<SettingsPage />);
    expect(await screen.findByText("7")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(retryFailedOperations).toHaveBeenCalledExactlyOnceWith("acc-1"));

    act(() => useAccountStore.setState({ activeAccountId: "acc-2" }));
    expect(await screen.findByText("8")).toBeInTheDocument();
    expect(screen.queryByText("7")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(clearFailedOperations).toHaveBeenCalledExactlyOnceWith("acc-2"));
  });

  it("displays the active mailbox as read-only and scopes General settings to it", async () => {
    mocks.tab = "mailbox-general";
    render(<SettingsPage />);

    expect(screen.getByRole("heading", { name: "Mailbox settings" })).toBeInTheDocument();
    expect(screen.getByRole("definition")).toHaveTextContent("work@example.com");
    expect(screen.queryByRole("combobox", { name: "Mailbox account" })).not.toBeInTheDocument();
    const search = await screen.findByRole("searchbox", { name: "Search trusted image senders" });
    await waitFor(() => expect(mocks.getAllowlistForAccount).toHaveBeenCalledWith("acc-1"));
    expect(screen.queryByText("trusted@work.com")).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: "trust" } });
    expect(await screen.findByText("trusted@work.com")).toBeInTheDocument();
    expect(await screen.findByText("Work Alias <alias@work.com>")).toBeInTheDocument();
    expect(screen.getByText("Metadata & Audit History")).toBeInTheDocument();
    expect(mocks.getMetadataHistory).toHaveBeenCalledWith("acc-1", { limit: 50 });
    expect(screen.queryByText("Calendar (CalDAV)")).not.toBeInTheDocument();

    // Trigger Re-Authorize for acc-1, verify Export MBOX on desktop and Danger section at bottom
    expect(screen.queryByRole("button", { name: "Resync" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Export MBOX" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Danger" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Re-Authorize" }));
    await waitFor(() => expect(mocks.reauthorizeAccount).toHaveBeenCalledWith("acc-1", "work@example.com"));

    act(() => useAccountStore.setState({ activeAccountId: "acc-2" }));
    expect(screen.getByRole("definition")).toHaveTextContent("personal@example.com");
    const personalSearch = await screen.findByRole("searchbox", { name: "Search trusted image senders" });
    expect(personalSearch).toHaveValue("");
    fireEvent.change(personalSearch, { target: { value: "trust" } });
    expect(await screen.findByText("trusted@personal.com")).toBeInTheDocument();
    expect(screen.queryByText("trusted@work.com")).not.toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Calendar (CalDAV)", level: 3 })).toBeInTheDocument();
    expect(mocks.getMetadataHistory).toHaveBeenCalledWith("acc-2", { limit: 50 });
  });

  it("hides Export MBOX on Android and iOS", () => {
    mocks.tab = "mailbox-general";
    mocks.platform = "android";
    const { unmount } = render(<SettingsPage />);
    expect(screen.getByRole("button", { name: "Re-Authorize" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Export MBOX" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Danger" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove" })).toBeInTheDocument();
    unmount();

    mocks.platform = "ios";
    render(<SettingsPage />);
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Export MBOX" })).not.toBeInTheDocument();
  });

  it("finds trusted senders by email prefix and removes a matching sender", async () => {
    mocks.tab = "mailbox-general";
    render(<SettingsPage />);
    const search = await screen.findByRole("searchbox", { name: "Search trusted image senders" });

    fireEvent.change(search, { target: { value: "work.com" } });
    expect(await screen.findByText("No matching trusted image senders.")).toBeInTheDocument();

    fireEvent.change(search, { target: { value: " TRuSt " } });
    const remove = await screen.findByRole("button", { name: "Remove trusted@work.com" });
    mocks.removeFromAllowlist.mockImplementationOnce(async (accountId) => {
      mocks.getAllowlistForAccount.mockResolvedValueOnce([]);
      mocks.addImageAllowlistChangeListener.mock.lastCall?.[0]({ accountId });
    });
    fireEvent.click(remove);

    expect(mocks.removeFromAllowlist).toHaveBeenCalledExactlyOnceWith("acc-1", "trusted@work.com");
    expect(await screen.findByText("No matching trusted image senders.")).toBeInTheDocument();
    expect(remove).not.toBeInTheDocument();
    expect(search).toHaveValue(" TRuSt ");
  });

  it("saves all composing preferences for the current mailbox and preserves legacy defaults for others", async () => {
    mocks.tab = "composing";
    mocks.settings.undo_send_delay_seconds = "10";
    render(<SettingsPage />);

    const undo = screen.getByRole("combobox", { name: "Undo send delay" });
    await waitFor(() => expect(undo).toBeEnabled());
    expect(undo).toHaveValue("10");
    fireEvent.change(undo, { target: { value: "30" } });
    fireEvent.change(screen.getByRole("combobox", { name: "Default reply action" }), { target: { value: "replyAll" } });
    fireEvent.change(screen.getByRole("combobox", { name: "Mark as read" }), { target: { value: "manual" } });
    for (const name of ["Send and archive", "Missing attachment", "External recipients", "Large Reply All"]) {
      fireEvent.click(screen.getByRole("switch", { name }));
    }

    await waitFor(() => expect(mocks.settings).toMatchObject({
      undo_send_delay_seconds: "10",
      "undo_send_delay_seconds:acc-1": "30",
      "default_reply_mode:acc-1": "replyAll",
      "mark_as_read_behavior:acc-1": "manual",
      "send_and_archive:acc-1": "true",
      "send_check_attachment:acc-1": "false",
      "send_check_external:acc-1": "true",
      "send_check_reply_all:acc-1": "false",
    }));

    act(() => useAccountStore.setState({ activeAccountId: "acc-2" }));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Undo send delay" })).toHaveValue("10"));
    expect(screen.getByRole("combobox", { name: "Default reply action" })).toHaveValue("reply");
    expect(screen.getByRole("combobox", { name: "Mark as read" })).toHaveValue("instant");
    expect(screen.getByRole("switch", { name: "Send and archive" })).not.toBeChecked();
  });

  it("shows faster alerts in Mailbox notifications only for the current Gmail account on Android", async () => {
    mocks.tab = "notifications";
    mocks.platform = "android";
    render(<SettingsPage />);

    const toggle = await screen.findByRole("switch", { name: "Faster Gmail alerts" });
    await waitFor(() => expect(toggle).toBeEnabled());
    fireEvent.click(toggle);
    expect(mocks.setGmailPushEnabled).toHaveBeenCalledExactlyOnceWith("acc-1", true);

    act(() => useAccountStore.setState({ activeAccountId: "acc-2" }));
    expect(screen.queryByRole("switch", { name: "Faster Gmail alerts" })).not.toBeInTheDocument();
    expect(mocks.gmailPushEnabled).toHaveBeenCalledExactlyOnceWith("acc-1");
  });

  it("shows Add trusted sender as a separate section below Trusted Image Senders", async () => {
    mocks.tab = "mailbox-general";
    render(<SettingsPage />);

    const trustedHeading = await screen.findByRole("heading", { name: "Trusted Image Senders" });
    const addHeading = screen.getByRole("heading", { name: "Add trusted sender" });
    expect(trustedHeading.compareDocumentPosition(addHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByLabelText("Trusted sender email address")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add sender" })).toBeInTheDocument();
  });

  it("hides Shortcuts tab and About Developer Tools on Android and iOS", async () => {
    for (const platform of ["android", "ios"] as const) {
      mocks.platform = platform;
      mocks.tab = "general";
      const { unmount } = render(<SettingsPage />);
      expect(screen.queryByRole("button", { name: "Shortcuts" })).not.toBeInTheDocument();
      unmount();

      mocks.tab = "about";
      const aboutView = render(<SettingsPage />);
      expect(screen.queryByRole("heading", { name: "Developer Tools" })).not.toBeInTheDocument();
      aboutView.unmount();
    }

    mocks.platform = "web";
    mocks.tab = "general";
    const { unmount } = render(<SettingsPage />);
    expect(screen.getByRole("button", { name: "Shortcuts" })).toBeInTheDocument();
    unmount();

    mocks.tab = "about";
    render(<SettingsPage />);
    expect(screen.getByRole("heading", { name: "Developer Tools" })).toBeInTheDocument();
  });

  it("keeps notification toggles and category filters independent across mailboxes", async () => {
    mocks.tab = "notifications";
    mocks.settings.notifications_enabled = "true";
    render(<SettingsPage />);

    const toggle = (name: string) => screen.findByRole("switch", { name });
    fireEvent.click(await screen.findByRole("button", { name: "Updates" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Updates" })).toHaveAttribute("aria-pressed", "true"));
    fireEvent.click(await toggle("Smart notifications"));
    await waitFor(() => expect(screen.getByRole("switch", { name: "Smart notifications" })).not.toBeChecked());
    fireEvent.click(await toggle("Enable notifications"));
    await waitFor(() => expect(screen.getByRole("switch", { name: "Enable notifications" })).not.toBeChecked());

    expect(mocks.settings).toMatchObject({
      notifications_enabled: "true",
      "notifications_enabled:acc-1": "false",
      "smart_notifications:acc-1": "false",
      "notify_categories:acc-1": "Primary,Updates",
    });

    act(() => useAccountStore.setState({ activeAccountId: "acc-2" }));
    expect(screen.getByRole("definition")).toHaveTextContent("personal@example.com");
    expect(await toggle("Enable notifications")).toBeChecked();
    expect(await toggle("Smart notifications")).toBeChecked();
    expect(screen.getByRole("button", { name: "Updates" })).toHaveAttribute("aria-pressed", "false");
  });

  it("exits settings to the remaining mailbox's inbox when removing a mailbox", async () => {
    mocks.tab = "mailbox-general";
    const openAddAccount = vi.fn();
    window.addEventListener("suitemail-open-add-account", openAddAccount);
    try {
      render(<SettingsPage />);
      fireEvent.click(screen.getByRole("button", { name: "Remove" }));

      await waitFor(() => expect(mocks.deleteAccount).toHaveBeenCalledExactlyOnceWith("acc-1"));
      expect(useAccountStore.getState().activeAccountId).toBe("acc-2");
      expect(mocks.navigateToLabel).toHaveBeenCalledExactlyOnceWith("inbox");
      expect(openAddAccount).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("suitemail-open-add-account", openAddAccount);
    }
  });

  it("exits settings and opens Add Account when removing the last mailbox", async () => {
    mocks.tab = "mailbox-general";
    useAccountStore.setState({
      accounts: [
        { id: "cal-1", email: "cal@example.com", displayName: "Cal", avatarUrl: null, isActive: true, provider: "caldav" },
        { id: "acc-1", email: "work@example.com", displayName: "Work", avatarUrl: null, isActive: true, provider: "gmail_api" },
      ],
      activeAccountId: "acc-1",
    });
    const openAddAccount = vi.fn();
    window.addEventListener("suitemail-open-add-account", openAddAccount);
    try {
      render(<SettingsPage />);
      fireEvent.click(screen.getByRole("button", { name: "Remove" }));

      await waitFor(() => expect(mocks.deleteAccount).toHaveBeenCalledExactlyOnceWith("acc-1"));
      expect(mocks.navigateToLabel).toHaveBeenCalledExactlyOnceWith("inbox");
      expect(openAddAccount).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("suitemail-open-add-account", openAddAccount);
    }
  });

  it("stays in settings when removing a calendar-only CalDAV account", async () => {
    mocks.tab = "accounts";
    useAccountStore.setState({
      accounts: [
        { id: "acc-1", email: "work@example.com", displayName: "Work", avatarUrl: null, isActive: true, provider: "gmail_api" },
        { id: "cal-1", email: "cal@example.com", displayName: "Cal", avatarUrl: null, isActive: true, provider: "caldav" },
      ],
      activeAccountId: "acc-1",
    });
    const openAddAccount = vi.fn();
    window.addEventListener("suitemail-open-add-account", openAddAccount);
    try {
      render(<SettingsPage />);
      fireEvent.click(screen.getByRole("button", { name: "Remove" }));

      await waitFor(() => expect(mocks.deleteAccount).toHaveBeenCalledExactlyOnceWith("cal-1"));
      expect(mocks.navigateToLabel).not.toHaveBeenCalled();
      expect(openAddAccount).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("suitemail-open-add-account", openAddAccount);
    }
  });
});
