import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { release, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { invokeAppleModel } from "../electron/appleModel.js";
import { loadSupermailCore } from "../electron/loadAddon.js";
import { buildMacAppleModel } from "./build-macos-apple-model.mjs";
import { generateSmartReplies, summarizeThread } from "@/services/ai/aiService";
import { suggestFilterWithPiAgent } from "@/services/ai/piEmailAgent";
import { getActiveProviderName } from "@/services/ai/providerManager";
import { getAppleModelStatus } from "@/services/ai/providers/appleProvider";
import { getDb } from "@/services/db/connection";
import { getMessagesForThread, type DbMessage } from "@/services/db/messages";
import { runMigrations } from "@/services/db/migrations";
import { getAffectedEmailsForFilter } from "@/services/filters/filterEngine";

const accountId = "afm-test";
const dispatchId = "orion-dispatch";

describe("Apple Foundation Models in SuiteMail", () => {
  let directory: string | undefined;
  let messages: DbMessage[];
  const modelToolCalls: string[] = [];

  beforeAll(async () => {
    assert.ok(process.platform === "darwin" && process.arch === "arm64" && Number.parseInt(release(), 10) >= 25,
      "This suite needs macOS 26 or later on Apple Silicon.");
    directory = await mkdtemp(join(tmpdir(), "suitemail-afm-"));
    const helper = join(directory, "suitemail-apple-model");
    await buildMacAppleModel(helper);

    const core = loadSupermailCore();
    core.initDatabase(join(directory, "mail.db"));
    // Wire the real Rust database and Swift model into the same bridge used by the renderer.
    window.supermail = {
      isElectron: true,
      supportsAppleIntelligence: true,
      invoke: async (command, args = {}) => {
        const result = await invokeAppleModel(helper, command, args);
        if (typeof args.responseFormat === "string" && args.responseFormat.startsWith("filter-")) modelToolCalls.push(result);
        return result;
      },
      db: {
        select: async (sql, values = []) => JSON.parse(core.dbSelect(sql, JSON.stringify(values))),
        execute: async (sql, values = []) => JSON.parse(core.dbExecute(sql, JSON.stringify(values))),
      },
    };
    const model = await getAppleModelStatus();
    assert.equal(model.available, true, model.message ?? "Apple Intelligence must be available.");
    await runMigrations();
    const db = await getDb();
    await db.execute("INSERT INTO accounts (id, email, provider) VALUES ($1, $2, 'sandbox')", [accountId, "test@example.com"]);
    for (const [id, subject, body] of [
      [dispatchId, "Orion Dispatch: Schedule change", "The design review has moved to Friday at 3 PM. Please confirm whether you can bring the Atlas slides."],
      ["personal", "Personal note about the team", "Let's catch up for lunch next week."],
    ] as const) {
      const date = Date.now();
      await db.execute(
        "INSERT INTO threads (id, account_id, subject, snippet, last_message_at, message_count, is_filtered) VALUES ($1, $2, $3, $4, $5, 1, 1)",
        [id, accountId, subject, body, date],
      );
      await db.execute(
        "INSERT INTO messages (id, account_id, thread_id, from_address, from_name, subject, snippet, body_text, body_cached, date) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9)",
        [`message-${id}`, accountId, id, "newsletters@orion.example", "Morgan", subject, body, body, date],
      );
    }
    assert.equal(await getActiveProviderName(), "apple");
    messages = await getMessagesForThread(accountId, dispatchId);
    assert.equal(messages.length, 1);
  });

  afterAll(async () => {
    delete window.supermail;
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it("summarizes an email using its real details", async () => {
    const summary = await summarizeThread(dispatchId, accountId, messages, true);
    assert.match(summary, /Friday/i);
    assert.match(summary, /Atlas slides/i);
  });

  it("generates distinct, relevant quick replies", async () => {
    const replies = await generateSmartReplies(dispatchId, accountId, messages);
    assert.equal(replies.length, 3);
    assert.ok(replies.every((reply) => reply.trim() && reply !== "Thanks for the update."));
    assert.equal(new Set(replies.map((reply) => reply.trim().toLowerCase())).size, 3);
    assert.match(replies.join("\n"), /Friday|Atlas|slides|design review/i);
  });

  it("uses the Pi harness to design and verify a new filter", async () => {
    const result = await suggestFilterWithPiAgent({
      prompt: "Archive Orion Dispatch newsletters from newsletters@orion.example. Leave personal notes from the same sender alone.",
      accountId,
      onProgress: (progress) => console.info(progress),
    }).catch((error) => {
      throw new Error(`Pi filter design failed. Model tool calls:\n${modelToolCalls.join("\n")}`, { cause: error });
    });
    assert.ok(result.toolCallsExecuted.some((call) => call.tool === "search_emails" && call.output.includes("Orion Dispatch")));
    assert.ok(result.toolCallsExecuted.some((call) => call.tool === "suggest_filter" && call.output.includes("Validation found")));
    assert.ok(result.toolCallsExecuted.some((call) => call.tool === "confirm_filter" && call.output.includes("Verified filter accepted")));
    assert.deepEqual(Object.entries(result.filter.actions).filter(([, value]) => Boolean(value)), [["archive", true]]);
    const matches = await getAffectedEmailsForFilter(accountId, result.filter.criteria, result.filter.actions, 10);
    assert.deepEqual(matches.map((match) => match.threadId), [dispatchId]);
  });
});
