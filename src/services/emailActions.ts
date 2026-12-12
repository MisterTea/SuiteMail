import { isIOSLocalDraft, removeIOSDraft } from "@/services/draft/iosDrafts";
import { isIOS } from "@/platform/ios";
import { isPhoneViewport } from "@/utils/viewport";
import { useUIStore } from "@/stores/uiStore";
import { useThreadStore } from "@/stores/threadStore";
import { useToastStore } from "@/stores/toastStore";
import { getAccount } from "@/services/db/accounts";
import { GMAIL_PERMANENT_DELETE_UNAVAILABLE } from "@/services/email/types";
import { getEmailProvider } from "@/services/email/providerFactory";
import { enqueuePendingOperation } from "@/services/db/pendingOperations";
import { classifyError } from "@/utils/networkErrors";
import { getDb } from "@/services/db/connection";
import { navigateToThread, navigateBack, getSelectedThreadId } from "@/router/navigate";
import {
  beginPendingInboxRemoval,
  clearPendingInboxRemoval,
  finishPendingInboxRemoval,
} from "@/services/sync/pendingInboxRemovals";
import {
  focusMailListThread,
  focusedListThreadId,
  getVisibleThreadIds,
  threadIdAfterRemoval,
} from "@/services/mailListCursor";

// ---------------------------------------------------------------------------
// Action types
// ---------------------------------------------------------------------------

export type EmailAction =
  | { type: "archive"; threadId: string; messageIds: string[] }
  | { type: "trash"; threadId: string; messageIds: string[] }
  | { type: "permanentDelete"; threadId: string; messageIds: string[] }
  | {
      type: "markRead";
      threadId: string;
      messageIds: string[];
      read: boolean;
    }
  | {
      type: "star";
      threadId: string;
      messageIds: string[];
      starred: boolean;
    }
  | {
      type: "spam";
      threadId: string;
      messageIds: string[];
      isSpam: boolean;
    }
  | {
      type: "moveToFolder";
      threadId: string;
      messageIds: string[];
      folderPath: string;
    }
  | { type: "addLabel"; threadId: string; labelId: string }
  | { type: "removeLabel"; threadId: string; labelId: string }
  | {
      type: "sendMessage";
      rawBase64Url: string;
      threadId?: string;
    }
  | {
      type: "createDraft";
      rawBase64Url: string;
      threadId?: string;
    }
  | {
      type: "updateDraft";
      draftId: string;
      rawBase64Url: string;
      threadId?: string;
    }
  | { type: "deleteDraft"; draftId: string };

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

export interface ActionResult {
  success: boolean;
  queued?: boolean;
  error?: string;
  data?: unknown;
}

// ---------------------------------------------------------------------------
// Optimistic UI helpers
// ---------------------------------------------------------------------------

function getNextThreadId(currentId: string): string | null {
  // Only auto-advance if the removed thread is the one being viewed or focused.
  const selectedId = getSelectedThreadId();
  if (selectedId !== currentId && focusedListThreadId() !== currentId) return null;
  const visible = getVisibleThreadIds();
  if (visible.includes(currentId)) return threadIdAfterRemoval(visible, currentId);
  const { threads } = useThreadStore.getState();
  return threadIdAfterRemoval(threads.map((thread) => thread.id), currentId);
}

/**
 * Remove a thread from the list (archive, trash, snooze, move, ...) and keep the reading pane in
 * sync. The viewed thread lives in the route, not just the store, so removing it from the store
 * alone leaves the pane showing it. When the removed thread is the one being viewed: on phones go
 * back to the list; on desktop advance to the next (else previous) thread, or close the pane if
 * the list is now empty.
 */
export function removeThreadAndAdvance(threadId: string, accountId?: string): void {
  const nextId = getNextThreadId(threadId);
  const selectedId = getSelectedThreadId();
  const wasViewed =
    selectedId === threadId ||
    (accountId !== undefined && selectedId === JSON.stringify([accountId, threadId]));
  useThreadStore.getState().removeThread(threadId);
  if (!wasViewed) return;
  if (isPhoneViewport()) {
    if (wasViewed) navigateBack();
  } else if (nextId) {
    navigateToThread(nextId);
    focusMailListThread(nextId);
  } else {
    navigateBack();
  }
}

function applyOptimisticUpdate(accountId: string, action: EmailAction): void {
  const store = useThreadStore.getState();
  switch (action.type) {
    case "archive":
    case "trash":
    case "permanentDelete":
    case "spam":
    case "moveToFolder": {
      removeThreadAndAdvance(action.threadId, accountId);
      break;
    }
    case "markRead":
      store.updateThread(action.threadId, { isRead: action.read });
      break;
    case "star":
      store.updateThread(action.threadId, { isStarred: action.starred });
      break;
    case "addLabel":
    case "removeLabel":
    case "sendMessage":
    case "createDraft":
    case "updateDraft":
    case "deleteDraft":
      // No universal optimistic update for these
      break;
  }
}

function revertOptimisticUpdate(action: EmailAction): void {
  const store = useThreadStore.getState();
  switch (action.type) {
    case "markRead":
      store.updateThread(action.threadId, { isRead: !action.read });
      break;
    case "star":
      store.updateThread(action.threadId, { isStarred: !action.starred });
      break;
    // For removes (archive/trash/spam/move), we can't easily restore the thread
    // to the list from here. The next sync will fix it.
    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// Local DB updates (so offline reads reflect changes)
// ---------------------------------------------------------------------------

async function applyLocalDbUpdate(
  accountId: string,
  action: EmailAction,
): Promise<void> {
  const db = await getDb();
  switch (action.type) {
    case "markRead":
      await db.execute(
        "UPDATE threads SET is_read = $1 WHERE account_id = $2 AND id = $3",
        [action.read ? 1 : 0, accountId, action.threadId],
      );
      await db.execute(
        "UPDATE messages SET is_read = $1 WHERE account_id = $2 AND thread_id = $3",
        [action.read ? 1 : 0, accountId, action.threadId],
      );
      break;
    case "star":
      await db.execute(
        "UPDATE threads SET is_starred = $1 WHERE account_id = $2 AND id = $3",
        [action.starred ? 1 : 0, accountId, action.threadId],
      );
      if (action.starred) {
        await db.execute(
          "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, 'STARRED')",
          [accountId, action.threadId],
        );
      } else {
        await db.execute(
          "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'STARRED'",
          [accountId, action.threadId],
        );
      }
      break;
    case "archive":
      await db.execute(
        "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'INBOX'",
        [accountId, action.threadId],
      );
      break;
    case "trash":
      await db.execute(
        "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'INBOX'",
        [accountId, action.threadId],
      );
      await db.execute(
        "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, 'TRASH')",
        [accountId, action.threadId],
      );
      break;
    case "permanentDelete":
      await db.execute(
        "DELETE FROM threads WHERE account_id = $1 AND id = $2",
        [accountId, action.threadId],
      );
      break;
    case "spam":
      if (action.isSpam) {
        await db.execute(
          "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'INBOX'",
          [accountId, action.threadId],
        );
        await db.execute(
          "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, 'SPAM')",
          [accountId, action.threadId],
        );
      } else {
        await db.execute(
          "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'SPAM'",
          [accountId, action.threadId],
        );
        await db.execute(
          "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, 'INBOX')",
          [accountId, action.threadId],
        );
      }
      break;
    case "addLabel":
      await db.execute(
        "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, $3)",
        [accountId, action.threadId, action.labelId],
      );
      break;
    case "removeLabel":
      await db.execute(
        "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = $3",
        [accountId, action.threadId, action.labelId],
      );
      break;
    case "moveToFolder": {
      const labelId = action.folderPath.split("/").pop() ?? action.folderPath;
      await db.execute(
        "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'INBOX'",
        [accountId, action.threadId],
      );
      await db.execute(
        "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, $3)",
        [accountId, action.threadId, labelId],
      );
      break;
    }
    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// Core execution
// ---------------------------------------------------------------------------

function getResourceId(action: EmailAction): string {
  if ("threadId" in action && action.threadId) return action.threadId;
  if ("draftId" in action) return action.draftId;
  return crypto.randomUUID();
}

function actionToParams(action: EmailAction): Record<string, unknown> {
  // Strip the type field — it's stored separately as operation_type
  const { type: _, ...rest } = action;
  return rest;
}

async function executeViaProvider(
  accountId: string,
  action: EmailAction,
): Promise<unknown> {
  const provider = await getEmailProvider(accountId);
  switch (action.type) {
    case "archive":
      return provider.archive(action.threadId, action.messageIds);
    case "trash":
      return provider.trash(action.threadId, action.messageIds);
    case "permanentDelete":
      return provider.permanentDelete(action.threadId, action.messageIds);
    case "markRead":
      return provider.markRead(
        action.threadId,
        action.messageIds,
        action.read,
      );
    case "star":
      return provider.star(
        action.threadId,
        action.messageIds,
        action.starred,
      );
    case "spam":
      return provider.spam(
        action.threadId,
        action.messageIds,
        action.isSpam,
      );
    case "moveToFolder":
      return provider.moveToFolder(
        action.threadId,
        action.messageIds,
        action.folderPath,
      );
    case "addLabel":
      return provider.addLabel(action.threadId, action.labelId);
    case "removeLabel":
      return provider.removeLabel(action.threadId, action.labelId);
    case "sendMessage":
      return provider.sendMessage(action.rawBase64Url, action.threadId);
    case "createDraft":
      return provider.createDraft(action.rawBase64Url, action.threadId);
    case "updateDraft":
      return provider.updateDraft(
        action.draftId,
        action.rawBase64Url,
        action.threadId,
      );
    case "deleteDraft":
      return provider.deleteDraft(action.draftId);
  }
}

function getInboxRemovalThreadId(action: EmailAction): string | null {
  switch (action.type) {
    case "archive":
    case "trash":
    case "permanentDelete":
    case "moveToFolder":
      return action.threadId;
    case "spam":
      return action.isSpam ? action.threadId : null;
    default:
      return null;
  }
}

function getInboxRestoreThreadId(action: EmailAction): string | null {
  if (action.type === "addLabel" && action.labelId === "INBOX") {
    return action.threadId;
  }
  if (action.type === "spam" && !action.isSpam) {
    return action.threadId;
  }
  return null;
}

function shouldClearThreadNotifications(action: EmailAction): boolean {
  return (
    action.type === "archive" ||
    (action.type === "markRead" && action.read) ||
    (action.type === "removeLabel" && action.labelId === "INBOX")
  );
}

async function clearNotificationsForAction(
  accountId: string,
  action: EmailAction,
): Promise<void> {
  if (!shouldClearThreadNotifications(action) || !("threadId" in action) || !action.threadId) {
    return;
  }
  try {
    const [{ Capacitor }, { clearThreadNotifications }] = await Promise.all([
      import("@capacitor/core"),
      import("@/services/notifications/notificationManager"),
    ]);
    const platform = Capacitor.getPlatform();
    if (platform !== "android" && platform !== "ios") {
      await clearThreadNotifications(accountId, action.threadId);
      return;
    }

    const messageRefs: { id: string; imap_folder?: string | null; imap_uid?: number | null }[] = [];
    const seenIds = new Set<string>();
    try {
      const db = await getDb();
      const rows = await db.select<{
        id: string;
        imap_folder?: string | null;
        imap_uid?: number | null;
      }[]>(
        "SELECT id, imap_folder, imap_uid FROM messages WHERE account_id = $1 AND thread_id = $2",
        [accountId, action.threadId],
      );
      for (const row of rows ?? []) {
        if (row?.id) seenIds.add(row.id);
        messageRefs.push(row);
      }
    } catch {
      // Ignore if DB is unavailable or mocked without select in unit tests.
    }
    if ("messageIds" in action) {
      for (const id of action.messageIds) {
        if (id && !seenIds.has(id)) {
          seenIds.add(id);
          messageRefs.push({ id });
        }
      }
    }
    await clearThreadNotifications(
      accountId,
      action.threadId,
      messageRefs.length > 0 ? messageRefs : undefined,
    );
  } catch {
    // Best-effort notification cleanup should never fail the email action.
  }
}

export async function executeEmailAction(
  accountId: string,
  action: EmailAction,
): Promise<ActionResult> {
  if (action.type === "permanentDelete" && (await getAccount(accountId))?.provider === "gmail_api") {
    return { success: false, error: GMAIL_PERMANENT_DELETE_UNAVAILABLE };
  }

  const inboxRestoreThreadId = getInboxRestoreThreadId(action);
  if (inboxRestoreThreadId) {
    clearPendingInboxRemoval(accountId, inboxRestoreThreadId);
  }

  const inboxRemovalThreadId = getInboxRemovalThreadId(action);
  if (inboxRemovalThreadId) {
    beginPendingInboxRemoval(accountId, inboxRemovalThreadId);
  }

  let removalOutcome: "succeeded" | "queued" | "failed" = "failed";
  try {
    // 1. Optimistic UI update
    applyOptimisticUpdate(accountId, action);
    void clearNotificationsForAction(accountId, action);

    // 2. Local DB update
    try {
      await applyLocalDbUpdate(accountId, action);
      if (typeof window !== "undefined" && "threadId" in action) {
        window.dispatchEvent(new Event("suitemail-thread-changed"));
      }
    } catch (err) {
      console.warn("Local DB update failed:", err);
    }

    // 3. If offline, queue
    const iosSend = action.type === "sendMessage" && isIOS();
    if (!useUIStore.getState().isOnline) {
      if (iosSend) return { success: false, error: "You’re offline. Your message is saved in Drafts." };
      await enqueuePendingOperation(
        accountId,
        action.type,
        getResourceId(action),
        actionToParams(action),
      );
      removalOutcome = "queued";
      return { success: true, queued: true };
    }

    // 4. Try online execution
    try {
      const data = await executeViaProvider(accountId, action);
      removalOutcome = "succeeded";
      return { success: true, data };
    } catch (err) {
      const classified = classifyError(err);

      if (classified.isRetryable) {
        if (iosSend) return { success: false, error: "Delivery couldn’t be confirmed. Check Sent before trying again. Your draft is saved." };
        // Queue for retry
        await enqueuePendingOperation(
          accountId,
          action.type,
          getResourceId(action),
          actionToParams(action),
        );
        removalOutcome = "queued";
        return { success: true, queued: true };
      }

      // Permanent error — revert optimistic update
      revertOptimisticUpdate(action);
      console.error(`Email action ${action.type} failed permanently:`, err);
      return { success: false, error: classified.message };
    }
  } finally {
    if (inboxRemovalThreadId) {
      finishPendingInboxRemoval(accountId, inboxRemovalThreadId, removalOutcome);
    }
  }
}

// ---------------------------------------------------------------------------
// Execute a queued operation (used by queue processor)
// ---------------------------------------------------------------------------

export async function executeQueuedAction(
  accountId: string,
  operationType: string,
  params: Record<string, unknown>,
): Promise<void> {
  if (operationType === "permanentDelete" && (await getAccount(accountId))?.provider === "gmail_api") {
    throw new Error(GMAIL_PERMANENT_DELETE_UNAVAILABLE);
  }
  const action = { ...params, type: operationType } as EmailAction;
  const inboxRemovalThreadId = getInboxRemovalThreadId(action);
  if (inboxRemovalThreadId) {
    beginPendingInboxRemoval(accountId, inboxRemovalThreadId);
  }
  let succeeded = false;
  try {
    await executeViaProvider(accountId, action);
    succeeded = true;
  } finally {
    if (inboxRemovalThreadId) {
      finishPendingInboxRemoval(accountId, inboxRemovalThreadId, succeeded ? "succeeded" : "failed");
    }
  }
}

// ---------------------------------------------------------------------------
// Convenience wrappers
// ---------------------------------------------------------------------------

export function archiveThread(
  accountId: string,
  threadId: string,
  messageIds: string[],
): Promise<ActionResult> {
  const store = useThreadStore.getState();
  const candidate = store?.threadMap?.get
    ? store.threadMap.get(threadId)
    : store?.threads?.find((t) => t.id === threadId);
  const thread = candidate?.accountId === accountId ? candidate : undefined;

  try {
    useToastStore.getState().showToast({
      message: "Conversation archived",
      action: {
        label: "Undo",
        onClick: async () => {
          clearPendingInboxRemoval(accountId, threadId);
          useToastStore.getState().dismissToast();
          if (thread) {
            const currentStore = useThreadStore.getState();
            if (currentStore?.threads && !currentStore.threads.some((t) => t.id === threadId)) {
              const newThreads = [thread, ...currentStore.threads];
              const newMap = currentStore.threadMap ? new Map(currentStore.threadMap).set(threadId, thread) : undefined;
              useThreadStore.setState({
                threads: newThreads,
                ...(newMap ? { threadMap: newMap } : {}),
              });
            }
          }
          try {
            const db = await getDb();
            await db.execute(
              "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, 'INBOX')",
              [accountId, threadId],
            );
            if (typeof window !== "undefined") {
              window.dispatchEvent(new Event("suitemail-thread-changed"));
            }
            const provider = await getEmailProvider(accountId);
            if (provider && "addLabel" in provider) {
              await provider.addLabel(threadId, "INBOX");
            }
          } catch (err) {
            console.warn("Undo archive failed:", err);
          }
        },
      },
    });
  } catch {
    // ignore
  }

  return executeEmailAction(accountId, {
    type: "archive",
    threadId,
    messageIds,
  });
}

export function trashThread(
  accountId: string,
  threadId: string,
  messageIds: string[],
): Promise<ActionResult> {
  const store = useThreadStore.getState();
  const candidate = store?.threadMap?.get
    ? store.threadMap.get(threadId)
    : store?.threads?.find((t) => t.id === threadId);
  const thread = candidate?.accountId === accountId ? candidate : undefined;

  try {
    useToastStore.getState().showToast({
      message: "Moved to Trash",
      action: thread
        ? {
            label: "Undo",
            onClick: async () => {
              clearPendingInboxRemoval(accountId, threadId);
              useToastStore.getState().dismissToast();
              const currentStore = useThreadStore.getState();
              if (currentStore?.threads && !currentStore.threads.some((t) => t.id === threadId)) {
                const newThreads = [thread, ...currentStore.threads];
                const newMap = currentStore.threadMap ? new Map(currentStore.threadMap).set(threadId, thread) : undefined;
                useThreadStore.setState({
                  threads: newThreads,
                  ...(newMap ? { threadMap: newMap } : {}),
                });
              }
              try {
                const db = await getDb();
                await db.execute(
                  "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'TRASH'",
                  [accountId, threadId],
                );
                await db.execute(
                  "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, 'INBOX')",
                  [accountId, threadId],
                );
                const provider = await getEmailProvider(accountId);
                if (provider && "removeLabel" in provider && "addLabel" in provider) {
                  await provider.removeLabel(threadId, "TRASH");
                  await provider.addLabel(threadId, "INBOX");
                }
              } catch (err) {
                console.warn("Undo trash failed:", err);
              }
            },
          }
        : undefined,
    });
  } catch {
    // ignore
  }

  return executeEmailAction(accountId, {
    type: "trash",
    threadId,
    messageIds,
  });
}

export async function permanentDeleteThread(
  accountId: string,
  threadId: string,
  messageIds: string[],
): Promise<ActionResult> {
  const result = await executeEmailAction(accountId, {
    type: "permanentDelete",
    threadId,
    messageIds,
  });
  if (!result.success) return result;

  try {
    useToastStore.getState().showToast({
      message: "Permanently deleted",
    });
  } catch {
    // ignore
  }
  return result;
}

export function markThreadRead(
  accountId: string,
  threadId: string,
  messageIds: string[],
  read: boolean,
): Promise<ActionResult> {
  if (!read && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("suitemail-explicit-unread", {detail:threadId}));
  }
  return executeEmailAction(accountId, {
    type: "markRead",
    threadId,
    messageIds,
    read,
  });
}

export function starThread(
  accountId: string,
  threadId: string,
  messageIds: string[],
  starred: boolean,
): Promise<ActionResult> {
  return executeEmailAction(accountId, {
    type: "star",
    threadId,
    messageIds,
    starred,
  });
}

export function spamThread(
  accountId: string,
  threadId: string,
  messageIds: string[],
  isSpam: boolean,
): Promise<ActionResult> {
  return executeEmailAction(accountId, {
    type: "spam",
    threadId,
    messageIds,
    isSpam,
  });
}

export function moveThread(
  accountId: string,
  threadId: string,
  messageIds: string[],
  folderPath: string,
): Promise<ActionResult> {
  return executeEmailAction(accountId, {
    type: "moveToFolder",
    threadId,
    messageIds,
    folderPath,
  });
}

export function addThreadLabel(
  accountId: string,
  threadId: string,
  labelId: string,
): Promise<ActionResult> {
  return executeEmailAction(accountId, {
    type: "addLabel",
    threadId,
    labelId,
  });
}

export function removeThreadLabel(
  accountId: string,
  threadId: string,
  labelId: string,
): Promise<ActionResult> {
  return executeEmailAction(accountId, {
    type: "removeLabel",
    threadId,
    labelId,
  });
}

export async function sendEmail(
  accountId: string,
  rawBase64Url: string,
  threadId?: string,
): Promise<ActionResult> {
  const result = await executeEmailAction(accountId, {
    type: "sendMessage",
    rawBase64Url,
    threadId,
  });

  // Notify the UI to refresh (so sent message appears in Sent folder)
  if (result.success) {
    window.dispatchEvent(new Event("suitemail-sync-done"));
  }

  return result;
}

export function createDraft(
  accountId: string,
  rawBase64Url: string,
  threadId?: string,
): Promise<ActionResult> {
  return executeEmailAction(accountId, {
    type: "createDraft",
    rawBase64Url,
    threadId,
  });
}

export function updateDraft(
  accountId: string,
  draftId: string,
  rawBase64Url: string,
  threadId?: string,
): Promise<ActionResult> {
  return executeEmailAction(accountId, {
    type: "updateDraft",
    draftId,
    rawBase64Url,
    threadId,
  });
}

export function deleteDraft(
  accountId: string,
  draftId: string,
): Promise<ActionResult> {
  if (isIOS() && isIOSLocalDraft(draftId)) {
    return removeIOSDraft(accountId, draftId).then(() => ({ success: true }));
  }
  return executeEmailAction(accountId, { type: "deleteDraft", draftId });
}
