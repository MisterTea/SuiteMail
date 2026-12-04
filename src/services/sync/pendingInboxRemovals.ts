/**
 * Tracks threads that have been optimistically removed from INBOX (e.g. via swipe-to-archive,
 * trash, spam, move, or permanent delete) while the server mutation is in flight and during a
 * short post-commit grace window.
 *
 * This prevents a concurrent or stale sync — or an in-flight list reload — from re-adding
 * the thread to INBOX before the archive/removal has settled on the server.
 */

export const PENDING_INBOX_REMOVAL_GRACE_MS = 15_000;

interface PendingEntry {
  inFlight: number;
  expiresAt: number | null;
  timer: ReturnType<typeof setTimeout> | null;
}

const entries = new Map<string, PendingEntry>();

function makeKey(accountId: string, threadId: string): string {
  return `${accountId}\0${threadId}`;
}

function clearTimer(entry: PendingEntry): void {
  if (entry.timer !== null) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
}

export function beginPendingInboxRemoval(accountId: string, threadId: string): void {
  const key = makeKey(accountId, threadId);
  const existing = entries.get(key);
  if (existing) {
    clearTimer(existing);
    existing.inFlight += 1;
    existing.expiresAt = null;
    return;
  }
  entries.set(key, { inFlight: 1, expiresAt: null, timer: null });
}

export function finishPendingInboxRemoval(
  accountId: string,
  threadId: string,
  outcome: "succeeded" | "queued" | "failed",
  graceMs = PENDING_INBOX_REMOVAL_GRACE_MS,
): void {
  const key = makeKey(accountId, threadId);
  const entry = entries.get(key);
  if (!entry) return;

  entry.inFlight = Math.max(0, entry.inFlight - 1);
  if (entry.inFlight > 0) return;

  clearTimer(entry);
  if (outcome === "failed" || graceMs <= 0) {
    entries.delete(key);
    return;
  }

  entry.expiresAt = Date.now() + graceMs;
  entry.timer = setTimeout(() => {
    const current = entries.get(key);
    if (current === entry && current.inFlight === 0) {
      entries.delete(key);
    }
  }, graceMs);
  if (typeof entry.timer === "object" && entry.timer !== null && "unref" in entry.timer) {
    (entry.timer as { unref?: () => void }).unref?.();
  }
}

export function clearPendingInboxRemoval(accountId: string, threadId: string): void {
  const key = makeKey(accountId, threadId);
  const entry = entries.get(key);
  if (!entry) return;
  clearTimer(entry);
  entries.delete(key);
}

export function isPendingInboxRemoval(accountId: string, threadId: string): boolean {
  const key = makeKey(accountId, threadId);
  const entry = entries.get(key);
  if (!entry) return false;
  if (entry.inFlight > 0) return true;
  if (entry.expiresAt !== null && Date.now() < entry.expiresAt) return true;
  clearTimer(entry);
  entries.delete(key);
  return false;
}

export function resetPendingInboxRemovals(): void {
  for (const entry of entries.values()) {
    clearTimer(entry);
  }
  entries.clear();
}
