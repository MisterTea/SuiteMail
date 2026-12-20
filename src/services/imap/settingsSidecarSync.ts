import {
  imapListFolders,
  imapCreateFolder,
  imapAppendMessage,
  imapSearchAllUids,
  imapFetchMessages,
  imapFetchAttachment,
  imapFetchRawMessage,
  imapDeleteMessages,
  imapGetFolderStatus,
  type ImapConfig,
  type ImapMessage,
} from "./electronCommands";
import {
  SETTINGS_SIDECAR_FOLDER,
  SETTINGS_GENERAL_FOLDER,
  SETTINGS_FILTERS_FOLDER,
  isSettingsFolder,
} from "./folderMapper";
import { extractSidecarBodyText } from "./sidecarBody";
import { upsertFolderSyncState } from "../db/folderSyncState";
import {
  setSetting,
  getAllSettings,
  addSettingChangeListener,
} from "../db/settings";
import {
  getFiltersForAccount,
  addFilterChangeListener,
  notifyFilterChange,
  withFilterWriteLock,
  type DbFilterRule,
  type FilterCriteria,
  type FilterActions,
} from "../db/filters";
import { getAccount, getAllAccounts, type DbAccount } from "../db/accounts";
import { buildImapConfig } from "./imapConfigBuilder";
import { ensureFreshToken } from "../oauth/oauthTokenManager";
import { getGmailClient } from "../gmail/tokenManager";
import type { GmailClient, GmailLabel } from "../gmail/client";
import { parseGmailMessage } from "../gmail/messageParser";
import {
  msgraphCreateDraftMime,
  msgraphCreateFolder,
  msgraphDeleteMessage,
  msgraphGetRaw,
  msgraphListFolderMessages,
  msgraphListFolders,
  msgraphMoveMessage,
} from "../microsoft/graphCommands";
import {
  ewsCreateDraftMime,
  ewsCreateFolder,
  ewsDeleteMessage,
  ewsGetRaw,
  ewsListFolderMessages,
  ewsListFolders,
  ewsMoveMessage,
} from "../microsoft/ewsCommands";
import type { GraphFolderDto } from "../microsoft/graphModel";
import { getDb, withTransaction } from "../db/connection";
import { isDeviceSetting, syncableSettings } from "./deviceSettings";
import { addMailRuleChangeListener, withMailRuleWriteLock } from "../db/mailRuleChanges";
import {
  addImageAllowlistChangeListener,
  getAllowlistForAccount,
  readImageAllowlistSyncState,
  saveSyncedImageAllowlist,
} from "../db/imageAllowlist";
import { normalizeEmail } from "@/utils/emailUtils";
import {
  readMailRuleEntry,
  readLocalMailRules,
  readMailRuleSyncState,
  hasQuickStepHistory,
  saveSyncedMailRules,
  isUnchangedMailRuleDefault,
  type MailRuleSnapshotEntry,
} from "../db/mailRuleSyncState";

export {
  SETTINGS_SIDECAR_FOLDER,
  SETTINGS_GENERAL_FOLDER,
  SETTINGS_FILTERS_FOLDER,
  isSettingsFolder,
};

export interface GeneralSettingsPayload {
  version: number;
  updatedAt: number;
  settings: Record<string, string>;
  // Per-key monotonic revisions so concurrent snapshots from multiple devices merge cleanly.
  revisions?: Record<string, number>;
}

export interface FilterRulePayload {
  id: string;
  name: string;
  isEnabled: boolean;
  criteria: FilterCriteria;
  actions: FilterActions;
  sortOrder?: number;
  createdAt?: number;
}

export interface FiltersSettingsPayload {
  version: number;
  updatedAt: number;
  filters: FilterRulePayload[];
  // Includes deleted rules so concurrent snapshots cannot bring them back.
  revisions?: Record<string, number>;
}

interface MailRulesPayload {
  version: number;
  updatedAt: number;
  rules: MailRuleSnapshotEntry[];
  revisions?: Record<string, number>;
}

interface ImageAllowlistPayload {
  version: number;
  updatedAt: number;
  senders: string[];
  revisions?: Record<string, number>;
}

type SettingsType = "general" | "filters" | "rules" | "image-allowlist";

interface SettingsMessage {
  id: string;
  subject: string | null;
  bodyText: string | null;
  bodyHtml: string | null;
  readRaw?: () => Promise<string>;
  readAttachment?: () => Promise<string | null>;
}

interface SettingsTransport {
  findFolder(matches: (name: string) => boolean): Promise<string | null>;
  ensureFolder(type: SettingsType): Promise<string>;
  fetchAllMessages(folderId: string): Promise<SettingsMessage[]>;
  fetchLatestMessage(folderId: string): Promise<{ latest: SettingsMessage; oldIds: string[] } | null>;
  replaceMessages(folderId: string, base64Url: string, replacedIds?: string[]): Promise<void>;
  deleteMessages(folderId: string, ids: string[]): Promise<void>;
  recordGeneralSynced?(accountId: string, folderId: string, latestId: string): Promise<void>;
}

function decodeBase64Url(input: string): string {
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function createImapSettingsTransport(config: ImapConfig): SettingsTransport {
  const toSettingsMessage = (folder: string, msg: ImapMessage): SettingsMessage => ({
    id: String(msg.uid),
    subject: msg.subject ?? null,
    bodyText: msg.body_text ?? null,
    bodyHtml: msg.body_html ?? null,
    readRaw: () => imapFetchRawMessage(config, folder, msg.uid),
    readAttachment: async () => {
      if (!msg.attachments || msg.attachments.length === 0) return null;
      const b64 = await imapFetchAttachment(config, folder, msg.uid, msg.attachments[0]!.part_id);
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      return new TextDecoder().decode(bytes);
    },
  });

  return {
    async findFolder(matches) {
      const folders = await imapListFolders(config);
      const folder = folders.find((f) => matches(f.path) || matches(f.name));
      return folder ? (folder.raw_path || folder.path) : null;
    },
    ensureFolder: (type) => ensureSettingsFolder(config, type),
    async fetchAllMessages(folder) {
      // Another device can replace the snapshot between SEARCH and FETCH.
      for (let attempt = 0; attempt < 2; attempt++) {
        const uids = (await imapSearchAllUids(config, folder)).sort((a, b) => a - b);
        if (uids.length === 0) return [];
        const result = await imapFetchMessages(config, folder, uids);
        const byUid = new Map(result.messages.map((message) => [message.uid, message]));
        if (uids.every((uid) => byUid.has(uid))) {
          return uids.map((uid) => toSettingsMessage(folder, byUid.get(uid)!));
        }
      }
      throw new Error("IMAP rules changed during download");
    },
    async fetchLatestMessage(folder) {
      const uids = await imapSearchAllUids(config, folder);
      if (uids.length === 0) return null;
      const latestUid = Math.max(...uids);
      const fetchResult = await imapFetchMessages(config, folder, [latestUid]);
      const msg = fetchResult.messages[0];
      if (!msg) throw new Error("IMAP general settings changed during download");
      return {
        latest: toSettingsMessage(folder, msg),
        oldIds: uids.filter((u) => u !== latestUid).map(String),
      };
    },
    async replaceMessages(folder, base64Url, replacedIds) {
      let existingUids: number[];
      if (replacedIds !== undefined) {
        existingUids = replacedIds.map(Number);
      } else {
        existingUids = [];
        try {
          existingUids = await imapSearchAllUids(config, folder);
        } catch (err) {
          console.warn(`[settingsSidecarSync] Error searching UIDs in ${folder}:`, err);
        }
      }
      await imapAppendMessage(config, folder, base64Url, "(\\Seen)");
      if (existingUids.length > 0) {
        try {
          await imapDeleteMessages(config, folder, existingUids);
        } catch (err) {
          console.warn(`[settingsSidecarSync] Error deleting replaced settings UIDs in ${folder}:`, err);
        }
      }
    },
    async deleteMessages(folder, ids) {
      if (ids.length === 0) return;
      await imapDeleteMessages(config, folder, ids.map(Number));
    },
    async recordGeneralSynced(accountId, folderPath, latestId) {
      const status = await imapGetFolderStatus(config, folderPath);
      await upsertFolderSyncState({
        account_id: accountId,
        folder_path: folderPath,
        uidvalidity: status.uidvalidity,
        last_uid: Number(latestId),
        modseq: status.highest_modseq,
        last_sync_at: Date.now(),
      });
    },
  };
}

function createGmailSettingsTransport(client: GmailClient): SettingsTransport {
  let cachedLabels: GmailLabel[] | null = null;
  const loadLabels = async (): Promise<GmailLabel[]> => {
    if (!cachedLabels) {
      cachedLabels = (await client.listLabels()).labels ?? [];
    }
    return cachedLabels;
  };

  const listAllMessageIds = async (labelId: string): Promise<string[]> => {
    const ids: string[] = [];
    let pageToken: string | undefined;
    // Always query all messages in the .settings/* label with no date/retention filter.
    do {
      const res = await client.listMessages({ labelIds: [labelId], maxResults: 500, pageToken });
      for (const stub of res.messages ?? []) ids.push(stub.id);
      pageToken = res.nextPageToken;
    } while (pageToken);
    return ids;
  };

  const fetchAllMessages = async (labelId: string): Promise<SettingsMessage[]> => {
    const ids = await listAllMessageIds(labelId);
    if (ids.length === 0) return [];
    const fetched = await client.getMessages(ids, "full");
    const items: Array<{ sortKey: number; msg: SettingsMessage }> = [];
    for (const id of ids) {
      const raw = fetched.get(id);
      if (!raw) continue;
      const parsed = parseGmailMessage(raw);
      items.push({
        sortKey: Number(raw.internalDate || 0),
        msg: {
          id: raw.id,
          subject: parsed.subject,
          bodyText: parsed.bodyText,
          bodyHtml: parsed.bodyHtml,
          readRaw: async () => {
            const fullRaw = await client.getMessage(raw.id, "raw");
            return fullRaw.raw ? decodeBase64Url(fullRaw.raw) : "";
          },
        },
      });
    }
    items.sort((a, b) => a.sortKey - b.sortKey);
    return items.map((entry) => entry.msg);
  };

  const findOrCreateLabel = async (name: string): Promise<GmailLabel> => {
    const labels = await loadLabels();
    const existing = labels.find((l) => l.name.toLowerCase() === name.toLowerCase());
    if (existing) return existing;
    try {
      const created = await client.createLabel(name, undefined, { hidden: true });
      labels.push(created);
      return created;
    } catch {
      cachedLabels = null;
      const refreshed = await loadLabels();
      const found = refreshed.find((l) => l.name.toLowerCase() === name.toLowerCase());
      if (found) return found;
      throw new Error(`Failed to create Gmail settings label ${name}`);
    }
  };

  return {
    async findFolder(matches) {
      const labels = await loadLabels();
      const label = labels.find((l) => matches(l.name));
      return label?.id ?? null;
    },
    async ensureFolder(type) {
      const matcher = type === "general"
        ? isGeneralSettingsFolder
        : type === "filters"
          ? isFiltersSettingsFolder
          : type === "rules"
            ? isRulesSettingsFolder
            : isImageAllowlistSettingsFolder;
      const existing = await this.findFolder(matcher);
      if (existing) return existing;
      await findOrCreateLabel(SETTINGS_SIDECAR_FOLDER);
      const child = await findOrCreateLabel(`${SETTINGS_SIDECAR_FOLDER}/${type}`);
      return child.id;
    },
    fetchAllMessages,
    async fetchLatestMessage(labelId) {
      const messages = await fetchAllMessages(labelId);
      if (messages.length === 0) return null;
      const latest = messages[messages.length - 1]!;
      return {
        latest,
        oldIds: messages.slice(0, -1).map((m) => m.id),
      };
    },
    async replaceMessages(labelId, base64Url, replacedIds) {
      const toRemove = replacedIds ?? await listAllMessageIds(labelId);
      await client.insertMessage(base64Url, [labelId]);
      for (const id of toRemove) {
        try {
          await client.trashMessage(id);
        } catch (err) {
          console.warn(`[settingsSidecarSync] Error trashing replaced Gmail settings message ${id}:`, err);
        }
      }
    },
    async deleteMessages(_labelId, ids) {
      for (const id of ids) {
        try {
          await client.trashMessage(id);
        } catch {
          // best effort
        }
      }
    },
  };
}

function resolveExchangeFolderPath(folder: GraphFolderDto, byId: Map<string, GraphFolderDto>): string {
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

function createExchangeSettingsTransport(account: DbAccount, token: string): SettingsTransport {
  const isEws = account.provider === "ews";
  let cachedFolders: GraphFolderDto[] | null = null;
  const loadFolders = async (): Promise<GraphFolderDto[]> => {
    if (!cachedFolders) {
      cachedFolders = isEws
        ? await ewsListFolders(token, account.email)
        : await msgraphListFolders(token);
    }
    return cachedFolders;
  };

  const fetchAllMessages = async (folderId: string): Promise<SettingsMessage[]> => {
    // Always pass receivedAfter = null so .settings/* is fetched across all time regardless of retention.
    const msgs = isEws
      ? await ewsListFolderMessages(token, account.email, folderId, null)
      : await msgraphListFolderMessages(token, folderId, null);
    const sorted = [...msgs].sort((a, b) => {
      const ta = Date.parse(a.receivedDateTime || a.sentDateTime || "") || 0;
      const tb = Date.parse(b.receivedDateTime || b.sentDateTime || "") || 0;
      return ta - tb;
    });
    return sorted.map((m) => {
      const isHtml = (m.bodyContentType || "").toLowerCase() === "html";
      return {
        id: m.id,
        subject: m.subject ?? null,
        bodyText: isHtml ? null : (m.bodyContent ?? null),
        bodyHtml: isHtml ? (m.bodyContent ?? null) : null,
        readRaw: () => (isEws ? ewsGetRaw(token, account.email, m.id) : msgraphGetRaw(token, m.id)),
      };
    });
  };

  return {
    async findFolder(matches) {
      const folders = await loadFolders();
      const byId = new Map(folders.map((f) => [f.id, f]));
      const found = folders.find((f) =>
        matches(f.displayName) || matches(resolveExchangeFolderPath(f, byId)),
      );
      return found?.id ?? null;
    },
    async ensureFolder(type) {
      const matcher = type === "general"
        ? isGeneralSettingsFolder
        : type === "filters"
          ? isFiltersSettingsFolder
          : type === "rules"
            ? isRulesSettingsFolder
            : isImageAllowlistSettingsFolder;
      const existing = await this.findFolder(matcher);
      if (existing) return existing;
      const folderName = `${SETTINGS_SIDECAR_FOLDER}.${type}`;
      const created = isEws
        ? await ewsCreateFolder(token, account.email, folderName)
        : await msgraphCreateFolder(token, folderName);
      cachedFolders = [...(cachedFolders ?? []), created];
      return created.id;
    },
    fetchAllMessages,
    async fetchLatestMessage(folderId) {
      const messages = await fetchAllMessages(folderId);
      if (messages.length === 0) return null;
      return {
        latest: messages[messages.length - 1]!,
        oldIds: messages.slice(0, -1).map((m) => m.id),
      };
    },
    async replaceMessages(folderId, base64Url, replacedIds) {
      const toRemove = replacedIds ?? (await fetchAllMessages(folderId)).map((m) => m.id);
      const { draftId } = isEws
        ? await ewsCreateDraftMime(token, account.email, base64Url)
        : await msgraphCreateDraftMime(token, base64Url);
      if (isEws) {
        await ewsMoveMessage(token, account.email, draftId, folderId);
      } else {
        await msgraphMoveMessage(token, draftId, folderId);
      }
      for (const id of toRemove) {
        try {
          if (isEws) await ewsDeleteMessage(token, account.email, id);
          else await msgraphDeleteMessage(token, id);
        } catch (err) {
          console.warn(`[settingsSidecarSync] Error deleting replaced Exchange settings message ${id}:`, err);
        }
      }
    },
    async deleteMessages(_folderId, ids) {
      for (const id of ids) {
        try {
          if (isEws) await ewsDeleteMessage(token, account.email, id);
          else await msgraphDeleteMessage(token, id);
        } catch {
          // best effort
        }
      }
    },
  };
}

export function supportsSettingsSidecarSync(
  account: Pick<DbAccount, "imap_host" | "provider"> | null | undefined,
): boolean {
  return Boolean(
    account && (
      account.imap_host ||
      account.provider === "gmail_api" ||
      account.provider === "msgraph" ||
      account.provider === "ews"
    ),
  );
}
type SettingsPayload = GeneralSettingsPayload | FiltersSettingsPayload | MailRulesPayload | ImageAllowlistPayload;

function settingsSubject(type: SettingsType): string {
  return `SuperMail-Settings: ${type}`;
}

function isRulesSettingsFolder(path: string): boolean {
  return /(?:^|[/.])\.?settings(?:[/.])rules$/i.test(path.trim());
}

function isImageAllowlistSettingsFolder(path: string): boolean {
  return /(?:^|[/.])\.?settings[/.]image-allowlist$/i.test(path.trim());
}

/**
 * Check whether a folder path matches the general settings folder.
 */
export function isGeneralSettingsFolder(path: string): boolean {
  const lower = path.toLowerCase().trim();
  return (
    lower === SETTINGS_GENERAL_FOLDER ||
    lower === "settings/general" ||
    lower === ".settings.general" ||
    lower === "settings.general" ||
    lower.endsWith(".settings.general") ||
    lower.endsWith("/" + SETTINGS_GENERAL_FOLDER) ||
    lower.endsWith("/settings/general") ||
    (isSettingsFolder(lower) && (lower.endsWith("/general") || lower.endsWith(".general")))
  );
}

/**
 * Check whether a folder path matches the filters settings folder.
 */
export function isFiltersSettingsFolder(path: string): boolean {
  const lower = path.toLowerCase().trim();
  return (
    lower === SETTINGS_FILTERS_FOLDER ||
    lower === "settings/filters" ||
    lower === ".settings.filters" ||
    lower === "settings.filters" ||
    lower.endsWith(".settings.filters") ||
    lower.endsWith("/" + SETTINGS_FILTERS_FOLDER) ||
    lower.endsWith("/settings/filters") ||
    (isSettingsFolder(lower) && (lower.endsWith("/filters") || lower.endsWith(".filters")))
  );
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
 * Ensure the settings folder (or subfolder like .settings/general, .settings/filters) exists on IMAP.
 * Returns the exact folder path string to use for IMAP commands.
 */
export async function ensureSettingsFolder(
  config: ImapConfig,
  subfolder?: SettingsType,
): Promise<string> {
  const folders = await imapListFolders(config);

  if (subfolder === "general") {
    const existing = folders.find(
      (f) => isGeneralSettingsFolder(f.path) || isGeneralSettingsFolder(f.name),
    );
    if (existing) return existing.raw_path || existing.path;
  } else if (subfolder === "filters") {
    const existing = folders.find(
      (f) => isFiltersSettingsFolder(f.path) || isFiltersSettingsFolder(f.name),
    );
    if (existing) return existing.raw_path || existing.path;
  } else if (subfolder === "rules") {
    const existing = folders.find((f) => isRulesSettingsFolder(f.path));
    if (existing) return existing.raw_path || existing.path;
  } else if (subfolder === "image-allowlist") {
    const existing = folders.find((f) => isImageAllowlistSettingsFolder(f.path));
    if (existing) return existing.raw_path || existing.path;
  } else {
    const existing = folders.find((f) => {
      const lower = f.path.toLowerCase().trim();
      return lower === SETTINGS_SIDECAR_FOLDER || lower === "settings";
    });
    if (existing) return existing.raw_path || existing.path;
  }

  // Use the listed parent path when the server puts it under a namespace.
  const parentFolder = folders.find((f) => {
    const name = f.name.toLowerCase().trim();
    return name === SETTINGS_SIDECAR_FOLDER || name === "settings";
  });
  const delim = parentFolder?.delimiter || folders[0]?.delimiter || "/";
  // Proton Bridge forbids creating mailboxes at the root; user folders live under "Folders/".
  const hasProtonFoldersNamespace =
    folders.some((f) => f.raw_path === "Folders") &&
    folders.some((f) => f.raw_path === "Labels");
  const defaultParent = delim === "." ? "settings" : SETTINGS_SIDECAR_FOLDER;
  const parentPath = parentFolder?.raw_path || parentFolder?.path ||
    (hasProtonFoldersNamespace ? `Folders${delim}${SETTINGS_SIDECAR_FOLDER}` : defaultParent);
  if (!parentFolder) {
    try {
      await imapCreateFolder(config, parentPath);
    } catch (err) {
      console.warn(`[settingsSidecarSync] Note on creating ${parentPath}:`, err);
    }
  }

  if (!subfolder) {
    return parentPath;
  }

  const targetFolder = `${parentPath}${delim}${subfolder}`;
  try {
    await imapCreateFolder(config, targetFolder);
  } catch (err) {
    console.warn(`[settingsSidecarSync] Note on creating ${targetFolder}:`, err);
  }

  return targetFolder;
}

/**
 * Format a settings payload as an RFC 2822 email message.
 */
export function buildSettingsEmail(
  fromEmail: string,
  type: SettingsType,
  payload: SettingsPayload,
): string {
  const mailPayload = "settings" in payload ? { ...payload, settings: syncableSettings(payload.settings) } : payload;
  const jsonBody = JSON.stringify(mailPayload, null, 2).replace(/\n/g, "\r\n");
  const lines = [
    `From: <${fromEmail}>`,
    `To: <${fromEmail}>`,
    `Subject: ${settingsSubject(type)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <settings-${type}-${crypto.randomUUID()}@supermail.local>`,
    `X-SuperMail-Sidecar: true`,
    `X-SuperMail-Settings-Type: ${type}`,
    `MIME-Version: 1.0`,
    `Content-Type: text/plain; charset=utf-8`,
    `Content-Transfer-Encoding: 8bit`,
    ``,
    jsonBody,
  ];
  return lines.join("\r\n");
}

/**
 * Upload a replacement settings message to IMAP.
 * Appends the new message and deletes any prior message(s) in the folder.
 */
export async function uploadSettingsReplacement(
  config: ImapConfig,
  fromEmail: string,
  type: SettingsType,
  payload: SettingsPayload,
): Promise<void> {
  const folder = await ensureSettingsFolder(config, type);

  // 1. Search for existing UIDs in the settings folder before uploading replacement
  let existingUids: number[] = [];
  try {
    existingUids = await imapSearchAllUids(config, folder);
  } catch (err) {
    console.warn(`[settingsSidecarSync] Error searching UIDs in ${folder}:`, err);
  }

  await appendSettingsReplacement(config, folder, fromEmail, type, payload, existingUids);
}

async function appendSettingsReplacement(
  config: ImapConfig,
  folder: string,
  fromEmail: string,
  type: SettingsType,
  payload: SettingsPayload,
  existingUids: number[],
): Promise<void> {
  const rawRfc = buildSettingsEmail(fromEmail, type, payload);
  const base64Url = base64UrlEncode(rawRfc);
  await imapAppendMessage(config, folder, base64Url, "(\\Seen)");

  // 3. Delete previous settings messages so only the replacement message remains
  if (existingUids.length > 0) {
    try {
      await imapDeleteMessages(config, folder, existingUids);
    } catch (err) {
      console.warn(`[settingsSidecarSync] Error deleting replaced settings UIDs in ${folder}:`, err);
    }
  }
}

/**
 * Fetch the current settings message and parsed payload from the settings folder.
 */
export async function fetchCurrentSettingsMessage<T>(
  config: ImapConfig,
  type: SettingsType,
): Promise<{ uids: number[]; payload: T | null; folder: string }> {
  const folder = await ensureSettingsFolder(config, type);
  let uids: number[] = [];
  try {
    uids = await imapSearchAllUids(config, folder);
  } catch {
    return { uids: [], payload: null, folder };
  }

  if (uids.length === 0) {
    return { uids: [], payload: null, folder };
  }

  const latestUid = Math.max(...uids);
  try {
    const res = await imapFetchMessages(config, folder, [latestUid]);
    const msg = res.messages[0];
    if (!msg) {
      return { uids, payload: null, folder };
    }
    const rawText = extractSidecarBodyText(msg.body_text, msg.body_html);
    if (!rawText) {
      return { uids, payload: null, folder };
    }
    const payload = JSON.parse(rawText) as T;
    return { uids, payload, folder };
  } catch {
    return { uids, payload: null, folder };
  }
}

/**
 * Convert a DB filter rule to FilterRulePayload.
 */
export function dbFilterToPayload(f: DbFilterRule): FilterRulePayload {
  let criteria: FilterCriteria = {};
  let actions: FilterActions = {};
  try {
    criteria = JSON.parse(f.criteria_json);
  } catch {}
  try {
    actions = JSON.parse(f.actions_json);
  } catch {}
  return {
    id: f.id,
    name: f.name,
    isEnabled: f.is_enabled === 1,
    criteria,
    actions,
    sortOrder: f.sort_order,
    createdAt: f.created_at,
  };
}

/**
 * Apply a general setting change to the settings message and upload a replacement.
 */
export async function applyGeneralSettingChangeAndUpload(
  config: ImapConfig,
  fromEmail: string,
  key: string,
  value: string,
): Promise<GeneralSettingsPayload> {
  if (isDeviceSetting(key)) {
    await setSetting(key, value);
    return { version: 1, updatedAt: Date.now(), settings: syncableSettings(await getAllSettings()) };
  }

  const { payload: remotePayload } = await fetchCurrentSettingsMessage<GeneralSettingsPayload>(
    config,
    "general",
  );

  let currentSettings: Record<string, string> = {};
  if (remotePayload && remotePayload.settings) {
    currentSettings = { ...remotePayload.settings };
  } else {
    currentSettings = await getAllSettings();
  }

  currentSettings = syncableSettings(currentSettings);
  currentSettings[key] = value;

  const newPayload: GeneralSettingsPayload = {
    version: 1,
    updatedAt: Date.now(),
    settings: currentSettings,
  };

  await uploadSettingsReplacement(config, fromEmail, "general", newPayload);
  await setSetting(key, value, { skipNotify: true });

  return newPayload;
}

/**
 * Upload all general settings as a replacement settings message to .settings/general.
 */
export async function uploadGeneralSettings(
  config: ImapConfig,
  fromEmail: string,
  settings: Record<string, string>,
): Promise<void> {
  const payload: GeneralSettingsPayload = {
    version: 1,
    updatedAt: Date.now(),
    settings,
  };
  await uploadSettingsReplacement(config, fromEmail, "general", payload);
}

const PGP_SETTING_KEYS = new Set([
  "pgp_public_key",
  "pgp_private_key",
  "pgp_armored_public_key",
  "pgp_armored_private_key",
  "pgp_fingerprint",
  "pgp_email",
]);

type GeneralSettingEntry = { id: string; value: string };

function settingsRecordToRuleMap(settings: Record<string, string>): RuleMap<GeneralSettingEntry> {
  const map: RuleMap<GeneralSettingEntry> = new Map();
  for (const key of Object.keys(settings).sort()) {
    map.set(key, { id: key, value: settings[key]! });
  }
  return map;
}

function ruleMapToSettingsRecord(rules: RuleMap<GeneralSettingEntry>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of [...rules.keys()].sort()) {
    result[key] = rules.get(key)!.value;
  }
  return result;
}

async function readGeneralSettingsBaseline(accountId: string): Promise<Record<string, string> | null> {
  try {
    const db = await getDb();
    const [saved] = await db.select<{ settings_json: string }[]>(
      "SELECT settings_json FROM general_settings_sync_state WHERE account_id = $1",
      [accountId],
    );
    if (!saved?.settings_json) return null;
    const parsed = JSON.parse(saved.settings_json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return syncableSettings(parsed as Record<string, string>);
    }
  } catch {
    // Tolerate environments where the table or DB is unavailable
  }
  return null;
}

async function writeGeneralSettingsBaseline(accountId: string, settings: Record<string, string>): Promise<void> {
  const syncable = syncableSettings(settings);
  const canonical = canonicalGeneralSettingsJson(syncable);
  try {
    const db = await getDb();
    await db.execute(
      `INSERT INTO general_settings_sync_state (account_id, settings_json) VALUES ($1, $2)
       ON CONFLICT(account_id) DO UPDATE SET settings_json = excluded.settings_json`,
      [accountId, canonical],
    );
  } catch {
    // Tolerate environments where the table or DB is unavailable
  }
  lastSyncedGeneralSettings.set(accountId, canonical);
}

async function decodeGeneralSettingsSnapshot(
  msg: SettingsMessage,
): Promise<RuleSnapshot<GeneralSettingEntry>> {
  let rawText = extractSidecarBodyText(msg.bodyText, msg.bodyHtml);
  if (!rawText && msg.readAttachment) {
    try {
      const att = await msg.readAttachment();
      if (att) rawText = extractSidecarBodyText(att, null);
    } catch {
      // fall through to raw fallback
    }
  }
  if (!rawText && msg.readRaw) {
    try {
      const raw = await msg.readRaw();
      const headersEnd = /\r?\n\r?\n/.exec(raw);
      if (headersEnd) {
        rawText = extractSidecarBodyText(raw.slice(headersEnd.index + headersEnd[0].length), null);
      }
    } catch {
      // ignore
    }
  }
  if (!rawText) {
    throw new Error("Empty IMAP general settings message");
  }
  const payload = JSON.parse(rawText) as GeneralSettingsPayload;
  if (
    !payload?.settings ||
    typeof payload.settings !== "object" ||
    Array.isArray(payload.settings) ||
    !Object.values(payload.settings).every((value) => typeof value === "string")
  ) {
    throw new Error("Invalid IMAP general settings message");
  }
  validateRevisions(payload.revisions);
  const settings = syncableSettings(payload.settings);
  const revisions = payload.revisions
    ? Object.fromEntries(
        Object.entries(payload.revisions).filter(([key]) => !isDeviceSetting(key)),
      )
    : undefined;
  return {
    rules: Object.keys(settings)
      .sort()
      .map((id) => ({ id, value: settings[id]! })),
    revisions,
  };
}

async function syncPgpFromMergedSettings(settings: Record<string, string>): Promise<void> {
  if (
    (settings.pgp_public_key || settings.pgp_armored_public_key) &&
    (settings.pgp_private_key || settings.pgp_armored_private_key)
  ) {
    try {
      const { syncPgpKeysFromSettings } = await import("../crypto/pgpService");
      await syncPgpKeysFromSettings();
    } catch (e) {
      console.warn("[settingsSidecarSync] Note on syncing PGP keys from settings:", e);
    }
  }
}

let generalSettingsSyncQueue = Promise.resolve();

interface GeneralSettingsExchangeOptions {
  email?: string;
  fallbackUsername?: string;
  restore?: boolean;
  uploadIfMissing?: boolean;
  overrideLocal?: Record<string, string>;
}

/**
 * Pull and apply (or bidirectionally merge) general settings from .settings/general.
 */
export async function syncGeneralSettings(
  accountId: string,
  config: ImapConfig,
  restore = false,
): Promise<Record<string, string> | null> {
  return syncGeneralSettingsWithTransport(accountId, createImapSettingsTransport(config), {
    restore,
    fallbackUsername: config.username,
  });
}

async function syncGeneralSettingsWithTransport(
  accountId: string,
  transport: SettingsTransport,
  options?: GeneralSettingsExchangeOptions,
): Promise<Record<string, string> | null> {
  const run = generalSettingsSyncQueue.then(() =>
    exchangeGeneralSettings(accountId, transport, options),
  );
  generalSettingsSyncQueue = run.then(() => undefined, () => undefined);
  return run;
}

async function exchangeGeneralSettings(
  accountId: string,
  transport: SettingsTransport,
  options?: GeneralSettingsExchangeOptions,
): Promise<Record<string, string> | null> {
  const restore = Boolean(options?.restore);
  const uploadIfMissing = Boolean(options?.uploadIfMissing);
  const folderPath = await transport.findFolder(isGeneralSettingsFolder);
  const saved = restore ? null : await readGeneralSettingsBaseline(accountId);
  if (!folderPath && !uploadIfMissing && saved === null) return null;

  const snapshots: RuleSnapshot<GeneralSettingEntry>[] = [];
  const replacedIds: string[] = [];
  let hadMessages = false;
  if (folderPath) {
    let messages: SettingsMessage[];
    try {
      messages = await transport.fetchAllMessages(folderPath);
    } catch (err) {
      if (restore) throw err;
      return null;
    }
    hadMessages = messages.length > 0;
    for (const msg of messages) {
      try {
        snapshots.push(await decodeGeneralSettingsSnapshot(msg));
        replacedIds.push(msg.id);
      } catch (err) {
        if (restore) throw err;
        console.warn(`[settingsSidecarSync] Failed to parse general settings payload:`, err);
      }
    }
  }

  if (hadMessages && snapshots.length === 0) {
    if (restore) throw new Error("Invalid IMAP general settings message");
    return null;
  }

  const { rules, revisions } = mergeRuleSnapshots(snapshots);
  if (restore) {
    if (snapshots.length === 0) return null;
    const mergedSettings = ruleMapToSettingsRecord(rules);
    for (const [key, value] of Object.entries(mergedSettings)) {
      await setSetting(key, value, { skipNotify: true });
    }
    await syncPgpFromMergedSettings(mergedSettings);
    await writeGeneralSettingsBaseline(accountId, mergedSettings);
    return mergedSettings;
  }

  const previous = settingsRecordToRuleMap(saved ?? {});
  const localObj = syncableSettings(options?.overrideLocal ?? (await getAllSettings()));
  const local = settingsRecordToRuleMap(localObj);
  const remoteHasPgp = rules.has("pgp_public_key") || rules.has("pgp_armored_public_key");
  const revision = 1 + Math.max(0, ...revisions.values());
  let changed = false;

  for (const key of new Set([...previous.keys(), ...local.keys()])) {
    const localEntry = local.get(key);
    // On a device's first sync, remote PGP keys win over locally auto-generated startup keys.
    if (!previous.has(key) && PGP_SETTING_KEYS.has(key) && remoteHasPgp) continue;
    // On a device's first sync (no baseline yet) during a passive pull, remote values win for
    // keys that already exist on the server so an upgraded/new device does not clobber remote.
    if (saved === null && !uploadIfMissing && snapshots.length > 0 && rules.has(key)) continue;
    // A server tombstone wins over a key this device has never synced.
    if (!previous.has(key) && revisions.has(key) && !rules.has(key)) continue;
    if ((snapshots.length > 0 && sameRule(previous.get(key), localEntry)) || sameRule(rules.get(key), localEntry)) {
      continue;
    }
    if (localEntry) rules.set(key, localEntry);
    else rules.delete(key);
    revisions.set(key, revision);
    changed = true;
  }

  const mergedSettings = ruleMapToSettingsRecord(rules);
  if (!changed && snapshots.length === 0) return null;

  if (changed) {
    const fromEmail = options?.email ?? (await getAccount(accountId))?.email ?? options?.fallbackUsername ?? "";
    const destination = folderPath ?? (await transport.ensureFolder("general"));
    const payload: GeneralSettingsPayload = {
      version: 1,
      updatedAt: Date.now(),
      settings: mergedSettings,
      revisions: Object.fromEntries(revisions),
    };
    await transport.replaceMessages(
      destination,
      base64UrlEncode(buildSettingsEmail(fromEmail, "general", payload)),
      replacedIds,
    );
  }

  if (!options?.overrideLocal) {
    const currentLocal = syncableSettings(await getAllSettings());
    let appliedPgp = false;
    for (const [key, value] of Object.entries(mergedSettings)) {
      // Preserve any local edit made while the remote exchange was in flight.
      if (currentLocal[key] !== localObj[key]) continue;
      if (currentLocal[key] !== value || PGP_SETTING_KEYS.has(key)) {
        await setSetting(key, value, { skipNotify: true });
        if (PGP_SETTING_KEYS.has(key)) appliedPgp = true;
      }
    }
    if (appliedPgp) {
      await syncPgpFromMergedSettings(mergedSettings);
    }
  }

  if (folderPath && replacedIds.length > 0) {
    await transport.recordGeneralSynced?.(accountId, folderPath, replacedIds[replacedIds.length - 1]!);
  }
  await writeGeneralSettingsBaseline(accountId, mergedSettings);

  return mergedSettings;
}

async function readFilterSnapshot(
  message: SettingsMessage,
): Promise<FiltersSettingsPayload> {
  let body = extractSidecarBodyText(message.bodyText, message.bodyHtml);
  if (!body && message.readRaw) {
    // Older clients wrote application/json, which the native mail parser exposes as an attachment.
    const raw = await message.readRaw();
    const headersEnd = /\r?\n\r?\n/.exec(raw);
    if (headersEnd && /^X-SuperMail-Settings-Type:[ \t]*filters[ \t]*\r?$/im.test(raw.slice(0, headersEnd.index))) {
      body = extractSidecarBodyText(raw.slice(headersEnd.index + headersEnd[0].length), null);
    }
  }

  const payload = JSON.parse(body.trim()) as FiltersSettingsPayload;
  if (
    payload?.version !== 1 || !Number.isFinite(payload.updatedAt) ||
    !Array.isArray(payload.filters) || payload.filters.some((filter) =>
      !filter || typeof filter.id !== "string" || typeof filter.name !== "string")
  ) {
    throw new Error("Invalid IMAP filter settings message");
  }
  validateRevisions(payload.revisions);
  payload.filters = payload.filters.map((filter) => ({
    id: filter.id,
    name: filter.name,
    isEnabled: filter.isEnabled !== false,
    criteria: filter.criteria ?? {},
    actions: filter.actions ?? {},
    sortOrder: filter.sortOrder ?? 0,
    createdAt: filter.createdAt ?? Math.floor(payload.updatedAt / 1000),
  }));
  return payload;
}

type Rule = { id: string };
type RuleMap<T extends Rule> = Map<string, T>;
type FilterMap = RuleMap<FilterRulePayload>;
type RuleSnapshot<T extends Rule> = { rules: T[]; revisions?: Record<string, number> };

function indexRules<T extends Rule>(rules: T[]): RuleMap<T> {
  return new Map(rules.map((rule) => [rule.id, rule]));
}

function sameRule(a?: Rule, b?: Rule): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function validateRevisions(revisions: unknown): void {
  if (revisions === undefined) return;
  if (!revisions || typeof revisions !== "object" || Array.isArray(revisions) ||
      Object.values(revisions).some((rev) => !Number.isSafeInteger(rev) || rev < 0)) {
    throw new Error("Invalid IMAP settings revisions");
  }
}

/** Fold concurrent replacements in UID order. For the same rule and revision, the later UID wins. */
function mergeRuleSnapshots<T extends Rule>(snapshots: RuleSnapshot<T>[]) {
  let rules: RuleMap<T> = new Map();
  let revisions = new Map<string, number>();
  for (const snapshot of snapshots) {
    const incoming = indexRules(snapshot.rules);
    if (!snapshot.revisions) {
      // A message from an older client is a complete replacement.
      rules = incoming;
      revisions = new Map();
      continue;
    }
    const incomingRevisions = new Map(Object.entries(snapshot.revisions));
    for (const id of new Set([...incoming.keys(), ...incomingRevisions.keys()])) {
      const revision = incomingRevisions.get(id) ?? 0;
      if (revision < (revisions.get(id) ?? 0)) continue;
      const rule = incoming.get(id);
      if (rule) rules.set(id, rule);
      else rules.delete(id);
      revisions.set(id, revision);
    }
  }
  return { rules, revisions };
}

async function readLocalFilters(accountId: string): Promise<FilterRulePayload[]> {
  return (await getFiltersForAccount(accountId)).map(dbFilterToPayload);
}

async function saveSyncedFilters(accountId: string, before: FilterMap, synced: FilterMap): Promise<void> {
  let changed = false;
  await withFilterWriteLock(async () => {
    const current = indexRules(await readLocalFilters(accountId));
    await withTransaction(async (db) => {
      for (const id of new Set([...before.keys(), ...synced.keys()])) {
        const old = current.get(id);
        const filter = synced.get(id);
        // A local edit made while APPEND was in flight belongs to the next sync.
        if (!sameRule(old, before.get(id)) || sameRule(old, filter)) continue;
        if (filter) {
          await db.execute(
            `INSERT INTO filter_rules (id, account_id, name, is_enabled, criteria_json, actions_json, sort_order, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name, is_enabled = excluded.is_enabled,
               criteria_json = excluded.criteria_json, actions_json = excluded.actions_json,
               sort_order = excluded.sort_order, created_at = excluded.created_at
             WHERE filter_rules.account_id = excluded.account_id`,
            [id, accountId, filter.name, filter.isEnabled ? 1 : 0, JSON.stringify(filter.criteria),
              JSON.stringify(filter.actions), filter.sortOrder, filter.createdAt],
          );
        } else {
          await db.execute("DELETE FROM filter_rules WHERE account_id = $1 AND id = $2", [accountId, id]);
        }
        changed = true;
      }
      await db.execute(
        `INSERT INTO imap_filter_sync_state (account_id, filters_json) VALUES ($1, $2)
         ON CONFLICT(account_id) DO UPDATE SET filters_json = excluded.filters_json`,
        [accountId, JSON.stringify([...synced.values()])],
      );
    });
  });
  if (changed) notifyFilterChange({ accountId, action: "sync" });
}

interface RuleExchange<T extends Rule> {
  type: "filters" | "rules" | "image-allowlist";
  matchesFolder: (path: string) => boolean;
  decode: (message: SettingsMessage) => Promise<RuleSnapshot<T>>;
  readLocal: () => Promise<T[]>;
  readBaseline: () => Promise<T[] | null>;
  save: (before: RuleMap<T>, synced: RuleMap<T>, revisions: Map<string, number>) => Promise<void>;
  encode: (rules: T[], revisions: Record<string, number>) => SettingsPayload;
  isDefault?: (rule: T) => boolean;
  needsSave?: (revisions: Map<string, number>) => boolean;
  restore?: boolean;
  preserveOnRestore?: (rule: T) => boolean;
}

async function exchangeRuleSettings<T extends Rule>(
  transport: SettingsTransport,
  getEmail: () => Promise<string>,
  exchange: RuleExchange<T>,
): Promise<T[] | null> {
  const folderPath = await transport.findFolder(exchange.matchesFolder);
  const snapshots: RuleSnapshot<T>[] = [];
  const replacedIds: string[] = [];
  if (folderPath) {
    const subject = settingsSubject(exchange.type);
    for (const message of await transport.fetchAllMessages(folderPath)) {
      if (message.subject?.trim() !== subject) continue;
      snapshots.push(await exchange.decode(message));
      replacedIds.push(message.id);
    }
  }

  const { rules, revisions } = mergeRuleSnapshots(snapshots);
  if (exchange.restore) {
    // An absent filters sidecar represents an empty server filter list.
    if (snapshots.length === 0 && exchange.type !== "filters") return null;
    const local = indexRules(await exchange.readLocal());
    for (const [id, rule] of local) {
      if (!rules.has(id) && !revisions.has(id) && exchange.preserveOnRestore?.(rule)) local.delete(id);
    }
    await exchange.save(local, rules, revisions);
    return [...rules.values()];
  }

  const saved = await exchange.readBaseline();
  const previous = indexRules(saved ?? []);
  const local = indexRules(await exchange.readLocal());
  const revision = 1 + Math.max(0, ...revisions.values());
  let changed = false;
  for (const id of new Set([...previous.keys(), ...local.keys()])) {
    const rule = local.get(id);
    // A server tombstone wins over a rule this device has never synced.
    if (!previous.has(id) && revisions.has(id) && !rules.has(id)) continue;
    if (!previous.has(id) && rule && (rules.has(id) || revisions.has(id)) && exchange.isDefault?.(rule)) continue;
    if ((snapshots.length > 0 && sameRule(previous.get(id), rule)) || sameRule(rules.get(id), rule)) continue;
    if (rule) rules.set(id, rule);
    else rules.delete(id);
    revisions.set(id, revision);
    changed = true;
  }

  const entries = [...rules.values()];
  if (changed) {
    const fromEmail = await getEmail();
    const destination = folderPath ?? await transport.ensureFolder(exchange.type);
    const rawRfc = buildSettingsEmail(
      fromEmail,
      exchange.type,
      exchange.encode(entries, Object.fromEntries(revisions)),
    );
    await transport.replaceMessages(destination, base64UrlEncode(rawRfc), replacedIds);
  }

  if (!changed && snapshots.length === 0) return null;
  if (exchange.needsSave?.(revisions) || JSON.stringify(entries) !== JSON.stringify(saved) || local.size !== rules.size ||
      [...rules].some(([id, rule]) => !sameRule(local.get(id), rule))) {
    await exchange.save(local, rules, revisions);
  }
  return entries;
}

async function exchangeFilterSettings(
  accountId: string,
  transport: SettingsTransport,
  email?: string,
  restore?: boolean,
  fallbackUsername?: string,
): Promise<FilterRulePayload[] | null> {
  return exchangeRuleSettings(transport, async () => email ?? (await getAccount(accountId))?.email ?? fallbackUsername ?? "", {
    type: "filters",
    restore,
    matchesFolder: isFiltersSettingsFolder,
    async decode(message) {
      const snapshot = await readFilterSnapshot(message);
      return { rules: snapshot.filters, revisions: snapshot.revisions };
    },
    readLocal: () => withFilterWriteLock(() => readLocalFilters(accountId)),
    async readBaseline() {
      const db = await getDb();
      const [saved] = await db.select<{ filters_json: string }[]>(
        "SELECT filters_json FROM imap_filter_sync_state WHERE account_id = $1", [accountId],
      );
      return saved ? JSON.parse(saved.filters_json) as FilterRulePayload[] : null;
    },
    save: (before, synced) => saveSyncedFilters(accountId, before, synced),
    encode: (filters, revisions) => ({ version: 1, updatedAt: Date.now(), filters, revisions }),
  });
}

let mailRulesSyncQueue = Promise.resolve();

async function syncMailRulesWithTransport(
  accountId: string,
  transport: SettingsTransport,
  email: string,
  restore = false,
): Promise<void> {
  // Global Smart Folders are shared by every mailbox on this device.
  let quickStepsInitialized = false;
  const sync = mailRulesSyncQueue.then(() => exchangeRuleSettings(transport, async () => email, {
    type: "rules",
    restore,
    preserveOnRestore: (rule) => rule.global,
    matchesFolder: isRulesSettingsFolder,
    async decode(message) {
      const payload = JSON.parse(extractSidecarBodyText(message.bodyText, message.bodyHtml)) as MailRulesPayload;
      if (payload?.version !== 1 || !Array.isArray(payload.rules)) throw new Error("Invalid IMAP mail rules message");
      validateRevisions(payload.revisions);
      return { rules: payload.rules.map(readMailRuleEntry), revisions: payload.revisions };
    },
    async readBaseline() {
      const state = await readMailRuleSyncState(accountId);
      quickStepsInitialized = state.quickStepsInitialized;
      return state.rules;
    },
    readLocal: () => withMailRuleWriteLock(() => readLocalMailRules(accountId)),
    save: (before, synced, revisions) => saveSyncedMailRules(accountId, before, synced, revisions),
    encode: (rules, revisions) => ({ version: 1, updatedAt: Date.now(), rules, revisions }),
    isDefault: isUnchangedMailRuleDefault,
    needsSave: (revisions) => !quickStepsInitialized && hasQuickStepHistory(revisions),
  }));
  mailRulesSyncQueue = sync.then(() => undefined, () => undefined);
  await sync;
}

export async function syncMailRules(accountId: string, config: ImapConfig, email: string, restore = false): Promise<void> {
  await syncMailRulesWithTransport(accountId, createImapSettingsTransport(config), email, restore);
}

const filterSyncs = new Map<string, Promise<FilterRulePayload[] | null>>();

async function syncFilterSettingsWithTransport(
  accountId: string,
  transport: SettingsTransport,
  options?: { strict?: boolean; email?: string; restore?: boolean; fallbackUsername?: string },
): Promise<FilterRulePayload[] | null> {
  const previous = filterSyncs.get(accountId);
  const sync = (previous ? previous.catch(() => null) : Promise.resolve()).then(
    () => exchangeFilterSettings(accountId, transport, options?.email, options?.restore, options?.fallbackUsername),
  );
  filterSyncs.set(accountId, sync);
  try {
    return await sync;
  } catch (err) {
    if (options?.strict || options?.restore) throw err;
    console.warn("[settingsSidecarSync] Failed to sync filters:", err);
    return null;
  } finally {
    if (filterSyncs.get(accountId) === sync) filterSyncs.delete(accountId);
  }
}

/** Exchange filters with .settings/filters, including edits made while offline. */
export async function syncFilterSettings(
  accountId: string,
  config: ImapConfig,
  options?: { strict?: boolean; email?: string; restore?: boolean },
): Promise<FilterRulePayload[] | null> {
  return syncFilterSettingsWithTransport(accountId, createImapSettingsTransport(config), {
    ...options,
    fallbackUsername: config.username,
  });
}

const imageAllowlistSyncs = new Map<string, Promise<Rule[] | null>>();

async function syncImageAllowlistWithTransport(
  accountId: string,
  transport: SettingsTransport,
  email: string,
  restore = false,
): Promise<void> {
  const previous = imageAllowlistSyncs.get(accountId);
  const sync = (previous ? previous.catch(() => null) : Promise.resolve()).then(() =>
    exchangeRuleSettings<Rule>(transport, async () => email, {
      type: "image-allowlist",
      restore,
      matchesFolder: isImageAllowlistSettingsFolder,
      async decode(message) {
        const payload = JSON.parse(extractSidecarBodyText(message.bodyText, message.bodyHtml)) as ImageAllowlistPayload;
        if (payload?.version !== 1 || !Array.isArray(payload.senders) || payload.senders.some((address) =>
          typeof address !== "string" || !address || normalizeEmail(address) !== address)) {
          throw new Error("Invalid IMAP image allowlist message");
        }
        validateRevisions(payload.revisions);
        return { rules: payload.senders.map((id) => ({ id })), revisions: payload.revisions };
      },
      async readLocal() {
        return (await getAllowlistForAccount(accountId)).map(({ sender_address }) => ({ id: sender_address }));
      },
      async readBaseline() {
        const saved = await readImageAllowlistSyncState(accountId);
        return saved?.map((id) => ({ id })) ?? null;
      },
      save: (before, synced) => saveSyncedImageAllowlist(accountId, new Set(before.keys()), new Set(synced.keys())),
      encode: (entries, revisions) => ({
        version: 1, updatedAt: Date.now(), senders: entries.map(({ id }) => id), revisions,
      }),
    }),
  );
  imageAllowlistSyncs.set(accountId, sync);
  try {
    await sync;
  } finally {
    if (imageAllowlistSyncs.get(accountId) === sync) imageAllowlistSyncs.delete(accountId);
  }
}

/** Exchange trusted image senders with the mailbox, including edits made offline. */
export async function syncImageAllowlist(accountId: string, config: ImapConfig, email: string, restore = false): Promise<void> {
  await syncImageAllowlistWithTransport(accountId, createImapSettingsTransport(config), email, restore);
}

async function getSettingsImapConfig(account: DbAccount): Promise<ImapConfig> {
  const token = account.auth_method === "oauth2" ? await ensureFreshToken(account) : undefined;
  return buildImapConfig(account, token);
}

async function getSettingsTransport(account: DbAccount): Promise<SettingsTransport | null> {
  if (account.imap_host) {
    return createImapSettingsTransport(await getSettingsImapConfig(account));
  }
  if (account.provider === "gmail_api") {
    return createGmailSettingsTransport(await getGmailClient(account.id));
  }
  if (account.provider === "msgraph" || account.provider === "ews") {
    const token = await ensureFreshToken(account);
    return createExchangeSettingsTransport(account, token);
  }
  return null;
}

const lastSyncedGeneralSettings = new Map<string, string>();

function canonicalGeneralSettingsJson(settings: Record<string, string>): string {
  const syncable = syncableSettings(settings);
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(syncable).sort()) {
    sorted[key] = syncable[key]!;
  }
  return JSON.stringify(sorted);
}

/** Clear cached general-settings sync state (used in tests or when an account is removed). */
export function clearGeneralSettingsSyncCache(accountId?: string): void {
  if (accountId) lastSyncedGeneralSettings.delete(accountId);
  else lastSyncedGeneralSettings.clear();
}

/**
 * Upload general settings replacement for a specific account, merging with any
 * concurrent remote changes before replacing the messages we read.
 */
export async function uploadGeneralSettingsForAccount(
  accountId: string,
  settings?: Record<string, string>,
): Promise<void> {
  const account = await getAccount(accountId);
  const transport = account ? await getSettingsTransport(account) : null;
  if (!account || !transport) {
    return;
  }
  const toUpload = settings || (await getAllSettings());
  const canonical = canonicalGeneralSettingsJson(toUpload);
  if (lastSyncedGeneralSettings.get(accountId) === canonical) {
    return;
  }
  await syncGeneralSettingsWithTransport(accountId, transport, {
    email: account.email,
    uploadIfMissing: true,
    overrideLocal: settings,
  });
}

/**
 * Sync the settings sidecars for an account.
 */
export async function syncSettingsForAccount(
  accountId: string,
): Promise<{ general: boolean; filters: boolean }> {
  const account = await getAccount(accountId);
  const transport = account ? await getSettingsTransport(account) : null;
  if (!account || !transport) {
    return { general: false, filters: false };
  }
  const filtersResult = await syncFilterSettingsWithTransport(accountId, transport, { email: account.email });
  try {
    await syncMailRulesWithTransport(accountId, transport, account.email);
  } catch (err) {
    console.warn("[settingsSidecarSync] Failed to sync mail rules:", err);
  }
  try {
    await syncImageAllowlistWithTransport(accountId, transport, account.email);
  } catch (err) {
    console.warn("[settingsSidecarSync] Failed to sync trusted image senders:", err);
  }
  const generalResult = await syncGeneralSettingsWithTransport(accountId, transport, {
    email: account.email,
  });
  return {
    general: generalResult !== null,
    filters: filtersResult !== null,
  };
}

/** Restore the mailbox's settings from the remote sidecar without publishing local edits. */
export async function restoreSettingsForAccount(account: DbAccount): Promise<void> {
  const transport = await getSettingsTransport(account);
  if (!transport) return;
  if (generalDebounceTimer) {
    clearTimeout(generalDebounceTimer);
    generalDebounceTimer = null;
  }
  clearTimeout(filterDebounceTimers.get(account.id));
  filterDebounceTimers.delete(account.id);
  await syncFilterSettingsWithTransport(account.id, transport, { email: account.email, restore: true });
  await syncMailRulesWithTransport(account.id, transport, account.email, true);
  await syncImageAllowlistWithTransport(account.id, transport, account.email, true);
  await syncGeneralSettingsWithTransport(account.id, transport, {
    email: account.email,
    restore: true,
  });
}

let listenersInitialized = false;
let mailRulesDebounceTimer: ReturnType<typeof setTimeout> | undefined;
let generalDebounceTimer: ReturnType<typeof setTimeout> | null = null;
const filterDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
const imageAllowlistDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Initialize automatic listeners to sync settings and filters to remote sidecars on change.
 */
export function initSettingsSidecarAutoSync(): void {
  if (listenersInitialized) return;
  listenersInitialized = true;

  addImageAllowlistChangeListener(({ accountId, source }) => {
    if (source !== "local") return;
    clearTimeout(imageAllowlistDebounceTimers.get(accountId));
    imageAllowlistDebounceTimers.set(accountId, setTimeout(async () => {
      imageAllowlistDebounceTimers.delete(accountId);
      try {
        const account = await getAccount(accountId);
        const transport = account ? await getSettingsTransport(account) : null;
        if (account && transport) {
          await syncImageAllowlistWithTransport(accountId, transport, account.email);
        }
      } catch (err) {
        console.warn("[settingsSidecarSync] Failed to auto-sync trusted image senders:", err);
      }
    }, 300));
  });

  addFilterChangeListener(({ accountId, action }) => {
    if (action === "sync") return;
    clearTimeout(filterDebounceTimers.get(accountId));
    filterDebounceTimers.set(accountId, setTimeout(async () => {
      filterDebounceTimers.delete(accountId);
      try {
        const account = await getAccount(accountId);
        const transport = account ? await getSettingsTransport(account) : null;
        if (account && transport) {
          await syncFilterSettingsWithTransport(accountId, transport, { strict: true, email: account.email });
        }
      } catch (err) {
        console.warn("[settingsSidecarSync] Failed to auto-sync filter change:", err);
      }
    }, 300));
  });

  addMailRuleChangeListener((change) => {
    if (change.source !== "local") return;
    clearTimeout(mailRulesDebounceTimer);
    mailRulesDebounceTimer = setTimeout(async () => {
      try {
        const accounts = (await getAllAccounts()).filter((account) => supportsSettingsSidecarSync(account));
        for (const account of accounts) {
          try {
            const transport = await getSettingsTransport(account);
            if (transport) await syncMailRulesWithTransport(account.id, transport, account.email);
          } catch (err) {
            console.warn("[settingsSidecarSync] Failed to upload mail rules for account:", err);
          }
        }
      } catch (err) {
        console.warn("[settingsSidecarSync] Failed to load mail rule sync accounts:", err);
      }
    }, 300);
  });

  addSettingChangeListener(({ key }) => {
    if (isDeviceSetting(key)) return;
    if (generalDebounceTimer) clearTimeout(generalDebounceTimer);
    generalDebounceTimer = setTimeout(async () => {
      try {
        const accounts = await getAllAccounts();
        const syncedAccounts = accounts.filter((a) => supportsSettingsSidecarSync(a));
        for (const acc of syncedAccounts) {
          await uploadGeneralSettingsForAccount(acc.id);
        }
      } catch (err) {
        console.warn(`[settingsSidecarSync] Failed to auto-sync general setting change:`, err);
      }
    }, 500);
  });
}
