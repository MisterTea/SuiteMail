import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  getAccount: vi.fn(),
  ensureFreshToken: vi.fn(async () => "exchange-token"),
  setSetting: vi.fn(async () => {}),
  getAllSettings: vi.fn(async () => ({})),
  getFiltersForAccount: vi.fn(async () => []),
  getAllowlistForAccount: vi.fn(async () => []),
  readImageAllowlistSyncState: vi.fn(async () => null),
  saveSyncedImageAllowlist: vi.fn(async () => {}),
  readLocalMailRules: vi.fn(async () => []),
  readMailRuleSyncState: vi.fn(async () => ({ rules: null, quickStepsInitialized: true })),
  saveSyncedMailRules: vi.fn(async () => {}),
  dbSelect: vi.fn(async () => []),
  dbExecute: vi.fn(async () => {}),
  setThreadCategory: vi.fn(async () => {}),
  msgraphListFolders: vi.fn(),
  msgraphListFolderMessages: vi.fn(),
  msgraphCreateFolder: vi.fn(),
  msgraphCreateDraftMime: vi.fn(),
  msgraphMoveMessage: vi.fn(),
  msgraphDeleteMessage: vi.fn(),
  msgraphGetRaw: vi.fn(),
  ewsListFolders: vi.fn(),
  ewsListFolderMessages: vi.fn(),
  ewsCreateFolder: vi.fn(),
  ewsCreateDraftMime: vi.fn(),
  ewsMoveMessage: vi.fn(),
  ewsDeleteMessage: vi.fn(),
  ewsGetRaw: vi.fn(),
}));

vi.mock("../db/accounts", () => ({
  getAccount: mocks.getAccount,
  getAllAccounts: vi.fn(async () => []),
}));

vi.mock("../oauth/oauthTokenManager", () => ({
  ensureFreshToken: mocks.ensureFreshToken,
}));

vi.mock("../db/settings", () => ({
  getSetting: vi.fn(async () => null),
  setSetting: mocks.setSetting,
  getAllSettings: mocks.getAllSettings,
  addSettingChangeListener: vi.fn(),
}));

vi.mock("../db/filters", () => ({
  getFiltersForAccount: mocks.getFiltersForAccount,
  addFilterChangeListener: vi.fn(),
  notifyFilterChange: vi.fn(),
  withFilterWriteLock: <T,>(fn: () => Promise<T>) => fn(),
}));

vi.mock("../db/connection", () => ({
  getDb: vi.fn(async () => ({ select: mocks.dbSelect, execute: mocks.dbExecute })),
  withTransaction: <T,>(fn: (db: { select: typeof mocks.dbSelect; execute: typeof mocks.dbExecute }) => Promise<T>) =>
    fn({ select: mocks.dbSelect, execute: mocks.dbExecute }),
}));

vi.mock("../db/mailRuleChanges", () => ({
  addMailRuleChangeListener: vi.fn(),
  withMailRuleWriteLock: <T,>(fn: () => Promise<T>) => fn(),
}));

vi.mock("../db/imageAllowlist", () => ({
  addImageAllowlistChangeListener: vi.fn(),
  getAllowlistForAccount: mocks.getAllowlistForAccount,
  readImageAllowlistSyncState: mocks.readImageAllowlistSyncState,
  saveSyncedImageAllowlist: mocks.saveSyncedImageAllowlist,
}));

vi.mock("../sync/mailRuleSyncState", () => ({
  hasQuickStepHistory: () => false,
  isUnchangedMailRuleDefault: () => false,
  readLocalMailRules: mocks.readLocalMailRules,
  readMailRuleEntry: (r: unknown) => r,
  readMailRuleSyncState: mocks.readMailRuleSyncState,
  saveSyncedMailRules: mocks.saveSyncedMailRules,
}));

vi.mock("../db/threadCategories", () => ({
  setThreadCategory: mocks.setThreadCategory,
}));

vi.mock("./graphCommands", () => ({
  msgraphListFolders: mocks.msgraphListFolders,
  msgraphListFolderMessages: mocks.msgraphListFolderMessages,
  msgraphCreateFolder: mocks.msgraphCreateFolder,
  msgraphCreateDraftMime: mocks.msgraphCreateDraftMime,
  msgraphMoveMessage: mocks.msgraphMoveMessage,
  msgraphDeleteMessage: mocks.msgraphDeleteMessage,
  msgraphGetRaw: mocks.msgraphGetRaw,
}));

vi.mock("./ewsCommands", () => ({
  ewsListFolders: mocks.ewsListFolders,
  ewsListFolderMessages: mocks.ewsListFolderMessages,
  ewsCreateFolder: mocks.ewsCreateFolder,
  ewsCreateDraftMime: mocks.ewsCreateDraftMime,
  ewsMoveMessage: mocks.ewsMoveMessage,
  ewsDeleteMessage: mocks.ewsDeleteMessage,
  ewsGetRaw: mocks.ewsGetRaw,
}));

import { syncSettingsForAccount, supportsSettingsSidecarSync } from "../imap/settingsSidecarSync";
import { syncExchangeSidecarMetadata } from "../imap/metadataSidecarSync";

describe("Exchange (msgraph & ews) .settings and .metadata sync", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("enables settings sidecar sync for msgraph and ews accounts", () => {
    expect(supportsSettingsSidecarSync({ provider: "msgraph", imap_host: null })).toBe(true);
    expect(supportsSettingsSidecarSync({ provider: "ews", imap_host: null })).toBe(true);
  });

  it("syncs msgraph .settings/* across all time (receivedAfter=null) and .metadata with retention", async () => {
    mocks.getAccount.mockResolvedValue({
      id: "ms-1",
      email: "user@contoso.com",
      provider: "msgraph",
      imap_host: null,
      is_active: 1,
    });
    mocks.msgraphListFolders.mockResolvedValue([
      { id: "f-root", displayName: ".settings", parentFolderId: null },
      { id: "f-filters", displayName: "filters", parentFolderId: "f-root" },
      { id: "f-general", displayName: "general", parentFolderId: "f-root" },
      { id: "f-meta", displayName: ".metadata", parentFolderId: null },
    ]);
    mocks.msgraphListFolderMessages.mockImplementation(async (_token: string, folderId: string) => {
      if (folderId === "f-filters") {
        return [{
          id: "m-f1",
          subject: "SuperMail-Settings: filters",
          bodyContentType: "text",
          bodyContent: JSON.stringify({
            version: 1,
            updatedAt: 1700000000000,
            filters: [{ id: "flt-1", name: "Old Exchange Filter", isEnabled: true, criteria: {}, actions: {}, sortOrder: 0, createdAt: 1700000000 }],
            revisions: { "flt-1": 1 },
          }),
          receivedDateTime: "2020-01-01T00:00:00Z",
        }];
      }
      if (folderId === "f-general") {
        return [{
          id: "m-g1",
          subject: "SuperMail-Settings: general",
          bodyContentType: "text",
          bodyContent: JSON.stringify({ version: 1, updatedAt: 1700000000000, settings: { undo_send_delay_seconds: "20" } }),
          receivedDateTime: "2020-01-01T00:00:00Z",
        }];
      }
      if (folderId === "f-meta") {
        return [{
          id: "m-meta-1",
          subject: "SuperMail-Metadata",
          bodyContentType: "text",
          bodyContent: JSON.stringify({ conversationId: "conv-1", categories: ["Finance"] }),
          receivedDateTime: "2026-12-01T00:00:00Z",
        }];
      }
      return [];
    });

    const settingsResult = await syncSettingsForAccount("ms-1");
    expect(settingsResult).toEqual({ general: true, filters: true });
    expect(mocks.msgraphListFolderMessages).toHaveBeenCalledWith("exchange-token", "f-filters", null);
    expect(mocks.msgraphListFolderMessages).toHaveBeenCalledWith("exchange-token", "f-general", null);
    expect(mocks.setSetting).toHaveBeenCalledWith("undo_send_delay_seconds", "20", { skipNotify: true });

    const applied = await syncExchangeSidecarMetadata("ms-1", 30);
    expect(applied).toBe(1);
    expect(mocks.msgraphListFolderMessages).toHaveBeenCalledWith(
      "exchange-token",
      "f-meta",
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    );
    expect(mocks.setThreadCategory).toHaveBeenCalledWith("ms-1", "conv-1", "Finance", true);
  });

  it("syncs ews .settings/* across all time (receivedAfter=null) and .metadata with retention", async () => {
    mocks.getAccount.mockResolvedValue({
      id: "ews-1",
      email: "user@corp.example",
      provider: "ews",
      imap_host: null,
      is_active: 1,
    });
    mocks.ewsListFolders.mockResolvedValue([
      { id: "e-general", displayName: ".settings.general", parentFolderId: null },
      { id: "e-meta", displayName: ".metadata", parentFolderId: null },
    ]);
    mocks.ewsListFolderMessages.mockImplementation(async (_token: string, _anchor: string, folderId: string) => {
      if (folderId === "e-general") {
        return [{
          id: "ew-g1",
          subject: "SuperMail-Settings: general",
          bodyContentType: "text",
          bodyContent: JSON.stringify({ version: 1, updatedAt: 1700000000000, settings: { undo_send_delay_seconds: "12" } }),
        }];
      }
      if (folderId === "e-meta") {
        return [{
          id: "ew-m1",
          subject: "SuperMail-Metadata",
          bodyContentType: "text",
          bodyContent: JSON.stringify({ conversationId: "conv-ews", categories: ["Travel"] }),
        }];
      }
      return [];
    });

    const settingsResult = await syncSettingsForAccount("ews-1");
    expect(settingsResult).toEqual({ general: true, filters: false });
    expect(mocks.ewsListFolderMessages).toHaveBeenCalledWith("exchange-token", "user@corp.example", "e-general", null);

    const applied = await syncExchangeSidecarMetadata("ews-1", 14);
    expect(applied).toBe(1);
    expect(mocks.ewsListFolderMessages).toHaveBeenCalledWith(
      "exchange-token",
      "user@corp.example",
      "e-meta",
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    );
    expect(mocks.setThreadCategory).toHaveBeenCalledWith("ews-1", "conv-ews", "Travel", true);
  });
});
