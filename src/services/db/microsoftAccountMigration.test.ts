import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MIGRATIONS, runMigrations, splitStatements } from "./migrations";

let sqlite: DatabaseSync;
vi.mock("./connection", () => ({
  getDb: async () => ({
    execute: async (sql: string, params: any[] = []) => sqlite.prepare(sql.replace(/\$\d+/g, "?")).run(...params),
    select: async (sql: string, params: any[] = []) => sqlite.prepare(sql.replace(/\$\d+/g, "?")).all(...params),
  }),
}));
afterEach(() => sqlite?.close());

describe("Microsoft account schema upgrade", () => {
  for (const existingTenant of [false, true]) {
    it(`upgrades existing accounts when tenant column already exists: ${existingTenant}`, async () => {
      sqlite = new DatabaseSync(":memory:");
      for (const migration of MIGRATIONS.filter((m) => m.version < 32)) {
        for (const sql of splitStatements(migration.sql)) sqlite.exec(sql);
        sqlite.prepare("INSERT OR IGNORE INTO _migrations (version) VALUES (?)").run(migration.version);
      }
      sqlite.exec("INSERT INTO accounts (id, email) VALUES ('existing', 'existing@example.com')");
      if (existingTenant) sqlite.exec("ALTER TABLE accounts ADD COLUMN oauth_tenant TEXT");
      await runMigrations();
      await runMigrations();
      sqlite.exec(`INSERT INTO accounts (id, email, provider, oauth_tenant, oauth_redirect_uri)
        VALUES ('ews', 'ews@example.com', 'ews', 'example.com', 'https://login.microsoftonline.com/common/oauth2/nativeclient')`);
      expect(sqlite.prepare("SELECT oauth_tenant FROM accounts WHERE id = 'ews'").get()?.oauth_tenant).toBe("example.com");
      expect(sqlite.prepare("SELECT email FROM accounts WHERE id = 'existing'").get()?.email).toBe("existing@example.com");
    });
  }
});

it("copies existing built-in folders and shared templates, and seeds fresh folders for new mailboxes", async () => {
  sqlite = new DatabaseSync(":memory:");
  for (const migration of MIGRATIONS.filter((m) => m.version < 40)) {
    for (const sql of splitStatements(migration.sql)) sqlite.exec(sql);
    sqlite.prepare("INSERT OR IGNORE INTO _migrations (version) VALUES (?)").run(migration.version);
  }
  sqlite.exec(`
    INSERT INTO accounts (id, email) VALUES ('work', 'work@example.com'), ('personal', 'personal@example.com');
    UPDATE smart_folders SET name = 'Unread first' WHERE id = 'sf-unread';
    INSERT INTO templates (id, name, body_html) VALUES ('old', 'Shared reply', '<p>Thanks</p>');
  `);
  await runMigrations();
  await runMigrations();

  sqlite.exec(`
    UPDATE smart_folders SET name = 'Work unread' WHERE id = 'work:sf-unread';
    INSERT INTO accounts (id, email, provider) VALUES ('new', 'new@example.com', 'imap'), ('calendar', 'calendar@example.com', 'caldav');
  `);
  expect(sqlite.prepare("SELECT id, name FROM smart_folders WHERE id LIKE '%sf-unread' ORDER BY id").all()).toEqual([
    { id: "new:sf-unread", name: "Unread" },
    { id: "personal:sf-unread", name: "Unread first" },
    { id: "work:sf-unread", name: "Work unread" },
  ]);
  expect(sqlite.prepare("SELECT count(*) AS count FROM smart_folders WHERE account_id = 'new'").get()?.count).toBe(3);
  expect(sqlite.prepare("SELECT account_id FROM templates WHERE account_id IS NOT NULL ORDER BY account_id").all()).toEqual([
    { account_id: "personal" }, { account_id: "work" },
  ]);
});
