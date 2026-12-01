import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor, fireEvent } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  tab: "mailbox-general" as string,
  settings: {} as Record<string, string>,
  navigateToSettings: vi.fn(),
  forceFullSync: vi.fn(async () => {}),
  resyncAccount: vi.fn(async () => {}),
  reauthorizeAccount: vi.fn(async () => {}),
  deleteAccount: vi.fn(async () => {}),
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
  Capacitor: { getPlatform: () => "web" },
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
  navigateToLabel: vi.fn(),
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
  addImageAllowlistChangeListener: () => () => {},
  getAllowlistForAccount: mocks.getAllowlistForAccount,
  addToAllowlist: vi.fn(async () => {}),
  removeFromAllowlist: vi.fn(async () => {}),
}));

vi.mock("@/services/db/notificationVips", () => ({ getAllVipSenders: vi.fn(async () => []) }));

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
  FAST_MAIL_SETTING: "fast_mail_sync",
  setFastMailSync: vi.fn(async () => {}),
  triggerSync: vi.fn(async () => {}),
  forceFullSync: mocks.forceFullSync,
  resyncAccount: mocks.resyncAccount,
}));

vi.mock("@/services/ai/providerManager", () => ({
  getActiveProviderName: vi.fn(async () => "claude"),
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
  getPendingOpsCount: vi.fn(async () => 0),
  getFailedOpsCount: vi.fn(async () => 0),
  retryFailedOperations: vi.fn(async () => {}),
  clearFailedOperations: vi.fn(async () => {}),
}));

import { SettingsPage } from "./SettingsPage";
import { useAccountStore } from "@/stores/accountStore";
import { getSettingsGroup, SETTINGS_GROUPS } from "@/constants/settingsGroups";

describe("Mailbox General and Accounts settings reorganization", () => {
  beforeEach(() => {
    mocks.settings = {};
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

  it("removes Trusted image senders from General settings > General", async () => {
    mocks.tab = "general";
    render(<SettingsPage />);
    expect(screen.getByRole("heading", { name: "General settings" })).toBeInTheDocument();
    expect(screen.queryByText(/Trusted image senders/i)).not.toBeInTheDocument();
  });

  it("removes Mail Accounts, Send-As Aliases, and Calendar from General > Accounts and updates Full resync", async () => {
    mocks.tab = "accounts";
    render(<SettingsPage />);
    expect(screen.getByRole("heading", { name: "General settings" })).toBeInTheDocument();
    expect(screen.queryByText("Mail Accounts")).not.toBeInTheDocument();
    expect(screen.queryByText("Send-As Aliases")).not.toBeInTheDocument();
    expect(screen.queryByText("Calendar (CalDAV)")).not.toBeInTheDocument();
    expect(screen.getByText("Re-sync all mailboxes from scratch")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Full resync" }));
    await waitFor(() => {
      expect(mocks.forceFullSync).toHaveBeenCalledWith(["acc-1", "acc-2"]);
    });
  });

  it("displays the active mailbox as read-only and scopes General settings to it", async () => {
    mocks.tab = "mailbox-general";
    render(<SettingsPage />);

    expect(screen.getByRole("heading", { name: "Mailbox settings" })).toBeInTheDocument();
    expect(screen.getByRole("definition")).toHaveTextContent("work@example.com");
    expect(screen.queryByRole("combobox", { name: "Mailbox account" })).not.toBeInTheDocument();
    expect(await screen.findByText("trusted@work.com")).toBeInTheDocument();
    expect(await screen.findByText("Work Alias <alias@work.com>")).toBeInTheDocument();
    expect(screen.queryByText("Calendar (CalDAV)")).not.toBeInTheDocument();

    // Trigger Resync and Re-authorize for acc-1
    fireEvent.click(screen.getByRole("button", { name: "Resync" }));
    await waitFor(() => expect(mocks.resyncAccount).toHaveBeenCalledWith("acc-1"));
    fireEvent.click(screen.getByRole("button", { name: "Re-authorize" }));
    await waitFor(() => expect(mocks.reauthorizeAccount).toHaveBeenCalledWith("acc-1", "work@example.com"));

    act(() => useAccountStore.setState({ activeAccountId: "acc-2" }));
    expect(screen.getByRole("definition")).toHaveTextContent("personal@example.com");
    expect(await screen.findByText("trusted@personal.com")).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Calendar (CalDAV)", level: 3 })).toBeInTheDocument();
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
});
