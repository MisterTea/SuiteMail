import { getSetting, setSetting } from "../db/settings";

export const SHOW_FOLDERS_SETTING = "show_folders";

export function showFoldersSettingKey(accountId: string): string {
  return `${SHOW_FOLDERS_SETTING}:${accountId}`;
}

/**
 * Default folder visibility for a mailbox provider:
 * off for Gmail (which uses labels), on for all other server types (IMAP, Exchange, etc.).
 */
export function defaultShowFoldersForProvider(provider?: string | null): boolean {
  return provider !== "gmail" && provider !== "gmail_api";
}

/**
 * Read whether server folders should be shown for a mailbox on this device.
 * Stored under `show_folders:<accountId>`, which is intentionally omitted from
 * `SYNCED_GENERAL_SETTINGS` so it stays local to this device and is never synced.
 */
export async function getMailboxShowFolders(
  accountId: string,
  provider?: string | null,
): Promise<boolean> {
  const saved = await getSetting(showFoldersSettingKey(accountId));
  if (saved === "true") return true;
  if (saved === "false") return false;
  return defaultShowFoldersForProvider(provider);
}

export async function setMailboxShowFolders(
  accountId: string,
  show: boolean,
): Promise<void> {
  await setSetting(showFoldersSettingKey(accountId), show ? "true" : "false");
}
