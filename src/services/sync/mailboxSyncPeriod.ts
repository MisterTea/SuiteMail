import { getSetting, setSetting } from "../db/settings";

const SYNC_PERIOD_SETTING = "sync_period_days";

const IMAP_MONTH_NAMES = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
] as const;

/**
 * Format a Date as `DD-Mon-YYYY` for the IMAP SINCE search criterion (RFC 3501 §6.4.4).
 */
export function formatImapDate(date: Date): string {
  const day = date.getUTCDate();
  const month = IMAP_MONTH_NAMES[date.getUTCMonth()];
  const year = date.getUTCFullYear();
  return `${day}-${month}-${year}`;
}

/**
 * Compute a `DD-Mon-YYYY` SINCE date string for the given `daysBack` value.
 * Subtracts an extra day as a safety margin for timezone differences
 * (IMAP SINCE has date-only granularity, no time component).
 */
export function computeSinceDate(daysBack: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - daysBack - 1);
  return formatImapDate(date);
}

export async function getMailboxSyncPeriod(accountId: string): Promise<number> {
  const stored = await getSetting(`${SYNC_PERIOD_SETTING}:${accountId}`);
  const days = parseInt(stored ?? await getSetting(SYNC_PERIOD_SETTING) ?? "", 10);
  return days > 0 ? days : 365;
}

export async function setMailboxSyncPeriod(accountId: string, days: number): Promise<void> {
  await setSetting(`${SYNC_PERIOD_SETTING}:${accountId}`, String(days));
}
