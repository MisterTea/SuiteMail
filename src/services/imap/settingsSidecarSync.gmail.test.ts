import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  getAccount: vi.fn(),
  getAllSettings: vi.fn(async () => ({})),
  setSetting: vi.fn(async () => {}),
  getFiltersForAccount: vi.fn(async () => []),
  getAllowlistForAccount: vi.fn(async () => []),
  readImageAllowlistSyncState: vi.fn(async () => null),
  saveSyncedImageAllowlist: vi.fn(async () => {}),
  readLocalMailRules: vi.fn(async () => []),
  readMailRuleSyncState: vi.fn(async () => ({ rules: null, quickStepsInitialized: true })),
  saveSyncedMailRules: vi.fn(async () => {}),
  dbSelect: vi.fn(async () => []),
  dbExecute: vi.fn(async () => {}),
  getUnsyncedLedgerEntries: vi.fn(async () => []),
  markLedgerEntriesSynced: vi.fn(async () => {}),
  recordMetadataLedgerEntry: vi.fn(async () => {}),
  gmailClient: {
    listLabels: vi.fn(),
    createLabel: vi.fn(),
    listMessages: vi.fn(),
    getMessages: vi.fn(),
    getMessage: vi.fn(),
    insertMessage: vi.fn(),
    trashMessage: vi.fn(),
  },
}));

vi.mock("../db/accounts", () => ({
  getAccount: mocks.getAccount,
  getAllAccounts: vi.fn(async () => []),
}));

vi.mock("../db/settings", () => ({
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

vi.mock("../gmail/tokenManager", () => ({
  getGmailClient: vi.fn(async () => mocks.gmailClient),
}));

vi.mock("../db/metadataHistory", () => ({
  getUnsyncedLedgerEntries: mocks.getUnsyncedLedgerEntries,
  markLedgerEntriesSynced: mocks.markLedgerEntriesSynced,
  recordMetadataLedgerEntry: mocks.recordMetadataLedgerEntry,
  markMetadataChangeReverted: vi.fn(async () => {}),
}));

import {
  syncSettingsForAccount,
  supportsSettingsSidecarSync,
  uploadGeneralSettingsForAccount,
  clearGeneralSettingsSyncCache,
} from "./settingsSidecarSync";
import { syncGmailSidecarMetadata, syncPendingDeepEmailInspectionMetadata } from "./metadataSidecarSync";

function b64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

describe("Gmail API .settings sidecar sync", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearGeneralSettingsSyncCache();
    mocks.getAccount.mockResolvedValue({
      id: "gmail-1",
      email: "user@gmail.com",
      provider: "gmail_api",
      imap_host: null,
      is_active: 1,
    });
  });

  it("enables settings sidecar sync for gmail_api accounts", () => {
    expect(supportsSettingsSidecarSync({ provider: "gmail_api", imap_host: null })).toBe(true);
    expect(supportsSettingsSidecarSync({ provider: "imap", imap_host: "imap.example.com" })).toBe(true);
    expect(supportsSettingsSidecarSync({ provider: "sandbox", imap_host: null })).toBe(false);
  });

  it("downloads all .settings/filters and .settings/general messages across all time without any date filter", async () => {
    mocks.gmailClient.listLabels.mockResolvedValue({
      labels: [
        { id: "lbl-root", name: ".settings" },
        { id: "lbl-filters", name: ".settings/filters" },
        { id: "lbl-general", name: ".settings/general" },
      ],
    });

    mocks.gmailClient.listMessages.mockImplementation(async ({ labelIds }: { labelIds?: string[] }) => {
      if (labelIds?.[0] === "lbl-filters") return { messages: [{ id: "m-old-filter", threadId: "t-f" }] };
      if (labelIds?.[0] === "lbl-general") return { messages: [{ id: "m-old-general", threadId: "t-g" }] };
      return { messages: [] };
    });

    const filtersPayload = JSON.stringify({
      version: 1,
      updatedAt: 1700000000000,
      filters: [
        {
          id: "f1",
          name: "Old Filter From Years Ago",
          isEnabled: true,
          criteria: { from: "alerts@example.com" },
          actions: { archive: true },
          sortOrder: 0,
          createdAt: 1700000000,
        },
      ],
      revisions: { f1: 1 },
    });
    const generalPayload = JSON.stringify({
      version: 1,
      updatedAt: 1700000000000,
      settings: { undo_send_delay_seconds: "15" },
    });

    mocks.gmailClient.getMessages.mockImplementation(async (ids: string[]) => {
      const map = new Map();
      if (ids.includes("m-old-filter")) {
        map.set("m-old-filter", {
          id: "m-old-filter",
          threadId: "t-f",
          labelIds: ["lbl-filters"],
          snippet: "",
          historyId: "1",
          internalDate: "1500000000000", // years ago
          payload: {
            mimeType: "text/plain",
            headers: [{ name: "Subject", value: "SuperMail-Settings: filters" }],
            body: { data: b64(filtersPayload) },
          },
        });
      }
      if (ids.includes("m-old-general")) {
        map.set("m-old-general", {
          id: "m-old-general",
          threadId: "t-g",
          labelIds: ["lbl-general"],
          snippet: "",
          historyId: "2",
          internalDate: "1500000000000", // years ago
          payload: {
            mimeType: "text/plain",
            headers: [{ name: "Subject", value: "SuiteMail General Settings" }],
            body: { data: b64(generalPayload) },
          },
        });
      }
      return map;
    });

    const result = await syncSettingsForAccount("gmail-1");

    expect(result).toEqual({ general: true, filters: true });
    // Verify listMessages was NEVER called with a date query (q / after:)
    for (const [params] of mocks.gmailClient.listMessages.mock.calls) {
      expect(params.q).toBeUndefined();
    }
    expect(mocks.setSetting).toHaveBeenCalledWith("undo_send_delay_seconds", "15", { skipNotify: true });
    expect(mocks.dbExecute).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO filter_rules"),
      expect.arrayContaining(["f1", "gmail-1", "Old Filter From Years Ago"]),
    );
  });

  it("pulls Gmail .metadata within retention window and pushes evaluate_smart_labels entries", async () => {
    mocks.gmailClient.listLabels.mockResolvedValue({
      labels: [{ id: "lbl-meta", name: ".metadata" }],
    });
    const evalEntry = {
      id: "ev-1",
      conversationId: "thread-1",
      timestamp: 1700000000000,
      action: "evaluate_smart_labels",
      messageId: "msg-1",
      responses: [{ ruleId: "r1", labelId: "L1", description: "Receipts", matches: true, matchedCriteria: false, response: "Yes" }],
    };
    mocks.gmailClient.listMessages.mockResolvedValue({
      messages: [{ id: "m-meta-1", threadId: "t-meta" }],
    });
    mocks.gmailClient.getMessages.mockResolvedValue(new Map([
      ["m-meta-1", {
        id: "m-meta-1",
        threadId: "t-meta",
        labelIds: ["lbl-meta"],
        snippet: "",
        historyId: "1",
        internalDate: "1700000000000",
        payload: {
          mimeType: "text/plain",
          headers: [{ name: "Subject", value: "SuperMail-Metadata-Ledger: deep-email-inspection" }],
          body: { data: b64(JSON.stringify(evalEntry)) },
        },
      }],
    ]));

    const applied = await syncGmailSidecarMetadata("gmail-1", 30);
    expect(applied).toBe(1);
    expect(mocks.gmailClient.listMessages).toHaveBeenCalledWith(
      expect.objectContaining({ labelIds: ["lbl-meta"], q: expect.stringMatching(/^after:\d{4}\/\d{1,2}\/\d{1,2}$/) }),
    );
    expect(mocks.recordMetadataLedgerEntry).toHaveBeenCalledWith(
      expect.objectContaining({ id: "ev-1", accountId: "gmail-1", conversationId: "thread-1", syncedToImap: true }),
    );

    mocks.getUnsyncedLedgerEntries
      .mockResolvedValueOnce([{ id: "ev-2", entry_jsonl: JSON.stringify({ ...evalEntry, id: "ev-2" }) }])
      .mockResolvedValueOnce([]);
    mocks.gmailClient.insertMessage.mockResolvedValue({ id: "inserted-1" });

    await syncPendingDeepEmailInspectionMetadata("gmail-1");
    expect(mocks.gmailClient.insertMessage).toHaveBeenCalledWith(expect.any(String), ["lbl-meta"]);
    expect(mocks.markLedgerEntriesSynced).toHaveBeenCalledWith(["ev-2"]);
  });

  it("skips uploading identical general settings snapshots after sync or prior upload", async () => {
    mocks.gmailClient.listLabels.mockResolvedValue({
      labels: [
        { id: "lbl-root", name: ".settings" },
        { id: "lbl-general", name: ".settings/general" },
      ],
    });
    mocks.gmailClient.listMessages.mockImplementation(async ({ labelIds }: { labelIds?: string[] }) => {
      if (labelIds?.[0] === "lbl-general") return { messages: [{ id: "m-gen-1", threadId: "t-g" }] };
      return { messages: [] };
    });
    const generalPayload = JSON.stringify({
      version: 1,
      updatedAt: 1700000000000,
      settings: { undo_send_delay_seconds: "5", block_remote_images: "true" },
    });
    mocks.gmailClient.getMessages.mockResolvedValue(new Map([
      ["m-gen-1", {
        id: "m-gen-1",
        threadId: "t-g",
        labelIds: ["lbl-general"],
        snippet: "",
        historyId: "1",
        internalDate: "1700000000000",
        payload: {
          mimeType: "text/plain",
          headers: [{ name: "Subject", value: "SuperMail-Settings: general" }],
          body: { data: b64(generalPayload) },
        },
      }],
    ]));
    mocks.gmailClient.insertMessage.mockResolvedValue({ id: "m-gen-2" });
    mocks.gmailClient.trashMessage.mockResolvedValue({});

    // Pull remote general settings
    await syncSettingsForAccount("gmail-1");

    // Attempting to upload the exact same syncable settings (plus device-local keys) is skipped
    await uploadGeneralSettingsForAccount("gmail-1", {
      undo_send_delay_seconds: "5",
      block_remote_images: "true",
      theme: "dark", // device-local, ignored in canonical comparison
    });
    expect(mocks.gmailClient.insertMessage).not.toHaveBeenCalled();

    // Changing a synced setting DOES upload once
    await uploadGeneralSettingsForAccount("gmail-1", {
      undo_send_delay_seconds: "10",
      block_remote_images: "true",
    });
    expect(mocks.gmailClient.insertMessage).toHaveBeenCalledTimes(1);

    // Repeating the same upload again is skipped
    await uploadGeneralSettingsForAccount("gmail-1", {
      undo_send_delay_seconds: "10",
      block_remote_images: "true",
    });
    expect(mocks.gmailClient.insertMessage).toHaveBeenCalledTimes(1);
  });
});
