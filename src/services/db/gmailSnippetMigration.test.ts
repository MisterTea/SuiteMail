import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { MIGRATIONS, runMigrations, splitStatements } from "./migrations";

let sqlite: DatabaseSync;
vi.mock("./connection", () => ({
  getDb: async () => ({
    execute: async (sql: string, params: unknown[] = []) =>
      sqlite.prepare(sql.replace(/\$\d+/g, "?")).run(...params),
    select: async (sql: string, params: unknown[] = []) =>
      sqlite.prepare(sql.replace(/\$\d+/g, "?")).all(...params),
  }),
}));

it("repairs stored Gmail previews and search indexes once across an upgrade", async () => {
  sqlite = new DatabaseSync(":memory:");
  try {
    for (const migration of MIGRATIONS.filter(({ version }) => version < 42)) {
      for (const statement of splitStatements(migration.sql)) sqlite.exec(statement);
      sqlite.prepare("INSERT INTO _migrations (version) VALUES (?)").run(migration.version);
    }
    sqlite.exec(`
      INSERT INTO accounts (id, email, provider) VALUES
        ('google', 'gmail@example.com', 'gmail_api'), ('imap', 'imap@example.com', 'imap');
      INSERT INTO threads (account_id, id, last_message_at, snippet) VALUES
        ('google', 't', 1, 'I&#39;ll visit. Literal: &amp;#39;'), ('imap', 't', 1, '&#39;');
      INSERT INTO messages (account_id, thread_id, id, date, snippet, body_text) VALUES
        ('google', 't', 'm', 1, 'I&#39;ll visit. Literal: &amp;#39;', 'Literal body: &#39;'),
        ('imap', 't', 'm', 1, '&#39;', NULL);
      INSERT INTO email_embeddings (account_id, message_id, embedding_json, text_chunk, created_at) VALUES
        ('google', 'm', '[]', 'I&#39;ll visit.', 1), ('imap', 'm', '[]', '&#39;', 1);
    `);

    await runMigrations();
    await runMigrations();

    const decoded = "I'll visit. Literal: &#39;";
    expect(sqlite.prepare("SELECT snippet FROM threads ORDER BY account_id").all()).toEqual([
      { snippet: decoded }, { snippet: "&#39;" },
    ]);
    expect(sqlite.prepare("SELECT snippet, body_text FROM messages ORDER BY account_id").all()).toEqual([
      { snippet: decoded, body_text: "Literal body: &#39;" }, { snippet: "&#39;", body_text: null },
    ]);
    const search = sqlite.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?");
    expect(search.all(`snippet:"I'll visit"`)).toHaveLength(1);
    expect(search.all('snippet:"I&#39;ll visit"')).toHaveLength(0);
    expect(sqlite.prepare("SELECT account_id FROM email_embeddings").all()).toEqual([{ account_id: "imap" }]);
  } finally {
    sqlite.close();
  }
});
