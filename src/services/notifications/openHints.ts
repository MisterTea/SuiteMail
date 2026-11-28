/**
 * What a tapped notification told us about its thread. The loading screen shows it while the thread
 * itself is still being fetched, so the user sees what they tapped on.
 */
export interface NotificationThreadHint {
  subject?: string;
  fromAddress?: string;
}

const hints = new Map<string, NotificationThreadHint>();
const MAX_HINTS = 20;

function key(accountId: string, threadId: string): string {
  return JSON.stringify([accountId, threadId]);
}

export function rememberThreadHint(accountId: string, threadId: string, hint: NotificationThreadHint): void {
  const next: NotificationThreadHint = {};
  if (hint.subject?.trim()) next.subject = hint.subject.trim();
  if (hint.fromAddress?.trim()) next.fromAddress = hint.fromAddress.trim();
  if (!next.subject && !next.fromAddress) return;
  const k = key(accountId, threadId);
  hints.delete(k);
  hints.set(k, next);
  if (hints.size > MAX_HINTS) {
    const oldest = hints.keys().next().value;
    if (oldest !== undefined) hints.delete(oldest);
  }
}

export function getThreadHint(accountId: string, threadId: string): NotificationThreadHint | undefined {
  return hints.get(key(accountId, threadId));
}
