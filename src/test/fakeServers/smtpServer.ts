/**
 * Minimal faithful in-memory RFC 5321 SMTP server for IMAP/Proton sending tests.
 *
 * Supports: EHLO, HELO, AUTH PLAIN, AUTH LOGIN, MAIL FROM, RCPT TO, DATA (with dot-unstuffing),
 * RSET, NOOP, QUIT, and optional delivery callback.
 */
import net from "node:net";
import type { AddressInfo } from "node:net";
import { parseMimeMessage } from "./mime";
import type { ParsedMimeMessage } from "./types";

export interface SmtpMessageRecord {
  id: string;
  authenticatedUser: string | null;
  mailFrom: string;
  rcptTo: string[];
  raw: Buffer;
  parsed: ParsedMimeMessage;
  receivedAt: Date;
}

export interface FakeSmtpServerOptions {
  /** Optional username -> password map. If omitted, any credentials are accepted. */
  users?: Record<string, string>;
  /** Optional callback invoked whenever a message is accepted via DATA. */
  onMessage?: (msg: SmtpMessageRecord) => void;
}

interface SmtpSession {
  socket: net.Socket;
  buffer: string;
  authenticatedUser: string | null;
  mailFrom: string | null;
  rcptTo: string[];
  inData: boolean;
  dataLines: string[];
  authLoginStep: null | "user" | "pass";
  authLoginUser: string;
}

export class FakeSmtpServer {
  readonly receivedMessages: SmtpMessageRecord[] = [];
  private users: Record<string, string> | null;
  private onMessage?: (msg: SmtpMessageRecord) => void;
  private server: net.Server | null = null;
  private sessions = new Set<SmtpSession>();
  private _address: { host: string; port: number } | null = null;
  private nextId = 1;

  /** Fault injection: reject the next N DATA completions with 451 temporary error. */
  failNextMessages = 0;

  constructor(options: FakeSmtpServerOptions = {}) {
    this.users = options.users ? { ...options.users } : null;
    this.onMessage = options.onMessage;
  }

  get address(): { host: string; port: number } | null {
    return this._address;
  }

  addUser(username: string, password: string): void {
    if (!this.users) this.users = {};
    this.users[username] = password;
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
    for (const s of this.sessions) s.socket.destroy();
    this.sessions.clear();
    if (!this.server) return;
    await new Promise<void>((resolve, reject) => {
      this.server!.close((err) => (err ? reject(err) : resolve()));
    });
    this.server = null;
    this._address = null;
  }

  private verify(user: string, pass: string): boolean {
    if (!this.users) return true;
    return this.users[user] === pass;
  }

  private write(session: SmtpSession, line: string): void {
    if (!session.socket.destroyed) session.socket.write(line);
  }

  private handleConnection(socket: net.Socket): void {
    const session: SmtpSession = {
      socket,
      buffer: "",
      authenticatedUser: null,
      mailFrom: null,
      rcptTo: [],
      inData: false,
      dataLines: [],
      authLoginStep: null,
      authLoginUser: "",
    };
    this.sessions.add(session);
    this.write(session, "220 FakeSmtpServer ESMTP ready\r\n");

    socket.on("data", (chunk: Buffer) => {
      session.buffer += chunk.toString("utf8");
      while (true) {
        const nl = session.buffer.indexOf("\n");
        if (nl < 0) break;
        const line = session.buffer.slice(0, nl).replace(/\r$/, "");
        session.buffer = session.buffer.slice(nl + 1);
        this.handleLine(session, line);
      }
    });
    socket.on("close", () => this.sessions.delete(session));
    socket.on("error", () => this.sessions.delete(session));
  }

  private handleLine(session: SmtpSession, line: string): void {
    if (session.inData) {
      if (line === ".") {
        session.inData = false;
        const raw = Buffer.from(session.dataLines.join("\r\n") + "\r\n", "utf8");
        session.dataLines = [];
        if (this.failNextMessages > 0) {
          this.failNextMessages -= 1;
          session.mailFrom = null;
          session.rcptTo = [];
          this.write(session, "451 4.3.0 Temporary server error\r\n");
          return;
        }
        const rec: SmtpMessageRecord = {
          id: `smtp-${this.nextId++}`,
          authenticatedUser: session.authenticatedUser,
          mailFrom: session.mailFrom ?? "",
          rcptTo: [...session.rcptTo],
          raw,
          parsed: parseMimeMessage(raw),
          receivedAt: new Date(),
        };
        this.receivedMessages.push(rec);
        this.onMessage?.(rec);
        session.mailFrom = null;
        session.rcptTo = [];
        this.write(session, `250 2.0.0 OK queued as ${rec.id}\r\n`);
        return;
      }
      // RFC 5321 dot-unstuffing
      session.dataLines.push(line.startsWith("..") ? line.slice(1) : line);
      return;
    }

    if (session.authLoginStep === "user") {
      session.authLoginUser = Buffer.from(line.trim(), "base64").toString("utf8");
      session.authLoginStep = "pass";
      this.write(session, "334 UGFzc3dvcmQ6\r\n");
      return;
    }
    if (session.authLoginStep === "pass") {
      const pass = Buffer.from(line.trim(), "base64").toString("utf8");
      session.authLoginStep = null;
      if (this.verify(session.authLoginUser, pass)) {
        session.authenticatedUser = session.authLoginUser;
        this.write(session, "235 2.7.0 Authentication successful\r\n");
      } else {
        this.write(session, "535 5.7.8 Authentication credentials invalid\r\n");
      }
      return;
    }

    const upper = line.toUpperCase();
    if (upper.startsWith("EHLO")) {
      this.write(
        session,
        "250-FakeSmtpServer\r\n250-AUTH PLAIN LOGIN\r\n250-8BITMIME\r\n250 SIZE 26214400\r\n",
      );
      return;
    }
    if (upper.startsWith("HELO")) {
      this.write(session, "250 FakeSmtpServer\r\n");
      return;
    }
    if (upper.startsWith("AUTH PLAIN")) {
      const b64 = line.slice("AUTH PLAIN".length).trim();
      const parts = Buffer.from(b64, "base64").toString("utf8").split("\x00");
      const user = parts[1] ?? "";
      const pass = parts[2] ?? "";
      if (this.verify(user, pass)) {
        session.authenticatedUser = user;
        this.write(session, "235 2.7.0 Authentication successful\r\n");
      } else {
        this.write(session, "535 5.7.8 Authentication credentials invalid\r\n");
      }
      return;
    }
    if (upper.startsWith("AUTH LOGIN")) {
      session.authLoginStep = "user";
      this.write(session, "334 VXNlcm5hbWU6\r\n");
      return;
    }
    if (upper.startsWith("MAIL FROM:")) {
      const m = line.match(/MAIL FROM:\s*<([^>]*)>/i);
      session.mailFrom = m?.[1] ?? line.slice("MAIL FROM:".length).trim();
      session.rcptTo = [];
      this.write(session, "250 2.1.0 OK\r\n");
      return;
    }
    if (upper.startsWith("RCPT TO:")) {
      const m = line.match(/RCPT TO:\s*<([^>]*)>/i);
      session.rcptTo.push(m?.[1] ?? line.slice("RCPT TO:".length).trim());
      this.write(session, "250 2.1.5 OK\r\n");
      return;
    }
    if (upper === "DATA") {
      session.inData = true;
      session.dataLines = [];
      this.write(session, "354 End data with <CR><LF>.<CR><LF>\r\n");
      return;
    }
    if (upper === "RSET") {
      session.mailFrom = null;
      session.rcptTo = [];
      this.write(session, "250 2.0.0 OK\r\n");
      return;
    }
    if (upper === "NOOP") {
      this.write(session, "250 2.0.0 OK\r\n");
      return;
    }
    if (upper === "QUIT") {
      this.write(session, "221 2.0.0 Bye\r\n");
      session.socket.end();
      return;
    }
    this.write(session, "500 5.5.1 Command unrecognized\r\n");
  }
}
