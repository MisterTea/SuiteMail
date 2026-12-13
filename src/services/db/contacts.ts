import { getDb, selectFirstBy } from "./connection";
import { normalizeEmail } from "@/utils/emailUtils";
import { refreshContactNameTokens } from "./recipientIndex";

export interface DbContact {
  id: string;
  email: string;
  display_name: string | null;
  avatar_url: string | null;
  frequency: number;
  last_contacted_at: number | null;
  notes: string | null;
}

export interface ContactAttachment {
  filename: string;
  mime_type: string | null;
  size: number | null;
  date: number;
}

export interface SameDomainContact {
  email: string;
  display_name: string | null;
  avatar_url: string | null;
}

/**
 * Search contacts by email or name prefix for autocomplete.
 */
export async function searchContacts(
  query: string,
  limit = 10,
): Promise<DbContact[]> {
  const db = await getDb();
  const pattern = `%${query}%`;
  return db.select<DbContact[]>(
    `SELECT * FROM contacts
     WHERE (email LIKE $1 OR display_name LIKE $1)
       AND NOT EXISTS (SELECT 1 FROM hidden_recipient_suggestions h WHERE h.email = contacts.email COLLATE NOCASE)
     ORDER BY frequency DESC, display_name ASC
     LIMIT $2`,
    [pattern, limit],
  );
}

export async function hideRecipientSuggestion(email: string): Promise<void> {
  const db = await getDb();
  await db.execute("INSERT OR IGNORE INTO hidden_recipient_suggestions (email) VALUES ($1)", [normalizeEmail(email)]);
}

/**
 * Backfill contacts from everyone who has emailed the user in `messages`,
 * skipping the user's own account emails and any previously deleted contacts.
 */
export async function syncContactsFromMessages(accountId?: string): Promise<void> {
  const db = await getDb();
  const params: unknown[] = [];
  let accountClause = "";
  if (accountId) {
    params.push(accountId);
    accountClause = ` AND messages.account_id = $1`;
  }
  await db.execute(
    `INSERT OR IGNORE INTO contacts (id, email, display_name, frequency, last_contacted_at)
     SELECT
       lower(hex(randomblob(16))),
       LOWER(TRIM(from_address)) AS email,
       NULLIF(TRIM(MAX(CASE WHEN from_name IS NOT NULL AND TRIM(from_name) != '' THEN from_name END)), '') AS display_name,
       COUNT(*) AS frequency,
       CASE WHEN MAX(date) > 1000000000000 THEN MAX(date) / 1000 ELSE MAX(date) END AS last_contacted_at
     FROM messages
     WHERE from_address IS NOT NULL
       AND TRIM(from_address) != ''
       AND INSTR(from_address, '@') > 0${accountClause}
       AND NOT EXISTS (
         SELECT 1 FROM accounts a
         WHERE LOWER(TRIM(a.email)) = LOWER(TRIM(messages.from_address))
       )
       AND NOT EXISTS (
         SELECT 1 FROM hidden_recipient_suggestions h
         WHERE h.email = LOWER(TRIM(messages.from_address)) COLLATE NOCASE
       )
       AND NOT EXISTS (
         SELECT 1 FROM thread_labels tl
         WHERE tl.account_id = messages.account_id
           AND tl.thread_id = messages.thread_id
           AND tl.label_id IN ('SPAM', 'TRASH')
       )
     GROUP BY LOWER(TRIM(from_address))`,
    params.length > 0 ? params : undefined,
  );
}

/**
 * Get all contacts, ordered by frequency descending.
 * When `accountId` is provided, scopes message-derived contacts to non-Trash/non-Spam
 * senders in that account while still preserving manually added contacts.
 */
export async function getAllContacts(
  limit = 500,
  offset = 0,
  accountId?: string,
): Promise<DbContact[]> {
  const db = await getDb();
  if (accountId) {
    return db.select<DbContact[]>(
      `SELECT c.* FROM contacts c
       WHERE (
         EXISTS (
           SELECT 1 FROM messages m
           WHERE m.account_id = $1
             AND LOWER(TRIM(m.from_address)) = LOWER(TRIM(c.email))
             AND NOT EXISTS (
               SELECT 1 FROM thread_labels tl
               WHERE tl.account_id = m.account_id
                 AND tl.thread_id = m.thread_id
                 AND tl.label_id IN ('SPAM', 'TRASH')
             )
         )
         OR NOT EXISTS (
           SELECT 1 FROM messages m2
           WHERE LOWER(TRIM(m2.from_address)) = LOWER(TRIM(c.email))
         )
       )
       ORDER BY c.frequency DESC, c.display_name ASC
       LIMIT $2 OFFSET $3`,
      [accountId, limit, offset],
    );
  }
  return db.select<DbContact[]>(
    `SELECT * FROM contacts
     ORDER BY frequency DESC, display_name ASC
     LIMIT $1 OFFSET $2`,
    [limit, offset],
  );
}

/**
 * Update a contact's display name.
 */
export async function updateContact(
  id: string,
  displayName: string | null,
): Promise<void> {
  const db = await getDb();
  const existing = await db.select<{ email: string }[]>(
    "SELECT email FROM contacts WHERE id = $1",
    [id],
  );
  await db.execute(
    `UPDATE contacts SET display_name = $1, updated_at = unixepoch() WHERE id = $2`,
    [displayName, id],
  );
  const email = existing[0]?.email;
  if (email) await refreshContactNameTokens(email, displayName);
}

/**
 * Delete a contact by ID.
 */
export async function deleteContact(id: string): Promise<void> {
  const db = await getDb();
  const existing = await db.select<{ email: string }[]>(
    "SELECT email FROM contacts WHERE id = $1",
    [id],
  );
  await db.execute("DELETE FROM contacts WHERE id = $1", [id]);
  const email = existing[0]?.email;
  if (email) {
    await db.execute(
      "INSERT OR IGNORE INTO hidden_recipient_suggestions (email) VALUES ($1)",
      [normalizeEmail(email)],
    );
    await refreshContactNameTokens(email, null);
  }
}

/**
 * Upsert a contact — bumps frequency if already exists.
 */
export async function upsertContact(
  email: string,
  displayName: string | null,
  avatarUrl: string | null = null,
): Promise<void> {
  const db = await getDb();
  const id = crypto.randomUUID();
  await db.execute(
    `INSERT INTO contacts (id, email, display_name, avatar_url, last_contacted_at)
     VALUES ($1, $2, $3, $4, unixepoch())
     ON CONFLICT(email) DO UPDATE SET
       display_name = COALESCE($3, display_name),
       avatar_url = COALESCE($4, avatar_url),
       frequency = frequency + 1,
       last_contacted_at = unixepoch(),
       updated_at = unixepoch()`,
    [id, normalizeEmail(email), displayName, avatarUrl],
  );
  const normalized = normalizeEmail(email);
  const stored = await db.select<{ display_name: string | null }[]>(
    "SELECT display_name FROM contacts WHERE email = $1",
    [normalized],
  );
  await refreshContactNameTokens(normalized, stored[0]?.display_name ?? displayName);
}

export async function getContactByEmail(
  email: string,
  accountId?: string,
): Promise<DbContact | null> {
  if (accountId) {
    return selectFirstBy<DbContact>(
      `SELECT c.* FROM contacts c
       WHERE c.email = $1
         AND (
           EXISTS (
             SELECT 1 FROM messages m
             WHERE m.account_id = $2
               AND LOWER(TRIM(m.from_address)) = LOWER(TRIM(c.email))
               AND NOT EXISTS (
                 SELECT 1 FROM thread_labels tl
                 WHERE tl.account_id = m.account_id
                   AND tl.thread_id = m.thread_id
                   AND tl.label_id IN ('SPAM', 'TRASH')
               )
           )
           OR NOT EXISTS (
             SELECT 1 FROM messages m2
             WHERE LOWER(TRIM(m2.from_address)) = LOWER(TRIM(c.email))
           )
         )
       LIMIT 1`,
      [normalizeEmail(email), accountId],
    );
  }
  return selectFirstBy<DbContact>(
    "SELECT * FROM contacts WHERE email = $1 LIMIT 1",
    [normalizeEmail(email)],
  );
}

export interface ContactStats {
  emailCount: number;
  firstEmail: number | null;
  lastEmail: number | null;
}

export async function getContactStats(
  email: string,
  accountId?: string,
): Promise<ContactStats> {
  const db = await getDb();
  const params: unknown[] = [normalizeEmail(email)];
  let accountClause = "";
  if (accountId) {
    params.push(accountId);
    accountClause = ` AND m.account_id = $${params.length}`;
  }
  const rows = await db.select<{ cnt: number; first_date: number | null; last_date: number | null }[]>(
    `SELECT COUNT(*) as cnt, MIN(m.date) as first_date, MAX(m.date) as last_date
     FROM messages m
     WHERE m.from_address = $1${accountClause}
       AND NOT EXISTS (
         SELECT 1 FROM thread_labels excluded
         WHERE excluded.account_id = m.account_id AND excluded.thread_id = m.thread_id
           AND excluded.label_id IN ('TRASH', 'SPAM')
       )`,
    params,
  );
  const row = rows[0];
  return {
    emailCount: row?.cnt ?? 0,
    firstEmail: row?.first_date ?? null,
    lastEmail: row?.last_date ?? null,
  };
}

export async function getRecentThreadsWithContact(
  email: string,
  limit = 5,
  accountId?: string,
): Promise<{ thread_id: string; subject: string | null; last_message_at: number | null }[]> {
  const db = await getDb();
  const params: unknown[] = [normalizeEmail(email)];
  let accountClause = "";
  if (accountId) {
    params.push(accountId);
    accountClause = ` AND m.account_id = $${params.length}`;
  }
  params.push(limit);
  return db.select(
    `SELECT DISTINCT t.id as thread_id, t.subject, t.last_message_at
     FROM threads t
     INNER JOIN messages m ON m.account_id = t.account_id AND m.thread_id = t.id
     WHERE m.from_address = $1${accountClause}
       AND NOT EXISTS (
         SELECT 1 FROM thread_labels excluded
         WHERE excluded.account_id = m.account_id AND excluded.thread_id = m.thread_id
           AND excluded.label_id IN ('TRASH', 'SPAM')
       )
     ORDER BY t.last_message_at DESC
     LIMIT $${params.length}`,
    params,
  );
}

export async function updateContactAvatar(
  email: string,
  avatarUrl: string,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    "UPDATE contacts SET avatar_url = $1, updated_at = unixepoch() WHERE email = $2",
    [avatarUrl, normalizeEmail(email)],
  );
}

/**
 * Update a contact's notes by email.
 */
export async function updateContactNotes(
  email: string,
  notes: string | null,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    "UPDATE contacts SET notes = $1, updated_at = unixepoch() WHERE email = $2",
    [notes || null, normalizeEmail(email)],
  );
}

/**
 * Get recent non-inline attachments from a contact.
 */
export async function getAttachmentsFromContact(
  email: string,
  limit = 5,
  accountId?: string,
): Promise<ContactAttachment[]> {
  const db = await getDb();
  const params: unknown[] = [normalizeEmail(email)];
  let accountClause = "";
  if (accountId) {
    params.push(accountId);
    accountClause = ` AND m.account_id = $${params.length}`;
  }
  params.push(limit);
  return db.select<ContactAttachment[]>(
    `SELECT a.filename, a.mime_type, a.size, m.date
     FROM attachments a
     INNER JOIN messages m ON m.account_id = a.account_id AND m.id = a.message_id
     WHERE m.from_address = $1${accountClause} AND a.is_inline = 0 AND a.filename IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM thread_labels excluded
         WHERE excluded.account_id = m.account_id AND excluded.thread_id = m.thread_id
           AND excluded.label_id IN ('TRASH', 'SPAM')
       )
     ORDER BY m.date DESC
     LIMIT $${params.length}`,
    params,
  );
}

const PUBLIC_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com",
  "live.com", "yahoo.com", "yahoo.co.uk", "aol.com", "icloud.com",
  "me.com", "mac.com", "protonmail.com", "proton.me", "mail.com",
  "zoho.com", "yandex.com", "gmx.com", "gmx.net",
]);

/**
 * Get other contacts from the same email domain (e.g., colleagues).
 * Skips public email providers.
 */
export async function getContactsFromSameDomain(
  email: string,
  limit = 5,
  accountId?: string,
): Promise<SameDomainContact[]> {
  const normalized = normalizeEmail(email);
  const atIdx = normalized.indexOf("@");
  if (atIdx === -1) return [];

  const domain = normalized.slice(atIdx + 1);
  if (PUBLIC_DOMAINS.has(domain)) return [];

  const db = await getDb();
  if (accountId) {
    return db.select<SameDomainContact[]>(
      `SELECT c.email, c.display_name, c.avatar_url FROM contacts c
       WHERE c.email LIKE $1 AND c.email != $2
         AND (
           EXISTS (
             SELECT 1 FROM messages m
             WHERE m.account_id = $3
               AND LOWER(TRIM(m.from_address)) = LOWER(TRIM(c.email))
               AND NOT EXISTS (
                 SELECT 1 FROM thread_labels tl
                 WHERE tl.account_id = m.account_id
                   AND tl.thread_id = m.thread_id
                   AND tl.label_id IN ('SPAM', 'TRASH')
               )
           )
           OR NOT EXISTS (
             SELECT 1 FROM messages m2
             WHERE LOWER(TRIM(m2.from_address)) = LOWER(TRIM(c.email))
           )
         )
       ORDER BY c.frequency DESC
       LIMIT $4`,
      [`%@${domain}`, normalized, accountId, limit],
    );
  }
  return db.select<SameDomainContact[]>(
    `SELECT email, display_name, avatar_url FROM contacts
     WHERE email LIKE $1 AND email != $2
     ORDER BY frequency DESC
     LIMIT $3`,
    [`%@${domain}`, normalized, limit],
  );
}

/**
 * Get the most recent auth_results JSON string for messages from this sender.
 */
export async function getLatestAuthResult(
  email: string,
  accountId?: string,
): Promise<string | null> {
  const db = await getDb();
  const params: unknown[] = [normalizeEmail(email)];
  let accountClause = "";
  if (accountId) {
    params.push(accountId);
    accountClause = ` AND m.account_id = $${params.length}`;
  }
  const rows = await db.select<{ auth_results: string | null }[]>(
    `SELECT m.auth_results FROM messages m
     WHERE m.from_address = $1${accountClause} AND m.auth_results IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM thread_labels excluded
         WHERE excluded.account_id = m.account_id AND excluded.thread_id = m.thread_id
           AND excluded.label_id IN ('TRASH', 'SPAM')
       )
     ORDER BY m.date DESC LIMIT 1`,
    params,
  );
  return rows[0]?.auth_results ?? null;
}
