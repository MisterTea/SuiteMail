import { triggerSync } from "./syncManager";

export const MANUAL_MAIL_REFRESH_EVENT = "suitemail-manual-mail-refresh";

export async function refreshMail(accountIds: string[]): Promise<void> {
  window.dispatchEvent(new CustomEvent(MANUAL_MAIL_REFRESH_EVENT, { detail: accountIds }));
  await triggerSync(accountIds);
}
