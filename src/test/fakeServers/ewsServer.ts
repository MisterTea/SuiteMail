/**
 * Faithful in-memory Microsoft Exchange Web Services (EWS) SOAP/XML fake server.
 *
 * Implements the EWS SOAP API (https://learn.microsoft.com/en-us/exchange/client-developer/web-service-reference/ews-operations-in-exchange):
 * - Endpoint: POST /EWS/Exchange.asmx
 * - Folder operations: GetFolder, FindFolder, CreateFolder, UpdateFolder, DeleteFolder, SyncFolderHierarchy
 * - Item operations: SyncFolderItems, FindItem (with CalendarView & Restriction), GetItem, CreateItem, UpdateItem, MoveItem, CopyItem, DeleteItem, SendItem
 * - Attachment operations: GetAttachment, CreateAttachment, DeleteAttachment
 * - Calendar support: CalendarItem CRUD + AcceptItem / DeclineItem / TentativelyAcceptItem meeting responses
 * - ExtendedProperty support (e.g., Focused Inbox 0x1213 / InferenceClassificationResult)
 * - Stateful SyncState tokens with Create/Update/Delete/ReadFlagChange tracking and expiration errors
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  buildMimeMessage,
  escapeXml,
  parseMimeMessage,
  unescapeXml,
} from "./mime";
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

export interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  text: string;
  children: XmlNode[];
}

/** Lightweight namespace-stripping XML parser sufficient for all EWS SOAP envelopes. */
export function parseXml(xml: string): XmlNode {
  const root: XmlNode = { name: "__root__", attrs: {}, text: "", children: [] };
  const stack: XmlNode[] = [root];
  const tokenRegex = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/)?([^\s/>]+)([^>]*?)(\/)?>|([^<]+)/g;
  let m: RegExpExecArray | null;

  while ((m = tokenRegex.exec(xml)) !== null) {
    const parent = stack[stack.length - 1]!;
    if (m[1] !== undefined) {
      parent.text += m[1];
      continue;
    }
    if (m[6] !== undefined) {
      parent.text += unescapeXml(m[6]);
      continue;
    }
    if (m[3] === undefined) continue; // comment or processing instruction

    const isClose = Boolean(m[2]);
    const rawTag = m[3];
    const localName = rawTag.includes(":") ? rawTag.slice(rawTag.indexOf(":") + 1) : rawTag;
    const rawAttrs = m[4] ?? "";
    const isSelfClosing = Boolean(m[5]);

    if (isClose) {
      if (stack.length > 1) stack.pop();
      continue;
    }

    const attrs: Record<string, string> = {};
    const attrRegex = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let am: RegExpExecArray | null;
    while ((am = attrRegex.exec(rawAttrs)) !== null) {
      const k = am[1]!;
      const localK = k.includes(":") ? k.slice(k.indexOf(":") + 1) : k;
      attrs[localK] = unescapeXml(am[2] ?? am[3] ?? "");
    }

    const node: XmlNode = { name: localName, attrs, text: "", children: [] };
    parent.children.push(node);
    if (!isSelfClosing) {
      stack.push(node);
    }
  }
  return root.children[0] ?? root;
}

function xmlChild(node: XmlNode | undefined, name: string): XmlNode | undefined {
  return node?.children.find((c) => c.name === name);
}

function xmlChildren(node: XmlNode | undefined, name: string): XmlNode[] {
  return node?.children.filter((c) => c.name === name) ?? [];
}

function xmlFind(node: XmlNode | undefined, name: string): XmlNode | undefined {
  if (!node) return undefined;
  if (node.name === name) return node;
  for (const c of node.children) {
    const found = xmlFind(c, name);
    if (found) return found;
  }
  return undefined;
}

export interface EwsExtendedProperty {
  propertyTag?: string;
  propertySetId?: string;
  distinguishedPropertySetId?: string;
  propertyName?: string;
  propertyId?: string;
  propertyType: string;
  value: string;
}

export interface EwsFolderRecord {
  id: string;
  changeKey: string;
  parentFolderId: string;
  displayName: string;
  folderClass: string;
  distinguishedName?: string;
}

export interface EwsItemRecord {
  id: string;
  changeKey: string;
  parentFolderId: string;
  itemClass: string;
  subject: string;
  bodyType: "HTML" | "Text";
  body: string;
  dateTimeReceived: string;
  dateTimeSent: string;
  dateTimeCreated: string;
  size: number;
  importance: "Low" | "Normal" | "High";
  isRead: boolean;
  isDraft: boolean;
  from?: EmailAddress;
  sender?: EmailAddress;
  toRecipients: EmailAddress[];
  ccRecipients: EmailAddress[];
  bccRecipients: EmailAddress[];
  replyTo: EmailAddress[];
  internetMessageId: string;
  inReplyTo?: string;
  references: string[];
  internetMessageHeaders: EmailHeader[];
  conversationId: string;
  categories: string[];
  flagStatus: "NotFlagged" | "Flagged" | "Complete";
  attachments: EmailAttachment[];
  extendedProperties: EwsExtendedProperty[];
  mimeContent: Buffer;
  // CalendarItem fields (when itemClass === "IPM.Appointment")
  start?: string;
  end?: string;
  location?: string;
  isAllDayEvent?: boolean;
  myResponseType?: string;
  organizer?: EmailAddress;
  requiredAttendees?: Array<{ email: EmailAddress; responseType: string }>;
}

interface FolderSyncEvent {
  seq: number;
  kind: "Create" | "Update" | "Delete" | "ReadFlagChange";
  itemId: string;
  changeKey: string;
  isRead?: boolean;
}

export interface FakeEwsServerOptions extends AuthOptions {
  email?: string;
  displayName?: string;
  /** Optional multi-mailbox config routed by Bearer token or X-AnchorMailbox header. */
  mailboxes?: Array<{ email: string; displayName?: string; token?: string }>;
}

const SOAP_NS_S = "http://schemas.xmlsoap.org/soap/envelope/";
const SOAP_NS_M = "http://schemas.microsoft.com/exchange/services/2006/messages";
const SOAP_NS_T = "http://schemas.microsoft.com/exchange/services/2006/types";

function soapWrap(bodyXml: string): FakeHttpResponse {
  const xml =
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<s:Envelope xmlns:s="${SOAP_NS_S}" xmlns:m="${SOAP_NS_M}" xmlns:t="${SOAP_NS_T}">` +
    `<s:Header><t:ServerVersionInfo MajorVersion="15" MinorVersion="20" MajorBuildNumber="7000" MinorBuildNumber="0" Version="V2_23"/></s:Header>` +
    `<s:Body>${bodyXml}</s:Body>` +
    `</s:Envelope>`;
  return {
    status: 200,
    headers: { "content-type": "text/xml; charset=utf-8" },
    body: xml,
  };
}

function soapFault(status: number, faultCode: string, faultString: string): FakeHttpResponse {
  const xml =
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<s:Envelope xmlns:s="${SOAP_NS_S}">` +
    `<s:Body><s:Fault><faultcode>${escapeXml(faultCode)}</faultcode><faultstring>${escapeXml(faultString)}</faultstring></s:Fault></s:Body>` +
    `</s:Envelope>`;
  return {
    status,
    headers: { "content-type": "text/xml; charset=utf-8" },
    body: xml,
  };
}

function mailboxXml(addr: EmailAddress): string {
  return `<t:Mailbox>${addr.name ? `<t:Name>${escapeXml(addr.name)}</t:Name>` : ""}<t:EmailAddress>${escapeXml(addr.address)}</t:EmailAddress></t:Mailbox>`;
}

function parseMailboxNode(node: XmlNode | undefined): EmailAddress | undefined {
  const mb = node?.name === "Mailbox" ? node : xmlChild(node, "Mailbox");
  if (!mb) return undefined;
  const address = xmlChild(mb, "EmailAddress")?.text.trim();
  if (!address) return undefined;
  const name = xmlChild(mb, "Name")?.text.trim();
  return name ? { name, address } : { address };
}

function parseMailboxList(node: XmlNode | undefined): EmailAddress[] {
  if (!node) return [];
  return xmlChildren(node, "Mailbox")
    .map((m) => parseMailboxNode(m))
    .filter((a): a is EmailAddress => Boolean(a));
}

export class FakeEwsServer implements FakeHttpServerHandle {
  readonly email: string;
  readonly displayName: string;
  readonly folders = new Map<string, EwsFolderRecord>();
  readonly items = new Map<string, EwsItemRecord>();
  readonly sentItems: EwsItemRecord[] = [];

  /** Fault injection: fail the next N requests with failResponseStatus. */
  failNextResponses = 0;
  failResponseStatus = 503;

  private validTokens: Set<string> | null;
  private childMailboxes = new Map<string, FakeEwsServer>();
  private tokenToMailbox = new Map<string, FakeEwsServer>();
  private folderEvents = new Map<string, FolderSyncEvent[]>();
  private folderMinSeq = new Map<string, number>();
  private nextSeq = 1;
  private nextId = 1;
  private server: http.Server | null = null;
  private _address: FakeServerAddress | null = null;

  constructor(options: FakeEwsServerOptions = {}) {
    this.email = options.email ?? "user@exchange.test";
    this.displayName = options.displayName ?? "Exchange User";
    this.validTokens = options.validTokens ? new Set(options.validTokens) : null;

    const root = this.addFolderInternal("msgfolderroot", "", "Top of Information Store", "IPF.Note", "msgfolderroot");
    this.addFolderInternal("inbox", root.id, "Inbox", "IPF.Note", "inbox");
    this.addFolderInternal("sentitems", root.id, "Sent Items", "IPF.Note", "sentitems");
    this.addFolderInternal("drafts", root.id, "Drafts", "IPF.Note", "drafts");
    this.addFolderInternal("deleteditems", root.id, "Deleted Items", "IPF.Note", "deleteditems");
    this.addFolderInternal("junkemail", root.id, "Junk Email", "IPF.Note", "junkemail");
    this.addFolderInternal("archive", root.id, "Archive", "IPF.Note", "archive");
    this.addFolderInternal("outbox", root.id, "Outbox", "IPF.Note", "outbox");
    this.addFolderInternal("calendar", root.id, "Calendar", "IPF.Appointment", "calendar");

    if (options.mailboxes?.length) {
      for (const mb of options.mailboxes) {
        this.addMailbox(mb);
      }
    }
  }

  addMailbox(config: { email: string; displayName?: string; token?: string }): FakeEwsServer {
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
      child = new FakeEwsServer({ email: config.email, displayName: config.displayName });
      this.childMailboxes.set(key, child);
    }
    if (config.token) {
      this.tokenToMailbox.set(config.token, child);
      if (this.validTokens) this.validTokens.add(config.token);
    }
    return child;
  }

  getMailbox(email: string): FakeEwsServer {
    const key = email.toLowerCase();
    if (key === this.email.toLowerCase()) return this;
    const child = this.childMailboxes.get(key);
    if (!child) throw new Error(`FakeEwsServer: unknown mailbox ${email}`);
    return child;
  }

  deliverTo(
    email: string,
    folderIdOrDistinguished: string,
    options: Omit<BuildMimeOptions, "from"> & {
      from?: BuildMimeOptions["from"];
      isRead?: boolean;
      isDraft?: boolean;
      categories?: string[];
      flagStatus?: "NotFlagged" | "Flagged" | "Complete";
      importance?: "Low" | "Normal" | "High";
      conversationId?: string;
      extendedProperties?: EwsExtendedProperty[];
    },
  ): EwsItemRecord {
    return this.getMailbox(email).deliver(folderIdOrDistinguished, options);
  }

  injectRawItem(email: string, folderIdOrDistinguished: string, raw: Buffer): EwsItemRecord {
    const target = this.getMailbox(email);
    const folder = target.resolveFolder(folderIdOrDistinguished) ?? target.resolveFolder("inbox")!;
    return target.storeItemFromMime(folder.id, raw, {
      isRead: false,
      isDraft: false,
      categories: [],
      flagStatus: "NotFlagged",
      importance: "Normal",
      extendedProperties: [],
    });
  }

  get address(): FakeServerAddress | null {
    return this._address;
  }

  private allocId(prefix: string): string {
    return `${prefix}_${String(this.nextId++).padStart(6, "0")}`;
  }

  private nextChangeKey(): string {
    return `CK_${this.nextSeq++}`;
  }

  /** Programmatically create a custom mail folder under msgfolderroot. */
  createFolder(displayName: string): EwsFolderRecord {
    const root = this.resolveFolder("msgfolderroot")!;
    return this.addFolderInternal(this.allocId("F"), root.id, displayName.trim(), "IPF.Note");
  }

  private addFolderInternal(
    id: string,
    parentFolderId: string,
    displayName: string,
    folderClass: string,
    distinguishedName?: string,
  ): EwsFolderRecord {
    const folder: EwsFolderRecord = {
      id: `AAMk_F_${id}`,
      changeKey: this.nextChangeKey(),
      parentFolderId,
      displayName,
      folderClass,
      ...(distinguishedName ? { distinguishedName } : {}),
    };
    this.folders.set(folder.id, folder);
    this.folderEvents.set(folder.id, []);
    this.folderMinSeq.set(folder.id, 0);
    return folder;
  }

  resolveFolder(idOrDistinguished: string): EwsFolderRecord | undefined {
    const direct = this.folders.get(idOrDistinguished);
    if (direct) return direct;
    const lower = idOrDistinguished.toLowerCase();
    for (const f of this.folders.values()) {
      if (f.distinguishedName?.toLowerCase() === lower) return f;
    }
    return undefined;
  }

  private resolveFolderNode(node: XmlNode | undefined): EwsFolderRecord | undefined {
    if (!node) return undefined;
    if (node.name === "DistinguishedFolderId" && node.attrs.Id) {
      return this.resolveFolder(node.attrs.Id);
    }
    if (node.name === "FolderId" && node.attrs.Id) {
      return this.resolveFolder(node.attrs.Id);
    }
    const dist = xmlChild(node, "DistinguishedFolderId");
    if (dist?.attrs.Id) return this.resolveFolder(dist.attrs.Id);
    const fid = xmlChild(node, "FolderId");
    if (fid?.attrs.Id) return this.resolveFolder(fid.attrs.Id);
    return undefined;
  }

  private recordFolderEvent(folderId: string, kind: FolderSyncEvent["kind"], itemId: string, changeKey: string, isRead?: boolean): void {
    const list = this.folderEvents.get(folderId);
    if (!list) return;
    list.push({ seq: this.nextSeq++, kind, itemId, changeKey, ...(isRead !== undefined ? { isRead } : {}) });
  }

  /** Expire sync state for a folder so older tokens return ErrorInvalidSyncStateData. */
  expireSyncState(folderIdOrDistinguished: string): void {
    const folder = this.resolveFolder(folderIdOrDistinguished);
    if (!folder) return;
    this.folderMinSeq.set(folder.id, this.nextSeq++);
  }

  /** Deliver a mail message into a folder (e.g. "inbox"). */
  deliver(
    folderIdOrDistinguished: string,
    options: Omit<BuildMimeOptions, "from"> & {
      from?: BuildMimeOptions["from"];
      isRead?: boolean;
      isDraft?: boolean;
      categories?: string[];
      flagStatus?: "NotFlagged" | "Flagged" | "Complete";
      importance?: "Low" | "Normal" | "High";
      conversationId?: string;
      extendedProperties?: EwsExtendedProperty[];
    },
  ): EwsItemRecord {
    const folder = this.resolveFolder(folderIdOrDistinguished) ?? this.resolveFolder("inbox")!;
    const raw = buildMimeMessage({
      ...options,
      from: options.from ?? "Sender <sender@example.com>",
      to: options.to ?? [this.email],
    });
    return this.storeItemFromMime(folder.id, raw, {
      isRead: options.isRead ?? false,
      isDraft: options.isDraft ?? false,
      categories: options.categories ?? [],
      flagStatus: options.flagStatus ?? "NotFlagged",
      importance: options.importance ?? "Normal",
      conversationId: options.conversationId,
      extendedProperties: options.extendedProperties ?? [],
    });
  }

  private storeItemFromMime(
    folderId: string,
    raw: Buffer,
    opts: {
      isRead: boolean;
      isDraft: boolean;
      categories: string[];
      flagStatus: "NotFlagged" | "Flagged" | "Complete";
      importance: "Low" | "Normal" | "High";
      conversationId?: string;
      extendedProperties: EwsExtendedProperty[];
    },
  ): EwsItemRecord {
    const parsed = parseMimeMessage(raw);
    const id = this.allocId("AAMk_I");
    const changeKey = this.nextChangeKey();
    const iso = parsed.date.toISOString();
    const convId = opts.conversationId ?? `AAQk_CONV_${parsed.subject.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 20) || id}`;

    const item: EwsItemRecord = {
      id,
      changeKey,
      parentFolderId: folderId,
      itemClass: "IPM.Note",
      subject: parsed.subject,
      bodyType: parsed.htmlBody ? "HTML" : "Text",
      body: parsed.htmlBody || parsed.textBody,
      dateTimeReceived: iso,
      dateTimeSent: iso,
      dateTimeCreated: iso,
      size: raw.length,
      importance: opts.importance,
      isRead: opts.isRead,
      isDraft: opts.isDraft,
      from: parsed.from,
      sender: parsed.sender ?? parsed.from,
      toRecipients: parsed.to,
      ccRecipients: parsed.cc,
      bccRecipients: parsed.bcc,
      replyTo: parsed.replyTo,
      internetMessageId: parsed.messageId,
      ...(parsed.inReplyTo ? { inReplyTo: parsed.inReplyTo } : {}),
      references: parsed.references,
      internetMessageHeaders: parsed.headers,
      conversationId: convId,
      categories: [...opts.categories],
      flagStatus: opts.flagStatus,
      attachments: parsed.attachments.map((a, idx) => ({ ...a, id: `AAMk_ATT_${id}_${idx + 1}` })),
      extendedProperties: [...opts.extendedProperties],
      mimeContent: raw,
    };

    this.items.set(id, item);
    this.recordFolderEvent(folderId, "Create", id, changeKey);
    return item;
  }

  private renderFolderXml(folder: EwsFolderRecord): string {
    const itemsInFolder = [...this.items.values()].filter((i) => i.parentFolderId === folder.id);
    const unread = itemsInFolder.filter((i) => !i.isRead).length;
    const childCount = [...this.folders.values()].filter((f) => f.parentFolderId === folder.id).length;
    const tag = folder.folderClass === "IPF.Appointment" ? "t:CalendarFolder" : "t:Folder";
    return (
      `<${tag}>` +
      `<t:FolderId Id="${escapeXml(folder.id)}" ChangeKey="${escapeXml(folder.changeKey)}"/>` +
      (folder.parentFolderId ? `<t:ParentFolderId Id="${escapeXml(folder.parentFolderId)}"/>` : "") +
      `<t:FolderClass>${escapeXml(folder.folderClass)}</t:FolderClass>` +
      `<t:DisplayName>${escapeXml(folder.displayName)}</t:DisplayName>` +
      `<t:TotalCount>${itemsInFolder.length}</t:TotalCount>` +
      `<t:ChildFolderCount>${childCount}</t:ChildFolderCount>` +
      (tag === "t:Folder" ? `<t:UnreadCount>${unread}</t:UnreadCount>` : "") +
      `</${tag}>`
    );
  }

  private renderItemXml(item: EwsItemRecord, includeMime: boolean, idOnly = false): string {
    const tag = item.itemClass === "IPM.Appointment" ? "t:CalendarItem" : "t:Message";
    if (idOnly) {
      return (
        `<${tag}>` +
        `<t:ItemId Id="${escapeXml(item.id)}" ChangeKey="${escapeXml(item.changeKey)}"/>` +
        `<t:ItemClass>${escapeXml(item.itemClass)}</t:ItemClass>` +
        `<t:DateTimeReceived>${escapeXml(item.dateTimeReceived)}</t:DateTimeReceived>` +
        `</${tag}>`
      );
    }

    let xml = `<${tag}>`;
    if (includeMime) {
      xml += `<t:MimeContent CharacterSet="UTF-8">${item.mimeContent.toString("base64")}</t:MimeContent>`;
    }
    xml += `<t:ItemId Id="${escapeXml(item.id)}" ChangeKey="${escapeXml(item.changeKey)}"/>`;
    xml += `<t:ParentFolderId Id="${escapeXml(item.parentFolderId)}"/>`;
    xml += `<t:ItemClass>${escapeXml(item.itemClass)}</t:ItemClass>`;
    xml += `<t:Subject>${escapeXml(item.subject)}</t:Subject>`;
    xml += `<t:Body BodyType="${item.bodyType}">${escapeXml(item.body)}</t:Body>`;
    if (item.attachments.length > 0) {
      xml += `<t:Attachments>`;
      for (const att of item.attachments) {
        xml +=
          `<t:FileAttachment>` +
          `<t:AttachmentId Id="${escapeXml(att.id)}"/>` +
          `<t:Name>${escapeXml(att.filename)}</t:Name>` +
          `<t:ContentType>${escapeXml(att.contentType)}</t:ContentType>` +
          (att.contentId ? `<t:ContentId>${escapeXml(att.contentId)}</t:ContentId>` : "") +
          `<t:Size>${att.content.length}</t:Size>` +
          `<t:IsInline>${att.isInline ? "true" : "false"}</t:IsInline>` +
          `</t:FileAttachment>`;
      }
      xml += `</t:Attachments>`;
    }
    xml += `<t:DateTimeReceived>${escapeXml(item.dateTimeReceived)}</t:DateTimeReceived>`;
    xml += `<t:Size>${item.size}</t:Size>`;
    if (item.categories.length > 0) {
      xml += `<t:Categories>${item.categories.map((c) => `<t:String>${escapeXml(c)}</t:String>`).join("")}</t:Categories>`;
    }
    xml += `<t:Importance>${item.importance}</t:Importance>`;
    if (item.inReplyTo) xml += `<t:InReplyTo>${escapeXml(item.inReplyTo)}</t:InReplyTo>`;
    xml += `<t:DateTimeSent>${escapeXml(item.dateTimeSent)}</t:DateTimeSent>`;
    xml += `<t:DateTimeCreated>${escapeXml(item.dateTimeCreated)}</t:DateTimeCreated>`;
    xml += `<t:HasAttachments>${item.attachments.length > 0 ? "true" : "false"}</t:HasAttachments>`;
    xml += `<t:IsDraft>${item.isDraft ? "true" : "false"}</t:IsDraft>`;
    if (item.internetMessageHeaders.length > 0) {
      xml += `<t:InternetMessageHeaders>`;
      for (const h of item.internetMessageHeaders) {
        xml += `<t:InternetMessageHeader HeaderName="${escapeXml(h.name)}">${escapeXml(h.value)}</t:InternetMessageHeader>`;
      }
      xml += `</t:InternetMessageHeaders>`;
    }
    for (const ep of item.extendedProperties) {
      const attrs = [
        ep.propertyTag ? `PropertyTag="${escapeXml(ep.propertyTag)}"` : "",
        ep.propertySetId ? `PropertySetId="${escapeXml(ep.propertySetId)}"` : "",
        ep.distinguishedPropertySetId ? `DistinguishedPropertySetId="${escapeXml(ep.distinguishedPropertySetId)}"` : "",
        ep.propertyName ? `PropertyName="${escapeXml(ep.propertyName)}"` : "",
        ep.propertyId ? `PropertyId="${escapeXml(ep.propertyId)}"` : "",
        `PropertyType="${escapeXml(ep.propertyType)}"`,
      ].filter(Boolean).join(" ");
      xml += `<t:ExtendedProperty><t:ExtendedFieldURI ${attrs}/><t:Value>${escapeXml(ep.value)}</t:Value></t:ExtendedProperty>`;
    }
    xml += `<t:ConversationId Id="${escapeXml(item.conversationId)}"/>`;
    xml += `<t:Flag><t:FlagStatus>${item.flagStatus}</t:FlagStatus></t:Flag>`;

    if (item.itemClass === "IPM.Appointment") {
      if (item.start) xml += `<t:Start>${escapeXml(item.start)}</t:Start>`;
      if (item.end) xml += `<t:End>${escapeXml(item.end)}</t:End>`;
      if (item.location) xml += `<t:Location>${escapeXml(item.location)}</t:Location>`;
      if (item.isAllDayEvent !== undefined) xml += `<t:IsAllDayEvent>${item.isAllDayEvent ? "true" : "false"}</t:IsAllDayEvent>`;
      if (item.myResponseType) xml += `<t:MyResponseType>${escapeXml(item.myResponseType)}</t:MyResponseType>`;
      if (item.organizer) xml += `<t:Organizer>${mailboxXml(item.organizer)}</t:Organizer>`;
      if (item.requiredAttendees?.length) {
        xml += `<t:RequiredAttendees>${item.requiredAttendees.map((a) => `<t:Attendee>${mailboxXml(a.email)}<t:ResponseType>${escapeXml(a.responseType)}</t:ResponseType></t:Attendee>`).join("")}</t:RequiredAttendees>`;
      }
    } else {
      if (item.sender) xml += `<t:Sender>${mailboxXml(item.sender)}</t:Sender>`;
      if (item.toRecipients.length) xml += `<t:ToRecipients>${item.toRecipients.map(mailboxXml).join("")}</t:ToRecipients>`;
      if (item.ccRecipients.length) xml += `<t:CcRecipients>${item.ccRecipients.map(mailboxXml).join("")}</t:CcRecipients>`;
      if (item.bccRecipients.length) xml += `<t:BccRecipients>${item.bccRecipients.map(mailboxXml).join("")}</t:BccRecipients>`;
      if (item.from) xml += `<t:From>${mailboxXml(item.from)}</t:From>`;
      xml += `<t:InternetMessageId>${escapeXml(item.internetMessageId)}</t:InternetMessageId>`;
      xml += `<t:IsRead>${item.isRead ? "true" : "false"}</t:IsRead>`;
      if (item.references.length) xml += `<t:References>${escapeXml(item.references.join(" "))}</t:References>`;
      if (item.replyTo.length) xml += `<t:ReplyTo>${item.replyTo.map(mailboxXml).join("")}</t:ReplyTo>`;
    }

    xml += `</${tag}>`;
    return xml;
  }

  private handleGetFolder(op: XmlNode): FakeHttpResponse {
    const idsNode = xmlChild(op, "FolderIds");
    const msgs: string[] = [];
    for (const child of idsNode?.children ?? []) {
      const folder = this.resolveFolderNode(child);
      if (!folder) {
        msgs.push(`<m:GetFolderResponseMessage ResponseClass="Error"><m:MessageText>The specified folder could not be found in the store.</m:MessageText><m:ResponseCode>ErrorFolderNotFound</m:ResponseCode></m:GetFolderResponseMessage>`);
      } else {
        msgs.push(`<m:GetFolderResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode><m:Folders>${this.renderFolderXml(folder)}</m:Folders></m:GetFolderResponseMessage>`);
      }
    }
    return soapWrap(`<m:GetFolderResponse><m:ResponseMessages>${msgs.join("")}</m:ResponseMessages></m:GetFolderResponse>`);
  }

  private handleFindFolder(op: XmlNode): FakeHttpResponse {
    const traversal = op.attrs.Traversal ?? "Shallow";
    const view = xmlChild(op, "IndexedPageFolderView");
    const maxEntries = Number(view?.attrs.MaxEntriesReturned ?? 500);
    const offset = Number(view?.attrs.Offset ?? 0);
    const parentNode = xmlChild(op, "ParentFolderIds");
    const msgs: string[] = [];

    for (const child of parentNode?.children ?? []) {
      const parent = this.resolveFolderNode(child);
      if (!parent) {
        msgs.push(`<m:FindFolderResponseMessage ResponseClass="Error"><m:ResponseCode>ErrorFolderNotFound</m:ResponseCode><m:MessageText>Parent folder not found.</m:MessageText></m:FindFolderResponseMessage>`);
        continue;
      }

      const matched: EwsFolderRecord[] = [];
      const collect = (pid: string): void => {
        for (const f of this.folders.values()) {
          if (f.parentFolderId === pid) {
            matched.push(f);
            if (traversal === "Deep") collect(f.id);
          }
        }
      };
      collect(parent.id);

      const page = matched.slice(offset, offset + maxEntries);
      const includesLast = offset + page.length >= matched.length;
      msgs.push(
        `<m:FindFolderResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode>` +
        `<m:RootFolder IndexedPagingOffset="${offset + page.length}" TotalItemsInView="${matched.length}" IncludesLastItemInRange="${includesLast ? "true" : "false"}">` +
        `<t:Folders>${page.map((f) => this.renderFolderXml(f)).join("")}</t:Folders>` +
        `</m:RootFolder></m:FindFolderResponseMessage>`,
      );
    }

    return soapWrap(`<m:FindFolderResponse><m:ResponseMessages>${msgs.join("")}</m:ResponseMessages></m:FindFolderResponse>`);
  }

  private handleCreateFolder(op: XmlNode): FakeHttpResponse {
    const parent = this.resolveFolderNode(xmlChild(op, "ParentFolderId"));
    if (!parent) {
      return soapWrap(`<m:CreateFolderResponse><m:ResponseMessages><m:CreateFolderResponseMessage ResponseClass="Error"><m:ResponseCode>ErrorFolderNotFound</m:ResponseCode><m:MessageText>Parent folder not found.</m:MessageText></m:CreateFolderResponseMessage></m:ResponseMessages></m:CreateFolderResponse>`);
    }
    const foldersNode = xmlChild(op, "Folders");
    const msgs: string[] = [];
    for (const fNode of foldersNode?.children ?? []) {
      const name = xmlChild(fNode, "DisplayName")?.text.trim() ?? "New Folder";
      const fClass = xmlChild(fNode, "FolderClass")?.text.trim() || (fNode.name === "CalendarFolder" ? "IPF.Appointment" : "IPF.Note");
      const exists = [...this.folders.values()].some((f) => f.parentFolderId === parent.id && f.displayName.toLowerCase() === name.toLowerCase());
      if (exists) {
        msgs.push(`<m:CreateFolderResponseMessage ResponseClass="Error"><m:ResponseCode>ErrorFolderExists</m:ResponseCode><m:MessageText>Folder already exists.</m:MessageText></m:CreateFolderResponseMessage>`);
        continue;
      }
      const created = this.addFolderInternal(this.allocId("F"), parent.id, name, fClass);
      msgs.push(`<m:CreateFolderResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode><m:Folders>${this.renderFolderXml(created)}</m:Folders></m:CreateFolderResponseMessage>`);
    }
    return soapWrap(`<m:CreateFolderResponse><m:ResponseMessages>${msgs.join("")}</m:ResponseMessages></m:CreateFolderResponse>`);
  }

  private handleUpdateFolder(op: XmlNode): FakeHttpResponse {
    const changesNode = xmlChild(op, "FolderChanges");
    const msgs: string[] = [];
    for (const change of xmlChildren(changesNode, "FolderChange")) {
      const folder = this.resolveFolderNode(change);
      if (!folder) {
        msgs.push(`<m:UpdateFolderResponseMessage ResponseClass="Error"><m:ResponseCode>ErrorFolderNotFound</m:ResponseCode><m:MessageText>Folder not found.</m:MessageText></m:UpdateFolderResponseMessage>`);
        continue;
      }
      const updates = xmlChild(change, "Updates");
      for (const setField of xmlChildren(updates, "SetFolderField")) {
        const displayName = xmlFind(setField, "DisplayName")?.text.trim();
        if (displayName) folder.displayName = displayName;
      }
      folder.changeKey = this.nextChangeKey();
      msgs.push(`<m:UpdateFolderResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode><m:Folders>${this.renderFolderXml(folder)}</m:Folders></m:UpdateFolderResponseMessage>`);
    }
    return soapWrap(`<m:UpdateFolderResponse><m:ResponseMessages>${msgs.join("")}</m:ResponseMessages></m:UpdateFolderResponse>`);
  }

  private handleDeleteFolder(op: XmlNode): FakeHttpResponse {
    const idsNode = xmlChild(op, "FolderIds");
    const msgs: string[] = [];
    for (const child of idsNode?.children ?? []) {
      const folder = this.resolveFolderNode(child);
      if (!folder || folder.distinguishedName) {
        msgs.push(`<m:DeleteFolderResponseMessage ResponseClass="Error"><m:ResponseCode>ErrorFolderNotFound</m:ResponseCode><m:MessageText>Folder not found or cannot be deleted.</m:MessageText></m:DeleteFolderResponseMessage>`);
        continue;
      }
      this.folders.delete(folder.id);
      for (const [itemId, item] of this.items.entries()) {
        if (item.parentFolderId === folder.id) this.items.delete(itemId);
      }
      msgs.push(`<m:DeleteFolderResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode></m:DeleteFolderResponseMessage>`);
    }
    return soapWrap(`<m:DeleteFolderResponse><m:ResponseMessages>${msgs.join("")}</m:ResponseMessages></m:DeleteFolderResponse>`);
  }

  private handleSyncFolderItems(op: XmlNode): FakeHttpResponse {
    const folder = this.resolveFolderNode(xmlChild(op, "SyncFolderId"));
    if (!folder) {
      return soapWrap(`<m:SyncFolderItemsResponse><m:ResponseMessages><m:SyncFolderItemsResponseMessage ResponseClass="Error"><m:ResponseCode>ErrorFolderNotFound</m:ResponseCode><m:MessageText>Folder not found.</m:MessageText></m:SyncFolderItemsResponseMessage></m:ResponseMessages></m:SyncFolderItemsResponse>`);
    }

    const syncStateRaw = xmlChild(op, "SyncState")?.text.trim() ?? "";
    const maxChanges = Math.min(512, Math.max(1, Number(xmlChild(op, "MaxChangesReturned")?.text.trim() || 512)));
    const baseShape = xmlFind(op, "BaseShape")?.text.trim() ?? "Default";
    const idOnly = baseShape === "IdOnly";

    let afterSeq = 0;
    if (syncStateRaw) {
      const m = syncStateRaw.match(/^sync:([^:]+):(\d+)$/);
      if (!m || m[1] !== folder.id) {
        return soapWrap(`<m:SyncFolderItemsResponse><m:ResponseMessages><m:SyncFolderItemsResponseMessage ResponseClass="Error"><m:ResponseCode>ErrorInvalidSyncStateData</m:ResponseCode><m:MessageText>Sync state data is invalid.</m:MessageText></m:SyncFolderItemsResponseMessage></m:ResponseMessages></m:SyncFolderItemsResponse>`);
      }
      afterSeq = Number(m[2]);
      const minSeq = this.folderMinSeq.get(folder.id) ?? 0;
      if (afterSeq < minSeq) {
        return soapWrap(`<m:SyncFolderItemsResponse><m:ResponseMessages><m:SyncFolderItemsResponseMessage ResponseClass="Error"><m:ResponseCode>ErrorInvalidSyncStateData</m:ResponseCode><m:MessageText>Sync state has expired.</m:MessageText></m:SyncFolderItemsResponseMessage></m:ResponseMessages></m:SyncFolderItemsResponse>`);
      }
    }

    const events = (this.folderEvents.get(folder.id) ?? []).filter((e) => e.seq > afterSeq);
    const page = events.slice(0, maxChanges);
    const includesLast = page.length >= events.length;
    const nextSeq = page.length > 0 ? page[page.length - 1]!.seq : Math.max(afterSeq, this.nextSeq - 1);
    const nextSyncState = `sync:${folder.id}:${nextSeq}`;

    const changesXml = page
      .map((ev) => {
        if (ev.kind === "Delete") {
          return `<t:Delete><t:ItemId Id="${escapeXml(ev.itemId)}" ChangeKey="${escapeXml(ev.changeKey)}"/></t:Delete>`;
        }
        if (ev.kind === "ReadFlagChange") {
          return `<t:ReadFlagChange><t:ItemId Id="${escapeXml(ev.itemId)}" ChangeKey="${escapeXml(ev.changeKey)}"/><t:IsRead>${ev.isRead ? "true" : "false"}</t:IsRead></t:ReadFlagChange>`;
        }
        const item = this.items.get(ev.itemId);
        if (!item) {
          return `<t:Delete><t:ItemId Id="${escapeXml(ev.itemId)}" ChangeKey="${escapeXml(ev.changeKey)}"/></t:Delete>`;
        }
        return `<t:${ev.kind}>${this.renderItemXml(item, false, idOnly)}</t:${ev.kind}>`;
      })
      .join("");

    return soapWrap(
      `<m:SyncFolderItemsResponse><m:ResponseMessages>` +
      `<m:SyncFolderItemsResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode>` +
      `<m:SyncState>${escapeXml(nextSyncState)}</m:SyncState>` +
      `<m:IncludesLastItemInRange>${includesLast ? "true" : "false"}</m:IncludesLastItemInRange>` +
      `<m:Changes>${changesXml}</m:Changes>` +
      `</m:SyncFolderItemsResponseMessage></m:ResponseMessages></m:SyncFolderItemsResponse>`,
    );
  }

  private handleFindItem(op: XmlNode): FakeHttpResponse {
    const view = xmlChild(op, "IndexedPageItemView");
    const calView = xmlChild(op, "CalendarView");
    const maxEntries = Number(view?.attrs.MaxEntriesReturned ?? calView?.attrs.MaxEntriesReturned ?? 100);
    const offset = Number(view?.attrs.Offset ?? 0);
    const startRange = calView?.attrs.StartDate ? Date.parse(calView.attrs.StartDate) : null;
    const endRange = calView?.attrs.EndDate ? Date.parse(calView.attrs.EndDate) : null;
    const baseShape = xmlFind(op, "BaseShape")?.text.trim() ?? "Default";
    const idOnly = baseShape === "IdOnly";

    const parentIds = xmlChild(op, "ParentFolderIds");
    const msgs: string[] = [];

    for (const child of parentIds?.children ?? []) {
      const folder = this.resolveFolderNode(child);
      if (!folder) {
        msgs.push(`<m:FindItemResponseMessage ResponseClass="Error"><m:ResponseCode>ErrorFolderNotFound</m:ResponseCode><m:MessageText>Folder not found.</m:MessageText></m:FindItemResponseMessage>`);
        continue;
      }

      let matched = [...this.items.values()].filter((i) => i.parentFolderId === folder.id);
      if (startRange !== null && endRange !== null) {
        matched = matched.filter((i) => {
          const s = i.start ? Date.parse(i.start) : Date.parse(i.dateTimeReceived);
          const e = i.end ? Date.parse(i.end) : s;
          return e >= startRange && s <= endRange;
        });
      }
      matched.sort((a, b) => Date.parse(b.dateTimeReceived) - Date.parse(a.dateTimeReceived));

      const page = matched.slice(offset, offset + maxEntries);
      const includesLast = offset + page.length >= matched.length;
      msgs.push(
        `<m:FindItemResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode>` +
        `<m:RootFolder IndexedPagingOffset="${offset + page.length}" TotalItemsInView="${matched.length}" IncludesLastItemInRange="${includesLast ? "true" : "false"}">` +
        `<t:Items>${page.map((i) => this.renderItemXml(i, false, idOnly)).join("")}</t:Items>` +
        `</m:RootFolder></m:FindItemResponseMessage>`,
      );
    }

    return soapWrap(`<m:FindItemResponse><m:ResponseMessages>${msgs.join("")}</m:ResponseMessages></m:FindItemResponse>`);
  }

  private handleGetItem(op: XmlNode): FakeHttpResponse {
    const includeMime = xmlFind(op, "IncludeMimeContent")?.text.trim().toLowerCase() === "true";
    const itemIds = xmlChild(op, "ItemIds");
    const msgs: string[] = [];

    for (const idNode of xmlChildren(itemIds, "ItemId")) {
      const item = idNode.attrs.Id ? this.items.get(idNode.attrs.Id) : undefined;
      if (!item) {
        msgs.push(`<m:GetItemResponseMessage ResponseClass="Error"><m:ResponseCode>ErrorItemNotFound</m:ResponseCode><m:MessageText>The specified object was not found in the store.</m:MessageText></m:GetItemResponseMessage>`);
      } else {
        msgs.push(`<m:GetItemResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode><m:Items>${this.renderItemXml(item, includeMime)}</m:Items></m:GetItemResponseMessage>`);
      }
    }

    return soapWrap(`<m:GetItemResponse><m:ResponseMessages>${msgs.join("")}</m:ResponseMessages></m:GetItemResponse>`);
  }

  private handleCreateItem(op: XmlNode): FakeHttpResponse {
    const disposition = op.attrs.MessageDisposition ?? "SaveOnly";
    const savedFolder = this.resolveFolderNode(xmlChild(op, "SavedItemFolderId"));
    const itemsNode = xmlChild(op, "Items");
    const msgs: string[] = [];

    for (const itemNode of itemsNode?.children ?? []) {
      // Meeting response items (AcceptItem / DeclineItem / TentativelyAcceptItem)
      if (itemNode.name === "AcceptItem" || itemNode.name === "DeclineItem" || itemNode.name === "TentativelyAcceptItem") {
        const refId = xmlChild(itemNode, "ReferenceItemId")?.attrs.Id;
        const target = refId ? this.items.get(refId) : undefined;
        if (target) {
          target.myResponseType = itemNode.name === "AcceptItem" ? "Accept" : itemNode.name === "DeclineItem" ? "Decline" : "Tentative";
          target.changeKey = this.nextChangeKey();
        }
        msgs.push(`<m:CreateItemResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode><m:Items/></m:CreateItemResponseMessage>`);
        continue;
      }

      // CalendarItem creation
      if (itemNode.name === "CalendarItem") {
        const targetFolder = savedFolder ?? this.resolveFolder("calendar")!;
        const id = this.allocId("AAMk_CAL");
        const changeKey = this.nextChangeKey();
        const now = new Date().toISOString();
        const calItem: EwsItemRecord = {
          id,
          changeKey,
          parentFolderId: targetFolder.id,
          itemClass: "IPM.Appointment",
          subject: xmlChild(itemNode, "Subject")?.text ?? "",
          bodyType: xmlChild(itemNode, "Body")?.attrs.BodyType === "HTML" ? "HTML" : "Text",
          body: xmlChild(itemNode, "Body")?.text ?? "",
          dateTimeReceived: now,
          dateTimeSent: now,
          dateTimeCreated: now,
          size: 256,
          importance: "Normal",
          isRead: true,
          isDraft: false,
          toRecipients: [],
          ccRecipients: [],
          bccRecipients: [],
          replyTo: [],
          internetMessageId: `<${id}@exchange.test>`,
          references: [],
          internetMessageHeaders: [],
          conversationId: `CONV_${id}`,
          categories: [],
          flagStatus: "NotFlagged",
          attachments: [],
          extendedProperties: [],
          mimeContent: Buffer.alloc(0),
          start: xmlChild(itemNode, "Start")?.text ?? now,
          end: xmlChild(itemNode, "End")?.text ?? now,
          location: xmlChild(itemNode, "Location")?.text ?? "",
          isAllDayEvent: xmlChild(itemNode, "IsAllDayEvent")?.text === "true",
          myResponseType: "Organizer",
          organizer: { name: this.displayName, address: this.email },
        };
        this.items.set(id, calItem);
        this.recordFolderEvent(targetFolder.id, "Create", id, changeKey);
        msgs.push(`<m:CreateItemResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode><m:Items>${this.renderItemXml(calItem, false)}</m:Items></m:CreateItemResponseMessage>`);
        continue;
      }

      // Message creation (from MimeContent or structured fields)
      const mimeNode = xmlChild(itemNode, "MimeContent");
      const targetFolder =
        savedFolder ??
        this.resolveFolder(disposition === "SaveOnly" ? "drafts" : "sentitems")!;

      let raw: Buffer;
      if (mimeNode?.text.trim()) {
        raw = Buffer.from(mimeNode.text.trim(), "base64");
      } else {
        const bodyNode = xmlChild(itemNode, "Body");
        const isHtml = bodyNode?.attrs.BodyType === "HTML";
        raw = buildMimeMessage({
          from: { name: this.displayName, address: this.email },
          to: parseMailboxList(xmlChild(itemNode, "ToRecipients")),
          cc: parseMailboxList(xmlChild(itemNode, "CcRecipients")),
          bcc: parseMailboxList(xmlChild(itemNode, "BccRecipients")),
          subject: xmlChild(itemNode, "Subject")?.text ?? "",
          ...(isHtml ? { htmlBody: bodyNode?.text ?? "" } : { textBody: bodyNode?.text ?? "" }),
        });
      }

      const created = this.storeItemFromMime(targetFolder.id, raw, {
        isRead: true,
        isDraft: disposition === "SaveOnly",
        categories: [],
        flagStatus: "NotFlagged",
        importance: "Normal",
        extendedProperties: [],
      });

      if (disposition === "SendOnly") {
        this.sentItems.push(created);
        this.items.delete(created.id);
        msgs.push(`<m:CreateItemResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode><m:Items/></m:CreateItemResponseMessage>`);
      } else {
        if (disposition === "SendAndSaveCopy") this.sentItems.push(created);
        msgs.push(`<m:CreateItemResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode><m:Items>${this.renderItemXml(created, false)}</m:Items></m:CreateItemResponseMessage>`);
      }
    }

    return soapWrap(`<m:CreateItemResponse><m:ResponseMessages>${msgs.join("")}</m:ResponseMessages></m:CreateItemResponse>`);
  }

  private handleUpdateItem(op: XmlNode): FakeHttpResponse {
    const changesNode = xmlChild(op, "ItemChanges");
    const msgs: string[] = [];

    for (const change of xmlChildren(changesNode, "ItemChange")) {
      const id = xmlChild(change, "ItemId")?.attrs.Id;
      const item = id ? this.items.get(id) : undefined;
      if (!item) {
        msgs.push(`<m:UpdateItemResponseMessage ResponseClass="Error"><m:ResponseCode>ErrorItemNotFound</m:ResponseCode><m:MessageText>Item not found.</m:MessageText></m:UpdateItemResponseMessage>`);
        continue;
      }

      let readFlagChangedOnly = true;
      const updates = xmlChild(change, "Updates");
      for (const upd of updates?.children ?? []) {
        const fieldUri = xmlChild(upd, "FieldURI")?.attrs.FieldURI;
        const extUri = xmlChild(upd, "ExtendedFieldURI");

        if (upd.name === "SetItemField") {
          if (fieldUri === "message:IsRead") {
            const val = xmlFind(upd, "IsRead")?.text.trim().toLowerCase() === "true";
            item.isRead = val;
          } else if (fieldUri === "item:Categories") {
            readFlagChangedOnly = false;
            const catNode = xmlFind(upd, "Categories");
            item.categories = xmlChildren(catNode, "String").map((s) => s.text);
          } else if (fieldUri === "item:Flag") {
            readFlagChangedOnly = false;
            const status = xmlFind(upd, "FlagStatus")?.text.trim();
            if (status === "Flagged" || status === "Complete" || status === "NotFlagged") {
              item.flagStatus = status;
            }
          } else if (fieldUri === "item:Subject") {
            readFlagChangedOnly = false;
            item.subject = xmlFind(upd, "Subject")?.text ?? item.subject;
          } else if (fieldUri === "item:Body") {
            readFlagChangedOnly = false;
            const bodyNode = xmlFind(upd, "Body");
            if (bodyNode) {
              item.bodyType = bodyNode.attrs.BodyType === "HTML" ? "HTML" : "Text";
              item.body = bodyNode.text;
            }
          } else if (fieldUri === "calendar:Start") {
            readFlagChangedOnly = false;
            item.start = xmlFind(upd, "Start")?.text ?? item.start;
          } else if (fieldUri === "calendar:End") {
            readFlagChangedOnly = false;
            item.end = xmlFind(upd, "End")?.text ?? item.end;
          } else if (fieldUri === "calendar:Location") {
            readFlagChangedOnly = false;
            item.location = xmlFind(upd, "Location")?.text ?? item.location;
          } else if (extUri) {
            readFlagChangedOnly = false;
            const epNode = xmlFind(upd, "ExtendedProperty");
            const val = xmlChild(epNode, "Value")?.text ?? "";
            const keyMatch = (ep: EwsExtendedProperty): boolean =>
              (Boolean(extUri.attrs.PropertyTag) && ep.propertyTag === extUri.attrs.PropertyTag) ||
              (Boolean(extUri.attrs.PropertyName) && ep.propertyName === extUri.attrs.PropertyName && ep.propertySetId === extUri.attrs.PropertySetId);
            item.extendedProperties = item.extendedProperties.filter((ep) => !keyMatch(ep));
            item.extendedProperties.push({
              ...(extUri.attrs.PropertyTag ? { propertyTag: extUri.attrs.PropertyTag } : {}),
              ...(extUri.attrs.PropertySetId ? { propertySetId: extUri.attrs.PropertySetId } : {}),
              ...(extUri.attrs.DistinguishedPropertySetId ? { distinguishedPropertySetId: extUri.attrs.DistinguishedPropertySetId } : {}),
              ...(extUri.attrs.PropertyName ? { propertyName: extUri.attrs.PropertyName } : {}),
              ...(extUri.attrs.PropertyId ? { propertyId: extUri.attrs.PropertyId } : {}),
              propertyType: extUri.attrs.PropertyType ?? "String",
              value: val,
            });
          }
        } else if (upd.name === "DeleteItemField") {
          readFlagChangedOnly = false;
          if (fieldUri === "item:Categories") {
            item.categories = [];
          } else if (fieldUri === "item:Flag") {
            item.flagStatus = "NotFlagged";
          } else if (extUri) {
            item.extendedProperties = item.extendedProperties.filter(
              (ep) =>
                !(
                  (Boolean(extUri.attrs.PropertyTag) && ep.propertyTag === extUri.attrs.PropertyTag) ||
                  (Boolean(extUri.attrs.PropertyName) && ep.propertyName === extUri.attrs.PropertyName)
                ),
            );
          }
        }
      }

      item.changeKey = this.nextChangeKey();
      if (readFlagChangedOnly) {
        this.recordFolderEvent(item.parentFolderId, "ReadFlagChange", item.id, item.changeKey, item.isRead);
      } else {
        this.recordFolderEvent(item.parentFolderId, "Update", item.id, item.changeKey);
      }

      msgs.push(`<m:UpdateItemResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode><m:Items>${this.renderItemXml(item, false)}</m:Items></m:UpdateItemResponseMessage>`);
    }

    return soapWrap(`<m:UpdateItemResponse><m:ResponseMessages>${msgs.join("")}</m:ResponseMessages></m:UpdateItemResponse>`);
  }

  private handleMoveOrCopyItem(op: XmlNode, isMove: boolean): FakeHttpResponse {
    const dest = this.resolveFolderNode(xmlChild(op, "ToFolderId"));
    const tagName = isMove ? "MoveItem" : "CopyItem";
    if (!dest) {
      return soapWrap(`<m:${tagName}Response><m:ResponseMessages><m:${tagName}ResponseMessage ResponseClass="Error"><m:ResponseCode>ErrorFolderNotFound</m:ResponseCode><m:MessageText>Destination folder not found.</m:MessageText></m:${tagName}ResponseMessage></m:ResponseMessages></m:${tagName}Response>`);
    }
    const itemIds = xmlChild(op, "ItemIds");
    const msgs: string[] = [];

    for (const idNode of xmlChildren(itemIds, "ItemId")) {
      const orig = idNode.attrs.Id ? this.items.get(idNode.attrs.Id) : undefined;
      if (!orig) {
        msgs.push(`<m:${tagName}ResponseMessage ResponseClass="Error"><m:ResponseCode>ErrorItemNotFound</m:ResponseCode><m:MessageText>Item not found.</m:MessageText></m:${tagName}ResponseMessage>`);
        continue;
      }

      const newId = this.allocId("AAMk_I");
      const newCk = this.nextChangeKey();
      const moved: EwsItemRecord = {
        ...orig,
        id: newId,
        changeKey: newCk,
        parentFolderId: dest.id,
        categories: [...orig.categories],
        extendedProperties: [...orig.extendedProperties],
      };

      if (isMove) {
        this.items.delete(orig.id);
        this.recordFolderEvent(orig.parentFolderId, "Delete", orig.id, orig.changeKey);
      }
      this.items.set(newId, moved);
      this.recordFolderEvent(dest.id, "Create", newId, newCk);

      msgs.push(`<m:${tagName}ResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode><m:Items>${this.renderItemXml(moved, false)}</m:Items></m:${tagName}ResponseMessage>`);
    }

    return soapWrap(`<m:${tagName}Response><m:ResponseMessages>${msgs.join("")}</m:ResponseMessages></m:${tagName}Response>`);
  }

  private handleDeleteItem(op: XmlNode): FakeHttpResponse {
    const deleteType = op.attrs.DeleteType ?? "MoveToDeletedItems";
    const deletedItemsFolder = this.resolveFolder("deleteditems")!;
    const itemIds = xmlChild(op, "ItemIds");
    const msgs: string[] = [];

    for (const idNode of xmlChildren(itemIds, "ItemId")) {
      const item = idNode.attrs.Id ? this.items.get(idNode.attrs.Id) : undefined;
      if (!item) {
        msgs.push(`<m:DeleteItemResponseMessage ResponseClass="Error"><m:ResponseCode>ErrorItemNotFound</m:ResponseCode><m:MessageText>Item not found.</m:MessageText></m:DeleteItemResponseMessage>`);
        continue;
      }
      if (deleteType === "MoveToDeletedItems" && item.parentFolderId !== deletedItemsFolder.id) {
        const oldFolder = item.parentFolderId;
        this.recordFolderEvent(oldFolder, "Delete", item.id, item.changeKey);
        item.parentFolderId = deletedItemsFolder.id;
        item.changeKey = this.nextChangeKey();
        this.recordFolderEvent(deletedItemsFolder.id, "Create", item.id, item.changeKey);
      } else {
        this.items.delete(item.id);
        this.recordFolderEvent(item.parentFolderId, "Delete", item.id, item.changeKey);
      }
      msgs.push(`<m:DeleteItemResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode></m:DeleteItemResponseMessage>`);
    }

    return soapWrap(`<m:DeleteItemResponse><m:ResponseMessages>${msgs.join("")}</m:ResponseMessages></m:DeleteItemResponse>`);
  }

  private handleSendItem(op: XmlNode): FakeHttpResponse {
    const saveToFolder = op.attrs.SaveItemToFolder !== "false";
    const savedDest = this.resolveFolderNode(xmlChild(op, "SavedItemFolderId")) ?? this.resolveFolder("sentitems")!;
    const itemIds = xmlChild(op, "ItemIds");
    const msgs: string[] = [];

    for (const idNode of xmlChildren(itemIds, "ItemId")) {
      const item = idNode.attrs.Id ? this.items.get(idNode.attrs.Id) : undefined;
      if (!item) {
        msgs.push(`<m:SendItemResponseMessage ResponseClass="Error"><m:ResponseCode>ErrorItemNotFound</m:ResponseCode><m:MessageText>Item not found.</m:MessageText></m:SendItemResponseMessage>`);
        continue;
      }
      const oldFolder = item.parentFolderId;
      this.recordFolderEvent(oldFolder, "Delete", item.id, item.changeKey);
      item.isDraft = false;
      item.dateTimeSent = new Date().toISOString();
      this.sentItems.push({ ...item });

      if (saveToFolder) {
        item.parentFolderId = savedDest.id;
        item.changeKey = this.nextChangeKey();
        this.recordFolderEvent(savedDest.id, "Create", item.id, item.changeKey);
      } else {
        this.items.delete(item.id);
      }
      msgs.push(`<m:SendItemResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode></m:SendItemResponseMessage>`);
    }

    return soapWrap(`<m:SendItemResponse><m:ResponseMessages>${msgs.join("")}</m:ResponseMessages></m:SendItemResponse>`);
  }

  private handleGetAttachment(op: XmlNode): FakeHttpResponse {
    const idsNode = xmlChild(op, "AttachmentIds");
    const msgs: string[] = [];

    for (const idNode of xmlChildren(idsNode, "AttachmentId")) {
      const attId = idNode.attrs.Id;
      let found: EmailAttachment | undefined;
      for (const item of this.items.values()) {
        found = item.attachments.find((a) => a.id === attId);
        if (found) break;
      }
      if (!found) {
        msgs.push(`<m:GetAttachmentResponseMessage ResponseClass="Error"><m:ResponseCode>ErrorItemNotFound</m:ResponseCode><m:MessageText>Attachment not found.</m:MessageText></m:GetAttachmentResponseMessage>`);
      } else {
        msgs.push(
          `<m:GetAttachmentResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode><m:Attachments>` +
          `<t:FileAttachment>` +
          `<t:AttachmentId Id="${escapeXml(found.id)}"/>` +
          `<t:Name>${escapeXml(found.filename)}</t:Name>` +
          `<t:ContentType>${escapeXml(found.contentType)}</t:ContentType>` +
          (found.contentId ? `<t:ContentId>${escapeXml(found.contentId)}</t:ContentId>` : "") +
          `<t:IsInline>${found.isInline ? "true" : "false"}</t:IsInline>` +
          `<t:Content>${found.content.toString("base64")}</t:Content>` +
          `</t:FileAttachment>` +
          `</m:Attachments></m:GetAttachmentResponseMessage>`,
        );
      }
    }

    return soapWrap(`<m:GetAttachmentResponse><m:ResponseMessages>${msgs.join("")}</m:ResponseMessages></m:GetAttachmentResponse>`);
  }

  handle(method: string, _url: string, headers: Record<string, string> = {}, body = ""): FakeHttpResponse {
    if (this.failNextResponses > 0) {
      this.failNextResponses -= 1;
      return soapFault(this.failResponseStatus, "s:Server", "The server is temporarily unavailable.");
    }

    const auth = Object.entries(headers).find(([k]) => k.toLowerCase() === "authorization")?.[1] ?? "";
    const bearer = auth.match(/^Bearer\s+(.+)$/i)?.[1];
    if (this.validTokens) {
      if (!bearer || !this.validTokens.has(bearer)) {
        return soapFault(401, "s:Client", "Unauthorized");
      }
    }

    if (bearer) {
      const byToken = this.tokenToMailbox.get(bearer);
      if (byToken && byToken !== this) {
        return byToken.handle(method, _url, headers, body);
      }
    }
    const anchor = Object.entries(headers).find(([k]) => k.toLowerCase() === "x-anchormailbox")?.[1]?.trim();
    if (anchor) {
      const byAnchor = this.childMailboxes.get(anchor.toLowerCase());
      if (byAnchor && byAnchor !== this) {
        return byAnchor.handle(method, _url, headers, body);
      }
    }

    if (method.toUpperCase() !== "POST") {
      return soapFault(405, "s:Client", "EWS requires HTTP POST");
    }

    const envelope = parseXml(body);
    const soapBody = xmlFind(envelope, "Body");
    const op = soapBody?.children[0];
    if (!op) {
      return soapFault(500, "s:Client", "Malformed SOAP request: missing Body operation");
    }

    switch (op.name) {
      case "GetFolder": return this.handleGetFolder(op);
      case "FindFolder": return this.handleFindFolder(op);
      case "CreateFolder": return this.handleCreateFolder(op);
      case "UpdateFolder": return this.handleUpdateFolder(op);
      case "DeleteFolder": return this.handleDeleteFolder(op);
      case "SyncFolderItems": return this.handleSyncFolderItems(op);
      case "FindItem": return this.handleFindItem(op);
      case "GetItem": return this.handleGetItem(op);
      case "CreateItem": return this.handleCreateItem(op);
      case "UpdateItem": return this.handleUpdateItem(op);
      case "MoveItem": return this.handleMoveOrCopyItem(op, true);
      case "CopyItem": return this.handleMoveOrCopyItem(op, false);
      case "DeleteItem": return this.handleDeleteItem(op);
      case "SendItem": return this.handleSendItem(op);
      case "GetAttachment": return this.handleGetAttachment(op);
      default:
        return soapFault(500, "s:Client", `Unsupported EWS operation: ${op.name}`);
    }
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
        const response = this.handle(req.method ?? "POST", req.url ?? "/EWS/Exchange.asmx", headers, body);
        res.writeHead(response.status, response.headers);
        res.end(response.body);
      });
    });

    await new Promise<void>((resolve) => {
      this.server!.listen(port, host, () => resolve());
    });
    const addr = this.server.address() as AddressInfo;
    this._address = { host, port: addr.port, url: `http://${host}:${addr.port}/EWS/Exchange.asmx` };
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
