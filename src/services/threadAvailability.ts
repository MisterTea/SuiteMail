import { getAccount } from "./db/accounts";
import { getThreadForReading } from "./db/threadForReading";

/**
 * "ready": the thread is stored locally and visible. "gone": the server no longer has it
 * (deleted, or the account's sync completed without it appearing).
 */
export type ThreadAvailability = "ready" | "gone";

/** Make a stored but never-filtered thread show in mail lists. Best effort: the thread itself is readable regardless. */
async function makeVisible(accountId: string, threadId: string): Promise<void> {
  try {
    const { filterStoredThread } = await import("./gmail/sync");
    await filterStoredThread(accountId, threadId);
  } catch (err) {
    console.warn("Could not filter thread opened from a notification:", err);
  }
}

/**
 * Make sure a thread that something deep-linked to (a tapped notification) is in the local database and
 * visible in mail lists, fetching just that thread when it isn't there yet.
 *
 * - Already stored: filters it if the sync never did, then resolves "ready" without any network call.
 * - Gmail: threads.get for this one thread, stored through the normal pipeline (parsing, labels, categories, filters).
 * - Other providers: prioritize this mailbox's sync and look again.
 *
 * Throws when the fetch fails (offline, auth, quota) so the caller can offer a retry.
 */
export async function ensureThreadAvailable(accountId: string, threadId: string): Promise<ThreadAvailability> {
  const initial = await getThreadForReading(accountId, threadId);
  if (initial) {
    if (!initial.is_filtered) {
      console.info(`[notifications] Thread ${threadId} was stored but not filtered; filtering it now`);
      await makeVisible(accountId, initial.id);
    }
    return "ready";
  }
  console.info(`[notifications] Thread ${threadId} is not stored yet; fetching it`);
  const startedAt = Date.now();

  const account = await getAccount(accountId);
  if (!account) throw new Error("This account is no longer set up");

  if (account.provider === "gmail_api") {
    const [{ getGmailClient }, { storeThreadBodies }] = await Promise.all([import("./gmail/tokenManager"), import("./gmail/sync")]);
    const client = await getGmailClient(accountId);
    // Returns 0 (and removes any local copy) when the server no longer has the thread.
    const stored = await storeThreadBodies(client, accountId, [threadId]);
    if (stored === 0) {
      console.info(`[notifications] Thread ${threadId} no longer exists on the server (${Date.now() - startedAt}ms)`);
      return "gone";
    }
  } else {
    const { syncMailboxForOpen } = await import("./gmail/syncManager");
    await syncMailboxForOpen(accountId);
  }

  const after = await getThreadForReading(accountId, threadId);
  if (!after) {
    console.info(`[notifications] Thread ${threadId} still not stored after fetching (${Date.now() - startedAt}ms)`);
    return "gone";
  }
  if (!after.is_filtered) await makeVisible(accountId, after.id);
  console.info(`[notifications] Thread ${threadId} stored and visible (${Date.now() - startedAt}ms)`);
  return "ready";
}
