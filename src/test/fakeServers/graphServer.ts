/**
 * Faithful in-memory Microsoft Graph Mail API v1.0 fake server.
 *
 * Implements the Microsoft Graph v1.0 Mail REST spec (https://learn.microsoft.com/en-us/graph/api/resources/mail-api-overview):
 * - Profile (/v1.0/me, /v1.0/users/{id}) & translateExchangeIds
 * - Mail folders (list, get by ID or well-known name, childFolders, create, patch, delete)
 * - Messages (list, get, $value raw MIME, create JSON/MIME draft, patch, delete, move, copy, send, sendMail JSON/MIME)
 * - Reply / Forward (createReply, createReplyAll, createForward, reply, replyAll, forward)
 * - Delta queries (/mailFolders/{id}/messages/delta & /messages/delta) with @odata.nextLink, @odata.deltaLink, @removed, 410 SyncStateNotFound
 * - Attachments (list, get, $value, create, delete)
 * - OData query parameters ($select, $filter, $orderby, $top, $skip, $count, $search, $expand=attachments) and Prefer headers
 * - JSON Batching (POST /v1.0/$batch, up to 20 sub-requests)
 */
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { buildMimeMessage, parseMimeMessage, stripHtml } from "./mime";
import type {
  AuthOptions,
  BuildMimeOptions,
  EmailAddress,
  EmailAttachment,
  EmailHeader,
  FakeHttpResponse,
  FakeHttpServerHandle,
  FakeServerAddress,
} from "./types";

export interface GraphFolderRecord {
  id: string;
  displayName: string;
  parentFolderId: string;
  wellKnownName?: string;
  isHidden: boolean;
}

export interface GraphMessageRecord {
  id: string;
  parentFolderId: string;
  conversationId: string;
  subject: string;
  bodyPreview: string;
  bodyContentType: "html" | "text";
  bodyContent: string;
  from?: EmailAddress;
  sender?: EmailAddress;
  toRecipients: EmailAddress[];
  ccRecipients: EmailAddress[];
  bccRecipients: EmailAddress[];
  replyTo: EmailAddress[];
  receivedDateTime: string;
  sentDateTime: string;
  createdDateTime: string;
  lastModifiedDateTime: string;
  isRead: boolean;
  isDraft: boolean;
  importance: "low" | "normal" | "high";
  inferenceClassification: "focused" | "other";
  flagStatus: "notFlagged" | "flagged" | "complete";
  categories: string[];
  internetMessageId: string;
  internetMessageHeaders: EmailHeader[];
  attachments: EmailAttachment[];
  raw: Buffer;
}

interface DeltaEvent {
  seq: number;
  kind: "upsert" | "deleted";
  messageId: string;
}

export interface FakeGraphServerOptions extends AuthOptions {
  email?: string;
  displayName?: string;
  userId?: string;
  /** Optional override for @odata.context / @odata.nextLink / @odata.deltaLink base URL (e.g. "https://graph.microsoft.com/v1.0"). */
  odataBaseUrl?: string;
  /** Optional multi-mailbox config routed by Bearer token or /users/{email}. */
  mailboxes?: Array<{ email: string; displayName?: string; userId?: string; token?: string }>;
}

function jsonRes(status: number, body: unknown, extraHeaders: Record<string, string> = {}): FakeHttpResponse {
  return {
    status,
    headers: {
      "content-type": "application/json; odata.metadata=minimal; charset=utf-8",
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  };
}

function graphError(status: number, code: string, message: string, extraHeaders: Record<string, string> = {}): FakeHttpResponse {
  return jsonRes(
    status,
    {
      error: {
        code,
        message,
        innerError: {
          date: new Date().toISOString(),
          "request-id": crypto.randomUUID(),
          "client-request-id": crypto.randomUUID(),
        },
      },
    },
    extraHeaders,
  );
}

function toRecipient(addr: EmailAddress): { emailAddress: { name: string; address: string } } {
  return { emailAddress: { name: addr.name ?? addr.address, address: addr.address } };
}

function fromRecipient(input: unknown): EmailAddress | undefined {
  if (!input || typeof input !== "object") return undefined;
  const ea = (input as { emailAddress?: { name?: string; address?: string } }).emailAddress;
  if (!ea?.address) return undefined;
  return ea.name ? { name: ea.name, address: ea.address } : { address: ea.address };
}

function fromRecipientList(input: unknown): EmailAddress[] {
  if (!Array.isArray(input)) return [];
  return input.map(fromRecipient).filter((x): x is EmailAddress => Boolean(x));
}

export class FakeGraphServer implements FakeHttpServerHandle {
  readonly userId: string;
  readonly email: string;
  readonly displayName: string;
  readonly folders = new Map<string, GraphFolderRecord>();
  readonly messages = new Map<string, GraphMessageRecord>();
  readonly sentMessages: GraphMessageRecord[] = [];

  /** Fault injection: return 429 with Retry-After for the next N requests. */
  rateLimitNext = 0;
  retryAfterSeconds = 5;

  private validTokens: Set<string> | null;
  private odataBaseUrlOverride: string | null;
  private childMailboxes = new Map<string, FakeGraphServer>();
  private tokenToMailbox = new Map<string, FakeGraphServer>();
  private folderDeltas = new Map<string, DeltaEvent[]>();
  private globalDeltas: DeltaEvent[] = [];
  private folderMinSeq = new Map<string, number>();
  private globalMinSeq = 0;
  private nextSeq = 1;
  private nextId = 1;
  private server: http.Server | null = null;
  private _address: FakeServerAddress | null = null;

  constructor(options: FakeGraphServerOptions = {}) {
    this.userId = options.userId ?? "user-graph-1";
    this.email = options.email ?? "user@contoso.test";
    this.displayName = options.displayName ?? "Graph User";
    this.validTokens = options.validTokens ? new Set(options.validTokens) : null;
    this.odataBaseUrlOverride = options.odataBaseUrl ? options.odataBaseUrl.replace(/\/+$/, "") : null;

    this.addFolderInternal("inbox", "Inbox", "msgfolderroot", "inbox");
    this.addFolderInternal("drafts", "Drafts", "msgfolderroot", "drafts");
    this.addFolderInternal("sentitems", "Sent Items", "msgfolderroot", "sentitems");
    this.addFolderInternal("deleteditems", "Deleted Items", "msgfolderroot", "deleteditems");
    this.addFolderInternal("junkemail", "Junk Email", "msgfolderroot", "junkemail");
    this.addFolderInternal("archive", "Archive", "msgfolderroot", "archive");
    this.addFolderInternal("outbox", "Outbox", "msgfolderroot", "outbox");

    if (options.mailboxes?.length) {
      for (const mb of options.mailboxes) {
        this.addMailbox(mb);
      }
    }
  }

  addMailbox(config: { email: string; displayName?: string; userId?: string; token?: string }): FakeGraphServer {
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
      child = new FakeGraphServer({
        email: config.email,
        displayName: config.displayName,
        userId: config.userId ?? `user-${this.childMailboxes.size + 2}`,
        ...(this.odataBaseUrlOverride ? { odataBaseUrl: this.odataBaseUrlOverride } : {}),
      });
      child._address = this._address;
      this.childMailboxes.set(key, child);
    }
    if (config.token) {
      this.tokenToMailbox.set(config.token, child);
      if (this.validTokens) this.validTokens.add(config.token);
    }
    return child;
  }

  getMailbox(email: string): FakeGraphServer {
    const key = email.toLowerCase();
    if (key === this.email.toLowerCase()) return this;
    const child = this.childMailboxes.get(key);
    if (!child) throw new Error(`FakeGraphServer: unknown mailbox ${email}`);
    return child;
  }

  deliverTo(
    email: string,
    folderIdOrWellKnown: string,
    options: Omit<BuildMimeOptions, "from"> & {
      from?: BuildMimeOptions["from"];
      isRead?: boolean;
      isDraft?: boolean;
      categories?: string[];
      flagStatus?: "notFlagged" | "flagged" | "complete";
      importance?: "low" | "normal" | "high";
      inferenceClassification?: "focused" | "other";
      conversationId?: string;
    },
  ): GraphMessageRecord {
    return this.getMailbox(email).deliver(folderIdOrWellKnown, options);
  }

  injectRawMessage(email: string, folderIdOrWellKnown: string, raw: Buffer): GraphMessageRecord {
    const target = this.getMailbox(email);
    const folder = target.resolveFolder(folderIdOrWellKnown) ?? target.resolveFolder("inbox")!;
    return target.storeFromMime(folder.id, raw, {
      isRead: false,
      isDraft: false,
      categories: [],
      flagStatus: "notFlagged",
      importance: "normal",
      inferenceClassification: "focused",
    });
  }

  get address(): FakeServerAddress | null {
    return this._address;
  }

  private baseUrl(): string {
    if (this.odataBaseUrlOverride) return this.odataBaseUrlOverride;
    return this._address ? `${this._address.url}/v1.0` : "https://graph.microsoft.com/v1.0";
  }

  private allocId(prefix: string): string {
    return `${prefix}-${String(this.nextId++).padStart(6, "0")}`;
  }

  /** Programmatically create a top-level custom mail folder in the mailbox. */
  createFolder(displayName: string): GraphFolderRecord {
    return this.addFolderInternal(this.allocId("F"), displayName.trim(), "msgfolderroot");
  }

  private addFolderInternal(
    slug: string,
    displayName: string,
    parentFolderId: string,
    wellKnownName?: string,
  ): GraphFolderRecord {
    const id = `AAMkAG_F_${slug}`;
    const folder: GraphFolderRecord = {
      id,
      displayName,
      parentFolderId,
      ...(wellKnownName ? { wellKnownName } : {}),
      isHidden: false,
    };
    this.folders.set(id, folder);
    this.folderDeltas.set(id, []);
    this.folderMinSeq.set(id, 0);
    return folder;
  }

  resolveFolder(idOrWellKnown: string): GraphFolderRecord | undefined {
    const direct = this.folders.get(idOrWellKnown);
    if (direct) return direct;
    const lower = idOrWellKnown.toLowerCase();
    for (const f of this.folders.values()) {
      if (f.wellKnownName?.toLowerCase() === lower) return f;
    }
    return undefined;
  }

  private recordDelta(folderId: string, kind: "upsert" | "deleted", messageId: string): void {
    const seq = this.nextSeq++;
    const ev: DeltaEvent = { seq, kind, messageId };
    this.globalDeltas.push(ev);
    const list = this.folderDeltas.get(folderId);
    if (list) list.push(ev);
  }

  /** Expire delta tokens for a folder (or globally if omitted) so clients receive 410 SyncStateNotFound. */
  expireDelta(folderIdOrWellKnown?: string): void {
    const cutoff = this.nextSeq++;
    if (!folderIdOrWellKnown) {
      this.globalMinSeq = cutoff;
      return;
    }
    const folder = this.resolveFolder(folderIdOrWellKnown);
    if (folder) this.folderMinSeq.set(folder.id, cutoff);
  }

  /** Deliver a message into a folder (e.g. "inbox"). */
  deliver(
    folderIdOrWellKnown: string,
    options: Omit<BuildMimeOptions, "from"> & {
      from?: BuildMimeOptions["from"];
      isRead?: boolean;
      isDraft?: boolean;
      categories?: string[];
      flagStatus?: "notFlagged" | "flagged" | "complete";
      importance?: "low" | "normal" | "high";
      inferenceClassification?: "focused" | "other";
      conversationId?: string;
    },
  ): GraphMessageRecord {
    const folder = this.resolveFolder(folderIdOrWellKnown) ?? this.resolveFolder("inbox")!;
    const raw = buildMimeMessage({
      ...options,
      from: options.from ?? "Sender <sender@example.com>",
      to: options.to ?? [this.email],
    });
    return this.storeFromMime(folder.id, raw, {
      isRead: options.isRead ?? false,
      isDraft: options.isDraft ?? false,
      categories: options.categories ?? [],
      flagStatus: options.flagStatus ?? "notFlagged",
      importance: options.importance ?? "normal",
      inferenceClassification: options.inferenceClassification ?? "focused",
      conversationId: options.conversationId,
    });
  }

  private storeFromMime(
    folderId: string,
    raw: Buffer,
    opts: {
      isRead: boolean;
      isDraft: boolean;
      categories: string[];
      flagStatus: "notFlagged" | "flagged" | "complete";
      importance: "low" | "normal" | "high";
      inferenceClassification: "focused" | "other";
      conversationId?: string;
    },
  ): GraphMessageRecord {
    const parsed = parseMimeMessage(raw);
    const id = this.allocId("AAMkAG_M");
    const iso = parsed.date.toISOString();
    const bodyText = parsed.textBody || stripHtml(parsed.htmlBody);
    const convId = opts.conversationId ?? `AAQkAG_CONV_${parsed.subject.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 20) || id}`;

    const msg: GraphMessageRecord = {
      id,
      parentFolderId: folderId,
      conversationId: convId,
      subject: parsed.subject,
      bodyPreview: bodyText.replace(/\s+/g, " ").trim().slice(0, 255),
      bodyContentType: parsed.htmlBody ? "html" : "text",
      bodyContent: parsed.htmlBody || parsed.textBody,
      from: parsed.from,
      sender: parsed.sender ?? parsed.from,
      toRecipients: parsed.to,
      ccRecipients: parsed.cc,
      bccRecipients: parsed.bcc,
      replyTo: parsed.replyTo,
      receivedDateTime: iso,
      sentDateTime: iso,
      createdDateTime: iso,
      lastModifiedDateTime: iso,
      isRead: opts.isRead,
      isDraft: opts.isDraft,
      importance: opts.importance,
      inferenceClassification: opts.inferenceClassification,
      flagStatus: opts.flagStatus,
      categories: [...opts.categories],
      internetMessageId: parsed.messageId,
      internetMessageHeaders: parsed.headers,
      attachments: parsed.attachments.map((a, idx) => ({ ...a, id: `AAMkAG_ATT_${id}_${idx + 1}` })),
      raw,
    };

    this.messages.set(id, msg);
    this.recordDelta(folderId, "upsert", id);
    return msg;
  }

  private formatFolder(f: GraphFolderRecord): Record<string, unknown> {
    const msgs = [...this.messages.values()].filter((m) => m.parentFolderId === f.id);
    const childCount = [...this.folders.values()].filter((c) => c.parentFolderId === f.id).length;
    return {
      id: f.id,
      displayName: f.displayName,
      parentFolderId: f.parentFolderId,
      childFolderCount: childCount,
      unreadItemCount: msgs.filter((m) => !m.isRead).length,
      totalItemCount: msgs.length,
      isHidden: f.isHidden,
    };
  }

  private formatAttachment(att: EmailAttachment, includeContent: boolean): Record<string, unknown> {
    return {
      "@odata.type": "#microsoft.graph.fileAttachment",
      id: att.id,
      name: att.filename,
      contentType: att.contentType,
      size: att.content.length,
      isInline: Boolean(att.isInline),
      ...(att.contentId ? { contentId: att.contentId } : {}),
      ...(includeContent ? { contentBytes: att.content.toString("base64") } : {}),
    };
  }

  private formatMessage(
    m: GraphMessageRecord,
    options: { select?: string[]; preferTextBody?: boolean; expandAttachments?: boolean } = {},
  ): Record<string, unknown> {
    const body =
      options.preferTextBody && m.bodyContentType === "html"
        ? { contentType: "text", content: stripHtml(m.bodyContent) }
        : { contentType: m.bodyContentType, content: m.bodyContent };

    const full: Record<string, unknown> = {
      id: m.id,
      createdDateTime: m.createdDateTime,
      lastModifiedDateTime: m.lastModifiedDateTime,
      receivedDateTime: m.receivedDateTime,
      sentDateTime: m.sentDateTime,
      hasAttachments: m.attachments.length > 0,
      internetMessageId: m.internetMessageId,
      internetMessageHeaders: m.internetMessageHeaders,
      subject: m.subject,
      bodyPreview: m.bodyPreview,
      importance: m.importance,
      parentFolderId: m.parentFolderId,
      conversationId: m.conversationId,
      isRead: m.isRead,
      isDraft: m.isDraft,
      inferenceClassification: m.inferenceClassification,
      categories: [...m.categories],
      body,
      ...(m.from ? { from: toRecipient(m.from) } : {}),
      ...(m.sender ? { sender: toRecipient(m.sender) } : {}),
      toRecipients: m.toRecipients.map(toRecipient),
      ccRecipients: m.ccRecipients.map(toRecipient),
      bccRecipients: m.bccRecipients.map(toRecipient),
      replyTo: m.replyTo.map(toRecipient),
      flag: { flagStatus: m.flagStatus },
      ...(options.expandAttachments
        ? { attachments: m.attachments.map((a) => this.formatAttachment(a, true)) }
        : {}),
    };

    if (!options.select?.length) return full;
    const picked: Record<string, unknown> = { id: m.id };
    for (const field of options.select) {
      if (field in full) picked[field] = full[field];
    }
    return picked;
  }

  private applyFilter(messages: GraphMessageRecord[], filterExpr: string | null): GraphMessageRecord[] {
    if (!filterExpr?.trim()) return messages;
    const clauses = filterExpr.split(/\s+and\s+/i);
    return messages.filter((m) =>
      clauses.every((rawClause) => {
        const clause = rawClause.trim().replace(/^\(|\)$/g, "");
        const containsMatch = clause.match(/^contains\((\w+),\s*'([^']*)'\)$/i);
        if (containsMatch) {
          const field = containsMatch[1]!.toLowerCase();
          const val = containsMatch[2]!.toLowerCase();
          if (field === "subject") return m.subject.toLowerCase().includes(val);
          if (field === "bodypreview") return m.bodyPreview.toLowerCase().includes(val);
          return true;
        }
        const cmpMatch = clause.match(/^([\w/]+)\s+(eq|ne|ge|gt|le|lt)\s+(.+)$/i);
        if (!cmpMatch) return true;
        const field = cmpMatch[1]!.toLowerCase();
        const op = cmpMatch[2]!.toLowerCase();
        const rawVal = cmpMatch[3]!.trim().replace(/^'|'$/g, "");

        if (field === "isread") {
          const expected = rawVal.toLowerCase() === "true";
          return op === "eq" ? m.isRead === expected : m.isRead !== expected;
        }
        if (field === "isdraft") {
          const expected = rawVal.toLowerCase() === "true";
          return op === "eq" ? m.isDraft === expected : m.isDraft !== expected;
        }
        if (field === "hasattachments") {
          const expected = rawVal.toLowerCase() === "true";
          const actual = m.attachments.length > 0;
          return op === "eq" ? actual === expected : actual !== expected;
        }
        if (field === "receiveddatetime") {
          const actual = Date.parse(m.receivedDateTime);
          const expected = Date.parse(rawVal);
          if (Number.isNaN(expected)) return true;
          if (op === "ge") return actual >= expected;
          if (op === "gt") return actual > expected;
          if (op === "le") return actual <= expected;
          if (op === "lt") return actual < expected;
          if (op === "eq") return actual === expected;
          return actual !== expected;
        }
        if (field === "importance") {
          return op === "eq" ? m.importance === rawVal.toLowerCase() : m.importance !== rawVal.toLowerCase();
        }
        if (field === "conversationid") {
          return op === "eq" ? m.conversationId === rawVal : m.conversationId !== rawVal;
        }
        if (field === "internetmessageid") {
          return op === "eq" ? m.internetMessageId === rawVal : m.internetMessageId !== rawVal;
        }
        if (field === "from/emailaddress/address") {
          const actual = (m.from?.address ?? "").toLowerCase();
          return op === "eq" ? actual === rawVal.toLowerCase() : actual !== rawVal.toLowerCase();
        }
        return true;
      }),
    );
  }

  private applyOrderBy(messages: GraphMessageRecord[], orderBy: string | null): GraphMessageRecord[] {
    const spec = (orderBy ?? "receivedDateTime desc").trim();
    const [field = "receivedDateTime", dir = "desc"] = spec.split(/\s+/);
    const mult = dir.toLowerCase() === "asc" ? 1 : -1;
    const f = field.toLowerCase();
    return [...messages].sort((a, b) => {
      if (f === "subject") return a.subject.localeCompare(b.subject) * mult;
      return (Date.parse(a.receivedDateTime) - Date.parse(b.receivedDateTime)) * mult;
    });
  }

  private parsePrefer(headers: Record<string, string>): { preferTextBody: boolean; maxPageSize: number | null } {
    const prefer = Object.entries(headers).find(([k]) => k.toLowerCase() === "prefer")?.[1] ?? "";
    const preferTextBody = /outlook\.body-content-type\s*=\s*"?text"?/i.test(prefer);
    const pageMatch = prefer.match(/odata\.maxpagesize\s*=\s*(\d+)/i);
    return { preferTextBody, maxPageSize: pageMatch ? Number(pageMatch[1]) : null };
  }

  private createMessageFromRequest(
    folderId: string,
    headers: Record<string, string>,
    bodyText: string,
    isDraft: boolean,
  ): GraphMessageRecord {
    const ct = Object.entries(headers).find(([k]) => k.toLowerCase() === "content-type")?.[1]?.toLowerCase() ?? "";
    if (ct.includes("text/plain")) {
      const raw = Buffer.from(bodyText.trim(), "base64");
      return this.storeFromMime(folderId, raw, {
        isRead: true,
        isDraft,
        categories: [],
        flagStatus: "notFlagged",
        importance: "normal",
        inferenceClassification: "focused",
      });
    }

    const input = JSON.parse(bodyText || "{}") as Record<string, unknown>;
    const bodyObj = input.body as { contentType?: string; content?: string } | undefined;
    const isHtml = (bodyObj?.contentType ?? "text").toLowerCase() === "html";
    const to = fromRecipientList(input.toRecipients);
    const cc = fromRecipientList(input.ccRecipients);
    const bcc = fromRecipientList(input.bccRecipients);
    const attachmentsInput = Array.isArray(input.attachments) ? (input.attachments as Array<Record<string, unknown>>) : [];

    const raw = buildMimeMessage({
      from: { name: this.displayName, address: this.email },
      to,
      cc,
      bcc,
      subject: String(input.subject ?? ""),
      ...(isHtml ? { htmlBody: String(bodyObj?.content ?? "") } : { textBody: String(bodyObj?.content ?? "") }),
      attachments: attachmentsInput.map((a) => ({
        filename: String(a.name ?? "attachment"),
        contentType: String(a.contentType ?? "application/octet-stream"),
        content: Buffer.from(String(a.contentBytes ?? ""), "base64"),
        ...(a.contentId ? { contentId: String(a.contentId) } : {}),
        isInline: Boolean(a.isInline),
      })),
    });

    return this.storeFromMime(folderId, raw, {
      isRead: input.isRead !== undefined ? Boolean(input.isRead) : true,
      isDraft,
      categories: Array.isArray(input.categories) ? input.categories.map(String) : [],
      flagStatus: ((input.flag as { flagStatus?: string } | undefined)?.flagStatus as "notFlagged" | "flagged" | "complete") ?? "notFlagged",
      importance: (String(input.importance ?? "normal").toLowerCase() as "low" | "normal" | "high"),
      inferenceClassification: "focused",
    });
  }

  private handleDelta(folder: GraphFolderRecord | null, url: URL, headers: Record<string, string>): FakeHttpResponse {
    const { preferTextBody, maxPageSize } = this.parsePrefer(headers);
    const select = url.searchParams.get("$select")?.split(",").map((s) => s.trim()).filter(Boolean);
    const pageSize = Math.max(1, maxPageSize ?? Number(url.searchParams.get("$top") || 25));
    const deltaToken = url.searchParams.get("$deltatoken");
    const skipToken = url.searchParams.get("$skiptoken");
    const filter = url.searchParams.get("$filter");

    const scopeKey = folder ? folder.id : "global";
    const basePath = folder
      ? `${this.baseUrl()}/me/mailFolders/${encodeURIComponent(folder.id)}/messages/delta`
      : `${this.baseUrl()}/me/messages/delta`;

    if (deltaToken) {
      const m = deltaToken.match(/^delta:([^:]+):(\d+)$/);
      if (!m || m[1] !== scopeKey) {
        return graphError(410, "SyncStateNotFound", "The sync state generation is not found or expired.");
      }
      const sinceSeq = Number(m[2]);
      const minSeq = folder ? (this.folderMinSeq.get(folder.id) ?? 0) : this.globalMinSeq;
      if (sinceSeq < minSeq) {
        return graphError(410, "SyncStateNotFound", "The sync state generation is not found or expired.");
      }

      const log = (folder ? this.folderDeltas.get(folder.id) : this.globalDeltas) ?? [];
      const changes = log.filter((e) => e.seq > sinceSeq);
      // Coalesce latest event per messageId
      const latest = new Map<string, DeltaEvent>();
      for (const ev of changes) latest.set(ev.messageId, ev);
      const coalesced = [...latest.values()];

      const value = coalesced.map((ev) => {
        if (ev.kind === "deleted") {
          return { id: ev.messageId, "@removed": { reason: "deleted" } };
        }
        const msg = this.messages.get(ev.messageId);
        if (!msg || (folder && msg.parentFolderId !== folder.id)) {
          return { id: ev.messageId, "@removed": { reason: "deleted" } };
        }
        return this.formatMessage(msg, { select, preferTextBody });
      });

      const nextSeq = changes.length > 0 ? changes[changes.length - 1]!.seq : Math.max(sinceSeq, this.nextSeq - 1);
      return jsonRes(200, {
        "@odata.context": `${this.baseUrl()}/$metadata#Collection(message)`,
        "@odata.deltaLink": `${basePath}?$deltatoken=${encodeURIComponent(`delta:${scopeKey}:${nextSeq}`)}`,
        value,
      });
    }

    // Initial or paginated snapshot sync
    const offset = skipToken ? Math.max(0, Number(skipToken.replace(/^skip:/, ""))) : 0;
    const all = this.applyFilter(
      [...this.messages.values()]
        .filter((m) => !folder || m.parentFolderId === folder.id)
        .sort((a, b) => Date.parse(b.receivedDateTime) - Date.parse(a.receivedDateTime)),
      filter,
    );
    const page = all.slice(offset, offset + pageSize);
    const hasMore = offset + page.length < all.length;

    const result: Record<string, unknown> = {
      "@odata.context": `${this.baseUrl()}/$metadata#Collection(message)`,
      value: page.map((m) => this.formatMessage(m, { select, preferTextBody })),
    };
    if (hasMore) {
      result["@odata.nextLink"] = `${basePath}?$skiptoken=${encodeURIComponent(`skip:${offset + page.length}`)}${select?.length ? `&$select=${encodeURIComponent(select.join(","))}` : ""}`;
    } else {
      result["@odata.deltaLink"] = `${basePath}?$deltatoken=${encodeURIComponent(`delta:${scopeKey}:${this.nextSeq - 1}`)}`;
    }
    return jsonRes(200, result);
  }

  private route(method: string, urlStr: string, headers: Record<string, string>, bodyText: string): FakeHttpResponse {
    const url = new URL(urlStr, this.baseUrl());
    // Normalize /v1.0/users/{id}/... -> /me/...
    const rawPath = url.pathname
      .replace(/^\/v1\.0/, "")
      .replace(/^\/users\/[^/]+/, "/me");

    // --- Profile ---
    if (method === "GET" && (rawPath === "/me" || rawPath === "/me/")) {
      return jsonRes(200, {
        "@odata.context": `${this.baseUrl()}/$metadata#users/$entity`,
        id: this.userId,
        displayName: this.displayName,
        mail: this.email,
        userPrincipalName: this.email,
      });
    }

    // --- translateExchangeIds ---
    if (method === "POST" && rawPath === "/me/translateExchangeIds") {
      const input = JSON.parse(bodyText || "{}") as { inputIds?: string[] };
      const value = (input.inputIds ?? []).map((sourceId) => ({
        sourceId,
        targetId: sourceId.replace(/\+/g, "-").replace(/\//g, "_"),
      }));
      return jsonRes(200, { value });
    }

    // --- sendMail ---
    if (method === "POST" && rawPath === "/me/sendMail") {
      const ct = Object.entries(headers).find(([k]) => k.toLowerCase() === "content-type")?.[1]?.toLowerCase() ?? "";
      const sentFolder = this.resolveFolder("sentitems")!;
      if (ct.includes("text/plain")) {
        const msg = this.createMessageFromRequest(sentFolder.id, headers, bodyText, false);
        this.sentMessages.push(msg);
        return { status: 202, headers: {}, body: "" };
      }
      const input = JSON.parse(bodyText || "{}") as { message?: Record<string, unknown>; saveToSentItems?: boolean };
      const save = input.saveToSentItems !== false;
      const msg = this.createMessageFromRequest(sentFolder.id, { "content-type": "application/json" }, JSON.stringify(input.message ?? {}), false);
      this.sentMessages.push(msg);
      if (!save) {
        this.messages.delete(msg.id);
      }
      return { status: 202, headers: {}, body: "" };
    }

    // --- Mail Folders ---
    if (rawPath === "/me/mailFolders") {
      if (method === "GET") {
        const top = Math.max(1, Number(url.searchParams.get("$top") || 100));
        const skip = Math.max(0, Number(url.searchParams.get("$skip") || 0));
        const topLevel = [...this.folders.values()].filter((f) => f.parentFolderId === "msgfolderroot");
        const page = topLevel.slice(skip, skip + top);
        return jsonRes(200, {
          "@odata.context": `${this.baseUrl()}/$metadata#users('${this.userId}')/mailFolders`,
          ...(url.searchParams.get("$count") === "true" ? { "@odata.count": topLevel.length } : {}),
          value: page.map((f) => this.formatFolder(f)),
        });
      }
      if (method === "POST") {
        const input = JSON.parse(bodyText || "{}") as { displayName?: string };
        if (!input.displayName?.trim()) return graphError(400, "ErrorInvalidRequest", "displayName is required");
        const created = this.addFolderInternal(this.allocId("F"), input.displayName.trim(), "msgfolderroot");
        return jsonRes(201, this.formatFolder(created));
      }
    }

    // Folder delta: /me/mailFolders/{id}/messages/delta or /me/mailFolders('{id}')/messages/delta
    let match = rawPath.match(/^\/me\/mailFolders(?:\('([^']+)'\)|\/([^/]+))\/messages\/delta$/);
    if (match && method === "GET") {
      const fid = decodeURIComponent(match[1] ?? match[2] ?? "");
      const folder = this.resolveFolder(fid);
      if (!folder) return graphError(404, "ErrorFolderNotFound", "The specified folder could not be found.");
      return this.handleDelta(folder, url, headers);
    }

    if (rawPath === "/me/messages/delta" && method === "GET") {
      return this.handleDelta(null, url, headers);
    }

    // Folder childFolders
    match = rawPath.match(/^\/me\/mailFolders(?:\('([^']+)'\)|\/([^/]+))\/childFolders$/);
    if (match) {
      const fid = decodeURIComponent(match[1] ?? match[2] ?? "");
      const parent = this.resolveFolder(fid);
      if (!parent) return graphError(404, "ErrorFolderNotFound", "Parent folder not found.");
      if (method === "GET") {
        const children = [...this.folders.values()].filter((f) => f.parentFolderId === parent.id);
        return jsonRes(200, { value: children.map((f) => this.formatFolder(f)) });
      }
      if (method === "POST") {
        const input = JSON.parse(bodyText || "{}") as { displayName?: string };
        if (!input.displayName?.trim()) return graphError(400, "ErrorInvalidRequest", "displayName is required");
        const created = this.addFolderInternal(this.allocId("F"), input.displayName.trim(), parent.id);
        return jsonRes(201, this.formatFolder(created));
      }
    }

    // Folder messages list/create
    match = rawPath.match(/^\/me\/mailFolders(?:\('([^']+)'\)|\/([^/]+))\/messages$/);
    if (match) {
      const fid = decodeURIComponent(match[1] ?? match[2] ?? "");
      const folder = this.resolveFolder(fid);
      if (!folder) return graphError(404, "ErrorFolderNotFound", "Folder not found.");
      if (method === "GET") {
        return this.listMessages(folder, url, headers);
      }
      if (method === "POST") {
        const msg = this.createMessageFromRequest(folder.id, headers, bodyText, folder.wellKnownName === "drafts");
        return jsonRes(201, this.formatMessage(msg));
      }
    }

    // Folder single item
    match = rawPath.match(/^\/me\/mailFolders(?:\('([^']+)'\)|\/([^/]+))$/);
    if (match) {
      const fid = decodeURIComponent(match[1] ?? match[2] ?? "");
      const folder = this.resolveFolder(fid);
      if (!folder) return graphError(404, "ErrorFolderNotFound", "Folder not found.");
      if (method === "GET") return jsonRes(200, this.formatFolder(folder));
      if (method === "PATCH") {
        const input = JSON.parse(bodyText || "{}") as { displayName?: string };
        if (input.displayName?.trim()) folder.displayName = input.displayName.trim();
        return jsonRes(200, this.formatFolder(folder));
      }
      if (method === "DELETE") {
        if (folder.wellKnownName) return graphError(400, "ErrorCannotDeleteObject", "Cannot delete distinguished folder.");
        this.folders.delete(folder.id);
        for (const [mid, m] of this.messages.entries()) {
          if (m.parentFolderId === folder.id) {
            this.messages.delete(mid);
            this.recordDelta(folder.id, "deleted", mid);
          }
        }
        return { status: 204, headers: {}, body: "" };
      }
    }

    // --- Messages collection ---
    if (rawPath === "/me/messages") {
      if (method === "GET") return this.listMessages(null, url, headers);
      if (method === "POST") {
        const drafts = this.resolveFolder("drafts")!;
        const msg = this.createMessageFromRequest(drafts.id, headers, bodyText, true);
        return jsonRes(201, this.formatMessage(msg));
      }
    }

    // Strip optional /mailFolders/{fid} prefix for single-message routes
    const msgPath = rawPath.replace(/^\/me\/mailFolders(?:\('[^']+'\)|\/[^/]+)\/messages\//, "/me/messages/");

    // Raw MIME content of a message: GET /me/messages/{id}/$value
    match = msgPath.match(/^\/me\/messages\/([^/]+)\/\$value$/);
    if (match && method === "GET") {
      const msg = this.messages.get(decodeURIComponent(match[1]!));
      if (!msg) return graphError(404, "ErrorItemNotFound", "Message not found.");
      return { status: 200, headers: { "content-type": "text/plain; charset=utf-8" }, body: msg.raw };
    }

    // Attachments on a message
    match = msgPath.match(/^\/me\/messages\/([^/]+)\/attachments\/([^/]+)\/\$value$/);
    if (match && method === "GET") {
      const msg = this.messages.get(decodeURIComponent(match[1]!));
      const attId = decodeURIComponent(match[2]!);
      const att = msg?.attachments.find((a) => a.id === attId);
      if (!msg || !att) return graphError(404, "ErrorItemNotFound", "Attachment not found.");
      return { status: 200, headers: { "content-type": att.contentType }, body: att.content };
    }

    match = msgPath.match(/^\/me\/messages\/([^/]+)\/attachments\/([^/]+)$/);
    if (match) {
      const msg = this.messages.get(decodeURIComponent(match[1]!));
      const attId = decodeURIComponent(match[2]!);
      const att = msg?.attachments.find((a) => a.id === attId);
      if (!msg || !att) return graphError(404, "ErrorItemNotFound", "Attachment not found.");
      if (method === "GET") return jsonRes(200, this.formatAttachment(att, true));
      if (method === "DELETE") {
        msg.attachments = msg.attachments.filter((a) => a.id !== attId);
        return { status: 204, headers: {}, body: "" };
      }
    }

    match = msgPath.match(/^\/me\/messages\/([^/]+)\/attachments$/);
    if (match) {
      const msg = this.messages.get(decodeURIComponent(match[1]!));
      if (!msg) return graphError(404, "ErrorItemNotFound", "Message not found.");
      if (method === "GET") {
        return jsonRes(200, { value: msg.attachments.map((a) => this.formatAttachment(a, true)) });
      }
      if (method === "POST") {
        const input = JSON.parse(bodyText || "{}") as {
          name?: string;
          contentType?: string;
          contentBytes?: string;
          contentId?: string;
          isInline?: boolean;
        };
        const att: EmailAttachment = {
          id: this.allocId("AAMkAG_ATT"),
          filename: input.name ?? "attachment",
          contentType: input.contentType ?? "application/octet-stream",
          content: Buffer.from(input.contentBytes ?? "", "base64"),
          ...(input.contentId ? { contentId: input.contentId } : {}),
          isInline: Boolean(input.isInline),
        };
        msg.attachments.push(att);
        this.recordDelta(msg.parentFolderId, "upsert", msg.id);
        return jsonRes(201, this.formatAttachment(att, true));
      }
    }

    // Raw MIME $value
    match = msgPath.match(/^\/me\/messages\/([^/]+)\/\$value$/);
    if (match && method === "GET") {
      const msg = this.messages.get(decodeURIComponent(match[1]!));
      if (!msg) return graphError(404, "ErrorItemNotFound", "Message not found.");
      return { status: 200, headers: { "content-type": "text/plain" }, body: msg.raw };
    }

    // Message actions: move, copy, send, createReply, createReplyAll, createForward, reply, replyAll, forward
    match = msgPath.match(/^\/me\/messages\/([^/]+)\/(move|copy|send|createReply|createReplyAll|createForward|reply|replyAll|forward)$/);
    if (match && method === "POST") {
      const msg = this.messages.get(decodeURIComponent(match[1]!));
      const action = match[2]!;
      if (!msg) return graphError(404, "ErrorItemNotFound", "Message not found.");

      if (action === "move" || action === "copy") {
        const input = JSON.parse(bodyText || "{}") as { destinationId?: string };
        const dest = input.destinationId ? this.resolveFolder(input.destinationId) : undefined;
        if (!dest) return graphError(404, "ErrorFolderNotFound", "Destination folder not found.");
        const newId = this.allocId("AAMkAG_M");
        const moved: GraphMessageRecord = {
          ...msg,
          id: newId,
          parentFolderId: dest.id,
          lastModifiedDateTime: new Date().toISOString(),
          categories: [...msg.categories],
          attachments: msg.attachments.map((a) => ({ ...a })),
        };
        if (action === "move") {
          this.messages.delete(msg.id);
          this.recordDelta(msg.parentFolderId, "deleted", msg.id);
        }
        this.messages.set(newId, moved);
        this.recordDelta(dest.id, "upsert", newId);
        return jsonRes(201, this.formatMessage(moved));
      }

      if (action === "send") {
        const sentFolder = this.resolveFolder("sentitems")!;
        const oldFolder = msg.parentFolderId;
        msg.isDraft = false;
        msg.sentDateTime = new Date().toISOString();
        msg.parentFolderId = sentFolder.id;
        this.recordDelta(oldFolder, "deleted", msg.id);
        this.recordDelta(sentFolder.id, "upsert", msg.id);
        this.sentMessages.push({ ...msg });
        return { status: 202, headers: {}, body: "" };
      }

      const input = JSON.parse(bodyText || "{}") as { comment?: string; toRecipients?: unknown[] };
      const prefix = action.toLowerCase().includes("forward") ? "Fwd: " : "Re: ";
      const subject = msg.subject.startsWith(prefix) ? msg.subject : `${prefix}${msg.subject}`;
      const to =
        action.toLowerCase().includes("forward")
          ? fromRecipientList(input.toRecipients)
          : msg.from
            ? [msg.from]
            : [];
      const cc = action.toLowerCase().includes("replyall") ? msg.ccRecipients : [];
      const isCreateDraft = action.startsWith("create");
      const targetFolder = this.resolveFolder(isCreateDraft ? "drafts" : "sentitems")!;
      const raw = buildMimeMessage({
        from: { name: this.displayName, address: this.email },
        to,
        cc,
        subject,
        inReplyTo: msg.internetMessageId,
        references: [msg.internetMessageId],
        textBody: `${input.comment ?? ""}\n\n${msg.bodyPreview}`.trim(),
      });
      const created = this.storeFromMime(targetFolder.id, raw, {
        isRead: true,
        isDraft: isCreateDraft,
        categories: [],
        flagStatus: "notFlagged",
        importance: "normal",
        inferenceClassification: "focused",
        conversationId: msg.conversationId,
      });
      if (isCreateDraft) {
        return jsonRes(201, this.formatMessage(created));
      }
      this.sentMessages.push(created);
      return { status: 202, headers: {}, body: "" };
    }

    // Single message GET / PATCH / DELETE
    match = msgPath.match(/^\/me\/messages\/([^/]+)$/);
    if (match) {
      const msg = this.messages.get(decodeURIComponent(match[1]!));
      if (!msg) return graphError(404, "ErrorItemNotFound", "Message not found.");
      if (method === "GET") {
        const { preferTextBody } = this.parsePrefer(headers);
        const select = url.searchParams.get("$select")?.split(",").map((s) => s.trim()).filter(Boolean);
        const expandAttachments = (url.searchParams.get("$expand") ?? "").toLowerCase().includes("attachments");
        return jsonRes(200, this.formatMessage(msg, { select, preferTextBody, expandAttachments }));
      }
      if (method === "PATCH") {
        const patch = JSON.parse(bodyText || "{}") as Record<string, unknown>;
        if (typeof patch.isRead === "boolean") msg.isRead = patch.isRead;
        if (typeof patch.subject === "string") msg.subject = patch.subject;
        if (typeof patch.importance === "string") msg.importance = patch.importance.toLowerCase() as "low" | "normal" | "high";
        if (typeof patch.inferenceClassification === "string") {
          msg.inferenceClassification = patch.inferenceClassification.toLowerCase() as "focused" | "other";
        }
        if (Array.isArray(patch.categories)) msg.categories = patch.categories.map(String);
        if (patch.flag && typeof patch.flag === "object") {
          const fs = (patch.flag as { flagStatus?: string }).flagStatus;
          if (fs === "notFlagged" || fs === "flagged" || fs === "complete") msg.flagStatus = fs;
        }
        if (patch.body && typeof patch.body === "object") {
          const b = patch.body as { contentType?: string; content?: string };
          if (b.contentType) msg.bodyContentType = b.contentType.toLowerCase() === "html" ? "html" : "text";
          if (b.content !== undefined) {
            msg.bodyContent = b.content;
            msg.bodyPreview = (msg.bodyContentType === "html" ? stripHtml(b.content) : b.content).slice(0, 255);
          }
        }
        if (Array.isArray(patch.toRecipients)) msg.toRecipients = fromRecipientList(patch.toRecipients);
        if (Array.isArray(patch.ccRecipients)) msg.ccRecipients = fromRecipientList(patch.ccRecipients);
        if (Array.isArray(patch.bccRecipients)) msg.bccRecipients = fromRecipientList(patch.bccRecipients);
        msg.lastModifiedDateTime = new Date().toISOString();
        this.recordDelta(msg.parentFolderId, "upsert", msg.id);
        return jsonRes(200, this.formatMessage(msg));
      }
      if (method === "DELETE") {
        this.messages.delete(msg.id);
        this.recordDelta(msg.parentFolderId, "deleted", msg.id);
        return { status: 204, headers: {}, body: "" };
      }
    }

    return graphError(404, "ResourceNotFound", `Unsupported Microsoft Graph route: ${method} ${rawPath}`);
  }

  private listMessages(folder: GraphFolderRecord | null, url: URL, headers: Record<string, string>): FakeHttpResponse {
    const { preferTextBody, maxPageSize } = this.parsePrefer(headers);
    const select = url.searchParams.get("$select")?.split(",").map((s) => s.trim()).filter(Boolean);
    const expandAttachments = (url.searchParams.get("$expand") ?? "").toLowerCase().includes("attachments");
    const search = url.searchParams.get("$search")?.replace(/^"|"$/g, "").trim().toLowerCase();
    const filter = url.searchParams.get("$filter");
    const orderBy = url.searchParams.get("$orderby");
    const top = Math.max(1, Number(url.searchParams.get("$top") || maxPageSize || 25));
    const skip = Math.max(0, Number(url.searchParams.get("$skip") || 0));

    let items = [...this.messages.values()].filter((m) => !folder || m.parentFolderId === folder.id);
    items = this.applyFilter(items, filter);
    if (search) {
      items = items.filter(
        (m) =>
          m.subject.toLowerCase().includes(search) ||
          m.bodyPreview.toLowerCase().includes(search) ||
          (m.from?.address.toLowerCase().includes(search) ?? false),
      );
    }
    items = this.applyOrderBy(items, orderBy);

    const page = items.slice(skip, skip + top);
    const nextSkip = skip + page.length;
    const basePath = folder
      ? `${this.baseUrl()}/me/mailFolders/${encodeURIComponent(folder.id)}/messages`
      : `${this.baseUrl()}/me/messages`;

    const res: Record<string, unknown> = {
      "@odata.context": `${this.baseUrl()}/$metadata#users('${this.userId}')/messages`,
      ...(url.searchParams.get("$count") === "true" ? { "@odata.count": items.length } : {}),
      value: page.map((m) => this.formatMessage(m, { select, preferTextBody, expandAttachments })),
    };
    if (nextSkip < items.length) {
      const nextParams = new URLSearchParams(url.searchParams);
      nextParams.set("$skip", String(nextSkip));
      nextParams.set("$top", String(top));
      res["@odata.nextLink"] = `${basePath}?${nextParams.toString()}`;
    }
    return jsonRes(200, res);
  }

  private handleBatch(bodyText: string, parentHeaders: Record<string, string>): FakeHttpResponse {
    const input = JSON.parse(bodyText || "{}") as {
      requests?: Array<{
        id: string;
        method: string;
        url: string;
        headers?: Record<string, string>;
        body?: unknown;
      }>;
    };
    const reqs = input.requests ?? [];
    if (reqs.length > 20) {
      return graphError(400, "InvalidBatchRequest", "Batch request cannot contain more than 20 individual requests.");
    }

    const responses = reqs.map((sub) => {
      const subHeaders = { ...parentHeaders, ...(sub.headers ?? {}) };
      const subBody =
        sub.body === undefined
          ? ""
          : typeof sub.body === "string"
            ? sub.body
            : JSON.stringify(sub.body);
      const subPath = sub.url.startsWith("/v1.0") ? sub.url : `/v1.0${sub.url.startsWith("/") ? "" : "/"}${sub.url}`;
      const res = this.route(sub.method.toUpperCase(), subPath, subHeaders, subBody);
      let parsedBody: unknown = undefined;
      if (typeof res.body === "string" && res.body.length > 0) {
        try {
          parsedBody = JSON.parse(res.body);
        } catch {
          parsedBody = res.body;
        }
      }
      return {
        id: sub.id,
        status: res.status,
        headers: res.headers,
        ...(parsedBody !== undefined ? { body: parsedBody } : {}),
      };
    });

    return jsonRes(200, { responses });
  }

  handle(method: string, urlStr: string, headers: Record<string, string> = {}, body = ""): FakeHttpResponse {
    if (this.rateLimitNext > 0) {
      this.rateLimitNext -= 1;
      return graphError(429, "TooManyRequests", "Mailbox concurrency limit exceeded.", {
        "Retry-After": String(this.retryAfterSeconds),
      });
    }

    const auth = Object.entries(headers).find(([k]) => k.toLowerCase() === "authorization")?.[1] ?? "";
    const bearer = auth.match(/^Bearer\s+(.+)$/i)?.[1];
    if (this.validTokens) {
      if (!bearer || !this.validTokens.has(bearer)) {
        return graphError(401, "InvalidAuthenticationToken", "Access token is missing or invalid.");
      }
    }

    if (bearer) {
      const byToken = this.tokenToMailbox.get(bearer);
      if (byToken && byToken !== this) {
        byToken._address = this._address;
        return byToken.handle(method, urlStr, headers, body);
      }
    }
    const url = new URL(urlStr, this.baseUrl());
    const userMatch = url.pathname.match(/^\/v1\.0\/users\/([^/]+)/);
    if (userMatch && userMatch[1]) {
      const byUser = this.childMailboxes.get(decodeURIComponent(userMatch[1]).toLowerCase());
      if (byUser && byUser !== this) {
        byUser._address = this._address;
        return byUser.handle(method, urlStr, headers, body);
      }
    }

    if (method.toUpperCase() === "POST" && (url.pathname === "/v1.0/$batch" || url.pathname === "/$batch")) {
      return this.handleBatch(body, headers);
    }
    return this.route(method.toUpperCase(), urlStr, headers, body);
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
        const response = this.handle(req.method ?? "GET", req.url ?? "/v1.0/me", headers, body);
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
