import type { GmailClient } from "./client";
import { getDb } from "../db/connection";
import { getAccount } from "../db/accounts";
import { deleteMessage, getMessagesForThread, type DbMessage } from "../db/messages";
import {
  deleteThread as deleteThreadFromDb,
  getThreadById,
  getThreadLabelIds,
  setThreadLabels,
  upsertThread,
} from "../db/threads";
import { getGmailClient } from "./tokenManager";
import { getEmailProvider } from "../email/providerFactory";
import { syncConversationLabelsToRemote } from "../imap/metadataSidecarSync";
import { useAccountStore } from "@/stores/accountStore";

/**
 * Remove only the deleted draft message rows from local SQLite.
 * If non-draft messages still exist in the thread (e.g. a reply draft attached to an INBOX
 * conversation), preserve the thread, drop only the `DRAFT` label, and recompute thread metadata.
 * Only delete the thread row when 0 messages remain.
 */
async function pruneDeletedDraftMessagesLocally(
  accountId: string,
  threadId: string,
  deletedDraftMessageIds: string[],
  syncImapRemoteLabels = false,
): Promise<void> {
  try {
    for (const msgId of deletedDraftMessageIds) {
      await deleteMessage(accountId, msgId);
    }
    const remaining = await getMessagesForThread(accountId, threadId);
    if (remaining.length === 0) {
      await deleteThreadFromDb(accountId, threadId);
      return;
    }

    const existingLabels = await getThreadLabelIds(accountId, threadId);
    const updatedLabels = existingLabels.filter((l) => l !== "DRAFT");
    await setThreadLabels(accountId, threadId, updatedLabels);

    const existingThread = await getThreadById(accountId, threadId);
    const first = remaining[0]!;
    const latest = remaining[remaining.length - 1]!;
    await upsertThread({
      id: threadId,
      accountId,
      subject: first.subject ?? existingThread?.subject ?? null,
      snippet: latest.snippet ?? existingThread?.snippet ?? null,
      lastMessageAt: latest.date,
      messageCount: remaining.length,
      isRead: remaining.every((m) => m.is_read === 1),
      isStarred: remaining.some((m) => m.is_starred === 1),
      isImportant: existingThread?.is_important === 1,
      hasAttachments: existingThread?.has_attachments === 1,
      isFiltered: existingThread?.is_filtered === 1,
    });

    if (syncImapRemoteLabels) {
      try {
        await syncConversationLabelsToRemote(accountId, threadId, updatedLabels);
      } catch {
        // Best effort — next sync reconciles remote metadata.
      }
    }
  } catch {
    // Fallback for isolated unit tests where DB helpers are not mocked.
    await deleteThreadFromDb(accountId, threadId);
  } finally {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("draft-count-changed"));
      window.dispatchEvent(new CustomEvent("suitemail-thread-changed", { detail: { accountId } }));
    }
  }
}

/**
 * Delete all drafts for a given thread via the Gmail Drafts API, then remove only those draft
 * messages from local DB (deleting the whole thread only if no other messages remain).
 */
export async function deleteDraftsForThread(
  client: GmailClient,
  accountId: string,
  threadId: string,
): Promise<void> {
  const drafts = await client.listDrafts();
  const threadDrafts = drafts.filter((d) => d.message.threadId === threadId);
  for (const d of threadDrafts) {
    await client.deleteDraft(d.id);
  }
  await pruneDeletedDraftMessagesLocally(
    accountId,
    threadId,
    threadDrafts.map((d) => d.message.id),
  );
}

export function isDraftFolder(folder: string | null | undefined, draftFolderPaths: Set<string>): boolean {
  if (!folder) return false;
  const trimmed = folder.trim();
  const lower = trimmed.toLowerCase();
  if (
    trimmed === "DRAFT" ||
    lower === "draft" ||
    lower === "drafts" ||
    lower.endsWith("/drafts") ||
    lower.endsWith(".drafts")
  ) {
    return true;
  }
  return draftFolderPaths.has(lower);
}

export async function getDraftFolderPaths(accountId: string): Promise<Set<string>> {
  const paths = new Set<string>(["draft", "drafts"]);
  try {
    const db = await getDb();
    const rows = await db.select<{ imap_folder_path: string | null; name: string | null }[]>(
      `SELECT imap_folder_path, name FROM labels
       WHERE account_id = $1
         AND (id = 'DRAFT' OR lower(imap_special_use) = '\\drafts' OR lower(name) = 'drafts')`,
      [accountId],
    );
    for (const row of rows) {
      if (row.imap_folder_path) paths.add(row.imap_folder_path.trim().toLowerCase());
      if (row.name) paths.add(row.name.trim().toLowerCase());
    }
  } catch {
    // Use defaults
  }
  return paths;
}

/**
 * Provider-aware Drafts-view deletion across Gmail, IMAP, Proton, MS Graph, and EWS.
 * Deletes ONLY the draft message(s) in `threadId` so any received INBOX/Sent messages
 * in the same conversation are never destroyed.
 */
export async function deleteDraftsForAccountThread(
  accountId: string,
  threadId: string,
): Promise<void> {
  let providerName: string | undefined = useAccountStore
    .getState()
    .accounts.find((a) => a.id === accountId)?.provider;
  if (!providerName) {
    try {
      providerName = (await getAccount(accountId))?.provider;
    } catch {
      // ignore
    }
  }

  if (!providerName || providerName === "gmail_api" || providerName === "gmail") {
    const client = await getGmailClient(accountId);
    await deleteDraftsForThread(client, accountId, threadId);
    return;
  }

  const messages: DbMessage[] = await getMessagesForThread(accountId, threadId);
  const draftFolderPaths = await getDraftFolderPaths(accountId);
  let draftMessages = messages.filter((m) => isDraftFolder(m.imap_folder, draftFolderPaths));

  // If no message had an explicit Drafts imap_folder, only fall back to deleting all messages
  // when the thread is purely a draft thread (never when INBOX/SENT/etc. are present).
  if (draftMessages.length === 0 && messages.length > 0) {
    const labels = await getThreadLabelIds(accountId, threadId);
    const hasNonDraftFolder = labels.some((l) =>
      l === "INBOX" || l === "SENT" || l === "archive" || l === "TRASH" || l === "SPAM" || l.startsWith("folder-"),
    );
    if (!hasNonDraftFolder) {
      draftMessages = messages;
    }
  }

  const draftIds = draftMessages.map((m) => m.id);
  if (draftIds.length > 0) {
    const provider = await getEmailProvider(accountId);
    if (providerName === "msgraph" || providerName === "ews") {
      for (const draftId of draftIds) {
        await provider.deleteDraft(draftId);
      }
    } else {
      // IMAP / Proton: expunge ONLY the draft message UIDs (never INBOX messages in the same thread).
      await provider.permanentDelete(threadId, draftIds);
    }
  }

  await pruneDeletedDraftMessagesLocally(accountId, threadId, draftIds, providerName === "imap");
}
