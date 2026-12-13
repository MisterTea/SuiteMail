import { getDb, withTransaction } from "./connection";
import { indexStoredMessage, removeMessagesFromRecipientIndex } from "./recipientIndex";

export interface DbMessage {
  id: string;
  account_id: string;
  thread_id: string;
  from_address: string | null;
  from_name: string | null;
  to_addresses: string | null;
  cc_addresses: string | null;
  bcc_addresses: string | null;
  reply_to: string | null;
  subject: string | null;
  snippet: string | null;
  date: number;
  is_read: number;
  is_starred: number;
  body_html: string | null;
  body_text: string | null;
  body_cached: number;
  raw_size: number | null;
  internal_date: number | null;
  list_unsubscribe: string | null;
  list_unsubscribe_post: string | null;
  auth_results: string | null;
  message_id_header: string | null;
  references_header: string | null;
  in_reply_to_header: string | null;
  imap_uid: number | null;
  imap_folder: string | null;
  categories?: string | null;
  is_focused?: number | null;
}

export async function getMessageById(
  accountId: string,
  messageId: string,
): Promise<DbMessage | null> {
  const db = await getDb();
  const rows = await db.select<DbMessage[]>(
    "SELECT * FROM messages WHERE account_id = $1 AND id = $2 LIMIT 1",
    [accountId, messageId],
  );
  return rows[0] ?? null;
}

export async function getMessagesForThread(
  accountId: string,
  threadId: string,
): Promise<DbMessage[]> {
  const db = await getDb();
  return db.select<DbMessage[]>(
    "SELECT * FROM messages WHERE account_id = $1 AND thread_id = $2 ORDER BY date ASC",
    [accountId, threadId],
  );
}

export async function getThreadIdForImapMessage(
  accountId: string,
  folder: string,
  uid: number,
): Promise<string | undefined> {
  const db = await getDb();
  const [message] = await db.select<{ thread_id: string }[]>(
    "SELECT thread_id FROM messages WHERE account_id = $1 AND imap_folder = $2 AND imap_uid = $3 LIMIT 1",
    [accountId, folder, uid],
  );
  return message?.thread_id;
}

export async function upsertMessage(msg: {
  id: string;
  accountId: string;
  threadId: string;
  fromAddress: string | null;
  fromName: string | null;
  toAddresses: string | null;
  ccAddresses: string | null;
  bccAddresses: string | null;
  replyTo: string | null;
  subject: string | null;
  snippet: string | null;
  date: number;
  isRead: boolean;
  isStarred: boolean;
  bodyHtml: string | null;
  bodyText: string | null;
  rawSize: number | null;
  internalDate: number | null;
  listUnsubscribe?: string | null;
  listUnsubscribePost?: string | null;
  authResults?: string | null;
  messageIdHeader?: string | null;
  referencesHeader?: string | null;
  inReplyToHeader?: string | null;
  imapUid?: number | null;
  imapFolder?: string | null;
  categories?: string[] | null;
  isFocused?: boolean | null;
  /** True once the full body has been downloaded, even if it is empty. Defaults to "has HTML". */
  bodyCached?: boolean;
  /** True when the message is known to be marked as spam (skips recipient autocomplete indexing). */
  isSpam?: boolean;
}): Promise<void> {
  const db = await getDb();
  await db.execute(
    `INSERT INTO messages (id, account_id, thread_id, from_address, from_name, to_addresses, cc_addresses, bcc_addresses, reply_to, subject, snippet, date, is_read, is_starred, body_html, body_text, body_cached, raw_size, internal_date, list_unsubscribe, list_unsubscribe_post, auth_results, message_id_header, references_header, in_reply_to_header, imap_uid, imap_folder, categories, is_focused)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29)
     ON CONFLICT(account_id, id) DO UPDATE SET
       from_address = $4, from_name = $5, to_addresses = $6, cc_addresses = $7,
       bcc_addresses = $8, reply_to = $9, subject = $10, snippet = $11,
       date = $12, is_read = $13, is_starred = $14,
       body_html = COALESCE($15, body_html), body_text = COALESCE($16, body_text),
       body_cached = CASE WHEN $17 = 1 THEN 1 ELSE body_cached END,
       raw_size = $18, internal_date = $19, list_unsubscribe = $20, list_unsubscribe_post = $21,
       auth_results = $22, message_id_header = COALESCE($23, message_id_header),
       references_header = COALESCE($24, references_header),
       in_reply_to_header = COALESCE($25, in_reply_to_header),
       imap_uid = COALESCE($26, imap_uid), imap_folder = COALESCE($27, imap_folder),
       categories = COALESCE($28, categories), is_focused = COALESCE($29, is_focused)`,
    [
      msg.id,
      msg.accountId,
      msg.threadId,
      msg.fromAddress,
      msg.fromName,
      msg.toAddresses,
      msg.ccAddresses,
      msg.bccAddresses,
      msg.replyTo,
      msg.subject,
      msg.snippet,
      msg.date,
      msg.isRead ? 1 : 0,
      msg.isStarred ? 1 : 0,
      msg.bodyHtml,
      msg.bodyText,
      (msg.bodyCached ?? Boolean(msg.bodyHtml)) ? 1 : 0,
      msg.rawSize,
      msg.internalDate,
      msg.listUnsubscribe ?? null,
      msg.listUnsubscribePost ?? null,
      msg.authResults ?? null,
      msg.messageIdHeader ?? null,
      msg.referencesHeader ?? null,
      msg.inReplyToHeader ?? null,
      msg.imapUid ?? null,
      msg.imapFolder ?? null,
      msg.categories !== undefined && msg.categories !== null ? JSON.stringify(msg.categories) : null,
      msg.isFocused === undefined || msg.isFocused === null ? null : msg.isFocused ? 1 : 0,
    ],
  );
  await indexStoredMessage({
    accountId: msg.accountId,
    threadId: msg.threadId,
    messageId: msg.id,
    fromAddress: msg.fromAddress,
    fromName: msg.fromName,
    toAddresses: msg.toAddresses,
    ccAddresses: msg.ccAddresses,
    bccAddresses: msg.bccAddresses,
    replyTo: msg.replyTo,
    date: msg.date,
    isSpam: msg.isSpam,
  });
}

/** Point a stored message at the id Graph/EWS returned after a move. */
export async function relinkMessageId(
  accountId: string,
  oldId: string,
  newId: string,
  folderId: string | null,
): Promise<void> {
  if (newId !== oldId) {
    await withTransaction(async (tx) => {
      // Defer foreign key checks until COMMIT so we can atomically rekey both
      // messages.id and child rows (attachments, etc.) whose FK lacks ON UPDATE CASCADE.
      await tx.execute("PRAGMA defer_foreign_keys = ON");
      await tx.execute(
        "UPDATE messages SET id = $1, imap_folder = COALESCE($2, imap_folder) WHERE account_id = $3 AND id = $4",
        [newId, folderId, accountId, oldId],
      );
      await tx.execute(
        "UPDATE attachments SET message_id = $1 WHERE account_id = $2 AND message_id = $3",
        [newId, accountId, oldId],
      );
      for (const [table, column] of [
        ["message_folder_copies", "message_id"],
        ["mailbox_address_sightings", "message_id"],
        ["mailbox_address_indexed_messages", "message_id"],
        ["local_drafts", "remote_draft_id"],
        ["local_drafts", "reply_to_message_id"],
        ["background_mail_alerts", "message_id"],
      ] as const) {
        try {
          await tx.execute(
            `UPDATE ${table} SET ${column} = $1 WHERE account_id = $2 AND ${column} = $3`,
            [newId, accountId, oldId],
          );
        } catch {
          // Optional tables may be absent in isolated unit tests
        }
      }
    });
    return;
  }
  if (folderId) {
    const db = await getDb();
    await db.execute(
      "UPDATE messages SET imap_folder = $1 WHERE account_id = $2 AND id = $3",
      [folderId, accountId, oldId],
    );
  }
}

export async function deleteMessage(
  accountId: string,
  messageId: string,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    "DELETE FROM messages WHERE account_id = $1 AND id = $2",
    [accountId, messageId],
  );
  await removeMessagesFromRecipientIndex(accountId, [messageId]);
}

export async function updateMessageThreadIds(
  accountId: string,
  messageIds: string[],
  threadId: string,
): Promise<void> {
  const db = await getDb();
  // SQLite variable limit is 999; process in chunks
  for (let i = 0; i < messageIds.length; i += 500) {
    const chunk = messageIds.slice(i, i + 500);
    const placeholders = chunk.map((_, idx) => `$${idx + 3}`).join(", ");
    await db.execute(
      `UPDATE messages SET thread_id = $1 WHERE account_id = $2 AND id IN (${placeholders})`,
      [threadId, accountId, ...chunk],
    );
  }
}

export async function deleteAllMessagesForAccount(
  accountId: string,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    "DELETE FROM messages WHERE account_id = $1",
    [accountId],
  );
}

/**
 * Get recent sent messages for an account, matching from_address to account email.
 * Used for writing style analysis.
 */
export async function getRecentSentMessages(
  accountId: string,
  accountEmail: string,
  limit: number = 15,
): Promise<DbMessage[]> {
  const db = await getDb();
  return db.select<DbMessage[]>(
    `SELECT * FROM messages
     WHERE account_id = $1 AND LOWER(from_address) = LOWER($2)
       AND body_text IS NOT NULL AND LENGTH(body_text) > 50
     ORDER BY date DESC LIMIT $3`,
    [accountId, accountEmail, limit],
  );
}

/** Per-message state used to recompute a thread after an incremental change. */
export interface MessageState {
  id: string;
  subject: string | null;
  snippet: string | null;
  date: number;
  is_read: number;
  is_starred: number;
  body_cached: number;
}

export async function getThreadMessageStates(accountId: string, threadId: string): Promise<MessageState[]> {
  const db = await getDb();
  return db.select<MessageState[]>(
    "SELECT id, subject, snippet, date, is_read, is_starred, body_cached FROM messages WHERE account_id = $1 AND thread_id = $2 ORDER BY date ASC",
    [accountId, threadId],
  );
}

export async function setMessageFlags(accountId: string, messageId: string, flags: { isRead?: boolean; isStarred?: boolean }): Promise<void> {
  const db = await getDb();
  await db.execute(
    "UPDATE messages SET is_read = COALESCE($3, is_read), is_starred = COALESCE($4, is_starred) WHERE account_id = $1 AND id = $2",
    [accountId, messageId, flags.isRead === undefined ? null : flags.isRead ? 1 : 0, flags.isStarred === undefined ? null : flags.isStarred ? 1 : 0],
  );
}

/** Remove a thread's local messages that the server no longer has. */
export async function deleteThreadMessagesExcept(accountId: string, threadId: string, keepIds: string[]): Promise<void> {
  const db = await getDb();
  const placeholders = keepIds.map((_, i) => `$${i + 3}`).join(", ");
  const whereClause = `account_id = $1 AND thread_id = $2${keepIds.length ? ` AND id NOT IN (${placeholders})` : ""}`;
  const removed = await db.select<{ id: string }[]>(
    `SELECT id FROM messages WHERE ${whereClause}`,
    [accountId, threadId, ...keepIds],
  );
  await db.execute(
    `DELETE FROM messages WHERE ${whereClause}`,
    [accountId, threadId, ...keepIds],
  );
  if (removed.length > 0) {
    await removeMessagesFromRecipientIndex(accountId, removed.map((r) => r.id));
  }
}

/** Threads with at least one message whose body has not been downloaded, newest first. */
export async function getThreadsMissingBodies(accountId: string, limit: number, sinceMs = 0): Promise<string[]> {
  const db = await getDb();
  const rows = await db.select<{ thread_id: string }[]>(
    `SELECT thread_id, MAX(date) AS latest FROM messages
     WHERE account_id = $1 AND body_cached = 0 AND date >= $2
     GROUP BY thread_id ORDER BY latest DESC LIMIT $3`,
    [accountId, sinceMs, limit],
  );
  return rows.map((row) => row.thread_id);
}

/** Local message IDs for each thread (used to turn thread actions into messages.batchModify). */
export async function getMessageIdsForThreads(accountId: string, threadIds: string[]): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>(threadIds.map((id) => [id, []]));
  if (!threadIds.length) return result;
  const db = await getDb();
  for (let start = 0; start < threadIds.length; start += 500) {
    const chunk = threadIds.slice(start, start + 500);
    const rows = await db.select<{ id: string; thread_id: string }[]>(
      `SELECT id, thread_id FROM messages WHERE account_id = $1 AND thread_id IN (${chunk.map((_, i) => `$${i + 2}`).join(", ")})`,
      [accountId, ...chunk],
    );
    for (const row of rows) result.get(row.thread_id)?.push(row.id);
  }
  return result;
}
