import type { ImapConfig, ImapMessage, ImapFetchResult, DeltaCheckRequest, DeltaCheckResult } from "./electronCommands";
import { takeIOSBackgroundPage } from "@/platform/ios";
import {
  imapListFolders,
  imapGetFolderStatus,
  imapFetchMessages,
  imapFetchNewUids,
  imapSearchFolder,
  imapDeltaCheck,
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
import { upsertThread, setThreadLabels, deleteThread, getThreadLabelIds } from "../db/threads";
import { setConversationMetadataLabels } from "../crdt/metadataCrdt";
import { upsertAttachment } from "../db/attachments";
import { getAccount, updateAccountSyncState } from "../db/accounts";
import { withTransaction } from "../db/connection";
import {
  upsertFolderSyncState,
  getAllFolderSyncStates,
} from "../db/folderSyncState";
import {
  buildThreads,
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
  for (let i = 0; i < threadGroups.length; i += THREAD_BATCH_SIZE) {
    const batch = threadGroups.slice(i, i + THREAD_BATCH_SIZE);
    const previousCount = storedMessages.length;
    const threadsToFilter: { threadId: string; messages: ParsedMessage[] }[] = [];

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
        const existingDbMsgs = earlierSeen ? [] : await getMessagesForThread(accountId, group.threadId);

        let labelArray: string[];
        if (earlierSeen) {
          labelArray = earlierSeen.labels;
        } else if (existingDbMsgs.length > 0 && existingDbMsgs[0]!.date < firstMessage.date) {
          // If two emails in the same conversation have different labels,
          // the first email in the thread represents the whole conversation labels.
          // An earlier email in this conversation is already stored in the DB.
          labelArray = await getThreadLabelIds(accountId, group.threadId);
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
          labelArray = [...conversationLabelIds];
        }
        if (seenMessageMeta) {
          for (const msg of messages) {
            seenMessageMeta.set(msg.id, { date: msg.date, labels: labelArray });
          }
        }

        const isRead = messages.every((m) => m.isRead);
        const isStarred = messages.some((m) => m.isStarred);
        const hasAttachments = messages.some((m) => m.hasAttachments);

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
          if (isSidecarEmailSubject(msg.subject)) continue;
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
        const labelArray = [...conversationLabelIds];

        const isRead = messages.every((m) => m.isRead);
        const isStarred = messages.some((m) => m.isStarred);
        const hasAttachments = messages.some((m) => m.hasAttachments);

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
  let syncableFolders;
  if (inboxOnly) {
    const path = syncStates.find((state) => state.folder_path.toUpperCase() === "INBOX")?.folder_path ?? "INBOX";
    syncableFolders = [{ path, raw_path: path, name: "Inbox", delimiter: "/", special_use: "\\Inbox", exists: 0, unseen: 0 }];
  } else {
    syncableFolders = getSyncableFolders(await imapListFolders(config));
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

      for (const msg of batchMessages) {
        if (isSidecarEmailSubject(msg.subject)) continue;
        if (params.cutoffDate !== null && msg.date > 0 && msg.date < params.cutoffDate) continue;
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

      if (chunkThreadable.length > 0) {
        await ensureSettingsLoaded();
        seenThreadable.push(...chunkThreadable);
        const threadGroups = buildThreads(seenThreadable).filter((group) =>
          group.messageIds.some((id) => chunkParsed.has(id)),
        );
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
          // UIDVALIDITY changed — full resync of this folder in ascending chunks
          console.warn(
            `UIDVALIDITY changed for folder ${folder.path} ` +
              `(was ${savedState.uidvalidity}, now ${deltaResult.uidvalidity}). ` +
              `Doing full resync of this folder.`,
          );
          const searchResult = await imapSearchFolder(config, folder.raw_path, sinceDate);
          if (searchResult.uids.length === 0) continue;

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
