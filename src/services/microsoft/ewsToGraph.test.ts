import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reconnectEwsToGraph } from "./ewsToGraph";
import { msgraphGetProfile } from "./graphCommands";

let database: DatabaseSync;
const bound = (values: SQLInputValue[]) => Object.fromEntries(values.map((value, index) => [`$${index + 1}`, value]));
const db = {
  select: async (sql: string, values: SQLInputValue[] = []) => database.prepare(sql).all(bound(values)),
  execute: async (sql: string, values: SQLInputValue[] = []) => ({ rowsAffected: database.prepare(sql).run(bound(values)).changes }),
};
vi.mock("../db/connection", () => ({
  getDb: async () => db,
  withTransaction: async (work: (connection: typeof db) => Promise<void>) => {
    database.exec("BEGIN");
    try { await work(db); database.exec("COMMIT"); }
    catch (error) { database.exec("ROLLBACK"); throw error; }
  },
}));
vi.mock("../db/accounts", () => ({ getAccount: async () => ({ provider: "ews", email: "mailbox@example.test" }) }));
vi.mock("../db/settings", () => ({ getSetting: async () => "365" }));
vi.mock("../gmail/syncManager", () => ({ withAccountSyncPaused: (_id: string, work: () => Promise<unknown>) => work() }));
vi.mock("@/utils/crypto", () => ({ encryptValue: async (value: string) => `encrypted:${value}` }));
vi.mock("@/platform", () => ({ platformInvoke: async () => [{ sourceId: "ews-message", targetId: "graph-message" }] }));
vi.mock("./graphCommands", () => ({
  msgraphGetProfile: vi.fn(),
  msgraphSyncPage: async () => ({ deltaLink: "graph-checkpoint", messages: [], removedIds: [] }),
}));

const credentials = {
  id: "generated", email: "mailbox@example.test", displayName: null, accessToken: "access", refreshToken: "refresh",
  tokenExpiresAt: 1000, oauthClientId: "client", oauthClientSecret: null, oauthTenant: "organizations", oauthRedirectUri: "",
};

beforeEach(() => {
  vi.mocked(msgraphGetProfile).mockResolvedValue({ email: credentials.email });
  database = new DatabaseSync(":memory:");
  database.exec(`
    CREATE TABLE accounts (id TEXT PRIMARY KEY, email TEXT, display_name TEXT, provider TEXT, auth_method TEXT,
      oauth_provider TEXT, access_token TEXT, refresh_token TEXT, token_expires_at INTEGER, oauth_client_id TEXT,
      oauth_client_secret TEXT, oauth_tenant TEXT, oauth_redirect_uri TEXT, history_id TEXT, last_sync_at INTEGER,
      updated_at INTEGER);
    CREATE TABLE messages (id TEXT, account_id TEXT, thread_id TEXT, PRIMARY KEY (account_id, id));
    CREATE TABLE attachments (id TEXT, account_id TEXT, message_id TEXT,
      FOREIGN KEY (account_id, message_id) REFERENCES messages(account_id, id));
    CREATE TABLE local_drafts (account_id TEXT, remote_draft_id TEXT, reply_to_message_id TEXT, body_html TEXT);
    CREATE TABLE pending_operations (id TEXT PRIMARY KEY, account_id TEXT, resource_id TEXT, params TEXT, status TEXT, error_message TEXT);
    CREATE TABLE new_mail_notifications (account_id TEXT);
    CREATE TABLE background_mail_alerts (account_id TEXT, message_id TEXT);
    CREATE TABLE graph_reconnect_pages (account_id TEXT PRIMARY KEY, page_json TEXT);
    INSERT INTO accounts (id, email, provider, history_id) VALUES ('local', 'mailbox@example.test', 'ews', 'ews-checkpoint');
    INSERT INTO messages VALUES ('ews-message', 'local', 'local-thread');
    INSERT INTO attachments VALUES ('cached-document', 'local', 'ews-message');
    INSERT INTO local_drafts VALUES ('local', 'ews-message', 'ews-message', 'unsent text');
    INSERT INTO pending_operations VALUES ('operation', 'local', 'local-thread', '{"messageIds":["ews-message"]}', 'pending', NULL);
  `);
});
afterEach(() => database.close());

describe("EWS reconnect", () => {
  it("stages the Graph checkpoint and keeps mail and queued work attached to the existing account", async () => {
    await expect(reconnectEwsToGraph("local", credentials, () => false)).resolves.toBe("local");
    expect(database.prepare("SELECT provider, history_id FROM accounts").get()).toEqual({ provider: "msgraph", history_id: null });
    expect(database.prepare("SELECT id, thread_id FROM messages").get()).toEqual({ id: "graph-message", thread_id: "local-thread" });
    expect(database.prepare("SELECT message_id FROM attachments").get()).toEqual({ message_id: "graph-message" });
    expect(database.prepare("SELECT remote_draft_id, body_html FROM local_drafts").get()).toEqual({ remote_draft_id: "graph-message", body_html: "unsent text" });
    expect(database.prepare("SELECT status, params FROM pending_operations").get()).toEqual({ status: "pending", params: '{"messageIds":["graph-message"]}' });
    expect(database.prepare("SELECT json_extract(page_json, '$.deltaLink') AS link FROM graph_reconnect_pages").get()).toEqual({ link: "graph-checkpoint" });
  });

  it("leaves the EWS account and cursor intact if the Graph mailbox differs", async () => {
    vi.mocked(msgraphGetProfile).mockResolvedValue({ email: "different@example.test" });
    await expect(reconnectEwsToGraph("local", credentials, () => false)).rejects.toThrow("same Microsoft mailbox");
    expect(database.prepare("SELECT provider, history_id FROM accounts").get()).toEqual({ provider: "ews", history_id: "ews-checkpoint" });
  });
});
