import { getSetting, setSetting } from "../db/settings";

const SYNC_PERIOD_SETTING = "sync_period_days";

export async function getMailboxSyncPeriod(accountId: string): Promise<number> {
  const stored = await getSetting(`${SYNC_PERIOD_SETTING}:${accountId}`);
  const days = parseInt(stored ?? await getSetting(SYNC_PERIOD_SETTING) ?? "", 10);
  return days > 0 ? days : 365;
}

export async function setMailboxSyncPeriod(accountId: string, days: number): Promise<void> {
  await setSetting(`${SYNC_PERIOD_SETTING}:${accountId}`, String(days));
}
