/**
 * Faithful in-memory Gmail API v1 REST fake server.
 *
 * Implements the Gmail v1 REST specification (https://developers.google.com/workspace/gmail/api/reference/rest):
 * - Profile, Labels (CRUD + live counts), Messages (list/get/send/insert/import/modify/trash/untrash/delete/batchModify/batchDelete)
 * - Attachments (get), Threads (list/get/modify/trash/untrash/delete), Drafts (list/get/create/update/delete/send)
 * - History (incremental delta sync with startHistoryId, labelId, historyTypes, expiration 404)
 * - Settings (sendAs, vacation, autoForwarding, imap, pop, language, filters)
 * - Multipart/mixed batch endpoint (/batch/gmail/v1)
 * - Gmail search query operator parser (from:, to:, subject:, in:, label:, is:, has:attachment, after:, before:, free text)
 * - Per-method quota unit accounting and configurable fault injection
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  buildMimeMessage,
  fromBase64Url,
  parseMimeMessage,
  stripHtml,
  toBase64Url,
} from "./mime";
import type {
  AuthOptions,
  BuildMimeOptions,
  EmailAttachment,
  EmailHeader,
  FakeHttpResponse,
  FakeHttpServerHandle,
  FakeServerAddress,
} from "./types";

export interface GmailLabelRecord {
  id: string;
  name: string;
  type: "system" | "user";
  messageListVisibility?: "show" | "hide";
  labelListVisibility?: "labelShow" | "labelShowIfUnread" | "labelHide";
  color?: { textColor: string; backgroundColor: string };
}

export interface GmailMessageRecord {
  id: string;
  threadId: string;
  labelIds: string[];
  internalDate: number;
  historyId: number;
  raw: Buffer;
  headers: EmailHeader[];
  from: string;
  to: string;
  cc: string;
  subject: string;
  messageIdHeader: string;
  inReplyTo?: string;
  references: string[];
  textBody: string;
  htmlBody: string;
  snippet: string;
  attachments: EmailAttachment[];
}

export interface GmailDraftRecord {
  id: string;
  messageId: string;
}

export interface GmailSendAsRecord {
  sendAsEmail: string;
  displayName: string;
  replyToAddress?: string;
  signature?: string;
  isPrimary: boolean;
  isDefault: boolean;
  treatAsAlias: boolean;
  verificationStatus: "accepted" | "pending";
}

export interface GmailFilterRecord {
  id: string;
  criteria: Record<string, unknown>;
  action: Record<string, unknown>;
}

interface GmailHistoryEntry {
  id: number;
  messagesAdded?: Array<{ message: { id: string; threadId: string; labelIds: string[] } }>;
  messagesDeleted?: Array<{ message: { id: string; threadId: string; labelIds: string[] } }>;
  labelsAdded?: Array<{ message: { id: string; threadId: string; labelIds: string[] }; labelIds: string[] }>;
  labelsRemoved?: Array<{ message: { id: string; threadId: string; labelIds: string[] }; labelIds: string[] }>;
}

export interface GmailCallLog {
  method: string;
  path: string;
  units: number;
  batched: boolean;
}

export interface FakeGmailServerOptions extends AuthOptions {
  email?: string;
  displayName?: string;
  /** Optional multi-mailbox config: each entry gets its own isolated mailbox routed by token or userId. */
  mailboxes?: Array<{ email: string; displayName?: string; token?: string }>;
}

const SYSTEM_LABELS: ReadonlyArray<GmailLabelRecord> = [
  { id: "INBOX", name: "INBOX", type: "system" },
  { id: "SENT", name: "SENT", type: "system" },
  { id: "TRASH", name: "TRASH", type: "system" },
  { id: "SPAM", name: "SPAM", type: "system" },
  { id: "STARRED", name: "STARRED", type: "system" },
  { id: "UNREAD", name: "UNREAD", type: "system" },
  { id: "IMPORTANT", name: "IMPORTANT", type: "system" },
  { id: "DRAFT", name: "DRAFT", type: "system" },
  { id: "CATEGORY_PERSONAL", name: "CATEGORY_PERSONAL", type: "system" },
  { id: "CATEGORY_SOCIAL", name: "CATEGORY_SOCIAL", type: "system" },
  { id: "CATEGORY_PROMOTIONS", name: "CATEGORY_PROMOTIONS", type: "system" },
  { id: "CATEGORY_UPDATES", name: "CATEGORY_UPDATES", type: "system" },
  { id: "CATEGORY_FORUMS", name: "CATEGORY_FORUMS", type: "system" },
];

export function gmailQuotaUnits(method: string, pathname: string, format: string | null): number {
  const resource = pathname.replace(/^\/gmail\/v1\/users\/[^/]+/, "");
  const light = format === "metadata" || format === "minimal";
  if (method === "GET") {
    if (/^\/threads\/[^/]+$/.test(resource)) return light ? 40 : 120;
    if (resource === "/threads") return 10;
    if (/^\/messages\/[^/]+\/attachments\/[^/]+$/.test(resource)) return 20;
    if (/^\/messages\/[^/]+$/.test(resource)) return light ? 20 : 60;
    if (resource === "/messages") return 5;
    if (resource === "/history") return 2;
    if (/^\/drafts\/[^/]+$/.test(resource)) return 10;
    if (resource === "/drafts") return 5;
    return 1;
  }
  if (resource === "/messages/batchModify" || resource === "/messages/batchDelete") return 50;
  if (resource === "/messages/send" || resource === "/drafts/send" || /^\/drafts\/[^/]+\/send$/.test(resource)) return 100;
  if (resource === "/messages/import") return 100;
  if (resource === "/messages" && method === "POST") return 25;
  if (/^\/threads\/[^/]+\/(modify|trash|untrash)$/.test(resource)) return 10;
  if (/^\/messages\/[^/]+\/(modify|trash|untrash)$/.test(resource)) return 5;
  if (/^\/threads\/[^/]+$/.test(resource) && method === "DELETE") return 20;
  if (/^\/messages\/[^/]+$/.test(resource) && method === "DELETE") return 10;
  if (resource.startsWith("/drafts")) return 10;
  return 5;
}

function jsonResponse(status: number, body: unknown): FakeHttpResponse {
  return {
    status,
    headers: { "content-type": "application/json; charset=UTF-8" },
    body: JSON.stringify(body),
  };
}

function errorResponse(status: number, message: string, reason = "invalid", statusText = "INVALID_ARGUMENT"): FakeHttpResponse {
  return jsonResponse(status, {
    error: {
      code: status,
      message,
      status: statusText,
      errors: [{ domain: "global", reason, message }],
    },
  });
}

function statusReason(status: number): string {
  switch (status) {
    case 200: return "OK";
    case 204: return "No Content";
    case 400: return "Bad Request";
    case 401: return "Unauthorized";
    case 403: return "Forbidden";
    case 404: return "Not Found";
    case 409: return "Conflict";
    case 429: return "Too Many Requests";
    case 503: return "Service Unavailable";
    default: return "Error";
  }
}

export class FakeGmailServer implements FakeHttpServerHandle {
  readonly email: string;
  readonly displayName: string;
  readonly messages = new Map<string, GmailMessageRecord>();
  readonly labels = new Map<string, GmailLabelRecord>();
  readonly drafts = new Map<string, GmailDraftRecord>();
  readonly sendAs = new Map<string, GmailSendAsRecord>();
  readonly filters = new Map<string, GmailFilterRecord>();
  readonly calls: GmailCallLog[] = [];
  readonly leakedForeignTokens: Array<{ token: string; method: string; url: string }> = [];

  vacationSettings: Record<string, unknown> = { enableAutoReply: false };
  autoForwardingSettings: Record<string, unknown> = { enabled: false };
  imapSettings: Record<string, unknown> = { enabled: true, autoExpunge: true, expungeBehavior: "archive" };
  popSettings: Record<string, unknown> = { accessWindow: "disabled", disposition: "leaveInInbox" };
  languageSettings: Record<string, unknown> = { displayLanguage: "en" };

  httpRequests = 0;
  historyId = 1000;
  minValidHistoryId = 1000;

  /** Fault injection controls */
  failNextResponses = 0;
  failResponseStatus = 503;
  failNextSubrequests = 0;
  failSubrequestStatus = 503;

  private validTokens: Set<string> | null;
  private childMailboxes = new Map<string, FakeGmailServer>();
  private tokenToMailbox = new Map<string, FakeGmailServer>();
  private history: GmailHistoryEntry[] = [];
  private nextSeq = 1;
  private nextLabelSeq = 1;
  private nextDraftSeq = 1;
  private nextFilterSeq = 1;
  private server: http.Server | null = null;
  private _address: FakeServerAddress | null = null;

  constructor(options: FakeGmailServerOptions = {}) {
    this.email = options.email ?? "user@gmail.test";
    this.displayName = options.displayName ?? "Test User";
    this.validTokens = options.validTokens ? new Set(options.validTokens) : null;

    for (const label of SYSTEM_LABELS) {
      this.labels.set(label.id, { ...label });
    }
    this.sendAs.set(this.email, {
      sendAsEmail: this.email,
      displayName: this.displayName,
      isPrimary: true,
      isDefault: true,
      treatAsAlias: false,
      verificationStatus: "accepted",
    });

    if (options.mailboxes?.length) {
      for (const mb of options.mailboxes) {
        this.addMailbox(mb);
      }
    }
  }

  /** Register an additional isolated mailbox on this server (routed by Bearer token or /users/{email}). */
  addMailbox(config: { email: string; displayName?: string; token?: string }): FakeGmailServer {
    const key = config.email.toLowerCase();
    if (key === this.email.toLowerCase()) {
      if (config.token) {
        this.tokenToMailbox.set(config.token, this);
        if (this.validTokens) this.validTokens.add(config.token);
      }
      return this;
    }
    let child = this.childMailboxes.get(key);
    if (!child) {
      child = new FakeGmailServer({ email: config.email, displayName: config.displayName });
      this.childMailboxes.set(key, child);
    }
    if (config.token) {
      this.tokenToMailbox.set(config.token, child);
      if (this.validTokens) this.validTokens.add(config.token);
    }
    return child;
  }

  getMailbox(email: string): FakeGmailServer {
    const key = email.toLowerCase();
    if (key === this.email.toLowerCase()) return this;
    const child = this.childMailboxes.get(key);
    if (!child) throw new Error(`FakeGmailServer: unknown mailbox ${email}`);
    return child;
  }

  deliverTo(
    email: string,
    options: Omit<BuildMimeOptions, "from"> & {
      from?: BuildMimeOptions["from"];
      threadId?: string;
      labelIds?: string[];
    },
  ): GmailMessageRecord {
    return this.getMailbox(email).deliver(options);
  }

  /** Inject arbitrary raw RFC 5322 bytes directly into a mailbox (useful for malformed MIME testing). */
  injectRawMessage(email: string, raw: Buffer, labelIds: string[] = ["INBOX", "UNREAD"]): GmailMessageRecord {
    const target = this.getMailbox(email);
    return target.storeRawMessage(raw, { labelIds, recordHistory: true });
  }

  get address(): FakeServerAddress | null {
    return this._address;
  }

  private allocHexId(): string {
    return (0x18e00000000000n + BigInt(this.nextSeq++)).toString(16);
  }

  private recordHistory(entry: Omit<GmailHistoryEntry, "id">): number {
    this.historyId += 1;
    this.history.push({ id: this.historyId, ...entry });
    return this.historyId;
  }

  /** Expire history older than `historyId` (triggers 404 on older startHistoryId). */
  expireHistoryBefore(historyId: number): void {
    this.minValidHistoryId = Math.max(this.minValidHistoryId, historyId);
    this.historyId = Math.max(this.historyId, this.minValidHistoryId);
    this.history = this.history.filter((h) => h.id >= this.minValidHistoryId);
  }

  /** Programmatically create a user label in the mailbox. */
  createLabel(name: string): GmailLabelRecord {
    const id = `Label_${this.nextLabelSeq++}`;
    const label: GmailLabelRecord = {
      id,
      name: name.trim(),
      type: "user",
      messageListVisibility: "show",
      labelListVisibility: "labelShow",
    };
    this.labels.set(id, label);
    return label;
  }

  /** Programmatically deliver a message into the mailbox (simulates incoming mail). */
  deliver(options: Omit<BuildMimeOptions, "from"> & {
    from?: BuildMimeOptions["from"];
    threadId?: string;
    labelIds?: string[];
  }): GmailMessageRecord {
    const raw = buildMimeMessage({
      ...options,
      from: options.from ?? "Sender <sender@example.com>",
      to: options.to ?? [this.email],
    });
    return this.storeRawMessage(raw, {
      threadId: options.threadId,
      labelIds: options.labelIds ?? ["INBOX", "UNREAD"],
      internalDate: options.date?.getTime(),
      recordHistory: true,
    });
  }

  private resolveThreadId(explicitThreadId: string | undefined, inReplyTo: string | undefined, references: string[], newMsgId: string): string {
    if (explicitThreadId) return explicitThreadId;
    const lookupIds = new Set<string>();
    if (inReplyTo) lookupIds.add(inReplyTo.trim());
    for (const ref of references) lookupIds.add(ref.trim());
    if (lookupIds.size > 0) {
      for (const existing of this.messages.values()) {
        if (lookupIds.has(existing.messageIdHeader.trim())) {
          return existing.threadId;
        }
      }
    }
    return newMsgId;
  }

  private storeRawMessage(
    raw: Buffer,
    options: {
      id?: string;
      threadId?: string;
      labelIds: string[];
      internalDate?: number;
      recordHistory: boolean;
    },
  ): GmailMessageRecord {
    const parsed = parseMimeMessage(raw);
    const id = options.id ?? this.allocHexId();
    const threadId = this.resolveThreadId(options.threadId, parsed.inReplyTo, parsed.references, id);
    const bodyText = parsed.textBody || stripHtml(parsed.htmlBody);
    const snippet = bodyText.replace(/\s+/g, " ").trim().slice(0, 160);
    const labelIds = [...new Set(options.labelIds)];
    const internalDate = options.internalDate ?? parsed.date.getTime();

    const record: GmailMessageRecord = {
      id,
      threadId,
      labelIds,
      internalDate,
      historyId: this.historyId + (options.recordHistory ? 1 : 0),
      raw,
      headers: parsed.headers,
      from: parsed.headers.find((h) => h.name.toLowerCase() === "from")?.value ?? "",
      to: parsed.headers.find((h) => h.name.toLowerCase() === "to")?.value ?? "",
      cc: parsed.headers.find((h) => h.name.toLowerCase() === "cc")?.value ?? "",
      subject: parsed.subject,
      messageIdHeader: parsed.messageId,
      ...(parsed.inReplyTo ? { inReplyTo: parsed.inReplyTo } : {}),
      references: parsed.references,
      textBody: parsed.textBody,
      htmlBody: parsed.htmlBody,
      snippet,
      attachments: parsed.attachments.map((att, idx) => ({
        ...att,
        id: `ANGjdJ_${id}_${idx + 1}`,
      })),
    };

    this.messages.set(id, record);
    if (options.recordHistory) {
      record.historyId = this.recordHistory({
        messagesAdded: [{ message: { id, threadId, labelIds: [...labelIds] } }],
      });
    }
    return record;
  }

  private modifyMessagesInternal(ids: string[], addLabelIds: string[] = [], removeLabelIds: string[] = []): GmailMessageRecord[] {
    const labelsAdded: NonNullable<GmailHistoryEntry["labelsAdded"]> = [];
    const labelsRemoved: NonNullable<GmailHistoryEntry["labelsRemoved"]> = [];
    const updated: GmailMessageRecord[] = [];

    for (const id of ids) {
      const msg = this.messages.get(id);
      if (!msg) continue;
      const toAdd = addLabelIds.filter((l) => !msg.labelIds.includes(l));
      const toRemove = removeLabelIds.filter((l) => msg.labelIds.includes(l));
      if (toAdd.length || toRemove.length) {
        msg.labelIds = [...msg.labelIds.filter((l) => !toRemove.includes(l)), ...toAdd];
        const ref = { id: msg.id, threadId: msg.threadId, labelIds: [...msg.labelIds] };
        if (toAdd.length) labelsAdded.push({ message: ref, labelIds: toAdd });
        if (toRemove.length) labelsRemoved.push({ message: ref, labelIds: toRemove });
      }
      updated.push(msg);
    }

    if (labelsAdded.length || labelsRemoved.length) {
      const hid = this.recordHistory({
        ...(labelsAdded.length ? { labelsAdded } : {}),
        ...(labelsRemoved.length ? { labelsRemoved } : {}),
      });
      for (const msg of updated) msg.historyId = hid;
    }
    return updated;
  }

  private deleteMessagesInternal(ids: string[]): void {
    const deleted: NonNullable<GmailHistoryEntry["messagesDeleted"]> = [];
    for (const id of ids) {
      const msg = this.messages.get(id);
      if (!msg) continue;
      this.messages.delete(id);
      // Remove any draft referencing this message
      for (const [draftId, draft] of this.drafts.entries()) {
        if (draft.messageId === id) this.drafts.delete(draftId);
      }
      deleted.push({ message: { id: msg.id, threadId: msg.threadId, labelIds: [...msg.labelIds] } });
    }
    if (deleted.length) {
      this.recordHistory({ messagesDeleted: deleted });
    }
  }

  private threadMessages(threadId: string): GmailMessageRecord[] {
    return [...this.messages.values()]
      .filter((m) => m.threadId === threadId)
      .sort((a, b) => a.internalDate - b.internalDate);
  }

  private allThreadIds(): string[] {
    return [...new Set([...this.messages.values()].map((m) => m.threadId))];
  }

  private formatMessage(msg: GmailMessageRecord, format: string, metadataHeaders: string[] = []): Record<string, unknown> {
    const base: Record<string, unknown> = {
      id: msg.id,
      threadId: msg.threadId,
      labelIds: [...msg.labelIds],
      snippet: msg.snippet,
      historyId: String(msg.historyId),
      internalDate: String(msg.internalDate),
      sizeEstimate: msg.raw.length,
    };

    if (format === "minimal") return base;
    if (format === "raw") {
      return { ...base, raw: toBase64Url(msg.raw) };
    }

    const filteredHeaders =
      format === "metadata" && metadataHeaders.length > 0
        ? msg.headers.filter((h) => metadataHeaders.some((wanted) => wanted.toLowerCase() === h.name.toLowerCase()))
        : msg.headers;

    const hasAttachments = msg.attachments.length > 0;
    const hasBothBodies = Boolean(msg.textBody) && Boolean(msg.htmlBody);
    const rootMimeType = hasAttachments
      ? "multipart/mixed"
      : hasBothBodies
        ? "multipart/alternative"
        : msg.htmlBody
          ? "text/html"
          : "text/plain";

    if (format === "metadata") {
      return {
        ...base,
        payload: {
          partId: "",
          mimeType: rootMimeType,
          filename: "",
          headers: filteredHeaders,
        },
      };
    }

    // format === "full"
    const textPart = msg.textBody
      ? {
          partId: "0.0",
          mimeType: "text/plain",
          filename: "",
          headers: [{ name: "Content-Type", value: 'text/plain; charset="UTF-8"' }],
          body: { size: Buffer.byteLength(msg.textBody, "utf8"), data: toBase64Url(msg.textBody) },
        }
      : null;
    const htmlPart = msg.htmlBody
      ? {
          partId: textPart ? "0.1" : "0.0",
          mimeType: "text/html",
          filename: "",
          headers: [{ name: "Content-Type", value: 'text/html; charset="UTF-8"' }],
          body: { size: Buffer.byteLength(msg.htmlBody, "utf8"), data: toBase64Url(msg.htmlBody) },
        }
      : null;

    if (!hasAttachments && !hasBothBodies) {
      const content = msg.htmlBody || msg.textBody;
      return {
        ...base,
        payload: {
          partId: "",
          mimeType: rootMimeType,
          filename: "",
          headers: msg.headers,
          body: { size: Buffer.byteLength(content, "utf8"), data: toBase64Url(content) },
        },
      };
    }

    const bodyParts = [textPart, htmlPart].filter((p): p is NonNullable<typeof p> => p !== null);
    const parts: unknown[] = hasAttachments
      ? [
          {
            partId: "0",
            mimeType: bodyParts.length > 1 ? "multipart/alternative" : (bodyParts[0]?.mimeType ?? "text/plain"),
            filename: "",
            headers: [],
            body: { size: 0 },
            ...(bodyParts.length > 1 ? { parts: bodyParts } : bodyParts[0] ? { body: bodyParts[0].body } : {}),
          },
          ...msg.attachments.map((att, i) => ({
            partId: String(i + 1),
            mimeType: att.contentType,
            filename: att.filename,
            headers: [
              { name: "Content-Type", value: `${att.contentType}; name="${att.filename}"` },
              { name: "Content-Disposition", value: `${att.isInline ? "inline" : "attachment"}; filename="${att.filename}"` },
              ...(att.contentId ? [{ name: "Content-ID", value: `<${att.contentId}>` }] : []),
            ],
            body: { size: att.content.length, attachmentId: att.id },
          })),
        ]
      : bodyParts;

    return {
      ...base,
      payload: {
        partId: "",
        mimeType: rootMimeType,
        filename: "",
        headers: msg.headers,
        body: { size: 0 },
        parts,
      },
    };
  }

  private formatLabel(label: GmailLabelRecord): Record<string, unknown> {
    let messagesTotal = 0;
    let messagesUnread = 0;
    const threads = new Set<string>();
    const unreadThreads = new Set<string>();

    for (const msg of this.messages.values()) {
      if (msg.labelIds.includes(label.id)) {
        messagesTotal += 1;
        threads.add(msg.threadId);
        if (msg.labelIds.includes("UNREAD")) {
          messagesUnread += 1;
          unreadThreads.add(msg.threadId);
        }
      }
    }

    return {
      id: label.id,
      name: label.name,
      type: label.type,
      ...(label.messageListVisibility ? { messageListVisibility: label.messageListVisibility } : {}),
      ...(label.labelListVisibility ? { labelListVisibility: label.labelListVisibility } : {}),
      ...(label.color ? { color: label.color } : {}),
      messagesTotal,
      messagesUnread,
      threadsTotal: threads.size,
      threadsUnread: unreadThreads.size,
    };
  }

  private matchesQuery(msg: GmailMessageRecord, q: string | null): boolean {
    if (!q || !q.trim()) return true;
    const tokens = q.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
    for (const rawToken of tokens) {
      const negated = rawToken.startsWith("-");
      const token = negated ? rawToken.slice(1) : rawToken;
      const matched = this.matchesSingleTerm(msg, token);
      if (negated ? matched : !matched) return false;
    }
    return true;
  }

  private matchesSingleTerm(msg: GmailMessageRecord, token: string): boolean {
    const colon = token.indexOf(":");
    if (colon > 0) {
      const op = token.slice(0, colon).toLowerCase();
      const val = token.slice(colon + 1).replace(/^"(.*)"$/, "$1");
      const valLower = val.toLowerCase();
      switch (op) {
        case "from":
          return msg.from.toLowerCase().includes(valLower);
        case "to":
          return msg.to.toLowerCase().includes(valLower);
        case "cc":
          return msg.cc.toLowerCase().includes(valLower);
        case "subject":
          return msg.subject.toLowerCase().includes(valLower);
        case "is":
          if (valLower === "unread") return msg.labelIds.includes("UNREAD");
          if (valLower === "read") return !msg.labelIds.includes("UNREAD");
          if (valLower === "starred") return msg.labelIds.includes("STARRED");
          if (valLower === "important") return msg.labelIds.includes("IMPORTANT");
          return true;
        case "has":
          if (valLower === "attachment") return msg.attachments.length > 0;
          return true;
        case "in":
        case "label": {
          if (valLower === "anywhere") return true;
          const upper = val.toUpperCase();
          if (msg.labelIds.includes(upper) || msg.labelIds.includes(val)) return true;
          const labelByName = [...this.labels.values()].find((l) => l.name.toLowerCase() === valLower);
          return labelByName ? msg.labelIds.includes(labelByName.id) : false;
        }
        case "after": {
          const ts = this.parseDateToken(val);
          return ts !== null ? msg.internalDate >= ts : true;
        }
        case "before": {
          const ts = this.parseDateToken(val);
          return ts !== null ? msg.internalDate < ts : true;
        }
        case "rfc822msgid":
          return msg.messageIdHeader.toLowerCase().includes(valLower);
        default:
          return true;
      }
    }
    const needle = token.replace(/^"(.*)"$/, "$1").toLowerCase();
    return (
      msg.subject.toLowerCase().includes(needle) ||
      msg.from.toLowerCase().includes(needle) ||
      msg.to.toLowerCase().includes(needle) ||
      msg.textBody.toLowerCase().includes(needle) ||
      msg.htmlBody.toLowerCase().includes(needle)
    );
  }

  private parseDateToken(val: string): number | null {
    if (/^\d+$/.test(val)) return Number(val) * 1000;
    const m = val.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
    if (!m) return null;
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }

  private checkAuth(headers: Record<string, string>): FakeHttpResponse | null {
    if (!this.validTokens) return null;
    const authHeader = Object.entries(headers).find(([k]) => k.toLowerCase() === "authorization")?.[1] ?? "";
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match || !this.validTokens.has(match[1]!)) {
      return errorResponse(401, "Request had invalid authentication credentials.", "authError", "UNAUTHENTICATED");
    }
    return null;
  }

  private call(method: string, pathWithQuery: string, bodyText: string, batched: boolean): FakeHttpResponse {
    const url = new URL(pathWithQuery, "https://gmail.googleapis.com");
    const resource = url.pathname.replace(/^\/gmail\/v1\/users\/[^/]+/, "");
    const format = url.searchParams.get("format");
    const metadataHeaders = url.searchParams.getAll("metadataHeaders");

    this.calls.push({
      method,
      path: url.pathname + url.search,
      units: gmailQuotaUnits(method, url.pathname, format),
      batched,
    });

    // --- Profile ---
    if (method === "GET" && resource === "/profile") {
      return jsonResponse(200, {
        emailAddress: this.email,
        messagesTotal: this.messages.size,
        threadsTotal: this.allThreadIds().length,
        historyId: String(this.historyId),
      });
    }

    // --- Labels ---
    if (resource === "/labels") {
      if (method === "GET") {
        return jsonResponse(200, {
          labels: [...this.labels.values()].map((l) => ({
            id: l.id,
            name: l.name,
            type: l.type,
            ...(l.messageListVisibility ? { messageListVisibility: l.messageListVisibility } : {}),
            ...(l.labelListVisibility ? { labelListVisibility: l.labelListVisibility } : {}),
            ...(l.color ? { color: l.color } : {}),
          })),
        });
      }
      if (method === "POST") {
        const input = JSON.parse(bodyText || "{}") as Partial<GmailLabelRecord>;
        if (!input.name?.trim()) return errorResponse(400, "Label name is required");
        if ([...this.labels.values()].some((l) => l.name.toLowerCase() === input.name!.trim().toLowerCase())) {
          return errorResponse(409, "Label name exists or conflicts", "conflict", "ALREADY_EXISTS");
        }
        const id = `Label_${this.nextLabelSeq++}`;
        const label: GmailLabelRecord = {
          id,
          name: input.name.trim(),
          type: "user",
          messageListVisibility: input.messageListVisibility ?? "show",
          labelListVisibility: input.labelListVisibility ?? "labelShow",
          ...(input.color ? { color: input.color } : {}),
        };
        this.labels.set(id, label);
        return jsonResponse(200, this.formatLabel(label));
      }
    }

    let match = resource.match(/^\/labels\/([^/]+)$/);
    if (match) {
      const labelId = decodeURIComponent(match[1]!);
      const label = this.labels.get(labelId);
      if (!label) return errorResponse(404, "Requested entity was not found.", "notFound", "NOT_FOUND");
      if (method === "GET") return jsonResponse(200, this.formatLabel(label));
      if (method === "PUT" || method === "PATCH") {
        if (label.type === "system") return errorResponse(400, "Cannot modify system label");
        const input = JSON.parse(bodyText || "{}") as Partial<GmailLabelRecord>;
        if (input.name !== undefined) label.name = input.name;
        if (input.messageListVisibility !== undefined) label.messageListVisibility = input.messageListVisibility;
        if (input.labelListVisibility !== undefined) label.labelListVisibility = input.labelListVisibility;
        if (input.color !== undefined) label.color = input.color;
        return jsonResponse(200, this.formatLabel(label));
      }
      if (method === "DELETE") {
        if (label.type === "system") return errorResponse(400, "Cannot delete system label");
        this.labels.delete(labelId);
        const affectedIds = [...this.messages.values()]
          .filter((m) => m.labelIds.includes(labelId))
          .map((m) => m.id);
        if (affectedIds.length) this.modifyMessagesInternal(affectedIds, [], [labelId]);
        return { status: 204, headers: {}, body: "" };
      }
    }

    // --- Messages ---
    if (resource === "/messages" && method === "GET") {
      const includeSpamTrash = url.searchParams.get("includeSpamTrash") === "true";
      const labelIds = url.searchParams.getAll("labelIds").flatMap((v) => v.split(",")).filter(Boolean);
      const q = url.searchParams.get("q");
      const max = Math.min(500, Math.max(1, Number(url.searchParams.get("maxResults") || 100)));
      const offset = Math.max(0, Number(url.searchParams.get("pageToken") || 0));

      const matched = [...this.messages.values()]
        .filter((m) => includeSpamTrash || (!m.labelIds.includes("TRASH") && !m.labelIds.includes("SPAM")) || labelIds.includes("TRASH") || labelIds.includes("SPAM"))
        .filter((m) => labelIds.every((l) => m.labelIds.includes(l)))
        .filter((m) => this.matchesQuery(m, q))
        .sort((a, b) => b.internalDate - a.internalDate);

      const page = matched.slice(offset, offset + max);
      return jsonResponse(200, {
        ...(page.length ? { messages: page.map((m) => ({ id: m.id, threadId: m.threadId })) } : {}),
        ...(offset + max < matched.length ? { nextPageToken: String(offset + max) } : {}),
        resultSizeEstimate: matched.length,
      });
    }

    if ((resource === "/messages/send" || resource === "/messages" || resource === "/messages/import") && method === "POST") {
      const input = JSON.parse(bodyText || "{}") as {
        raw?: string;
        threadId?: string;
        labelIds?: string[];
      };
      if (!input.raw) return errorResponse(400, "raw field is required");
      const rawBuf = fromBase64Url(input.raw);
      const defaultLabels = resource === "/messages/send" ? ["SENT"] : (input.labelIds ?? []);
      const stored = this.storeRawMessage(rawBuf, {
        threadId: input.threadId,
        labelIds: defaultLabels,
        recordHistory: true,
      });
      return jsonResponse(200, this.formatMessage(stored, "minimal"));
    }

    if (resource === "/messages/batchModify" && method === "POST") {
      const input = JSON.parse(bodyText || "{}") as { ids?: string[]; addLabelIds?: string[]; removeLabelIds?: string[] };
      if (!input.ids?.length || input.ids.length > 1000) {
        return errorResponse(400, "ids must contain between 1 and 1000 message IDs");
      }
      this.modifyMessagesInternal(input.ids, input.addLabelIds, input.removeLabelIds);
      return { status: 204, headers: {}, body: "" };
    }

    if (resource === "/messages/batchDelete" && method === "POST") {
      const input = JSON.parse(bodyText || "{}") as { ids?: string[] };
      if (!input.ids?.length || input.ids.length > 1000) {
        return errorResponse(400, "ids must contain between 1 and 1000 message IDs");
      }
      this.deleteMessagesInternal(input.ids);
      return { status: 204, headers: {}, body: "" };
    }

    match = resource.match(/^\/messages\/([^/]+)\/attachments\/([^/]+)$/);
    if (match && method === "GET") {
      const msg = this.messages.get(decodeURIComponent(match[1]!));
      const attId = decodeURIComponent(match[2]!);
      const att = msg?.attachments.find((a) => a.id === attId);
      if (!msg || !att) return errorResponse(404, "Attachment not found.", "notFound", "NOT_FOUND");
      return jsonResponse(200, {
        attachmentId: att.id,
        size: att.content.length,
        data: toBase64Url(att.content),
      });
    }

    match = resource.match(/^\/messages\/([^/]+)\/(modify|trash|untrash)$/);
    if (match && method === "POST") {
      const msgId = decodeURIComponent(match[1]!);
      const action = match[2]!;
      const msg = this.messages.get(msgId);
      if (!msg) return errorResponse(404, "Requested entity was not found.", "notFound", "NOT_FOUND");
      if (action === "modify") {
        const input = JSON.parse(bodyText || "{}") as { addLabelIds?: string[]; removeLabelIds?: string[] };
        this.modifyMessagesInternal([msgId], input.addLabelIds, input.removeLabelIds);
      } else if (action === "trash") {
        this.modifyMessagesInternal([msgId], ["TRASH"], ["INBOX"]);
      } else if (action === "untrash") {
        this.modifyMessagesInternal([msgId], [], ["TRASH"]);
      }
      return jsonResponse(200, this.formatMessage(msg, "minimal"));
    }

    match = resource.match(/^\/messages\/([^/]+)$/);
    if (match) {
      const msgId = decodeURIComponent(match[1]!);
      const msg = this.messages.get(msgId);
      if (!msg) return errorResponse(404, "Requested entity was not found.", "notFound", "NOT_FOUND");
      if (method === "GET") {
        return jsonResponse(200, this.formatMessage(msg, format || "full", metadataHeaders));
      }
      if (method === "DELETE") {
        this.deleteMessagesInternal([msgId]);
        return { status: 204, headers: {}, body: "" };
      }
    }

    // --- Threads ---
    if (resource === "/threads" && method === "GET") {
      const includeSpamTrash = url.searchParams.get("includeSpamTrash") === "true";
      const labelIds = url.searchParams.getAll("labelIds").flatMap((v) => v.split(",")).filter(Boolean);
      const q = url.searchParams.get("q");
      const max = Math.min(500, Math.max(1, Number(url.searchParams.get("maxResults") || 100)));
      const offset = Math.max(0, Number(url.searchParams.get("pageToken") || 0));

      const threads = this.allThreadIds()
        .map((tid) => this.threadMessages(tid))
        .filter((msgs) => msgs.length > 0)
        .filter((msgs) =>
          includeSpamTrash ||
          labelIds.includes("TRASH") ||
          labelIds.includes("SPAM") ||
          msgs.some((m) => !m.labelIds.includes("TRASH") && !m.labelIds.includes("SPAM")),
        )
        .filter((msgs) => labelIds.every((l) => msgs.some((m) => m.labelIds.includes(l))))
        .filter((msgs) => msgs.some((m) => this.matchesQuery(m, q)))
        .sort((a, b) => b[b.length - 1]!.internalDate - a[a.length - 1]!.internalDate);

      const page = threads.slice(offset, offset + max);
      return jsonResponse(200, {
        ...(page.length
          ? {
              threads: page.map((msgs) => ({
                id: msgs[0]!.threadId,
                snippet: msgs[msgs.length - 1]!.snippet,
                historyId: String(msgs[msgs.length - 1]!.historyId),
              })),
            }
          : {}),
        ...(offset + max < threads.length ? { nextPageToken: String(offset + max) } : {}),
        resultSizeEstimate: threads.length,
      });
    }

    match = resource.match(/^\/threads\/([^/]+)\/(modify|trash|untrash)$/);
    if (match && method === "POST") {
      const threadId = decodeURIComponent(match[1]!);
      const action = match[2]!;
      const msgs = this.threadMessages(threadId);
      if (!msgs.length) return errorResponse(404, "Requested entity was not found.", "notFound", "NOT_FOUND");
      const ids = msgs.map((m) => m.id);
      if (action === "modify") {
        const input = JSON.parse(bodyText || "{}") as { addLabelIds?: string[]; removeLabelIds?: string[] };
        this.modifyMessagesInternal(ids, input.addLabelIds, input.removeLabelIds);
      } else if (action === "trash") {
        this.modifyMessagesInternal(ids, ["TRASH"], ["INBOX"]);
      } else if (action === "untrash") {
        this.modifyMessagesInternal(ids, [], ["TRASH"]);
      }
      return jsonResponse(200, {
        id: threadId,
        historyId: String(this.historyId),
        messages: this.threadMessages(threadId).map((m) => this.formatMessage(m, "minimal")),
      });
    }

    match = resource.match(/^\/threads\/([^/]+)$/);
    if (match) {
      const threadId = decodeURIComponent(match[1]!);
      const msgs = this.threadMessages(threadId);
      if (!msgs.length) return errorResponse(404, "Requested entity was not found.", "notFound", "NOT_FOUND");
      if (method === "GET") {
        return jsonResponse(200, {
          id: threadId,
          historyId: String(this.historyId),
          messages: msgs.map((m) => this.formatMessage(m, format || "full", metadataHeaders)),
        });
      }
      if (method === "DELETE") {
        this.deleteMessagesInternal(msgs.map((m) => m.id));
        return { status: 204, headers: {}, body: "" };
      }
    }

    // --- Drafts ---
    if (resource === "/drafts") {
      if (method === "GET") {
        const max = Math.min(500, Math.max(1, Number(url.searchParams.get("maxResults") || 100)));
        const offset = Math.max(0, Number(url.searchParams.get("pageToken") || 0));
        const all = [...this.drafts.values()].filter((d) => this.messages.has(d.messageId));
        const page = all.slice(offset, offset + max);
        return jsonResponse(200, {
          ...(page.length
            ? {
                drafts: page.map((d) => {
                  const m = this.messages.get(d.messageId)!;
                  return { id: d.id, message: { id: m.id, threadId: m.threadId } };
                }),
              }
            : {}),
          ...(offset + max < all.length ? { nextPageToken: String(offset + max) } : {}),
          resultSizeEstimate: all.length,
        });
      }
      if (method === "POST") {
        const input = JSON.parse(bodyText || "{}") as { message?: { raw?: string; threadId?: string } };
        const rawBuf = input.message?.raw ? fromBase64Url(input.message.raw) : buildMimeMessage({ from: this.email, subject: "" });
        const stored = this.storeRawMessage(rawBuf, {
          threadId: input.message?.threadId,
          labelIds: ["DRAFT"],
          recordHistory: true,
        });
        const draftId = `r-${this.nextDraftSeq++}`;
        this.drafts.set(draftId, { id: draftId, messageId: stored.id });
        return jsonResponse(200, { id: draftId, message: this.formatMessage(stored, "minimal") });
      }
    }

    if (resource === "/drafts/send" && method === "POST") {
      const input = JSON.parse(bodyText || "{}") as { id?: string; message?: { raw?: string; threadId?: string } };
      if (!input.id) return errorResponse(400, "Draft id is required");
      return this.sendDraft(input.id, input.message?.raw, input.message?.threadId);
    }

    match = resource.match(/^\/drafts\/([^/]+)\/send$/);
    if (match && method === "POST") {
      const draftId = decodeURIComponent(match[1]!);
      const input = JSON.parse(bodyText || "{}") as { message?: { raw?: string; threadId?: string } };
      return this.sendDraft(draftId, input.message?.raw, input.message?.threadId);
    }

    match = resource.match(/^\/drafts\/([^/]+)$/);
    if (match) {
      const draftId = decodeURIComponent(match[1]!);
      const draft = this.drafts.get(draftId);
      if (!draft) return errorResponse(404, "Draft not found.", "notFound", "NOT_FOUND");
      const existing = this.messages.get(draft.messageId);
      if (!existing) return errorResponse(404, "Draft message not found.", "notFound", "NOT_FOUND");

      if (method === "GET") {
        return jsonResponse(200, { id: draftId, message: this.formatMessage(existing, format || "full", metadataHeaders) });
      }
      if (method === "PUT") {
        const input = JSON.parse(bodyText || "{}") as { message?: { raw?: string; threadId?: string } };
        const rawBuf = input.message?.raw ? fromBase64Url(input.message.raw) : existing.raw;
        this.deleteMessagesInternal([existing.id]);
        const updated = this.storeRawMessage(rawBuf, {
          threadId: input.message?.threadId ?? existing.threadId,
          labelIds: ["DRAFT"],
          recordHistory: true,
        });
        draft.messageId = updated.id;
        return jsonResponse(200, { id: draftId, message: this.formatMessage(updated, "minimal") });
      }
      if (method === "DELETE") {
        this.drafts.delete(draftId);
        this.deleteMessagesInternal([existing.id]);
        return { status: 204, headers: {}, body: "" };
      }
    }

    // --- History ---
    if (resource === "/history" && method === "GET") {
      const startRaw = url.searchParams.get("startHistoryId");
      const start = Number(startRaw);
      if (!startRaw || !Number.isFinite(start) || start <= 0) {
        return errorResponse(400, "Invalid startHistoryId");
      }
      if (start < this.minValidHistoryId) {
        return errorResponse(404, "Start history ID is too old or invalid.", "notFound", "NOT_FOUND");
      }
      const labelFilter = url.searchParams.get("labelId");
      const types = url.searchParams.getAll("historyTypes");
      const typeMap = {
        messageAdded: "messagesAdded",
        messageDeleted: "messagesDeleted",
        labelAdded: "labelsAdded",
        labelRemoved: "labelsRemoved",
      } as const;
      const wantedKeys = types.length
        ? types.map((t) => typeMap[t as keyof typeof typeMap]).filter((k): k is (typeof typeMap)[keyof typeof typeMap] => Boolean(k))
        : Object.values(typeMap);

      const records = this.history
        .filter((h) => h.id > start)
        .map((h) => {
          const out: Record<string, unknown> = { id: String(h.id) };
          const msgRefs: Array<{ id: string; threadId: string }> = [];
          for (const key of wantedKeys) {
            const entries = h[key];
            if (!entries?.length) continue;
            const filtered = labelFilter
              ? entries.filter((e) => e.message.labelIds.includes(labelFilter))
              : entries;
            if (!filtered.length) continue;
            out[key] = filtered;
            for (const e of filtered) {
              if (!msgRefs.some((r) => r.id === e.message.id)) {
                msgRefs.push({ id: e.message.id, threadId: e.message.threadId });
              }
            }
          }
          if (!msgRefs.length) return null;
          out.messages = msgRefs;
          return out;
        })
        .filter((r): r is Record<string, unknown> => r !== null);

      const max = Math.min(500, Math.max(1, Number(url.searchParams.get("maxResults") || 100)));
      const offset = Math.max(0, Number(url.searchParams.get("pageToken") || 0));
      const page = records.slice(offset, offset + max);
      return jsonResponse(200, {
        ...(page.length ? { history: page } : {}),
        historyId: String(this.historyId),
        ...(offset + max < records.length ? { nextPageToken: String(offset + max) } : {}),
      });
    }

    // --- Settings ---
    if (resource === "/settings/sendAs") {
      if (method === "GET") return jsonResponse(200, { sendAs: [...this.sendAs.values()] });
      if (method === "POST") {
        const input = JSON.parse(bodyText || "{}") as Partial<GmailSendAsRecord>;
        if (!input.sendAsEmail) return errorResponse(400, "sendAsEmail is required");
        const entry: GmailSendAsRecord = {
          sendAsEmail: input.sendAsEmail,
          displayName: input.displayName ?? "",
          ...(input.replyToAddress ? { replyToAddress: input.replyToAddress } : {}),
          ...(input.signature ? { signature: input.signature } : {}),
          isPrimary: false,
          isDefault: Boolean(input.isDefault),
          treatAsAlias: input.treatAsAlias ?? true,
          verificationStatus: "accepted",
        };
        this.sendAs.set(entry.sendAsEmail, entry);
        return jsonResponse(200, entry);
      }
    }

    match = resource.match(/^\/settings\/sendAs\/([^/]+)(\/verify)?$/);
    if (match) {
      const emailAddr = decodeURIComponent(match[1]!);
      const existing = this.sendAs.get(emailAddr);
      if (!existing) return errorResponse(404, "Send-as alias not found.", "notFound", "NOT_FOUND");
      if (match[2] === "/verify" && method === "POST") {
        existing.verificationStatus = "accepted";
        return { status: 204, headers: {}, body: "" };
      }
      if (method === "GET") return jsonResponse(200, existing);
      if (method === "PUT" || method === "PATCH") {
        const input = JSON.parse(bodyText || "{}") as Partial<GmailSendAsRecord>;
        Object.assign(existing, input, { sendAsEmail: existing.sendAsEmail, isPrimary: existing.isPrimary });
        return jsonResponse(200, existing);
      }
      if (method === "DELETE") {
        if (existing.isPrimary) return errorResponse(400, "Cannot delete primary sendAs address");
        this.sendAs.delete(emailAddr);
        return { status: 204, headers: {}, body: "" };
      }
    }

    if (resource === "/settings/vacation") {
      if (method === "GET") return jsonResponse(200, this.vacationSettings);
      if (method === "PUT") {
        this.vacationSettings = JSON.parse(bodyText || "{}") as Record<string, unknown>;
        return jsonResponse(200, this.vacationSettings);
      }
    }
    if (resource === "/settings/autoForwarding") {
      if (method === "GET") return jsonResponse(200, this.autoForwardingSettings);
      if (method === "PUT") {
        this.autoForwardingSettings = JSON.parse(bodyText || "{}") as Record<string, unknown>;
        return jsonResponse(200, this.autoForwardingSettings);
      }
    }
    if (resource === "/settings/imap") {
      if (method === "GET") return jsonResponse(200, this.imapSettings);
      if (method === "PUT") {
        this.imapSettings = JSON.parse(bodyText || "{}") as Record<string, unknown>;
        return jsonResponse(200, this.imapSettings);
      }
    }
    if (resource === "/settings/pop") {
      if (method === "GET") return jsonResponse(200, this.popSettings);
      if (method === "PUT") {
        this.popSettings = JSON.parse(bodyText || "{}") as Record<string, unknown>;
        return jsonResponse(200, this.popSettings);
      }
    }
    if (resource === "/settings/language") {
      if (method === "GET") return jsonResponse(200, this.languageSettings);
      if (method === "PUT") {
        this.languageSettings = JSON.parse(bodyText || "{}") as Record<string, unknown>;
        return jsonResponse(200, this.languageSettings);
      }
    }

    if (resource === "/settings/filters") {
      if (method === "GET") return jsonResponse(200, { filter: [...this.filters.values()] });
      if (method === "POST") {
        const input = JSON.parse(bodyText || "{}") as { criteria?: Record<string, unknown>; action?: Record<string, unknown> };
        const id = `filter_${this.nextFilterSeq++}`;
        const filter: GmailFilterRecord = { id, criteria: input.criteria ?? {}, action: input.action ?? {} };
        this.filters.set(id, filter);
        return jsonResponse(200, filter);
      }
    }
    match = resource.match(/^\/settings\/filters\/([^/]+)$/);
    if (match) {
      const id = decodeURIComponent(match[1]!);
      const filter = this.filters.get(id);
      if (!filter) return errorResponse(404, "Filter not found.", "notFound", "NOT_FOUND");
      if (method === "GET") return jsonResponse(200, filter);
      if (method === "DELETE") {
        this.filters.delete(id);
        return { status: 204, headers: {}, body: "" };
      }
    }

    return errorResponse(404, `Unsupported Gmail API route: ${method} ${resource}`, "notFound", "NOT_FOUND");
  }

  private sendDraft(draftId: string, rawOverride?: string, threadIdOverride?: string): FakeHttpResponse {
    const draft = this.drafts.get(draftId);
    if (!draft) return errorResponse(404, "Draft not found.", "notFound", "NOT_FOUND");
    const existing = this.messages.get(draft.messageId);
    if (!existing) return errorResponse(404, "Draft message not found.", "notFound", "NOT_FOUND");

    this.drafts.delete(draftId);
    const rawBuf = rawOverride ? fromBase64Url(rawOverride) : existing.raw;
    this.deleteMessagesInternal([existing.id]);
    const sent = this.storeRawMessage(rawBuf, {
      threadId: threadIdOverride ?? existing.threadId,
      labelIds: ["SENT"],
      recordHistory: true,
    });
    return jsonResponse(200, this.formatMessage(sent, "minimal"));
  }

  private handleBatch(contentType: string, body: string): FakeHttpResponse {
    const boundary = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
    const delim = boundary?.[1] ?? boundary?.[2];
    if (!delim) return errorResponse(400, "Missing multipart boundary");

    const parts = body
      .split(`--${delim}`)
      .slice(1)
      .filter((p) => !p.startsWith("--") && p.trim().length > 0);
    if (parts.length > 100) return errorResponse(400, "Batch exceeds 100 requests");

    const resBoundary = `batch_gmail_fake_${Date.now()}_${parts.length}`;
    let out = "";

    for (const rawPart of parts) {
      const part = rawPart.replace(/^\r?\n/, "");
      const sepIdx = part.search(/\r?\n\r?\n/);
      if (sepIdx < 0) continue;
      const partHeaders = part.slice(0, sepIdx);
      const contentId = partHeaders.match(/Content-ID:\s*<?([^>\r\n]+)>?/i)?.[1]?.trim() ?? "";
      const httpBlock = part.slice(sepIdx).replace(/^\r?\n\r?\n/, "");
      const lines = httpBlock.split(/\r?\n/);
      const reqLine = lines[0]?.trim() ?? "";
      const [subMethod, subPath] = reqLine.split(/\s+/);
      const blankIdx = lines.findIndex((l, idx) => idx > 0 && l.trim() === "");
      const subBody = blankIdx >= 0 ? lines.slice(blankIdx + 1).join("\n").trim() : "";

      let subRes: FakeHttpResponse;
      if (this.failNextSubrequests > 0) {
        this.failNextSubrequests -= 1;
        subRes = errorResponse(this.failSubrequestStatus, "The service is currently unavailable.", "backendError", "UNAVAILABLE");
      } else {
        subRes = this.call(subMethod ?? "GET", subPath ?? "/", subBody, true);
      }

      const subBodyStr = typeof subRes.body === "string" ? subRes.body : subRes.body.toString("utf8");
      out += `--${resBoundary}\r\n`;
      out += `Content-Type: application/http\r\n`;
      if (contentId) out += `Content-ID: <response-${contentId}>\r\n`;
      out += `\r\n`;
      out += `HTTP/1.1 ${subRes.status} ${statusReason(subRes.status)}\r\n`;
      for (const [k, v] of Object.entries(subRes.headers)) {
        out += `${k}: ${v}\r\n`;
      }
      out += `\r\n${subBodyStr}\r\n`;
    }
    out += `--${resBoundary}--\r\n`;
    return {
      status: 200,
      headers: { "content-type": `multipart/mixed; boundary=${resBoundary}` },
      body: out,
    };
  }

  /** Direct request handler (usable both by the HTTP server and in-process unit tests). */
  handle(method: string, url: string, headers: Record<string, string> = {}, body = ""): FakeHttpResponse {
    this.httpRequests += 1;

    if (this.failNextResponses > 0) {
      this.failNextResponses -= 1;
      return errorResponse(this.failResponseStatus, "The service is currently unavailable.", "backendError", "UNAVAILABLE");
    }

    // Record any Bearer token that does not belong to any registered Gmail mailbox
    const incomingAuth = Object.entries(headers).find(([k]) => k.toLowerCase() === "authorization")?.[1] ?? "";
    const incomingBearer = incomingAuth.match(/^Bearer\s+(.+)$/i)?.[1];
    if (
      incomingBearer &&
      ((this.validTokens && !this.validTokens.has(incomingBearer)) ||
        (this.tokenToMailbox.size > 0 && !this.tokenToMailbox.has(incomingBearer)))
    ) {
      this.leakedForeignTokens.push({ token: incomingBearer, method, url });
    }

    const authErr = this.checkAuth(headers);
    if (authErr) return authErr;

    // Multi-mailbox routing by Bearer token or explicit /users/{email}
    const authHeader = Object.entries(headers).find(([k]) => k.toLowerCase() === "authorization")?.[1] ?? "";
    const bearer = authHeader.match(/^Bearer\s+(.+)$/i)?.[1];
    if (bearer) {
      const byToken = this.tokenToMailbox.get(bearer);
      if (byToken && byToken !== this) {
        return byToken.handle(method, url, headers, body);
      }
    }
    const parsed = new URL(url, "https://gmail.googleapis.com");
    const userMatch = parsed.pathname.match(/^\/gmail\/v1\/users\/([^/]+)/);
    if (userMatch && userMatch[1] && userMatch[1] !== "me") {
      const byUser = this.childMailboxes.get(decodeURIComponent(userMatch[1]).toLowerCase());
      if (byUser && byUser !== this) {
        return byUser.handle(method, url, headers, body);
      }
    }

    if (parsed.pathname === "/batch/gmail/v1" && method === "POST") {
      const ct = Object.entries(headers).find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "";
      return this.handleBatch(ct, body);
    }

    return this.call(method.toUpperCase(), parsed.pathname + parsed.search, body, false);
  }

  async start(port = 0, host = "127.0.0.1"): Promise<FakeServerAddress> {
    if (this.server) return this._address!;
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string") headers[k] = v;
          else if (Array.isArray(v)) headers[k] = v.join(", ");
        }
        const response = this.handle(req.method ?? "GET", req.url ?? "/", headers, body);
        res.writeHead(response.status, response.headers);
        res.end(response.body);
      });
    });

    await new Promise<void>((resolve) => {
      this.server!.listen(port, host, () => resolve());
    });
    const addr = this.server.address() as AddressInfo;
    this._address = { host, port: addr.port, url: `http://${host}:${addr.port}` };
    return this._address;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve, reject) => {
      this.server!.close((err) => (err ? reject(err) : resolve()));
    });
    this.server = null;
    this._address = null;
  }
}
