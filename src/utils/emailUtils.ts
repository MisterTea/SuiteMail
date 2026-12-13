/**
 * Normalize an email address for case-insensitive comparison.
 * Email addresses are case-insensitive per RFC 5321.
 */
export function normalizeEmail(email: string): string {
  return email.toLowerCase().trim();
}

/**
 * Extract the bare, normalized email address from a header value such as
 * `"Jane Doe" <Jane@Example.com>` or `Jane@Example.com`.
 */
export function extractEmailAddress(value: string): string {
  const angleMatch = value.match(/<([^>]+)>/);
  return normalizeEmail(angleMatch?.[1] ?? value);
}

/**
 * Split a comma-separated RFC 5322 address list while ignoring commas inside
 * quoted display names (e.g. `"Doe, Jane" <jane@example.com>, bob@example.com`).
 */
export function splitAddressList(raw?: string | null): string[] {
  if (!raw) return [];
  const results: string[] = [];
  let current = "";
  let inQuotes = false;
  let escaped = false;

  for (const ch of raw) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && inQuotes) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (ch === "," && !inQuotes) {
      const trimmed = current.trim();
      if (trimmed) results.push(trimmed);
      current = "";
      continue;
    }
    current += ch;
  }

  const trimmed = current.trim();
  if (trimmed) results.push(trimmed);

  // Defense-in-depth for legacy DB rows with unquoted "Last, First <email>" entries:
  // merge a bare non-email fragment into the immediately following "<email>" fragment.
  const merged: string[] = [];
  for (let i = 0; i < results.length; i++) {
    const item = results[i]!;
    const next = results[i + 1];
    if (!item.includes("@") && !item.includes("<") && next && /<[^<>@]+@[^<>]+>/.test(next)) {
      const ltIdx = next.indexOf("<");
      const namePart = `${item}, ${next.slice(0, ltIdx).trim()}`.trim();
      const addrPart = next.slice(ltIdx).trim();
      const escaped = namePart.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      merged.push(`"${escaped}" ${addrPart}`);
      i += 1;
      continue;
    }
    merged.push(item);
  }
  return merged;
}

export interface ReplyAllRecipientsInput {
  replyTo?: string | null;
  fromAddress?: string | null;
  toAddresses?: string | null;
  ccAddresses?: string | null;
  selfEmail?: string | null;
}

/**
 * Compute deduplicated `to` and `cc` lists for Reply All, excluding the
 * current account's own email address (regardless of display name or casing).
 */
export function buildReplyAllRecipients({
  replyTo,
  fromAddress,
  toAddresses,
  ccAddresses,
  selfEmail,
}: ReplyAllRecipientsInput): { to: string[]; cc: string[] } {
  const selfKey = selfEmail ? extractEmailAddress(selfEmail) : "";
  const seen = new Set<string>();
  if (selfKey) seen.add(selfKey);

  const collectUnique = (candidates: string[]): string[] => {
    const out: string[] = [];
    for (const candidate of candidates) {
      const trimmed = candidate.trim();
      if (!trimmed) continue;
      const key = extractEmailAddress(trimmed);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(trimmed);
    }
    return out;
  };

  const primaryReply = splitAddressList(replyTo ?? fromAddress);
  const to = collectUnique([...primaryReply, ...splitAddressList(toAddresses)]);
  const cc = collectUnique(splitAddressList(ccAddresses));

  // If replying all to a message sent solely to/from self, fall back to the original sender.
  const [fallbackRecipient] = primaryReply;
  if (to.length === 0 && cc.length === 0 && fallbackRecipient) {
    return { to: [fallbackRecipient], cc: [] };
  }

  return { to, cc };
}
