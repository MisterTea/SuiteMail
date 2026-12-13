import { getAccount, clearAccountHistoryId, updateAccountSyncState } from "../db/accounts";
import { getDb, withTransaction } from "../db/connection";
import { upsertLabel, getLabelsForAccount } from "../db/labels";
import { deleteMessage, getMessagesForThread, upsertMessage } from "../db/messages";
import { deleteThread, getThreadById, getThreadLabelIds, setThreadLabels, upsertThread } from "../db/threads";
import { upsertAttachment } from "../db/attachments";
import { getPendingOpsForResource } from "../db/pendingOperations";
import { getMailboxSyncPeriod } from "../sync/mailboxSyncPeriod";
import { addEmail } from "../filters/filterEngine";
import { ensureFreshToken } from "../oauth/oauthTokenManager";
import { isSettingsFolder, isSidecarFolder } from "../imap/folderMapper";
import { syncSettingsForAccount } from "../imap/settingsSidecarSync";
import {
  syncExchangeSidecarMetadata,
  syncPendingDeepEmailInspectionMetadata,
} from "../imap/metadataSidecarSync";
import { takeIOSBackgroundPage } from "@/platform/ios";
import {
  isDeltaExpired,
  msgraphListFolders,
  msgraphSyncPage,
  type GraphSyncPage,
} from "./graphCommands";
import {
  categoryLabelId,
  categoryNameFromLabelId,
  graphMessageToStored,
  labelIdForFolder,
  mapGraphFolder,
  receivedAfterIso,
  type GraphStoredMessage,
} from "./graphModel";

async function freshToken(accountId: string): Promise<string> {
  const account = await getAccount(accountId);
  if (!account) throw new Error("Account not found");
  return ensureFreshToken(account);
}

export async function syncGraphFolders(accountId: string): Promise<Map<string, string>> {
  const token = await freshToken(accountId);
  const folders = await msgraphListFolders(token);
  const byId = new Map(folders.map((f) => [f.id, f]));
  const folderLabelByGraphId = new Map<string, string>();
  for (const folder of folders) {
    const parts: string[] = [];
    const seen = new Set<string>();
    let cur: typeof folder | undefined = folder;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      parts.unshift(cur.displayName);
      cur = cur.parentFolderId ? byId.get(cur.parentFolderId) : undefined;
    }
    const fullPath = parts.join("/");
    if (isSettingsFolder(folder.displayName) || isSettingsFolder(fullPath) ||
        isSidecarFolder(folder.displayName) || isSidecarFolder(fullPath)) {
      continue;
    }
    const mapped = mapGraphFolder(folder);
    folderLabelByGraphId.set(folder.id, mapped.labelId);
    if (mapped.labelId === "UNREAD" || mapped.labelId === "STARRED") continue;
    await upsertLabel({
      id: mapped.labelId,
      accountId,
      name: mapped.name,
      type: mapped.type,
      imapFolderPath: folder.id,
      imapSpecialUse: mapped.specialUse,
    });
  }

  // Prune user folder labels deleted on Microsoft Graph
  try {
    const db = await getDb();
    const localLabels = await db.select<{ id: string; imap_folder_path: string | null }[]>(
      "SELECT id, imap_folder_path FROM labels WHERE account_id = $1 AND type = 'user' AND imap_folder_path IS NOT NULL",
      [accountId],
    );
    for (const label of localLabels ?? []) {
      if (!label.imap_folder_path || folderLabelByGraphId.has(label.imap_folder_path)) continue;
      await db.execute(
        "DELETE FROM thread_labels WHERE account_id = $1 AND label_id = $2",
        [accountId, label.id],
      );
      await db.execute(
        "DELETE FROM labels WHERE account_id = $1 AND id = $2",
        [accountId, label.id],
      );
    }
  } catch {
    // Ignore when DB is mocked without getDb in isolated unit tests
  }

  return folderLabelByGraphId;
}

async function findMessageThread(accountId: string, messageId: string): Promise<string | null> {
  const db = await getDb();
  const rows = await db.select<{ thread_id: string }[]>(
    "SELECT thread_id FROM messages WHERE account_id = $1 AND id = $2 LIMIT 1",
    [accountId, messageId],
  );
  return rows[0]?.thread_id ?? null;
}

async function rememberRemoved(
  accountId: string,
  messageId: string,
  folderLabelByGraphId: Map<string, string>,
): Promise<void> {
  const threadId = await findMessageThread(accountId, messageId);
  if (!threadId) return;
  await withTransaction(async () => {
    await deleteMessage(accountId, messageId);
    await recomputeThread(accountId, threadId, folderLabelByGraphId, false, false);
  });
}

async function clearThreadNotificationBestEffort(
  accountId: string,
  threadId: string,
  messages?: { id: string; imap_folder?: string | null; imap_uid?: number | null }[],
): Promise<void> {
  try {
    const { clearThreadNotifications } = await import("../notifications/notificationManager");
    await clearThreadNotifications?.(accountId, threadId, messages);
  } catch {
    // Best-effort notification cleanup should never fail sync.
  }
}

export async function recomputeThread(
  accountId: string,
  threadId: string,
  folderLabelByGraphId: Map<string, string>,
  incomingImportant: boolean,
  incomingAttachments: boolean,
  incomingFocused?: boolean,
  incomingCategories?: string[],
  incomingMessageIds?: Set<string>,
): Promise<void> {
  const messages = await getMessagesForThread(accountId, threadId);
  if (messages.length === 0) {
    await deleteThread(accountId, threadId);
    void clearThreadNotificationBestEffort(accountId, threadId);
    return;
  }
  const latest = messages[messages.length - 1];
  if (!latest) return;
  const labels = new Set<string>();
  for (const message of messages) {
    const label = labelIdForFolder(message.imap_folder, folderLabelByGraphId);
    if (label) labels.add(label);
  }
  const existingLabels = await getThreadLabelIds(accountId, threadId);
  const allFolderLabels = new Set(folderLabelByGraphId.values());
  const hasPersistedCategories = messages.some((m) => typeof m.categories === "string");
  const isCompleteThreadBatch =
    !incomingMessageIds || messages.every((m) => incomingMessageIds.has(m.id));
  const inboxMsgs = messages.filter(
    (m) => labelIdForFolder(m.imap_folder, folderLabelByGraphId) === "INBOX",
  );
  const coversAllInboxMsgs =
    !incomingMessageIds ||
    (inboxMsgs.length > 0 && inboxMsgs.every((m) => incomingMessageIds.has(m.id)));

  for (const el of existingLabels) {
    // Recompute category:* labels from persisted per-message categories whenever available;
    // fall back to batch-level replacement only when running against legacy/mock rows without categories.
    if (hasPersistedCategories && categoryNameFromLabelId(el) !== null) {
      continue;
    }
    if (!hasPersistedCategories && isCompleteThreadBatch && incomingCategories !== undefined && categoryNameFromLabelId(el) !== null) {
      continue;
    }
    if (!allFolderLabels.has(el) && el !== "FOCUSED") {
      labels.add(el);
    }
  }
  if (hasPersistedCategories) {
    for (const message of messages) {
      if (!message.categories) continue;
      try {
        const parsedCats = JSON.parse(message.categories) as unknown;
        if (Array.isArray(parsedCats)) {
          for (const category of parsedCats) {
            if (typeof category === "string" && category.trim()) {
              labels.add(categoryLabelId(category));
            }
          }
        }
      } catch {
        // Ignore malformed categories JSON
      }
    }
  } else if (incomingCategories !== undefined) {
    for (const category of incomingCategories) {
      labels.add(categoryLabelId(category));
    }
  }

  if (inboxMsgs.length === 0) {
    // FOCUSED only applies to threads with at least one message in INBOX.
    labels.delete("FOCUSED");
  } else if (inboxMsgs.some((m) => m.is_focused !== undefined && m.is_focused !== null)) {
    if (inboxMsgs.some((m) => m.is_focused === 1)) {
      labels.add("FOCUSED");
    } else {
      labels.delete("FOCUSED");
    }
  } else if (incomingFocused === true) {
    labels.add("FOCUSED");
  } else if (incomingFocused === false && (isCompleteThreadBatch || coversAllInboxMsgs)) {
    labels.delete("FOCUSED");
  } else if (existingLabels.includes("FOCUSED")) {
    labels.add("FOCUSED");
  }

  const existing = await getThreadById(accountId, threadId);
  let hasAttachments = incomingAttachments;
  if (!hasAttachments) {
    try {
      const db = await getDb();
      const attRows = await db.select<{ cnt: number }[]>(
        `SELECT COUNT(*) as cnt FROM attachments a
         JOIN messages m ON m.account_id = a.account_id AND m.id = a.message_id
         WHERE m.account_id = $1 AND m.thread_id = $2`,
        [accountId, threadId],
      );
      hasAttachments = (attRows[0]?.cnt ?? 0) > 0;
    } catch {
      hasAttachments = existing?.has_attachments === 1;
    }
  }
  const isRead = messages.every((message) => message.is_read === 1);
  const isStarred = messages.some((message) => message.is_starred === 1);
  if (isStarred) {
    labels.add("STARRED");
  } else {
    labels.delete("STARRED");
  }

  // Preserve active local snooze across routine server-side mutations (e.g. starring,
  // read/unread toggles) when no new message has arrived in the thread.
  const nowSec = Math.floor(Date.now() / 1000);
  const stillActivelySnoozed =
    existing?.is_snoozed === 1 &&
    (existing.snooze_until ?? 0) > nowSec &&
    messages.length <= (existing.message_count ?? messages.length);
  if (stillActivelySnoozed) {
    labels.add("SNOOZED");
    labels.delete("INBOX");
    labels.delete("FOCUSED");
  }

  // Auto-archive new INBOX replies on muted threads locally and on the server.
  const mutedWithInboxReply = existing?.is_muted === 1 && inboxMsgs.length > 0;
  if (mutedWithInboxReply) {
    labels.delete("INBOX");
    labels.delete("FOCUSED");
    labels.add("archive");
  }

  await upsertThread({
    id: threadId,
    accountId,
    subject: latest.subject,
    snippet: latest.snippet,
    lastMessageAt: latest.date,
    messageCount: messages.length,
    isRead,
    isStarred,
    isImportant: incomingImportant || existing?.is_important === 1,
    hasAttachments,
    isFiltered: existing?.is_filtered === 1,
  });
  await setThreadLabels(accountId, threadId, [...labels]);
  if (
    mutedWithInboxReply ||
    (existingLabels.includes("INBOX") && !labels.has("INBOX")) ||
    (existing && existing.is_read === 0 && isRead)
  ) {
    void clearThreadNotificationBestEffort(accountId, threadId, messages);
  }
  if (mutedWithInboxReply) {
    try {
      const { getEmailProvider } = await import("../email/providerFactory");
      const provider = await getEmailProvider(accountId);
      await provider.archive(threadId, inboxMsgs.map((m) => m.id));
    } catch (err) {
      console.error(`[graphSync] Failed to auto-archive muted thread ${threadId}:`, err);
    }
  }
}

export async function storeGraphPage(
  accountId: string,
  page: GraphSyncPage,
  folderLabelByGraphId: Map<string, string>,
  preserveLocalThreads = false,
): Promise<number> {
  const addedIds = new Set(page.messages.map((message) => message.id));
  for (const removedId of page.removedIds) {
    if (addedIds.has(removedId)) continue;
    await rememberRemoved(accountId, removedId, folderLabelByGraphId);
  }

  const groups = new Map<string, GraphStoredMessage[]>();
  for (const message of page.messages) {
    const stored = graphMessageToStored(message);
    if (preserveLocalThreads) {
      const db = await getDb();
      const graphId = stored.parsed.threadId;
      const aliases = await db.select<{ thread_id: string }[]>(
        "SELECT thread_id FROM graph_conversation_aliases WHERE account_id = $1 AND graph_id = $2",
        [accountId, graphId],
      );
      const localThread = await findMessageThread(accountId, message.id) ?? aliases[0]?.thread_id;
      if (localThread) {
        stored.parsed.threadId = localThread;
        await db.execute(
          "INSERT OR IGNORE INTO graph_conversation_aliases (account_id, graph_id, thread_id) VALUES ($1, $2, $3)",
          [accountId, graphId, localThread],
        );
      }
    }
    const label = labelIdForFolder(stored.parentFolderId, folderLabelByGraphId);
    stored.parsed.labelIds = label ? [label] : [];
    if (stored.isDraft && !stored.parsed.labelIds.includes("DRAFT")) {
      stored.parsed.labelIds.push("DRAFT");
    }
    if (stored.isFocused && !stored.parsed.labelIds.includes("FOCUSED")) {
      stored.parsed.labelIds.push("FOCUSED");
    }
    const list = groups.get(stored.parsed.threadId) ?? [];
    list.push(stored);
    groups.set(stored.parsed.threadId, list);
  }

  let storedCount = 0;
  for (const [threadId, storedMessages] of groups) {
    const pending = await getPendingOpsForResource(accountId, threadId);
    if (pending.length > 0) continue;

    const first = storedMessages[0]?.parsed;
    await upsertThread({
      id: threadId,
      accountId,
      subject: first?.subject ?? null,
      snippet: first?.snippet ?? null,
      lastMessageAt: first?.date ?? null,
      messageCount: storedMessages.length,
      isRead: storedMessages.every((message) => message.parsed.isRead),
      isStarred: storedMessages.some((message) => message.parsed.isStarred),
      isImportant: storedMessages.some((message) => message.isImportant),
      hasAttachments: storedMessages.some((message) => message.parsed.hasAttachments),
    });

    for (const stored of storedMessages) {
      await upsertMessage({
        id: stored.parsed.id,
        accountId,
        threadId,
        fromAddress: stored.parsed.fromAddress,
        fromName: stored.parsed.fromName,
        toAddresses: stored.parsed.toAddresses,
        ccAddresses: stored.parsed.ccAddresses,
        bccAddresses: stored.parsed.bccAddresses,
        replyTo: stored.parsed.replyTo,
        subject: stored.parsed.subject,
        snippet: stored.parsed.snippet,
        date: stored.parsed.date,
        isRead: stored.parsed.isRead,
        isStarred: stored.parsed.isStarred,
        bodyHtml: stored.parsed.bodyHtml,
        bodyText: stored.parsed.bodyText,
        rawSize: stored.parsed.rawSize,
        internalDate: stored.parsed.internalDate,
        listUnsubscribe: stored.parsed.listUnsubscribe,
        listUnsubscribePost: stored.parsed.listUnsubscribePost,
        messageIdHeader: stored.messageIdHeader,
        referencesHeader: stored.referencesHeader,
        inReplyToHeader: stored.inReplyTo,
        imapFolder: stored.parentFolderId,
        categories: stored.categories,
        isFocused: stored.isFocused,
        isSpam: stored.parsed.labelIds.includes("SPAM"),
      });
      try {
        const db = await getDb();
        const incomingAttIds = stored.parsed.attachments.map(
          (attachment) => `${accountId}:${stored.parsed.id}:${attachment.gmailAttachmentId}`,
        );
        if (incomingAttIds.length === 0) {
          await db.execute(
            "DELETE FROM attachments WHERE account_id = $1 AND message_id = $2",
            [accountId, stored.parsed.id],
          );
        } else {
          const placeholders = incomingAttIds.map((_, i) => `$${i + 3}`).join(", ");
          await db.execute(
            `DELETE FROM attachments WHERE account_id = $1 AND message_id = $2 AND id NOT IN (${placeholders})`,
            [accountId, stored.parsed.id, ...incomingAttIds],
          );
        }
      } catch {
        // DB may be mocked in isolated unit tests
      }
      for (const attachment of stored.parsed.attachments) {
        await upsertAttachment({
          id: `${accountId}:${stored.parsed.id}:${attachment.gmailAttachmentId}`,
          messageId: stored.parsed.id,
          accountId,
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          size: attachment.size,
          gmailAttachmentId: attachment.gmailAttachmentId,
          contentId: attachment.contentId,
          isInline: attachment.isInline,
        });
      }
      storedCount += 1;
    }

    const threadCategories = [...new Set(storedMessages.flatMap((message) => message.categories))];
    for (const category of threadCategories) {
      await upsertLabel({
        id: categoryLabelId(category),
        accountId,
        name: category,
        type: "user",
        imapFolderPath: null,
      });
    }

    await recomputeThread(
      accountId,
      threadId,
      folderLabelByGraphId,
      storedMessages.some((message) => message.isImportant),
      storedMessages.some((message) => message.parsed.hasAttachments),
      storedMessages.some((message) => message.isFocused),
      threadCategories,
      new Set(storedMessages.map((message) => message.parsed.id)),
    );
    await addEmail(
      accountId,
      threadId,
      storedMessages.map((message) => message.parsed),
      undefined,
      { skipSidecarPush: true },
    );
  }
  return storedCount;
}

/**
 * Prune local messages within the sync window that were not seen during a full
 * resync (e.g., after a Graph 410 SyncStateNotFound or EWS ErrorInvalidSyncStateData
 * cursor reset), skipping threads with pending offline operations.
 */
export async function pruneStaleMessagesAfterFullSync(
  accountId: string,
  seenMessageIds: Set<string>,
  receivedAfter: string | null,
  folderLabelByGraphId?: Map<string, string>,
): Promise<number> {
  const db = await getDb();
  const cutoffMs = receivedAfter ? Date.parse(receivedAfter) : 0;
  const rows = Number.isFinite(cutoffMs) && cutoffMs > 0
    ? await db.select<{ id: string; thread_id: string }[]>(
        "SELECT id, thread_id FROM messages WHERE account_id = $1 AND date >= $2",
        [accountId, cutoffMs],
      )
    : await db.select<{ id: string; thread_id: string }[]>(
        "SELECT id, thread_id FROM messages WHERE account_id = $1",
        [accountId],
      );

  const idsToDelete: string[] = [];
  const affectedThreads = new Set<string>();
  for (const row of rows) {
    if (seenMessageIds.has(row.id)) continue;
    const pending = await getPendingOpsForResource(accountId, row.thread_id);
    if (pending.length > 0) continue;
    idsToDelete.push(row.id);
    affectedThreads.add(row.thread_id);
  }

  if (idsToDelete.length > 0) {
    await withTransaction(async () => {
      for (const id of idsToDelete) {
        await deleteMessage(accountId, id);
      }
      for (const threadId of affectedThreads) {
        if (folderLabelByGraphId) {
          await recomputeThread(accountId, threadId, folderLabelByGraphId, false, false);
        } else {
          const remaining = await getMessagesForThread(accountId, threadId);
          if (remaining.length === 0) {
            await deleteThread(accountId, threadId);
          }
        }
      }
    });
  }
  return idsToDelete.length;
}

async function followPages(
  accountId: string,
  startLink: string | null,
  receivedAfter: string | null,
  onProgress?: (phase: string, current: number, total: number) => void,
  deltaOnly = false,
  shouldYield?: () => boolean,
  seenMessageIds?: Set<string>,
): Promise<{ complete: boolean; changed: boolean }> {
  let link = startLink;
  let deltaLink: string | null = null;
  let count = 0;
  let changed = false;
  const folderLabelByGraphId = deltaOnly
    ? new Map((await getLabelsForAccount(accountId)).flatMap((label) =>
        label.imap_folder_path ? [[label.imap_folder_path, label.id] as const] : []))
    : await syncGraphFolders(accountId);
  const db = await getDb();
  const reconnect = (await db.select<{ page_json: string }[]>(
    "SELECT page_json FROM graph_reconnect_pages WHERE account_id = $1", [accountId],
  ))[0];
  onProgress?.("messages", 0, 0);

  const syncedMessageIds = new Set<string>();
  for (let pageNumber = 0; pageNumber < (deltaOnly ? 2 : 500); pageNumber += 1) {
    if (pageNumber > 0 && shouldYield?.()) break;
    const migrationPage = !link && reconnect ? JSON.parse(reconnect.page_json) as GraphSyncPage | null : null;
    const staged = link ? await takeIOSBackgroundPage<GraphSyncPage>(accountId, "msgraph", link) : migrationPage;
    const page = staged ?? await msgraphSyncPage(await freshToken(accountId), link, link ? null : receivedAfter, 40);
    // Let the regular pass discover new folders before committing entries that reference them.
    if (deltaOnly && page.messages.some((message) => message.parentFolderId &&
        !folderLabelByGraphId.has(message.parentFolderId))) break;
    for (const m of page.messages) {
      syncedMessageIds.add(m.id);
      seenMessageIds?.add(m.id);
    }
    const filteredRemovedIds = page.removedIds.filter((id) => !syncedMessageIds.has(id));
    count += await storeGraphPage(
      accountId,
      { ...page, removedIds: filteredRemovedIds },
      folderLabelByGraphId,
      Boolean(reconnect),
    );
    changed ||= page.messages.length > 0 || page.removedIds.length > 0;
    onProgress?.("messages", count, 0);
    if (page.deltaLink) {
      deltaLink = page.deltaLink;
      await updateAccountSyncState(accountId, page.deltaLink);
      if (migrationPage) await db.execute("UPDATE graph_reconnect_pages SET page_json = 'null' WHERE account_id = $1", [accountId]);
      break;
    }
    if (!page.nextLink) break;
    link = page.nextLink;
    // A year of mail can take more than one pass. The next link resumes it.
    await updateAccountSyncState(accountId, link);
    if (migrationPage) await db.execute("UPDATE graph_reconnect_pages SET page_json = 'null' WHERE account_id = $1", [accountId]);
  }

  return { complete: deltaLink !== null, changed };
}

export async function syncGraphAccount(
  accountId: string,
  onProgress?: (phase: string, current: number, total: number) => void,
  daysBack?: number,
  options: { deltaOnly?: boolean; skipDelta?: boolean; shouldYield?: () => boolean } = {},
): Promise<void | { complete: boolean; changed: boolean }> {
  const account = await getAccount(accountId);
  if (!account) throw new Error("Account not found");
  if (options.deltaOnly) {
    if (!account.history_id) return { complete: false, changed: false };
    return followPages(accountId, account.history_id, null, undefined, true);
  }
  if (options.skipDelta && account.history_id) {
    await syncGraphFolders(accountId);
    return;
  }

  const syncPeriod = daysBack ?? await getMailboxSyncPeriod(accountId);
  onProgress?.("folders", 0, 0);

  // Always sync .settings/* (all time) and .metadata (retention window) before other messages.
  await syncSettingsForAccount(accountId).catch((err) => {
    console.warn("[graphSync] Could not refresh Exchange .settings sidecars:", err);
  });
  await syncExchangeSidecarMetadata(accountId, syncPeriod).catch((err) => {
    console.warn("[graphSync] Could not refresh Exchange .metadata sidecar:", err);
  });
  void syncPendingDeepEmailInspectionMetadata(accountId);

  const run = (link: string | null, seen?: Set<string>) =>
    followPages(accountId, link, link ? null : receivedAfterIso(syncPeriod), onProgress, false, options.shouldYield, seen);
  let result;
  try {
    result = await run(account.history_id);
  } catch (err) {
    if (!account.history_id || !isDeltaExpired(err)) throw err;
    await clearAccountHistoryId(accountId);
    const seen = new Set<string>();
    const after = receivedAfterIso(syncPeriod);
    result = await run(null, seen);
    if (result.complete) {
      const folderMap = await syncGraphFolders(accountId);
      await pruneStaleMessagesAfterFullSync(accountId, seen, after, folderMap);
    }
  }
  if (result.complete) onProgress?.("done", 0, 0);
  return result;
}

export async function graphFolderIdForLabel(
  accountId: string,
  labelId: string,
): Promise<string | null> {
  const labels = await getLabelsForAccount(accountId);
  return labels.find((label) => label.id === labelId)?.imap_folder_path ?? null;
}

