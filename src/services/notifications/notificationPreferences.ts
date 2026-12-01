import { getSetting, setSetting } from "../db/settings";

const MAIL_NOTIFICATION_SCHEDULE_PREFIX = "mail_notification_schedule:";
export const GMAIL_PUSH_SETTING_PREFIX = "gmail_push:";

const mailboxNotificationSettingKeys = [
  "notifications_enabled",
  "smart_notifications",
  "notify_categories",
] as const;

export type MailboxNotificationSetting = (typeof mailboxNotificationSettingKeys)[number];

export function isDeviceNotificationSetting(key: string): boolean {
  return key.startsWith(MAIL_NOTIFICATION_SCHEDULE_PREFIX)
    || key.startsWith(GMAIL_PUSH_SETTING_PREFIX)
    || mailboxNotificationSettingKeys.some((setting) => key === setting || key.startsWith(`${setting}:`));
}

async function getMailboxNotificationSetting(key: MailboxNotificationSetting, accountId?: string): Promise<string | null> {
  if (accountId) {
    const saved = await getSetting(`${key}:${accountId}`);
    if (saved != null) return saved;
  }
  return getSetting(key);
}

export function setMailboxNotificationSetting(accountId: string, key: MailboxNotificationSetting, value: string): Promise<void> {
  return setSetting(`${key}:${accountId}`, value);
}

export async function areMailboxNotificationsEnabled(accountId?: string): Promise<boolean> {
  return (await getMailboxNotificationSetting("notifications_enabled", accountId)) !== "false";
}

export async function getMailboxNotificationFilters(accountId: string): Promise<{ smart: boolean; categories: Set<string> }> {
  const [smart, categories] = await Promise.all([
    getMailboxNotificationSetting("smart_notifications", accountId),
    getMailboxNotificationSetting("notify_categories", accountId),
  ]);
  return {
    smart: smart !== "false",
    categories: new Set((categories ?? "Primary").split(",").map((category) => category.trim()).filter(Boolean)),
  };
}

export interface AccountNotificationPreferences {
  enabled: boolean;
  quiet: boolean;
  start: string;
  end: string;
  vipBypass: boolean;
  digest: boolean;
}

export const DEFAULT_NOTIFICATION_PREFERENCES: AccountNotificationPreferences = {
  enabled: true,
  quiet: false,
  start: "18:00",
  end: "09:00",
  vipBypass: true,
  digest: true,
};

const preferenceKey = (accountId: string) => MAIL_NOTIFICATION_SCHEDULE_PREFIX + accountId;

export async function getAccountNotificationPreferences(accountId: string): Promise<AccountNotificationPreferences> {
  const saved = await getSetting(preferenceKey(accountId));
  return saved ? { ...DEFAULT_NOTIFICATION_PREFERENCES, ...JSON.parse(saved) } : { ...DEFAULT_NOTIFICATION_PREFERENCES };
}

export const saveAccountNotificationPreferences = (accountId: string, value: AccountNotificationPreferences) =>
  setSetting(preferenceKey(accountId), JSON.stringify(value));

export function isDuringQuietHours(value: AccountNotificationPreferences, date = new Date()): boolean {
  if (!value.quiet || value.start === value.end) return false;
  const now = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  return value.start < value.end
    ? now >= value.start && now < value.end
    : now >= value.start || now < value.end;
}
