/**
 * RFC 5322 / RFC 2045 MIME parser and builder utilities for the fake mail servers.
 * Zero external runtime dependencies — uses Node's built-in Buffer and crypto modules.
 */
import crypto from "node:crypto";
import type {
  BuildMimeOptions,
  EmailAddress,
  EmailAttachment,
  EmailHeader,
  ParsedMimeMessage,
} from "./types";

export function toBase64Url(input: string | Buffer): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function fromBase64Url(input: string): Buffer {
  const cleaned = input.trim().replace(/-/g, "+").replace(/_/g, "/");
  const pad = (4 - (cleaned.length % 4)) % 4;
  return Buffer.from(cleaned + "=".repeat(pad), "base64");
}

export function formatEmailAddress(addr: string | EmailAddress): string {
  if (typeof addr === "string") return addr;
  if (addr.name && addr.name.trim().length > 0) {
    const escaped = addr.name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `"${escaped}" <${addr.address}>`;
  }
  return addr.address;
}

export function parseEmailAddress(raw: string): EmailAddress | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const angleMatch = trimmed.match(/^(.*?)\s*<([^<>]+)>\s*$/);
  if (angleMatch) {
    const rawName = (angleMatch[1] ?? "").trim().replace(/^"(.*)"$/, "$1").replace(/\\"/g, '"');
    const address = (angleMatch[2] ?? "").trim();
    if (!address) return undefined;
    return rawName ? { name: rawName, address } : { address };
  }
  return { address: trimmed };
}

export function parseAddressList(raw: string | undefined): EmailAddress[] {
  if (!raw || !raw.trim()) return [];
  const results: EmailAddress[] = [];
  let current = "";
  let inQuotes = false;
  let inAngle = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "\\" && inQuotes && i + 1 < raw.length) {
      current += ch + raw[++i]!;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === "<" && !inQuotes) {
      inAngle = true;
      current += ch;
    } else if (ch === ">" && !inQuotes) {
      inAngle = false;
      current += ch;
    } else if (ch === "," && !inQuotes && !inAngle) {
      const parsed = parseEmailAddress(current);
      if (parsed) results.push(parsed);
      current = "";
    } else {
      current += ch;
    }
  }
  const parsed = parseEmailAddress(current);
  if (parsed) results.push(parsed);
  return results;
}

export function decodeRfc2047(value: string): string {
  return value.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_m, _charset: string, enc: string, text: string) => {
    try {
      if (enc.toUpperCase() === "B") {
        return Buffer.from(text, "base64").toString("utf8");
      }
      const bytes: number[] = [];
      for (let i = 0; i < text.length; i++) {
        const ch = text[i]!;
        if (ch === "_") {
          bytes.push(0x20);
        } else if (ch === "=" && i + 2 < text.length) {
          const hex = parseInt(text.slice(i + 1, i + 3), 16);
          if (!Number.isNaN(hex)) {
            bytes.push(hex);
            i += 2;
            continue;
          }
          bytes.push(ch.charCodeAt(0));
        } else {
          bytes.push(ch.charCodeAt(0));
        }
      }
      return Buffer.from(bytes).toString("utf8");
    } catch {
      return text;
    }
  });
}

function decodeQuotedPrintable(input: string): Buffer {
  const unfolded = input.replace(/=\r?\n/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < unfolded.length; i++) {
    const ch = unfolded[i]!;
    if (ch === "=" && i + 2 < unfolded.length) {
      const hex = parseInt(unfolded.slice(i + 1, i + 3), 16);
      if (!Number.isNaN(hex)) {
        bytes.push(hex);
        i += 2;
        continue;
      }
    }
    bytes.push(unfolded.charCodeAt(i) & 0xff);
  }
  return Buffer.from(bytes);
}

function decodeTransferEncoding(body: string, encoding: string): Buffer {
  const enc = encoding.trim().toLowerCase();
  if (enc === "base64") {
    return Buffer.from(body.replace(/\s+/g, ""), "base64");
  }
  if (enc === "quoted-printable") {
    return decodeQuotedPrintable(body);
  }
  return Buffer.from(body, "utf8");
}

export function splitHeadersAndBody(raw: string): { headerBlock: string; body: string } {
  const crlfIdx = raw.indexOf("\r\n\r\n");
  const lfIdx = raw.indexOf("\n\n");
  if (crlfIdx >= 0 && (lfIdx < 0 || crlfIdx < lfIdx)) {
    return { headerBlock: raw.slice(0, crlfIdx), body: raw.slice(crlfIdx + 4) };
  }
  if (lfIdx >= 0) {
    return { headerBlock: raw.slice(0, lfIdx), body: raw.slice(lfIdx + 2) };
  }
  return { headerBlock: raw, body: "" };
}

export function parseHeaderBlock(headerBlock: string): EmailHeader[] {
  const lines = headerBlock.split(/\r?\n/);
  const unfolded: string[] = [];
  for (const line of lines) {
    if ((line.startsWith(" ") || line.startsWith("\t")) && unfolded.length > 0) {
      unfolded[unfolded.length - 1] += " " + line.trim();
    } else if (line.trim().length > 0) {
      unfolded.push(line);
    }
  }
  const headers: EmailHeader[] = [];
  for (const line of unfolded) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim();
    const value = decodeRfc2047(line.slice(colon + 1).trim());
    headers.push({ name, value });
  }
  return headers;
}

function getHeader(headers: EmailHeader[], name: string): string | undefined {
  const lower = name.toLowerCase();
  return headers.find((h) => h.name.toLowerCase() === lower)?.value;
}

function parseContentType(value: string | undefined): { mimeType: string; params: Record<string, string> } {
  const raw = value ?? "text/plain; charset=utf-8";
  const parts = raw.split(";");
  const mimeType = (parts[0] ?? "text/plain").trim().toLowerCase();
  const params: Record<string, string> = {};
  for (const part of parts.slice(1)) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim().toLowerCase();
    const v = part.slice(eq + 1).trim().replace(/^"(.*)"$/, "$1");
    params[k] = v;
  }
  return { mimeType, params };
}

function extractParts(
  headers: EmailHeader[],
  body: string,
  out: { textBody: string; htmlBody: string; attachments: EmailAttachment[] },
  attCounter: { count: number },
): void {
  const ct = parseContentType(getHeader(headers, "Content-Type"));
  const cd = getHeader(headers, "Content-Disposition") ?? "";
  const cte = getHeader(headers, "Content-Transfer-Encoding") ?? "7bit";
  const contentId = getHeader(headers, "Content-ID")?.replace(/^<|>$/g, "");

  if (ct.mimeType.startsWith("multipart/") && ct.params.boundary) {
    const boundary = ct.params.boundary;
    const delimiter = `--${boundary}`;
    const chunks = body.split(delimiter);
    for (let i = 1; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      if (chunk.startsWith("--")) break;
      const trimmed = chunk.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
      if (!trimmed) continue;
      const { headerBlock, body: subBody } = splitHeadersAndBody(trimmed);
      const subHeaders = parseHeaderBlock(headerBlock);
      extractParts(subHeaders, subBody, out, attCounter);
    }
    return;
  }

  const decoded = decodeTransferEncoding(body, cte);
  const filenameMatch = cd.match(/filename\*?=(?:"([^"]+)"|([^;\r\n]+))/i);
  const filename = filenameMatch?.[1] ?? filenameMatch?.[2]?.trim() ?? ct.params.name;
  const isAttachment = cd.toLowerCase().includes("attachment") || Boolean(filename);
  const isInline = cd.toLowerCase().includes("inline") && Boolean(contentId || filename);

  if (isAttachment || isInline) {
    attCounter.count += 1;
    out.attachments.push({
      id: `att-${attCounter.count}`,
      filename: filename || `attachment-${attCounter.count}`,
      contentType: ct.mimeType,
      content: decoded,
      ...(contentId ? { contentId } : {}),
      isInline,
    });
    return;
  }

  if (ct.mimeType === "text/plain" && !out.textBody) {
    out.textBody = decoded.toString("utf8");
  } else if (ct.mimeType === "text/html" && !out.htmlBody) {
    out.htmlBody = decoded.toString("utf8");
  }
}

export function parseMimeMessage(rawInput: string | Buffer): ParsedMimeMessage {
  const rawBuf = typeof rawInput === "string" ? Buffer.from(rawInput, "utf8") : rawInput;
  const rawStr = rawBuf.toString("utf8");
  const { headerBlock, body } = splitHeadersAndBody(rawStr);
  const headers = parseHeaderBlock(headerBlock);

  const out = { textBody: "", htmlBody: "", attachments: [] as EmailAttachment[] };
  extractParts(headers, body, out, { count: 0 });

  const dateHeader = getHeader(headers, "Date");
  const parsedDate = dateHeader ? new Date(dateHeader) : new Date();
  const date = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;

  const messageId =
    getHeader(headers, "Message-ID") ??
    `<${crypto.randomUUID()}@fake.mail.local>`;
  const inReplyTo = getHeader(headers, "In-Reply-To");
  const refsRaw = getHeader(headers, "References") ?? "";
  const references = refsRaw.match(/<[^>]+>/g) ?? (refsRaw.trim() ? refsRaw.trim().split(/\s+/) : []);

  return {
    headers,
    from: parseEmailAddress(getHeader(headers, "From") ?? ""),
    sender: parseEmailAddress(getHeader(headers, "Sender") ?? ""),
    to: parseAddressList(getHeader(headers, "To")),
    cc: parseAddressList(getHeader(headers, "Cc")),
    bcc: parseAddressList(getHeader(headers, "Bcc")),
    replyTo: parseAddressList(getHeader(headers, "Reply-To")),
    subject: getHeader(headers, "Subject") ?? "",
    date,
    messageId,
    ...(inReplyTo ? { inReplyTo } : {}),
    references,
    textBody: out.textBody,
    htmlBody: out.htmlBody,
    attachments: out.attachments,
    raw: rawBuf,
  };
}

function wrapBase64(b64: string): string {
  return b64.replace(/.{1,76}/g, "$&\r\n").trimEnd();
}

export function buildMimeMessage(options: BuildMimeOptions): Buffer {
  const date = options.date ?? new Date();
  const messageId = options.messageId ?? `<${crypto.randomUUID()}@fake.mail.local>`;
  const lines: string[] = [
    `From: ${formatEmailAddress(options.from)}`,
  ];
  if (options.to?.length) {
    lines.push(`To: ${options.to.map(formatEmailAddress).join(", ")}`);
  }
  if (options.cc?.length) {
    lines.push(`Cc: ${options.cc.map(formatEmailAddress).join(", ")}`);
  }
  if (options.bcc?.length) {
    lines.push(`Bcc: ${options.bcc.map(formatEmailAddress).join(", ")}`);
  }
  if (options.replyTo?.length) {
    lines.push(`Reply-To: ${options.replyTo.map(formatEmailAddress).join(", ")}`);
  }
  lines.push(`Subject: ${options.subject}`);
  lines.push(`Date: ${date.toUTCString()}`);
  lines.push(`Message-ID: ${messageId}`);
  if (options.inReplyTo) {
    lines.push(`In-Reply-To: ${options.inReplyTo}`);
  }
  if (options.references?.length) {
    lines.push(`References: ${options.references.join(" ")}`);
  }
  lines.push("MIME-Version: 1.0");
  for (const h of options.extraHeaders ?? []) {
    lines.push(`${h.name}: ${h.value}`);
  }

  const textBody = options.textBody ?? (options.htmlBody ? stripHtml(options.htmlBody) : "");
  const htmlBody = options.htmlBody;
  const attachments = options.attachments ?? [];

  if (attachments.length === 0 && !htmlBody) {
    lines.push('Content-Type: text/plain; charset="UTF-8"');
    lines.push("Content-Transfer-Encoding: 8bit");
    lines.push("");
    lines.push(textBody);
    return Buffer.from(lines.join("\r\n") + "\r\n", "utf8");
  }

  const altBoundary = `=_alt_${crypto.randomBytes(8).toString("hex")}`;
  const buildAltBody = (): string => {
    if (!htmlBody) {
      return [
        'Content-Type: text/plain; charset="UTF-8"',
        "Content-Transfer-Encoding: 8bit",
        "",
        textBody,
      ].join("\r\n");
    }
    return [
      `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
      "",
      `--${altBoundary}`,
      'Content-Type: text/plain; charset="UTF-8"',
      "Content-Transfer-Encoding: 8bit",
      "",
      textBody,
      `--${altBoundary}`,
      'Content-Type: text/html; charset="UTF-8"',
      "Content-Transfer-Encoding: 8bit",
      "",
      htmlBody,
      `--${altBoundary}--`,
    ].join("\r\n");
  };

  if (attachments.length === 0) {
    return Buffer.from(lines.join("\r\n") + "\r\n" + buildAltBody() + "\r\n", "utf8");
  }

  const mixedBoundary = `=_mixed_${crypto.randomBytes(8).toString("hex")}`;
  lines.push(`Content-Type: multipart/mixed; boundary="${mixedBoundary}"`);
  lines.push("");
  lines.push(`--${mixedBoundary}`);
  lines.push(buildAltBody());

  for (const att of attachments) {
    const buf = typeof att.content === "string" ? Buffer.from(att.content, "utf8") : att.content;
    const disp = att.isInline ? "inline" : "attachment";
    lines.push(`--${mixedBoundary}`);
    lines.push(`Content-Type: ${att.contentType}; name="${att.filename}"`);
    lines.push(`Content-Disposition: ${disp}; filename="${att.filename}"`);
    if (att.contentId) {
      lines.push(`Content-ID: <${att.contentId.replace(/^<|>$/g, "")}>`);
    }
    lines.push("Content-Transfer-Encoding: base64");
    lines.push("");
    lines.push(wrapBase64(buf.toString("base64")));
  }

  lines.push(`--${mixedBoundary}--`);
  return Buffer.from(lines.join("\r\n") + "\r\n", "utf8");
}

export function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function unescapeXml(value: string): string {
  return value
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}
