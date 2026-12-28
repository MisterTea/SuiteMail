import { GmailClient, type GmailHistoryItem, type GmailMessage, type GmailThread } from "./client";
import { parseGmailMessage, type ParsedMessage } from "./messageParser";
import { upsertLabel } from "../db/labels";
import { deleteThread, upsertThread, setThreadLabels, getThreadLabelIds, getThreadById, getUnfilteredThreadIds } from "../db/threads";
import { upsertMessage, deleteMessage, getThreadMessageStates, setMessageFlags, deleteThreadMessagesExcept, getThreadsMissingBodies, getMessagesForThread } from "../db/messages";
import { getDb } from "../db/connection";
import { upsertAttachment } from "../db/attachments";
import { updateAccountSyncState } from "../db/accounts";
import { deleteEmbeddingsForMessages } from "../db/embeddings";
import { shouldNotifyForMessage, queueNewEmailNotification, clearThreadNotifications } from "../notifications/notificationManager";
import { getMailboxNotificationFilters } from "../notifications/notificationPreferences";
import { applyFiltersToMessages, isEmailFiltered, markEmailFiltered } from "../filters/filterEngine";
import { getSetting, setSetting } from "../db/settings";
import { getMailboxAutoArchiveCategories } from "../ai/mailboxAiSettings";
import { getMutedThreadIds } from "../db/threads";
import { getThreadCategory, getThreadCategoryWithManual, setThreadCategory } from "../db/threadCategories";
import { getVipSenders } from "../db/notificationVips";
import { getPendingOpsForResource } from "../db/pendingOperations";
import { getBundleRule, holdThread, getNextDeliveryTime } from "../db/bundleRules";
import { isSettingsFolder, isSidecarFolder } from "../imap/folderMapper";

/** threads.list page size (Gmail's maximum). */
const LIST_PAGE_SIZE = 500;
/** Download bodies for mail newer than this first; older bodies follow at low priority or when opened. */
export const BODY_PREFETCH_DAYS = 30;
/** Show a determinate progress bar during delta syncs once at least this many items need fetching. */
export const LARGE_SYNC_PROGRESS_THRESHOLD = 20;
/** Target number of affected messages per delta sync checkpoint chunk (~2 Gmail quota bursts). */
export const DELTA_SYNC_CHUNK_SIZE = 32;

async function loadAutoArchiveCategories(accountId: string): Promise<Set<string>> {
  return getMailboxAutoArchiveCategories(accountId);
}

export interface SyncProgress {
  phase: "connecting" | "labels" | "threads" | "messages" | "recent" | "organizing" | "done";
  current: number;
  total: number;
}

export type SyncProgressCallback = (progress: SyncProgress) => void;

/** "full" stores bodies and attachments; "metadata" stores headers and labels only (bodies follow later). */
type StoreMode = "full" | "metadata";

function parseForStorage(message: GmailMessage, mode: StoreMode): ParsedMessage {
  const parsed = parseGmailMessage(message);
  if (mode === "full") return parsed;
  // A metadata response has headers but no MIME parts; multipart/mixed is the usual sign of attachments.
  return { ...parsed, bodyHtml: null, bodyText: null, attachments: [], hasAttachments: message.payload?.mimeType === "multipart/mixed" };
}

/** Options for work that can stop early and resume on the next sync cycle. */
export interface BackfillLimits {
  /** Stop starting new requests after this time (ms since epoch). */
  deadline?: number;
  /** Stop early when this returns true (e.g. the user asked for a sync). */
  shouldStop?: () => boolean;
}

const shouldStop = (limits: BackfillLimits) =>
  (limits.deadline !== undefined && Date.now() >= limits.deadline) || Boolean(limits.shouldStop?.());

/**
 * Rule-based categorization for an inbox thread, plus auto-archive and delivery-schedule holds.
 * Returns the thread's labels after any auto-archive.
 */
async function categorizeInboxThread(
  accountId: string,
  threadId: string,
  labelIds: Set<string>,
  lastMessage: { fromAddress: string | null; listUnsubscribe?: string | null },
  client?: GmailClient,
  autoArchiveCategories?: Set<string>,
): Promise<Set<string>> {
  if (!labelIds.has("INBOX")) return labelIds;
  const existing = await getThreadCategoryWithManual(accountId, threadId);
  // Skip if manually categorized
  if (existing && existing.isManual) return labelIds;
  const { categorizeByRules } = await import("@/services/categorization/ruleEngine");
  const category = categorizeByRules({
    labelIds: [...labelIds],
    fromAddress: lastMessage.fromAddress,
    listUnsubscribe: lastMessage.listUnsubscribe ?? null,
  });
  await setThreadCategory(accountId, threadId, category, false);

  // Auto-archive if category matches
  if (client && autoArchiveCategories && autoArchiveCategories.has(category) && category !== "Primary") {
    try {
      await client.modifyThread(threadId, undefined, ["INBOX"]);
      labelIds.delete("INBOX");
      await setThreadLabels(accountId, threadId, [...labelIds]);
    } catch (err) {
      console.error(`Failed to auto-archive thread ${threadId}:`, err);
    }
  }

  // Hold thread if delivery schedule is active for this category
  if (category !== "Primary") {
    try {
      const rule = await getBundleRule(accountId, category);
      if (rule?.delivery_enabled && rule.delivery_schedule) {
        const schedule = JSON.parse(rule.delivery_schedule);
        const heldUntil = getNextDeliveryTime(schedule);
        await holdThread(accountId, threadId, category, heldUntil);
      }
    } catch (err) {
      console.error(`Failed to check bundle rule for thread ${threadId}:`, err);
    }
  }
  return labelIds;
}

async function storeMessages(accountId: string, parsedMessages: ParsedMessage[], mode: StoreMode): Promise<void> {
  await Promise.all(parsedMessages.map(async (parsed) => {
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
      messageIdHeader: parsed.messageIdHeader ?? null,
      inReplyToHeader: parsed.inReplyToHeader ?? null,
      referencesHeader: parsed.referencesHeader ?? null,
      bodyCached: mode === "full",
      isSpam: parsed.labelIds.includes("SPAM"),
    });

    await Promise.all(parsed.attachments.map((att) =>
      upsertAttachment({
        id: `${accountId}:${parsed.id}_${att.gmailAttachmentId}`,
        messageId: parsed.id,
        accountId,
        filename: att.filename,
        mimeType: att.mimeType,
        size: att.size,
        gmailAttachmentId: att.gmailAttachmentId,
        contentId: att.contentId,
        isInline: att.isInline,
      }),
    ));
  }));
}

/**
 * Run client-side filters on a thread once, then mark it filtered. Mail lists only show filtered threads,
 * so this must also run for threads stored from metadata: those get the filters that don't need a body now,
 * and storeThreadBodies runs the body filters when the body arrives.
 */
async function applyFiltersOnce(accountId: string, threadId: string, messages: ParsedMessage[], mode: StoreMode = "full"): Promise<void> {
  try {
    if (!(await isEmailFiltered(accountId, threadId))) {
      await applyFiltersToMessages(accountId, messages, mode === "metadata" ? "withoutBody" : "all");
      await markEmailFiltered(accountId, threadId, true);
    }
  } catch (err) {
    console.error(`Failed to apply client-side filters to thread ${threadId}:`, err);
  }
}

/**
 * Store a whole fetched thread (messages, labels, attachments) into the local DB, replacing the local copy.
 * Optionally pass autoArchiveCategories and client to enable auto-archiving.
 */
async function processAndStoreThread(
  thread: { id: string },
  accountId: string,
  parsedMessages: ParsedMessage[],
  client?: GmailClient,
  autoArchiveCategories?: Set<string>,
  mode: StoreMode = "full",
): Promise<void> {
  const lastMessage = parsedMessages[parsedMessages.length - 1]!;
  const firstMessage = parsedMessages[0]!;

  const allLabelIds = new Set<string>();
  for (const msg of parsedMessages) {
    for (const lid of msg.labelIds) {
      allLabelIds.add(lid);
    }
  }

  // Preserve active local snooze across full-thread refreshes when no new message arrived.
  try {
    const existing = await getThreadById(accountId, thread.id);
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      existing?.is_snoozed === 1 &&
      (existing.snooze_until ?? 0) > nowSec &&
      parsedMessages.length <= (existing.message_count ?? parsedMessages.length)
    ) {
      allLabelIds.add("SNOOZED");
      allLabelIds.delete("INBOX");
    }
  } catch {
    // Ignore in isolated unit tests where getThreadById may be partially mocked.
  }

  await upsertThread({
    id: thread.id,
    accountId,
    subject: firstMessage.subject,
    snippet: lastMessage.snippet,
    lastMessageAt: lastMessage.date,
    messageCount: parsedMessages.length,
    isRead: parsedMessages.every((m) => m.isRead),
    isStarred: parsedMessages.some((m) => m.isStarred),
    isImportant: allLabelIds.has("IMPORTANT"),
    hasAttachments: parsedMessages.some((m) => m.hasAttachments),
  });

  await setThreadLabels(accountId, thread.id, [...allLabelIds]);
  await categorizeInboxThread(accountId, thread.id, allLabelIds, lastMessage, client, autoArchiveCategories);
  await storeMessages(accountId, parsedMessages, mode);
  // The server copy is authoritative: drop local messages that were deleted remotely.
  await deleteThreadMessagesExcept(accountId, thread.id, parsedMessages.map((m) => m.id));

  // Body filters for metadata-only messages run later, in storeThreadBodies.
  await applyFiltersOnce(accountId, thread.id, parsedMessages, mode);
}

/**
 * Sync all labels for an account.
 */
export async function syncLabels(
  client: GmailClient,
  accountId: string,
): Promise<void> {
  const response = await client.listLabels();
  const visible = response.labels.filter(
    (label) => !isSettingsFolder(label.name) && !isSidecarFolder(label.name),
  );
  await Promise.all(
    visible.map((label) =>
      upsertLabel({
        id: label.id,
        accountId,
        name: label.name,
        type: label.type ?? "user",
        colorBg: label.color?.backgroundColor ?? null,
        colorFg: label.color?.textColor ?? null,
      }),
    ),
  );

  // Prune user labels deleted on Gmail (preserve system labels and local smart labels)
  const serverIds = new Set(visible.map((l) => l.id));
  try {
    const db = await getDb();
    const localLabels = await db.select<{ id: string; type: string }[]>(
      "SELECT id, type FROM labels WHERE account_id = $1 AND type = 'user'",
      [accountId],
    );
    for (const label of localLabels ?? []) {
      if (label.id.startsWith("smart:") || serverIds.has(label.id)) continue;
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
}

/**
 * Perform an initial sync of the last N days: list threads 500 at a time (newest first) and store their
 * headers and labels via batched format=metadata requests. Bodies are downloaded later by backfillBodies
 * or when a thread is opened. Stops early (keeping its checkpoint) at `deadline` or after `maxThreads`.
 */
export async function initialSync(
  client: GmailClient,
  accountId: string,
  daysBack = 365,
  onProgress?: SyncProgressCallback,
  options: BackfillLimits & { maxThreads?: number; onMessagesStored?: (count: number) => void; pruneMissingThreads?: boolean } = {},
): Promise<void> {
  let downloaded = 0;
  const maxThreads = options.maxThreads ?? Infinity;
  const key = `gmail_initial_sync:${accountId}`;
  const needsPruneKey = `gmail_needs_prune:${accountId}`;
  const persistedNeedsPrune = !options.pruneMissingThreads && (await getSetting(needsPruneKey)) === "1";
  const shouldPruneMissing = Boolean(options.pruneMissingThreads || persistedNeedsPrune);
  type Checkpoint = {version:1; daysBack:number; query:string; historyId:string; pageToken?:string; completed:number; total:number; storedIds:string[]; pruneMissing?:boolean; seenThreadIds?:string[]};
  let checkpoint: Checkpoint | undefined;
  try {
    const raw = await getSetting(key);
    const saved = raw ? JSON.parse(raw) as Checkpoint : undefined;
    if (saved?.version === 1 && saved.daysBack === daysBack && typeof saved.historyId === "string" && saved.historyId && typeof saved.query === "string" && Number.isFinite(saved.completed) && Array.isArray(saved.storedIds)) checkpoint = saved;
  } catch { /* Invalid/old checkpoints start a fresh listing. */ }
  let checkpointInitialized = Boolean(checkpoint);
  if (!checkpoint) {
    const afterDate = new Date();
    afterDate.setDate(afterDate.getDate() - daysBack);
    const afterStr = `${afterDate.getFullYear()}/${afterDate.getMonth()+1}/${afterDate.getDate()}`;
    // Use a pre-sync cursor: changes during a long initial download must be replayed by delta sync.
    const profile = await client.getProfile();
    checkpoint = {
      version:1,
      daysBack,
      query:`after:${afterStr}`,
      historyId:profile.historyId,
      completed:0,
      total:0,
      storedIds:[],
      ...(shouldPruneMissing ? { pruneMissing: true, seenThreadIds: [] } : {}),
    };
  } else if (shouldPruneMissing && !checkpoint.pruneMissing) {
    checkpoint.pruneMissing = true;
    checkpoint.seenThreadIds = checkpoint.seenThreadIds ?? [...checkpoint.storedIds];
  }
  let lastSavedPageToken = checkpoint.pageToken;
  const save = async (): Promise<boolean> => {
    if (checkpointInitialized) {
      const raw = await getSetting(key);
      // If another worker (e.g. Android BackgroundBackfillWorker) finished or advanced the checkpoint
      // while this loop was suspended, do not roll the persisted checkpoint backwards.
      if (raw === "") return false;
      if (raw) {
        try {
          const persisted = JSON.parse(raw) as Partial<Checkpoint>;
          if (
            persisted.version === 1
            && persisted.daysBack === daysBack
            && Number.isFinite(persisted.completed)
            && ((persisted.completed as number) > checkpoint!.completed || persisted.pageToken !== lastSavedPageToken)
          ) {
            return false;
          }
        } catch { /* Ignore malformed persisted checkpoint and overwrite. */ }
      }
    }
    await setSetting(key, JSON.stringify(checkpoint), { skipNotify: true });
    checkpointInitialized = true;
    lastSavedPageToken = checkpoint!.pageToken;
    return true;
  };
  if (!(await save())) return;
  onProgress?.({phase:"labels",current:0,total:1});
  await syncLabels(client, accountId);
  onProgress?.({phase:"labels",current:1,total:1});
  const autoArchiveCategories = await loadAutoArchiveCategories(accountId);
  while (true) {
    if (shouldStop(options) || downloaded >= maxThreads) return;
    const response = await client.listThreads({
      maxResults: LIST_PAGE_SIZE,
      pageToken: checkpoint.pageToken,
      q: checkpoint.query,
      ...(checkpoint.pruneMissing ? { includeSpamTrash: true } : {}),
    });
    const stubs = response.threads || [];
    checkpoint.total = Math.max(checkpoint.total, checkpoint.completed+stubs.length, response.resultSizeEstimate || 0);
    console.info(`[sync] Initial listing for ${accountId}: page of ${stubs.length} threads, ${checkpoint.completed}/${checkpoint.total} stored so far`);
    onProgress?.({phase:"messages",current:checkpoint.completed,total:checkpoint.total});
    const stored = new Set(checkpoint.storedIds);
    const remaining = stubs.filter((stub) => !stored.has(stub.id));
    // The client splits these into batch requests that each fit the quota burst (~25 metadata threads).
    const chunkSize = 25;
    for (let start = 0; start < remaining.length; ) {
      if (shouldStop(options) || downloaded >= maxThreads) return;
      const chunk = remaining.slice(start, start + Math.min(chunkSize, maxThreads - downloaded));
      start += chunk.length;
      // A thread deleted after listing comes back as null and is skipped; any other failure keeps the checkpoint.
      const threads = await client.getThreads(chunk.map((stub) => stub.id), "metadata");
      let storedCount = 0;
      for (const stub of chunk) {
        const thread = threads.get(stub.id);
        if (thread?.messages?.length) {
          await processAndStoreThread(thread,accountId,thread.messages.map((m) => parseForStorage(m,"metadata")),client,autoArchiveCategories,"metadata");
          storedCount += thread.messages.length;
          if (checkpoint.pruneMissing) {
            checkpoint.seenThreadIds = checkpoint.seenThreadIds ?? [];
            checkpoint.seenThreadIds.push(stub.id);
          }
        }
        checkpoint.storedIds.push(stub.id);
        downloaded++;
        checkpoint.completed++;
      }
      if (!(await save())) return;
      onProgress?.({phase:"messages",current:checkpoint.completed,total:checkpoint.total});
      if (storedCount > 0) {
        options.onMessagesStored?.(storedCount);
        window.dispatchEvent(new Event("suitemail-sync-progress"));
      }
    }
    if (!response.nextPageToken) break;
    checkpoint.pageToken = response.nextPageToken;
    checkpoint.storedIds = [];
    if (!(await save())) return;
  }
  if (checkpoint.pruneMissing && checkpoint.seenThreadIds) {
    const seenSet = new Set(checkpoint.seenThreadIds);
    const afterMs = Date.now() - (daysBack + 1) * 86_400_000;
    const db = await getDb();
    const localThreads = await db.select<{ id: string }[]>(
      `SELECT t.id FROM threads t
       WHERE t.account_id = $1 AND t.last_message_at >= $2
         AND NOT EXISTS (
           SELECT 1 FROM thread_labels tl
           WHERE tl.account_id = t.account_id AND tl.thread_id = t.id AND tl.label_id IN ('SPAM', 'TRASH')
         )`,
      [accountId, afterMs],
    );
    for (const row of localThreads) {
      if (seenSet.has(row.id)) continue;
      const pending = await getPendingOpsForResource(accountId, row.id);
      if (pending.length > 0) continue;
      const msgs = await getMessagesForThread(accountId, row.id);
      for (const m of msgs) await deleteMessage(accountId, m.id);
      await deleteThread(accountId, row.id);
    }
  }
  await updateAccountSyncState(accountId,checkpoint.historyId);
  await setSetting(key,"",{skipNotify:true});
  if (checkpoint.pruneMissing || persistedNeedsPrune) {
    await setSetting(needsPruneKey,"",{skipNotify:true});
  }
  console.info(`[sync] Initial listing for ${accountId} complete: ${checkpoint.completed} threads`);
  onProgress?.({
    phase: "done",
    current: checkpoint.completed,
    total: checkpoint.completed,
  });
}

/**
 * Download full bodies for threads whose messages were stored from metadata. Returns the number of
 * threads updated. Used by the background body backfill and when a thread is opened.
 */
export async function storeThreadBodies(client: GmailClient, accountId: string, threadIds: string[]): Promise<number> {
  if (!threadIds.length) return 0;
  const autoArchiveCategories = await loadAutoArchiveCategories(accountId);
  const threads = await client.getThreads(threadIds, "full");
  let updated = 0;
  for (const threadId of threadIds) {
    const thread = threads.get(threadId);
    if (!thread?.messages?.length) {
      // Deleted on the server since it was listed.
      await deleteThread(accountId, threadId);
      continue;
    }
    const before = await getThreadMessageStates(accountId, threadId);
    const wasFiltered = await isEmailFiltered(accountId, threadId);
    const parsed = thread.messages.map((m) => parseForStorage(m, "full"));
    if ((await getPendingOpsForResource(accountId, threadId)).length > 0) {
      // Keep queued local label edits: only fill in the bodies.
      await storeMessages(accountId, parsed, "full");
    } else {
      await processAndStoreThread(thread, accountId, parsed, client, autoArchiveCategories, "full");
    }
    if (wasFiltered) {
      // Filtered from metadata: the filters that match on bodies haven't seen these messages yet.
      const metadataOnly = new Set(before.filter((m) => !m.body_cached).map((m) => m.id));
      const hydrated = parsed.filter((m) => metadataOnly.has(m.id));
      if (hydrated.length) {
        await applyFiltersToMessages(accountId, hydrated, "bodyOnly").catch((err) =>
          console.error(`Failed to apply body filters to thread ${threadId}:`, err));
      }
    }
    // Embeddings built from the snippet alone are rebuilt from the full body.
    await deleteEmbeddingsForMessages(accountId, before.filter((m) => !m.body_cached).map((m) => m.id)).catch(() => {});
    updated++;
  }
  if (updated) window.dispatchEvent(new Event("suitemail-sync-progress"));
  return updated;
}

/**
 * Low-priority body download for metadata-only messages, newest first, until `deadline`.
 * `sinceMs` limits it to recent mail (the first pass covers the last BODY_PREFETCH_DAYS days).
 */
export async function backfillBodies(
  client: GmailClient,
  accountId: string,
  options: BackfillLimits & { sinceMs?: number } = {},
): Promise<number> {
  let total = 0;
  let previous = "";
  while (!shouldStop(options)) {
    // ~8 full threads fit in one quota burst, so each pass is a single batch request.
    const threadIds = await getThreadsMissingBodies(accountId, 8, options.sinceMs ?? 0);
    const key = threadIds.join(",");
    if (!threadIds.length || key === previous) break; // No progress possible this cycle.
    previous = key;
    total += await storeThreadBodies(client, accountId, threadIds);
  }
  return total;
}

/**
 * Filter one stored thread that was never filtered so it shows up in mail lists (for example a thread opened from
 * a notification before the sync cycle repaired it). Returns true when the thread is marked filtered afterwards.
 */
export async function filterStoredThread(accountId: string, threadId: string): Promise<boolean> {
  if (await isEmailFiltered(accountId, threadId)) {
    // Filtered per its metadata doc, but the thread row was never updated: just sync the row.
    await markEmailFiltered(accountId, threadId, true);
    return true;
  }
  const thread = await getThreadById(accountId, threadId);
  const rows = await getMessagesForThread(accountId, threadId);
  if (!rows.length) return false;
  const messages: ParsedMessage[] = rows.map((m) => ({
    id: m.id, threadId, fromAddress: m.from_address, fromName: m.from_name, toAddresses: m.to_addresses,
    ccAddresses: m.cc_addresses, bccAddresses: m.bcc_addresses, replyTo: m.reply_to, subject: m.subject,
    snippet: m.snippet ?? "", date: m.date, isRead: Boolean(m.is_read), isStarred: Boolean(m.is_starred),
    bodyHtml: m.body_html, bodyText: m.body_text, rawSize: m.raw_size ?? 0, internalDate: m.internal_date ?? m.date,
    labelIds: [], hasAttachments: Boolean(thread?.has_attachments), attachments: [],
    listUnsubscribe: m.list_unsubscribe, listUnsubscribePost: m.list_unsubscribe_post, authResults: m.auth_results,
  }));
  await applyFiltersOnce(accountId, threadId, messages, rows.every((m) => m.body_cached) ? "full" : "metadata");
  return isEmailFiltered(accountId, threadId);
}

/**
 * Filter threads that were stored but never filtered, so they show up in mail lists: threads from builds
 * that skipped filtering for metadata-only mail, native background downloads, and failed filter runs.
 * Returns the number of threads marked filtered.
 */
export async function filterUnfilteredThreads(accountId: string, options: BackfillLimits & { batchSize?: number } = {}): Promise<number> {
  let marked = 0;
  const attempted = new Set<string>();
  while (!shouldStop(options)) {
    const ids = (await getUnfilteredThreadIds(accountId, options.batchSize ?? 200)).filter((id) => !attempted.has(id));
    if (!ids.length) break;
    for (const threadId of ids) {
      if (shouldStop(options)) break;
      attempted.add(threadId);
      if (await filterStoredThread(accountId, threadId)) marked++;
    }
    if (marked) window.dispatchEvent(new Event("suitemail-sync-progress"));
  }
  if (attempted.size) console.info(`[sync] Filtered ${marked}/${attempted.size} stored threads for ${accountId}`);
  return marked;
}

interface MessageChange {
  threadId: string;
  added: boolean;
  deleted: boolean;
  labelsAdded: Set<string>;
  labelsRemoved: Set<string>;
}

/** Labels recomputed from per-message flags rather than tracked at thread level. */
const FLAG_LABELS = new Set(["UNREAD", "STARRED"]);

interface ThreadPlan {
  threadId: string;
  changes: [string, MessageChange][];
  /** "full": re-download the whole thread. "incremental": fetch only new messages and apply the rest locally. */
  mode: "full" | "incremental";
  addedIds: string[];
  deletedIds: string[];
  /** Fetch format=minimal to recompute labels the history alone can't settle. */
  needLabels: boolean;
  localIds: Set<string>;
}

/**
 * Delta sync: fetch only changes since last sync using history API.
 *
 * Label changes are applied locally from the history records, new messages are fetched with
 * messages.get (batched), and a thread is only re-downloaded when the history can't describe it
 * (a reply to a thread that isn't stored locally, or a label change on an unknown thread).
 */
interface HistoryChunk {
  items: GmailHistoryItem[];
  checkpointId?: string;
}

function collectHistoryChanges(items: GmailHistoryItem[]): {
  changes: Map<string, MessageChange>;
  byThread: Map<string, [string, MessageChange][]>;
  newInboxMessageIds: Set<string>;
} {
  const changes = new Map<string, MessageChange>();
  const newInboxMessageIds = new Set<string>();
  const change = (message: { id: string; threadId: string }): MessageChange => {
    let entry = changes.get(message.id);
    if (!entry) {
      entry = { threadId: message.threadId, added: false, deleted: false, labelsAdded: new Set(), labelsRemoved: new Set() };
      changes.set(message.id, entry);
    }
    return entry;
  };
  for (const item of items) {
    for (const { message } of item.messagesAdded ?? []) {
      const entry = change(message);
      entry.added = true;
      entry.deleted = false;
      const labels = message.labelIds ?? [];
      if (labels.includes("INBOX") && labels.includes("UNREAD")) newInboxMessageIds.add(message.id);
    }
    for (const { message } of item.messagesDeleted ?? []) change(message).deleted = true;
    for (const { message, labelIds } of item.labelsAdded ?? []) {
      const entry = change(message);
      for (const label of labelIds ?? []) { entry.labelsAdded.add(label); entry.labelsRemoved.delete(label); }
    }
    for (const { message, labelIds } of item.labelsRemoved ?? []) {
      const entry = change(message);
      for (const label of labelIds ?? []) { entry.labelsRemoved.add(label); entry.labelsAdded.delete(label); }
    }
  }
  const byThread = new Map<string, [string, MessageChange][]>();
  for (const [messageId, entry] of changes) {
    const list = byThread.get(entry.threadId) ?? [];
    list.push([messageId, entry]);
    byThread.set(entry.threadId, list);
  }
  return { changes, byThread, newInboxMessageIds };
}

/**
 * Split ordered Gmail history records into chronological chunks so deltaSync can persist
 * progress incrementally via each chunk's final `item.id` (startHistoryId is exclusive).
 */
function splitHistoryChunks(items: GmailHistoryItem[], targetCount: number): HistoryChunk[] {
  if (items.length === 0) return [];
  const chunks: HistoryChunk[] = [];
  let current: GmailHistoryItem[] = [];
  let seenMessages = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    current.push(item);
    for (const { message } of item.messagesAdded ?? []) seenMessages.add(message.id);
    for (const { message } of item.messagesDeleted ?? []) seenMessages.add(message.id);
    for (const { message } of item.labelsAdded ?? []) seenMessages.add(message.id);
    for (const { message } of item.labelsRemoved ?? []) seenMessages.add(message.id);
    const nextItem = items[i + 1];
    const canCutHere = Boolean(item.id) && (!nextItem || item.id !== nextItem.id);
    if (seenMessages.size >= targetCount && canCutHere) {
      chunks.push({ items: current, checkpointId: item.id });
      current = [];
      seenMessages = new Set<string>();
    }
  }
  if (current.length > 0) {
    const lastId = current[current.length - 1]?.id;
    chunks.push({ items: current, checkpointId: lastId || undefined });
  }
  return chunks;
}

/**
 * Delta sync: fetch only changes since last sync using history API.
 *
 * Label changes are applied locally from the history records, new messages are fetched with
 * messages.get (batched), and a thread is only re-downloaded when the history can't describe it
 * (a reply to a thread that isn't stored locally, or a label change on an unknown thread).
 *
 * Large history backlogs are processed in chronological chunks and checkpointed after each chunk
 * via `persistHistory(accountId, chunkLastItemId)` so interruptions or rate limits never lose
 * prior progress.
 */
export async function deltaSync(
  client: GmailClient,
  accountId: string,
  lastHistoryId: string,
  persistHistory: typeof updateAccountSyncState = updateAccountSyncState,
  onMessagesStored?: (count: number) => void,
  onProgress?: SyncProgressCallback,
  options?: {
    suppressNotifications?: boolean;
    shouldStop?: () => boolean;
    chunkSize?: number;
    onPaused?: () => void;
  },
): Promise<boolean> {
  try {
    // Paginate through all history pages (2 quota units/page) to get ordered items & total scope.
    const historyItems: GmailHistoryItem[] = [];
    let latestHistoryId = lastHistoryId;
    let pageToken: string | undefined;

    do {
      const response = await client.getHistory(lastHistoryId, undefined, pageToken);
      latestHistoryId = response.historyId;
      for (const item of response.history ?? []) {
        historyItems.push(item);
      }
      pageToken = response.nextPageToken;
    } while (pageToken);

    const chunkTarget = Math.max(1, options?.chunkSize ?? DELTA_SYNC_CHUNK_SIZE);
    const chunks = splitHistoryChunks(historyItems, chunkTarget);

    if (chunks.length === 0) {
      await persistHistory(accountId, latestHistoryId);
      return false;
    }

    // Track messages that are deleted later in this history window (and never re-added afterward)
    // so earlier chunks don't waste quota downloading messages that will be deleted before the end.
    const lastActionIndex = new Map<string, { added: number; deleted: number }>();
    for (let i = 0; i < historyItems.length; i++) {
      const item = historyItems[i]!;
      for (const { message } of item.messagesAdded ?? []) {
        const rec = lastActionIndex.get(message.id) ?? { added: -1, deleted: -1 };
        rec.added = i;
        lastActionIndex.set(message.id, rec);
      }
      for (const { message } of item.messagesDeleted ?? []) {
        const rec = lastActionIndex.get(message.id) ?? { added: -1, deleted: -1 };
        rec.deleted = i;
        lastActionIndex.set(message.id, rec);
      }
    }
    const deletedEventually = new Set<string>();
    for (const [id, rec] of lastActionIndex) {
      if (rec.deleted > rec.added) deletedEventually.add(id);
    }

    // Load settings once for the whole sync cycle
    const autoArchiveCategories = await loadAutoArchiveCategories(accountId);
    const mutedThreadIds = await getMutedThreadIds(accountId);
    const { smart: smartNotifications, categories: notifyCategories } = await getMailboxNotificationFilters(accountId);
    const vipSenders = smartNotifications ? await getVipSenders(accountId) : new Set<string>();

    // Estimate total fetches across multi-chunk backlogs so the progress bar stays smooth and monotonic.
    const chunkCollected = chunks.map((chunk) => collectHistoryChanges(chunk.items));
    const chunkEstimates = chunkCollected.map(({ changes }) => {
      let est = 0;
      for (const [id, c] of changes) {
        if (c.added && !c.deleted && !deletedEventually.has(id)) est++;
      }
      return est;
    });
    let totalWork = chunkEstimates.reduce((sum, n) => sum + n, 0);
    let fetchBase = 0;
    let progressStarted = false;
    let appliedAny = false;
    let paused = false;

    for (let ci = 0; ci < chunks.length; ci++) {
      if (ci > 0 && options?.shouldStop?.()) {
        paused = true;
        options.onPaused?.();
        break;
      }

      const chunk = chunks[ci]!;
      const { changes, byThread, newInboxMessageIds } = chunkCollected[ci]!;
      if (byThread.size === 0) {
        totalWork = Math.max(fetchBase, totalWork - chunkEstimates[ci]!);
        if (ci < chunks.length - 1 && chunk.checkpointId) {
          await persistHistory(accountId, chunk.checkpointId);
        }
        continue;
      }

      // 1. Plan each affected thread in this chunk from local state (newest activity first).
      const plans: ThreadPlan[] = [];
      for (const [threadId, threadChanges] of [...byThread].reverse()) {
        // Skip metadata overwrite for threads with pending local changes
        const pendingOps = await getPendingOpsForResource(accountId, threadId);
        if (pendingOps.length > 0) {
          console.log(`[deltaSync] Skipping thread ${threadId}: has ${pendingOps.length} pending local ops`);
          continue;
        }
        const local = await getThreadMessageStates(accountId, threadId);
        const localIds = new Set(local.map((m) => m.id));
        const cachedLocalIds = new Set(local.filter((m) => m.body_cached).map((m) => m.id));
        const addedIds = threadChanges
          .filter(([id, c]) => c.added && !c.deleted && !deletedEventually.has(id) && !cachedLocalIds.has(id))
          .map(([id]) => id);
        const deletedIds = threadChanges.filter(([, c]) => c.deleted).map(([id]) => id);
        const remainingLocal = [...localIds].filter((id) => !deletedIds.includes(id) && !addedIds.includes(id));
        let mode: ThreadPlan["mode"] = "incremental";
        if (!local.length && !addedIds.length) {
          if (!threadChanges.some(([, c]) => c.labelsAdded.size || c.labelsRemoved.size)) continue; // Deleted and never stored.
          mode = "full"; // A label change on a thread we don't have: download it, as before.
        } else if (addedIds.length && !localIds.has(threadId) && !addedIds.includes(threadId)) {
          // Gmail's thread ID is its first message's ID: without it, older messages are missing locally.
          mode = "full";
        }
        // Removing a label from some messages only clears it from the thread when no other message keeps it.
        // Without per-message labels locally, check that every remaining local message lost it too.
        const removed = new Set(threadChanges.flatMap(([, c]) => [...c.labelsRemoved]).filter((l) => !FLAG_LABELS.has(l)));
        const ambiguousRemoval = [...removed].some((label) => remainingLocal.some((id) => !changes.get(id)?.labelsRemoved.has(label)));
        const needLabels = mode === "incremental" && remainingLocal.length > 0 && (deletedIds.some((id) => localIds.has(id)) || ambiguousRemoval);
        plans.push({ threadId, changes: threadChanges, mode, addedIds, deletedIds, needLabels, localIds });
      }

      // 2. Fetch everything this chunk's plans need with as few batch requests as possible.
      const fullIds = [...new Set(plans.filter((p) => p.mode === "full").map((p) => p.threadId))];
      const messageIds = [...new Set(plans.filter((p) => p.mode === "incremental").flatMap((p) => p.addedIds))];
      const labelIds = [...new Set(plans.filter((p) => p.needLabels).map((p) => p.threadId))];
      const chunkFetches = fullIds.length + messageIds.length + labelIds.length;
      totalWork = Math.max(fetchBase + chunkFetches, totalWork - chunkEstimates[ci]! + chunkFetches);
      const reportFetchProgress = (progressStarted || totalWork >= LARGE_SYNC_PROGRESS_THRESHOLD) && Boolean(onProgress);
      if (reportFetchProgress && !progressStarted) {
        progressStarted = true;
        onProgress?.({ phase: "messages", current: fetchBase, total: totalWork });
      }
      const fetchProgress = (offset: number) => (completed: number) => onProgress?.({
        phase: "messages",
        current: Math.min(offset + completed, totalWork),
        total: totalWork,
      });
      const fetchedThreads = fullIds.length
        ? (reportFetchProgress
          ? await client.getThreads(fullIds, "full", fetchProgress(fetchBase))
          : await client.getThreads(fullIds, "full"))
        : new Map<string, GmailThread | null>();
      fetchBase += fullIds.length;
      const fetchedMessages = messageIds.length
        ? (reportFetchProgress
          ? await client.getMessages(messageIds, "full", fetchProgress(fetchBase))
          : await client.getMessages(messageIds, "full"))
        : new Map<string, GmailMessage | null>();
      fetchBase += messageIds.length;
      const labelThreads = labelIds.length
        ? (reportFetchProgress
          ? await client.getThreads(labelIds, "minimal", fetchProgress(fetchBase))
          : await client.getThreads(labelIds, "minimal"))
        : new Map<string, GmailThread | null>();
      fetchBase += labelIds.length;

      // Threads whose minimal listing revealed messages we don't have: download them whole.
      const anomalies: string[] = [];
      for (const plan of plans) {
        const minimal = labelThreads.get(plan.threadId);
        if (!minimal?.messages) continue;
        const known = new Set([...plan.localIds, ...plan.addedIds]);
        if (minimal.messages.some((m) => !known.has(m.id))) anomalies.push(plan.threadId);
      }
      if (anomalies.length) {
        const uniqueAnomalies = [...new Set(anomalies)];
        if (reportFetchProgress) {
          totalWork += uniqueAnomalies.length;
          onProgress?.({ phase: "messages", current: fetchBase, total: totalWork });
        }
        const anomalyThreads = reportFetchProgress
          ? await client.getThreads(uniqueAnomalies, "full", fetchProgress(fetchBase))
          : await client.getThreads(uniqueAnomalies, "full");
        for (const [id, thread] of anomalyThreads) {
          fetchedThreads.set(id, thread);
        }
        fetchBase += uniqueAnomalies.length;
        for (const plan of plans) if (anomalies.includes(plan.threadId)) { plan.mode = "full"; plan.needLabels = false; }
      }

      // 3. Apply this chunk to SQLite.
      for (const plan of plans) {
        const { threadId } = plan;
        try {
          let parsedMessages: ParsedMessage[];
          let newMessages: ParsedMessage[];
          if (plan.mode === "full") {
            const thread = fetchedThreads.get(threadId);
            // History can reference a thread that has since been permanently deleted.
            if (!thread) { await deleteThread(accountId, threadId); continue; }
            if (!thread.messages || thread.messages.length === 0) continue;
            parsedMessages = thread.messages.map((m) => parseForStorage(m, "full"));
            await processAndStoreThread(thread, accountId, parsedMessages, client, autoArchiveCategories);
            newMessages = parsedMessages.filter((m) => newInboxMessageIds.has(m.id));
            const added = parsedMessages.filter((m) => plan.addedIds.includes(m.id)).length;
            if (added > 0) onMessagesStored?.(added);
          } else {
            const result = await applyIncrementalThread(accountId, plan, fetchedMessages, labelThreads.get(plan.threadId), client, autoArchiveCategories);
            if (!result) continue;
            parsedMessages = result.fetched;
            newMessages = parsedMessages.filter((m) => newInboxMessageIds.has(m.id));
            if (parsedMessages.length > 0) onMessagesStored?.(parsedMessages.length);
          }
          window.dispatchEvent(new Event("suitemail-sync-progress"));

          // Auto-archive muted threads that reappear in INBOX
          if (mutedThreadIds.has(threadId)) {
            const labels = new Set(await getThreadLabelIds(accountId, threadId));
            if (labels.has("INBOX")) {
              try {
                await client.modifyThread(threadId, undefined, ["INBOX"]);
                labels.delete("INBOX");
                await setThreadLabels(accountId, threadId, [...labels]);
                void clearThreadNotifications?.(accountId, threadId);
              } catch (err) {
                console.error(`Failed to auto-archive muted thread ${threadId}:`, err);
              }
            }
          }

          // Send desktop notifications for new unread inbox messages (smart-filtered)
          // Skip notifications for muted threads and during initial historical backfill.
          if (!options?.suppressNotifications) {
            for (const parsed of newMessages) {
              if (mutedThreadIds.has(threadId)) continue;
              const fromAddr = parsed.fromAddress ?? undefined;
              if (shouldNotifyForMessage(smartNotifications, notifyCategories, vipSenders, await getThreadCategory(accountId, threadId), fromAddr)) {
                const sender = parsed.fromName ?? parsed.fromAddress ?? "Unknown";
                queueNewEmailNotification(
                  sender,
                  parsed.subject ?? "",
                  parsed.threadId,
                  accountId,
                  fromAddr,
                  parsed.snippet,
                  parsed.date,
                  parsed.id,
                  ...(parsed.listUnsubscribe
                    ? [{ listUnsubscribe: parsed.listUnsubscribe, listUnsubscribePost: parsed.listUnsubscribePost }]
                    : []),
                );
              }
            }
          }

          // Apply filters to new inbox messages in this thread
          if (newMessages.length > 0) {
            await applyFiltersOnce(accountId, threadId, newMessages);

            // Apply smart labels (fire-and-forget, non-blocking)
            import("@/services/smartLabels/smartLabelManager")
              .then(({ applySmartLabelsToMessages }) => applySmartLabelsToMessages(accountId, newMessages))
              .catch((err) => console.error("Smart label error:", err));
          }
        } catch (err) {
          console.error(`Failed to re-sync thread ${threadId}:`, err);
          throw err; // Never advance history past a failed download.
        }
      }

      if (plans.length > 0) appliedAny = true;

      // 4. Checkpoint cursor after every completed intermediate chunk so interruptions resume here.
      if (ci < chunks.length - 1 && chunk.checkpointId) {
        await persistHistory(accountId, chunk.checkpointId);
      }
    }

    if (!paused) {
      await persistHistory(accountId, latestHistoryId);
    }

    // Fire-and-forget AI categorization for new threads
    if (appliedAny) {
      import("@/services/ai/categorizationManager")
        .then(({ categorizeNewThreads }) => categorizeNewThreads(accountId))
        .catch((err) => console.error("Categorization error:", err));

      // Fire-and-forget vector embedding for new messages
      import("@/services/ai/embeddingIndexer")
        .then(({ indexBatchForAccount }) => indexBatchForAccount(accountId, 50))
        .catch((err) => console.error("Embedding indexing error:", err));
    }
    return appliedAny;
  } catch (err) {
    // historyId might be too old — need full re-sync
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("404") || message.includes("historyId")) {
      console.warn("History ID expired, triggering full re-sync");
      throw new Error("HISTORY_EXPIRED");
    }
    throw err;
  }
}

/**
 * Update a locally stored thread from history: store fetched new messages, drop deleted ones, apply
 * label changes, and recompute the thread row. Returns the newly stored messages, or null if the thread
 * no longer exists.
 */
async function applyIncrementalThread(
  accountId: string,
  plan: ThreadPlan,
  fetchedMessages: Map<string, GmailMessage | null>,
  minimal: GmailThread | null | undefined,
  client: GmailClient,
  autoArchiveCategories: Set<string>,
): Promise<{ fetched: ParsedMessage[] } | null> {
  const { threadId } = plan;
  if (plan.needLabels && minimal === null) {
    await deleteThread(accountId, threadId);
    return null;
  }
  const fetched = plan.addedIds
    .map((id) => fetchedMessages.get(id))
    .filter((m): m is GmailMessage => Boolean(m))
    .map((m) => parseForStorage(m, "full"));
  const previousLabels = new Set(await getThreadLabelIds(accountId, threadId));
  const existing = await getThreadById(accountId, threadId);

  // Messages that disappeared: deleted in history, or 404 when fetched.
  const gone = new Set([...plan.deletedIds, ...plan.addedIds.filter((id) => fetchedMessages.get(id) === null)]);
  if (minimal?.messages) for (const id of plan.localIds) if (!minimal.messages.some((m) => m.id === id)) gone.add(id);
  const keep = [...plan.localIds, ...fetched.map((m) => m.id)].filter((id) => !gone.has(id));
  if (gone.size) await deleteThreadMessagesExcept(accountId, threadId, keep);
  if (!existing && fetched.length) {
    // A new conversation: messages reference the thread row, so create it first (finalized below).
    const first = fetched[0]!;
    await upsertThread({ id: threadId, accountId, subject: first.subject, snippet: first.snippet, lastMessageAt: first.date, messageCount: fetched.length, isRead: first.isRead, isStarred: first.isStarred, isImportant: false, hasAttachments: false });
  }
  await storeMessages(accountId, fetched, "full");

  let labels: Set<string>;
  if (minimal?.messages) {
    // Authoritative per-message labels from format=minimal.
    labels = new Set(minimal.messages.flatMap((m) => m.labelIds ?? []));
    for (const message of minimal.messages) {
      const ids = message.labelIds ?? [];
      await setMessageFlags(accountId, message.id, { isRead: !ids.includes("UNREAD"), isStarred: ids.includes("STARRED") });
    }
  } else {
    const remainingLocal = [...plan.localIds].filter((id) => !gone.has(id) && !plan.addedIds.includes(id));
    // If all previously cached local messages were deleted, do not inherit their stale labels (e.g., DRAFT after send).
    labels = remainingLocal.length > 0
      ? new Set([...previousLabels].filter((l) => !FLAG_LABELS.has(l)))
      : new Set<string>();
    // Removed from every remaining local message (checked in the plan), and not on a fetched message.
    const removed = new Set(plan.changes.flatMap(([, c]) => [...c.labelsRemoved]));
    for (const label of removed) {
      if (remainingLocal.every((id) => plan.changes.some(([mid, c]) => mid === id && c.labelsRemoved.has(label)))) labels.delete(label);
    }
    for (const [messageId, c] of plan.changes) {
      if (gone.has(messageId) || !plan.localIds.has(messageId)) continue;
      for (const label of c.labelsAdded) labels.add(label);
      const isRead = c.labelsAdded.has("UNREAD") ? false : c.labelsRemoved.has("UNREAD") ? true : undefined;
      const isStarred = c.labelsAdded.has("STARRED") ? true : c.labelsRemoved.has("STARRED") ? false : undefined;
      if (isRead !== undefined || isStarred !== undefined) await setMessageFlags(accountId, messageId, { isRead, isStarred });
    }
    for (const message of fetched) for (const label of message.labelIds) labels.add(label);
  }

  const states = await getThreadMessageStates(accountId, threadId);
  if (!states.length) {
    await deleteThread(accountId, threadId);
    return null;
  }
  const isRead = states.every((m) => m.is_read);
  const isStarred = states.some((m) => m.is_starred);
  for (const label of FLAG_LABELS) labels.delete(label);
  if (!isRead) labels.add("UNREAD");
  if (isStarred) labels.add("STARRED");
  const first = states[0]!;
  const last = states[states.length - 1]!;
  let hasAttachments = fetched.some((m) => m.hasAttachments);
  if (!hasAttachments) {
    if (gone.size > 0) {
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
        hasAttachments = Boolean(existing?.has_attachments);
      }
    } else {
      hasAttachments = Boolean(existing?.has_attachments);
    }
  }
  await upsertThread({
    id: threadId,
    accountId,
    subject: first.subject,
    snippet: last.snippet,
    lastMessageAt: last.date,
    messageCount: states.length,
    isRead,
    isStarred,
    isImportant: labels.has("IMPORTANT"),
    hasAttachments,
  });
  await setThreadLabels(accountId, threadId, [...labels]);
  if (
    (previousLabels.has("INBOX") && !labels.has("INBOX")) ||
    (existing && !existing.is_read && isRead)
  ) {
    void clearThreadNotifications?.(accountId, threadId);
  }

  // New mail, or a thread returning to the inbox, gets (re)categorized like a fresh download.
  if (labels.has("INBOX") && (fetched.length > 0 || !previousLabels.has("INBOX"))) {
    const newest = fetched[fetched.length - 1];
    const lastFrom = newest ?? { fromAddress: existing?.from_address ?? null, listUnsubscribe: null };
    await categorizeInboxThread(accountId, threadId, labels, lastFrom, client, autoArchiveCategories);
  }
  // Same rule as a whole-thread download: client-side filters run once per thread, on its first messages.
  if (fetched.length > 0) await applyFiltersOnce(accountId, threadId, fetched);
  return { fetched };
}


/** Poll new mail during backfill without claiming the historical download is complete. */
export async function syncInitialChanges(
  client: GmailClient,
  accountId: string,
  onMessagesStored?: (count: number) => void,
): Promise<void> {
  const key = `gmail_initial_sync:${accountId}`;
  const raw = await getSetting(key);
  if (!raw) return;
  let state: {historyId?: string};
  try { state = JSON.parse(raw); } catch { return; }
  if (!state.historyId) return;
  try {
    await deltaSync(client, accountId, state.historyId, async (_id, historyId) => {
      // The backfill runs after this poll, so the checkpoint cursor cannot be overwritten by a concurrent save.
      await setSetting(key, JSON.stringify({...state,historyId}), {skipNotify:true});
    }, onMessagesStored, undefined, { suppressNotifications: true });
  } catch (error) {
    if (error instanceof Error && error.message === "HISTORY_EXPIRED") {
      // Start a fresh listing from newest mail; keep all previously downloaded data.
      await setSetting(key,"",{skipNotify:true});
      return;
    }
    throw error;
  }
}


/** Import a background download through the same parser, storage, categorization, and rules as foreground sync. */
export async function storeBackgroundGmailThread(accountId: string, thread: import("./client").GmailThread & { partial?: boolean }): Promise<void> {
  if (!thread.messages?.length) return;
  // Android downloads a brand-new conversation as its single root message (messages.get, half the quota of
  // threads.get). If the app already has the thread, it already has that root message and possibly later
  // replies, so a partial copy must not replace it.
  if (thread.partial && (await getThreadMessageStates(accountId, thread.id)).length > 0) return;
  await processAndStoreThread(thread,accountId,thread.messages.map(parseGmailMessage));
}
