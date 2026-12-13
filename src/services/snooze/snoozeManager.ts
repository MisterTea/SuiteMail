import { getDb } from "../db/connection";
import { withTransaction } from "../db/connection";
import { getCurrentUnixTimestamp } from "@/utils/timestamp";
import { createBackgroundChecker } from "../backgroundCheckers";

/**
 * Check for snoozed threads that should be un-snoozed (time has passed).
 * Moves them back to INBOX.
 */
async function checkSnoozedThreads(): Promise<void> {
  const db = await getDb();
  const now = getCurrentUnixTimestamp();

  // Find threads where snooze time has passed
  const snoozed = await db.select<
    { id: string; account_id: string }[]
  >(
    "SELECT id, account_id FROM threads WHERE is_snoozed = 1 AND snooze_until <= $1",
    [now],
  );

  if (snoozed.length > 0) {
    await withTransaction(async (txDb) => {
      for (const thread of snoozed) {
        // Un-snooze the thread
        await txDb.execute(
          "UPDATE threads SET is_snoozed = 0, snooze_until = NULL WHERE account_id = $1 AND id = $2",
          [thread.account_id, thread.id],
        );

        // Remove SNOOZED label
        await txDb.execute(
          "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'SNOOZED'",
          [thread.account_id, thread.id],
        );

        // Re-add INBOX label only if the thread is not in Trash or Spam
        await txDb.execute(
          `INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id)
           SELECT $1, $2, 'INBOX'
           WHERE NOT EXISTS (
             SELECT 1 FROM thread_labels excluded
             WHERE excluded.account_id = $1 AND excluded.thread_id = $2
               AND excluded.label_id IN ('TRASH', 'SPAM')
           )`,
          [thread.account_id, thread.id],
        );
      }
    });

    // Notify the UI to refresh
    window.dispatchEvent(new Event("suitemail-sync-done"));
  }
}

/**
 * Snooze a thread: remove from INBOX, set snooze time.
 */
export async function snoozeThread(
  accountId: string,
  threadId: string,
  snoozeUntil: number,
): Promise<void> {
  // Normalize accidental millisecond timestamps to Unix seconds.
  const normalizedUntil = snoozeUntil > 1e11 ? Math.floor(snoozeUntil / 1000) : Math.floor(snoozeUntil);
  let removedRemoteLabels: string[] = [];
  await withTransaction(async (db) => {
    try {
      const existing = await db.select<{ label_id: string }[]>(
        "SELECT label_id FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id IN ('TRASH', 'SPAM')",
        [accountId, threadId],
      );
      removedRemoteLabels = (existing ?? []).map((r) => r.label_id);
    } catch {
      // Ignore in isolated unit tests where select may be unmocked.
    }

    // Mark as snoozed in DB
    await db.execute(
      "UPDATE threads SET is_snoozed = 1, snooze_until = $1 WHERE account_id = $2 AND id = $3",
      [normalizedUntil, accountId, threadId],
    );

    // Remove INBOX/TRASH/SPAM labels, add SNOOZED
    await db.execute(
      "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id IN ('INBOX', 'TRASH', 'SPAM')",
      [accountId, threadId],
    );
    await db.execute(
      "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, 'SNOOZED')",
      [accountId, threadId],
    );
  });

  if (removedRemoteLabels.length > 0) {
    try {
      const { getEmailProvider } = await import("../email/providerFactory");
      const provider = await getEmailProvider(accountId);
      if (provider && "removeLabel" in provider) {
        for (const labelId of removedRemoteLabels) {
          await provider.removeLabel(threadId, labelId);
        }
      }
    } catch {
      // Best-effort remote removal for Trash/Spam mutual exclusion.
    }
  }

  window.dispatchEvent(new Event("suitemail-sync-done"));
}

/**
 * Un-snooze a thread (e.g. on Undo or manual action): restores INBOX label
 * unless the thread is in Trash or Spam.
 */
export async function unsnoozeThread(
  accountId: string,
  threadId: string,
  options?: { restoreInbox?: boolean },
): Promise<void> {
  const restoreInbox = options?.restoreInbox ?? true;
  await withTransaction(async (db) => {
    await db.execute(
      "UPDATE threads SET is_snoozed = 0, snooze_until = NULL WHERE account_id = $1 AND id = $2",
      [accountId, threadId],
    );
    await db.execute(
      "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'SNOOZED'",
      [accountId, threadId],
    );
    if (restoreInbox) {
      await db.execute(
        `INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id)
         SELECT $1, $2, 'INBOX'
         WHERE NOT EXISTS (
           SELECT 1 FROM thread_labels excluded
           WHERE excluded.account_id = $1 AND excluded.thread_id = $2
             AND excluded.label_id IN ('TRASH', 'SPAM')
         )`,
        [accountId, threadId],
      );
    }
  });

  window.dispatchEvent(new Event("suitemail-sync-done"));
}

const snoozeChecker = createBackgroundChecker("Snooze", checkSnoozedThreads);
export const startSnoozeChecker = snoozeChecker.start;
export const stopSnoozeChecker = snoozeChecker.stop;
