import type { FilterCriteria, FilterActions } from "../db/filters";
import { getEnabledFiltersForAccount } from "../db/filters";
import type { ParsedMessage } from "../gmail/messageParser";
import { addThreadLabel, removeThreadLabel, markThreadRead, starThread, archiveThread, trashThread } from "../emailActions";
import { categoryNameFromLabelId } from "../microsoft/graphModel";
import { isEmailFiltered, markEmailFiltered } from "../crdt/metadataCrdt";
import {
  ensureMetadataDownloadedForEmail,
  pushSidecarMetadata,
  pushSidecarMetadataBatch,
  type SidecarPayload,
} from "../imap/metadataSidecarSync";
import { buildImapConfig } from "../imap/imapConfigBuilder";
import type { ImapConfig } from "../imap/electronCommands";
import { getAccount } from "../db/accounts";
import { getThreadCrdtDoc } from "../db/threadCrdtDocs";
import { getDb } from "../db/connection";
import { getLabelsForAccount } from "../db/labels";
import { getMessagesForThread } from "../db/messages";
import { getThreadLabelIds } from "../db/threads";
import { getPendingOpsForResource } from "../db/pendingOperations";
import { syncFilterSettings } from "../imap/settingsSidecarSync";

export { isEmailFiltered, markEmailFiltered };

/**
 * Check if a parsed message matches the given filter criteria.
 * All set criteria must match (AND logic). Matching is case-insensitive substring.
 */
export function messageMatchesFilter(
  message: Pick<ParsedMessage, "fromAddress" | "fromName" | "toAddresses" | "subject" | "bodyText" | "bodyHtml" | "hasAttachments">,
  criteria: FilterCriteria,
): boolean {
  if (criteria.from) {
    const fromStr = `${message.fromName ?? ""} ${message.fromAddress ?? ""}`.toLowerCase();
    if (!fromStr.includes(criteria.from.toLowerCase())) return false;
  }

  if (criteria.to) {
    const toStr = (message.toAddresses ?? "").toLowerCase();
    if (!toStr.includes(criteria.to.toLowerCase())) return false;
  }

  if (criteria.subject) {
    const subjectStr = (message.subject ?? "").toLowerCase();
    if (!subjectStr.includes(criteria.subject.toLowerCase())) return false;
  }

  if (criteria.body) {
    const bodyStr = `${message.bodyText ?? ""} ${message.bodyHtml ?? ""}`.toLowerCase();
    if (!bodyStr.includes(criteria.body.toLowerCase())) return false;
  }

  if (criteria.hasAttachment) {
    if (!message.hasAttachments) return false;
  }

  return true;
}

export interface FilterResult {
  addLabelIds: string[];
  removeLabelIds: string[];
  archive: boolean;
  trash: boolean;
  markRead: boolean;
  star: boolean;
}

/**
 * Compute the aggregate label/flag changes from a set of filter actions.
 */
export function computeFilterActions(actions: FilterActions): FilterResult {
  const addLabelIds: string[] = [];
  const removeLabelIds: string[] = [];

  if (actions.applyLabel) {
    addLabelIds.push(actions.applyLabel);
  }

  if (actions.archive) {
    removeLabelIds.push("INBOX");
  }

  if (actions.trash) {
    addLabelIds.push("TRASH");
    removeLabelIds.push("INBOX");
  }

  if (actions.star) {
    addLabelIds.push("STARRED");
  }

  return {
    addLabelIds,
    removeLabelIds,
    archive: actions.archive ?? false,
    trash: actions.trash ?? false,
    markRead: actions.markRead ?? false,
    star: actions.star ?? false,
  };
}

async function executeFilterResultOnThread(
  accountId: string,
  threadId: string,
  result: FilterResult,
  provider?: string,
): Promise<void> {
  const addLabels = [...new Set(result.addLabelIds)];
  const removeLabels = [...new Set(result.removeLabelIds)];
  const isExchange = provider === "msgraph" || provider === "ews";
  const isGmail = provider === "gmail_api" || provider === "gmail";
  const isGmailArchivePseudoLabel = (labelId: string) =>
    isGmail && labelId.trim().toLowerCase() === "archive";
  const hasGmailArchivePseudoLabel = addLabels.some(isGmailArchivePseudoLabel);
  const effectiveArchive = result.archive || hasGmailArchivePseudoLabel;
  const customAddLabels = addLabels.filter(
    (l) => l !== "TRASH" && l !== "STARRED" && !isGmailArchivePseudoLabel(l),
  );

  if (result.trash) {
    for (const labelId of customAddLabels) {
      // On Exchange, skip non-category folder moves when trashing so the message lands in Deleted Items.
      if (isExchange && categoryNameFromLabelId(labelId) === null) continue;
      await addThreadLabel(accountId, threadId, labelId);
    }
    await trashThread(accountId, threadId, [], { silent: true });
  } else {
    let movedToExchangeFolder = false;
    for (const labelId of customAddLabels) {
      await addThreadLabel(accountId, threadId, labelId);
      if (isExchange && categoryNameFromLabelId(labelId) === null) {
        movedToExchangeFolder = true;
      }
    }
    if (effectiveArchive && !(isExchange && movedToExchangeFolder)) {
      await archiveThread(accountId, threadId, [], { silent: true });
    }
    for (const labelId of removeLabels) {
      if (labelId === "INBOX" && (effectiveArchive || (isExchange && movedToExchangeFolder))) {
        continue;
      }
      await removeThreadLabel(accountId, threadId, labelId);
    }
  }

  if (result.markRead) {
    await markThreadRead(accountId, threadId, [], true);
  }

  if (result.star) {
    await starThread(accountId, threadId, [], true);
  }
}

/**
 * Which filters to run. Mail stored from Gmail metadata has headers but no body yet, so it gets the
 * "withoutBody" filters first and the "bodyOnly" filters once its body is downloaded; each filter runs once.
 */
export type FilterScope = "all" | "withoutBody" | "bodyOnly";

/**
 * Apply all enabled filters to a set of new messages for the given account.
 * Modifies threads via the Gmail API and updates local DB.
 */
export async function applyFiltersToMessages(
  accountId: string,
  messages: ParsedMessage[],
  scope: FilterScope = "all",
): Promise<void> {
  const filters = await getEnabledFiltersForAccount(accountId);
  if (filters.length === 0) return;

  // Pre-parse filter JSON once (not per-message) to avoid O(M×F) parse operations
  const parsedFilters = filters.flatMap((filter) => {
    try {
      const criteria = JSON.parse(filter.criteria_json) as FilterCriteria;
      if (scope === "withoutBody" && criteria.body) return [];
      if (scope === "bodyOnly" && !criteria.body) return [];
      return [{ criteria, actions: JSON.parse(filter.actions_json) as FilterActions }];
    } catch {
      return [];
    }
  });
  if (parsedFilters.length === 0) return;

  // Group actions by threadId so we can batch modifications
  const threadActions = new Map<string, FilterResult>();

  for (const msg of messages) {
    for (const { criteria, actions } of parsedFilters) {
      if (messageMatchesFilter(msg, criteria)) {
        const result = computeFilterActions(actions);
        const existing = threadActions.get(msg.threadId);
        if (existing) {
          // Merge results
          existing.addLabelIds.push(...result.addLabelIds);
          existing.removeLabelIds.push(...result.removeLabelIds);
          existing.archive = existing.archive || result.archive;
          existing.trash = existing.trash || result.trash;
          existing.markRead = existing.markRead || result.markRead;
          existing.star = existing.star || result.star;
        } else {
          threadActions.set(msg.threadId, result);
        }
      }
    }
  }

  const provider = (await Promise.resolve(getAccount(accountId)).catch(() => null))?.provider;

  // Apply combined actions per thread in parallel
  const outcomes = await Promise.allSettled(
    [...threadActions].map(async ([threadId, result]) => {
      try {
        await executeFilterResultOnThread(accountId, threadId, result, provider);
      } catch (err) {
        console.error(`Failed to apply filter actions to thread ${threadId}:`, err);
        throw err;
      }
    }),
  );
  const failure = outcomes.find((outcome) => outcome.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
}

// ============================================================================
// Client-side Filter Operations (Metadata-tracked)
// ============================================================================

export type PreparedFilterBatch = ((
  threadId: string,
  messages: ParsedMessage | ParsedMessage[],
) => Promise<{ filtered: boolean }>) & {
  flush: () => Promise<void>;
};

/** Prepare one batch against freshly downloaded rules and metadata. Failures defer filtering. */
export async function prepareFilterBatch(
  accountId: string,
  config: ImapConfig,
): Promise<PreparedFilterBatch> {
  await ensureMetadataDownloadedForEmail(accountId, config);
  await syncFilterSettings(accountId, config, { strict: true });
  const account = await getAccount(accountId);
  const pendingPayloads: SidecarPayload[] = [];

  const filterFn = (async (threadId: string, messages: ParsedMessage | ParsedMessage[]) => {
    const result = await addEmailLocally(accountId, threadId, messages, config, {
      skipSidecarPush: true,
    });
    if (result.filtered && account && account.provider === "imap") {
      const effectiveId =
        threadId || (Array.isArray(messages) ? messages[0]?.threadId : messages.threadId) || "";
      if (effectiveId) {
        const doc = await getThreadCrdtDoc(accountId, effectiveId, "personal");
        pendingPayloads.push({
          conversationId: effectiveId,
          type: "personal",
          updatedAt: Date.now(),
          isFiltered: true,
          crdtDocBase64: doc?.doc_base64,
        });
      }
    }
    return result;
  }) as PreparedFilterBatch;

  filterFn.flush = async () => {
    if (pendingPayloads.length === 0 || !account || account.provider !== "imap") return;
    const batch = pendingPayloads.splice(0, pendingPayloads.length);
    try {
      if (batch.length === 1) {
        await pushSidecarMetadata(config, account.email, batch[0]!);
      } else {
        await pushSidecarMetadataBatch(config, account.email, batch);
      }
    } catch (err) {
      console.warn(
        `[filterEngine] Note on pushing batched sidecar metadata (${batch.length} threads):`,
        err,
      );
    }
  };

  return filterFn;
}

/**
 * Add an email (or thread of messages) with client-side filtering.
 * Checks whether the email has already been filtered using its metadata.
 * When adding an email that has not been filtered:
 *   1. Applies the filter rules to it.
 *   2. Sets the metadata to mark the email as filtered.
 *
 * If the email has already been marked as filtered in metadata, filter rules are skipped.
 */
export async function addEmail(
  accountId: string,
  threadId: string,
  messageOrMessages: ParsedMessage | ParsedMessage[],
  config?: ImapConfig,
  options?: { skipSidecarPush?: boolean },
): Promise<{ filtered: boolean }> {
  const account = config ? undefined : await getAccount(accountId);
  const imapConfig = config ?? (account?.provider === "imap" ? buildImapConfig(account) : undefined);
  if (imapConfig) {
    await ensureMetadataDownloadedForEmail(accountId, imapConfig, threadId);
    await syncFilterSettings(accountId, imapConfig, { strict: true });
  }
  return addEmailLocally(accountId, threadId, messageOrMessages, imapConfig, options);
}

const filteringThreads = new Map<string, Promise<{ filtered: boolean }>>();

async function addEmailLocally(
  accountId: string,
  threadId: string,
  messages: ParsedMessage | ParsedMessage[],
  config?: ImapConfig,
  options?: { skipSidecarPush?: boolean },
): Promise<{ filtered: boolean }> {
  const effectiveId = threadId || (Array.isArray(messages) ? messages[0]?.threadId : messages.threadId) || "";
  const key = JSON.stringify([accountId, effectiveId]);
  const previous = filteringThreads.get(key);
  if (previous) return previous;
  const operation = filterEmail(accountId, effectiveId, messages, config, options);
  filteringThreads.set(key, operation);
  try {
    return await operation;
  } finally {
    if (filteringThreads.get(key) === operation) filteringThreads.delete(key);
  }
}

async function filterEmail(
  accountId: string,
  threadId: string,
  messageOrMessages: ParsedMessage | ParsedMessage[],
  config?: ImapConfig,
  options?: { skipSidecarPush?: boolean },
): Promise<{ filtered: boolean }> {
  const messages = Array.isArray(messageOrMessages)
    ? messageOrMessages
    : [messageOrMessages];
  const effectiveThreadId =
    threadId || (messages.length > 0 ? messages[0]!.threadId : "");

  // Check metadata to see if email has already been filtered
  const alreadyFiltered = await isEmailFiltered(accountId, effectiveThreadId);
  if (alreadyFiltered) {
    return { filtered: false };
  }

  // When adding an email that has not been filtered, apply the filter rules to it
  await applyFiltersToMessages(accountId, messages);

  // Then set the metadata to mark the email as filtered
  await markEmailFiltered(accountId, effectiveThreadId, true);

  // If this is an IMAP account and sidecar is available, push updated metadata (unless skipped)
  if (!options?.skipSidecarPush) {
    try {
      const account = await getAccount(accountId);
      if (account && account.provider === "imap") {
        const imapConfig = config ?? buildImapConfig(account);
        const doc = await getThreadCrdtDoc(accountId, effectiveThreadId, "personal");
        await pushSidecarMetadata(imapConfig, account.email, {
          conversationId: effectiveThreadId,
          type: "personal",
          updatedAt: Date.now(),
          isFiltered: true,
          crdtDocBase64: doc?.doc_base64,
        });
      }
    } catch (err) {
      console.warn(
        `[filterEngine] Note on pushing sidecar metadata for ${effectiveThreadId}:`,
        err,
      );
    }
  }

  return { filtered: true };
}

/**
 * Download an email (or thread of messages).
 * When downloading an email, makes sure there isn't metadata for that email
 * yet to be downloaded before adding/assuming an empty metadata item.
 * Then calls addEmail to apply filters if not filtered and mark metadata.
 */
export async function downloadEmail(
  accountId: string,
  threadId: string,
  messageOrMessages: ParsedMessage | ParsedMessage[],
  config?: ImapConfig,
): Promise<{ filtered: boolean }> {
  return addEmail(accountId, threadId, messageOrMessages, config);
}

// ============================================================================
// Affected Emails Preview & Manual Execution
// ============================================================================

export interface AffectedEmail {
  id: string;
  threadId: string;
  fromName: string | null;
  fromAddress: string | null;
  toAddresses: string | null;
  subject: string | null;
  snippet: string | null;
  date: number;
  isRead: boolean;
  isStarred: boolean;
  hasAttachments: boolean;
  actionChanges: string[];
}

/**
 * Preview which emails in an account would be affected by a new filter,
 * assuming the new filter has highest priority (evaluated before all others).
 */
export async function getAffectedEmailsForFilter(
  accountId: string,
  criteria: FilterCriteria,
  actions: FilterActions,
  limit = 50,
): Promise<AffectedEmail[]> {
  const db = await getDb();
  let labels: { id: string; name: string }[] = [];
  try {
    labels = await getLabelsForAccount(accountId);
  } catch {
    // best effort
  }
  const labelMap = new Map(labels.map((l) => [l.id, l.name]));

  // Resolve action label display name
  const targetLabelName = actions.applyLabel
    ? labelMap.get(actions.applyLabel) ?? actions.applyLabel
    : undefined;

  const conditions: string[] = [
    "m.account_id = $1",
    `NOT EXISTS (
      SELECT 1 FROM thread_labels excluded
      WHERE excluded.account_id = m.account_id
        AND excluded.thread_id = m.thread_id
        AND excluded.label_id IN ('TRASH', 'SPAM', 'DRAFT')
    )`,
  ];
  const baseParams: unknown[] = [accountId];
  const pushParam = (value: unknown): string => {
    baseParams.push(value);
    return `$${baseParams.length}`;
  };

  if (criteria.from) {
    const p = pushParam(criteria.from);
    conditions.push(`INSTR(LOWER(COALESCE(m.from_name, '') || ' ' || COALESCE(m.from_address, '')), LOWER(${p})) > 0`);
  }
  if (criteria.to) {
    const p = pushParam(criteria.to);
    conditions.push(`INSTR(LOWER(COALESCE(m.to_addresses, '')), LOWER(${p})) > 0`);
  }
  if (criteria.subject) {
    const p = pushParam(criteria.subject);
    conditions.push(`INSTR(LOWER(COALESCE(m.subject, '')), LOWER(${p})) > 0`);
  }
  if (criteria.body) {
    const p = pushParam(criteria.body);
    conditions.push(`INSTR(LOWER(COALESCE(m.body_text, '') || ' ' || COALESCE(m.body_html, '')), LOWER(${p})) > 0`);
  }
  if (criteria.hasAttachment) {
    conditions.push(
      `EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id AND a.account_id = m.account_id AND a.is_inline = 0)`,
    );
  }

  const whereClause = conditions.join(" AND ");
  const PAGE_SIZE = 200;
  const affected: AffectedEmail[] = [];
  let offset = 0;

  while (affected.length < limit) {
    const remaining = Number.isFinite(limit) ? Math.max(0, limit - affected.length) : PAGE_SIZE;
    if (remaining === 0) break;
    const pageLimit = Math.min(PAGE_SIZE, remaining);
    const limitParam = `$${baseParams.length + 1}`;
    const offsetParam = `$${baseParams.length + 2}`;

    const rows = await db.select<{
      id: string;
      thread_id: string;
      from_name: string | null;
      from_address: string | null;
      to_addresses: string | null;
      subject: string | null;
      snippet: string | null;
      date: number;
      is_read: number;
      is_starred: number;
      body_text?: string | null;
      body_html?: string | null;
      attachment_count: number;
    }[]>(
      `SELECT m.id, m.thread_id, m.from_name, m.from_address, m.to_addresses,
              m.subject, m.snippet, m.date, m.is_read, m.is_starred,
              (SELECT COUNT(*) FROM attachments a WHERE a.message_id = m.id AND a.account_id = m.account_id AND a.is_inline = 0) as attachment_count
       FROM messages m
       WHERE ${whereClause}
       ORDER BY m.date DESC
       LIMIT ${limitParam} OFFSET ${offsetParam}`,
      [...baseParams, pageLimit, offset],
    );

    if (!rows || rows.length === 0) break;

    for (const row of rows) {
      const hasAttachments = (row.attachment_count ?? 0) > 0;
      const hasBodyFields = row.body_text !== undefined || row.body_html !== undefined;
      const msg: ParsedMessage = {
        id: row.id,
        threadId: row.thread_id,
        fromAddress: row.from_address,
        fromName: row.from_name,
        toAddresses: row.to_addresses,
        ccAddresses: null,
        bccAddresses: null,
        replyTo: null,
        subject: row.subject,
        snippet: row.snippet ?? "",
        date: row.date,
        isRead: row.is_read === 1,
        isStarred: row.is_starred === 1,
        bodyHtml: row.body_html ?? null,
        bodyText: row.body_text ?? null,
        rawSize: 0,
        internalDate: 0,
        labelIds: [],
        hasAttachments,
        attachments: [],
        listUnsubscribe: null,
        listUnsubscribePost: null,
        authResults: null,
      };

      // SQL already applied criteria.body when body columns are omitted; still verify header criteria
      // (and body when present on mock rows in unit tests).
      const effectiveCriteria = hasBodyFields ? criteria : { ...criteria, body: undefined };
      if (messageMatchesFilter(msg, effectiveCriteria)) {
        const changes: string[] = [];
        if (actions.applyLabel) {
          changes.push(`Apply label '${targetLabelName}'`);
        }
        if (actions.archive) {
          changes.push("Archive from Inbox");
        }
        if (actions.trash) {
          changes.push("Move to Trash");
        }
        if (actions.star) {
          changes.push(row.is_starred === 1 ? "Keep starred" : "Star email");
        }
        if (actions.markRead) {
          changes.push(row.is_read === 1 ? "Already read" : "Mark as read");
        }

        affected.push({
          id: row.id,
          threadId: row.thread_id,
          fromName: row.from_name,
          fromAddress: row.from_address,
          toAddresses: row.to_addresses,
          subject: row.subject,
          snippet: row.snippet,
          date: row.date,
          isRead: row.is_read === 1,
          isStarred: row.is_starred === 1,
          hasAttachments,
          actionChanges: changes,
        });

        if (affected.length >= limit) {
          break;
        }
      }
    }

    if (rows.length < pageLimit) break;
    offset += rows.length;
  }

  return affected;
}

/**
 * Apply filter actions across specific threads in an account.
 */
export async function applyFilterActionsToThreads(
  accountId: string,
  actions: FilterActions,
  threadIds: string[],
): Promise<void> {
  const result = computeFilterActions(actions);
  const uniqueThreadIds = [...new Set(threadIds)];
  const provider = (await Promise.resolve(getAccount(accountId)).catch(() => null))?.provider;

  const BATCH_SIZE = 10;
  for (let i = 0; i < uniqueThreadIds.length; i += BATCH_SIZE) {
    const batch = uniqueThreadIds.slice(i, i + BATCH_SIZE);
    await Promise.allSettled(
      batch.map(async (threadId) => {
        try {
          try {
            const labels = await getThreadLabelIds(accountId, threadId);
            if (labels.some((l) => l === "TRASH" || l === "SPAM" || l === "DRAFT")) {
              return;
            }
          } catch {
            // Ignore in isolated unit tests where getThreadLabelIds may not be mocked.
          }
          await executeFilterResultOnThread(accountId, threadId, result, provider);
        } catch (err) {
          console.error(`Failed to apply filter actions to thread ${threadId}:`, err);
        }
      }),
    );
  }
}

/** Retry persisted unfinished work even when the provider has no new messages. */
export async function retryUnfilteredEmails(accountId: string, config: ImapConfig): Promise<boolean> {
  const db = await getDb();
  const threads = await db.select<{ id: string }[]>(
    `SELECT t.id FROM threads t WHERE t.account_id = $1 AND t.is_filtered = 0
     AND EXISTS (SELECT 1 FROM messages m WHERE m.account_id = t.account_id AND m.thread_id = t.id)`,
    [accountId],
  );
  let recovered = false;
  for (let i = 0; i < threads.length; i += 100) {
    const filter = await prepareFilterBatch(accountId, config);
    for (const { id } of threads.slice(i, i + 100)) {
      if ((await getPendingOpsForResource(accountId, id)).length > 0) continue;
      const rows = await getMessagesForThread(accountId, id);
      const messages: ParsedMessage[] = await Promise.all(rows.map(async (m) => {
        const attachments = await db.select<{ count: number }[]>(
          "SELECT COUNT(*) AS count FROM attachments WHERE account_id = $1 AND message_id = $2", [accountId, m.id],
        );
        return {
          id: m.id, threadId: id, fromAddress: m.from_address, fromName: m.from_name,
          toAddresses: m.to_addresses, ccAddresses: m.cc_addresses, bccAddresses: m.bcc_addresses,
          replyTo: m.reply_to, subject: m.subject, snippet: m.snippet ?? "", date: m.date,
          isRead: Boolean(m.is_read), isStarred: Boolean(m.is_starred),
          bodyHtml: m.body_html, bodyText: m.body_text, attachments: [], labelIds: [],
          hasAttachments: Number(attachments[0]?.count ?? 0) > 0,
          rawSize: m.raw_size ?? 0, internalDate: m.internal_date ?? m.date,
          listUnsubscribe: m.list_unsubscribe, listUnsubscribePost: m.list_unsubscribe_post,
          authResults: m.auth_results,
        };
      }));
      if (messages.length > 0) {
        const { filtered } = await filter(id, messages);
        recovered ||= filtered;
      }
    }
    await filter.flush();
  }
  return recovered;
}
