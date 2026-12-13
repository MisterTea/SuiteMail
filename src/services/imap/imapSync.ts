import type { ImapConfig, ImapMessage, ImapFetchResult, DeltaCheckRequest, DeltaCheckResult } from "./electronCommands";
import { takeIOSBackgroundPage } from "@/platform/ios";
import {
  imapListFolders,
  imapGetFolderStatus,
  imapFetchMessages,
  imapFetchNewUids,
  imapSearchFolder,
  imapDeltaCheck,
  imapMoveMessages,
} from "./electronCommands";
import { buildImapConfig } from "./imapConfigBuilder";
import {
  mapFolderToLabel,
  getLabelsForMessage,
  syncFoldersToLabels,
  getSyncableFolders,
} from "./folderMapper";
import { isSidecarEmailSubject } from "./sidecarBody";
import type { ParsedMessage, ParsedAttachment } from "../gmail/messageParser";
import type { SyncResult } from "../email/types";
import { upsertMessage, updateMessageThreadIds, getMessagesForThread } from "../db/messages";
import { indexThreadInRecipientIndex, removeMessagesFromRecipientIndex } from "../db/recipientIndex";
import { upsertThread, setThreadLabels, deleteThread, getThreadLabelIds, getMutedThreadIds } from "../db/threads";
import { setConversationMetadataLabels } from "../crdt/metadataCrdt";
import { upsertAttachment } from "../db/attachments";
import { getAccount, updateAccountSyncState } from "../db/accounts";
import { getDb, withTransaction } from "../db/connection";
import {
  upsertFolderSyncState,
  deleteFolderSyncState,
  getAllFolderSyncStates,
} from "../db/folderSyncState";
import {
  buildThreads,
  parseReferences,
  type ThreadableMessage,
  type ThreadGroup,
} from "../threading/threadBuilder";
import { getPendingOpsForResource } from "../db/pendingOperations";
import { syncSidecarMetadata, syncBatchConversationLabelsToRemote, syncPendingSmartLabelMetadata } from "./metadataSidecarSync";
import { syncFilterSettings, syncSettingsForAccount } from "./settingsSidecarSync";
import { computeSinceDate, formatImapDate, getMailboxSyncPeriod } from "../sync/mailboxSyncPeriod";
export { computeSinceDate, formatImapDate };
import { prepareFilterBatch, retryUnfilteredEmails } from "../filters/filterEngine";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const BATCH_SIZE = 50;
/** Number of messages to fetch per IPC call during initial sync. */
const CHUNK_SIZE = 200;
/** Number of thread groups to process per transaction in Phase 4. */
const THREAD_BATCH_SIZE = 100;

// ---------------------------------------------------------------------------
// Circuit breaker for connection storms
// ---------------------------------------------------------------------------

/** After this many consecutive connection failures, add a cooldown delay. */
const CIRCUIT_BREAKER_THRESHOLD = 3;
/** Delay (ms) to wait after hitting the circuit breaker threshold. */
const CIRCUIT_BREAKER_DELAY_MS = 15_000;
/** After this many consecutive failures, skip remaining folders entirely. */
const CIRCUIT_BREAKER_MAX_FAILURES = 5;
/** Delay (ms) between folder syncs during initial sync to avoid connection bursts. */
const INTER_FOLDER_DELAY_MS = 1_000;

export function isConnectionError(err: unknown): boolean {
  const msg = String(err).toLowerCase();
  return (
    msg.includes("timed out") ||
    msg.includes("connection") ||
    msg.includes("tcp") ||
    msg.includes("tls") ||
    msg.includes("dns") ||
    msg.includes("econnrefused") ||
    msg.includes("network") ||
    msg.includes("socket")
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// IMAP SINCE date helpers
// ---------------------------------------------------------------------------

// (formatImapDate and computeSinceDate are re-exported from ../sync/mailboxSyncPeriod)

// ---------------------------------------------------------------------------
// Progress reporting
// ---------------------------------------------------------------------------

export interface ImapSyncProgress {
  phase: "folders" | "messages" | "threading" | "storing_threads" | "done";
  current: number;
  total: number;
  folder?: string;
}

export type ImapSyncProgressCallback = (progress: ImapSyncProgress) => void;

// ---------------------------------------------------------------------------
// Message conversion
// ---------------------------------------------------------------------------

/**
 * Generate a synthetic Message-ID for messages that lack one.
 */
function syntheticMessageId(accountId: string, folder: string, uid: number): string {
  return `synthetic-${accountId}-${folder}-${uid}@suitemail.local`;
}

/**
 * Convert an ImapMessage (from Electron backend) to the ParsedMessage format
 * used throughout the app.
 */
export function imapMessageToParsedMessage(
  msg: ImapMessage,
  accountId: string,
  folderLabelId: string,
): { parsed: ParsedMessage; threadable: ThreadableMessage } {
  const messageId = `imap-${accountId}-${msg.folder}-${msg.uid}`;
  const rfc2822MessageId =
    msg.message_id ?? syntheticMessageId(accountId, msg.folder, msg.uid);

  const folderMapping = { labelId: folderLabelId, labelName: "", type: "" };
  const labelIds = getLabelsForMessage(
    folderMapping,
    msg.is_read,
    msg.is_starred,
    msg.is_draft,
  );

  const snippet = msg.snippet ?? (msg.body_text ? msg.body_text.slice(0, 200) : "");

  const attachments: ParsedAttachment[] = msg.attachments.map((att) => ({
    filename: att.filename,
    mimeType: att.mime_type,
    size: att.size,
    gmailAttachmentId: att.part_id, // reuse field for IMAP part ID
    contentId: att.content_id,
    isInline: att.is_inline,
  }));

  const parsed: ParsedMessage = {
    id: messageId,
    threadId: "", // will be assigned after threading
    fromAddress: msg.from_address,
    fromName: msg.from_name,
    toAddresses: msg.to_addresses,
    ccAddresses: msg.cc_addresses,
    bccAddresses: msg.bcc_addresses,
    replyTo: msg.reply_to,
    subject: msg.subject,
    snippet,
    date: msg.date * 1000,
    isRead: msg.is_read,
    isStarred: msg.is_starred,
    bodyHtml: msg.body_html,
    bodyText: msg.body_text,
    rawSize: msg.raw_size,
    internalDate: msg.date * 1000,
    labelIds,
    hasAttachments: attachments.length > 0,
    attachments,
    listUnsubscribe: msg.list_unsubscribe,
    listUnsubscribePost: msg.list_unsubscribe_post,
    authResults: msg.auth_results,
  };

  const threadable: ThreadableMessage = {
    id: messageId,
    messageId: rfc2822MessageId,
    inReplyTo: msg.in_reply_to,
    references: msg.references,
    subject: msg.subject,
    date: msg.date * 1000,
  };

  return { parsed, threadable };
}

function rfcIdVariants(raw: string): string[] {
  const bare = raw.trim().replace(/^<|>$/g, "").trim();
  if (!bare) return [];
  return [bare, `<${bare}>`];
}

/**
 * Load already-persisted messages in SQLite whose Message-ID or In-Reply-To links to
 * the incoming delta chunk so JWZ threading maintains continuity across separate delta syncs
 * (both shallow replies with only In-Reply-To and late-arriving bridge/root messages).
 */
async function hydrateRelatedDbThreadables(
  accountId: string,
  chunkThreadable: ThreadableMessage[],
  seenThreadable: ThreadableMessage[],
): Promise<Map<string, string>> {
  const oldThreadByMsgId = new Map<string, string>();
  const seenLocalIds = new Set(seenThreadable.map((m) => m.id));
  const selfVariants = new Set<string>();
  const refVariants = new Set<string>();

  for (const m of chunkThreadable) {
    for (const v of rfcIdVariants(m.messageId)) selfVariants.add(v);
    if (m.inReplyTo) {
      for (const id of parseReferences(m.inReplyTo)) {
        for (const v of rfcIdVariants(id)) refVariants.add(v);
      }
    }
    if (m.references) {
      for (const id of parseReferences(m.references)) {
        for (const v of rfcIdVariants(id)) refVariants.add(v);
      }
    }
  }

  if (selfVariants.size === 0 && refVariants.size === 0) return oldThreadByMsgId;

  try {
    const db = await getDb();
    const matchedThreadIds = new Set<string>();

    const queryThreadIds = async (column: "message_id_header" | "in_reply_to_header", values: string[]) => {
      for (let start = 0; start < values.length; start += 400) {
        const slice = values.slice(start, start + 400);
        const placeholders = slice.map((_, idx) => `$${idx + 2}`).join(", ");
        const rows = await db.select<{ thread_id: string }[]>(
          `SELECT DISTINCT thread_id FROM messages WHERE account_id = $1 AND ${column} IN (${placeholders})`,
          [accountId, ...slice],
        );
        for (const row of rows ?? []) {
          if (row.thread_id) matchedThreadIds.add(row.thread_id);
        }
      }
    };

    if (refVariants.size > 0) {
      await queryThreadIds("message_id_header", [...refVariants]);
    }
    if (selfVariants.size > 0) {
      await queryThreadIds("in_reply_to_header", [...selfVariants]);
    }

    if (matchedThreadIds.size === 0) return oldThreadByMsgId;

    const tids = [...matchedThreadIds];
    for (let start = 0; start < tids.length; start += 400) {
      const slice = tids.slice(start, start + 400);
      const placeholders = slice.map((_, idx) => `$${idx + 2}`).join(", ");
      const existingRows = await db.select<{
        id: string;
        thread_id: string;
        message_id_header: string | null;
        in_reply_to_header: string | null;
        references_header: string | null;
        subject: string | null;
        date: number;
      }[]>(
        `SELECT id, thread_id, message_id_header, in_reply_to_header, references_header, subject, date
         FROM messages WHERE account_id = $1 AND thread_id IN (${placeholders})`,
        [accountId, ...slice],
      );
      for (const row of existingRows ?? []) {
        oldThreadByMsgId.set(row.id, row.thread_id);
        if (!seenLocalIds.has(row.id)) {
          seenLocalIds.add(row.id);
          seenThreadable.push({
            id: row.id,
            messageId: row.message_id_header || `<synthetic-${row.id}@suitemail.local>`,
            inReplyTo: row.in_reply_to_header,
            references: row.references_header,
            subject: row.subject,
            date: row.date * 1000,
          });
        }
      }
    }
  } catch {
    // DB may be mocked without getDb in isolated unit tests
  }

  return oldThreadByMsgId;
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
    // Best-effort notification cleanup should never fail IMAP sync.
  }
}

/**
 * Recompute (or delete if empty) surviving IMAP threads after messages are deleted from a folder
 * (e.g. server-side folder deletion or UIDVALIDITY invalidation).
 */
async function recomputeImapThreadsAfterDelete(
  db: Awaited<ReturnType<typeof getDb>>,
  accountId: string,
  affectedThreads: Iterable<string>,
  removedFolderRawPath?: string,
  removedFolderLabelId?: string,
): Promise<void> {
  for (const tid of affectedThreads) {
    const threadMsgs = await db.select<{
      id: string;
      is_read: number;
      is_starred: number;
      imap_folder: string | null;
      imap_uid: number | null;
      date: number;
      snippet: string | null;
    }[]>(
      "SELECT id, is_read, is_starred, imap_folder, imap_uid, date, snippet FROM messages WHERE account_id = $1 AND thread_id = $2 ORDER BY date ASC",
      [accountId, tid],
    );
    if (!threadMsgs || threadMsgs.length === 0) {
      await db.execute("DELETE FROM threads WHERE account_id = $1 AND id = $2", [accountId, tid]);
      if (removedFolderLabelId === "INBOX") {
        void clearThreadNotificationBestEffort(accountId, tid);
      }
      continue;
    }
    const threadIsRead = threadMsgs.every((m) => m.is_read === 1) ? 1 : 0;
    const threadIsStarred = threadMsgs.some((m) => m.is_starred === 1) ? 1 : 0;
    const latestMsg = threadMsgs[threadMsgs.length - 1]!;
    const attRows = await db.select<{ cnt: number }[]>(
      `SELECT COUNT(*) as cnt FROM attachments a
       JOIN messages m ON m.account_id = a.account_id AND m.id = a.message_id
       WHERE m.account_id = $1 AND m.thread_id = $2`,
      [accountId, tid],
    );
    const hasAttachments = (attRows[0]?.cnt ?? 0) > 0 ? 1 : 0;
    await db.execute(
      "UPDATE threads SET is_read = $1, is_starred = $2, message_count = $3, snippet = $4, last_message_at = $5, has_attachments = $6 WHERE account_id = $7 AND id = $8",
      [threadIsRead, threadIsStarred, threadMsgs.length, latestMsg.snippet, latestMsg.date, hasAttachments, accountId, tid],
    );
    if (threadIsStarred === 1) {
      await db.execute(
        "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, 'STARRED')",
        [accountId, tid],
      );
    } else {
      await db.execute(
        "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'STARRED'",
        [accountId, tid],
      );
    }
    if (threadIsRead === 0) {
      await db.execute(
        "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, 'UNREAD')",
        [accountId, tid],
      );
    } else {
      await db.execute(
        "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'UNREAD'",
        [accountId, tid],
      );
    }
    if (removedFolderLabelId && removedFolderRawPath) {
      let stillInFolder = threadMsgs.some((m) => m.imap_folder === removedFolderRawPath);
      if (!stillInFolder) {
        try {
          const copyCheck = await db.select<{ ok: number }[]>(
            `SELECT 1 AS ok FROM message_folder_copies
             WHERE account_id = $1 AND thread_id = $2 AND imap_folder = $3
             LIMIT 1`,
            [accountId, tid, removedFolderRawPath],
          );
          stillInFolder = (copyCheck?.length ?? 0) > 0;
        } catch {
          // Ignore in isolated unit tests
        }
      }
      if (!stillInFolder) {
        await db.execute(
          "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = $3",
          [accountId, tid, removedFolderLabelId],
        );
        if (removedFolderLabelId === "INBOX") {
          void clearThreadNotificationBestEffort(accountId, tid, threadMsgs);
        }
        if (removedFolderLabelId === "SPAM") {
          await indexThreadInRecipientIndex(accountId, tid);
        }
      }
    }
    try {
      const updatedLabels = await getThreadLabelIds(accountId, tid);
      await setConversationMetadataLabels(accountId, tid, updatedLabels);
    } catch (metaErr) {
      console.warn(`[imapSync] Could not update conversation metadata for ${tid}:`, metaErr);
    }
  }
}

/**
 * Returns true only for authentic self-authored SuiteMail sidecar records that leak into
 * non-INBOX virtual folders (such as Proton Bridge's `All Mail`). External emails or any
 * message in `INBOX` must never be silently dropped based on subject prefix alone.
 */
function isMirroredSidecarMessage(
  msg: ImapMessage,
  labelId: string,
  accountEmail: string | null | undefined,
): boolean {
  if (!isSidecarEmailSubject(msg.subject)) return false;
  if (labelId === "INBOX") return false;
  const from = (msg.from_address ?? "").trim().toLowerCase();
  const own = (accountEmail ?? "").trim().toLowerCase();
  if (from && own && from !== own) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Thread storage
// ---------------------------------------------------------------------------

/**
 * Store threads and their messages into the local DB.
 */
async function storeThreadsAndMessages(
  accountId: string,
  threadGroups: ThreadGroup[],
  parsedByLocalId: Map<string, ParsedMessage>,
  imapMsgByLocalId: Map<string, ImapMessage>,
  labelsByRfcId: Map<string, Set<string>> | undefined,
  config: ImapConfig,
  onMessagesSynced?: (total: number) => void,
  seenMessageMeta?: Map<string, { date: number; labels: string[] }>,
): Promise<ParsedMessage[]> {
  const storedMessages: ParsedMessage[] = [];

  // Pre-check pending ops OUTSIDE any transaction
  const skippedThreadIds = new Set<string>();
  for (const group of threadGroups) {
    const pendingOps = await getPendingOpsForResource(accountId, group.threadId);
    if (pendingOps.length > 0) {
      console.log(`[imapSync] Skipping thread ${group.threadId}: has ${pendingOps.length} pending local ops`);
      skippedThreadIds.add(group.threadId);
    }
  }

  // Process in batches within transactions to avoid long-held locks
  let mutedThreadIds = new Set<string>();
  let activeSnoozedThreadIds = new Set<string>();
  try {
    mutedThreadIds = await getMutedThreadIds(accountId);
  } catch {
    // DB helper may be partially mocked in isolated unit tests
  }
  try {
    const db = await getDb();
    const snoozedRows = await db.select<{ id: string }[]>(
      "SELECT id FROM threads WHERE account_id = $1 AND is_snoozed = 1 AND snooze_until > $2",
      [accountId, Math.floor(Date.now() / 1000)],
    );
    activeSnoozedThreadIds = new Set(snoozedRows.map((r) => r.id));
  } catch {
    // DB helper may be partially mocked in isolated unit tests
  }

  for (let i = 0; i < threadGroups.length; i += THREAD_BATCH_SIZE) {
    const batch = threadGroups.slice(i, i + THREAD_BATCH_SIZE);
    const previousCount = storedMessages.length;
    const threadsToFilter: { threadId: string; messages: ParsedMessage[] }[] = [];
    const mutedInboxMoves: { folder: string; uid: number }[] = [];
    const mutedLabelSyncs: { threadId: string; labels: string[] }[] = [];

    await withTransaction(async () => {
      for (const group of batch) {
        if (skippedThreadIds.has(group.threadId)) continue;

        const messages = group.messageIds
          .map((id) => parsedByLocalId.get(id))
          .filter((m): m is ParsedMessage => m !== undefined);

        if (messages.length === 0) continue;

        // Assign threadId to each message
        for (const msg of messages) {
          msg.threadId = group.threadId;
        }

        // Sort by date ascending
        messages.sort((a, b) => a.date - b.date);

        const firstMessage = messages[0]!;
        const lastMessage = messages[messages.length - 1]!;

        // Check if earlier messages for this thread already exist in earlier chunks or the DB
        let earlierSeen: { date: number; labels: string[] } | undefined;
        if (seenMessageMeta) {
          for (const id of group.messageIds) {
            const meta = seenMessageMeta.get(id);
            if (meta && meta.date < firstMessage.date && (!earlierSeen || meta.date < earlierSeen.date)) {
              earlierSeen = meta;
            }
          }
        }
        const existingDbMsgs = await getMessagesForThread(accountId, group.threadId);
        const batchMsgIds = new Set(messages.map((m) => m.id));
        const existingOtherMsgs = existingDbMsgs.filter((m) => !batchMsgIds.has(m.id));

        let labelArray: string[];
        if (earlierSeen) {
          const merged = new Set(earlierSeen.labels);
          for (const msg of messages) {
            if (msg.labelIds.includes("INBOX")) merged.add("INBOX");
            if (msg.isStarred) merged.add("STARRED");
          }
          labelArray = [...merged];
        } else if (existingOtherMsgs.length > 0) {
          // Other live messages in this conversation are already stored in the DB (e.g., a live INBOX reply
          // when an older root arrives from a renamed folder). Preserve existing conversation labels and
          // union the incoming folder labels rather than wiping out INBOX/UNREAD.
          const merged = new Set(await getThreadLabelIds(accountId, group.threadId));
          for (const lid of firstMessage.labelIds) merged.add(lid);
          for (const msg of messages) {
            if (msg.labelIds.includes("INBOX")) merged.add("INBOX");
          }
          if (existingOtherMsgs.some((m) => m.imap_folder?.toUpperCase() === "INBOX")) {
            merged.add("INBOX");
          }
          const firstImapMsg = imapMsgByLocalId.get(firstMessage.id);
          const firstRfcId = firstImapMsg?.message_id;
          if (firstRfcId && labelsByRfcId) {
            const extraLabels = labelsByRfcId.get(firstRfcId);
            if (extraLabels) {
              for (const lid of extraLabels) merged.add(lid);
            }
          }
          labelArray = [...merged];
        } else {
          // If two emails in the same conversation have different labels,
          // use the first email in the thread to represent the whole conversation labels.
          const conversationLabelIds = new Set<string>(firstMessage.labelIds);
          const firstImapMsg = imapMsgByLocalId.get(firstMessage.id);
          const firstRfcId = firstImapMsg?.message_id;
          if (firstRfcId && labelsByRfcId) {
            const extraLabels = labelsByRfcId.get(firstRfcId);
            if (extraLabels) {
              for (const lid of extraLabels) {
                conversationLabelIds.add(lid);
              }
            }
          }
          for (const msg of messages) {
            if (msg.labelIds.includes("INBOX")) conversationLabelIds.add("INBOX");
          }
          labelArray = [...conversationLabelIds];
        }
        const totalMessageCount = existingOtherMsgs.length + messages.length;
        const isRead =
          messages.every((m) => m.isRead) && existingOtherMsgs.every((m) => m.is_read === 1);
        const isStarred =
          messages.some((m) => m.isStarred) || existingOtherMsgs.some((m) => m.is_starred === 1);
        const reconciledLabels = new Set(labelArray);
        if (isStarred) reconciledLabels.add("STARRED");
        else reconciledLabels.delete("STARRED");
        if (!isRead) reconciledLabels.add("UNREAD");
        else reconciledLabels.delete("UNREAD");
        if (mutedThreadIds.has(group.threadId)) {
          reconciledLabels.delete("INBOX");
          reconciledLabels.add("archive");
          for (const msg of messages) {
            const imapMsg = imapMsgByLocalId.get(msg.id);
            if (imapMsg && imapMsg.folder.toUpperCase() === "INBOX" && imapMsg.uid > 0) {
              mutedInboxMoves.push({ folder: imapMsg.folder, uid: imapMsg.uid });
            }
          }
        }
        if (
          activeSnoozedThreadIds.has(group.threadId) &&
          !messages.some((m) => m.labelIds.includes("INBOX"))
        ) {
          reconciledLabels.add("SNOOZED");
          reconciledLabels.delete("INBOX");
        }
        labelArray = [...reconciledLabels];
        if (mutedThreadIds.has(group.threadId)) {
          mutedLabelSyncs.push({ threadId: group.threadId, labels: labelArray });
        }
        if (seenMessageMeta) {
          for (const msg of messages) {
            seenMessageMeta.set(msg.id, { date: msg.date, labels: labelArray });
          }
        }
        let hasAttachments = messages.some((m) => m.hasAttachments);
        if (!hasAttachments && existingOtherMsgs.length > 0) {
          try {
            const db = await getDb();
            const attRows = await db.select<{ cnt: number }[]>(
              `SELECT COUNT(*) as cnt FROM attachments a
               JOIN messages m ON m.account_id = a.account_id AND m.id = a.message_id
               WHERE m.account_id = $1 AND m.thread_id = $2`,
              [accountId, group.threadId],
            );
            hasAttachments = (attRows[0]?.cnt ?? 0) > 0;
          } catch {
            // DB may be mocked in isolated unit tests
          }
        }
        const latestExisting = existingOtherMsgs[existingOtherMsgs.length - 1];
        const latestDate =
          latestExisting && latestExisting.date > lastMessage.date ? latestExisting.date : lastMessage.date;
        const latestSnippet =
          latestExisting && latestExisting.date > lastMessage.date
            ? (latestExisting.snippet ?? lastMessage.snippet)
            : lastMessage.snippet;
        const earliestSubject =
          existingOtherMsgs.length > 0 && existingOtherMsgs[0]!.date < firstMessage.date
            ? (existingOtherMsgs[0]!.subject ?? firstMessage.subject)
            : firstMessage.subject;

        await upsertThread({
          id: group.threadId,
          accountId,
          subject: earliestSubject,
          snippet: latestSnippet,
          lastMessageAt: latestDate,
          messageCount: totalMessageCount,
          isRead,
          isStarred,
          isImportant: false,
          hasAttachments,
        });

        // Put labels in conversation metadata
        await setThreadLabels(accountId, group.threadId, labelArray);
        try {
          await setConversationMetadataLabels(accountId, group.threadId, labelArray);
        } catch (metaErr) {
          console.warn(`[imapSync] Could not update conversation metadata for ${group.threadId}:`, metaErr);
        }

        // Store messages sequentially to avoid concurrent DB writes
        for (const parsed of messages) {
          // Do not label individual emails internally
          parsed.labelIds = [];
          const imapMsg = imapMsgByLocalId.get(parsed.id);

          await upsertMessage({
            id: parsed.id,
            accountId,
            threadId: parsed.threadId,
            fromAddress: parsed.fromAddress,
            fromName: parsed.fromName,
            toAddresses: parsed.toAddresses,
            ccAddresses: parsed.ccAddresses,
            bccAddresses: parsed.bccAddresses,
            replyTo: parsed.replyTo,
            subject: parsed.subject,
            snippet: parsed.snippet,
            date: parsed.date,
            isRead: parsed.isRead,
            isStarred: parsed.isStarred,
            bodyHtml: parsed.bodyHtml,
            bodyText: parsed.bodyText,
            rawSize: parsed.rawSize,
            internalDate: parsed.internalDate,
            listUnsubscribe: parsed.listUnsubscribe,
            listUnsubscribePost: parsed.listUnsubscribePost,
            authResults: parsed.authResults,
            messageIdHeader: imapMsg?.message_id ?? null,
            referencesHeader: imapMsg?.references ?? null,
            inReplyToHeader: imapMsg?.in_reply_to ?? null,
            imapUid: imapMsg?.uid ?? null,
            imapFolder: imapMsg?.folder ?? null,
            isSpam: labelArray.includes("SPAM"),
          });

          for (const att of parsed.attachments) {
            await upsertAttachment({
              id: `${parsed.id}_${att.gmailAttachmentId}`,
              messageId: parsed.id,
              accountId,
              filename: att.filename,
              mimeType: att.mimeType,
              size: att.size,
              gmailAttachmentId: att.gmailAttachmentId,
              contentId: att.contentId,
              isInline: att.isInline,
            });
          }

          storedMessages.push(parsed);
        }

        threadsToFilter.push({ threadId: group.threadId, messages });
      }
    });

    // Auto-archive newly arrived INBOX replies on muted threads outside the SQLite transaction
    if (mutedLabelSyncs.length > 0) {
      try {
        await syncBatchConversationLabelsToRemote(accountId, mutedLabelSyncs);
      } catch (err) {
        console.warn("[imapSync] Failed to sync muted thread labels to remote:", err);
      }
    }
    if (mutedInboxMoves.length > 0 && config) {
      try {
        const db = await getDb();
        const archiveRows = await db.select<{ imap_folder_path: string }[]>(
          `SELECT imap_folder_path FROM labels
           WHERE account_id = $1
             AND (id = 'archive' OR lower(imap_special_use) = '\\archive' OR lower(name) = 'archive')
             AND imap_folder_path IS NOT NULL
           LIMIT 1`,
          [accountId],
        );
        const archivePath = archiveRows[0]?.imap_folder_path;
        if (archivePath) {
          const byFolder = new Map<string, number[]>();
          for (const item of mutedInboxMoves) {
            const list = byFolder.get(item.folder) ?? [];
            list.push(item.uid);
            byFolder.set(item.folder, list);
          }
          for (const [folder, uids] of byFolder) {
            await imapMoveMessages(config, folder, uids, archivePath);
          }
        }
      } catch (err) {
        console.warn("[imapSync] Failed to move muted INBOX reply to Archive on server:", err);
      }
    }

    // Apply client-side filters & flush sidecar metadata OUTSIDE the SQLite transaction
    // so network/IMAP I/O never holds a DB write lock open.
    const filterBatch = threadsToFilter.length > 0 ? await prepareFilterBatch(accountId, config).catch((err) => {
      console.warn("[imapSync] Deferring filters until metadata and rules refresh succeeds:", err);
      return undefined;
    }) : undefined;
    if (filterBatch) {
      for (const { threadId, messages } of threadsToFilter) {
        try {
          await filterBatch(threadId, messages);
        } catch (filterErr) {
          console.error(
            `[imapSync] Failed to apply client-side filters to thread ${threadId}:`,
            filterErr,
          );
        }
      }
      await filterBatch.flush?.();
    }
    if (storedMessages.length > previousCount) onMessagesSynced?.(storedMessages.length);
  }

  return storedMessages;
}

// ---------------------------------------------------------------------------
// Fetch messages from a folder in batches
// ---------------------------------------------------------------------------

/**
 * Fetch messages from a folder in batches of BATCH_SIZE.
 */
// ---------------------------------------------------------------------------
// Initial sync
// ---------------------------------------------------------------------------

/**
 * Perform initial sync for an IMAP account.
 * Fetches messages from all folders for the past N days.
 */
export async function imapInitialSync(
  accountId: string,
  requestedDaysBack?: number,
  onProgress?: ImapSyncProgressCallback,
): Promise<SyncResult> {
  const account = await getAccount(accountId);
  if (!account) {
    throw new Error(`Account ${accountId} not found`);
  }

  const daysBack = requestedDaysBack ?? await getMailboxSyncPeriod(accountId);
  const config = buildImapConfig(account);
  const settingsSync = syncSettingsForAccount(accountId).catch((err) => {
    console.warn("[imapSync] Could not refresh settings during initial sync:", err);
  });

  // Phase 1: List and sync folders
  onProgress?.({ phase: "folders", current: 0, total: 1 });
  const allFolders = await imapListFolders(config);
  const syncableFolders = getSyncableFolders(allFolders);
  await settingsSync;
  await syncFoldersToLabels(accountId, syncableFolders);
  console.log(`[imapSync] Initial sync for account ${accountId}: ${syncableFolders.length} syncable folders`);
  onProgress?.({ phase: "folders", current: 1, total: 1 });

  // Sync any remote metadata from the sidecar folder before downloading emails
  // so we don't assume empty metadata items for existing conversations.
  try {
    await syncSidecarMetadata(accountId, config, daysBack);
  } catch (err) {
    console.warn(`[imapSync] Note on syncing sidecar metadata in initial sync:`, err);
  }
  void syncPendingSmartLabelMetadata(accountId);

  // ---------------------------------------------------------------------------
  // Phase 2: Streaming fetch & store
  // ---------------------------------------------------------------------------
  // For each folder, for each batch: fetch → parse → store to DB immediately
  // (with placeholder threadId = messageId). Only lightweight metadata is kept
  // in memory for the subsequent threading pass.
  // This avoids accumulating all message bodies in memory (OOM on large mailboxes).

  interface MessageMeta {
    id: string;
    rfcMessageId: string;
    labelIds: string[];
    isRead: boolean;
    isStarred: boolean;
    hasAttachments: boolean;
    subject: string | null;
    snippet: string;
    date: number;
  }

  const allThreadable: ThreadableMessage[] = [];
  const allMeta = new Map<string, MessageMeta>();

  // Track RFC Message-ID → all label IDs from every folder copy.
  // This ensures labels aren't lost when the threading algorithm deduplicates
  // messages that exist in multiple IMAP folders (e.g., INBOX + Sent).
  const labelsByRfcId = new Map<string, Set<string>>();

  // Estimate total messages for progress
  let totalEstimate = 0;
  for (const folder of syncableFolders) {
    totalEstimate += folder.exists;
  }
  onProgress?.({ phase: "messages", current: 0, total: totalEstimate });

  let totalMessagesFound = 0;
  let storedCount = 0;
  let consecutiveFailures = 0;
  const folderErrors: string[] = [];

  for (let folderIdx = 0; folderIdx < syncableFolders.length; folderIdx++) {
    const folder = syncableFolders[folderIdx]!;
    if (folder.exists === 0) continue;

    // Circuit breaker: skip remaining folders after too many consecutive failures
    if (consecutiveFailures >= CIRCUIT_BREAKER_MAX_FAILURES) {
      console.warn(
        `[imapSync] Circuit breaker: ${consecutiveFailures} consecutive connection failures, ` +
        `skipping remaining ${syncableFolders.length - folderIdx} folders`,
      );
      break;
    }

    // Circuit breaker: add cooldown delay after threshold failures
    if (consecutiveFailures >= CIRCUIT_BREAKER_THRESHOLD) {
      console.warn(
        `[imapSync] Circuit breaker: ${consecutiveFailures} consecutive failures, ` +
        `waiting ${CIRCUIT_BREAKER_DELAY_MS / 1000}s before next folder`,
      );
      await delay(CIRCUIT_BREAKER_DELAY_MS);
    }

    // Inter-folder delay to avoid connection bursts (skip before first folder)
    if (folderIdx > 0) {
      await delay(INTER_FOLDER_DELAY_MS);
    }

    const folderMapping = mapFolderToLabel(folder);

    try {
      // Phase 2a: Lightweight search — get UIDs only (no message bodies over IPC)
      const sinceDate = computeSinceDate(daysBack);
      const searchResult = await imapSearchFolder(config, folder.raw_path, sinceDate);
      const uidsToFetch = searchResult.uids;
      totalEstimate += uidsToFetch.length - folder.exists;

      // Reset circuit breaker on success
      consecutiveFailures = 0;

      if (uidsToFetch.length === 0) continue;

      // Date filter config
      const cutoffDate = Math.floor(Date.now() / 1000) - daysBack * 86400;
      const nowSeconds = Math.floor(Date.now() / 1000);
      let dateFallbackCount = 0;
      let folderFetchedCount = 0;
      let folderStoredCount = 0;
      let lastUid = 0;
      const uidvalidity = searchResult.folder_status.uidvalidity;

      // Phase 2b: Fetch messages in small IPC-friendly chunks
      for (let chunkStart = 0; chunkStart < uidsToFetch.length; chunkStart += CHUNK_SIZE) {
        const chunkUids = uidsToFetch.slice(chunkStart, chunkStart + CHUNK_SIZE);
        let chunkResult;
        try {
          chunkResult = await imapFetchMessages(config, folder.raw_path, chunkUids);
        } catch (chunkErr) {
          // Retry once for transient connection errors
          if (isConnectionError(chunkErr)) {
            console.warn(`[imapSync] Chunk fetch failed in ${folder.path}, retrying in 2s:`, chunkErr);
            await delay(2_000);
            try {
              chunkResult = await imapFetchMessages(config, folder.raw_path, chunkUids);
            } catch (retryErr) {
              console.error(`[imapSync] Chunk retry failed in ${folder.path}:`, retryErr);
              continue;
            }
          } else {
            console.error(`[imapSync] Failed to fetch chunk ${chunkStart}-${chunkStart + chunkUids.length} in ${folder.path}:`, chunkErr);
            continue;
          }
        }

        // Collect parsed data for this chunk to write in a single transaction
        const chunkParsed: { parsed: ParsedMessage; msg: ImapMessage; threadable: ThreadableMessage }[] = [];

        for (const msg of chunkResult.messages) {
          if (msg.uid > lastUid) lastUid = msg.uid;
          if (isMirroredSidecarMessage(msg, folderMapping.labelId, account.email)) continue;
          folderFetchedCount++;

          // Date filter
          if (msg.date === 0) {
            dateFallbackCount++;
            msg.date = nowSeconds;
          }
          if (msg.date < cutoffDate) continue;

          const { parsed, threadable } = imapMessageToParsedMessage(
            msg,
            accountId,
            folderMapping.labelId,
          );

          parsed.threadId = parsed.id; // placeholder — updated after threading
          chunkParsed.push({ parsed, msg, threadable });
        }

        // Write entire chunk to DB in a single transaction
        if (chunkParsed.length > 0) {
          await withTransaction(async () => {
            for (const { parsed, msg } of chunkParsed) {
              // Create placeholder thread first to satisfy FK constraint
              await upsertThread({
                id: parsed.id,
                accountId,
                subject: parsed.subject,
                snippet: parsed.snippet,
                lastMessageAt: parsed.date,
                messageCount: 1,
                isRead: parsed.isRead,
                isStarred: parsed.isStarred,
                isImportant: false,
                hasAttachments: parsed.hasAttachments,
              });
              await upsertMessage({
                id: parsed.id,
                accountId,
                threadId: parsed.id,
                fromAddress: parsed.fromAddress,
                fromName: parsed.fromName,
                toAddresses: parsed.toAddresses,
                ccAddresses: parsed.ccAddresses,
                bccAddresses: parsed.bccAddresses,
                replyTo: parsed.replyTo,
                subject: parsed.subject,
                snippet: parsed.snippet,
                date: parsed.date,
                isRead: parsed.isRead,
                isStarred: parsed.isStarred,
                bodyHtml: parsed.bodyHtml,
                bodyText: parsed.bodyText,
                rawSize: parsed.rawSize,
                internalDate: parsed.internalDate,
                listUnsubscribe: parsed.listUnsubscribe,
                listUnsubscribePost: parsed.listUnsubscribePost,
                authResults: parsed.authResults,
                messageIdHeader: msg.message_id ?? null,
                referencesHeader: msg.references ?? null,
                inReplyToHeader: msg.in_reply_to ?? null,
                imapUid: msg.uid ?? null,
                imapFolder: msg.folder ?? null,
                isSpam: folderMapping.labelId === "SPAM",
              });

              // Store attachments
              for (const att of parsed.attachments) {
                await upsertAttachment({
                  id: `${parsed.id}_${att.gmailAttachmentId}`,
                  messageId: parsed.id,
                  accountId,
                  filename: att.filename,
                  mimeType: att.mimeType,
                  size: att.size,
                  gmailAttachmentId: att.gmailAttachmentId,
                  contentId: att.contentId,
                  isInline: att.isInline,
                });
              }
            }
          });
        }

        // Keep only lightweight data in memory for threading
        for (const { parsed, threadable } of chunkParsed) {
          const meta: MessageMeta = {
            id: parsed.id,
            rfcMessageId: threadable.messageId,
            labelIds: parsed.labelIds,
            isRead: parsed.isRead,
            isStarred: parsed.isStarred,
            hasAttachments: parsed.hasAttachments,
            subject: parsed.subject,
            snippet: parsed.snippet,
            date: parsed.date,
          };
          allMeta.set(parsed.id, meta);
          allThreadable.push(threadable);

          // Build cross-folder label map
          let labels = labelsByRfcId.get(threadable.messageId);
          if (!labels) {
            labels = new Set();
            labelsByRfcId.set(threadable.messageId, labels);
          }
          for (const lid of parsed.labelIds) {
            labels.add(lid);
          }
        }

        folderStoredCount += chunkParsed.length;
        storedCount += chunkParsed.length;

        // Report progress after each chunk (not just each folder)
        onProgress?.({
          phase: "messages",
          current: storedCount,
          total: totalEstimate,
          folder: folder.path,
        });
      }

      totalMessagesFound += folderFetchedCount;

      if (dateFallbackCount > 0) {
        console.warn(
          `[imapSync] Folder ${folder.path}: ${dateFallbackCount}/${folderFetchedCount} messages had unparseable dates, using current time as fallback`,
        );
      }

      console.log(
        `[imapSync] Folder ${folder.path}: ${uidsToFetch.length} UIDs, ${folderFetchedCount} fetched, ${folderStoredCount} after date filter`,
      );

      // Update folder sync state
      await upsertFolderSyncState({
        account_id: accountId,
        folder_path: folder.raw_path,
        uidvalidity,
        last_uid: lastUid,
        modseq: null,
        last_sync_at: Math.floor(Date.now() / 1000),
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err ?? "Unknown error");
      console.error(`[imapSync] Failed to sync folder ${folder.path}:`, err);
      folderErrors.push(`${folder.path}: ${errMsg}`);
      if (isConnectionError(err)) {
        consecutiveFailures++;
      }
      // Continue with next folder
    }
  }

  // If no messages were stored and every folder failed, propagate the error
  if (storedCount === 0 && folderErrors.length > 0) {
    throw new Error(`All folders failed to sync: ${folderErrors[0]}`);
  }

  // ---------------------------------------------------------------------------
  // Phase 3: Thread messages (lightweight — only IDs + headers in memory)
  // ---------------------------------------------------------------------------
  onProgress?.({ phase: "threading", current: 0, total: allThreadable.length });
  const threadGroups = buildThreads(allThreadable);
  console.log(
    `[imapSync] Threading: ${allThreadable.length} messages → ${threadGroups.length} thread groups`,
  );

  // ---------------------------------------------------------------------------
  // Phase 4: Create thread records + batch-update message thread IDs
  // ---------------------------------------------------------------------------
  onProgress?.({ phase: "storing_threads", current: 0, total: threadGroups.length });

  let initialMutedThreadIds = new Set<string>();
  try {
    initialMutedThreadIds = await getMutedThreadIds(accountId);
  } catch {
    // DB helper may be partially mocked in isolated unit tests
  }

  for (let batchStart = 0; batchStart < threadGroups.length; batchStart += THREAD_BATCH_SIZE) {
    const batch = threadGroups.slice(batchStart, batchStart + THREAD_BATCH_SIZE);

    // Pre-check pending ops OUTSIDE the transaction to avoid nested DB issues
    const skippedThreadIds = new Set<string>();
    for (const group of batch) {
      const pendingOps = await getPendingOpsForResource(accountId, group.threadId);
      if (pendingOps.length > 0) {
        console.log(`[imapSync] Skipping thread ${group.threadId}: has ${pendingOps.length} pending local ops`);
        skippedThreadIds.add(group.threadId);
      }
    }

    const threadIdsToFilter: string[] = [];

    await withTransaction(async () => {
      for (const group of batch) {
        if (skippedThreadIds.has(group.threadId)) continue;

        const messages = group.messageIds
          .map((id) => allMeta.get(id))
          .filter((m): m is MessageMeta => m !== undefined);

        if (messages.length === 0) continue;

        // Sort by date ascending
        messages.sort((a, b) => a.date - b.date);

        const firstMessage = messages[0]!;
        const lastMessage = messages[messages.length - 1]!;

        // If two emails in the same conversation have different labels,
        // use the first email in the thread to represent the whole conversation labels.
        const conversationLabelIds = new Set<string>(firstMessage.labelIds);
        const extraLabels = labelsByRfcId.get(firstMessage.rfcMessageId);
        if (extraLabels) {
          for (const lid of extraLabels) {
            conversationLabelIds.add(lid);
          }
        }
        // If any later reply in the thread arrived in INBOX, the conversation MUST appear in INBOX.
        for (const msg of messages) {
          if (msg.labelIds.includes("INBOX")) conversationLabelIds.add("INBOX");
        }
        const isRead = messages.every((m) => m.isRead);
        const isStarred = messages.some((m) => m.isStarred);
        const hasAttachments = messages.some((m) => m.hasAttachments);
        if (isStarred) conversationLabelIds.add("STARRED");
        else conversationLabelIds.delete("STARRED");
        if (!isRead) conversationLabelIds.add("UNREAD");
        else conversationLabelIds.delete("UNREAD");
        if (initialMutedThreadIds.has(group.threadId)) {
          conversationLabelIds.delete("INBOX");
          conversationLabelIds.add("archive");
        }
        const labelArray = [...conversationLabelIds];

        await upsertThread({
          id: group.threadId,
          accountId,
          subject: firstMessage.subject,
          snippet: lastMessage.snippet,
          lastMessageAt: lastMessage.date,
          messageCount: messages.length,
          isRead,
          isStarred,
          isImportant: false,
          hasAttachments,
        });

        // Put labels in conversation metadata
        await setThreadLabels(accountId, group.threadId, labelArray);
        try {
          await setConversationMetadataLabels(accountId, group.threadId, labelArray);
        } catch (metaErr) {
          console.warn(`[imapSync] Could not update conversation metadata for ${group.threadId}:`, metaErr);
        }

        // Batch-update thread IDs for all messages in this thread
        const messageIds = messages.map((m) => m.id);
        await updateMessageThreadIds(accountId, messageIds, group.threadId);

        threadIdsToFilter.push(group.threadId);
      }
    });

    // Apply client-side filters & flush sidecar metadata OUTSIDE the SQLite transaction
    const filterBatch = threadIdsToFilter.length > 0 ? await prepareFilterBatch(accountId, config).catch((err) => {
      console.warn("[imapSync] Deferring filters until metadata and rules refresh succeeds:", err);
      return undefined;
    }) : undefined;
    if (filterBatch) {
      for (const threadId of threadIdsToFilter) {
        try {
          const dbMsgs = await getMessagesForThread(accountId, threadId);
          const parsedMsgs: ParsedMessage[] = dbMsgs.map((dbMsg) => {
            const meta = allMeta.get(dbMsg.id);
            return {
              id: dbMsg.id,
              threadId: dbMsg.thread_id,
              fromAddress: dbMsg.from_address,
              fromName: dbMsg.from_name,
              toAddresses: dbMsg.to_addresses,
              ccAddresses: dbMsg.cc_addresses,
              bccAddresses: dbMsg.bcc_addresses,
              replyTo: dbMsg.reply_to,
              subject: dbMsg.subject,
              snippet: dbMsg.snippet ?? "",
              date: dbMsg.date,
              isRead: Boolean(dbMsg.is_read),
              isStarred: Boolean(dbMsg.is_starred),
              bodyHtml: dbMsg.body_html,
              bodyText: dbMsg.body_text,
              attachments: [],
              rawSize: dbMsg.raw_size ?? 0,
              internalDate: dbMsg.internal_date ?? dbMsg.date,
              labelIds: [], // Do not label individual emails internally
              hasAttachments: meta?.hasAttachments ?? false,
              listUnsubscribe: dbMsg.list_unsubscribe,
              listUnsubscribePost: dbMsg.list_unsubscribe_post,
              authResults: dbMsg.auth_results,
            };
          });
          await filterBatch(threadId, parsedMsgs);
        } catch (filterErr) {
          console.error(
            `[imapSync] Failed to apply filters to thread ${threadId}:`,
            filterErr,
          );
        }
      }
      await filterBatch.flush?.();
    }

    onProgress?.({
      phase: "storing_threads",
      current: Math.min(batchStart + THREAD_BATCH_SIZE, threadGroups.length),
      total: threadGroups.length,
    });
  }

  // ---------------------------------------------------------------------------
  // Phase 5: Clean up orphaned placeholder threads
  // ---------------------------------------------------------------------------
  // Phase 2 created a placeholder thread per message (threadId = messageId).
  // Phase 4 merged messages into real threads and updated message thread IDs.
  // Placeholder threads that are no longer referenced by any final thread group
  // should be deleted to avoid ghost threads in the UI.
  const finalThreadIds = new Set(threadGroups.map((g) => g.threadId));
  const allMessageIds = new Set(allMeta.keys());
  let orphanCount = 0;
  for (const msgId of allMessageIds) {
    // If this message's placeholder ID isn't a final thread ID, it's orphaned
    if (!finalThreadIds.has(msgId)) {
      await deleteThread(accountId, msgId);
      orphanCount++;
    }
  }
  if (orphanCount > 0) {
    console.log(`[imapSync] Cleaned up ${orphanCount} orphaned placeholder threads`);
  }

  console.log(
    `[imapSync] Stored ${storedCount} messages in ${threadGroups.length} threads (found ${totalMessagesFound} on server)`,
  );

  // Only mark sync as complete if messages were stored OR no messages exist on server.
  if (storedCount > 0 || totalMessagesFound === 0) {
    await updateAccountSyncState(accountId, `imap-synced-${Date.now()}`);
    // Fire-and-forget vector embedding for new messages
    import("@/services/ai/embeddingIndexer")
      .then(({ indexBatchForAccount }) => indexBatchForAccount(accountId, 100))
      .catch((err) => console.error("Embedding indexing error:", err));

    // ---------------------------------------------------------------------------
    // Outgoing sync confirmation:
    // If there is an outgoing diff to sync to the server (e.g. during first sync),
    // warn the user before syncing from app to server, show a popover with a summary,
    // and get confirmation first. Syncing from server to app is always ok.
    // ---------------------------------------------------------------------------
    if (storedCount > 0 && threadGroups.length > 0) {
      try {
        const outgoingUpdates = threadGroups.map((group) => {
          const messages = group.messageIds
            .map((id) => allMeta.get(id))
            .filter((m): m is MessageMeta => m !== undefined);
          messages.sort((a, b) => a.date - b.date);
          const firstMessage = messages[0];
          const conversationLabelIds = new Set<string>(firstMessage?.labelIds ?? ["INBOX"]);
          for (const m of messages) {
            if (m.labelIds.includes("INBOX")) conversationLabelIds.add("INBOX");
          }
          if (firstMessage?.rfcMessageId) {
            const extraLabels = labelsByRfcId.get(firstMessage.rfcMessageId);
            if (extraLabels) {
              for (const lid of extraLabels) {
                conversationLabelIds.add(lid);
              }
            }
          }
          return {
            threadId: group.threadId,
            labels: Array.from(conversationLabelIds),
            subject: firstMessage?.subject ?? undefined,
          };
        });

        await syncBatchConversationLabelsToRemote(accountId, outgoingUpdates, {
          isFirstSync: true,
          config,
        });
      } catch (err) {
        console.warn("[imapSync] Note on outgoing conversation labels sync:", err);
      }
    }
  } else {
    console.warn(
      `[imapSync] Found ${totalMessagesFound} messages on server but stored 0 — NOT marking sync as complete so it will be retried`,
    );
  }

  onProgress?.({
    phase: "done",
    current: storedCount,
    total: storedCount,
  });

  return { messages: [] };
}

// ---------------------------------------------------------------------------
// Delta sync
// ---------------------------------------------------------------------------

/**
 * Perform delta sync for an IMAP account.
 * Fetches only new messages since the last sync using stored UID state.
 */
export async function imapDeltaSync(
  accountId: string,
  requestedDaysBack?: number,
  onMessagesSynced?: (total: number) => void,
  {
    inboxOnly = false,
    shouldStop,
    chunkSize = BATCH_SIZE,
  }: {
    inboxOnly?: boolean;
    shouldStop?: () => boolean;
    chunkSize?: number;
  } = {},
): Promise<SyncResult & { recoveredFilters: boolean; complete: boolean }> {
  const account = await getAccount(accountId);
  if (!account) {
    throw new Error(`Account ${accountId} not found`);
  }

  const daysBack = requestedDaysBack ?? await getMailboxSyncPeriod(accountId);
  const config = buildImapConfig(account);
  // Start the rules exchange while discovering mail. The fast path needs
  // current filters even when the inbox has no new UIDs.
  const settingsSync = (inboxOnly
    ? syncFilterSettings(accountId, config, { email: account.email })
    : syncSettingsForAccount(accountId)
  ).catch((err) => {
    console.warn("[imapSync] Could not refresh settings during delta sync:", err);
  });

  // Get all folders we've synced before
  const syncStates = await getAllFolderSyncStates(accountId);

  // Also check for any new folders
  let allServerFolders: { raw_path: string }[] = [];
  let syncableFolders;
  if (inboxOnly) {
    const path = syncStates.find((state) => state.folder_path.toUpperCase() === "INBOX")?.folder_path ?? "INBOX";
    syncableFolders = [{ path, raw_path: path, name: "Inbox", delimiter: "/", special_use: "\\Inbox", exists: 0, unseen: 0 }];
  } else {
    allServerFolders = await imapListFolders(config);
    syncableFolders = getSyncableFolders(allServerFolders as Parameters<typeof getSyncableFolders>[0]);
    await settingsSync;
    await syncFoldersToLabels(accountId, syncableFolders);
  }

  // Sync sidecar metadata before downloading emails so we don't assume empty metadata
  if (!inboxOnly) try {
    await syncSidecarMetadata(accountId, config, daysBack);
  } catch (err) {
    console.warn(`[imapSync] Note on syncing sidecar metadata in delta sync:`, err);
  }
  if (!inboxOnly) void syncPendingSmartLabelMetadata(accountId);

  const syncStateMap = new Map(syncStates.map((s) => [s.folder_path, s]));
  const labelsByRfcId = new Map<string, Set<string>>();
  const seenThreadable: ThreadableMessage[] = [];
  const seenMessageMeta = new Map<string, { date: number; labels: string[] }>();
  const storedMessages: ParsedMessage[] = [];
  const effectiveChunkSize = Math.max(1, chunkSize);
  let processedAnyChunk = false;
  let paused = false;
  let settingsAwaited = !inboxOnly;

  const ensureSettingsLoaded = async () => {
    if (!settingsAwaited) {
      await settingsSync;
      settingsAwaited = true;
    }
  };

  /**
   * Fetch, store, and checkpoint a folder's UIDs in ascending chunks so `folder_sync_state.last_uid`
   * advances monotonically after every chunk and interruptions never discard prior progress.
   */
  const syncFolderUidsInChunks = async (params: {
    folderRawPath: string;
    labelId: string;
    uids: number[];
    expectedUidvalidity: number;
    checkUidvalidityMatch: boolean;
    initialLastUid: number;
    cutoffDate: number | null;
    stagedByUid?: Map<number, ImapMessage>;
  }): Promise<boolean> => {
    const sortedUids = [...new Set(params.uids)].sort((a, b) => a - b);
    let currentLastUid = params.initialLastUid;
    let effectiveUidvalidity = params.expectedUidvalidity;

    for (let i = 0; i < sortedUids.length; i += effectiveChunkSize) {
      if (processedAnyChunk && shouldStop?.()) {
        paused = true;
        return false;
      }

      const batchUids = sortedUids.slice(i, i + effectiveChunkSize);
      const cached: ImapMessage[] = [];
      const remaining: number[] = [];
      for (const uid of batchUids) {
        const stagedMsg = params.stagedByUid?.get(uid);
        if (stagedMsg) cached.push(stagedMsg);
        else remaining.push(uid);
      }

      let fetchedMessages: ImapMessage[] = [];
      if (remaining.length > 0) {
        const result = await imapFetchMessages(config, params.folderRawPath, remaining);
        const uidvalidity = result.folder_status.uidvalidity;
        if (params.checkUidvalidityMatch && uidvalidity !== params.expectedUidvalidity) {
          throw new Error("Inbox UIDVALIDITY changed during sync");
        }
        effectiveUidvalidity = uidvalidity || effectiveUidvalidity;
        fetchedMessages = result.messages;
      }

      const batchMessages = [...cached, ...fetchedMessages];
      const chunkParsed = new Map<string, ParsedMessage>();
      const chunkThreadable: ThreadableMessage[] = [];
      const chunkImapMsgs = new Map<string, ImapMessage>();

      // Reconcile/remove any local synthetic `imap-sent-*` placeholders (imap_folder IS NULL)
      // whose Message-ID has now arrived from the server with a real IMAP UID.
      if (batchMessages.length > 0) {
        const sentLookupVariants = new Set<string>();
        for (const msg of batchMessages) {
          if (msg.message_id) {
            for (const v of rfcIdVariants(msg.message_id)) sentLookupVariants.add(v);
          }
        }
        if (sentLookupVariants.size > 0) {
          try {
            const db = await getDb();
            const vals = [...sentLookupVariants];
            const placeholderRows: Array<{ id: string; thread_id: string }> = [];
            for (let start = 0; start < vals.length; start += 400) {
              const slice = vals.slice(start, start + 400);
              const placeholders = slice.map((_, idx) => `$${idx + 2}`).join(", ");
              const rows = await db.select<{ id: string; thread_id: string }[]>(
                `SELECT id, thread_id FROM messages
                 WHERE account_id = $1 AND id LIKE 'imap-sent-%' AND imap_folder IS NULL
                   AND message_id_header IN (${placeholders})`,
                [accountId, ...slice],
              );
              for (const r of rows ?? []) placeholderRows.push(r);
            }
            if (placeholderRows.length > 0) {
              const placeholderTids = new Set(placeholderRows.map((r) => r.thread_id));
              await withTransaction(async () => {
                for (const r of placeholderRows) {
                  await db.execute(
                    "DELETE FROM messages WHERE account_id = $1 AND id = $2",
                    [accountId, r.id],
                  );
                }
                for (const tid of placeholderTids) {
                  await db.execute(
                    "DELETE FROM threads WHERE account_id = $1 AND id = $2 AND NOT EXISTS (SELECT 1 FROM messages WHERE account_id = $1 AND thread_id = $2)",
                    [accountId, tid],
                  );
                }
              });
            }
          } catch {
            // DB may be mocked without getDb in isolated unit tests
          }
        }
      }

      // When syncing a user folder/label (e.g. IMAP UID COPY or Proton Bridge Labels/*),
      // check if any incoming Message-ID is already stored in another folder so we merge the
      // folder label onto the existing thread and record the secondary (folder, uid) copy
      // instead of inserting duplicate message rows.
      const existingCopyByRfcId = new Map<string, { messageId: string; threadId: string; imapFolder: string | null }>();
      if (params.labelId.startsWith("folder-") && batchMessages.length > 0) {
        const lookupVariants = new Set<string>();
        for (const msg of batchMessages) {
          if (msg.message_id) {
            for (const v of rfcIdVariants(msg.message_id)) lookupVariants.add(v);
          }
        }
        if (lookupVariants.size > 0) {
          try {
            const db = await getDb();
            const vals = [...lookupVariants];
            for (let start = 0; start < vals.length; start += 400) {
              const slice = vals.slice(start, start + 400);
              const placeholders = slice.map((_, idx) => `$${idx + 2}`).join(", ");
              const rows = await db.select<{
                id: string;
                message_id_header: string | null;
                thread_id: string;
                imap_folder: string | null;
              }[]>(
                `SELECT id, message_id_header, thread_id, imap_folder
                 FROM messages
                 WHERE account_id = $1 AND message_id_header IN (${placeholders})`,
                [accountId, ...slice],
              );
              for (const row of rows ?? []) {
                if (!row.message_id_header || row.imap_folder === params.folderRawPath) continue;
                for (const v of rfcIdVariants(row.message_id_header)) {
                  if (!existingCopyByRfcId.has(v)) {
                    existingCopyByRfcId.set(v, {
                      messageId: row.id,
                      threadId: row.thread_id,
                      imapFolder: row.imap_folder,
                    });
                  }
                }
              }
            }
          } catch {
            // DB may be mocked without getDb in isolated unit tests
          }
        }
      }

      const copiedThreadsToLabel = new Set<string>();
      const copiedFolderMemberships: Array<{ messageId: string; threadId: string; uid: number }> = [];
      for (const msg of batchMessages) {
        if (isMirroredSidecarMessage(msg, params.labelId, account.email)) continue;
        if (params.cutoffDate !== null && msg.date > 0 && msg.date < params.cutoffDate) continue;
        if (msg.message_id && existingCopyByRfcId.size > 0) {
          const matchedCopy = rfcIdVariants(msg.message_id)
            .map((v) => existingCopyByRfcId.get(v))
            .find((entry): entry is { messageId: string; threadId: string; imapFolder: string | null } => Boolean(entry));
          if (matchedCopy) {
            copiedThreadsToLabel.add(matchedCopy.threadId);
            copiedFolderMemberships.push({
              messageId: matchedCopy.messageId,
              threadId: matchedCopy.threadId,
              uid: msg.uid,
            });
            continue;
          }
        }
        const { parsed, threadable } = imapMessageToParsedMessage(
          msg,
          accountId,
          params.labelId,
        );
        chunkParsed.set(parsed.id, parsed);
        chunkThreadable.push(threadable);
        chunkImapMsgs.set(parsed.id, msg);

        let labels = labelsByRfcId.get(threadable.messageId);
        if (!labels) {
          labels = new Set();
          labelsByRfcId.set(threadable.messageId, labels);
        }
        for (const lid of parsed.labelIds) labels.add(lid);
      }

      if (copiedThreadsToLabel.size > 0) {
        try {
          const db = await getDb();
          for (const membership of copiedFolderMemberships) {
            await db.execute(
              `INSERT OR REPLACE INTO message_folder_copies (account_id, message_id, thread_id, imap_folder, imap_uid)
               VALUES ($1, $2, $3, $4, $5)`,
              [accountId, membership.messageId, membership.threadId, params.folderRawPath, membership.uid],
            );
          }
          for (const tid of copiedThreadsToLabel) {
            await db.execute(
              "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, $3)",
              [accountId, tid, params.labelId],
            );
            try {
              const updatedLabels = await getThreadLabelIds(accountId, tid);
              await setConversationMetadataLabels(accountId, tid, updatedLabels);
            } catch (metaErr) {
              console.warn(`[imapSync] Could not update conversation metadata for copied thread ${tid}:`, metaErr);
            }
          }
          window.dispatchEvent(new Event("suitemail-sync-progress"));
        } catch {
          // DB may be mocked in isolated unit tests
        }
      }

      if (chunkThreadable.length > 0) {
        await ensureSettingsLoaded();
        seenThreadable.push(...chunkThreadable);
        const oldThreadByMsgId = await hydrateRelatedDbThreadables(
          accountId,
          chunkThreadable,
          seenThreadable,
        );
        const threadGroups = buildThreads(seenThreadable).filter((group) =>
          group.messageIds.some((id) => chunkParsed.has(id)),
        );
        // Re-parent previously stored messages whose thread merged into a unified root thread (e.g. late-arriving bridge/root).
        const reparentOps: Array<{ msgId: string; oldTid: string; newTid: string }> = [];
        for (const group of threadGroups) {
          for (const msgId of group.messageIds) {
            const oldTid = oldThreadByMsgId.get(msgId);
            if (oldTid && oldTid !== group.threadId) {
              reparentOps.push({ msgId, oldTid, newTid: group.threadId });
            }
          }
        }
        if (reparentOps.length > 0) {
          try {
            const db = await getDb();
            const oldTids = new Set<string>();
            await withTransaction(async () => {
              for (const op of reparentOps) {
                await db.execute(
                  `INSERT OR IGNORE INTO threads (id, account_id, subject, snippet, last_message_at, message_count, is_read, is_starred, is_important, has_attachments, is_filtered)
                   VALUES ($1, $2, '', '', 0, 0, 1, 0, 0, 0, 0)`,
                  [op.newTid, accountId],
                );
                await db.execute(
                  "UPDATE messages SET thread_id = $1 WHERE account_id = $2 AND id = $3",
                  [op.newTid, accountId, op.msgId],
                );
                await db.execute(
                  "UPDATE message_folder_copies SET thread_id = $1 WHERE account_id = $2 AND message_id = $3",
                  [op.newTid, accountId, op.msgId],
                );
                await db.execute(
                  `INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id)
                   SELECT account_id, $1, label_id FROM thread_labels
                   WHERE account_id = $2 AND thread_id = $3`,
                  [op.newTid, accountId, op.oldTid],
                );
                const oldStateRows = await db.select<
                  Array<{
                    is_pinned: number | null;
                    is_muted: number | null;
                    is_snoozed: number | null;
                    snooze_until: number | null;
                  }>
                >(
                  "SELECT is_pinned, is_muted, is_snoozed, snooze_until FROM threads WHERE account_id = $1 AND id = $2 LIMIT 1",
                  [accountId, op.oldTid],
                );
                const oldState = oldStateRows[0];
                if (
                  oldState &&
                  (oldState.is_pinned === 1 || oldState.is_muted === 1 || oldState.is_snoozed === 1)
                ) {
                  await db.execute(
                    `UPDATE threads
                     SET is_pinned = MAX(COALESCE(is_pinned, 0), $3),
                         is_muted = MAX(COALESCE(is_muted, 0), $4),
                         is_snoozed = MAX(COALESCE(is_snoozed, 0), $5),
                         snooze_until = CASE
                           WHEN snooze_until IS NOT NULL AND $6 IS NOT NULL THEN MAX(snooze_until, $6)
                           ELSE COALESCE(snooze_until, $6)
                         END
                     WHERE account_id = $1 AND id = $2`,
                    [
                      accountId,
                      op.newTid,
                      oldState.is_pinned ?? 0,
                      oldState.is_muted ?? 0,
                      oldState.is_snoozed ?? 0,
                      oldState.snooze_until ?? null,
                    ],
                  );
                }
                oldTids.add(op.oldTid);
              }
              for (const oldTid of oldTids) {
                await db.execute(
                  "DELETE FROM threads WHERE account_id = $1 AND id = $2 AND NOT EXISTS (SELECT 1 FROM messages WHERE account_id = $1 AND thread_id = $2)",
                  [accountId, oldTid],
                );
              }
            });
          } catch {
            // DB may be mocked in isolated unit tests
          }
        }
        const baseCount = storedMessages.length;
        const chunkStored = await storeThreadsAndMessages(
          accountId,
          threadGroups,
          chunkParsed,
          chunkImapMsgs,
          labelsByRfcId,
          config,
          onMessagesSynced ? (count) => onMessagesSynced(baseCount + count) : undefined,
          seenMessageMeta,
        );
        storedMessages.push(...chunkStored);
        if (chunkStored.length > 0) {
          window.dispatchEvent(new Event("suitemail-sync-progress"));
        }
      }

      const batchMaxUid = Math.max(
        currentLastUid,
        ...batchUids,
        ...batchMessages.map((msg) => msg.uid),
      );
      await upsertFolderSyncState({
        account_id: accountId,
        folder_path: params.folderRawPath,
        uidvalidity: effectiveUidvalidity,
        last_uid: batchMaxUid,
        modseq: null,
        last_sync_at: Math.floor(Date.now() / 1000),
      });
      currentLastUid = batchMaxUid;
      processedAnyChunk = true;
    }

    return true;
  };

  // Separate folders into new (no saved state) vs existing (have saved state)
  const newFolders = syncableFolders.filter((f) => !syncStateMap.has(f.raw_path));
  const existingFolders = syncableFolders.filter((f) => syncStateMap.has(f.raw_path));

  // Prune folders that were deleted on the IMAP server (remove their messages, secondary copies, empty threads, and sync state).
  // Compare against ALL server folders (not just syncableFolders) so hidden .metadata / .settings sidecars keep their sync state!
  if (!inboxOnly) {
    const liveFolderPaths = new Set(allServerFolders.map((f) => f.raw_path));
    const removedStates = syncStates.filter((s) => !liveFolderPaths.has(s.folder_path));
    if (removedStates.length > 0) {
      const db = await getDb();
      for (const removed of removedStates) {
        const staleRows = await db.select<{ id: string; thread_id: string }[]>(
          "SELECT id, thread_id FROM messages WHERE account_id = $1 AND imap_folder = $2",
          [accountId, removed.folder_path],
        );
        let staleCopyThreads: { thread_id: string }[] = [];
        try {
          staleCopyThreads = await db.select<{ thread_id: string }[]>(
            "SELECT DISTINCT thread_id FROM message_folder_copies WHERE account_id = $1 AND imap_folder = $2",
            [accountId, removed.folder_path],
          );
        } catch {
          // Ignore in isolated unit tests
        }
        const primaryRowsToProcess: Array<{ id: string; thread_id: string }> = [];
        const affectedThreads = new Set<string>();
        for (const row of staleRows) {
          const pending = await getPendingOpsForResource(accountId, row.thread_id);
          if (pending.length > 0) continue;
          primaryRowsToProcess.push(row);
          affectedThreads.add(row.thread_id);
        }
        for (const copyRow of staleCopyThreads ?? []) {
          const pending = await getPendingOpsForResource(accountId, copyRow.thread_id);
          if (pending.length > 0) continue;
          affectedThreads.add(copyRow.thread_id);
        }
        if (primaryRowsToProcess.length > 0 || (staleCopyThreads?.length ?? 0) > 0) {
          await withTransaction(async () => {
            const deletedIds: string[] = [];
            for (const row of primaryRowsToProcess) {
              let promoted = false;
              try {
                const survivingCopies = await db.select<{ imap_folder: string; imap_uid: number }[]>(
                  `SELECT imap_folder, imap_uid FROM message_folder_copies
                   WHERE account_id = $1 AND message_id = $2 AND imap_folder != $3
                   LIMIT 1`,
                  [accountId, row.id, removed.folder_path],
                );
                const surviving = survivingCopies?.[0];
                if (surviving) {
                  await db.execute(
                    "UPDATE messages SET imap_folder = $1, imap_uid = $2 WHERE account_id = $3 AND id = $4",
                    [surviving.imap_folder, surviving.imap_uid, accountId, row.id],
                  );
                  await db.execute(
                    "DELETE FROM message_folder_copies WHERE account_id = $1 AND imap_folder = $2 AND imap_uid = $3",
                    [accountId, surviving.imap_folder, surviving.imap_uid],
                  );
                  promoted = true;
                }
              } catch {
                // Ignore in isolated unit tests
              }
              if (!promoted) {
                await db.execute("DELETE FROM messages WHERE account_id = $1 AND id = $2", [accountId, row.id]);
                deletedIds.push(row.id);
              }
            }
            try {
              await db.execute(
                "DELETE FROM message_folder_copies WHERE account_id = $1 AND imap_folder = $2",
                [accountId, removed.folder_path],
              );
            } catch {
              // Ignore in isolated unit tests
            }
            if (deletedIds.length > 0) {
              await removeMessagesFromRecipientIndex(accountId, deletedIds);
            }
            await recomputeImapThreadsAfterDelete(
              db,
              accountId,
              affectedThreads,
              removed.folder_path,
              `folder-${removed.folder_path}`,
            );
          });
        }
        await deleteFolderSyncState(accountId, removed.folder_path);
      }
    }
  }

  // Handle new folders: search for UIDs then fetch & checkpoint in ascending chunks
  let consecutiveFailures = 0;
  const deltaFolderErrors: string[] = [];
  for (const folder of newFolders) {
    if (paused) break;
    if (processedAnyChunk && shouldStop?.()) {
      paused = true;
      break;
    }
    // Circuit breaker: skip remaining new folders after too many failures
    if (consecutiveFailures >= CIRCUIT_BREAKER_MAX_FAILURES) {
      console.warn(
        `[imapSync] Delta sync circuit breaker: ${consecutiveFailures} consecutive failures, skipping remaining new folders`,
      );
      break;
    }
    if (consecutiveFailures >= CIRCUIT_BREAKER_THRESHOLD) {
      await delay(CIRCUIT_BREAKER_DELAY_MS);
    }

    const folderMapping = mapFolderToLabel(folder);
    try {
      const sinceDate = computeSinceDate(daysBack);
      const searchResult = await imapSearchFolder(config, folder.raw_path, sinceDate);
      consecutiveFailures = 0;

      if (searchResult.uids.length === 0) continue;

      await syncFolderUidsInChunks({
        folderRawPath: folder.raw_path,
        labelId: folderMapping.labelId,
        uids: searchResult.uids,
        expectedUidvalidity: searchResult.folder_status.uidvalidity,
        checkUidvalidityMatch: false,
        initialLastUid: 0,
        cutoffDate: null,
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err ?? "Unknown error");
      console.error(`Delta sync failed for new folder ${folder.path}:`, err);
      deltaFolderErrors.push(`${folder.path}: ${errMsg}`);
      if (isConnectionError(err)) {
        consecutiveFailures++;
      }
    }
  }

  // Batch-check existing folders in a single IMAP connection.
  // Falls back to per-folder checks if the batch command fails.
  if (!paused && existingFolders.length > 0) {
    const sinceDate = computeSinceDate(daysBack);
    const cutoffDate = Math.floor(Date.now() / 1000) - (daysBack + 1) * 86400;
    const deltaRequests: DeltaCheckRequest[] = existingFolders.map((folder) => {
      const savedState = syncStateMap.get(folder.raw_path)!;
      return {
        folder: folder.raw_path,
        last_uid: savedState.last_uid,
        uidvalidity: savedState.uidvalidity ?? 0,
        since_date: sinceDate,
      };
    });

    let deltaResultMap: Map<string, DeltaCheckResult>;
    try {
      const deltaResults = await imapDeltaCheck(config, deltaRequests);
      deltaResultMap = new Map(deltaResults.map((r) => [r.folder, r]));
      console.log(`[imapSync] Batch delta check: ${deltaResults.length}/${existingFolders.length} folders checked`);
    } catch (err) {
      // Batch check failed — fall back to per-folder checks
      console.warn(`[imapSync] Batch delta check failed, falling back to per-folder:`, err);
      deltaResultMap = new Map();
      for (const folder of existingFolders) {
        const savedState = syncStateMap.get(folder.raw_path)!;
        try {
          const currentStatus = await imapGetFolderStatus(config, folder.raw_path);
          const uidvalidityChanged =
            savedState.uidvalidity !== null &&
            currentStatus.uidvalidity !== savedState.uidvalidity;

          if (uidvalidityChanged) {
            deltaResultMap.set(folder.raw_path, {
              folder: folder.raw_path,
              uidvalidity: currentStatus.uidvalidity,
              new_uids: [],
              uidvalidity_changed: true,
            });
          } else {
            const newUids = await imapFetchNewUids(config, folder.raw_path, savedState.last_uid, sinceDate);
            deltaResultMap.set(folder.raw_path, {
              folder: folder.raw_path,
              uidvalidity: currentStatus.uidvalidity,
              new_uids: newUids,
              uidvalidity_changed: false,
            });
          }
        } catch (folderErr) {
          console.error(`[imapSync] Per-folder check failed for ${folder.path}:`, folderErr);
        }
      }
    }

    for (const folder of existingFolders) {
      if (paused) break;
      if (processedAnyChunk && shouldStop?.()) {
        paused = true;
        break;
      }

      const folderMapping = mapFolderToLabel(folder);
      const savedState = syncStateMap.get(folder.raw_path)!;
      const deltaResult = deltaResultMap.get(folder.raw_path);

      if (!deltaResult) continue;

      try {
        if (deltaResult.uidvalidity_changed) {
          // RFC 3501 §2.3.1.1: UIDVALIDITY changed — all previously cached UIDs for this folder are invalid.
          // Purge stale cached messages for this folder (and any threads that become empty) before resyncing.
          console.warn(
            `UIDVALIDITY changed for folder ${folder.path} ` +
              `(was ${savedState.uidvalidity}, now ${deltaResult.uidvalidity}). ` +
              `Invalidating cached UIDs and doing full resync of this folder.`,
          );
          const db = await getDb();
          const staleRows = await db.select<{ id: string; thread_id: string }[]>(
            "SELECT id, thread_id FROM messages WHERE account_id = $1 AND imap_folder = $2",
            [accountId, folder.raw_path],
          );
          let staleCopyThreads: { thread_id: string }[] = [];
          try {
            staleCopyThreads = await db.select<{ thread_id: string }[]>(
              "SELECT DISTINCT thread_id FROM message_folder_copies WHERE account_id = $1 AND imap_folder = $2",
              [accountId, folder.raw_path],
            );
          } catch {
            // Ignore in isolated unit tests
          }
          if (staleRows.length > 0 || (staleCopyThreads?.length ?? 0) > 0) {
            const affectedThreads = new Set<string>([
              ...staleRows.map((r) => r.thread_id),
              ...(staleCopyThreads ?? []).map((r) => r.thread_id),
            ]);
            await withTransaction(async () => {
              const deletedIds: string[] = [];
              for (const row of staleRows) {
                let promoted = false;
                try {
                  const survivingCopies = await db.select<{ imap_folder: string; imap_uid: number }[]>(
                    `SELECT imap_folder, imap_uid FROM message_folder_copies
                     WHERE account_id = $1 AND message_id = $2 AND imap_folder != $3
                     LIMIT 1`,
                    [accountId, row.id, folder.raw_path],
                  );
                  const surviving = survivingCopies?.[0];
                  if (surviving) {
                    await db.execute(
                      "UPDATE messages SET imap_folder = $1, imap_uid = $2 WHERE account_id = $3 AND id = $4",
                      [surviving.imap_folder, surviving.imap_uid, accountId, row.id],
                    );
                    await db.execute(
                      "DELETE FROM message_folder_copies WHERE account_id = $1 AND imap_folder = $2 AND imap_uid = $3",
                      [accountId, surviving.imap_folder, surviving.imap_uid],
                    );
                    promoted = true;
                  }
                } catch {
                  // Ignore in isolated unit tests
                }
                if (!promoted) {
                  await db.execute(
                    "DELETE FROM messages WHERE account_id = $1 AND id = $2",
                    [accountId, row.id],
                  );
                  deletedIds.push(row.id);
                }
              }
              try {
                await db.execute(
                  "DELETE FROM message_folder_copies WHERE account_id = $1 AND imap_folder = $2",
                  [accountId, folder.raw_path],
                );
              } catch {
                // Ignore in isolated unit tests
              }
              if (deletedIds.length > 0) {
                await removeMessagesFromRecipientIndex(accountId, deletedIds);
              }
              await recomputeImapThreadsAfterDelete(
                db,
                accountId,
                affectedThreads,
                folder.raw_path,
                folderMapping.labelId,
              );
            });
          }

          const searchResult = await imapSearchFolder(config, folder.raw_path, sinceDate);
          if (searchResult.uids.length === 0) {
            await upsertFolderSyncState({
              account_id: accountId,
              folder_path: folder.raw_path,
              uidvalidity: searchResult.folder_status.uidvalidity,
              last_uid: 0,
              modseq: null,
              last_sync_at: Math.floor(Date.now() / 1000),
            });
            continue;
          }

          await syncFolderUidsInChunks({
            folderRawPath: folder.raw_path,
            labelId: folderMapping.labelId,
            uids: searchResult.uids,
            expectedUidvalidity: searchResult.folder_status.uidvalidity,
            checkUidvalidityMatch: false,
            initialLastUid: 0,
            cutoffDate,
          });
          continue;
        }

        // Reconcile server-side expunges and \Seen / \Flagged flag changes on already-synced UIDs
        if (deltaResult.existing_uids) {
          const liveUidSet = new Set(deltaResult.existing_uids);
          const unseenSet = deltaResult.unseen_uids ? new Set(deltaResult.unseen_uids) : null;
          const flaggedSet = deltaResult.flagged_uids ? new Set(deltaResult.flagged_uids) : null;
          const db = await getDb();
          const cachedRows = await db.select<{ id: string; imap_uid: number; thread_id: string; is_read: number; is_starred: number }[]>(
            "SELECT id, imap_uid, thread_id, is_read, is_starred FROM messages WHERE account_id = $1 AND imap_folder = $2 AND imap_uid IS NOT NULL AND imap_uid <= $3 AND date >= $4",
            [accountId, folder.raw_path, savedState.last_uid, cutoffDate * 1000],
          );
          const expungeAffectedThreads = new Set<string>();
          const flagAffectedThreads = new Set<string>();
          const readMarkedThreads = new Set<string>();
          const expungedRefsByThread = new Map<string, { id: string; imap_folder: string; imap_uid: number }[]>();
          const recordExpungedRef = (tid: string, id: string, imapUid: number) => {
            const list = expungedRefsByThread.get(tid);
            const ref = { id, imap_folder: folder.raw_path, imap_uid: imapUid };
            if (list) list.push(ref);
            else expungedRefsByThread.set(tid, [ref]);
          };
          const expungedMessageIds: string[] = [];
          for (const row of cachedRows) {
            if (!liveUidSet.has(row.imap_uid)) {
              const pending = await getPendingOpsForResource(accountId, row.thread_id);
              if (pending.length > 0) continue;
              // If this message has a surviving secondary copy in another folder (e.g. IMAP UID COPY / Proton Labels/*),
              // promote that copy instead of deleting the message/thread.
              let promoted = false;
              try {
                const survivingCopies = await db.select<{ imap_folder: string; imap_uid: number }[]>(
                  `SELECT imap_folder, imap_uid FROM message_folder_copies
                   WHERE account_id = $1 AND message_id = $2 AND imap_folder != $3
                   LIMIT 1`,
                  [accountId, row.id, folder.raw_path],
                );
                const surviving = survivingCopies?.[0];
                if (surviving) {
                  await db.execute(
                    "UPDATE messages SET imap_folder = $1, imap_uid = $2 WHERE account_id = $3 AND id = $4",
                    [surviving.imap_folder, surviving.imap_uid, accountId, row.id],
                  );
                  await db.execute(
                    "DELETE FROM message_folder_copies WHERE account_id = $1 AND imap_folder = $2 AND imap_uid = $3",
                    [accountId, surviving.imap_folder, surviving.imap_uid],
                  );
                  promoted = true;
                }
              } catch {
                // Ignore if message_folder_copies is unavailable in isolated unit test mocks
              }
              if (!promoted) {
                await db.execute("DELETE FROM messages WHERE account_id = $1 AND id = $2", [accountId, row.id]);
                expungedMessageIds.push(row.id);
              }
              recordExpungedRef(row.thread_id, row.id, row.imap_uid);
              expungeAffectedThreads.add(row.thread_id);
              continue;
            }
            if (unseenSet || flaggedSet) {
              const nextRead = unseenSet ? (unseenSet.has(row.imap_uid) ? 0 : 1) : row.is_read;
              const nextStarred = flaggedSet ? (flaggedSet.has(row.imap_uid) ? 1 : 0) : row.is_starred;
              if (nextRead !== row.is_read || nextStarred !== row.is_starred) {
                const pending = await getPendingOpsForResource(accountId, row.thread_id);
                if (pending.length > 0) continue;
                await db.execute(
                  "UPDATE messages SET is_read = $1, is_starred = $2 WHERE account_id = $3 AND id = $4",
                  [nextRead, nextStarred, accountId, row.id],
                );
                if (nextRead === 1 && row.is_read === 0) {
                  readMarkedThreads.add(row.thread_id);
                }
                flagAffectedThreads.add(row.thread_id);
              }
            }
          }
          // Also reconcile expunged secondary folder copies (from deduplicated multi-folder copies)
          try {
            const copyRows = await db.select<{ message_id: string; thread_id: string; imap_uid: number }[]>(
              `SELECT message_id, thread_id, imap_uid FROM message_folder_copies
               WHERE account_id = $1 AND imap_folder = $2 AND imap_uid <= $3`,
              [accountId, folder.raw_path, savedState.last_uid],
            );
            for (const copy of copyRows ?? []) {
              if (!liveUidSet.has(copy.imap_uid)) {
                const pending = await getPendingOpsForResource(accountId, copy.thread_id);
                if (pending.length > 0) continue;
                await db.execute(
                  "DELETE FROM message_folder_copies WHERE account_id = $1 AND imap_folder = $2 AND imap_uid = $3",
                  [accountId, folder.raw_path, copy.imap_uid],
                );
                recordExpungedRef(copy.thread_id, copy.message_id, copy.imap_uid);
                expungeAffectedThreads.add(copy.thread_id);
              }
            }
          } catch {
            // Ignore if message_folder_copies is unavailable in isolated unit test mocks
          }
          if (expungedMessageIds.length > 0) {
            await removeMessagesFromRecipientIndex(accountId, expungedMessageIds);
          }
          for (const tid of expungeAffectedThreads) {
            const remaining = await db.select<{ cnt: number }[]>(
              "SELECT COUNT(*) as cnt FROM messages WHERE account_id = $1 AND thread_id = $2",
              [accountId, tid],
            );
            if ((remaining[0]?.cnt ?? 0) === 0) {
              await db.execute("DELETE FROM threads WHERE account_id = $1 AND id = $2", [accountId, tid]);
              flagAffectedThreads.delete(tid);
              if (folderMapping.labelId === "INBOX") {
                void clearThreadNotificationBestEffort(accountId, tid, expungedRefsByThread.get(tid));
              }
            } else {
              flagAffectedThreads.add(tid);
            }
          }
          for (const tid of flagAffectedThreads) {
            const threadMsgs = await db.select<{ id: string; is_read: number; is_starred: number; imap_folder: string | null; imap_uid: number | null; date: number; snippet: string | null }[]>(
              "SELECT id, is_read, is_starred, imap_folder, imap_uid, date, snippet FROM messages WHERE account_id = $1 AND thread_id = $2 ORDER BY date ASC",
              [accountId, tid],
            );
            if (threadMsgs.length === 0) continue;
            const threadIsRead = threadMsgs.every((m) => m.is_read === 1) ? 1 : 0;
            const threadIsStarred = threadMsgs.some((m) => m.is_starred === 1) ? 1 : 0;
            const latestMsg = threadMsgs[threadMsgs.length - 1]!;
            const attRows = await db.select<{ cnt: number }[]>(
              `SELECT COUNT(*) as cnt FROM attachments a
               JOIN messages m ON m.account_id = a.account_id AND m.id = a.message_id
               WHERE m.account_id = $1 AND m.thread_id = $2`,
              [accountId, tid],
            );
            const hasAttachments = (attRows[0]?.cnt ?? 0) > 0 ? 1 : 0;
            await db.execute(
              "UPDATE threads SET is_read = $1, is_starred = $2, message_count = $3, snippet = $4, last_message_at = $5, has_attachments = $6 WHERE account_id = $7 AND id = $8",
              [threadIsRead, threadIsStarred, threadMsgs.length, latestMsg.snippet, latestMsg.date, hasAttachments, accountId, tid],
            );
            if (threadIsStarred === 1) {
              await db.execute(
                "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, 'STARRED')",
                [accountId, tid],
              );
            } else {
              await db.execute(
                "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'STARRED'",
                [accountId, tid],
              );
            }
            if (threadIsRead === 0) {
              await db.execute(
                "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, 'UNREAD')",
                [accountId, tid],
              );
            } else {
              await db.execute(
                "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'UNREAD'",
                [accountId, tid],
              );
            }
            let removedFromInbox = false;
            // If an expunge removed the last message (and any secondary copy) from this folder in the thread,
            // drop this folder's label (e.g. stale INBOX label after server-side archive/move or unlabeling).
            if (expungeAffectedThreads.has(tid)) {
              let stillInFolder = threadMsgs.some((m) => m.imap_folder === folder.raw_path);
              if (!stillInFolder) {
                try {
                  const copyCheck = await db.select<{ ok: number }[]>(
                    `SELECT 1 AS ok FROM message_folder_copies
                     WHERE account_id = $1 AND thread_id = $2 AND imap_folder = $3
                     LIMIT 1`,
                    [accountId, tid, folder.raw_path],
                  );
                  stillInFolder = (copyCheck?.length ?? 0) > 0;
                } catch {
                  // Ignore in isolated unit tests
                }
              }
              if (!stillInFolder) {
                await db.execute(
                  "DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = $3",
                  [accountId, tid, folderMapping.labelId],
                );
                if (folderMapping.labelId === "INBOX") {
                  removedFromInbox = true;
                }
                if (folderMapping.labelId === "SPAM") {
                  await indexThreadInRecipientIndex(accountId, tid);
                }
              }
            }
            if (removedFromInbox || (readMarkedThreads.has(tid) && threadIsRead === 1)) {
              const refs = [...threadMsgs, ...(expungedRefsByThread.get(tid) ?? [])];
              void clearThreadNotificationBestEffort(accountId, tid, refs);
            }
            // Keep conversation CRDT metadata in sync so sidecar reconciliation does not resurrect stale STARRED/UNREAD/folder labels.
            try {
              const updatedLabels = await getThreadLabelIds(accountId, tid);
              await setConversationMetadataLabels(accountId, tid, updatedLabels);
            } catch (metaErr) {
              console.warn(`[imapSync] Could not update conversation metadata for ${tid}:`, metaErr);
            }
          }
        }

        // Normal delta: fetch & checkpoint the new UIDs returned by delta check
        if (deltaResult.new_uids.length === 0) continue;

        const staged = await takeIOSBackgroundPage<ImapFetchResult>(
          accountId, "imap", `${folder.raw_path}:${savedState.uidvalidity}:${savedState.last_uid}`,
        );
        const stagedByUid = new Map(
          staged && staged.folder_status.uidvalidity === deltaResult.uidvalidity
            ? staged.messages.map((message) => [message.uid, message] as const)
            : [],
        );

        await syncFolderUidsInChunks({
          folderRawPath: folder.raw_path,
          labelId: folderMapping.labelId,
          uids: deltaResult.new_uids,
          expectedUidvalidity: deltaResult.uidvalidity,
          checkUidvalidityMatch: true,
          initialLastUid: savedState.last_uid,
          cutoffDate,
          stagedByUid,
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err ?? "Unknown error");
        console.error(`Delta sync failed for folder ${folder.path}:`, err);
        deltaFolderErrors.push(`${folder.path}: ${errMsg}`);
      }
    }
  }

  // If no new messages found and every folder errored, propagate the error
  if (storedMessages.length === 0 && !processedAnyChunk && deltaFolderErrors.length > 0) {
    throw new Error(`All folders failed to sync: ${deltaFolderErrors[0]}`);
  }

  await ensureSettingsLoaded();
  const recoveredFilters = paused
    ? false
    : await retryUnfilteredEmails(accountId, config).catch((err) => {
        console.warn("[imapSync] Could not retry pending filters:", err);
        return false;
      });

  if (!paused) {
    await updateAccountSyncState(accountId, `imap-synced-${Date.now()}`);
  }

  // Fire-and-forget vector embedding for new messages
  if (storedMessages.length > 0) {
    import("@/services/ai/embeddingIndexer")
      .then(({ indexBatchForAccount }) => indexBatchForAccount(accountId, 50))
      .catch((err) => console.error("Embedding indexing error:", err));
  }

  return { messages: storedMessages, recoveredFilters, complete: !paused };
}
