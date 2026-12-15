import { getDb } from "./connection";
import type { DbThread } from "./threads";
import { searchMessages } from "./search";

export async function getUnifiedThreads(
  accountIds: string[],
  label: string | null,
  query: string,
  limit: number,
  offset: number,
  retainedUnread: readonly (readonly [accountId: string, threadId: string])[] = [],
): Promise<DbThread[]> {
  if (!accountIds.length) return [];
  const db = await getDb();
  const hits = query ? await searchMessages(query, undefined, 200) : null;
  const threadKeys = hits && JSON.stringify(hits.map((hit) => [hit.account_id, hit.thread_id]));
  const inbox = label === "INBOX";
  const unread = label === "UNREAD";
  const rows = await db.select<(DbThread & { inbox_snippet: string | null })[]>(
    `SELECT t.*, m.from_name, m.from_address, m.to_addresses, m.snippet AS inbox_snippet FROM threads t
     LEFT JOIN messages m ON m.rowid = (
       SELECT latest.rowid FROM messages latest
       WHERE latest.account_id = t.account_id AND latest.thread_id = t.id
       ${inbox ? `AND latest.id NOT LIKE 'imap-sent-%'
         AND NOT EXISTS (
           SELECT 1 FROM labels sent WHERE sent.account_id = t.account_id AND sent.id = 'SENT'
             AND sent.imap_folder_path = latest.imap_folder
         )
         AND NOT EXISTS (
           SELECT 1 FROM accounts a WHERE a.id = t.account_id AND a.email = latest.from_address COLLATE NOCASE
         )
         AND NOT EXISTS (
           SELECT 1 FROM send_as_aliases a WHERE a.account_id = t.account_id AND a.email = latest.from_address COLLATE NOCASE
         )` : ""}
       ORDER BY latest.date DESC, latest.id DESC LIMIT 1
     )
     WHERE t.account_id IN (SELECT value FROM json_each($1))
       AND t.is_filtered = 1
       AND (t.is_snoozed = 0 OR COALESCE($2, '') = 'SNOOZED')
       AND NOT EXISTS (
         SELECT 1 FROM thread_labels excluded
         WHERE excluded.account_id = t.account_id AND excluded.thread_id = t.id
           AND excluded.label_id IN ('SPAM', 'TRASH', 'SNOOZED')
           AND excluded.label_id != COALESCE($2, '')
       )
       ${inbox ? "AND m.rowid IS NOT NULL" : ""}
       AND ($2 IS NULL OR ($2 = 'STARRED' AND t.is_starred = 1) OR EXISTS (
         SELECT 1 FROM thread_labels l WHERE l.account_id = t.account_id AND l.thread_id = t.id AND l.label_id = $2
       ))
       AND ($3 IS NULL OR EXISTS (
         SELECT 1 FROM json_each($3) hit
         WHERE json_extract(hit.value, '$[0]') = t.account_id AND json_extract(hit.value, '$[1]') = t.id
       ))
       AND ($6 IS NULL OR t.is_read = 0 OR EXISTS (
         SELECT 1 FROM json_each($6) retained
         WHERE json_extract(retained.value, '$[0]') = t.account_id AND json_extract(retained.value, '$[1]') = t.id
       ))
     ORDER BY t.is_pinned DESC, t.last_message_at DESC, t.account_id, t.id
     LIMIT $4 OFFSET $5`,
    [JSON.stringify(accountIds), unread ? "INBOX" : label, threadKeys, limit, offset, unread ? JSON.stringify(retainedUnread) : null],
  );
  return rows.map(({ inbox_snippet, ...row }) => inbox ? { ...row, snippet: inbox_snippet } : row);
}
