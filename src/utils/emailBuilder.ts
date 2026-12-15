/**
 * Build an RFC 2822 email message and encode as base64url for the Gmail API.
 */
export interface EmailAttachment {
  filename: string;
  mimeType: string;
  content: string; // base64-encoded content
}

export interface EmailDraft {
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  htmlBody: string;
  inReplyTo?: string;
  references?: string;
  threadId?: string;
  attachments?: EmailAttachment[];
}

function base64UrlEncode(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function htmlToPlainText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

function buildAlternativePart(boundary: string, htmlBody: string): string[] {
  const textContent = htmlToPlainText(htmlBody);
  const lines: string[] = [];

  lines.push(`--${boundary}`);
  lines.push("Content-Type: text/plain; charset=UTF-8");
  lines.push("");
  lines.push(textContent);
  lines.push("");

  lines.push(`--${boundary}`);
  lines.push("Content-Type: text/html; charset=UTF-8");
  lines.push("");
  lines.push(htmlBody);
  lines.push("");

  lines.push(`--${boundary}--`);
  return lines;
}

interface InlineImage {
  cid: string;
  mimeType: string;
  base64: string;
}

/**
 * Extract base64 data URLs from HTML and replace with cid: references.
 * Returns the modified HTML and extracted inline images.
 */
function extractInlineImages(html: string): { html: string; images: InlineImage[] } {
  const images: InlineImage[] = [];
  const processed = html.replace(
    /<img([^>]*)\ssrc="data:([^;]+);base64,([^"]+)"([^>]*)>/g,
    (_match, before: string, mime: string, data: string, after: string) => {
      const cid = `inline_${Date.now()}_${images.length}@suitemail`;
      images.push({ cid, mimeType: mime, base64: data });
      return `<img${before} src="cid:${cid}"${after}>`;
    },
  );
  return { html: processed, images };
}

/**
 * Strip CR, LF, and NUL characters from any RFC 2822 header value to prevent
 * header injection (e.g. forging a `Bcc:` header via an RFC 2047 decoded Subject).
 */
export function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n\0]+/g, " ").trim();
}

function sanitizeHeaderParam(value: string): string {
  return sanitizeHeaderValue(value).replace(/["\\]/g, "_");
}

/**
 * Normalize a single RFC 5322 Message-ID token to `<id@domain>` format.
 * Returns null for internal DB/provider IDs that are not valid Message-IDs.
 */
export function normalizeMessageIdHeader(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = sanitizeHeaderValue(raw);
  if (!cleaned) return null;
  const angleMatch = cleaned.match(/<([^<>\s]+@[^<>\s]+)>/);
  if (angleMatch) return `<${angleMatch[1]}>`;
  if (cleaned.includes("@") && !/\s/.test(cleaned)) {
    const bare = cleaned.replace(/^<+|>+$/g, "");
    return bare.includes("@") ? `<${bare}>` : null;
  }
  return null;
}

/**
 * Build RFC 5322 §3.6.4 `In-Reply-To` and `References` headers from a parent message's
 * stored RFC headers, normalizing bare Message-IDs (e.g. from IMAP/Proton) to `<...>`.
 */
export function buildReplyThreadingHeaders(
  parent:
    | {
        message_id_header?: string | null;
        references_header?: string | null;
        in_reply_to_header?: string | null;
      }
    | null
    | undefined,
): { inReplyTo?: string; references?: string } {
  if (!parent) return {};
  const parentMid = normalizeMessageIdHeader(parent.message_id_header);
  const refs: string[] = [];
  const seen = new Set<string>();
  const addToken = (tok: string | null) => {
    if (!tok) return;
    const key = tok.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    refs.push(tok);
  };

  const rawRefSource = parent.references_header || parent.in_reply_to_header || "";
  if (rawRefSource) {
    for (const part of sanitizeHeaderValue(rawRefSource).split(/\s+/)) {
      addToken(normalizeMessageIdHeader(part));
    }
  }
  addToken(parentMid);

  return {
    ...(parentMid ? { inReplyTo: parentMid } : {}),
    ...(refs.length > 0 ? { references: refs.join(" ") } : {}),
  };
}

/**
 * Merge threading headers computed from a parent message (if found) with fallback
 * `In-Reply-To` and `References` values (for example from a resumed reply draft).
 */
export function mergeReplyThreadingHeaders(
  parentHeaders: { inReplyTo?: string; references?: string },
  fallbackInReplyTo?: string | null,
  fallbackReferences?: string | null,
): { inReplyTo?: string; references?: string } {
  const refs: string[] = [];
  const seen = new Set<string>();
  const addToken = (tok: string | null) => {
    if (!tok) return;
    const key = tok.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    refs.push(tok);
  };

  if (fallbackReferences) {
    for (const part of sanitizeHeaderValue(fallbackReferences).split(/\s+/)) {
      addToken(normalizeMessageIdHeader(part));
    }
  }
  if (parentHeaders.references) {
    for (const part of sanitizeHeaderValue(parentHeaders.references).split(/\s+/)) {
      addToken(normalizeMessageIdHeader(part));
    }
  }
  const directMid = normalizeMessageIdHeader(fallbackInReplyTo);
  const inReplyTo = parentHeaders.inReplyTo ?? directMid ?? (refs.length > 0 ? refs[refs.length - 1] : undefined);
  addToken(inReplyTo ?? null);

  return {
    ...(inReplyTo ? { inReplyTo } : {}),
    ...(refs.length > 0 ? { references: refs.join(" ") } : {}),
  };
}

/**
 * Generate a unique Message-ID for outgoing emails.
 */
function generateMessageId(from: string): string {
  const safeFrom = sanitizeHeaderValue(from);
  const timestamp = Date.now();
  const random = Math.random().toString(36).slice(2, 10);
  const domain = safeFrom.includes("@") ? safeFrom.split("@")[1] : "suitemail.local";
  return `<${timestamp}.${random}@${domain}>`;
}

export function buildRawEmail(draft: EmailDraft): string {
  const safeFrom = sanitizeHeaderValue(draft.from);
  const safeTo = draft.to.map(sanitizeHeaderValue).filter(Boolean);
  const safeCc = (draft.cc ?? []).map(sanitizeHeaderValue).filter(Boolean);
  const safeBcc = (draft.bcc ?? []).map(sanitizeHeaderValue).filter(Boolean);
  const safeSubject = sanitizeHeaderValue(draft.subject);
  const messageId = generateMessageId(safeFrom);
  const lines: string[] = [
    `From: ${safeFrom}`,
    `To: ${safeTo.join(", ")}`,
  ];

  if (safeCc.length > 0) {
    lines.push(`Cc: ${safeCc.join(", ")}`);
  }
  if (safeBcc.length > 0) {
    lines.push(`Bcc: ${safeBcc.join(", ")}`);
  }

  lines.push(`Date: ${new Date().toUTCString()}`);
  lines.push(`Message-ID: ${messageId}`);
  lines.push(`Subject: ${safeSubject}`);
  lines.push(`MIME-Version: 1.0`);

  if (draft.inReplyTo) {
    const safeInReplyTo = sanitizeHeaderValue(draft.inReplyTo);
    if (safeInReplyTo) lines.push(`In-Reply-To: ${safeInReplyTo}`);
  }
  if (draft.references) {
    const safeReferences = sanitizeHeaderValue(draft.references);
    if (safeReferences) lines.push(`References: ${safeReferences}`);
  }

  const { html: processedHtml, images: inlineImages } = extractInlineImages(draft.htmlBody);
  const hasAttachments = draft.attachments && draft.attachments.length > 0;
  const hasInlineImages = inlineImages.length > 0;

  if (hasAttachments || hasInlineImages) {
    const mixedBoundary = `----=_Mixed_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const relatedBoundary = `----=_Related_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const altBoundary = `----=_Alt_${Date.now()}_${Math.random().toString(36).slice(2)}`;

    if (hasAttachments) {
      lines.push(`Content-Type: multipart/mixed; boundary="${mixedBoundary}"`);
      lines.push("");

      lines.push(`--${mixedBoundary}`);
    }

    if (hasInlineImages) {
      lines.push(`Content-Type: multipart/related; boundary="${relatedBoundary}"`);
      lines.push("");

      lines.push(`--${relatedBoundary}`);
      lines.push(`Content-Type: multipart/alternative; boundary="${altBoundary}"`);
      lines.push("");
      lines.push(...buildAlternativePart(altBoundary, processedHtml));
      lines.push("");

      // Inline image parts
      for (const img of inlineImages) {
        lines.push(`--${relatedBoundary}`);
        lines.push(`Content-Type: ${sanitizeHeaderValue(img.mimeType)}`);
        lines.push("Content-Transfer-Encoding: base64");
        lines.push(`Content-ID: <${sanitizeHeaderValue(img.cid)}>`);
        lines.push("Content-Disposition: inline");
        lines.push("");
        for (let i = 0; i < img.base64.length; i += 76) {
          lines.push(img.base64.slice(i, i + 76));
        }
        lines.push("");
      }
      lines.push(`--${relatedBoundary}--`);
    } else {
      // No inline images, just alternative
      lines.push(`Content-Type: multipart/alternative; boundary="${altBoundary}"`);
      lines.push("");
      lines.push(...buildAlternativePart(altBoundary, processedHtml));
    }

    if (hasAttachments) {
      lines.push("");
      // Attachment parts
      for (const att of draft.attachments!) {
        const safeMime = sanitizeHeaderValue(att.mimeType);
        const safeFilename = sanitizeHeaderParam(att.filename);
        lines.push(`--${mixedBoundary}`);
        lines.push(`Content-Type: ${safeMime}; name="${safeFilename}"`);
        lines.push("Content-Transfer-Encoding: base64");
        lines.push(`Content-Disposition: attachment; filename="${safeFilename}"`);
        lines.push("");
        const raw = att.content;
        for (let i = 0; i < raw.length; i += 76) {
          lines.push(raw.slice(i, i + 76));
        }
        lines.push("");
      }
      lines.push(`--${mixedBoundary}--`);
    }
  } else {
    const altBoundary = `----=_Part_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    lines.push(`Content-Type: multipart/alternative; boundary="${altBoundary}"`);
    lines.push("");
    lines.push(...buildAlternativePart(altBoundary, processedHtml));
  }

  return base64UrlEncode(lines.join("\r\n"));
}
