import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  defaultShowFoldersForProvider,
  getMailboxShowFolders,
  setMailboxShowFolders,
  showFoldersSettingKey,
} from "./mailboxFolderVisibility";
import { isDeviceSetting } from "../imap/deviceSettings";
import { getSetting, setSetting } from "../db/settings";

vi.mock("../db/settings", () => ({
  getSetting: vi.fn(),
  setSetting: vi.fn(),
}));

describe("mailboxFolderVisibility", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("defaults to off for Gmail and on for all other server types", () => {
    expect(defaultShowFoldersForProvider("gmail")).toBe(false);
    expect(defaultShowFoldersForProvider("gmail_api")).toBe(false);
    expect(defaultShowFoldersForProvider("imap")).toBe(true);
    expect(defaultShowFoldersForProvider("ews")).toBe(true);
    expect(defaultShowFoldersForProvider("msgraph")).toBe(true);
    expect(defaultShowFoldersForProvider("sandbox")).toBe(true);
  });

  it("keeps the per-mailbox show_folders setting strictly device-local (not synced)", () => {
    expect(isDeviceSetting(showFoldersSettingKey("acc-1"))).toBe(true);
  });

  it("reads saved overrides and falls back to provider defaults", async () => {
    vi.mocked(getSetting).mockResolvedValueOnce(null);
    expect(await getMailboxShowFolders("g1", "gmail_api")).toBe(false);

    vi.mocked(getSetting).mockResolvedValueOnce("true");
    expect(await getMailboxShowFolders("g1", "gmail_api")).toBe(true);

    vi.mocked(getSetting).mockResolvedValueOnce(null);
    expect(await getMailboxShowFolders("i1", "imap")).toBe(true);

    vi.mocked(getSetting).mockResolvedValueOnce("false");
    expect(await getMailboxShowFolders("i1", "imap")).toBe(false);
  });

  it("persists boolean values as strings under show_folders:<accountId>", async () => {
    await setMailboxShowFolders("acc-1", true);
    expect(setSetting).toHaveBeenCalledWith("show_folders:acc-1", "true");

    await setMailboxShowFolders("acc-1", false);
    expect(setSetting).toHaveBeenCalledWith("show_folders:acc-1", "false");
  });
});
