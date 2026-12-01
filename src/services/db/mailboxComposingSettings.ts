import { getSetting, setSetting } from "./settings";

export const SEND_CHECKS = [
  { key: "send_check_attachment", label: "Missing attachment", description: "When your message refers to a file but has no attachment" },
  { key: "send_check_external", label: "External recipients", description: "When recipients use a different email domain from your From address" },
  { key: "send_check_reply_all", label: "Large Reply All", description: "When a Reply All goes to 10 or more people" },
] as const;

export const COMPOSING_DEFAULTS = {
  undo_send_delay_seconds: "5",
  send_and_archive: "false",
  default_reply_mode: "reply",
  mark_as_read_behavior: "instant",
  send_check_attachment: "true",
  send_check_external: "false",
  send_check_reply_all: "true",
};

export type ComposingSetting = keyof typeof COMPOSING_DEFAULTS;

export function isScopedComposingSetting(key: string): boolean {
  const separator = key.indexOf(":");
  return separator >= 0 && Object.prototype.hasOwnProperty.call(COMPOSING_DEFAULTS, key.slice(0, separator));
}

export async function getMailboxComposingSetting(accountId: string, key: ComposingSetting): Promise<string> {
  return (await getSetting(`${key}:${accountId}`)) ?? (await getSetting(key)) ?? COMPOSING_DEFAULTS[key];
}

export function setMailboxComposingSetting(accountId: string, key: ComposingSetting, value: string): Promise<void> {
  return setSetting(`${key}:${accountId}`, value);
}

export async function getMailboxReplyMode(accountId: string): Promise<"reply" | "replyAll"> {
  return (await getMailboxComposingSetting(accountId, "default_reply_mode")) === "replyAll" ? "replyAll" : "reply";
}
