import { GMAIL_PERMANENT_DELETE_UNAVAILABLE } from "./types";
import type { EmailProvider, EmailFolder, SyncResult } from "./types";
import { GmailApiError, type GmailClient } from "../gmail/client";
import { parseGmailMessage, type ParsedMessage } from "../gmail/messageParser";

/** Map Gmail system label IDs to IMAP special-use flags */
const GMAIL_SPECIAL_USE: Record<string, string | null> = {
  INBOX: null,
  SENT: "\\Sent",
  TRASH: "\\Trash",
  DRAFT: "\\Drafts",
  SPAM: "\\Junk",
  STARRED: null,
  IMPORTANT: null,
  CATEGORY_PERSONAL: null,
  CATEGORY_SOCIAL: null,
  CATEGORY_PROMOTIONS: null,
  CATEGORY_UPDATES: null,
  CATEGORY_FORUMS: null,
  UNREAD: null,
  CHAT: null,
};

/**
 * EmailProvider adapter that wraps the existing GmailClient.
 * All operations delegate directly to the GmailClient methods.
 */
export class GmailApiProvider implements EmailProvider {
  readonly accountId: string;
  readonly type = "gmail_api" as const;
  private client: GmailClient;

  constructor(accountId: string, client: GmailClient) {
    this.accountId = accountId;
    this.client = client;
  }

  async listFolders(): Promise<EmailFolder[]> {
    const resp = await this.client.listLabels();
    return resp.labels.map((label) => ({
      id: label.id,
      name: label.name,
      path: label.name,
      type: label.type === "system" ? "system" : "user",
      specialUse:
        label.type === "system"
          ? (GMAIL_SPECIAL_USE[label.id] ?? null)
          : null,
      delimiter: "/",
      messageCount: label.messagesTotal ?? 0,
      unreadCount: label.messagesUnread ?? 0,
    }));
  }

  async createFolder(name: string, _parentPath?: string): Promise<EmailFolder> {
    const fullName = _parentPath ? `${_parentPath}/${name}` : name;
    const label = await this.client.createLabel(fullName);
    return {
      id: label.id,
      name: label.name,
      path: label.name,
      type: "user",
      specialUse: null,
      delimiter: "/",
      messageCount: 0,
      unreadCount: 0,
    };
  }

  async deleteFolder(path: string): Promise<void> {
    // In Gmail, path is the label ID for deletion
    await this.client.deleteLabel(path);
  }

  async renameFolder(path: string, newName: string): Promise<void> {
    await this.client.updateLabel(path, { name: newName });
  }

  async initialSync(
    _daysBack: number,
    _onProgress?: (phase: string, current: number, total: number) => void,
  ): Promise<SyncResult> {
    // Initial sync is handled by the existing sync.ts module.
    // This is a thin wrapper that returns the interface-compatible result.
    // Full integration will wire this up to the existing initialSync function.
    const profile = await this.client.getProfile();
    return {
      messages: [],
      latestSyncToken: profile.historyId,
    };
  }

  async deltaSync(syncToken: string): Promise<SyncResult> {
    // Delta sync is handled by the existing sync.ts module.
    // This is a thin wrapper that returns the interface-compatible result.
    const allMessages: ParsedMessage[] = [];
    let pageToken: string | undefined;
    let latestHistoryId = syncToken;

    do {
      const resp = await this.client.getHistory(
        syncToken,
        ["messageAdded", "messageDeleted", "labelAdded", "labelRemoved"],
        pageToken,
      );
      latestHistoryId = resp.historyId;

      if (resp.history) {
        for (const item of resp.history) {
          if (item.messagesAdded) {
            for (const added of item.messagesAdded) {
              const full = await this.client.getMessage(added.message.id);
              allMessages.push(parseGmailMessage(full));
            }
          }
        }
      }

      pageToken = resp.nextPageToken;
    } while (pageToken);

    return {
      messages: allMessages,
      latestSyncToken: latestHistoryId,
    };
  }

  async fetchMessage(messageId: string): Promise<ParsedMessage> {
    const msg = await this.client.getMessage(messageId);
    return parseGmailMessage(msg);
  }

  async fetchAttachment(
    messageId: string,
    attachmentId: string,
  ): Promise<{ data: string; size: number }> {
    const resp = await this.client.getAttachment(messageId, attachmentId);
    return { data: resp.data, size: resp.size };
  }

  async fetchRawMessage(messageId: string): Promise<string> {
    // Gmail API with format=raw returns a { raw: string } field (base64url-encoded RFC822)
    const resp = await this.client.getMessage(messageId, "raw") as unknown as { raw: string };
    const normalized = resp.raw.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder("utf-8").decode(bytes);
  }

  async archive(threadId: string, _messageIds: string[]): Promise<void> {
    await this.client.modifyThread(threadId, undefined, ["INBOX", "TRASH", "SPAM"]);
  }

  async trash(threadId: string, _messageIds: string[]): Promise<void> {
    await this.client.modifyThread(threadId, ["TRASH"], ["INBOX", "SPAM"]);
  }

  async permanentDelete(_threadId: string, _messageIds: string[]): Promise<void> {
    throw new Error(GMAIL_PERMANENT_DELETE_UNAVAILABLE);
  }

  async markRead(
    threadId: string,
    _messageIds: string[],
    read: boolean,
  ): Promise<void> {
    await this.client.modifyThread(
      threadId,
      read ? undefined : ["UNREAD"],
      read ? ["UNREAD"] : undefined,
    );
  }

  async star(
    threadId: string,
    _messageIds: string[],
    starred: boolean,
  ): Promise<void> {
    await this.client.modifyThread(
      threadId,
      starred ? ["STARRED"] : undefined,
      starred ? undefined : ["STARRED"],
    );
  }

  async spam(
    threadId: string,
    _messageIds: string[],
    isSpam: boolean,
  ): Promise<void> {
    await this.client.modifyThread(
      threadId,
      isSpam ? ["SPAM"] : ["INBOX"],
      isSpam ? ["INBOX", "TRASH"] : ["SPAM", "TRASH"],
    );
  }

  private async resolveRemoteLabelId(labelIdOrName: string): Promise<string | null> {
    try {
      const resp = await this.client.listLabels();
      const target = labelIdOrName.trim().toLowerCase();
      const match = resp.labels.find((l) => l.name.toLowerCase() === target);
      return match && match.id !== labelIdOrName ? match.id : null;
    } catch {
      return null;
    }
  }

  private async modifySingleLabel(
    threadId: string,
    labelId: string,
    mode: "add" | "remove",
  ): Promise<void> {
    try {
      await this.client.modifyThread(
        threadId,
        mode === "add" ? [labelId] : undefined,
        mode === "remove" ? [labelId] : undefined,
      );
    } catch (err) {
      if (err instanceof GmailApiError && err.status === 400 && /Invalid label:/i.test(err.message)) {
        const resolvedId = await this.resolveRemoteLabelId(labelId);
        if (resolvedId) {
          await this.client.modifyThread(
            threadId,
            mode === "add" ? [resolvedId] : undefined,
            mode === "remove" ? [resolvedId] : undefined,
          );
          return;
        }
      }
      throw err;
    }
  }

  async moveToFolder(
    threadId: string,
    _messageIds: string[],
    folderPath: string,
  ): Promise<void> {
    await this.modifySingleLabel(threadId, folderPath, "add");
  }

  async addLabel(threadId: string, labelId: string): Promise<void> {
    await this.modifySingleLabel(threadId, labelId, "add");
  }

  async removeLabel(threadId: string, labelId: string): Promise<void> {
    await this.modifySingleLabel(threadId, labelId, "remove");
  }

  async sendMessage(
    rawBase64Url: string,
    threadId?: string,
  ): Promise<{ id: string }> {
    const resp = await this.client.sendMessage(rawBase64Url, threadId);
    return { id: resp.id };
  }

  async createDraft(
    rawBase64Url: string,
    threadId?: string,
  ): Promise<{ draftId: string }> {
    const resp = await this.client.createDraft(rawBase64Url, threadId);
    return { draftId: resp.id };
  }

  async updateDraft(
    draftId: string,
    rawBase64Url: string,
    threadId?: string,
  ): Promise<{ draftId: string }> {
    const resp = await this.client.updateDraft(
      draftId,
      rawBase64Url,
      threadId,
    );
    return { draftId: resp.id };
  }

  async deleteDraft(draftId: string): Promise<void> {
    await this.client.deleteDraft(draftId);
  }

  async testConnection(): Promise<{ success: boolean; message: string }> {
    try {
      const profile = await this.client.getProfile();
      return {
        success: true,
        message: `Connected as ${profile.emailAddress}`,
      };
    } catch (err) {
      return {
        success: false,
        message:
          err instanceof Error ? err.message : "Unknown connection error",
      };
    }
  }

  async getProfile(): Promise<{ email: string; name?: string }> {
    const profile = await this.client.getProfile();
    return { email: profile.emailAddress };
  }
}
