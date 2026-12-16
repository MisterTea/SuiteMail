import * as automerge from "@automerge/automerge";
import {
  imapListFolders,
  imapCreateFolder,
  imapAppendMessage,
  imapSearchFolder,
  imapFetchMessages,
  imapFetchAttachment,
  imapFetchRawMessage,
  type ImapConfig,
} from "./electronCommands";
import { computeSinceDate, getMailboxSyncPeriod } from "../sync/mailboxSyncPeriod";
import { ensureFreshToken } from "../oauth/oauthTokenManager";
import { getGmailClient } from "../gmail/tokenManager";
import { parseGmailMessage } from "../gmail/messageParser";
import {
  msgraphCreateDraftMime,
  msgraphCreateFolder,
  msgraphGetRaw,
  msgraphListFolderMessages,
  msgraphListFolders,
  msgraphMoveMessage,
} from "../microsoft/graphCommands";
import {
  ewsCreateDraftMime,
  ewsCreateFolder,
  ewsGetRaw,
  ewsListFolderMessages,
  ewsListFolders,
  ewsMoveMessage,
} from "../microsoft/ewsCommands";
import { receivedAfterIso, type GraphFolderDto } from "../microsoft/graphModel";
import { isSidecarFolder, METADATA_SIDECAR_FOLDER } from "./folderMapper";
import { extractSidecarBodyText } from "./sidecarBody";
import { getFolderSyncState, upsertFolderSyncState } from "../db/folderSyncState";
import { setThreadCategory } from "../db/threadCategories";
import { insertFollowUpReminder } from "../db/followUpReminders";
import { getThreadCrdtDoc, upsertThreadCrdtDoc } from "../db/threadCrdtDocs";
import { getThreadLabelIds } from "../db/threads";
import {
  deserializeMetadataDoc,
  mergeMetadataDocs,
  serializeMetadataDoc,
  reconcilePersonalMetadataToDb,
  getOrInitPersonalMetadataDoc,
  updatePersonalMetadataDoc,
  savePersonalMetadataDoc,
  setConversationMetadataLabels,
  setConversationMetadataCategory,
  setConversationMetadataFollowUp,
  markEmailFiltered,
  type PersonalMetadataState,
} from "../crdt/metadataCrdt";
import {
  getUnsyncedLedgerEntries,
  markLedgerEntriesSynced,
  recordMetadataLedgerEntry,
  markMetadataChangeReverted,
} from "../db/metadataHistory";
import { getAccount, type DbAccount } from "../db/accounts";
import { buildImapConfig } from "./imapConfigBuilder";
import {
  checkOutgoingSyncAllowed,
  buildOutgoingSyncRequest,
} from "../sync/outgoingSyncGuard";
import type { OutgoingDiffItem } from "@/stores/outgoingSyncStore";
import { SMART_LABEL_EVALUATION_ACTION } from "../smartLabels/smartLabelMetadata";

export {
  reverseMetadataChangesPastHour,
  reverseMetadataChange,
  type ReversalResult,
  type ReversalDetail,
} from "../crdt/metadataReversion";

/**
 * An individual entry in the append-only IMAP metadata ledger.
 * Stored as a line in JSONL format, allowing changes to be recorded
 * without mutating previous data in-place or re-uploading entire snapshots.
 */
export interface MetadataLedgerEntry {
  id: string;
  conversationId: string;
  timestamp: number;
  action: string;
  field?: string;
  oldValue?: any;
  newValue?: any;
  summary?: string;
  isReversion?: boolean;
  revertedEntryId?: string;
  crdtDocBase64?: string;
  personalLabels?: string[];
  categories?: string[];
  category?: string | null;
  followUpAt?: number | null;
  isFiltered?: boolean;
}

/**
 * Payload stored in the .metadata shadow folder on IMAP.
 * Represents the user's private personal conversation metadata
 * (e.g. personal follow-up/snooze, private labels, private notes, personal category).
 * This data is synchronized only across the user's own devices and is NEVER
 * sent out in email replies.
 */
export interface PersonalSidecarPayload {
  conversationId: string;
  targetId?: string; // backwards compatibility alias for conversationId
  type: "personal" | "local" | "conversation";
  updatedAt: number;
  categories?: string[];
  category?: string | null;
  followUpAt?: number | null;
  privateNotes?: string;
  personalLabels?: string[];
  isFiltered?: boolean;
  crdtDocBase64?: string;
}

export type LocalSidecarPayload = PersonalSidecarPayload;
export type SidecarPayload = PersonalSidecarPayload;

/**
 * Ensure the hidden sidecar folder exists on the IMAP server.
 * Returns the exact path to use for IMAP commands.
 */
export async function ensureSidecarFolder(config: ImapConfig): Promise<string> {
  const folders = await imapListFolders(config);
  const existing = folders.find((f) => isSidecarFolder(f.path) || isSidecarFolder(f.name));

  if (existing) {
    return existing.raw_path || existing.path;
  }

  const hasProtonFoldersNamespace =
    folders.some((f) => f.raw_path === "Folders") &&
    folders.some((f) => f.raw_path === "Labels");
  const delim = folders[0]?.delimiter || "/";
  const targetFolder = hasProtonFoldersNamespace
    ? `Folders${delim}${METADATA_SIDECAR_FOLDER}`
    : METADATA_SIDECAR_FOLDER;

  try {
    await imapCreateFolder(config, targetFolder);
  } catch (err) {
    // If creation returns an error because it already exists or namespace requires prefix, log warning
    console.warn(`[metadataSidecarSync] Note on creating ${targetFolder}:`, err);
  }

  return targetFolder;
}

/**
 * Encode a string to URL-safe base64 without padding.
 */
function base64UrlEncode(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/**
 * Format a sidecar conversation metadata payload as an RFC 2822 email message.
 */
export function buildSidecarEmail(
  fromEmail: string,
  conversationId: string,
  payload: SidecarPayload,
): string {
  const jsonBody = JSON.stringify(payload, null, 2);
  const lines = [
    `From: <${fromEmail}>`,
    `To: <${fromEmail}>`,
    `Subject: SuperMail-Personal-Metadata: ${conversationId}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <metadata-${conversationId}-${Date.now()}@supermail.local>`,
    `X-SuperMail-Sidecar: true`,
    `X-SuperMail-Metadata-Scope: personal`,
    `X-SuperMail-Conversation-Id: ${conversationId}`,
    `MIME-Version: 1.0`,
    `Content-Type: text/plain; charset=utf-8`,
    `Content-Transfer-Encoding: 8bit`,
    ``,
    jsonBody,
  ];
  return lines.join("\r\n");
}

/**
 * Append a conversation metadata update to the IMAP sidecar folder.
 */
export async function pushSidecarMetadata(
  config: ImapConfig,
  fromEmail: string,
  payload: SidecarPayload,
  existingFolder?: string,
): Promise<void> {
  const conversationId = payload.conversationId || payload.targetId;
  if (!conversationId) {
    throw new Error("Cannot push sidecar metadata without conversationId");
  }
  const folder = existingFolder ?? await ensureSidecarFolder(config);
  const normalizedPayload: SidecarPayload = {
    ...payload,
    conversationId,
    targetId: conversationId,
    type: "personal",
  };
  const rawRfc = buildSidecarEmail(fromEmail, conversationId, normalizedPayload);
  const base64Url = base64UrlEncode(rawRfc);
  await imapAppendMessage(config, folder, base64Url, "(\\Seen)");
}

/**
 * Append a batch of conversation metadata updates as a single JSONL sidecar message.
 * Avoids O(N) IMAP LIST + APPEND round-trips during large sync batches.
 */
export async function pushSidecarMetadataBatch(
  config: ImapConfig,
  fromEmail: string,
  payloads: SidecarPayload[],
  existingFolder?: string,
): Promise<void> {
  if (payloads.length === 0) return;
  if (payloads.length === 1) {
    await pushSidecarMetadata(config, fromEmail, payloads[0]!, existingFolder);
    return;
  }

  const normalizedPayloads: SidecarPayload[] = [];
  for (const payload of payloads) {
    const conversationId = payload.conversationId || payload.targetId;
    if (!conversationId) continue;
    normalizedPayloads.push({
      ...payload,
      conversationId,
      targetId: conversationId,
      type: "personal",
    });
  }
  if (normalizedPayloads.length === 0) return;

  const folder = existingFolder ?? await ensureSidecarFolder(config);
  const jsonlBody = normalizedPayloads.map((p) => JSON.stringify(p)).join("\n");
  const lines = [
    `From: <${fromEmail}>`,
    `To: <${fromEmail}>`,
    `Subject: SuperMail-Personal-Metadata-Batch: ${normalizedPayloads.length}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <metadata-batch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@supermail.local>`,
    `X-SuperMail-Sidecar: true`,
    `X-SuperMail-Metadata-Scope: personal`,
    `X-SuperMail-Metadata-Format: jsonl`,
    `MIME-Version: 1.0`,
    `Content-Type: text/plain; charset=utf-8`,
    `Content-Transfer-Encoding: 8bit`,
    ``,
    jsonlBody,
  ];
  const base64Url = base64UrlEncode(lines.join("\r\n"));
  await imapAppendMessage(config, folder, base64Url, "(\\Seen)");
}

/**
 * Format an append-only sequence of metadata ledger change entries as an RFC 2822 email message.
 * Each entry is represented as a single line in JSONL format in the message body.
 */
export function buildLedgerEmail(
  fromEmail: string,
  conversationId: string,
  entries: MetadataLedgerEntry[],
): string {
  const jsonlBody = entries.map((e) => JSON.stringify(e)).join("\n");
  const lines = [
    `From: <${fromEmail}>`,
    `To: <${fromEmail}>`,
    `Subject: SuperMail-Metadata-Ledger: ${conversationId}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <metadata-ledger-${conversationId}-${Date.now()}@supermail.local>`,
    `X-SuperMail-Sidecar: true`,
    `X-SuperMail-Metadata-Scope: personal`,
    `X-SuperMail-Metadata-Format: jsonl`,
    `X-SuperMail-Conversation-Id: ${conversationId}`,
    `MIME-Version: 1.0`,
    `Content-Type: text/plain; charset=utf-8`,
    `Content-Transfer-Encoding: 8bit`,
    ``,
    jsonlBody,
  ];
  return lines.join("\r\n");
}

/**
 * Append metadata changes as discrete JSONL ledger entries to the IMAP server.
 * Does not mutate or overwrite previous data in-place.
 */
export async function appendLedgerEntriesToRemote(
  config: ImapConfig,
  fromEmail: string,
  conversationId: string,
  entries: MetadataLedgerEntry[],
): Promise<void> {
  if (entries.length === 0) return;
  const folder = await ensureSidecarFolder(config);
  const rawRfc = buildLedgerEmail(fromEmail, conversationId, entries);
  const base64Url = base64UrlEncode(rawRfc);
  await imapAppendMessage(config, folder, base64Url, "(\\Seen)");
}

const pendingDeepEmailInspectionUploads = new Map<string, Promise<void>>();

function decodeBase64UrlText(input: string): string {
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

async function appendLedgerEntriesForAccount(
  account: DbAccount,
  conversationId: string,
  entries: MetadataLedgerEntry[],
): Promise<boolean> {
  if (entries.length === 0) return true;
  if (account.imap_host || account.provider === "imap") {
    const token = account.auth_method === "oauth2" ? await ensureFreshToken(account) : undefined;
    const config = buildImapConfig(account, token);
    await appendLedgerEntriesToRemote(config, account.email, conversationId, entries);
    return true;
  }
  const rawRfc = buildLedgerEmail(account.email, conversationId, entries);
  const base64Url = base64UrlEncode(rawRfc);
  if (account.provider === "gmail_api") {
    const client = await getGmailClient(account.id);
    const { labels } = await client.listLabels();
    let label = (labels ?? []).find((l) => isSidecarFolder(l.name));
    if (!label) {
      label = await client.createLabel(METADATA_SIDECAR_FOLDER, undefined, { hidden: true });
    }
    await client.insertMessage(base64Url, [label.id]);
    return true;
  }
  if (account.provider === "msgraph" || account.provider === "ews") {
    const isEws = account.provider === "ews";
    const token = await ensureFreshToken(account);
    const folders = isEws
      ? await ewsListFolders(token, account.email)
      : await msgraphListFolders(token);
    const byId = new Map(folders.map((f) => [f.id, f]));
    let sidecar = folders.find((f) =>
      isSidecarFolder(f.displayName) || isSidecarFolder(resolveExchangeMetadataFolderPath(f, byId)),
    );
    if (!sidecar) {
      sidecar = isEws
        ? await ewsCreateFolder(token, account.email, METADATA_SIDECAR_FOLDER)
        : await msgraphCreateFolder(token, METADATA_SIDECAR_FOLDER);
    }
    const { draftId } = isEws
      ? await ewsCreateDraftMime(token, account.email, base64Url)
      : await msgraphCreateDraftMime(token, base64Url);
    if (isEws) {
      await ewsMoveMessage(token, account.email, draftId, sidecar.id);
    } else {
      await msgraphMoveMessage(token, draftId, sidecar.id);
    }
    return true;
  }
  return false;
}

/**
 * Push unsynced Deep Message Inspection (`evaluate_smart_labels`) ledger entries to the
 * account's `.metadata` sidecar across IMAP/ProtonMail, Gmail API, Microsoft 365, and EWS.
 */
export function syncPendingDeepEmailInspectionMetadata(accountId: string): Promise<void> {
  const previous = pendingDeepEmailInspectionUploads.get(accountId) ?? Promise.resolve();
  const upload = previous.then(async () => {
    const account = await getAccount(accountId);
    if (!account) return;
    if (!account.imap_host && account.provider !== "imap" && account.provider !== "gmail_api" &&
        account.provider !== "msgraph" && account.provider !== "ews") {
      return;
    }

    while (true) {
      const rows = await getUnsyncedLedgerEntries(accountId, SMART_LABEL_EVALUATION_ACTION, 50);
      if (rows.length === 0) break;
      const entries: MetadataLedgerEntry[] = rows.map((row) => JSON.parse(row.entry_jsonl));
      const pushed = await appendLedgerEntriesForAccount(account, "deep-email-inspection", entries);
      if (!pushed) break;
      await markLedgerEntriesSynced(rows.map((row) => row.id));
    }
  }).catch((error) => {
    console.warn("Could not sync Deep Message Inspection metadata:", error);
  }).finally(() => {
    if (pendingDeepEmailInspectionUploads.get(accountId) === upload) {
      pendingDeepEmailInspectionUploads.delete(accountId);
    }
  });
  pendingDeepEmailInspectionUploads.set(accountId, upload);
  return upload;
}

/** Backwards-compatible alias for `syncPendingDeepEmailInspectionMetadata`. */
export const syncPendingSmartLabelMetadata = syncPendingDeepEmailInspectionMetadata;

/**
 * Parse raw email body which can either be a JSONL stream (one JSON object per line)
 * or a single pretty-printed JSON payload.
 */
export function parseMetadataLines(rawText: string, strict = false): any[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  try {
    const single = JSON.parse(trimmed);
    return [single];
  } catch {
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
    const results: any[] = [];
    for (const line of lines) {
      try {
        results.push(JSON.parse(line));
      } catch (err) {
        if (strict) throw err;
        console.warn("[metadataSidecarSync] Skipping invalid JSON line in metadata body:", line, err);
      }
    }
    return results;
  }
}

async function applyMetadataMessageText(
  accountId: string,
  rawText: string,
  sourceId: string,
  imapUid?: number,
): Promise<number> {
  let appliedCount = 0;
  const items = parseMetadataLines(rawText, true);

  for (const payload of items) {
    const conversationId = payload.conversationId || payload.targetId;
    if (!conversationId) continue;

    // If this is an append-only ledger entry with an action
    if (payload.action) {
      const entryId = payload.id || `${sourceId}-${Date.now()}`;
      await recordMetadataLedgerEntry({
        id: entryId,
        accountId,
        conversationId,
        timestamp: payload.timestamp ?? Date.now(),
        entryJsonl: JSON.stringify(payload),
        imapUid: imapUid ?? null,
        syncedToImap: true,
      });

      if (payload.action === "revert" || payload.isReversion) {
        if (payload.revertedEntryId) {
          await markMetadataChangeReverted(payload.revertedEntryId, entryId, payload.timestamp).catch(() => {});
        }
        if (payload.field === "labels") {
          const labels = Array.isArray(payload.newValue) ? payload.newValue : [];
          await setConversationMetadataLabels(accountId, conversationId, labels, { skipAudit: true });
        } else if (payload.field === "category") {
          await setConversationMetadataCategory(accountId, conversationId, payload.newValue, { skipAudit: true });
        } else if (payload.field === "followUpAt") {
          await setConversationMetadataFollowUp(accountId, conversationId, payload.newValue, { skipAudit: true });
        } else if (payload.field === "isFiltered") {
          await markEmailFiltered(accountId, conversationId, Boolean(payload.newValue), { skipAudit: true });
        }
      } else {
        if (payload.action === "set_labels" || payload.field === "labels") {
          const labels = payload.newValue ?? payload.personalLabels ?? payload.labels;
          if (labels && Array.isArray(labels)) {
            await setConversationMetadataLabels(accountId, conversationId, labels, { skipAudit: true });
          }
        }
        if (payload.action === "set_category" || payload.field === "category") {
          const category = payload.newValue ?? (payload.categories ? payload.categories[0] : null);
          await setConversationMetadataCategory(accountId, conversationId, category, { skipAudit: true });
        }
        if (payload.action === "set_followup" || payload.field === "followUpAt") {
          const followUpAt = payload.newValue ?? payload.followUpAt;
          await setConversationMetadataFollowUp(accountId, conversationId, followUpAt, { skipAudit: true });
        }
        if (payload.action === "set_filtered" || payload.field === "isFiltered") {
          const isFiltered = payload.newValue ?? payload.isFiltered;
          if (isFiltered !== undefined) {
            await markEmailFiltered(accountId, conversationId, Boolean(isFiltered), { skipAudit: true });
          }
        }
      }

      if (payload.crdtDocBase64) {
        const remoteDoc = deserializeMetadataDoc<PersonalMetadataState>(payload.crdtDocBase64);
        const existing = await getThreadCrdtDoc(accountId, conversationId, "personal");
        let merged: automerge.Doc<PersonalMetadataState>;
        if (existing && existing.doc_base64) {
          const localDoc = deserializeMetadataDoc<PersonalMetadataState>(existing.doc_base64);
          merged = mergeMetadataDocs(localDoc, remoteDoc);
        } else {
          merged = remoteDoc;
        }
        await upsertThreadCrdtDoc({
          account_id: accountId,
          thread_id: conversationId,
          scope: "personal",
          doc_base64: serializeMetadataDoc(merged),
        });
        await reconcilePersonalMetadataToDb(accountId, conversationId, merged);
      }
    } else {
      // Backwards-compatible legacy snapshot payload
      if (payload.categories && payload.categories.length > 0) {
        const category = payload.categories[0];
        if (category) {
          await setThreadCategory(accountId, conversationId, category, true);
        }
      }

      if (payload.followUpAt) {
        await insertFollowUpReminder(accountId, conversationId, conversationId, payload.followUpAt);
      }

      if (payload.personalLabels && payload.personalLabels.length > 0) {
        await setConversationMetadataLabels(accountId, conversationId, payload.personalLabels, { skipAudit: true });
      }

      if (payload.crdtDocBase64) {
        const remoteDoc = deserializeMetadataDoc<PersonalMetadataState>(payload.crdtDocBase64);
        const existing = await getThreadCrdtDoc(accountId, conversationId, "personal");
        let merged: automerge.Doc<PersonalMetadataState>;
        if (existing && existing.doc_base64) {
          const localDoc = deserializeMetadataDoc<PersonalMetadataState>(existing.doc_base64);
          merged = mergeMetadataDocs(localDoc, remoteDoc);
        } else {
          merged = remoteDoc;
        }
        if (payload.isFiltered !== undefined && merged.isFiltered !== payload.isFiltered) {
          merged = updatePersonalMetadataDoc(merged, { isFiltered: payload.isFiltered });
        }
        await upsertThreadCrdtDoc({
          account_id: accountId,
          thread_id: conversationId,
          scope: "personal",
          doc_base64: serializeMetadataDoc(merged),
        });
        await reconcilePersonalMetadataToDb(accountId, conversationId, merged);
      } else if (payload.isFiltered !== undefined) {
        const doc = await getOrInitPersonalMetadataDoc(accountId, conversationId, {
          conversationId,
          isFiltered: payload.isFiltered,
        });
        const updated = updatePersonalMetadataDoc(doc, { isFiltered: payload.isFiltered });
        await savePersonalMetadataDoc(accountId, conversationId, updated);
        await reconcilePersonalMetadataToDb(accountId, conversationId, updated);
      }
    }

    appliedCount++;
  }
  return appliedCount;
}

function resolveExchangeMetadataFolderPath(folder: GraphFolderDto, byId: Map<string, GraphFolderDto>): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  let current: GraphFolderDto | undefined = folder;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    parts.unshift(current.displayName);
    current = current.parentFolderId ? byId.get(current.parentFolderId) : undefined;
  }
  return parts.join("/");
}

/**
 * Pull and apply remote .metadata sidecar entries for Gmail API accounts,
 * scoped to the mailbox's retention policy (same daysBack window as regular mail).
 */
export async function syncGmailSidecarMetadata(
  accountId: string,
  daysBack?: number,
): Promise<number> {
  const account = await getAccount(accountId);
  if (!account || account.provider !== "gmail_api") {
    return 0;
  }
  const client = await getGmailClient(accountId);
  const { labels } = await client.listLabels();
  const sidecar = (labels ?? []).find((l) => isSidecarFolder(l.name));
  if (!sidecar) return 0;

  const syncDays = daysBack ?? await getMailboxSyncPeriod(accountId);
  const afterDate = new Date();
  afterDate.setDate(afterDate.getDate() - syncDays);
  const afterQuery = `after:${afterDate.getFullYear()}/${afterDate.getMonth() + 1}/${afterDate.getDate()}`;

  const ids: string[] = [];
  let pageToken: string | undefined;
  do {
    const res = await client.listMessages({
      labelIds: [sidecar.id],
      q: afterQuery,
      maxResults: 500,
      pageToken,
    });
    for (const stub of res.messages ?? []) ids.push(stub.id);
    pageToken = res.nextPageToken;
  } while (pageToken);

  if (ids.length === 0) return 0;
  const fetched = await client.getMessages(ids, "full");
  const sorted = ids
    .map((id) => fetched.get(id))
    .filter((m): m is NonNullable<typeof m> => Boolean(m))
    .sort((a, b) => (Number(a.internalDate || 0) - Number(b.internalDate || 0)));

  let appliedCount = 0;
  for (const msg of sorted) {
    const parsed = parseGmailMessage(msg);
    let rawText = extractSidecarBodyText(parsed.bodyText, parsed.bodyHtml);
    if (!rawText) {
      try {
        const fullRaw = await client.getMessage(msg.id, "raw");
        if (fullRaw.raw) {
          const decoded = decodeBase64UrlText(fullRaw.raw);
          const headersEnd = /\r?\n\r?\n/.exec(decoded);
          if (headersEnd) {
            rawText = extractSidecarBodyText(decoded.slice(headersEnd.index + headersEnd[0].length), null);
          }
        }
      } catch {
        // ignore
      }
    }
    if (!rawText) continue;
    try {
      appliedCount += await applyMetadataMessageText(accountId, rawText, `gmail-${msg.id}`);
    } catch (e) {
      console.warn(`[metadataSidecarSync] Failed to parse Gmail sidecar message ${msg.id}:`, e);
    }
  }
  return appliedCount;
}

/**
 * Pull and apply remote .metadata sidecar entries for Exchange (msgraph / ews) accounts,
 * scoped to the mailbox's retention policy (same daysBack window as regular folders).
 */
export async function syncExchangeSidecarMetadata(
  accountId: string,
  daysBack?: number,
): Promise<number> {
  const account = await getAccount(accountId);
  if (!account || (account.provider !== "msgraph" && account.provider !== "ews")) {
    return 0;
  }
  const isEws = account.provider === "ews";
  const token = await ensureFreshToken(account);
  const folders = isEws
    ? await ewsListFolders(token, account.email)
    : await msgraphListFolders(token);
  const byId = new Map(folders.map((f) => [f.id, f]));
  const sidecar = folders.find((f) =>
    isSidecarFolder(f.displayName) || isSidecarFolder(resolveExchangeMetadataFolderPath(f, byId)),
  );
  if (!sidecar) return 0;

  const syncDays = daysBack ?? await getMailboxSyncPeriod(accountId);
  const receivedAfter = receivedAfterIso(syncDays);
  const messages = isEws
    ? await ewsListFolderMessages(token, account.email, sidecar.id, receivedAfter)
    : await msgraphListFolderMessages(token, sidecar.id, receivedAfter);

  let appliedCount = 0;
  for (const msg of messages) {
    const isHtml = (msg.bodyContentType || "").toLowerCase() === "html";
    let rawText = extractSidecarBodyText(
      isHtml ? null : (msg.bodyContent ?? null),
      isHtml ? (msg.bodyContent ?? null) : null,
    );
    if (!rawText) {
      try {
        const raw = isEws
          ? await ewsGetRaw(token, account.email, msg.id)
          : await msgraphGetRaw(token, msg.id);
        const headersEnd = /\r?\n\r?\n/.exec(raw);
        if (headersEnd) {
          rawText = extractSidecarBodyText(raw.slice(headersEnd.index + headersEnd[0].length), null);
        }
      } catch {
        // ignore
      }
    }
    if (!rawText) continue;
    try {
      appliedCount += await applyMetadataMessageText(accountId, rawText, `exchange-${msg.id}`);
    } catch (e) {
      console.warn(`[metadataSidecarSync] Failed to parse Exchange sidecar message ${msg.id}:`, e);
    }
  }
  return appliedCount;
}

/**
 * Pull and apply remote metadata changes from the IMAP sidecar folder.
 * Supports both JSONL ledger format and backwards-compatible snapshot format.
 */
export async function syncSidecarMetadata(
  accountId: string,
  config: ImapConfig,
  daysBack?: number,
): Promise<number> {
  const folders = await imapListFolders(config);
  const sidecar = folders.find((f) => isSidecarFolder(f.path) || isSidecarFolder(f.name));
  if (!sidecar) {
    return 0;
  }

  const folderPath = sidecar.raw_path || sidecar.path;
  const syncState = await getFolderSyncState(accountId, folderPath);
  const syncDays = daysBack ?? await getMailboxSyncPeriod(accountId);
  const sinceDate = computeSinceDate(syncDays);
  const searchResult = await imapSearchFolder(config, folderPath, sinceDate);
  const status = searchResult.folder_status;

  const lastUid = syncState?.uidvalidity === status.uidvalidity ? syncState.last_uid : 0;
  const newUids = searchResult.uids.filter((uid) => uid > lastUid);

  if (newUids.length === 0) {
    return 0;
  }

  // Fetch messages in batches of 25
  let appliedCount = 0;
  const batchSize = 25;
  for (let i = 0; i < newUids.length; i += batchSize) {
    const chunk = newUids.slice(i, i + batchSize);
    const fetchResult = await imapFetchMessages(config, folderPath, chunk);
    if (chunk.some((uid) => !fetchResult.messages.some((message) => message.uid === uid))) {
      throw new Error("Incomplete metadata download; filtering deferred");
    }

    for (const msg of fetchResult.messages) {
      let rawText = extractSidecarBodyText(msg.body_text, msg.body_html);
      if (!rawText && msg.attachments && msg.attachments.length > 0) {
        // Older clients wrote application/json (or application/x-ndjson), which IMAP/Proton exposes as an attachment.
        try {
          const b64 = await imapFetchAttachment(config, folderPath, msg.uid, msg.attachments[0]!.part_id);
          const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
          rawText = extractSidecarBodyText(new TextDecoder().decode(bytes), null);
        } catch (attErr) {
          console.warn(`[metadataSidecarSync] Attachment fallback failed for UID ${msg.uid}:`, attErr);
        }
      }
      if (!rawText) {
        try {
          const raw = await imapFetchRawMessage(config, folderPath, msg.uid);
          const headersEnd = /\r?\n\r?\n/.exec(raw);
          if (headersEnd) {
            rawText = extractSidecarBodyText(raw.slice(headersEnd.index + headersEnd[0].length), null);
          }
        } catch (rawErr) {
          console.warn(`[metadataSidecarSync] Raw message fallback failed for UID ${msg.uid}:`, rawErr);
        }
      }
      if (!rawText) {
        console.warn(`[metadataSidecarSync] Skipping empty metadata message UID ${msg.uid}`);
        continue;
      }

      try {
        appliedCount += await applyMetadataMessageText(accountId, rawText, `imap-${msg.uid}`, msg.uid);
      } catch (e) {
        console.warn(`[metadataSidecarSync] Failed to parse sidecar message UID ${msg.uid}:`, e);
        throw e;
      }
    }
  }

  // Update sync state
  const maxUid = Math.max(...newUids, lastUid);
  await upsertFolderSyncState({
    account_id: accountId,
    folder_path: folderPath,
    uidvalidity: status.uidvalidity,
    last_uid: maxUid,
    modseq: status.highest_modseq,
    last_sync_at: Date.now(),
  });

  return appliedCount;
}

/**
 * Check if there is pending metadata in the sidecar folder on the IMAP server
 * that has not been downloaded yet.
 */
export async function hasPendingMetadata(
  accountId: string,
  config: ImapConfig,
  daysBack?: number,
): Promise<boolean> {
  const folders = await imapListFolders(config);
  const sidecar = folders.find((f) => isSidecarFolder(f.path) || isSidecarFolder(f.name));
  if (!sidecar) {
    return false;
  }

  const folderPath = sidecar.raw_path || sidecar.path;
  const syncState = await getFolderSyncState(accountId, folderPath);
  const syncDays = daysBack ?? await getMailboxSyncPeriod(accountId);
  const sinceDate = computeSinceDate(syncDays);
  const searchResult = await imapSearchFolder(config, folderPath, sinceDate);
  const lastUid = syncState && (syncState.uidvalidity == null || syncState.uidvalidity === searchResult.folder_status.uidvalidity)
    ? syncState.last_uid
    : 0;
  return searchResult.uids.some((uid) => uid > lastUid);
}

/**
 * Ensure any pending metadata on the server has been downloaded.
 */
export async function ensureMetadataDownloaded(
  accountId: string,
  config: ImapConfig,
): Promise<number> {
  return syncSidecarMetadata(accountId, config);
}

/**
 * Make sure there isn't metadata for that email/conversation yet to be downloaded
 * before adding or assuming an empty metadata item.
 * If there are pending metadata messages in the sidecar folder, downloads and applies them.
 */
export async function ensureMetadataDownloadedForEmail(
  accountId: string,
  config: ImapConfig,
  _conversationId?: string,
): Promise<number> {
  return syncSidecarMetadata(accountId, config);
}

/**
 * Helper to ensure metadata is downloaded for an account, automatically building
 * config if it is an IMAP account.
 */
export async function ensureMetadataDownloadedForAccount(
  accountId: string,
  config?: ImapConfig,
  conversationId?: string,
): Promise<void> {
  let imapConfig = config;
  if (!imapConfig) {
    const account = await getAccount(accountId);
    if (account && account.provider === "imap") {
      imapConfig = buildImapConfig(account);
    }
  }
  if (imapConfig) {
    await ensureMetadataDownloadedForEmail(accountId, imapConfig, conversationId);
  }
}

/**
 * Sync conversation labels to the remote IMAP metadata sidecar.
 * Updates labels based on conversation labels without changing IMAP folders.
 */
export async function syncConversationLabelsToRemote(
  accountId: string,
  threadId: string,
  labels?: string[],
  config?: ImapConfig,
): Promise<void> {
  const currentLabels = labels ?? (await getThreadLabelIds(accountId, threadId));
  await setConversationMetadataLabels(accountId, threadId, currentLabels);

  try {
    let imapConfig = config;
    let email = "";
    const account = await getAccount(accountId);
    if (account && account.provider === "imap") {
      imapConfig = imapConfig ?? buildImapConfig(account);
      email = account.email;
    }
    if (imapConfig && email) {
      const crdtRecord = await getThreadCrdtDoc(accountId, threadId, "personal");
      await pushSidecarMetadata(imapConfig, email, {
        conversationId: threadId,
        type: "personal",
        updatedAt: Date.now(),
        personalLabels: currentLabels,
        crdtDocBase64: crdtRecord?.doc_base64,
      });
    }
  } catch (err) {
    console.warn(`[metadataSidecarSync] Failed to push conversation labels for ${threadId}:`, err);
  }
}

/**
 * Sync conversation labels for multiple threads to the remote IMAP metadata sidecar.
 * If there is a large outgoing diff (e.g. during a first sync or bulk change),
 * prompts the user with a popover summary before syncing to the server.
 * Syncing from server to app is always ok and unaffected.
 */
export async function syncBatchConversationLabelsToRemote(
  accountId: string,
  updates: { threadId: string; labels: string[]; subject?: string }[],
  options?: { isFirstSync?: boolean; config?: ImapConfig },
): Promise<{ synced: number; confirmed: boolean }> {
  if (updates.length === 0) {
    return { synced: 0, confirmed: true };
  }

  // Update local metadata for all threads (local DB / CRDT doc)
  for (const update of updates) {
    await setConversationMetadataLabels(accountId, update.threadId, update.labels);
  }

  const diffItems: OutgoingDiffItem[] = updates.map((u) => ({
    id: u.threadId,
    type: "label",
    summary: `Set conversation labels: [${u.labels.join(", ")}]`,
    threadId: u.threadId,
    subject: u.subject,
    labels: u.labels,
  }));

  const request = buildOutgoingSyncRequest({
    accountId,
    isFirstSync: options?.isFirstSync,
    items: diffItems,
    title: options?.isFirstSync
      ? `Confirm First Sync to Server (${updates.length} Conversations)`
      : `Confirm Outgoing Label Sync (${updates.length} Conversations)`,
    description: options?.isFirstSync
      ? `Initial sync has imported ${updates.length} conversations. Please confirm before syncing conversation labels and metadata from the app to the mail server. Syncing from server to app is unaffected.`
      : `SuperMail is ready to upload conversation labels for ${updates.length} conversations to the mail server. Syncing from server to app is unaffected.`,
  });

  const allowed = await checkOutgoingSyncAllowed(request);
  if (!allowed) {
    console.log(`[metadataSidecarSync] Outgoing sync for ${updates.length} conversations cancelled by user`);
    return { synced: 0, confirmed: false };
  }

  let imapConfig = options?.config;
  let email = "";
  const account = await getAccount(accountId);
  if (account && account.provider === "imap") {
    imapConfig = imapConfig ?? buildImapConfig(account);
    email = account.email;
  }

  if (!imapConfig || !email) {
    return { synced: 0, confirmed: true };
  }

  let folder: string;
  try {
    folder = await ensureSidecarFolder(imapConfig);
  } catch (err) {
    console.warn("[metadataSidecarSync] Failed to open the metadata folder for a label batch:", err);
    return { synced: 0, confirmed: true };
  }

  let count = 0;
  for (const update of updates) {
    try {
      const crdtRecord = await getThreadCrdtDoc(accountId, update.threadId, "personal");
      await pushSidecarMetadata(imapConfig, email, {
        conversationId: update.threadId,
        type: "personal",
        updatedAt: Date.now(),
        personalLabels: update.labels,
        crdtDocBase64: crdtRecord?.doc_base64,
      }, folder);
      count++;
    } catch (err) {
      console.warn(`[metadataSidecarSync] Failed to push labels for ${update.threadId}:`, err);
    }
  }

  return { synced: count, confirmed: true };
}
