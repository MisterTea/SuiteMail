import type { ParsedSearchQuery } from "./searchParser";

interface BuiltQuery {
  sql: string;
  params: unknown[];
}

const FTS5_RESERVED = new Set(["AND", "OR", "NOT", "NEAR"]);

/**
 * Sanitize user-entered free text for safe SQLite FTS5 `MATCH` execution.
 * - Preserves plain alphanumeric words as bare tokens (e.g. `"hello world"`).
 * - Preserves balanced double-quoted phrases.
 * - Quotes tokens containing FTS5 special syntax (`@`, `-`, `:`, `.`, `*`, etc.)
 *   or reserved FTS5 keywords (`AND`/`OR`/`NOT`/`NEAR`) so everyday queries like
 *   email addresses (`user@example.com`), hyphenated IDs (`INV-2026-W24`), and
 *   `Re:` subjects match cleanly instead of throwing FTS5 syntax errors.
 * - Strips unmatched quotes and pure-punctuation tokens.
 */
export function sanitizeFts5Query(raw: string): string {
  const input = raw.trim();
  if (!input) return "";

  const out: string[] = [];
  let i = 0;

  while (i < input.length) {
    // Skip whitespace
    while (i < input.length && /\s/.test(input[i]!)) i++;
    if (i >= input.length) break;

    if (input[i] === '"') {
      const closeIdx = input.indexOf('"', i + 1);
      if (closeIdx !== -1) {
        const phrase = input.slice(i + 1, closeIdx).trim();
        i = closeIdx + 1;
        if (phrase && /[\p{L}\p{N}]/u.test(phrase)) {
          out.push(`"${phrase.replace(/"/g, '""')}"`);
        }
        continue;
      }
      // Unclosed quote: skip the stray quote and tokenize the rest normally
      i++;
      continue;
    }

    let end = i;
    while (end < input.length && !/\s/.test(input[end]!) && input[end] !== '"') {
      end++;
    }
    const token = input.slice(i, end);
    i = end;

    // Skip pure-punctuation tokens (e.g. "---", "***") that carry no FTS5 indexable terms
    if (!/[\p{L}\p{N}]/u.test(token)) continue;

    if (/^[\p{L}\p{N}_]+$/u.test(token) && !FTS5_RESERVED.has(token)) {
      out.push(token);
    } else {
      out.push(`"${token.replace(/"/g, '""')}"`);
    }
  }

  return out.join(" ");
}

/**
 * Build a parameterized SQL query from a parsed search query.
 * Returns { sql, params } for safe execution.
 */
export function buildSearchQuery(
  parsed: ParsedSearchQuery,
  accountId?: string,
  limit = 50,
): BuiltQuery {
  const params: unknown[] = [];
  let paramIdx = 1;

  const whereClauses: string[] = [];
  let needsFts = false;

  // Base query - we'll add FTS join conditionally
  let fromClause = "FROM messages m";

  // Free text search via FTS5
  const safeFts = parsed.freeText ? sanitizeFts5Query(parsed.freeText) : "";
  if (safeFts) {
    needsFts = true;
    fromClause = "FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid";
    whereClauses.push(`messages_fts MATCH $${paramIdx}`);
    params.push(safeFts);
    paramIdx++;
  }

  // Account filter
  if (accountId) {
    whereClauses.push(`m.account_id = $${paramIdx}`);
    params.push(accountId);
    paramIdx++;
  }

  // from: operator
  if (parsed.from) {
    whereClauses.push(`(m.from_address LIKE '%' || $${paramIdx} || '%' OR m.from_name LIKE '%' || $${paramIdx} || '%')`);
    params.push(parsed.from);
    paramIdx++;
  }

  // to: operator
  if (parsed.to) {
    whereClauses.push(`m.to_addresses LIKE '%' || $${paramIdx} || '%'`);
    params.push(parsed.to);
    paramIdx++;
  }

  // subject: operator
  if (parsed.subject) {
    whereClauses.push(`m.subject LIKE '%' || $${paramIdx} || '%'`);
    params.push(parsed.subject);
    paramIdx++;
  }

  // has:attachment
  if (parsed.hasAttachment) {
    whereClauses.push(
      `EXISTS (SELECT 1 FROM attachments a WHERE a.account_id = m.account_id AND a.message_id = m.id)`,
    );
  }

  // is:unread
  if (parsed.isUnread) {
    whereClauses.push(`m.is_read = 0`);
  }

  // is:read
  if (parsed.isRead) {
    whereClauses.push(`m.is_read = 1`);
  }

  // is:starred
  if (parsed.isStarred) {
    whereClauses.push(`m.is_starred = 1`);
  }

  // messages.date is stored in Unix milliseconds across all providers;
  // normalize Unix-second timestamps (from parseSearchQuery / parseDateString) to ms.
  const toEpochMs = (ts: number): number => (Math.abs(ts) < 1e11 ? ts * 1000 : ts);

  // before: date
  if (parsed.before !== undefined) {
    whereClauses.push(`m.date < $${paramIdx}`);
    params.push(toEpochMs(parsed.before));
    paramIdx++;
  }

  // after: date
  if (parsed.after !== undefined) {
    whereClauses.push(`m.date > $${paramIdx}`);
    params.push(toEpochMs(parsed.after));
    paramIdx++;
  }

  // label: operator
  if (parsed.label) {
    whereClauses.push(
      `EXISTS (SELECT 1 FROM thread_labels tl JOIN labels l ON l.account_id = tl.account_id AND l.id = tl.label_id WHERE tl.account_id = m.account_id AND tl.thread_id = m.thread_id AND LOWER(l.name) = LOWER($${paramIdx}))`,
    );
    params.push(parsed.label);
    paramIdx++;
  }

  // Exclude Trash, Spam, and Snoozed threads unless explicitly requested via label:
  const requestedLabel = parsed.label?.trim().toLowerCase();
  const excludedLabels: string[] = [];
  if (requestedLabel !== "trash" && requestedLabel !== "deleted" && requestedLabel !== "deleted items") {
    excludedLabels.push("'TRASH'");
  }
  if (requestedLabel !== "spam" && requestedLabel !== "junk" && requestedLabel !== "junk email") {
    excludedLabels.push("'SPAM'");
  }
  if (requestedLabel !== "snoozed") {
    excludedLabels.push("'SNOOZED'");
  }
  if (excludedLabels.length > 0) {
    whereClauses.push(
      `NOT EXISTS (SELECT 1 FROM thread_labels excluded WHERE excluded.account_id = m.account_id AND excluded.thread_id = m.thread_id AND excluded.label_id IN (${excludedLabels.join(", ")}))`,
    );
  }

  const whereStr = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
  const orderBy = needsFts ? "ORDER BY rank" : "ORDER BY m.date DESC";

  params.push(limit);

  const sql = `SELECT DISTINCT
    m.id as message_id,
    m.account_id,
    m.thread_id,
    m.subject,
    m.from_name,
    m.from_address,
    m.snippet,
    m.date,
    ${needsFts ? "rank" : "0 as rank"}
  ${fromClause}
  ${whereStr}
  ${orderBy}
  LIMIT $${paramIdx}`;

  return { sql, params };
}
