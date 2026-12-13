/**
 * Faithful in-memory IMAP4rev1 / IMAP4rev2 TCP server (RFC 3501, RFC 9051).
 *
 * Supported extensions:
 * - UIDPLUS (RFC 4315): APPENDUID, COPYUID, UID EXPUNGE
 * - MOVE (RFC 6851): MOVE, UID MOVE
 * - SPECIAL-USE (RFC 6154): \Sent, \Drafts, \Trash, \Junk, \Archive, \All
 * - IDLE (RFC 2177): real-time push notifications across sessions
 * - CONDSTORE (RFC 7162): HIGHESTMODSEQ, MODSEQ, CHANGEDSINCE, UNCHANGEDSINCE
 * - NAMESPACE (RFC 2342)
 * - LITERAL+ (RFC 7888): non-synchronizing {N+} literals
 * - AUTH=PLAIN & AUTH=XOAUTH2, UNSELECT, CHILDREN, ENABLE, ID
 */
import net from "node:net";
import type { AddressInfo } from "node:net";
import { buildMimeMessage, parseMimeMessage, splitHeadersAndBody } from "./mime";
import type { BuildMimeOptions, EmailAddress, ParsedMimeMessage } from "./types";

export interface ImapMessageRecord {
  uid: number;
  flags: Set<string>;
  internalDate: Date;
  modSeq: number;
  raw: Buffer;
  parsed: ParsedMimeMessage;
}

export interface ImapMailbox {
  name: string;
  specialUse?: string;
  subscribed: boolean;
  uidValidity: number;
  uidNext: number;
  highestModSeq: number;
  messages: ImapMessageRecord[];
}

export interface FakeImapServerOptions {
  /** Allowed username -> { password?, oauthToken? }. If omitted, any credentials are accepted. */
  users?: Record<string, { password?: string; oauthToken?: string }>;
  /** Initial delimiter, defaults to "/" */
  delimiter?: string;
  /** Folder profile: "standard" (default) or "proton" (Proton Mail Bridge layout with All Mail, Spam, Labels/, Folders/). */
  profile?: "standard" | "proton";
}

const CAPABILITIES = [
  "IMAP4rev1",
  "UIDPLUS",
  "MOVE",
  "SPECIAL-USE",
  "IDLE",
  "CONDSTORE",
  "NAMESPACE",
  "LITERAL+",
  "AUTH=PLAIN",
  "AUTH=XOAUTH2",
  "CHILDREN",
  "UNSELECT",
  "ENABLE",
  "ID",
];

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatImapDate(d: Date): string {
  const day = String(d.getUTCDate()).padStart(2, " ");
  const mon = MONTHS[d.getUTCMonth()] ?? "Jan";
  const yr = d.getUTCFullYear();
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `${day}-${mon}-${yr} ${hh}:${mm}:${ss} +0000`;
}

function parseImapSearchDate(token: string): number | null {
  const cleaned = token.replace(/^"|"$/g, "");
  const m = cleaned.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
  if (!m) return null;
  const monIdx = MONTHS.findIndex((x) => x.toLowerCase() === m[2]!.toLowerCase());
  if (monIdx < 0) return null;
  return Date.UTC(Number(m[3]), monIdx, Number(m[1]));
}

function quoteImapString(str: string): string {
  return `"${str.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function imapNstring(val: string | undefined): string {
  if (val === undefined || val === "") return "NIL";
  return quoteImapString(val);
}

function formatEnvelopeAddresses(addrs: EmailAddress[]): string {
  if (!addrs.length) return "NIL";
  const items = addrs.map((a) => {
    const at = a.address.indexOf("@");
    const mailbox = at >= 0 ? a.address.slice(0, at) : a.address;
    const host = at >= 0 ? a.address.slice(at + 1) : "";
    return `(${imapNstring(a.name)} NIL ${imapNstring(mailbox)} ${imapNstring(host)})`;
  });
  return `(${items.join("")})`;
}

function formatEnvelope(parsed: ParsedMimeMessage): string {
  const dateHeader = parsed.headers.find((h) => h.name.toLowerCase() === "date")?.value ?? parsed.date.toUTCString();
  const from = parsed.from ? [parsed.from] : [];
  const sender = parsed.sender ? [parsed.sender] : from;
  const replyTo = parsed.replyTo.length ? parsed.replyTo : from;
  return `(${imapNstring(dateHeader)} ${imapNstring(parsed.subject)} ${formatEnvelopeAddresses(from)} ${formatEnvelopeAddresses(sender)} ${formatEnvelopeAddresses(replyTo)} ${formatEnvelopeAddresses(parsed.to)} ${formatEnvelopeAddresses(parsed.cc)} ${formatEnvelopeAddresses(parsed.bcc)} ${imapNstring(parsed.inReplyTo)} ${imapNstring(parsed.messageId)})`;
}

function formatBodyStructure(parsed: ParsedMimeMessage): string {
  const textLen = Buffer.byteLength(parsed.textBody || "", "utf8");
  const textLines = (parsed.textBody || "").split(/\r?\n/).length;
  const htmlLen = Buffer.byteLength(parsed.htmlBody || "", "utf8");
  const htmlLines = (parsed.htmlBody || "").split(/\r?\n/).length;

  const textPart = `("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "8BIT" ${textLen} ${textLines})`;
  const htmlPart = `("TEXT" "HTML" ("CHARSET" "UTF-8") NIL NIL "8BIT" ${htmlLen} ${htmlLines})`;

  const bodyPart =
    parsed.textBody && parsed.htmlBody
      ? `(${textPart}${htmlPart} "ALTERNATIVE")`
      : parsed.htmlBody
        ? htmlPart
        : textPart;

  if (parsed.attachments.length === 0) return bodyPart;

  const attParts = parsed.attachments.map((att) => {
    const [type = "APPLICATION", subtype = "OCTET-STREAM"] = att.contentType.toUpperCase().split("/");
    const disp = att.isInline ? "INLINE" : "ATTACHMENT";
    const cid = att.contentId ? quoteImapString(`<${att.contentId}>`) : "NIL";
    return `(${quoteImapString(type)} ${quoteImapString(subtype)} ("NAME" ${quoteImapString(att.filename)}) ${cid} NIL "BASE64" ${att.content.length} NIL (${quoteImapString(disp)} ("FILENAME" ${quoteImapString(att.filename)})))`;
  });
  return `(${bodyPart}${attParts.join("")} "MIXED")`;
}

function parseSequenceSet(spec: string, maxVal: number): Array<[number, number]> {
  if (maxVal <= 0) return [];
  const ranges: Array<[number, number]> = [];
  for (const part of spec.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(":");
    if (colon < 0) {
      const n = trimmed === "*" ? maxVal : Number(trimmed);
      if (Number.isFinite(n) && n > 0) ranges.push([n, n]);
    } else {
      const left = trimmed.slice(0, colon);
      const right = trimmed.slice(colon + 1);
      const a = left === "*" ? maxVal : Number(left);
      const b = right === "*" ? maxVal : Number(right);
      if (Number.isFinite(a) && Number.isFinite(b)) {
        ranges.push([Math.min(a, b), Math.max(a, b)]);
      }
    }
  }
  return ranges;
}

function inSequenceSet(val: number, ranges: Array<[number, number]>): boolean {
  return ranges.some(([lo, hi]) => val >= lo && val <= hi);
}

function matchListPattern(name: string, pattern: string, delimiter: string): boolean {
  const esc = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const delimEsc = delimiter.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const regexStr =
    "^" +
    esc
      .replace(/\*/g, ".*")
      .replace(/%/g, `[^${delimEsc}]*`) +
    "$";
  return new RegExp(regexStr, name.toUpperCase() === "INBOX" ? "i" : "").test(name);
}

/** Tokenize an IMAP command argument string preserving quoted strings and parenthesized lists. */
function tokenizeArgs(input: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const len = input.length;

  while (i < len) {
    while (i < len && input[i] === " ") i++;
    if (i >= len) break;

    const ch = input[i]!;
    if (ch === '"') {
      let val = "";
      i++;
      while (i < len && input[i] !== '"') {
        if (input[i] === "\\" && i + 1 < len) {
          val += input[++i]!;
        } else {
          val += input[i]!;
        }
        i++;
      }
      if (i < len) i++; // skip closing quote
      tokens.push(val);
    } else if (ch === "(") {
      let depth = 0;
      const start = i;
      let inQuote = false;
      while (i < len) {
        if (input[i] === '"' && input[i - 1] !== "\\") inQuote = !inQuote;
        if (!inQuote) {
          if (input[i] === "(") depth++;
          else if (input[i] === ")") {
            depth--;
            if (depth === 0) {
              i++;
              break;
            }
          }
        }
        i++;
      }
      tokens.push(input.slice(start, i));
    } else {
      const start = i;
      let bracketDepth = 0;
      while (i < len) {
        if (input[i] === "[") bracketDepth++;
        else if (input[i] === "]") bracketDepth = Math.max(0, bracketDepth - 1);
        else if (input[i] === " " && bracketDepth === 0) break;
        i++;
      }
      tokens.push(input.slice(start, i));
    }
  }
  return tokens;
}

type SessionState = "NOT_AUTHENTICATED" | "AUTHENTICATED" | "SELECTED" | "LOGOUT";

interface ImapSession {
  socket: net.Socket;
  state: SessionState;
  user: string | null;
  selectedMailbox: string | null;
  readOnly: boolean;
  idling: boolean;
  idleTag: string | null;
  condstoreEnabled: boolean;
  buffer: Buffer;
  pendingAuth: { tag: string; mechanism: string } | null;
  pendingLiteral: {
    tag: string;
    commandLine: string;
    bytesRemaining: number;
    chunks: Buffer[];
    prefixCommand: string;
  } | null;
}

export class FakeImapServer {
  /** Default (primary) user's mailbox map for backwards compatibility. */
  readonly mailboxes: Map<string, ImapMailbox>;
  readonly userMailboxes = new Map<string, Map<string, ImapMailbox>>();
  readonly delimiter: string;
  readonly profile: "standard" | "proton";
  private defaultUser: string;
  private users: Record<string, { password?: string; oauthToken?: string }> | null;
  private nextUidValidity = 1000;
  private server: net.Server | null = null;
  private sessions = new Set<ImapSession>();
  private _address: { host: string; port: number } | null = null;

  constructor(options: FakeImapServerOptions = {}) {
    this.delimiter = options.delimiter ?? "/";
    this.profile = options.profile ?? "standard";
    this.users = options.users ? { ...options.users } : null;
    const initialUsers = options.users ? Object.keys(options.users) : [];
    this.defaultUser = initialUsers[0] ?? "__default__";

    if (initialUsers.length > 0) {
      for (const u of initialUsers) {
        this.initUserMailboxes(u);
      }
      this.mailboxes = this.userMailboxes.get(this.defaultUser)!;
    } else {
      this.mailboxes = this.initUserMailboxes(this.defaultUser);
    }
  }

  private initUserMailboxes(username: string): Map<string, ImapMailbox> {
    const existing = this.userMailboxes.get(username);
    if (existing) return existing;
    const map = new Map<string, ImapMailbox>();
    this.userMailboxes.set(username, map);
    this.createMailboxIn(map, "INBOX", undefined, true);
    this.createMailboxIn(map, "Sent", "\\Sent", true);
    this.createMailboxIn(map, "Drafts", "\\Drafts", true);
    this.createMailboxIn(map, "Trash", "\\Trash", true);
    if (this.profile === "proton") {
      this.createMailboxIn(map, "Spam", "\\Junk", true);
      this.createMailboxIn(map, "Archive", "\\Archive", true);
      this.createMailboxIn(map, "All Mail", "\\All", true);
      this.createMailboxIn(map, "Labels/Work", undefined, true);
      this.createMailboxIn(map, "Folders/Receipts", undefined, true);
    } else {
      this.createMailboxIn(map, "Junk", "\\Junk", true);
      this.createMailboxIn(map, "Archive", "\\Archive", true);
    }
    return map;
  }

  addUser(username: string, creds: { password?: string; oauthToken?: string }): Map<string, ImapMailbox> {
    if (!this.users) this.users = {};
    this.users[username] = creds;
    return this.initUserMailboxes(username);
  }

  getUserMailboxes(username: string): Map<string, ImapMailbox> {
    return this.initUserMailboxes(username);
  }

  private mailboxesFor(user: string | null): Map<string, ImapMailbox> {
    if (!user) return this.mailboxes;
    return this.initUserMailboxes(user);
  }

  /** Chaos helper: increment UIDVALIDITY on a user's mailbox to force client full resync. */
  bumpUidValidity(username: string, mailboxName: string): number {
    const map = this.getUserMailboxes(username);
    const key = this.normalizeMailboxName(mailboxName);
    const mb = map.get(key);
    if (!mb) throw new Error(`Unknown mailbox ${mailboxName} for ${username}`);
    mb.uidValidity = this.nextUidValidity++;
    mb.highestModSeq += 1;
    return mb.uidValidity;
  }

  /** Chaos helper: abruptly destroy active TCP connections (for a specific user or all sessions). */
  dropConnections(username?: string): number {
    let count = 0;
    for (const s of [...this.sessions]) {
      if (!username || s.user === username) {
        s.socket.destroy();
        this.sessions.delete(s);
        count++;
      }
    }
    return count;
  }

  get address(): { host: string; port: number } | null {
    return this._address;
  }

  private normalizeMailboxName(name: string): string {
    return name.toUpperCase() === "INBOX" ? "INBOX" : name;
  }

  private createMailboxIn(map: Map<string, ImapMailbox>, name: string, specialUse?: string, subscribed = true): ImapMailbox {
    const key = this.normalizeMailboxName(name);
    const existing = map.get(key);
    if (existing) return existing;
    const mb: ImapMailbox = {
      name: key,
      ...(specialUse ? { specialUse } : {}),
      subscribed,
      uidValidity: this.nextUidValidity++,
      uidNext: 1,
      highestModSeq: 1,
      messages: [],
    };
    map.set(key, mb);
    return mb;
  }

  /** Programmatically deliver a message into the primary user's mailbox (notifies IDLE sessions). */
  deliver(
    mailboxName: string,
    options: Omit<BuildMimeOptions, "from"> & {
      from?: BuildMimeOptions["from"];
      flags?: string[];
      internalDate?: Date;
    },
  ): ImapMessageRecord {
    return this.deliverTo(this.defaultUser, mailboxName, options);
  }

  /** Programmatically deliver a message into a specific user's mailbox. */
  deliverTo(
    username: string,
    mailboxName: string,
    options: Omit<BuildMimeOptions, "from"> & {
      from?: BuildMimeOptions["from"];
      flags?: string[];
      internalDate?: Date;
    },
  ): ImapMessageRecord {
    const raw = buildMimeMessage({
      ...options,
      from: options.from ?? "Sender <sender@example.com>",
      to: options.to ?? [username],
    });
    return this.appendRawTo(username, mailboxName, raw, options.flags ?? [], options.internalDate ?? options.date ?? new Date());
  }

  appendRaw(mailboxName: string, raw: Buffer, flags: string[] = [], internalDate = new Date()): ImapMessageRecord {
    return this.appendRawTo(this.defaultUser, mailboxName, raw, flags, internalDate);
  }

  appendRawTo(
    username: string,
    mailboxName: string,
    raw: Buffer,
    flags: string[] = [],
    internalDate = new Date(),
  ): ImapMessageRecord {
    const map = this.getUserMailboxes(username);
    const key = this.normalizeMailboxName(mailboxName);
    const mb = map.get(key) ?? this.createMailboxIn(map, key);
    const uid = mb.uidNext++;
    const modSeq = ++mb.highestModSeq;
    const rec: ImapMessageRecord = {
      uid,
      flags: new Set(flags),
      internalDate,
      modSeq,
      raw,
      parsed: parseMimeMessage(raw),
    };
    mb.messages.push(rec);
    this.notifyMailbox(username, key, `* ${mb.messages.length} EXISTS\r\n* 1 RECENT\r\n`);
    // Proton Bridge mirrors non-All-Mail messages into All Mail
    if (this.profile === "proton" && key !== "All Mail" && key !== "Trash" && key !== "Spam") {
      const allMail = map.get("All Mail");
      if (allMail) {
        const amUid = allMail.uidNext++;
        const amModSeq = ++allMail.highestModSeq;
        allMail.messages.push({
          uid: amUid,
          flags: new Set(flags),
          internalDate,
          modSeq: amModSeq,
          raw: Buffer.from(raw),
          parsed: rec.parsed,
        });
        this.notifyMailbox(username, "All Mail", `* ${allMail.messages.length} EXISTS\r\n* 1 RECENT\r\n`);
      }
    }
    return rec;
  }

  private notifyMailbox(username: string | null, mailboxName: string, data: string, exclude?: ImapSession): void {
    for (const s of this.sessions) {
      if (s === exclude) continue;
      const sameUser = !username || username === "__default__" || s.user === username;
      if (sameUser && s.state === "SELECTED" && s.selectedMailbox === mailboxName && s.idling) {
        s.socket.write(data);
      }
    }
  }

  async start(port = 0, host = "127.0.0.1"): Promise<{ host: string; port: number }> {
    if (this.server) return this._address!;
    this.server = net.createServer((socket) => this.handleConnection(socket));
    await new Promise<void>((resolve) => {
      this.server!.listen(port, host, () => resolve());
    });
    const addr = this.server.address() as AddressInfo;
    this._address = { host, port: addr.port };
    return this._address;
  }

  async stop(): Promise<void> {
    for (const s of this.sessions) {
      s.socket.destroy();
    }
    this.sessions.clear();
    if (!this.server) return;
    await new Promise<void>((resolve, reject) => {
      this.server!.close((err) => (err ? reject(err) : resolve()));
    });
    this.server = null;
    this._address = null;
  }

  private handleConnection(socket: net.Socket): void {
    const session: ImapSession = {
      socket,
      state: "NOT_AUTHENTICATED",
      user: null,
      selectedMailbox: null,
      readOnly: false,
      idling: false,
      idleTag: null,
      condstoreEnabled: false,
      buffer: Buffer.alloc(0),
      pendingAuth: null,
      pendingLiteral: null,
    };
    this.sessions.add(session);

    socket.write(`* OK [CAPABILITY ${CAPABILITIES.join(" ")}] FakeImapServer ready\r\n`);

    socket.on("data", (chunk: Buffer) => {
      session.buffer = Buffer.concat([session.buffer, chunk]);
      this.processBuffer(session);
    });
    socket.on("close", () => {
      this.sessions.delete(session);
    });
    socket.on("error", () => {
      this.sessions.delete(session);
    });
  }

  private processBuffer(session: ImapSession): void {
    while (session.buffer.length > 0) {
      if (session.pendingLiteral) {
        const take = Math.min(session.buffer.length, session.pendingLiteral.bytesRemaining);
        session.pendingLiteral.chunks.push(session.buffer.subarray(0, take));
        session.buffer = session.buffer.subarray(take);
        session.pendingLiteral.bytesRemaining -= take;

        if (session.pendingLiteral.bytesRemaining === 0) {
          // Wait for trailing CRLF after literal
          const nlIdx = session.buffer.indexOf("\n");
          if (nlIdx < 0) return;
          session.buffer = session.buffer.subarray(nlIdx + 1);
          const lit = session.pendingLiteral;
          session.pendingLiteral = null;
          const literalData = Buffer.concat(lit.chunks);
          this.handleAppendWithLiteral(session, lit.tag, lit.prefixCommand, literalData);
          continue;
        }
        return;
      }

      const nlIdx = session.buffer.indexOf("\n");
      if (nlIdx < 0) return;

      const rawLine = session.buffer.subarray(0, nlIdx).toString("utf8").replace(/\r$/, "");
      session.buffer = session.buffer.subarray(nlIdx + 1);

      if (session.idling) {
        if (rawLine.trim().toUpperCase() === "DONE") {
          const tag = session.idleTag ?? "*";
          session.idling = false;
          session.idleTag = null;
          session.socket.write(`${tag} OK IDLE terminated\r\n`);
        }
        continue;
      }

      if (session.pendingAuth) {
        const { tag, mechanism } = session.pendingAuth;
        session.pendingAuth = null;
        this.completeAuth(session, tag, mechanism, rawLine.trim());
        continue;
      }

      if (!rawLine.trim()) continue;

      // Check for trailing literal {N} or {N+} (used by APPEND)
      const litMatch = rawLine.match(/\{(\d+)(\+)?\}$/);
      if (litMatch) {
        const size = Number(litMatch[1]);
        const nonSync = Boolean(litMatch[2]);
        const sp = rawLine.indexOf(" ");
        const tag = sp > 0 ? rawLine.slice(0, sp) : "*";
        const rest = sp > 0 ? rawLine.slice(sp + 1) : "";
        const prefixCommand = rest.replace(/\{\d+\+?\}$/, "").trim();
        session.pendingLiteral = {
          tag,
          commandLine: rawLine,
          bytesRemaining: size,
          chunks: [],
          prefixCommand,
        };
        if (!nonSync) {
          session.socket.write("+ Ready for literal data\r\n");
        }
        continue;
      }

      this.handleLine(session, rawLine);
    }
  }

  private write(session: ImapSession, text: string): void {
    if (!session.socket.destroyed) {
      session.socket.write(text);
    }
  }

  private verifyCredentials(username: string, secret: string, isToken: boolean): boolean {
    if (!this.users) return true;
    const entry = this.users[username];
    if (!entry) return false;
    if (isToken) return entry.oauthToken === secret;
    return entry.password === secret;
  }

  private completeAuth(session: ImapSession, tag: string, mechanism: string, b64Payload: string): void {
    if (b64Payload === "*") {
      this.write(session, `${tag} BAD Authentication cancelled\r\n`);
      return;
    }
    const decoded = Buffer.from(b64Payload, "base64").toString("utf8");
    if (mechanism === "PLAIN") {
      const parts = decoded.split("\x00");
      const user = parts[1] ?? "";
      const pass = parts[2] ?? "";
      if (this.verifyCredentials(user, pass, false)) {
        session.state = "AUTHENTICATED";
        session.user = user;
        this.write(session, `${tag} OK [CAPABILITY ${CAPABILITIES.join(" ")}] Logged in\r\n`);
      } else {
        this.write(session, `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
      }
      return;
    }
    if (mechanism === "XOAUTH2") {
      const userMatch = decoded.match(/user=([^\x01]+)/);
      const tokenMatch = decoded.match(/auth=Bearer ([^\x01]+)/i);
      const user = userMatch?.[1] ?? "";
      const token = tokenMatch?.[1] ?? "";
      if (this.verifyCredentials(user, token, true)) {
        session.state = "AUTHENTICATED";
        session.user = user;
        this.write(session, `${tag} OK [CAPABILITY ${CAPABILITIES.join(" ")}] XOAUTH2 authenticated\r\n`);
      } else {
        this.write(session, `${tag} NO [AUTHENTICATIONFAILED] XOAUTH2 failed\r\n`);
      }
      return;
    }
    this.write(session, `${tag} NO Unsupported authentication mechanism\r\n`);
  }

  private handleAppendWithLiteral(session: ImapSession, tag: string, prefixCommand: string, literalData: Buffer): void {
    if (session.state !== "AUTHENTICATED" && session.state !== "SELECTED") {
      this.write(session, `${tag} BAD Must authenticate first\r\n`);
      return;
    }
    const tokens = tokenizeArgs(prefixCommand);
    const cmd = (tokens[0] ?? "").toUpperCase();
    if (cmd !== "APPEND" || !tokens[1]) {
      this.write(session, `${tag} BAD Expected APPEND\r\n`);
      return;
    }
    const mailboxName = this.normalizeMailboxName(tokens[1]);
    const userMbs = this.mailboxesFor(session.user);
    const mb = userMbs.get(mailboxName);
    if (!mb) {
      this.write(session, `${tag} NO [TRYCREATE] Mailbox does not exist\r\n`);
      return;
    }

    let flags: string[] = [];
    let date = new Date();
    for (const tok of tokens.slice(2)) {
      if (tok.startsWith("(") && tok.endsWith(")")) {
        flags = tok.slice(1, -1).trim().split(/\s+/).filter(Boolean);
      } else {
        const parsed = new Date(tok);
        if (!Number.isNaN(parsed.getTime())) date = parsed;
      }
    }

    const rec = this.appendRawTo(session.user ?? this.defaultUser, mailboxName, literalData, flags, date);
    this.write(session, `${tag} OK [APPENDUID ${mb.uidValidity} ${rec.uid}] APPEND completed\r\n`);
  }

  private handleLine(session: ImapSession, line: string): void {
    const sp = line.indexOf(" ");
    if (sp <= 0) {
      this.write(session, `* BAD Invalid command\r\n`);
      return;
    }
    const tag = line.slice(0, sp);
    const rest = line.slice(sp + 1).trim();
    const cmdSp = rest.indexOf(" ");
    const rawCmd = (cmdSp < 0 ? rest : rest.slice(0, cmdSp)).toUpperCase();
    const argStr = cmdSp < 0 ? "" : rest.slice(cmdSp + 1).trim();

    // Any-state commands
    if (rawCmd === "CAPABILITY") {
      this.write(session, `* CAPABILITY ${CAPABILITIES.join(" ")}\r\n${tag} OK CAPABILITY completed\r\n`);
      return;
    }
    if (rawCmd === "NOOP") {
      this.write(session, `${tag} OK NOOP completed\r\n`);
      return;
    }
    if (rawCmd === "LOGOUT") {
      session.state = "LOGOUT";
      this.write(session, `* BYE FakeImapServer logging out\r\n${tag} OK LOGOUT completed\r\n`);
      session.socket.end();
      return;
    }
    if (rawCmd === "ID") {
      this.write(session, `* ID ("name" "FakeImapServer" "version" "1.0")\r\n${tag} OK ID completed\r\n`);
      return;
    }

    // Auth commands
    if (rawCmd === "LOGIN") {
      const args = tokenizeArgs(argStr);
      const user = args[0] ?? "";
      const pass = args[1] ?? "";
      if (this.verifyCredentials(user, pass, false)) {
        session.state = "AUTHENTICATED";
        session.user = user;
        this.write(session, `${tag} OK [CAPABILITY ${CAPABILITIES.join(" ")}] LOGIN completed\r\n`);
      } else {
        this.write(session, `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
      }
      return;
    }
    if (rawCmd === "AUTHENTICATE") {
      const args = tokenizeArgs(argStr);
      const mech = (args[0] ?? "").toUpperCase();
      if (mech !== "PLAIN" && mech !== "XOAUTH2") {
        this.write(session, `${tag} NO Unsupported mechanism ${mech}\r\n`);
        return;
      }
      if (args[1]) {
        this.completeAuth(session, tag, mech, args[1]);
      } else {
        session.pendingAuth = { tag, mechanism: mech };
        this.write(session, `+ \r\n`);
      }
      return;
    }

    if (session.state === "NOT_AUTHENTICATED") {
      this.write(session, `${tag} BAD Command ${rawCmd} requires authentication\r\n`);
      return;
    }

    // Authenticated-state commands
    const userMbs = this.mailboxesFor(session.user);
    if (rawCmd === "ENABLE") {
      const caps = argStr.toUpperCase().split(/\s+/).filter(Boolean);
      const enabled: string[] = [];
      if (caps.includes("CONDSTORE")) {
        session.condstoreEnabled = true;
        enabled.push("CONDSTORE");
      }
      this.write(session, `* ENABLED${enabled.length ? " " + enabled.join(" ") : ""}\r\n${tag} OK ENABLE completed\r\n`);
      return;
    }
    if (rawCmd === "NAMESPACE") {
      this.write(session, `* NAMESPACE (("" ${quoteImapString(this.delimiter)})) NIL NIL\r\n${tag} OK NAMESPACE completed\r\n`);
      return;
    }
    if (rawCmd === "LIST" || rawCmd === "LSUB") {
      const args = tokenizeArgs(argStr);
      const ref = args[0] ?? "";
      const pattern = args[1] ?? "*";
      if (pattern === "") {
        this.write(session, `* ${rawCmd} (\\Noselect) ${quoteImapString(this.delimiter)} ""\r\n${tag} OK ${rawCmd} completed\r\n`);
        return;
      }
      const fullPattern = ref ? `${ref}${pattern}` : pattern;
      for (const mb of userMbs.values()) {
        if (rawCmd === "LSUB" && !mb.subscribed) continue;
        if (!matchListPattern(mb.name, fullPattern, this.delimiter)) continue;
        const hasChildren = [...userMbs.keys()].some(
          (other) => other !== mb.name && other.startsWith(`${mb.name}${this.delimiter}`),
        );
        const attrs = [hasChildren ? "\\HasChildren" : "\\HasNoChildren"];
        if (mb.specialUse) attrs.push(mb.specialUse);
        this.write(session, `* ${rawCmd} (${attrs.join(" ")}) ${quoteImapString(this.delimiter)} ${quoteImapString(mb.name)}\r\n`);
      }
      this.write(session, `${tag} OK ${rawCmd} completed\r\n`);
      return;
    }
    if (rawCmd === "SUBSCRIBE" || rawCmd === "UNSUBSCRIBE") {
      const name = this.normalizeMailboxName(tokenizeArgs(argStr)[0] ?? "");
      const mb = userMbs.get(name);
      if (!mb) {
        this.write(session, `${tag} NO Mailbox does not exist\r\n`);
        return;
      }
      mb.subscribed = rawCmd === "SUBSCRIBE";
      this.write(session, `${tag} OK ${rawCmd} completed\r\n`);
      return;
    }
    if (rawCmd === "CREATE") {
      const name = this.normalizeMailboxName(tokenizeArgs(argStr)[0] ?? "");
      if (!name) {
        this.write(session, `${tag} BAD Mailbox name required\r\n`);
        return;
      }
      if (userMbs.has(name)) {
        this.write(session, `${tag} NO [ALREADYEXISTS] Mailbox already exists\r\n`);
        return;
      }
      this.createMailboxIn(userMbs, name);
      this.write(session, `${tag} OK CREATE completed\r\n`);
      return;
    }
    if (rawCmd === "DELETE") {
      const name = this.normalizeMailboxName(tokenizeArgs(argStr)[0] ?? "");
      if (name === "INBOX" || !userMbs.has(name)) {
        this.write(session, `${tag} NO Cannot delete mailbox\r\n`);
        return;
      }
      const doomed = userMbs.get(name)!;
      if (this.profile === "proton" && name !== "All Mail") {
        const allMail = userMbs.get("All Mail");
        if (allMail && doomed.messages.length > 0) {
          const doomedMsgIds = new Set(doomed.messages.map((m) => m.parsed.messageId));
          allMail.messages = allMail.messages.filter((m) => !doomedMsgIds.has(m.parsed.messageId));
        }
      }
      userMbs.delete(name);
      this.write(session, `${tag} OK DELETE completed\r\n`);
      return;
    }
    if (rawCmd === "RENAME") {
      const args = tokenizeArgs(argStr);
      const from = this.normalizeMailboxName(args[0] ?? "");
      const to = this.normalizeMailboxName(args[1] ?? "");
      const mb = userMbs.get(from);
      if (!mb || !to || userMbs.has(to)) {
        this.write(session, `${tag} NO Cannot rename mailbox\r\n`);
        return;
      }
      if (from === "INBOX") {
        const dest = this.createMailboxIn(userMbs, to);
        dest.messages.push(...mb.messages);
        mb.messages = [];
      } else {
        userMbs.delete(from);
        mb.name = to;
        userMbs.set(to, mb);
      }
      this.write(session, `${tag} OK RENAME completed\r\n`);
      return;
    }
    if (rawCmd === "STATUS") {
      const args = tokenizeArgs(argStr);
      const name = this.normalizeMailboxName(args[0] ?? "");
      const mb = userMbs.get(name);
      if (!mb) {
        this.write(session, `${tag} NO Mailbox does not exist\r\n`);
        return;
      }
      const itemsRaw = (args[1] ?? "()").replace(/^\(|\)$/g, "").trim().toUpperCase().split(/\s+/).filter(Boolean);
      const pairs: string[] = [];
      for (const item of itemsRaw) {
        if (item === "MESSAGES") pairs.push(`MESSAGES ${mb.messages.length}`);
        else if (item === "RECENT") pairs.push(`RECENT ${mb.messages.filter((m) => m.flags.has("\\Recent")).length}`);
        else if (item === "UIDNEXT") pairs.push(`UIDNEXT ${mb.uidNext}`);
        else if (item === "UIDVALIDITY") pairs.push(`UIDVALIDITY ${mb.uidValidity}`);
        else if (item === "UNSEEN") pairs.push(`UNSEEN ${mb.messages.filter((m) => !m.flags.has("\\Seen")).length}`);
        else if (item === "HIGHESTMODSEQ") pairs.push(`HIGHESTMODSEQ ${mb.highestModSeq}`);
      }
      this.write(session, `* STATUS ${quoteImapString(mb.name)} (${pairs.join(" ")})\r\n${tag} OK STATUS completed\r\n`);
      return;
    }
    if (rawCmd === "SELECT" || rawCmd === "EXAMINE") {
      const args = tokenizeArgs(argStr);
      const name = this.normalizeMailboxName(args[0] ?? "");
      const mb = userMbs.get(name);
      if (!mb) {
        this.write(session, `${tag} NO [NONEXISTENT] Mailbox does not exist\r\n`);
        return;
      }
      session.state = "SELECTED";
      session.selectedMailbox = mb.name;
      session.readOnly = rawCmd === "EXAMINE";
      if (argStr.toUpperCase().includes("CONDSTORE")) {
        session.condstoreEnabled = true;
      }
      const firstUnseenIdx = mb.messages.findIndex((m) => !m.flags.has("\\Seen"));
      const recentCount = mb.messages.filter((m) => m.flags.has("\\Recent")).length;
      let resp = "";
      resp += `* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n`;
      resp += `* OK [PERMANENTFLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft \\*)] Flags permitted\r\n`;
      resp += `* ${mb.messages.length} EXISTS\r\n`;
      resp += `* ${recentCount} RECENT\r\n`;
      if (firstUnseenIdx >= 0) {
        resp += `* OK [UNSEEN ${firstUnseenIdx + 1}] First unseen\r\n`;
      }
      resp += `* OK [UIDVALIDITY ${mb.uidValidity}] UIDs valid\r\n`;
      resp += `* OK [UIDNEXT ${mb.uidNext}] Predicted next UID\r\n`;
      resp += `* OK [HIGHESTMODSEQ ${mb.highestModSeq}] Highest\r\n`;
      resp += `${tag} OK [${session.readOnly ? "READ-ONLY" : "READ-WRITE"}] ${rawCmd} completed\r\n`;
      this.write(session, resp);
      return;
    }

    // Selected-state commands
    if (session.state !== "SELECTED" || !session.selectedMailbox) {
      this.write(session, `${tag} BAD Command ${rawCmd} requires a selected mailbox\r\n`);
      return;
    }
    const mb = userMbs.get(session.selectedMailbox);
    if (!mb) {
      this.write(session, `${tag} NO Selected mailbox no longer exists\r\n`);
      return;
    }

    if (rawCmd === "CHECK") {
      this.write(session, `${tag} OK CHECK completed\r\n`);
      return;
    }
    if (rawCmd === "UNSELECT") {
      session.selectedMailbox = null;
      session.state = "AUTHENTICATED";
      this.write(session, `${tag} OK UNSELECT completed\r\n`);
      return;
    }
    if (rawCmd === "CLOSE") {
      if (!session.readOnly) {
        mb.messages = mb.messages.filter((m) => !m.flags.has("\\Deleted"));
      }
      session.selectedMailbox = null;
      session.state = "AUTHENTICATED";
      this.write(session, `${tag} OK CLOSE completed\r\n`);
      return;
    }
    if (rawCmd === "IDLE") {
      session.idling = true;
      session.idleTag = tag;
      this.write(session, `+ idling\r\n`);
      return;
    }
    if (rawCmd === "EXPUNGE") {
      if (session.readOnly) {
        this.write(session, `${tag} NO Mailbox is read-only\r\n`);
        return;
      }
      this.doExpunge(session, mb, tag, null);
      return;
    }
    if (rawCmd === "UID") {
      const subSp = argStr.indexOf(" ");
      const subCmd = (subSp < 0 ? argStr : argStr.slice(0, subSp)).toUpperCase();
      const subArgs = subSp < 0 ? "" : argStr.slice(subSp + 1).trim();
      if (subCmd === "FETCH") {
        this.doFetch(session, mb, tag, subArgs, true);
      } else if (subCmd === "SEARCH") {
        this.doSearch(session, mb, tag, subArgs, true);
      } else if (subCmd === "STORE") {
        this.doStore(session, mb, tag, subArgs, true);
      } else if (subCmd === "COPY") {
        this.doCopyOrMove(session, mb, tag, subArgs, true, false);
      } else if (subCmd === "MOVE") {
        this.doCopyOrMove(session, mb, tag, subArgs, true, true);
      } else if (subCmd === "EXPUNGE") {
        if (session.readOnly) {
          this.write(session, `${tag} NO Mailbox is read-only\r\n`);
          return;
        }
        const maxUid = mb.messages[mb.messages.length - 1]?.uid ?? 0;
        const ranges = parseSequenceSet(subArgs, maxUid);
        this.doExpunge(session, mb, tag, ranges);
      } else {
        this.write(session, `${tag} BAD Unsupported UID subcommand ${subCmd}\r\n`);
      }
      return;
    }
    if (rawCmd === "FETCH") {
      this.doFetch(session, mb, tag, argStr, false);
      return;
    }
    if (rawCmd === "SEARCH") {
      this.doSearch(session, mb, tag, argStr, false);
      return;
    }
    if (rawCmd === "STORE") {
      this.doStore(session, mb, tag, argStr, false);
      return;
    }
    if (rawCmd === "COPY") {
      this.doCopyOrMove(session, mb, tag, argStr, false, false);
      return;
    }
    if (rawCmd === "MOVE") {
      this.doCopyOrMove(session, mb, tag, argStr, false, true);
      return;
    }

    this.write(session, `${tag} BAD Unknown command ${rawCmd}\r\n`);
  }

  private doExpunge(session: ImapSession, mb: ImapMailbox, tag: string, uidRanges: Array<[number, number]> | null): void {
    let resp = "";
    const expungedMessageIds: string[] = [];
    let i = 0;
    while (i < mb.messages.length) {
      const msg = mb.messages[i]!;
      if (msg.flags.has("\\Deleted") && (!uidRanges || inSequenceSet(msg.uid, uidRanges))) {
        mb.messages.splice(i, 1);
        if (msg.parsed.messageId) expungedMessageIds.push(msg.parsed.messageId);
        resp += `* ${i + 1} EXPUNGE\r\n`;
      } else {
        i++;
      }
    }
    // In Proton Bridge, expunging from Drafts or Trash permanently deletes the message from All Mail as well.
    if (
      this.profile === "proton" &&
      (mb.name === "Drafts" || mb.name === "Trash") &&
      expungedMessageIds.length > 0 &&
      session.user
    ) {
      const allMail = this.getUserMailboxes(session.user).get("All Mail");
      if (allMail) {
        const expungedSet = new Set(expungedMessageIds);
        allMail.messages = allMail.messages.filter(
          (m) => !m.parsed.messageId || !expungedSet.has(m.parsed.messageId),
        );
      }
    }
    if (resp) this.notifyMailbox(session.user, mb.name, resp, session);
    this.write(session, `${resp}${tag} OK EXPUNGE completed\r\n`);
  }

  private doSearch(session: ImapSession, mb: ImapMailbox, tag: string, argStr: string, useUid: boolean): void {
    const tokens = tokenizeArgs(argStr);
    let idx = 0;
    if (tokens[0]?.toUpperCase() === "CHARSET") {
      idx = 2; // skip CHARSET <name>
    }
    const criteria = tokens.slice(idx);

    const evaluate = (msg: ImapMessageRecord, seq: number, toks: string[]): boolean => {
      let pos = 0;
      const evalOne = (): boolean => {
        if (pos >= toks.length) return true;
        const tok = toks[pos++]!;
        if (tok.startsWith("(") && tok.endsWith(")")) {
          return evaluate(msg, seq, tokenizeArgs(tok.slice(1, -1)));
        }
        const upper = tok.toUpperCase();
        switch (upper) {
          case "ALL": return true;
          case "SEEN": return msg.flags.has("\\Seen");
          case "UNSEEN": return !msg.flags.has("\\Seen");
          case "FLAGGED": return msg.flags.has("\\Flagged");
          case "UNFLAGGED": return !msg.flags.has("\\Flagged");
          case "DELETED": return msg.flags.has("\\Deleted");
          case "UNDELETED": return !msg.flags.has("\\Deleted");
          case "ANSWERED": return msg.flags.has("\\Answered");
          case "UNANSWERED": return !msg.flags.has("\\Answered");
          case "DRAFT": return msg.flags.has("\\Draft");
          case "UNDRAFT": return !msg.flags.has("\\Draft");
          case "RECENT": return msg.flags.has("\\Recent");
          case "NOT": return !evalOne();
          case "OR": {
            const a = evalOne();
            const b = evalOne();
            return a || b;
          }
          case "UID": {
            const setSpec = toks[pos++] ?? "";
            const maxUid = mb.messages[mb.messages.length - 1]?.uid ?? 0;
            return inSequenceSet(msg.uid, parseSequenceSet(setSpec, maxUid));
          }
          case "FROM": {
            const val = (toks[pos++] ?? "").toLowerCase();
            const h = msg.parsed.headers.find((x) => x.name.toLowerCase() === "from")?.value ?? "";
            return h.toLowerCase().includes(val);
          }
          case "TO": {
            const val = (toks[pos++] ?? "").toLowerCase();
            const h = msg.parsed.headers.find((x) => x.name.toLowerCase() === "to")?.value ?? "";
            return h.toLowerCase().includes(val);
          }
          case "SUBJECT": {
            const val = (toks[pos++] ?? "").toLowerCase();
            return msg.parsed.subject.toLowerCase().includes(val);
          }
          case "BODY": {
            const val = (toks[pos++] ?? "").toLowerCase();
            return msg.parsed.textBody.toLowerCase().includes(val) || msg.parsed.htmlBody.toLowerCase().includes(val);
          }
          case "TEXT": {
            const val = (toks[pos++] ?? "").toLowerCase();
            return msg.raw.toString("utf8").toLowerCase().includes(val);
          }
          case "HEADER": {
            const name = (toks[pos++] ?? "").toLowerCase();
            const val = (toks[pos++] ?? "").toLowerCase();
            return msg.parsed.headers.some((h) => h.name.toLowerCase() === name && h.value.toLowerCase().includes(val));
          }
          case "SINCE": {
            const ts = parseImapSearchDate(toks[pos++] ?? "");
            return ts !== null ? msg.internalDate.getTime() >= ts : true;
          }
          case "BEFORE": {
            const ts = parseImapSearchDate(toks[pos++] ?? "");
            return ts !== null ? msg.internalDate.getTime() < ts : true;
          }
          case "ON": {
            const ts = parseImapSearchDate(toks[pos++] ?? "");
            if (ts === null) return true;
            const t = msg.internalDate.getTime();
            return t >= ts && t < ts + 86_400_000;
          }
          case "LARGER": {
            const n = Number(toks[pos++] ?? 0);
            return msg.raw.length > n;
          }
          case "SMALLER": {
            const n = Number(toks[pos++] ?? 0);
            return msg.raw.length < n;
          }
          default: {
            // Sequence set criterion
            if (/^[\d:*,-]+$/.test(tok)) {
              return inSequenceSet(seq, parseSequenceSet(tok, mb.messages.length));
            }
            return true;
          }
        }
      };

      while (pos < toks.length) {
        if (!evalOne()) return false;
      }
      return true;
    };

    const hits: number[] = [];
    for (let i = 0; i < mb.messages.length; i++) {
      const msg = mb.messages[i]!;
      if (evaluate(msg, i + 1, criteria)) {
        hits.push(useUid ? msg.uid : i + 1);
      }
    }

    this.write(session, `* SEARCH${hits.length ? " " + hits.join(" ") : ""}\r\n${tag} OK ${useUid ? "UID " : ""}SEARCH completed\r\n`);
  }

  private expandFetchItems(rawItemSpec: string): string[] {
    const trimmed = rawItemSpec.trim();
    const inner = trimmed.startsWith("(") && trimmed.endsWith(")") ? trimmed.slice(1, -1).trim() : trimmed;
    const upper = inner.toUpperCase();
    if (upper === "ALL") return ["FLAGS", "INTERNALDATE", "RFC822.SIZE", "ENVELOPE"];
    if (upper === "FAST") return ["FLAGS", "INTERNALDATE", "RFC822.SIZE"];
    if (upper === "FULL") return ["FLAGS", "INTERNALDATE", "RFC822.SIZE", "ENVELOPE", "BODY"];
    return tokenizeArgs(inner);
  }

  private extractSectionBytes(msg: ImapMessageRecord, section: string): Buffer {
    const rawStr = msg.raw.toString("utf8");
    const { headerBlock, body } = splitHeadersAndBody(rawStr);
    const upper = section.toUpperCase();

    if (upper === "") return msg.raw;
    if (upper === "HEADER") return Buffer.from(headerBlock + "\r\n\r\n", "utf8");
    if (upper === "TEXT") return Buffer.from(body, "utf8");

    const fieldsMatch = section.match(/^HEADER\.FIELDS(?:\.(NOT))?\s+\(([^)]+)\)$/i);
    if (fieldsMatch) {
      const negate = Boolean(fieldsMatch[1]);
      const wanted = fieldsMatch[2]!.trim().toLowerCase().split(/\s+/);
      const selected = msg.parsed.headers.filter((h) => {
        const hit = wanted.includes(h.name.toLowerCase());
        return negate ? !hit : hit;
      });
      const text = selected.map((h) => `${h.name}: ${h.value}`).join("\r\n") + "\r\n\r\n";
      return Buffer.from(text, "utf8");
    }

    // Simple part numbering: 1 = text/plain or body, 1.1 = text/plain, 1.2 = text/html, 2+ = attachments
    if (section === "1" || section === "1.1") {
      return Buffer.from(msg.parsed.textBody || msg.parsed.htmlBody || body, "utf8");
    }
    if (section === "1.2") {
      return Buffer.from(msg.parsed.htmlBody || "", "utf8");
    }
    const partNum = Number(section);
    if (Number.isInteger(partNum) && partNum >= 2) {
      const att = msg.parsed.attachments[partNum - 2];
      if (att) return Buffer.from(att.content.toString("base64"), "utf8");
    }
    return Buffer.alloc(0);
  }

  private doFetch(session: ImapSession, mb: ImapMailbox, tag: string, argStr: string, useUid: boolean): void {
    const tokens = tokenizeArgs(argStr);
    const setSpec = tokens[0] ?? "";
    const itemSpec = tokens[1] ?? "()";
    const modifierSpec = tokens[2] ?? "";

    let changedSince: number | null = null;
    const csMatch = modifierSpec.match(/CHANGEDSINCE\s+(\d+)/i);
    if (csMatch) changedSince = Number(csMatch[1]);

    const items = this.expandFetchItems(itemSpec);
    if (useUid && !items.some((it) => it.toUpperCase() === "UID")) {
      items.unshift("UID");
    }
    if (changedSince !== null && !items.some((it) => it.toUpperCase() === "MODSEQ")) {
      items.push("MODSEQ");
    }

    const maxVal = useUid ? (mb.messages[mb.messages.length - 1]?.uid ?? 0) : mb.messages.length;
    const ranges = parseSequenceSet(setSpec, maxVal);

    for (let i = 0; i < mb.messages.length; i++) {
      const msg = mb.messages[i]!;
      const idVal = useUid ? msg.uid : i + 1;
      if (!inSequenceSet(idVal, ranges)) continue;
      if (changedSince !== null && msg.modSeq <= changedSince) continue;

      const chunks: Array<string | Buffer> = [];
      let sawNonPeekBody = false;

      for (const rawItem of items) {
        const upper = rawItem.toUpperCase();
        if (upper === "UID") {
          chunks.push(`UID ${msg.uid}`);
        } else if (upper === "FLAGS") {
          chunks.push(`FLAGS (${[...msg.flags].join(" ")})`);
        } else if (upper === "INTERNALDATE") {
          chunks.push(`INTERNALDATE ${quoteImapString(formatImapDate(msg.internalDate))}`);
        } else if (upper === "RFC822.SIZE") {
          chunks.push(`RFC822.SIZE ${msg.raw.length}`);
        } else if (upper === "MODSEQ") {
          chunks.push(`MODSEQ (${msg.modSeq})`);
        } else if (upper === "ENVELOPE") {
          chunks.push(`ENVELOPE ${formatEnvelope(msg.parsed)}`);
        } else if (upper === "BODYSTRUCTURE" || upper === "BODY") {
          chunks.push(`${upper} ${formatBodyStructure(msg.parsed)}`);
        } else if (upper === "RFC822") {
          sawNonPeekBody = true;
          chunks.push(`RFC822 {${msg.raw.length}}\r\n`, msg.raw);
        } else if (upper === "RFC822.HEADER") {
          const bytes = this.extractSectionBytes(msg, "HEADER");
          chunks.push(`RFC822.HEADER {${bytes.length}}\r\n`, bytes);
        } else if (upper === "RFC822.TEXT") {
          sawNonPeekBody = true;
          const bytes = this.extractSectionBytes(msg, "TEXT");
          chunks.push(`RFC822.TEXT {${bytes.length}}\r\n`, bytes);
        } else {
          const bodyMatch = rawItem.match(/^BODY(\.PEEK)?\[([^\]]*)\](?:<(\d+)\.(\d+)>)?$/i);
          if (bodyMatch) {
            const isPeek = Boolean(bodyMatch[1]);
            const section = bodyMatch[2] ?? "";
            const offset = bodyMatch[3] !== undefined ? Number(bodyMatch[3]) : null;
            const count = bodyMatch[4] !== undefined ? Number(bodyMatch[4]) : null;
            if (!isPeek) sawNonPeekBody = true;
            let bytes = this.extractSectionBytes(msg, section);
            const partialSuffix = offset !== null ? `<${offset}>` : "";
            if (offset !== null && count !== null) {
              bytes = bytes.subarray(offset, offset + count);
            }
            chunks.push(`BODY[${section}]${partialSuffix} {${bytes.length}}\r\n`, bytes);
          }
        }
      }

      if (sawNonPeekBody && !session.readOnly && !msg.flags.has("\\Seen")) {
        msg.flags.add("\\Seen");
        msg.modSeq = ++mb.highestModSeq;
      }

      // Assemble untagged FETCH response with proper spacing between items
      const outBufs: Buffer[] = [Buffer.from(`* ${i + 1} FETCH (`, "utf8")];
      let needSpace = false;
      for (const ch of chunks) {
        if (typeof ch === "string") {
          if (needSpace) outBufs.push(Buffer.from(" ", "utf8"));
          outBufs.push(Buffer.from(ch, "utf8"));
          needSpace = !ch.endsWith("\r\n");
        } else {
          outBufs.push(ch);
          needSpace = true;
        }
      }
      outBufs.push(Buffer.from(")\r\n", "utf8"));
      if (!session.socket.destroyed) {
        session.socket.write(Buffer.concat(outBufs));
      }
    }

    this.write(session, `${tag} OK ${useUid ? "UID " : ""}FETCH completed\r\n`);
  }

  private doStore(session: ImapSession, mb: ImapMailbox, tag: string, argStr: string, useUid: boolean): void {
    if (session.readOnly) {
      this.write(session, `${tag} NO Mailbox is read-only\r\n`);
      return;
    }
    const tokens = tokenizeArgs(argStr);
    const setSpec = tokens[0] ?? "";
    let idx = 1;
    let unchangedSince: number | null = null;
    if (tokens[idx]?.startsWith("(") && tokens[idx]!.toUpperCase().includes("UNCHANGEDSINCE")) {
      const m = tokens[idx]!.match(/UNCHANGEDSINCE\s+(\d+)/i);
      if (m) unchangedSince = Number(m[1]);
      idx++;
    }
    const action = (tokens[idx++] ?? "").toUpperCase();
    const flagToken = tokens[idx] ?? "()";
    const newFlags = flagToken.replace(/^\(|\)$/g, "").trim().split(/\s+/).filter(Boolean);
    const silent = action.endsWith(".SILENT");
    const mode = action.replace(".SILENT", "");

    const maxVal = useUid ? (mb.messages[mb.messages.length - 1]?.uid ?? 0) : mb.messages.length;
    const ranges = parseSequenceSet(setSpec, maxVal);
    const modifiedFail: number[] = [];

    for (let i = 0; i < mb.messages.length; i++) {
      const msg = mb.messages[i]!;
      const idVal = useUid ? msg.uid : i + 1;
      if (!inSequenceSet(idVal, ranges)) continue;

      if (unchangedSince !== null && msg.modSeq > unchangedSince) {
        modifiedFail.push(idVal);
        continue;
      }

      if (mode === "FLAGS") {
        msg.flags = new Set(newFlags);
      } else if (mode === "+FLAGS") {
        for (const f of newFlags) msg.flags.add(f);
      } else if (mode === "-FLAGS") {
        for (const f of newFlags) msg.flags.delete(f);
      }
      msg.modSeq = ++mb.highestModSeq;

      const update = `* ${i + 1} FETCH (${useUid ? `UID ${msg.uid} ` : ""}FLAGS (${[...msg.flags].join(" ")})${session.condstoreEnabled ? ` MODSEQ (${msg.modSeq})` : ""})\r\n`;
      if (!silent) this.write(session, update);
      this.notifyMailbox(session.user, mb.name, update, session);
    }

    if (modifiedFail.length > 0) {
      this.write(session, `${tag} OK [MODIFIED ${modifiedFail.join(",")}] Conditional STORE failed for some messages\r\n`);
    } else {
      this.write(session, `${tag} OK ${useUid ? "UID " : ""}STORE completed\r\n`);
    }
  }

  private doCopyOrMove(
    session: ImapSession,
    mb: ImapMailbox,
    tag: string,
    argStr: string,
    useUid: boolean,
    isMove: boolean,
  ): void {
    const tokens = tokenizeArgs(argStr);
    const setSpec = tokens[0] ?? "";
    const destName = this.normalizeMailboxName(tokens[1] ?? "");
    const userMbs = this.mailboxesFor(session.user);
    const dest = userMbs.get(destName);
    if (!dest) {
      this.write(session, `${tag} NO [TRYCREATE] Destination mailbox does not exist\r\n`);
      return;
    }

    const maxVal = useUid ? (mb.messages[mb.messages.length - 1]?.uid ?? 0) : mb.messages.length;
    const ranges = parseSequenceSet(setSpec, maxVal);
    const srcUids: number[] = [];
    const dstUids: number[] = [];
    const matchedIndices: number[] = [];

    for (let i = 0; i < mb.messages.length; i++) {
      const msg = mb.messages[i]!;
      const idVal = useUid ? msg.uid : i + 1;
      if (!inSequenceSet(idVal, ranges)) continue;
      matchedIndices.push(i);
      srcUids.push(msg.uid);
      const copied = this.appendRawTo(session.user ?? this.defaultUser, dest.name, Buffer.from(msg.raw), [...msg.flags], new Date(msg.internalDate));
      dstUids.push(copied.uid);
    }

    const copyUidCode = srcUids.length
      ? `[COPYUID ${dest.uidValidity} ${srcUids.join(",")} ${dstUids.join(",")}]`
      : "";

    if (isMove) {
      if (copyUidCode) {
        this.write(session, `* OK ${copyUidCode} Moved\r\n`);
      }
      // Expunge from source in descending index order, emitting ascending shifted seq numbers
      let expungeResp = "";
      let removed = 0;
      for (const origIdx of matchedIndices) {
        const curIdx = origIdx - removed;
        mb.messages.splice(curIdx, 1);
        expungeResp += `* ${curIdx + 1} EXPUNGE\r\n`;
        removed++;
      }
      if (expungeResp) {
        this.write(session, expungeResp);
        this.notifyMailbox(session.user, mb.name, expungeResp, session);
      }
      this.write(session, `${tag} OK ${useUid ? "UID " : ""}MOVE completed\r\n`);
    } else {
      this.write(session, `${tag} OK ${copyUidCode ? copyUidCode + " " : ""}${useUid ? "UID " : ""}COPY completed\r\n`);
    }
  }
}
