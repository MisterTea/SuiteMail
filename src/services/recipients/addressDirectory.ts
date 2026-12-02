import { normalizeEmail } from "@/utils/emailUtils";

/** Addresses the composer can insert as a chip. */
const INSERTABLE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** A query shorter than this stays out of the way of typing a new address. */
export const MIN_RECIPIENT_QUERY_LENGTH = 2;

/** Rows shown in the To, Cc, Bcc, and forward dropdown. */
export const RECIPIENT_SUGGESTION_LIMIT = 8;

/**
 * Candidates pulled per source before the in-memory ranker runs.
 * The SQL pre-sorts by send count and recency so this cap still keeps
 * the people the ranker would have preferred.
 */
export const RECIPIENT_CANDIDATE_CAP = 60;

const SENT_COUNT_WEIGHT = 10;
const SENT_ANY_BONUS = 15;
const SEEN_COUNT_WEIGHT = 1;
const SEEN_RECENCY_WEIGHT = 12;
const SEEN_RECENCY_DAYS = 30;
const CONTACT_FREQUENCY_WEIGHT = 3;
const CONTACT_RECENCY_WEIGHT = 4;
const CONTACT_RECENCY_DAYS = 45;
const DAY_MS = 86_400_000;

export interface ParsedAddress {
  email: string;
  displayName: string | null;
}

export interface MailboxCandidate {
  email: string;
  displayName: string | null;
  seenCount: number;
  sentToCount: number;
  lastSeenAt: number;
}

export interface ContactCandidate {
  email: string;
  displayName: string | null;
  frequency: number;
  lastContactedAt: number | null;
}

export interface SuggestionCandidate {
  email: string;
  displayName: string | null;
  seenCount: number;
  sentToCount: number;
  lastSeenAt: number;
  contactFrequency: number;
  lastContactedAt: number | null;
}

export interface MessageParticipantsInput {
  fromAddress: string | null;
  fromName: string | null;
  toAddresses: string | null;
  ccAddresses: string | null;
  bccAddresses: string | null;
  replyTo: string | null;
  ownEmails: ReadonlySet<string>;
}

export interface MessageParticipant {
  email: string;
  displayName: string | null;
  /** True when this mailbox sent the message to the address. */
  sentTo: boolean;
}

/**
 * Unix timestamps in this database are mixed: message dates are milliseconds
 * and contact timestamps are seconds. Treat small values as seconds.
 */
export function toUnixMillis(value: number | null | undefined): number {
  if (value == null || !Number.isFinite(value) || value <= 0) return 0;
  return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
}

/** Exclusive upper bound for a case-sensitive prefix range on a lowercase column. */
export function prefixUpperBound(prefix: string): string {
  const chars = Array.from(prefix);
  for (let i = chars.length - 1; i >= 0; i--) {
    const codePoint = chars[i]!.codePointAt(0)!;
    if (codePoint < 0x10ffff) {
      chars[i] = String.fromCodePoint(codePoint + 1);
      return chars.slice(0, i + 1).join("");
    }
  }
  return `${prefix}\u{10ffff}`;
}

/**
 * The token used to probe the prefix indexes. Multi-word queries use the
 * longest word so the index stays selective, then the matcher checks every word.
 */
export function recipientQueryToken(query: string): string | null {
  const trimmed = query.trim().toLowerCase();
  if (trimmed.length < MIN_RECIPIENT_QUERY_LENGTH) return null;
  let longest = "";
  for (const part of trimmed.split(/\s+/)) {
    if (part.length > longest.length) longest = part;
  }
  return longest.length >= MIN_RECIPIENT_QUERY_LENGTH ? longest : null;
}

/** Lowercase words of a display name. Hyphens separate words; apostrophes do not. */
export function nameTokens(displayName: string | null | undefined): string[] {
  if (!displayName) return [];
  const tokens = new Set<string>();
  for (const raw of displayName.toLowerCase().split(/[\s\u2010-\u2015-]+/u)) {
    const word = raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    if (word) tokens.add(word);
  }
  return [...tokens];
}

function cleanName(name: string | null | undefined): string | null {
  const trimmed = name?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Prefix match: the whole email address, or any display-name word.
 * Every whitespace-separated piece of the query must match its own word.
 * Matching is case-insensitive. A one-character query does not match.
 */
export function matchesRecipientPrefix(
  query: string,
  email: string,
  displayName: string | null | undefined,
): boolean {
  const trimmed = query.trim().toLowerCase();
  if (trimmed.length < MIN_RECIPIENT_QUERY_LENGTH) return false;
  if (email.toLowerCase().startsWith(trimmed)) return true;
  const parts = trimmed.split(/\s+/).filter((part) => part.length > 0);
  const remaining = nameTokens(displayName);
  for (const part of parts) {
    const index = remaining.findIndex((word) => word.startsWith(part));
    if (index < 0) return false;
    remaining.splice(index, 1);
  }
  return parts.length > 0;
}

function parseOneAddress(part: string): ParsedAddress | null {
  const trimmed = part.trim();
  if (!trimmed) return null;
  const angle = trimmed.match(/^(.*)<([^<>]+)>\s*$/);
  if (angle) {
    const email = angle[2]?.trim() ?? "";
    let name = (angle[1] ?? "").trim();
    if (name.startsWith('"') && name.endsWith('"') && name.length >= 2) {
      name = name.slice(1, -1).replace(/\\"/g, '"').trim();
    }
    if (!name || name.toLowerCase() === email.toLowerCase()) {
      return { email, displayName: null };
    }
    return { email, displayName: name };
  }
  return { email: trimmed.replace(/^mailto:/i, "").trim(), displayName: null };
}

/** Split an address-list header into insertable, de-duplicated emails. */
export function parseAddressList(raw: string | null | undefined): ParsedAddress[] {
  if (!raw) return [];
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;
  let angleDepth = 0;
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i]!;
    if (char === '"' && raw[i - 1] !== "\\") {
      inQuotes = !inQuotes;
      current += char;
      continue;
    }
    if (!inQuotes && char === "<") angleDepth++;
    if (!inQuotes && char === ">" && angleDepth > 0) angleDepth--;
    if (!inQuotes && angleDepth === 0 && char === ",") {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim()) parts.push(current);

  const results: ParsedAddress[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const parsed = parseOneAddress(part);
    if (!parsed) continue;
    const email = normalizeEmail(parsed.email);
    if (!INSERTABLE_EMAIL.test(email) || seen.has(email)) continue;
    seen.add(email);
    results.push({ email, displayName: cleanName(parsed.displayName) });
  }
  return results;
}

/**
 * Addresses worth remembering from one stored message.
 * The mailbox's own addresses are omitted. Recipients count as "sent to"
 * only when the message was sent from this mailbox.
 */
export function participantsFromMessage(input: MessageParticipantsInput): MessageParticipant[] {
  const own = input.ownEmails;
  const fromParsed = parseAddressList(input.fromAddress)[0];
  const fromEmail = fromParsed?.email ?? "";
  const sentByUser = fromEmail.length > 0 && own.has(fromEmail);
  const participants = new Map<string, MessageParticipant>();

  const add = (email: string, displayName: string | null, sentTo: boolean) => {
    const normalized = normalizeEmail(email);
    if (!INSERTABLE_EMAIL.test(normalized) || own.has(normalized)) return;
    const existing = participants.get(normalized);
    if (!existing) {
      participants.set(normalized, {
        email: normalized,
        displayName: cleanName(displayName),
        sentTo,
      });
      return;
    }
    if (!existing.displayName && displayName) existing.displayName = cleanName(displayName);
    if (sentTo) existing.sentTo = true;
  };

  if (fromParsed && !sentByUser) {
    add(fromParsed.email, fromParsed.displayName ?? input.fromName, false);
  }
  for (const header of [input.toAddresses, input.ccAddresses, input.bccAddresses]) {
    for (const address of parseAddressList(header)) {
      add(address.email, address.displayName, sentByUser);
    }
  }
  for (const address of parseAddressList(input.replyTo)) {
    add(address.email, address.displayName, false);
  }
  return [...participants.values()];
}

/**
 * Rank score. Higher is a better suggestion.
 * Sending to someone dominates, then how often the mailbox has seen them,
 * then how recently, with the address book as a smaller boost.
 */
export function recipientScore(candidate: SuggestionCandidate, nowMs: number): number {
  const lastSeen = toUnixMillis(candidate.lastSeenAt);
  const lastContacted = toUnixMillis(candidate.lastContactedAt);
  const seenAgeDays = lastSeen > 0 ? Math.max(0, (nowMs - lastSeen) / DAY_MS) : null;
  const contactAgeDays = lastContacted > 0 ? Math.max(0, (nowMs - lastContacted) / DAY_MS) : null;
  const seenRecency = seenAgeDays === null ? 0 : Math.exp(-seenAgeDays / SEEN_RECENCY_DAYS);
  const contactRecency = contactAgeDays === null ? 0 : Math.exp(-contactAgeDays / CONTACT_RECENCY_DAYS);
  const frequency = Math.max(0, candidate.contactFrequency);

  return (
    candidate.sentToCount * SENT_COUNT_WEIGHT +
    (candidate.sentToCount > 0 ? SENT_ANY_BONUS : 0) +
    candidate.seenCount * SEEN_COUNT_WEIGHT +
    seenRecency * SEEN_RECENCY_WEIGHT +
    Math.log2(1 + frequency) * CONTACT_FREQUENCY_WEIGHT +
    contactRecency * CONTACT_RECENCY_WEIGHT
  );
}

function activityMs(candidate: SuggestionCandidate): number {
  return Math.max(toUnixMillis(candidate.lastSeenAt), toUnixMillis(candidate.lastContactedAt));
}

export function rankRecipientSuggestions<T extends SuggestionCandidate>(
  candidates: readonly T[],
  nowMs: number,
  limit = RECIPIENT_SUGGESTION_LIMIT,
): T[] {
  return candidates
    .map((candidate) => ({ candidate, score: recipientScore(candidate, nowMs) }))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const activity = activityMs(b.candidate) - activityMs(a.candidate);
      if (activity !== 0) return activity;
      const aName = (a.candidate.displayName ?? a.candidate.email).toLowerCase();
      const bName = (b.candidate.displayName ?? b.candidate.email).toLowerCase();
      const byName = aName.localeCompare(bName);
      if (byName !== 0) return byName;
      return a.candidate.email.localeCompare(b.candidate.email);
    })
    .slice(0, Math.max(0, limit))
    .map((row) => row.candidate);
}

/**
 * One row per email. Mailbox history and the address book combine.
 * An address-book name wins when both sources have a display name.
 */
export function mergeRecipientCandidates(
  mailbox: readonly MailboxCandidate[],
  contacts: readonly ContactCandidate[],
  exclude: ReadonlySet<string>,
): SuggestionCandidate[] {
  const byEmail = new Map<string, SuggestionCandidate>();

  for (const row of mailbox) {
    const email = normalizeEmail(row.email);
    if (!email || exclude.has(email)) continue;
    const existing = byEmail.get(email);
    if (!existing) {
      byEmail.set(email, {
        email,
        displayName: cleanName(row.displayName),
        seenCount: row.seenCount,
        sentToCount: row.sentToCount,
        lastSeenAt: row.lastSeenAt,
        contactFrequency: 0,
        lastContactedAt: null,
      });
      continue;
    }
    existing.seenCount += row.seenCount;
    existing.sentToCount += row.sentToCount;
    existing.lastSeenAt = Math.max(existing.lastSeenAt, row.lastSeenAt);
    if (!existing.displayName) existing.displayName = cleanName(row.displayName);
  }

  for (const row of contacts) {
    const email = normalizeEmail(row.email);
    if (!email || exclude.has(email)) continue;
    const contactName = cleanName(row.displayName);
    const existing = byEmail.get(email);
    if (!existing) {
      byEmail.set(email, {
        email,
        displayName: contactName,
        seenCount: 0,
        sentToCount: 0,
        lastSeenAt: 0,
        contactFrequency: row.frequency,
        lastContactedAt: row.lastContactedAt,
      });
      continue;
    }
    existing.contactFrequency = Math.max(existing.contactFrequency, row.frequency);
    const contacted = row.lastContactedAt ?? 0;
    existing.lastContactedAt = Math.max(existing.lastContactedAt ?? 0, contacted) || null;
    if (contactName) existing.displayName = contactName;
  }

  return [...byEmail.values()];
}
