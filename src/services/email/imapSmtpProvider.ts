import type { EmailProvider, EmailFolder, SyncResult } from "./types";
import type { ParsedMessage } from "../gmail/messageParser";
import { buildImapConfig, buildSmtpConfig } from "../imap/imapConfigBuilder";
import { imapInitialSync, imapDeltaSync, imapMessageToParsedMessage } from "../imap/imapSync";
import { mapFolderToLabel, getSyncableFolders } from "../imap/folderMapper";
import {
  imapListFolders,
  imapSetFlags,
  imapDeleteMessages,
  imapFetchMessageBody,
  imapFetchAttachment,
  imapFetchRawMessage,
  imapTestConnection,
  imapAppendMessage,
  smtpSendEmail,
  smtpTestConnection,
  type ImapConfig,
  type SmtpConfig,
} from "../imap/electronCommands";
import { getAccount, type DbAccount } from "../db/accounts";
import { findSpecialFolder } from "../imap/messageHelper";
import { ensureFreshToken } from "../oauth/oauthTokenManager";
import { getMessageIdsForThreads, upsertMessage } from "../db/messages";
import { upsertThread, setThreadLabels, getThreadLabelIds } from "../db/threads";
import { markEmailFiltered } from "../filters/filterEngine";
import { syncConversationLabelsToRemote } from "../imap/metadataSidecarSync";
import { getDb, withTransaction } from "../db/connection";

/**
 * Decode base64url (Gmail/RFC 4648 URL-safe, no padding) to a UTF-8 string.
 */
function base64UrlDecode(input: string): string {
  // Convert base64url to standard base64
  let base64 = input.replace(/-/g, "+").replace(/_/g, "/");
  // Add padding if needed
  while (base64.length % 4 !== 0) {
    base64 += "=";
  }
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/**
 * Parse basic RFC 2822 headers from a raw email string.
 * Returns a map of header name (lowercase) → header value.
 */
function parseBasicHeaders(raw: string): Map<string, string> {
  const headers = new Map<string, string>();
  // Headers end at the first blank line
  const headerEnd = raw.indexOf("\r\n\r\n");
  const headerSection = headerEnd !== -1 ? raw.slice(0, headerEnd) : raw;

  // Unfold continuation lines (lines starting with space/tab are continuations)
  const unfolded = headerSection.replace(/\r\n([ \t])/g, " ");

  for (const line of unfolded.split("\r\n")) {
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) continue;
    const name = line.slice(0, colonIdx).trim().toLowerCase();
    const value = line.slice(colonIdx + 1).trim();
    headers.set(name, value);
  }

  return headers;
}

/**
 * Extract a plain-text snippet from a raw RFC 2822 email body.
 */
function extractSnippet(raw: string, maxLen = 200): string {
  const bodyStart = raw.indexOf("\r\n\r\n");
  if (bodyStart === -1) return "";

  let body = raw.slice(bodyStart + 4);

  // For multipart messages, try to find the text/plain part
  const contentType = parseBasicHeaders(raw).get("content-type") ?? "";
  const boundaryMatch = contentType.match(/boundary="?([^";\s]+)"?/);
  if (boundaryMatch) {
    const boundary = boundaryMatch[1]!;
    const parts = body.split(`--${boundary}`);
    for (const part of parts) {
      if (part.toLowerCase().includes("content-type: text/plain")) {
        const partBodyStart = part.indexOf("\r\n\r\n");
        if (partBodyStart !== -1) {
          body = part.slice(partBodyStart + 4);
          break;
        }
      }
    }
  }

  // Strip HTML tags if present, trim, and truncate
  return body
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function decodeMimeTransfer(content: string, encoding: string): string {
  const enc = encoding.trim().toLowerCase();
  if (enc === "base64") {
    try {
      const cleaned = content.replace(/\s+/g, "");
      const binary = atob(cleaned);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return new TextDecoder("utf-8").decode(bytes);
    } catch {
      return content;
    }
  }
  if (enc === "quoted-printable") {
    return content
      .replace(/=\r?\n/g, "")
      .replace(/=([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }
  return content;
}

/**
 * Extract clean text/html and text/plain bodies from a raw RFC 2822 message
 * (recursively traversing multipart/mixed and multipart/alternative parts).
 */
function extractMimeBodies(
  raw: string,
  topContentType: string,
): { bodyHtml: string | null; bodyText: string | null } {
  const sepIdx = raw.indexOf("\r\n\r\n");
  if (sepIdx === -1) return { bodyHtml: null, bodyText: null };

  const body = raw.slice(sepIdx + 4);
  const ctLower = topContentType.toLowerCase();
  const boundaryMatch = topContentType.match(/boundary="?([^";\s]+)"?/i);

  if (boundaryMatch && ctLower.includes("multipart/")) {
    const boundary = boundaryMatch[1]!;
    const parts = body.split(`--${boundary}`);
    let bodyHtml: string | null = null;
    let bodyText: string | null = null;

    for (const part of parts) {
      const trimmed = part.trim();
      if (!trimmed || trimmed === "--" || trimmed.startsWith("--")) continue;
      const partNormalized = part.replace(/^\r?\n/, "");
      const partHeaders = parseBasicHeaders(partNormalized);
      const partCt = partHeaders.get("content-type") ?? "text/plain";
      const partDisp = (partHeaders.get("content-disposition") ?? "").toLowerCase();
      if (partDisp.includes("attachment")) continue;

      if (partCt.toLowerCase().includes("multipart/")) {
        const nested = extractMimeBodies(partNormalized, partCt);
        if (!bodyHtml && nested.bodyHtml) bodyHtml = nested.bodyHtml;
        if (!bodyText && nested.bodyText) bodyText = nested.bodyText;
        continue;
      }

      const partBodyIdx = partNormalized.indexOf("\r\n\r\n");
      if (partBodyIdx === -1) continue;
      const rawPartBody = partNormalized.slice(partBodyIdx + 4).replace(/\r?\n$/, "");
      const decoded = decodeMimeTransfer(
        rawPartBody,
        partHeaders.get("content-transfer-encoding") ?? "",
      );

      if (partCt.toLowerCase().includes("text/html") && !bodyHtml) {
        bodyHtml = decoded;
      } else if (partCt.toLowerCase().includes("text/plain") && !bodyText) {
        bodyText = decoded;
      }
    }

    return { bodyHtml, bodyText };
  }

  const headers = parseBasicHeaders(raw);
  const decoded = decodeMimeTransfer(body, headers.get("content-transfer-encoding") ?? "");
  if (ctLower.includes("text/html")) {
    return { bodyHtml: decoded, bodyText: null };
  }
  return { bodyHtml: null, bodyText: decoded };
}

/**
 * EmailProvider adapter for IMAP/SMTP accounts.
 * Delegates to Electron IMAP/SMTP commands via the imapSync engine.
 */
export class ImapSmtpProvider implements EmailProvider {
  readonly accountId: string;
  readonly type = "imap" as const;

  private _imapConfig: ImapConfig | null = null;
  private _smtpConfig: SmtpConfig | null = null;

  constructor(accountId: string) {
    this.accountId = accountId;
  }

  private async getAccount(): Promise<DbAccount> {
    const account = await getAccount(this.accountId);
    if (!account) {
      throw new Error(`Account ${this.accountId} not found`);
    }
    return account;
  }

  private async getImapConfig(): Promise<ImapConfig> {
    const account = await this.getAccount();
    if (account.auth_method === "oauth2") {
      // OAuth accounts need a fresh token every time
      const token = await ensureFreshToken(account);
      return buildImapConfig(account, token);
    }
    if (!this._imapConfig) {
      this._imapConfig = buildImapConfig(account);
    }
    return this._imapConfig;
  }

  private async getSmtpConfig(): Promise<SmtpConfig> {
    const account = await this.getAccount();
    if (account.auth_method === "oauth2") {
      const token = await ensureFreshToken(account);
      return buildSmtpConfig(account, token);
    }
    if (!this._smtpConfig) {
      this._smtpConfig = buildSmtpConfig(account);
    }
    return this._smtpConfig;
  }

  /**
   * Invalidate cached configs (e.g., after password change).
   */
  clearConfigCache(): void {
    this._imapConfig = null;
    this._smtpConfig = null;
  }

  // ---- Folder/Label operations ----

  async listFolders(): Promise<EmailFolder[]> {
    const config = await this.getImapConfig();
    const imapFolders = await imapListFolders(config);
    const syncable = getSyncableFolders(imapFolders);

    return syncable.map((f) => {
      const mapping = mapFolderToLabel(f);
      return {
        id: mapping.labelId,
        name: mapping.labelName,
        path: f.path,
        type: mapping.type as "system" | "user",
        specialUse: f.special_use,
        delimiter: f.delimiter,
        messageCount: f.exists,
        unreadCount: f.unseen,
      };
    });
  }

  async createFolder(
    _name: string,
    _parentPath?: string,
  ): Promise<EmailFolder> {
    throw new Error(
      "Creating folders is not supported for IMAP accounts via the current command set. " +
        "Please create the folder directly on the mail server.",
    );
  }

  async deleteFolder(_path: string): Promise<void> {
    throw new Error(
      "Deleting folders is not supported for IMAP accounts via the current command set. " +
        "Please delete the folder directly on the mail server.",
    );
  }

  async renameFolder(_path: string, _newName: string): Promise<void> {
    throw new Error(
      "Renaming folders is not supported for IMAP accounts via the current command set. " +
        "Please rename the folder directly on the mail server.",
    );
  }

  // ---- Sync operations ----

  async initialSync(
    daysBack: number,
    onProgress?: (phase: string, current: number, total: number) => void,
  ): Promise<SyncResult> {
    return imapInitialSync(this.accountId, daysBack, onProgress ? (p) => {
      onProgress(p.phase, p.current, p.total);
    } : undefined);
  }

  async deltaSync(_syncToken: string): Promise<SyncResult> {
    return imapDeltaSync(this.accountId);
  }

  // ---- Message operations ----

  async fetchMessage(messageId: string): Promise<ParsedMessage> {
    const { folder, uid } = this.parseImapMessageId(messageId);

    if (uid === null || !folder) {
      throw new Error(`Invalid IMAP message ID format: ${messageId}`);
    }

    const config = await this.getImapConfig();
    const imapMsg = await imapFetchMessageBody(config, folder, uid);

    const { parsed } = imapMessageToParsedMessage(
      imapMsg,
      this.accountId,
      folder,
    );
    parsed.id = messageId;

    return parsed;
  }

  async fetchAttachment(
    messageId: string,
    attachmentId: string,
  ): Promise<{ data: string; size: number }> {
    const { folder, uid } = this.parseImapMessageId(messageId);

    if (uid === null || !folder) {
      throw new Error(`Invalid IMAP message ID format: ${messageId}`);
    }

    const config = await this.getImapConfig();
    const data = await imapFetchAttachment(config, folder, uid, attachmentId);
    return { data, size: data.length };
  }

  async fetchRawMessage(messageId: string): Promise<string> {
    const { folder, uid } = this.parseImapMessageId(messageId);

    if (uid === null || !folder) {
      throw new Error(`Invalid IMAP message ID format: ${messageId}`);
    }

    const config = await this.getImapConfig();
    return imapFetchRawMessage(config, folder, uid);
  }

  // ---- Actions ----

  private async resolveThreadId(threadId: string, messageIds?: string[]): Promise<string> {
    if (threadId) return threadId;
    if (!messageIds || messageIds.length === 0) return "";
    try {
      const db = await getDb();
      const rows = await db.select<{ thread_id: string }[]>(
        "SELECT thread_id FROM messages WHERE account_id = $1 AND id = $2 LIMIT 1",
        [this.accountId, messageIds[0]],
      );
      return rows[0]?.thread_id ?? "";
    } catch {
      return "";
    }
  }

  async archive(
    threadId: string,
    messageIds: string[],
  ): Promise<void> {
    // When syncing mail in the other direction, update the labels based on conversation labels.
    // Do not change the IMAP folder.
    const effectiveThreadId = await this.resolveThreadId(threadId, messageIds);
    if (!effectiveThreadId) return;
    const existingLabels = await getThreadLabelIds(this.accountId, effectiveThreadId);
    const updatedLabels = existingLabels.filter(
      (l) => l !== "INBOX" && l !== "SNOOZED" && l !== "TRASH" && l !== "SPAM",
    );
    if (!updatedLabels.includes("archive")) {
      updatedLabels.push("archive");
    }
    await setThreadLabels(this.accountId, effectiveThreadId, updatedLabels);
    await syncConversationLabelsToRemote(this.accountId, effectiveThreadId, updatedLabels);
  }

  async trash(
    threadId: string,
    messageIds: string[],
  ): Promise<void> {
    // When syncing mail in the other direction, update the labels based on conversation labels.
    // Do not change the IMAP folder.
    const effectiveThreadId = await this.resolveThreadId(threadId, messageIds);
    if (!effectiveThreadId) return;
    const existingLabels = await getThreadLabelIds(this.accountId, effectiveThreadId);
    const updatedLabels = existingLabels.filter(
      (l) => l !== "INBOX" && l !== "SNOOZED" && l !== "SPAM",
    );
    if (!updatedLabels.includes("TRASH")) {
      updatedLabels.push("TRASH");
    }
    await setThreadLabels(this.accountId, effectiveThreadId, updatedLabels);
    await syncConversationLabelsToRemote(this.accountId, effectiveThreadId, updatedLabels);
  }

  async permanentDelete(
    threadId: string,
    messageIds: string[],
  ): Promise<void> {
    const ids = messageIds.length > 0
      ? messageIds
      : (await getMessageIdsForThreads(this.accountId, [threadId])).get(threadId) ?? [];
    const config = await this.getImapConfig();
    const grouped = this.groupByFolder(ids);

    for (const [folder, uids] of grouped) {
      await imapDeleteMessages(config, folder, uids);
    }
  }

  async markRead(
    threadId: string,
    messageIds: string[],
    read: boolean,
  ): Promise<void> {
    const ids = messageIds.length > 0
      ? messageIds
      : (await getMessageIdsForThreads(this.accountId, [threadId])).get(threadId) ?? [];
    const config = await this.getImapConfig();
    const grouped = this.groupByFolder(ids);

    for (const [folder, uids] of grouped) {
      await imapSetFlags(config, folder, uids, ["Seen"], read);
    }
  }

  async star(
    threadId: string,
    messageIds: string[],
    starred: boolean,
  ): Promise<void> {
    const ids = messageIds.length > 0
      ? messageIds
      : (await getMessageIdsForThreads(this.accountId, [threadId])).get(threadId) ?? [];
    const config = await this.getImapConfig();
    const grouped = this.groupByFolder(ids);

    for (const [folder, uids] of grouped) {
      await imapSetFlags(config, folder, uids, ["Flagged"], starred);
    }
  }

  async spam(
    threadId: string,
    messageIds: string[],
    isSpam: boolean,
  ): Promise<void> {
    // When syncing mail in the other direction, update the labels based on conversation labels.
    // Do not change the IMAP folder.
    const effectiveThreadId = await this.resolveThreadId(threadId, messageIds);
    if (!effectiveThreadId) return;
    const existingLabels = await getThreadLabelIds(this.accountId, effectiveThreadId);
    let updatedLabels: string[];
    if (isSpam) {
      updatedLabels = existingLabels.filter(
        (l) => l !== "INBOX" && l !== "SNOOZED" && l !== "TRASH",
      );
      if (!updatedLabels.includes("SPAM")) {
        updatedLabels.push("SPAM");
      }
    } else {
      updatedLabels = existingLabels.filter((l) => l !== "SPAM" && l !== "TRASH");
      if (!updatedLabels.includes("INBOX")) {
        updatedLabels.push("INBOX");
      }
    }
    await setThreadLabels(this.accountId, effectiveThreadId, updatedLabels);
    await syncConversationLabelsToRemote(this.accountId, effectiveThreadId, updatedLabels);
  }

  async moveToFolder(
    threadId: string,
    messageIds: string[],
    folderPath: string,
  ): Promise<void> {
    // When syncing mail in the other direction, update the labels based on conversation labels.
    // Do not change the IMAP folder.
    const effectiveThreadId = await this.resolveThreadId(threadId, messageIds);
    if (!effectiveThreadId) return;
    let targetLabel: string;
    if (folderPath.startsWith("label:")) {
      // User metadata labels (`label:<name>`) are already canonical label IDs;
      // do not pass them through mapFolderToLabel (which would create `folder-label:<name>`).
      targetLabel = folderPath;
    } else {
      const normalizedPath = folderPath.startsWith("folder-")
        ? folderPath.slice("folder-".length)
        : folderPath;
      const mapping = mapFolderToLabel({
        path: normalizedPath,
        name: normalizedPath.split("/").pop() ?? normalizedPath,
        delimiter: "/",
        special_use: null,
        raw_path: normalizedPath,
        exists: 0,
        unseen: 0,
      });
      targetLabel = mapping.labelId;
    }
    const existingLabels = await getThreadLabelIds(this.accountId, effectiveThreadId);
    let updatedLabels = existingLabels;
    if (targetLabel === "INBOX") {
      updatedLabels = updatedLabels.filter(
        (l) => l !== "TRASH" && l !== "SPAM" && l !== "archive" && l !== "SNOOZED" && !l.startsWith("folder-"),
      );
    } else {
      updatedLabels = updatedLabels.filter(
        (l) =>
          l !== "INBOX" &&
          l !== "TRASH" &&
          l !== "SPAM" &&
          l !== "archive" &&
          l !== "SNOOZED" &&
          !(l !== targetLabel && l.startsWith("folder-")),
      );
    }
    if (!updatedLabels.includes(targetLabel)) {
      updatedLabels = [...updatedLabels, targetLabel];
    }
    await setThreadLabels(this.accountId, effectiveThreadId, updatedLabels);
    await syncConversationLabelsToRemote(this.accountId, effectiveThreadId, updatedLabels);
  }

  async addLabel(
    threadId: string,
    labelId: string,
  ): Promise<void> {
    // When syncing mail in the other direction, update the labels based on conversation labels.
    // Do not change the IMAP folder.
    const existingLabels = await getThreadLabelIds(this.accountId, threadId);
    const updatedLabels = existingLabels.includes(labelId)
      ? existingLabels
      : [...existingLabels, labelId];
    await setThreadLabels(this.accountId, threadId, updatedLabels);
    await syncConversationLabelsToRemote(this.accountId, threadId, updatedLabels);
  }

  async removeLabel(
    threadId: string,
    labelId: string,
  ): Promise<void> {
    // When syncing mail in the other direction, update the labels based on conversation labels.
    // Do not change the IMAP folder.
    const existingLabels = await getThreadLabelIds(this.accountId, threadId);
    const updatedLabels = existingLabels.filter((l) => l !== labelId);
    await setThreadLabels(this.accountId, threadId, updatedLabels);
    await syncConversationLabelsToRemote(this.accountId, threadId, updatedLabels);
  }

  // ---- Send/Draft operations ----

  async sendMessage(
    rawBase64Url: string,
    _threadId?: string,
  ): Promise<{ id: string }> {
    const smtpConfig = await this.getSmtpConfig();
    const result = await smtpSendEmail(smtpConfig, rawBase64Url);
    if (!result.success) {
      throw new Error(`SMTP send failed: ${result.message}`);
    }

    const messageId = `imap-sent-${Date.now()}-${Math.random().toString(36).slice(2)}`;

    // Save sent message to local DB so it appears in Sent folder immediately
    try {
      await this.saveSentMessageLocally(rawBase64Url, messageId, _threadId);
    } catch (err) {
      console.warn("[IMAP] Failed to save sent message to local DB:", err);
    }

    // Copy sent message to Sent folder on IMAP server
    try {
      const imapConfig = await this.getImapConfig();
      const sentFolder =
        (await findSpecialFolder(this.accountId, "\\Sent")) ?? "Sent";
      await imapAppendMessage(imapConfig, sentFolder, rawBase64Url, "(\\Seen)");
    } catch (err) {
      // Non-fatal: message was sent successfully, just not copied to server Sent folder
      console.error(
        "[IMAP] Failed to copy sent message to Sent folder on server:",
        err,
      );
    }

    return { id: messageId };
  }

  /**
   * Save a sent message to the local SQLite DB with the SENT label.
   * This ensures the message appears in the Sent folder view immediately
   * without waiting for the next IMAP delta sync.
   */
  private async saveSentMessageLocally(
    rawBase64Url: string,
    messageId: string,
    threadId?: string,
  ): Promise<void> {
    const raw = base64UrlDecode(rawBase64Url);
    const headers = parseBasicHeaders(raw);
    const snippet = extractSnippet(raw);

    const from = headers.get("from") ?? "";
    const to = headers.get("to") ?? "";
    const cc = headers.get("cc") ?? null;
    const subject = headers.get("subject") ?? null;
    const messageIdHeader = headers.get("message-id") ?? null;
    const inReplyTo = headers.get("in-reply-to") ?? null;
    const references = headers.get("references") ?? null;
    const now = Date.now();

    // For replies, add the SENT label to the existing thread.
    // For new compositions, create a new thread.
    const effectiveThreadId = threadId ?? messageId;

    // Extract sender name from "Name <email>" format
    const fromNameMatch = from.match(/^([^<]*)<[^>]+>/);
    const fromName = fromNameMatch ? fromNameMatch[1]!.trim() : null;
    const fromAddress = from.replace(/.*<([^>]+)>.*/, "$1").trim();

    // Parse body for HTML and plain text (handling multipart/alternative & multipart/mixed)
    const { bodyHtml, bodyText } = extractMimeBodies(raw, headers.get("content-type") ?? "");

    let labelsToSyncRemote: string[] | null = null;
    await withTransaction(async () => {
      if (threadId) {
        // Reply: add SENT label to existing thread.
        // Never push the transient folder-derived DRAFT label into the remote CRDT sidecar,
        // or a subsequent delta sync will resurrect DRAFT after the sent draft is deleted.
        const existingLabels = await getThreadLabelIds(this.accountId, threadId);
        const updated = existingLabels.includes("SENT")
          ? existingLabels
          : [...existingLabels, "SENT"];
        if (!existingLabels.includes("SENT")) {
          await setThreadLabels(this.accountId, threadId, updated);
        }
        const withoutDraft = updated.filter((label) => label !== "DRAFT");
        if (!existingLabels.includes("SENT") || existingLabels.includes("DRAFT")) {
          labelsToSyncRemote = withoutDraft;
        }
      } else {
        // New thread: create thread + message atomically so no empty thread is ever visible
        await upsertThread({
          id: effectiveThreadId,
          accountId: this.accountId,
          subject,
          snippet,
          lastMessageAt: now,
          messageCount: 1,
          isRead: true,
          isStarred: false,
          isImportant: false,
          hasAttachments: false,
          isFiltered: true,
        });
        await setThreadLabels(this.accountId, effectiveThreadId, ["SENT"]);
        labelsToSyncRemote = ["SENT"];
      }

      await upsertMessage({
        id: messageId,
        accountId: this.accountId,
        threadId: effectiveThreadId,
        fromAddress,
        fromName,
        toAddresses: to,
        ccAddresses: cc,
        bccAddresses: null, // BCC is intentionally omitted from stored messages
        replyTo: null,
        subject,
        snippet,
        date: now,
        isRead: true,
        isStarred: false,
        bodyHtml: bodyHtml ? bodyHtml.slice(0, 50000) : null, // Limit stored body size
        bodyText: (bodyText ?? snippet).slice(0, 50000),
        rawSize: raw.length,
        internalDate: now,
        messageIdHeader,
        referencesHeader: references,
        inReplyToHeader: inReplyTo,
      });
    });

    if (labelsToSyncRemote) {
      await syncConversationLabelsToRemote(this.accountId, effectiveThreadId, labelsToSyncRemote).catch(() => {});
    }
    if (!threadId) {
      await markEmailFiltered(this.accountId, effectiveThreadId, true).catch(() => {});
    }
  }

  async createDraft(
    rawBase64Url: string,
    _threadId?: string,
  ): Promise<{ draftId: string }> {
    const config = await this.getImapConfig();
    const draftsFolder =
      (await findSpecialFolder(this.accountId, "\\Drafts")) ?? "Drafts";

    const uid = await imapAppendMessage(config, draftsFolder, rawBase64Url, "(\\Draft)");

    const draftId = uid == null
      ? `imap-draft-${Date.now()}-${Math.random().toString(36).slice(2)}`
      : `imap-${this.accountId}-${draftsFolder}-${uid}`;
    return { draftId };
  }

  async updateDraft(
    draftId: string,
    rawBase64Url: string,
    _threadId?: string,
  ): Promise<{ draftId: string }> {
    // Delete the old draft first, then create a new one
    try {
      await this.deleteDraft(draftId);
    } catch {
      // Old draft may already be gone; continue with creating the new one
    }

    return this.createDraft(rawBase64Url, _threadId);
  }

  async deleteDraft(draftId: string): Promise<void> {
    // Try to parse draft ID to get folder + UID info
    // Draft IDs from IMAP are in message ID format: imap-{accountId}-{folder}-{uid}
    const { folder, uid } = this.parseImapMessageId(draftId);

    if (uid !== null && folder) {
      const config = await this.getImapConfig();
      await imapDeleteMessages(config, folder, [uid]);
    } else {
      // Generated draft IDs (imap-draft-...) can't be mapped back to a server UID
      console.warn(
        `Draft ${draftId} has a generated ID and cannot be deleted from server. ` +
          "It will be cleaned up on next sync.",
      );
    }
  }

  // ---- Connection ----

  async testConnection(): Promise<{ success: boolean; message: string }> {
    try {
      const imapConfig = await this.getImapConfig();
      const imapResult = await imapTestConnection(imapConfig);

      // Also test SMTP connectivity
      try {
        const smtpConfig = await this.getSmtpConfig();
        const smtpResult = await smtpTestConnection(smtpConfig);
        if (!smtpResult.success) {
          return {
            success: false,
            message: `IMAP OK, but SMTP failed: ${smtpResult.message}`,
          };
        }
      } catch (err) {
        return {
          success: false,
          message: `IMAP OK, but SMTP failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }

      return { success: true, message: `Connected: ${imapResult}` };
    } catch (err) {
      return {
        success: false,
        message: `IMAP connection failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async getProfile(): Promise<{ email: string; name?: string }> {
    const account = await this.getAccount();
    return {
      email: account.email,
      name: account.display_name ?? undefined,
    };
  }

  // ---- Helpers ----

  /**
   * Parse IMAP message IDs and group UIDs by folder.
   * Message ID format: imap-{accountId}-{folder}-{uid}
   * Since accountId can contain hyphens, we strip the known prefix
   * "imap-{this.accountId}-" and then parse the remaining "{folder}-{uid}".
   */
  private groupByFolder(messageIds: string[]): Map<string, number[]> {
    const grouped = new Map<string, number[]>();
    const prefix = `imap-${this.accountId}-`;

    for (const messageId of messageIds) {
      const { folder, uid } = this.parseImapMessageId(messageId, prefix);

      if (uid === null || !folder) {
        console.warn(`Skipping invalid IMAP message ID: ${messageId}`);
        continue;
      }

      const existing = grouped.get(folder);
      if (existing) {
        existing.push(uid);
      } else {
        grouped.set(folder, [uid]);
      }
    }

    return grouped;
  }

  /**
   * Parse an IMAP message ID into folder and uid.
   * Returns { folder, uid } or { folder: null, uid: null } if invalid.
   */
  private parseImapMessageId(
    messageId: string,
    prefix?: string,
  ): { folder: string | null; uid: number | null } {
    const p = prefix ?? `imap-${this.accountId}-`;

    if (!messageId.startsWith(p)) {
      return { folder: null, uid: null };
    }

    // After stripping prefix, remainder is "{folder}-{uid}"
    const remainder = messageId.slice(p.length);
    const lastDash = remainder.lastIndexOf("-");
    if (lastDash === -1) {
      return { folder: null, uid: null };
    }

    const folder = remainder.slice(0, lastDash);
    const uid = parseInt(remainder.slice(lastDash + 1), 10);

    if (!folder || isNaN(uid)) {
      return { folder: null, uid: null };
    }

    return { folder, uid };
  }
}
