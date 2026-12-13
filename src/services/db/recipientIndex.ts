import type { SqlDatabase } from "@/platform";
import { normalizeEmail } from "@/utils/emailUtils";
import { getDb, withTransaction } from "./connection";
import { getSetting, setSetting } from "./settings";
import {
  RECIPIENT_CANDIDATE_CAP,
  RECIPIENT_SUGGESTION_LIMIT,
  mergeRecipientCandidates,
  matchesRecipientPrefix,
  nameTokens,
  participantsFromMessage,
  prefixUpperBound,
  rankRecipientSuggestions,
  recipientQueryToken,
  toUnixMillis,
  type ContactCandidate,
  type MailboxCandidate,
  type MessageParticipant,
} from "../recipients/addressDirectory";

const MAILBOX_INDEX_SETTING = "recipient_mailbox_index_v2";
const CONTACT_TOKEN_SETTING = "recipient_contact_tokens_v1";
const OWN_EMAIL_CACHE_MS = 60_000;
const INDEX_RETRY_MS = 30_000;

export interface RecipientSuggestion {
  email: string;
  displayName: string | null;
}

export interface SearchRecipientSuggestionsOptions {
  accountId: string | null;
  query: string;
  limit?: number;
  excludeEmails?: readonly string[];
}

interface StoredMessageAddresses {
  id: string;
  from_address: string | null;
  from_name: string | null;
  to_addresses: string | null;
  cc_addresses: string | null;
  bcc_addresses: string | null;
  reply_to: string | null;
  date: number;
}

const readyMailboxes = new Set<string>();
const mailboxInflight = new Map<string, Promise<void>>();
const mailboxRetryAt = new Map<string, number>();
let contactTokensReady = false;
let contactTokensInflight: Promise<void> | null = null;
let contactTokensRetryAt = 0;
const ownEmailCache = new Map<string, { expires: number; emails: Set<string> }>();

export function resetRecipientIndexState(): void {
  readyMailboxes.clear();
  mailboxInflight.clear();
  mailboxRetryAt.clear();
  contactTokensReady = false;
  contactTokensInflight = null;
  contactTokensRetryAt = 0;
  ownEmailCache.clear();
}

function mailboxSettingKey(accountId: string): string {
  return `${MAILBOX_INDEX_SETTING}:${accountId}`;
}

async function loadOwnEmails(accountId: string, db: SqlDatabase): Promise<Set<string>> {
  const cached = ownEmailCache.get(accountId);
  if (cached && cached.expires > Date.now()) return cached.emails;
  const accounts = await db.select<{ email: string | null }[]>(
    "SELECT email FROM accounts WHERE id = $1",
    [accountId],
  );
  const aliases = await db.select<{ email: string | null }[]>(
    "SELECT email FROM send_as_aliases WHERE account_id = $1",
    [accountId],
  );
  const emails = new Set<string>();
  for (const row of [...accounts, ...aliases]) {
    if (row.email) emails.add(normalizeEmail(row.email));
  }
  ownEmailCache.set(accountId, { expires: Date.now() + OWN_EMAIL_CACHE_MS, emails });
  return emails;
}

async function replaceMailboxTokens(
  db: SqlDatabase,
  accountId: string,
  email: string,
  displayName: string,
): Promise<void> {
  await db.execute(
    "DELETE FROM mailbox_address_tokens WHERE account_id = $1 AND email = $2",
    [accountId, email],
  );
  for (const token of nameTokens(displayName)) {
    await db.execute(
      "INSERT OR IGNORE INTO mailbox_address_tokens (account_id, token, email) VALUES ($1, $2, $3)",
      [accountId, token, email],
    );
  }
}

async function rememberParticipant(
  db: SqlDatabase,
  accountId: string,
  messageId: string,
  seenAt: number,
  participant: MessageParticipant,
): Promise<void> {
  const inserted = await db.execute(
    `INSERT OR IGNORE INTO mailbox_address_sightings (account_id, message_id, email, sent_to)
     VALUES ($1, $2, $3, $4)`,
    [accountId, messageId, participant.email, participant.sentTo ? 1 : 0],
  );
  if (changedRows(inserted) === 0) return;

  const previous = await db.select<{ display_name: string | null; last_seen_at: number }[]>(
    "SELECT display_name, last_seen_at FROM mailbox_addresses WHERE account_id = $1 AND email = $2",
    [accountId, participant.email],
  );
  const previousName = previous[0]?.display_name ?? null;
  const previousSeen = previous[0]?.last_seen_at ?? 0;
  await db.execute(
    `INSERT INTO mailbox_addresses (account_id, email, display_name, seen_count, sent_to_count, last_seen_at)
     VALUES ($1, $2, $3, 1, $4, $5)
     ON CONFLICT(account_id, email) DO UPDATE SET
       seen_count = mailbox_addresses.seen_count + 1,
       sent_to_count = mailbox_addresses.sent_to_count + excluded.sent_to_count,
       last_seen_at = MAX(mailbox_addresses.last_seen_at, excluded.last_seen_at),
       display_name = CASE
         WHEN excluded.display_name IS NOT NULL AND excluded.last_seen_at >= mailbox_addresses.last_seen_at
           THEN excluded.display_name
         ELSE COALESCE(mailbox_addresses.display_name, excluded.display_name)
       END`,
    [accountId, participant.email, participant.displayName, participant.sentTo ? 1 : 0, seenAt],
  );
  const nameWins = participant.displayName != null && seenAt >= previousSeen;
  const storedName = nameWins ? participant.displayName : previousName;
  if (storedName && storedName !== previousName) {
    await replaceMailboxTokens(db, accountId, participant.email, storedName);
  }
}

async function writeMessageAddresses(
  db: SqlDatabase,
  accountId: string,
  message: StoredMessageAddresses,
  ownEmails: ReadonlySet<string>,
): Promise<void> {
  const seenAt = toUnixMillis(message.date) || Date.now();
  const participants = participantsFromMessage({
    fromAddress: message.from_address,
    fromName: message.from_name,
    toAddresses: message.to_addresses,
    ccAddresses: message.cc_addresses,
    bccAddresses: message.bcc_addresses,
    replyTo: message.reply_to,
    ownEmails,
  });
  for (const participant of participants) {
    await rememberParticipant(db, accountId, message.id, seenAt, participant);
  }
  await db.execute(
    "INSERT OR IGNORE INTO mailbox_address_indexed_messages (account_id, message_id) VALUES ($1, $2)",
    [accountId, message.id],
  );
}

async function messageAlreadyIndexed(db: SqlDatabase, accountId: string, messageId: string): Promise<boolean> {
  const rows = await db.select<{ ok: number }[]>(
    "SELECT 1 AS ok FROM mailbox_address_indexed_messages WHERE account_id = $1 AND message_id = $2 LIMIT 1",
    [accountId, messageId],
  );
  return rows.length > 0;
}

async function threadIsSpam(db: SqlDatabase, accountId: string, threadId: string): Promise<boolean> {
  const rows = await db.select<{ ok: number }[]>(
    "SELECT 1 AS ok FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id IN ('SPAM', 'TRASH') LIMIT 1",
    [accountId, threadId],
  );
  return rows.length > 0;
}

async function removeIndexedMessages(
  db: SqlDatabase,
  accountId: string,
  messageIds: readonly string[],
): Promise<void> {
  if (messageIds.length === 0) return;
  for (let start = 0; start < messageIds.length; start += 400) {
    const chunk = messageIds.slice(start, start + 400);
    const placeholders = chunk.map((_, idx) => `$${idx + 2}`).join(", ");
    const sightings = await db.select<{ email: string; seen_delta: number; sent_delta: number }[]>(
      `SELECT email, COUNT(*) AS seen_delta, SUM(sent_to) AS sent_delta
       FROM mailbox_address_sightings
       WHERE account_id = $1 AND message_id IN (${placeholders})
       GROUP BY email`,
      [accountId, ...chunk],
    );
    await db.execute(
      `DELETE FROM mailbox_address_sightings WHERE account_id = $1 AND message_id IN (${placeholders})`,
      [accountId, ...chunk],
    );
    await db.execute(
      `DELETE FROM mailbox_address_indexed_messages WHERE account_id = $1 AND message_id IN (${placeholders})`,
      [accountId, ...chunk],
    );
    for (const row of sightings) {
      await db.execute(
        `UPDATE mailbox_addresses
         SET seen_count = MAX(0, seen_count - $3),
             sent_to_count = MAX(0, sent_to_count - $4)
         WHERE account_id = $1 AND email = $2`,
        [accountId, row.email, row.seen_delta, row.sent_delta],
      );
      const deleted = await db.execute(
        `DELETE FROM mailbox_addresses
         WHERE account_id = $1 AND email = $2 AND seen_count <= 0`,
        [accountId, row.email],
      );
      if (changedRows(deleted) > 0) {
        await db.execute(
          "DELETE FROM mailbox_address_tokens WHERE account_id = $1 AND email = $2",
          [accountId, row.email],
        );
      }
    }
  }
}

/** Remove specific messages from the recipient index (e.g. when messages are deleted or expunged). */
export async function removeMessagesFromRecipientIndex(
  accountId: string,
  messageIds: readonly string[],
): Promise<void> {
  if (messageIds.length === 0) return;
  try {
    // Do not open a transaction here; callers may already hold one.
    const db = await getDb();
    await removeIndexedMessages(db, accountId, messageIds);
  } catch (error) {
    console.warn("Failed to remove deleted messages from recipient index", error);
  }
}

/** Index all messages in a thread into the recipient index (e.g. when rescued from SPAM). */
export async function indexThreadInRecipientIndex(
  accountId: string,
  threadId: string,
): Promise<void> {
  try {
    // Do not open a transaction here; callers may already hold one.
    const db = await getDb();
    if (await threadIsSpam(db, accountId, threadId)) return;
    const rows = await db.select<{
      id: string;
      from_address: string | null;
      from_name: string | null;
      to_addresses: string | null;
      cc_addresses: string | null;
      bcc_addresses: string | null;
      reply_to: string | null;
      date: number;
    }[]>(
      `SELECT id, from_address, from_name, to_addresses, cc_addresses, bcc_addresses, reply_to, date
       FROM messages WHERE account_id = $1 AND thread_id = $2`,
      [accountId, threadId],
    );
    for (const row of rows ?? []) {
      await indexStoredMessage({
        accountId,
        threadId,
        messageId: row.id,
        fromAddress: row.from_address,
        fromName: row.from_name,
        toAddresses: row.to_addresses,
        ccAddresses: row.cc_addresses,
        bccAddresses: row.bcc_addresses,
        replyTo: row.reply_to,
        date: row.date,
        isSpam: false,
      });
    }
  } catch (error) {
    console.warn("Failed to index rescued thread addresses in recipient index", error);
  }
}

/** Remove a thread's messages from the recipient index (e.g. when marked as spam). */
export async function removeThreadFromRecipientIndex(
  accountId: string,
  threadId: string,
): Promise<void> {
  try {
    // Do not open a transaction here; callers may already hold one.
    const db = await getDb();
    const rows = await db.select<{ message_id: string }[]>(
      `SELECT i.message_id
       FROM mailbox_address_indexed_messages i
       JOIN messages m ON m.account_id = i.account_id AND m.id = i.message_id
       WHERE i.account_id = $1 AND m.thread_id = $2`,
      [accountId, threadId],
    );
    if (rows.length === 0) return;
    await removeIndexedMessages(db, accountId, rows.map((row) => row.message_id));
  } catch (error) {
    console.warn("Failed to remove spam thread addresses from recipient index", error);
  }
}

/**
 * Rows changed by INSERT OR IGNORE. Rust reports rowsAffected. node:sqlite
 * reports changes. Missing either means the statement ran.
 */
function changedRows(result: { rowsAffected?: number; changes?: number }): number {
  if (typeof result.rowsAffected === "number") return result.rowsAffected;
  if (typeof result.changes === "number") return result.changes;
  return 1;
}

/** Record addresses from a message that was just stored. Safe to call on every upsert. */
export async function indexStoredMessage(message: {
  accountId: string;
  threadId?: string;
  messageId: string;
  fromAddress: string | null;
  fromName: string | null;
  toAddresses: string | null;
  ccAddresses: string | null;
  bccAddresses: string | null;
  replyTo: string | null;
  date: number;
  isSpam?: boolean;
}): Promise<void> {
  if (message.isSpam) return;
  try {
    // Do not open a transaction here. Callers such as the sandbox seeder already
    // hold one, and a nested transaction waits on that caller forever.
    const db = await getDb();
    if (message.threadId && await threadIsSpam(db, message.accountId, message.threadId)) return;
    if (await messageAlreadyIndexed(db, message.accountId, message.messageId)) return;
    const ownEmails = await loadOwnEmails(message.accountId, db);
    await writeMessageAddresses(db, message.accountId, {
      id: message.messageId,
      from_address: message.fromAddress,
      from_name: message.fromName,
      to_addresses: message.toAddresses,
      cc_addresses: message.ccAddresses,
      bcc_addresses: message.bccAddresses,
      reply_to: message.replyTo,
      date: message.date,
    }, ownEmails);
  } catch (error) {
    console.warn("Failed to index message addresses for recipient suggestions", error);
  }
}

async function purgeSpamFromMailboxIndex(accountId: string): Promise<void> {
  const db = await getDb();
  const rows = await db.select<{ message_id: string }[]>(
    `SELECT i.message_id
     FROM mailbox_address_indexed_messages i
     JOIN messages m ON m.account_id = i.account_id AND m.id = i.message_id
     JOIN thread_labels tl
       ON tl.account_id = m.account_id
      AND tl.thread_id = m.thread_id
      AND tl.label_id IN ('SPAM', 'TRASH')
     WHERE i.account_id = $1`,
    [accountId],
  );
  if (rows.length === 0) return;
  await withTransaction(async (tx) => {
    await removeIndexedMessages(tx, accountId, rows.map((row) => row.message_id));
  });
}

async function backfillMailbox(accountId: string): Promise<void> {
  const db = await getDb();
  const ownEmails = await loadOwnEmails(accountId, db);
  const pageSize = 200;
  for (;;) {
    const rows = await db.select<StoredMessageAddresses[]>(
      `SELECT id, from_address, from_name, to_addresses, cc_addresses, bcc_addresses, reply_to, date
       FROM messages
       WHERE account_id = $1
         AND NOT EXISTS (
           SELECT 1 FROM mailbox_address_indexed_messages i
           WHERE i.account_id = messages.account_id AND i.message_id = messages.id
         )
         AND NOT EXISTS (
           SELECT 1 FROM thread_labels tl
           WHERE tl.account_id = messages.account_id
             AND tl.thread_id = messages.thread_id
             AND tl.label_id IN ('SPAM', 'TRASH')
         )
       ORDER BY date ASC
       LIMIT $2`,
      [accountId, pageSize],
    );
    if (rows.length === 0) return;
    await withTransaction(async (tx) => {
      for (const row of rows) {
        if (await messageAlreadyIndexed(tx, accountId, row.id)) continue;
        await writeMessageAddresses(tx, accountId, row, ownEmails);
      }
    });
    if (rows.length < pageSize) return;
  }
}

async function ensureMailboxIndex(accountId: string): Promise<void> {
  if (readyMailboxes.has(accountId)) return;
  if ((mailboxRetryAt.get(accountId) ?? 0) > Date.now()) return;
  const existing = mailboxInflight.get(accountId);
  if (existing) {
    await existing;
    return;
  }
  const pending = (async () => {
    const flag = await getSetting(mailboxSettingKey(accountId));
    if (flag === "1") {
      readyMailboxes.add(accountId);
      return;
    }
    await purgeSpamFromMailboxIndex(accountId);
    await backfillMailbox(accountId);
    await setSetting(mailboxSettingKey(accountId), "1", { skipNotify: true });
    readyMailboxes.add(accountId);
  })().catch((error: unknown) => {
    mailboxRetryAt.set(accountId, Date.now() + INDEX_RETRY_MS);
    console.warn("Failed to build the mailbox recipient index", error);
  }).finally(() => {
    mailboxInflight.delete(accountId);
  });
  mailboxInflight.set(accountId, pending);
  await pending;
}

async function backfillContactTokens(): Promise<void> {
  const db = await getDb();
  const contacts = await db.select<{ email: string; display_name: string | null }[]>(
    "SELECT email, display_name FROM contacts",
  );
  await withTransaction(async (tx) => {
    await tx.execute("DELETE FROM contact_name_tokens");
    for (const contact of contacts) {
      for (const token of nameTokens(contact.display_name)) {
        await tx.execute(
          "INSERT OR IGNORE INTO contact_name_tokens (token, email) VALUES ($1, $2)",
          [token, contact.email],
        );
      }
    }
  });
}

async function ensureContactTokens(): Promise<void> {
  if (contactTokensReady) return;
  if (contactTokensRetryAt > Date.now()) return;
  if (contactTokensInflight) {
    await contactTokensInflight;
    return;
  }
  contactTokensInflight = (async () => {
    const flag = await getSetting(CONTACT_TOKEN_SETTING);
    if (flag === "1") {
      contactTokensReady = true;
      return;
    }
    await backfillContactTokens();
    await setSetting(CONTACT_TOKEN_SETTING, "1", { skipNotify: true });
    contactTokensReady = true;
  })().catch((error: unknown) => {
    contactTokensRetryAt = Date.now() + INDEX_RETRY_MS;
    console.warn("Failed to build contact name tokens", error);
  }).finally(() => {
    contactTokensInflight = null;
  });
  await contactTokensInflight;
}

/** Start index builds before the first keystroke. Searches await the same work. */
export async function warmRecipientIndex(accountId: string | null): Promise<void> {
  await Promise.all([
    ensureContactTokens(),
    accountId ? ensureMailboxIndex(accountId) : Promise.resolve(),
  ]);
}

/** Keep name-word tokens aligned with a contact row. `email` is the stored address. */
export async function refreshContactNameTokens(email: string, displayName: string | null): Promise<void> {
  try {
    const db = await getDb();
    await db.execute("DELETE FROM contact_name_tokens WHERE email = $1", [email]);
    for (const token of nameTokens(displayName)) {
      await db.execute(
        "INSERT OR IGNORE INTO contact_name_tokens (token, email) VALUES ($1, $2)",
        [token, email],
      );
    }
  } catch (error) {
    console.warn("Failed to update contact name tokens", error);
  }
}

interface MailboxRow {
  email: string;
  display_name: string | null;
  seen_count: number;
  sent_to_count: number;
  last_seen_at: number;
}

interface ContactRow {
  email: string;
  display_name: string | null;
  frequency: number;
  last_contacted_at: number | null;
}

function mailboxCandidate(row: MailboxRow): MailboxCandidate {
  return {
    email: row.email,
    displayName: row.display_name,
    seenCount: row.seen_count,
    sentToCount: row.sent_to_count,
    lastSeenAt: row.last_seen_at,
  };
}

function contactCandidate(row: ContactRow): ContactCandidate {
  return {
    email: row.email,
    displayName: row.display_name,
    frequency: row.frequency,
    lastContactedAt: row.last_contacted_at,
  };
}

const HIDDEN = `AND NOT EXISTS (
  SELECT 1 FROM hidden_recipient_suggestions h WHERE h.email = $ALIAS.email
)`;

/**
 * Prefix suggestions for the mailbox being composed from.
 * Mailbox history is scoped to that account. The shared contact book is merged in.
 */
export async function searchRecipientSuggestions(
  options: SearchRecipientSuggestionsOptions,
): Promise<RecipientSuggestion[]> {
  const token = recipientQueryToken(options.query);
  if (!token) return [];
  const limit = options.limit ?? RECIPIENT_SUGGESTION_LIMIT;
  await warmRecipientIndex(options.accountId);

  const db = await getDb();
  const exclude = new Set((options.excludeEmails ?? []).map((email) => normalizeEmail(email)));
  if (options.accountId) {
    for (const email of await loadOwnEmails(options.accountId, db)) exclude.add(email);
  }

  const upper = prefixUpperBound(token);
  const cap = RECIPIENT_CANDIDATE_CAP;
  const mailboxEmailSql = `SELECT email, display_name, seen_count, sent_to_count, last_seen_at
    FROM mailbox_addresses
    WHERE account_id = $1 AND email >= $2 AND email < $3
      ${HIDDEN.replace("$ALIAS", "mailbox_addresses")}
    ORDER BY sent_to_count DESC, seen_count DESC, last_seen_at DESC
    LIMIT $4`;
  const mailboxTokenSql = `SELECT m.email, m.display_name, m.seen_count, m.sent_to_count, m.last_seen_at
    FROM mailbox_address_tokens t
    JOIN mailbox_addresses m ON m.account_id = t.account_id AND m.email = t.email
    WHERE t.account_id = $1 AND t.token >= $2 AND t.token < $3
      ${HIDDEN.replace("$ALIAS", "m")}
    ORDER BY m.sent_to_count DESC, m.seen_count DESC, m.last_seen_at DESC
    LIMIT $4`;
  const contactScopeClause = options.accountId
    ? `AND (
        EXISTS (
          SELECT 1 FROM mailbox_addresses ma
          WHERE ma.account_id = $4 AND ma.email = $ALIAS.email
        )
        OR NOT EXISTS (
          SELECT 1 FROM messages m_any
          WHERE LOWER(TRIM(m_any.from_address)) = LOWER(TRIM($ALIAS.email))
        )
      )`
    : "";
  const contactEmailSql = `SELECT email, display_name, frequency, last_contacted_at
    FROM contacts
    WHERE email >= $1 AND email < $2
      ${HIDDEN.replace("$ALIAS", "contacts")}
      ${contactScopeClause.replace(/\$ALIAS/g, "contacts")}
    ORDER BY frequency DESC, last_contacted_at DESC
    LIMIT $3`;
  const contactTokenSql = `SELECT c.email, c.display_name, c.frequency, c.last_contacted_at
    FROM contact_name_tokens t
    JOIN contacts c ON c.email = t.email
    WHERE t.token >= $1 AND t.token < $2
      ${HIDDEN.replace("$ALIAS", "c")}
      ${contactScopeClause.replace(/\$ALIAS/g, "c")}
    ORDER BY c.frequency DESC, c.last_contacted_at DESC
    LIMIT $3`;
  const contactParams = options.accountId
    ? [token, upper, cap, options.accountId]
    : [token, upper, cap];

  const [mailboxByEmail, mailboxByName, contactsByEmail, contactsByName] = await Promise.all([
    options.accountId
      ? db.select<MailboxRow[]>(mailboxEmailSql, [options.accountId, token, upper, cap])
      : Promise.resolve([]),
    options.accountId
      ? db.select<MailboxRow[]>(mailboxTokenSql, [options.accountId, token, upper, cap])
      : Promise.resolve([]),
    db.select<ContactRow[]>(contactEmailSql, contactParams),
    db.select<ContactRow[]>(contactTokenSql, contactParams),
  ]);

  const merged = mergeRecipientCandidates(
    [...mailboxByEmail, ...mailboxByName].map(mailboxCandidate),
    [...contactsByEmail, ...contactsByName].map(contactCandidate),
    exclude,
  );
  const matched = merged.filter((row) => matchesRecipientPrefix(options.query, row.email, row.displayName));
  return rankRecipientSuggestions(matched, Date.now(), limit).map((row) => ({
    email: row.email,
    displayName: row.displayName,
  }));
}
