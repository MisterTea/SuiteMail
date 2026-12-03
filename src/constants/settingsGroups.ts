export const SETTINGS_GROUPS = {
  general: { label: "General", firstTab: "general" },
  mailbox: { label: "Mailbox", firstTab: "mailbox-general" },
} as const;

const mailboxTabs = new Set(["mailbox-general", "notifications", "composing", "labels", "mail-rules", "people", "mailbox-ai"]);

export function getSettingsGroup(tab?: string): keyof typeof SETTINGS_GROUPS {
  return tab && mailboxTabs.has(tab) ? "mailbox" : "general";
}
