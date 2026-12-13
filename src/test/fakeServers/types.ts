/**
 * Shared types for the in-memory fake mail servers (Gmail, IMAP, EWS, Microsoft Graph).
 */

export interface EmailAddress {
  name?: string;
  address: string;
}

export interface EmailAttachment {
  id: string;
  filename: string;
  contentType: string;
  content: Buffer;
  contentId?: string;
  isInline?: boolean;
}

export interface EmailHeader {
  name: string;
  value: string;
}

export interface ParsedMimeMessage {
  headers: EmailHeader[];
  from?: EmailAddress;
  sender?: EmailAddress;
  to: EmailAddress[];
  cc: EmailAddress[];
  bcc: EmailAddress[];
  replyTo: EmailAddress[];
  subject: string;
  date: Date;
  messageId: string;
  inReplyTo?: string;
  references: string[];
  textBody: string;
  htmlBody: string;
  attachments: EmailAttachment[];
  raw: Buffer;
}

export interface BuildMimeOptions {
  from: string | EmailAddress;
  to?: Array<string | EmailAddress>;
  cc?: Array<string | EmailAddress>;
  bcc?: Array<string | EmailAddress>;
  replyTo?: Array<string | EmailAddress>;
  subject: string;
  date?: Date;
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  textBody?: string;
  htmlBody?: string;
  attachments?: Array<{
    filename: string;
    contentType: string;
    content: Buffer | string;
    contentId?: string;
    isInline?: boolean;
  }>;
  extraHeaders?: EmailHeader[];
}

export interface FakeHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string | Buffer;
}

export interface FakeServerAddress {
  host: string;
  port: number;
  url: string;
}

export interface FakeHttpServerHandle {
  start(port?: number, host?: string): Promise<FakeServerAddress>;
  stop(): Promise<void>;
  readonly address: FakeServerAddress | null;
}

export interface AuthOptions {
  /** If set, HTTP servers require `Authorization: Bearer <token>` matching one of these tokens. */
  validTokens?: string[];
}
