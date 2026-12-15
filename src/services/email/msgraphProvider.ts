import type { EmailFolder, EmailProvider, SyncResult } from "./types";
import { getAccount } from "../db/accounts";
import { getDb } from "../db/connection";
import { deleteLabel, upsertLabel } from "../db/labels";
import { getMessagesForThread, relinkMessageId } from "../db/messages";
import { getThreadLabelIds } from "../db/threads";
import { ensureFreshToken } from "../oauth/oauthTokenManager";
import {
  msgraphCreateDraftMime,
  msgraphCreateFolder,
  msgraphDeleteFolder,
  msgraphDeleteMessage,
  msgraphGetAttachment,
  msgraphGetMessage,
  msgraphGetProfile,
  msgraphGetRaw,
  msgraphListFolders,
  msgraphMoveMessage,
  msgraphRenameFolder,
  msgraphSendMime,
  msgraphSetCategories,
  msgraphUpdateFlags,
} from "../microsoft/graphCommands";
import {
  categoryNameFromLabelId,
  graphMessageToStored,
  graphMoveDestination,
  mapGraphFolder,
} from "../microsoft/graphModel";
import { graphFolderIdForLabel, syncGraphAccount } from "../microsoft/graphSync";

export class MsGraphProvider implements EmailProvider {
  readonly accountId: string;
  readonly type = "msgraph" as const;

  constructor(accountId: string) {
    this.accountId = accountId;
  }

  private async token(): Promise<string> {
    const account = await getAccount(this.accountId);
    if (!account) throw new Error("Account not found");
    return ensureFreshToken(account);
  }

  private async messageIds(
    threadId: string,
    messageIds: string[],
    onlyLabelIds?: string | string[],
  ): Promise<string[]> {
    const rows = await getMessagesForThread(this.accountId, threadId);
    const chosen = messageIds.length > 0
      ? rows.filter((row) => messageIds.includes(row.id))
      : rows;
    if (!onlyLabelIds) return chosen.map((row) => row.id);
    const labels = Array.isArray(onlyLabelIds) ? onlyLabelIds : [onlyLabelIds];
    const resolvedFolders = await Promise.all(
      labels.map((label) => graphFolderIdForLabel(this.accountId, label)),
    );
    const folderIds = new Set(resolvedFolders.filter((id): id is string => Boolean(id)));
    if (folderIds.size === 0) return chosen.map((row) => row.id);
    const inFolder = chosen.filter((row) => Boolean(row.imap_folder) && folderIds.has(row.imap_folder!));
    if (inFolder.length > 0) return inFolder.map((row) => row.id);
    // Do not yank messages that are already known to live in another folder (e.g. Sent or a custom folder)
    if (chosen.every((row) => Boolean(row.imap_folder))) return [];
    return chosen.map((row) => row.id);
  }

  private async messageIdsExcluding(
    threadId: string,
    messageIds: string[],
    excludedLabelIds: string[],
  ): Promise<string[]> {
    const rows = await getMessagesForThread(this.accountId, threadId);
    const chosen = messageIds.length > 0
      ? rows.filter((row) => messageIds.includes(row.id))
      : rows;
    const resolvedFolders = await Promise.all(
      excludedLabelIds.map((label) => graphFolderIdForLabel(this.accountId, label)),
    );
    const excludedFolders = new Set(resolvedFolders.filter((id): id is string => Boolean(id)));
    if (excludedFolders.size === 0) return chosen.map((row) => row.id);
    return chosen
      .filter((row) => !row.imap_folder || !excludedFolders.has(row.imap_folder))
      .map((row) => row.id);
  }

  private async moveAll(messageIds: string[], destination: string): Promise<void> {
    if (messageIds.length === 0) return;
    const token = await this.token();
    for (const messageId of messageIds) {
      const moved = await msgraphMoveMessage(token, messageId, destination);
      await relinkMessageId(
        this.accountId,
        messageId,
        moved.id,
        moved.parentFolderId ?? null,
      );
    }
  }

  private async setFlag(
    messageIds: string[],
    isRead: boolean | null,
    flagged: boolean | null,
  ): Promise<void> {
    if (messageIds.length === 0) return;
    const token = await this.token();
    const db = await getDb();
    for (const messageId of messageIds) {
      await msgraphUpdateFlags(token, messageId, isRead, flagged);
      if (isRead !== null) {
        await db.execute(
          "UPDATE messages SET is_read = $1 WHERE account_id = $2 AND id = $3",
          [isRead ? 1 : 0, this.accountId, messageId],
        );
      }
      if (flagged !== null) {
        await db.execute(
          "UPDATE messages SET is_starred = $1 WHERE account_id = $2 AND id = $3",
          [flagged ? 1 : 0, this.accountId, messageId],
        );
      }
    }
  }

  async listFolders(): Promise<EmailFolder[]> {
    const folders = await msgraphListFolders(await this.token());
    return folders.map((folder) => {
      const mapped = mapGraphFolder(folder);
      return {
        id: folder.id,
        name: mapped.name,
        path: folder.id,
        type: mapped.type,
        specialUse: mapped.specialUse,
        delimiter: "/",
        messageCount: folder.totalCount ?? 0,
        unreadCount: folder.unreadCount ?? 0,
      };
    });
  }

  async createFolder(name: string, _parentPath?: string): Promise<EmailFolder> {
    const created = await msgraphCreateFolder(await this.token(), name);
    await upsertLabel({
      id: created.id,
      accountId: this.accountId,
      name: created.displayName || name,
      type: "user",
      imapFolderPath: created.id,
    });
    return {
      id: created.id,
      name: created.displayName || name,
      path: created.id,
      type: "user",
      specialUse: null,
      delimiter: "/",
      messageCount: 0,
      unreadCount: 0,
    };
  }

  async deleteFolder(path: string): Promise<void> {
    await msgraphDeleteFolder(await this.token(), path);
    await deleteLabel(this.accountId, path);
  }

  async renameFolder(path: string, newName: string): Promise<void> {
    await msgraphRenameFolder(await this.token(), path, newName);
    await upsertLabel({
      id: path,
      accountId: this.accountId,
      name: newName,
      type: "user",
      imapFolderPath: path,
    });
  }

  async initialSync(
    daysBack: number,
    onProgress?: (phase: string, current: number, total: number) => void,
  ): Promise<SyncResult> {
    await syncGraphAccount(this.accountId, onProgress, daysBack);
    const account = await getAccount(this.accountId);
    return { messages: [], latestSyncToken: account?.history_id ?? undefined };
  }

  async deltaSync(syncToken: string): Promise<SyncResult> {
    await syncGraphAccount(this.accountId);
    const account = await getAccount(this.accountId);
    return {
      messages: [],
      latestSyncToken: account?.history_id ?? syncToken,
    };
  }

  async fetchMessage(messageId: string) {
    const stored = graphMessageToStored(
      await msgraphGetMessage(await this.token(), messageId),
    );
    return stored.parsed;
  }

  async fetchAttachment(messageId: string, attachmentId: string) {
    return msgraphGetAttachment(await this.token(), messageId, attachmentId);
  }

  async fetchRawMessage(messageId: string): Promise<string> {
    return msgraphGetRaw(await this.token(), messageId);
  }

  async archive(threadId: string, messageIds: string[]): Promise<void> {
    const ids = await this.messageIds(threadId, messageIds, ["INBOX", "TRASH", "SPAM"]);
    await this.moveAll(ids, "archive");
  }

  async trash(threadId: string, messageIds: string[]): Promise<void> {
    const ids = await this.messageIds(threadId, messageIds);
    await this.moveAll(ids, "deleteditems");
  }

  async permanentDelete(threadId: string, messageIds: string[]): Promise<void> {
    const ids = messageIds.length > 0
      ? messageIds
      : await this.messageIds(threadId, []);
    if (ids.length === 0) return;
    const token = await this.token();
    for (const id of ids) {
      await msgraphDeleteMessage(token, id);
    }
  }

  async markRead(threadId: string, messageIds: string[], read: boolean): Promise<void> {
    const ids = await this.messageIds(threadId, messageIds);
    await this.setFlag(ids, read, null);
  }

  async star(threadId: string, messageIds: string[], starred: boolean): Promise<void> {
    const ids = await this.messageIds(threadId, messageIds);
    await this.setFlag(ids, null, starred);
  }

  async spam(threadId: string, messageIds: string[], isSpam: boolean): Promise<void> {
    const ids = await this.messageIds(threadId, messageIds, isSpam ? undefined : "SPAM");
    await this.moveAll(ids, isSpam ? "junkemail" : "inbox");
  }

  async moveToFolder(threadId: string, messageIds: string[], folderPath: string): Promise<void> {
    const ids = await this.messageIds(threadId, messageIds);
    await this.moveAll(ids, graphMoveDestination(folderPath));
  }

  private async setCategories(threadId: string, categories: string[]): Promise<void> {
    const ids = await this.messageIds(threadId, []);
    if (ids.length === 0) return;
    const token = await this.token();
    for (const id of ids) {
      await msgraphSetCategories(token, id, categories);
    }
  }

  async addLabel(threadId: string, labelId: string): Promise<void> {
    const categoryName = categoryNameFromLabelId(labelId);
    if (categoryName) {
      const existing = await getThreadLabelIds(this.accountId, threadId);
      const categories = [...new Set([
        ...existing.map(categoryNameFromLabelId).filter((c): c is string => c !== null),
        categoryName,
      ])];
      await this.setCategories(threadId, categories);
      return;
    }
    if (labelId === "INBOX") {
      const ids = await this.messageIdsExcluding(threadId, [], ["SENT", "DRAFT"]);
      await this.moveAll(ids, "inbox");
      return;
    }
    if (labelId === "TRASH" || labelId === "SPAM" || labelId === "archive") {
      await this.moveToFolder(threadId, [], labelId);
      return;
    }
    if (
      labelId === "STARRED" ||
      labelId === "UNREAD" ||
      labelId === "SENT" ||
      labelId === "DRAFT" ||
      labelId === "IMPORTANT" ||
      labelId === "FOCUSED" ||
      labelId === "SNOOZED" ||
      labelId === "CHAT" ||
      labelId.startsWith("CATEGORY_")
    ) {
      return;
    }
    await this.moveToFolder(threadId, [], labelId);
  }

  async removeLabel(threadId: string, labelId: string): Promise<void> {
    const categoryName = categoryNameFromLabelId(labelId);
    if (categoryName) {
      const existing = await getThreadLabelIds(this.accountId, threadId);
      const categories = existing
        .map(categoryNameFromLabelId)
        .filter((c): c is string => c !== null && c !== categoryName);
      await this.setCategories(threadId, categories);
      return;
    }
    if (labelId === "INBOX") {
      const ids = await this.messageIds(threadId, [], "INBOX");
      await this.moveAll(ids, "archive");
      return;
    }
    if (labelId === "TRASH" || labelId === "SPAM") {
      const ids = await this.messageIds(threadId, [], labelId);
      await this.moveAll(ids, "archive");
    }
  }

  async sendMessage(rawBase64Url: string, _threadId?: string): Promise<{ id: string }> {
    return msgraphSendMime(await this.token(), rawBase64Url);
  }

  async createDraft(rawBase64Url: string, _threadId?: string): Promise<{ draftId: string }> {
    return msgraphCreateDraftMime(await this.token(), rawBase64Url);
  }

  async updateDraft(
    draftId: string,
    rawBase64Url: string,
    _threadId?: string,
  ): Promise<{ draftId: string }> {
    const token = await this.token();
    await msgraphDeleteMessage(token, draftId);
    return msgraphCreateDraftMime(token, rawBase64Url);
  }

  async deleteDraft(draftId: string): Promise<void> {
    await msgraphDeleteMessage(await this.token(), draftId);
  }

  async testConnection(): Promise<{ success: boolean; message: string }> {
    try {
      const profile = await this.getProfile();
      return { success: true, message: `Connected as ${profile.email}` };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { success: false, message };
    }
  }

  async getProfile(): Promise<{ email: string; name?: string }> {
    const profile = await msgraphGetProfile(await this.token());
    return { email: profile.email, name: profile.name ?? undefined };
  }
}
