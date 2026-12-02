import { platformInvoke } from "@/platform";
import { encryptValue } from "@/utils/crypto";
import { getAccount, type saveMsGraphAccount } from "../db/accounts";
import { getDb, withTransaction } from "../db/connection";
import { getMailboxSyncPeriod } from "../sync/mailboxSyncPeriod";
import { withAccountSyncPaused } from "../gmail/syncManager";
import { msgraphGetProfile, msgraphSyncPage } from "./graphCommands";
import { receivedAfterIso } from "./graphModel";

type GraphCredentials = Parameters<typeof saveMsGraphAccount>[0];

export async function reconnectEwsToGraph(
  accountId: string,
  credentials: GraphCredentials,
  isCancelled: () => boolean,
): Promise<string> {
  const account = await getAccount(accountId);
  if (!account || account.provider !== "ews") throw new Error("This Exchange mailbox is no longer available for reconnect.");
  const profile = await msgraphGetProfile(credentials.accessToken);
  if (profile.email.trim().toLowerCase() !== account.email.trim().toLowerCase()) {
    throw new Error("Sign in with the same Microsoft mailbox to reconnect it.");
  }

  return withAccountSyncPaused(accountId, async () => {
    const checkCancellation = () => {
      if (isCancelled()) throw new Error("Reconnect was cancelled.");
    };
    checkCancellation();
    const db = await getDb();
    const [messages, drafts, days, access, refresh, secret] = await Promise.all([
      db.select<{ id: string }[]>("SELECT id FROM messages WHERE account_id = $1", [accountId]),
      db.select<{ remote_draft_id: string }[]>("SELECT remote_draft_id FROM local_drafts WHERE account_id = $1 AND remote_draft_id IS NOT NULL", [accountId]),
      getMailboxSyncPeriod(accountId),
      encryptValue(credentials.accessToken),
      encryptValue(credentials.refreshToken),
      credentials.oauthClientSecret ? encryptValue(credentials.oauthClientSecret) : null,
    ]);
    const page = await msgraphSyncPage(credentials.accessToken, null, receivedAfterIso(days), 40);
    const ids = [...new Set([...messages.map((message) => message.id), ...drafts.map((draft) => draft.remote_draft_id)])];
    const translated = new Map<string, string>();
    for (let start = 0; start < ids.length; start += 1000) {
      checkCancellation();
      const batch = ids.slice(start, start + 1000);
      const results = await platformInvoke<{ sourceId?: string; targetId?: string }[]>(
        "msgraph_translate_ews_ids", { token: credentials.accessToken, ids: batch },
      );
      for (const result of results) {
        if (result.sourceId && result.targetId) translated.set(result.sourceId, result.targetId);
      }
    }

    checkCancellation();
    await withTransaction(async (transaction) => {
      checkCancellation();
      const queued = await transaction.select<{ id: string; resource_id: string; params: string; status: string }[]>(
        "SELECT id, resource_id, params, status FROM pending_operations WHERE account_id = $1", [accountId],
      );
      if (queued.some((operation) => operation.status === "executing")) {
        throw new Error("Wait for the current mail action to finish, then reconnect again.");
      }
      const changed = await transaction.execute(
        `UPDATE accounts SET provider = 'msgraph', auth_method = 'oauth2', oauth_provider = 'microsoft_graph',
          display_name = COALESCE($1, display_name), access_token = $2, refresh_token = $3,
          token_expires_at = $4, oauth_client_id = $5, oauth_client_secret = $6, oauth_tenant = $7,
          oauth_redirect_uri = $8, history_id = NULL, last_sync_at = NULL, updated_at = unixepoch()
          WHERE id = $9 AND provider = 'ews' AND lower(email) = lower($10)`,
        [credentials.displayName, access, refresh, credentials.tokenExpiresAt, credentials.oauthClientId,
          secret, credentials.oauthTenant, credentials.oauthRedirectUri, accountId, account.email],
      );
      if (changed.rowsAffected !== 1) throw new Error("The Exchange mailbox changed during reconnect.");
      await transaction.execute("PRAGMA defer_foreign_keys = ON");
      if (translated.size) {
        await transaction.execute("CREATE TEMP TABLE ews_graph_ids (old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL)");
        const pairs = [...translated];
        for (let start = 0; start < pairs.length; start += 500) {
          const batch = pairs.slice(start, start + 500);
          const placeholders = batch.map((_, index) => `($${index * 2 + 1}, $${index * 2 + 2})`).join(", ");
          await transaction.execute(`INSERT INTO ews_graph_ids VALUES ${placeholders}`, batch.flat());
        }
        for (const [table, column] of [
          ["messages", "id"], ["attachments", "message_id"],
          ["local_drafts", "remote_draft_id"], ["local_drafts", "reply_to_message_id"],
          ["background_mail_alerts", "message_id"],
        ]) {
          await transaction.execute(
            `UPDATE ${table} AS item SET ${column} = mapping.new_id FROM ews_graph_ids AS mapping
             WHERE item.account_id = $1 AND item.${column} = mapping.old_id AND mapping.new_id != mapping.old_id`,
            [accountId],
          );
        }
        await transaction.execute("DROP TABLE ews_graph_ids");
      }
      for (const operation of queued) {
        const params = JSON.parse(operation.params) as { draftId?: string; messageIds?: string[] };
        const referenced = [...(params.messageIds ?? []), ...(params.draftId ? [params.draftId] : [])];
        if (referenced.some((id) => !translated.has(id))) {
          await transaction.execute(
            "UPDATE pending_operations SET status = 'failed', error_message = $1 WHERE id = $2",
            ["This Exchange action could not be mapped to Microsoft Graph. Reapply it to the synced message.", operation.id],
          );
          continue;
        }
        if (params.messageIds) params.messageIds = params.messageIds.map((id) => translated.get(id)!);
        if (params.draftId) params.draftId = translated.get(params.draftId);
        await transaction.execute("UPDATE pending_operations SET resource_id = $1, params = $2 WHERE id = $3", [
          translated.get(operation.resource_id) ?? operation.resource_id, JSON.stringify(params), operation.id,
        ]);
      }
      await transaction.execute("DELETE FROM new_mail_notifications WHERE account_id = $1", [accountId]);
      await transaction.execute("INSERT INTO graph_reconnect_pages (account_id, page_json) VALUES ($1, $2)", [accountId, JSON.stringify(page)]);
    });
    return accountId;
  });
}
