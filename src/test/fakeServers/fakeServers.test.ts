// @vitest-environment node
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildBatchBody, parseBatchResponse } from "../../services/gmail/client";
import {
  buildMimeMessage,
  FakeEwsServer,
  FakeGmailServer,
  FakeGraphServer,
  FakeImapServer,
  FakeSmtpServer,
  parseXml,
  toBase64Url,
} from "./index";

// ============================================================================
// 1. FakeGmailServer
// ============================================================================
describe("FakeGmailServer", () => {
  const server = new FakeGmailServer({
    email: "alice@gmail.test",
    displayName: "Alice",
    validTokens: ["gmail-token-123"],
  });
  let baseUrl = "";
  const authHeaders = { Authorization: "Bearer gmail-token-123" };

  beforeAll(async () => {
    const addr = await server.start(0);
    baseUrl = addr.url;
  });

  afterAll(async () => {
    await server.stop();
  });

  it("enforces Bearer auth and serves profile & labels CRUD", async () => {
    const unauth = await fetch(`${baseUrl}/gmail/v1/users/me/profile`);
    expect(unauth.status).toBe(401);

    const profile = (await (
      await fetch(`${baseUrl}/gmail/v1/users/me/profile`, { headers: authHeaders })
    ).json()) as { emailAddress: string; historyId: string };
    expect(profile.emailAddress).toBe("alice@gmail.test");

    // Create custom label
    const created = (await (
      await fetch(`${baseUrl}/gmail/v1/users/me/labels`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Receipts" }),
      })
    ).json()) as { id: string; name: string; type: string };
    expect(created.name).toBe("Receipts");
    expect(created.type).toBe("user");

    // Cannot delete system label
    const badDel = await fetch(`${baseUrl}/gmail/v1/users/me/labels/INBOX`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(badDel.status).toBe(400);

    // Patch & delete custom label
    const patched = (await (
      await fetch(`${baseUrl}/gmail/v1/users/me/labels/${created.id}`, {
        method: "PATCH",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Tax Receipts" }),
      })
    ).json()) as { name: string };
    expect(patched.name).toBe("Tax Receipts");

    const delRes = await fetch(`${baseUrl}/gmail/v1/users/me/labels/${created.id}`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(delRes.status).toBe(204);
  });

  it("handles messages, attachments, search queries, threading, drafts, history, settings, and multipart batch", async () => {
    const startHistoryId = server.historyId;

    const m1 = server.deliver({
      from: "Bob <bob@example.com>",
      subject: "Q4 Invoice",
      textBody: "Please find the Q4 invoice attached.",
      htmlBody: "<p>Please find the <b>Q4 invoice</b> attached.</p>",
      attachments: [
        { filename: "invoice.pdf", contentType: "application/pdf", content: Buffer.from("%PDF-1.4 fake") },
      ],
    });
    const m2 = server.deliver({
      from: "Carol <carol@example.com>",
      subject: "Lunch?",
      textBody: "Tacos at noon?",
      labelIds: ["INBOX"],
    });

    // Search query filtering
    const searchRes = (await (
      await fetch(
        `${baseUrl}/gmail/v1/users/me/messages?q=${encodeURIComponent("from:bob has:attachment is:unread")}`,
        { headers: authHeaders },
      )
    ).json()) as { messages: Array<{ id: string }> };
    expect(searchRes.messages.map((m) => m.id)).toEqual([m1.id]);

    // Get full message + attachment bytes
    const fullMsg = (await (
      await fetch(`${baseUrl}/gmail/v1/users/me/messages/${m1.id}?format=full`, { headers: authHeaders })
    ).json()) as { payload: { parts: Array<{ filename: string; body: { attachmentId?: string } }> } };
    const attPart = fullMsg.payload.parts.find((p) => p.filename === "invoice.pdf");
    expect(attPart?.body.attachmentId).toBeTruthy();

    const attData = (await (
      await fetch(
        `${baseUrl}/gmail/v1/users/me/messages/${m1.id}/attachments/${attPart!.body.attachmentId}`,
        { headers: authHeaders },
      )
    ).json()) as { data: string; size: number };
    expect(Buffer.from(attData.data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")).toBe(
      "%PDF-1.4 fake",
    );

    // Send reply threaded via In-Reply-To
    const replyRaw = buildMimeMessage({
      from: "Alice <alice@gmail.test>",
      to: ["bob@example.com"],
      subject: "Re: Q4 Invoice",
      inReplyTo: m1.messageIdHeader,
      textBody: "Received, thanks!",
    });
    const sent = (await (
      await fetch(`${baseUrl}/gmail/v1/users/me/messages/send`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ raw: toBase64Url(replyRaw) }),
      })
    ).json()) as { id: string; threadId: string; labelIds: string[] };
    expect(sent.threadId).toBe(m1.threadId);
    expect(sent.labelIds).toContain("SENT");

    // Draft create -> update -> send
    const draftRaw = buildMimeMessage({
      from: "alice@gmail.test",
      to: ["carol@example.com"],
      subject: "Draft note",
      textBody: "v1",
    });
    const draft = (await (
      await fetch(`${baseUrl}/gmail/v1/users/me/drafts`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ message: { raw: toBase64Url(draftRaw) } }),
      })
    ).json()) as { id: string; message: { id: string } };
    expect(draft.id).toBeTruthy();

    const sentDraft = (await (
      await fetch(`${baseUrl}/gmail/v1/users/me/drafts/send`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ id: draft.id }),
      })
    ).json()) as { labelIds: string[] };
    expect(sentDraft.labelIds).toContain("SENT");

    // Multipart batch
    const batchRes = await fetch(`${baseUrl}/batch/gmail/v1`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "multipart/mixed; boundary=b1" },
      body: buildBatchBody("b1", [
        { id: "q1", path: `/threads/${m1.threadId}?format=metadata` },
        { id: "q2", path: `/messages/${m2.id}?format=minimal` },
        { id: "q3", path: "/messages/does-not-exist" },
      ]),
    });
    const parsedBatch = parseBatchResponse(batchRes.headers.get("content-type") ?? "", await batchRes.text());
    expect(parsedBatch.get("q1")?.status).toBe(200);
    expect(JSON.parse(parsedBatch.get("q1")!.body).messages).toHaveLength(2);
    expect(parsedBatch.get("q2")?.status).toBe(200);
    expect(parsedBatch.get("q3")?.status).toBe(404);

    // History sync
    const histRes = (await (
      await fetch(`${baseUrl}/gmail/v1/users/me/history?startHistoryId=${startHistoryId}`, {
        headers: authHeaders,
      })
    ).json()) as { history: Array<{ id: string }>; historyId: string };
    expect(histRes.history.length).toBeGreaterThanOrEqual(3);

    // Expired history -> 404
    server.expireHistoryBefore(server.historyId);
    const expired = await fetch(`${baseUrl}/gmail/v1/users/me/history?startHistoryId=${startHistoryId}`, {
      headers: authHeaders,
    });
    expect(expired.status).toBe(404);

    // SendAs settings
    const sendAs = (await (
      await fetch(`${baseUrl}/gmail/v1/users/me/settings/sendAs`, { headers: authHeaders })
    ).json()) as { sendAs: Array<{ sendAsEmail: string; isPrimary: boolean }> };
    expect(sendAs.sendAs[0]?.sendAsEmail).toBe("alice@gmail.test");
    expect(sendAs.sendAs[0]?.isPrimary).toBe(true);
  });
});

// ============================================================================
// 2. FakeImapServer
// ============================================================================
class SimpleImapClient {
  private socket: net.Socket;
  private buffer = "";
  private waiters: Array<() => void> = [];

  constructor(port: number, host = "127.0.0.1") {
    this.socket = net.createConnection({ port, host });
    this.socket.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      const current = this.waiters.splice(0);
      for (const w of current) w();
    });
  }

  async readUntil(predicate: (buf: string) => boolean, timeoutMs = 3000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate(this.buffer)) {
      if (Date.now() > deadline) {
        throw new Error(`IMAP timeout waiting for response. Buffer:\n${this.buffer}`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 50);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    const out = this.buffer;
    this.buffer = "";
    return out;
  }

  async command(tag: string, cmd: string): Promise<string> {
    this.socket.write(`${tag} ${cmd}\r\n`);
    return this.readUntil((buf) => new RegExp(`^${tag} (OK|NO|BAD)`, "m").test(buf));
  }

  writeRaw(data: string): void {
    this.socket.write(data);
  }

  close(): void {
    this.socket.destroy();
  }
}

describe("FakeImapServer", () => {
  const server = new FakeImapServer({
    users: {
      "alice@imap.test": { password: "secret", oauthToken: "imap-oauth-tok" },
    },
  });
  let port = 0;

  beforeAll(async () => {
    const addr = await server.start(0);
    port = addr.port;
  });

  afterAll(async () => {
    await server.stop();
  });

  it("supports LOGIN, XOAUTH2, LIST SPECIAL-USE, SELECT, FETCH, SEARCH, STORE, CONDSTORE, MOVE, APPEND, EXPUNGE, and IDLE", async () => {
    server.deliver("INBOX", {
      from: "Dave <dave@example.com>",
      subject: "Hello IMAP",
      textBody: "First IMAP body",
    });
    server.deliver("INBOX", {
      from: "Eve <eve@example.com>",
      subject: "Second message",
      textBody: "Second body",
      flags: ["\\Seen"],
    });

    const client = new SimpleImapClient(port);
    try {
      const greeting = await client.readUntil((b) => b.includes("\r\n"));
      expect(greeting).toContain("* OK [CAPABILITY");
      expect(greeting).toContain("UIDPLUS");
      expect(greeting).toContain("MOVE");
      expect(greeting).toContain("IDLE");

      // Failed login
      const badLogin = await client.command("A01", 'LOGIN "alice@imap.test" "wrong"');
      expect(badLogin).toContain("A01 NO");

      // Valid login
      const okLogin = await client.command("A02", 'LOGIN "alice@imap.test" "secret"');
      expect(okLogin).toContain("A02 OK");

      // LIST with SPECIAL-USE
      const list = await client.command("A03", 'LIST "" "*"');
      expect(list).toContain("\\Sent");
      expect(list).toContain("\\Trash");
      expect(list).toContain('"INBOX"');

      // SELECT INBOX
      const sel = await client.command("A04", "SELECT INBOX (CONDSTORE)");
      expect(sel).toContain("* 2 EXISTS");
      expect(sel).toContain("UIDVALIDITY");
      expect(sel).toContain("HIGHESTMODSEQ");
      expect(sel).toContain("A04 OK [READ-WRITE]");

      // UID SEARCH UNSEEN
      const search = await client.command("A05", "UID SEARCH UNSEEN");
      expect(search).toContain("* SEARCH 1\r\n");

      // UID FETCH BODY.PEEK[HEADER.FIELDS (SUBJECT FROM)] does NOT mark \Seen
      const peek = await client.command("A06", "UID FETCH 1 (FLAGS ENVELOPE BODY.PEEK[HEADER.FIELDS (Subject From)])");
      expect(peek).toContain("Subject: Hello IMAP");
      expect(server.mailboxes.get("INBOX")!.messages[0]!.flags.has("\\Seen")).toBe(false);

      // UID FETCH BODY[] DOES mark \Seen
      const fullFetch = await client.command("A07", "UID FETCH 1 (UID BODY[])");
      expect(fullFetch).toContain("First IMAP body");
      expect(server.mailboxes.get("INBOX")!.messages[0]!.flags.has("\\Seen")).toBe(true);

      // UID STORE +FLAGS (\Flagged)
      const store = await client.command("A08", "UID STORE 1 +FLAGS (\\Flagged)");
      expect(store).toContain("\\Flagged");

      // Conditional STORE failure with stale UNCHANGEDSINCE
      const condFail = await client.command("A09", "UID STORE 1 (UNCHANGEDSINCE 1) +FLAGS (\\Answered)");
      expect(condFail).toContain("[MODIFIED 1]");

      // APPEND with synchronizing literal
      const rawAppend = buildMimeMessage({
        from: "alice@imap.test",
        to: ["dave@example.com"],
        subject: "Appended Draft",
        textBody: "Draft body",
      });
      client.writeRaw(`A10 APPEND Drafts (\\Draft) {${rawAppend.length}}\r\n`);
      const cont = await client.readUntil((b) => b.includes("+ "));
      expect(cont).toContain("+ Ready");
      client.writeRaw(rawAppend.toString("utf8") + "\r\n");
      const appendDone = await client.readUntil((b) => b.includes("A10 OK"));
      expect(appendDone).toContain("APPENDUID");

      // UID MOVE 2 Archive
      const moved = await client.command("A11", "UID MOVE 2 Archive");
      expect(moved).toContain("COPYUID");
      expect(moved).toContain("* 2 EXPUNGE");
      expect(server.mailboxes.get("Archive")!.messages).toHaveLength(1);

      // IDLE real-time notification
      client.writeRaw("A12 IDLE\r\n");
      const idling = await client.readUntil((b) => b.includes("+ idling"));
      expect(idling).toContain("+ idling");

      server.deliver("INBOX", { subject: "Live push!", textBody: "Real-time IDLE delivery" });
      const push = await client.readUntil((b) => b.includes("EXISTS"));
      expect(push).toContain("* 2 EXISTS");

      client.writeRaw("DONE\r\n");
      const idleDone = await client.readUntil((b) => b.includes("A12 OK"));
      expect(idleDone).toContain("A12 OK");

      const logout = await client.command("A13", "LOGOUT");
      expect(logout).toContain("* BYE");
    } finally {
      client.close();
    }

    // Verify AUTHENTICATE XOAUTH2
    const oauthClient = new SimpleImapClient(port);
    try {
      await oauthClient.readUntil((b) => b.includes("\r\n"));
      const xoauth = Buffer.from("user=alice@imap.test\x01auth=Bearer imap-oauth-tok\x01\x01", "utf8").toString("base64");
      const authRes = await oauthClient.command("B01", `AUTHENTICATE XOAUTH2 ${xoauth}`);
      expect(authRes).toContain("B01 OK");
    } finally {
      oauthClient.close();
    }
  });
});

// ============================================================================
// 3. FakeEwsServer
// ============================================================================
describe("FakeEwsServer", () => {
  const server = new FakeEwsServer({
    email: "alice@exchange.test",
    displayName: "Alice Exchange",
    validTokens: ["ews-tok-1"],
  });
  let ewsUrl = "";

  beforeAll(async () => {
    const addr = await server.start(0);
    ewsUrl = addr.url;
  });

  afterAll(async () => {
    await server.stop();
  });

  async function ewsPost(bodyXml: string, token = "ews-tok-1"): Promise<{ status: number; text: string }> {
    const envelope =
      `<?xml version="1.0" encoding="utf-8"?>` +
      `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types">` +
      `<soap:Body>${bodyXml}</soap:Body></soap:Envelope>`;
    const res = await fetch(ewsUrl, {
      method: "POST",
      headers: {
        "Content-Type": "text/xml; charset=utf-8",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: envelope,
    });
    return { status: res.status, text: await res.text() };
  }

  it("handles SOAP auth, folders, SyncFolderItems, GetItem, GetAttachment, UpdateItem, MoveItem, CreateItem, and CalendarItem", async () => {
    const unauth = await ewsPost(`<m:GetFolder/>`, "");
    expect(unauth.status).toBe(401);

    // GetFolder inbox
    const inboxRes = await ewsPost(
      `<m:GetFolder><m:FolderShape><t:BaseShape>Default</t:BaseShape></m:FolderShape><m:FolderIds><t:DistinguishedFolderId Id="inbox"/></m:FolderIds></m:GetFolder>`,
    );
    expect(inboxRes.status).toBe(200);
    expect(inboxRes.text).toContain("<t:DisplayName>Inbox</t:DisplayName>");

    // Deliver item with attachment
    const item = server.deliver("inbox", {
      from: "Boss <boss@exchange.test>",
      subject: "Board Deck",
      htmlBody: "<p>See attached deck.</p>",
      attachments: [{ filename: "deck.pptx", contentType: "application/vnd.ms-powerpoint", content: Buffer.from("PPTX-DATA") }],
    });

    // SyncFolderItems initial
    const sync1 = await ewsPost(
      `<m:SyncFolderItems><m:ItemShape><t:BaseShape>IdOnly</t:BaseShape></m:ItemShape><m:SyncFolderId><t:DistinguishedFolderId Id="inbox"/></m:SyncFolderId><m:MaxChangesReturned>512</m:MaxChangesReturned></m:SyncFolderItems>`,
    );
    expect(sync1.text).toContain(item.id);
    const syncStateMatch = sync1.text.match(/<m:SyncState>([^<]+)<\/m:SyncState>/);
    expect(syncStateMatch?.[1]).toBeTruthy();
    const syncState1 = syncStateMatch![1]!;

    // GetItem with MimeContent
    const getItem = await ewsPost(
      `<m:GetItem><m:ItemShape><t:BaseShape>AllProperties</t:BaseShape><t:IncludeMimeContent>true</t:IncludeMimeContent></m:ItemShape><m:ItemIds><t:ItemId Id="${item.id}"/></m:ItemIds></m:GetItem>`,
    );
    expect(getItem.text).toContain("<t:Subject>Board Deck</t:Subject>");
    expect(getItem.text).toContain("<t:MimeContent");
    const attId = item.attachments[0]!.id;

    // GetAttachment
    const getAtt = await ewsPost(
      `<m:GetAttachment><m:AttachmentIds><t:AttachmentId Id="${attId}"/></m:AttachmentIds></m:GetAttachment>`,
    );
    expect(getAtt.text).toContain(Buffer.from("PPTX-DATA").toString("base64"));

    // UpdateItem: mark read + set Focused Inbox extended property 0x1213
    const upd = await ewsPost(
      `<m:UpdateItem ConflictResolution="AlwaysOverwrite" MessageDisposition="SaveOnly"><m:ItemChanges><t:ItemChange><t:ItemId Id="${item.id}"/><t:Updates>` +
        `<t:SetItemField><t:FieldURI FieldURI="message:IsRead"/><t:Message><t:IsRead>true</t:IsRead></t:Message></t:SetItemField>` +
        `<t:SetItemField><t:ExtendedFieldURI PropertyTag="0x1213" PropertyType="Integer"/><t:Message><t:ExtendedProperty><t:ExtendedFieldURI PropertyTag="0x1213" PropertyType="Integer"/><t:Value>1</t:Value></t:ExtendedProperty></t:Message></t:SetItemField>` +
        `</t:Updates></t:ItemChange></m:ItemChanges></m:UpdateItem>`,
    );
    expect(upd.text).toContain("<t:IsRead>true</t:IsRead>");
    expect(upd.text).toContain('PropertyTag="0x1213"');

    // MoveItem to archive
    const moveRes = await ewsPost(
      `<m:MoveItem><m:ToFolderId><t:DistinguishedFolderId Id="archive"/></m:ToFolderId><m:ItemIds><t:ItemId Id="${item.id}"/></m:ItemIds></m:MoveItem>`,
    );
    expect(moveRes.text).toContain('ResponseClass="Success"');
    const moveDoc = parseXml(moveRes.text);
    expect(moveDoc.name).toBe("Envelope");

    // Incremental SyncFolderItems on inbox sees Delete for moved item
    const sync2 = await ewsPost(
      `<m:SyncFolderItems><m:ItemShape><t:BaseShape>IdOnly</t:BaseShape></m:ItemShape><m:SyncFolderId><t:DistinguishedFolderId Id="inbox"/></m:SyncFolderId><m:SyncState>${syncState1}</m:SyncState><m:MaxChangesReturned>512</m:MaxChangesReturned></m:SyncFolderItems>`,
    );
    expect(sync2.text).toContain(`<t:Delete><t:ItemId Id="${item.id}"`);

    // CreateItem CalendarItem + FindItem CalendarView
    const calCreate = await ewsPost(
      `<m:CreateItem SendMeetingInvitations="SendToNone"><m:Items><t:CalendarItem><t:Subject>Design Review</t:Subject><t:Start>2026-12-15T15:00:00Z</t:Start><t:End>2026-12-15T16:00:00Z</t:End><t:Location>Room 4B</t:Location></t:CalendarItem></m:Items></m:CreateItem>`,
    );
    expect(calCreate.text).toContain("<t:Subject>Design Review</t:Subject>");

    const calFind = await ewsPost(
      `<m:FindItem Traversal="Shallow"><m:ItemShape><t:BaseShape>Default</t:BaseShape></m:ItemShape><m:CalendarView StartDate="2026-12-15T00:00:00Z" EndDate="2026-12-16T00:00:00Z"/><m:ParentFolderIds><t:DistinguishedFolderId Id="calendar"/></m:ParentFolderIds></m:FindItem>`,
    );
    expect(calFind.text).toContain("Design Review");
    expect(calFind.text).toContain("Room 4B");
  });
});

// ============================================================================
// 4. FakeGraphServer
// ============================================================================
describe("FakeGraphServer", () => {
  const server = new FakeGraphServer({
    email: "alice@contoso.test",
    displayName: "Alice Contoso",
    validTokens: ["graph-tok-1"],
  });
  let baseUrl = "";
  const authHeaders = { Authorization: "Bearer graph-tok-1" };

  beforeAll(async () => {
    const addr = await server.start(0);
    baseUrl = addr.url;
  });

  afterAll(async () => {
    await server.stop();
  });

  it("handles auth, folders, OData queries, delta sync with 410 expiry, MIME $value, move, sendMail, attachments, and $batch", async () => {
    const unauth = await fetch(`${baseUrl}/v1.0/me`);
    expect(unauth.status).toBe(401);

    const me = (await (await fetch(`${baseUrl}/v1.0/me`, { headers: authHeaders })).json()) as { mail: string };
    expect(me.mail).toBe("alice@contoso.test");

    const m1 = server.deliver("inbox", {
      from: "Partner <partner@contoso.test>",
      subject: "Contract Renewal",
      htmlBody: "<p>Let us renew the contract.</p>",
      attachments: [{ filename: "contract.txt", contentType: "text/plain", content: Buffer.from("AGREED") }],
    });
    const m2 = server.deliver("inbox", {
      from: "Newsletter <news@contoso.test>",
      subject: "Weekly Digest",
      textBody: "News items",
      isRead: true,
    });

    // OData $filter + $select + Prefer text body
    const filtered = (await (
      await fetch(
        `${baseUrl}/v1.0/me/mailFolders/inbox/messages?$filter=${encodeURIComponent("isRead eq false")}&$select=subject,body&$count=true`,
        { headers: { ...authHeaders, Prefer: 'outlook.body-content-type="text"' } },
      )
    ).json()) as { "@odata.count": number; value: Array<{ id: string; subject: string; body: { contentType: string; content: string } }> };
    expect(filtered["@odata.count"]).toBe(1);
    expect(filtered.value[0]?.id).toBe(m1.id);
    expect(filtered.value[0]?.body.contentType).toBe("text");
    expect(filtered.value[0]?.body.content).toContain("renew the contract");

    // Raw MIME $value
    const rawRes = await fetch(`${baseUrl}/v1.0/me/messages/${m1.id}/$value`, { headers: authHeaders });
    expect(rawRes.status).toBe(200);
    expect(await rawRes.text()).toContain("Subject: Contract Renewal");

    // Initial delta sync with page size 1 -> nextLink -> deltaLink
    const delta1 = (await (
      await fetch(`${baseUrl}/v1.0/me/mailFolders/inbox/messages/delta?$top=1`, { headers: authHeaders })
    ).json()) as { value: Array<{ id: string }>; "@odata.nextLink"?: string };
    expect(delta1.value).toHaveLength(1);
    expect(delta1["@odata.nextLink"]).toBeTruthy();

    const delta2 = (await (
      await fetch(delta1["@odata.nextLink"]!, { headers: authHeaders })
    ).json()) as { value: Array<{ id: string }>; "@odata.deltaLink"?: string };
    expect(delta2.value).toHaveLength(1);
    expect(delta2["@odata.deltaLink"]).toBeTruthy();

    // Move m2 to archive -> incremental delta reports @removed
    const moved = (await (
      await fetch(`${baseUrl}/v1.0/me/messages/${m2.id}/move`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ destinationId: "archive" }),
      })
    ).json()) as { id: string; parentFolderId: string };
    expect(moved.id).not.toBe(m2.id);
    expect(moved.parentFolderId).toBe(server.resolveFolder("archive")!.id);

    const delta3 = (await (
      await fetch(delta2["@odata.deltaLink"]!, { headers: authHeaders })
    ).json()) as { value: Array<{ id: string; "@removed"?: { reason: string } }> };
    expect(delta3.value.some((v) => v.id === m2.id && v["@removed"]?.reason === "deleted")).toBe(true);

    // Expire delta -> 410 SyncStateNotFound
    server.expireDelta("inbox");
    const expiredDelta = await fetch(delta2["@odata.deltaLink"]!, { headers: authHeaders });
    expect(expiredDelta.status).toBe(410);
    expect(await expiredDelta.text()).toContain("SyncStateNotFound");

    // sendMail
    const sendRes = await fetch(`${baseUrl}/v1.0/me/sendMail`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        message: {
          subject: "Hello from Graph",
          body: { contentType: "Text", content: "Sent via fake Graph" },
          toRecipients: [{ emailAddress: { address: "bob@contoso.test" } }],
        },
        saveToSentItems: true,
      }),
    });
    expect(sendRes.status).toBe(202);
    expect(server.sentMessages).toHaveLength(1);

    // JSON $batch
    const batchRes = (await (
      await fetch(`${baseUrl}/v1.0/$batch`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          requests: [
            { id: "1", method: "GET", url: "/me/mailFolders/inbox" },
            { id: "2", method: "GET", url: `/me/messages/${m1.id}/attachments` },
          ],
        }),
      })
    ).json()) as { responses: Array<{ id: string; status: number; body: Record<string, unknown> }> };
    expect(batchRes.responses).toHaveLength(2);
    expect(batchRes.responses[0]?.status).toBe(200);
    expect(batchRes.responses[1]?.status).toBe(200);
    expect((batchRes.responses[1]?.body.value as Array<{ name: string }>)[0]?.name).toBe("contract.txt");
  });
});

// ============================================================================
// 5. Multi-mailbox isolation, Proton profile, and FakeSmtpServer
// ============================================================================
describe("Multi-mailbox isolation, Proton profile, and FakeSmtpServer", () => {
  it("isolates two mailboxes per server across Gmail, IMAP (Proton), EWS, Graph, and accepts SMTP", async () => {
    const gmail = new FakeGmailServer({
      email: "a@g.test",
      validTokens: ["t1", "t2"],
      mailboxes: [
        { email: "a@g.test", token: "t1" },
        { email: "b@g.test", token: "t2" },
      ],
    });
    gmail.deliverTo("a@g.test", { subject: "Only for A" });
    gmail.deliverTo("b@g.test", { subject: "Only for B" });
    const gAddr = await gmail.start(0);
    try {
      const aList = (await (await fetch(`${gAddr.url}/gmail/v1/users/me/messages`, { headers: { Authorization: "Bearer t1" } })).json()) as { resultSizeEstimate: number };
      const bList = (await (await fetch(`${gAddr.url}/gmail/v1/users/me/messages`, { headers: { Authorization: "Bearer t2" } })).json()) as { resultSizeEstimate: number };
      expect(aList.resultSizeEstimate).toBe(1);
      expect(bList.resultSizeEstimate).toBe(1);
    } finally {
      await gmail.stop();
    }

    const proton = new FakeImapServer({
      profile: "proton",
      users: { "a@p.test": { password: "p1" }, "b@p.test": { password: "p2" } },
    });
    proton.deliverTo("a@p.test", "INBOX", { subject: "Proton A" });
    expect(proton.getUserMailboxes("a@p.test").get("INBOX")!.messages).toHaveLength(1);
    expect(proton.getUserMailboxes("a@p.test").get("All Mail")!.messages).toHaveLength(1);
    expect(proton.getUserMailboxes("b@p.test").get("INBOX")!.messages).toHaveLength(0);
    const oldVal = proton.getUserMailboxes("a@p.test").get("INBOX")!.uidValidity;
    expect(proton.bumpUidValidity("a@p.test", "INBOX")).toBeGreaterThan(oldVal);

    const smtp = new FakeSmtpServer({ users: { "a@p.test": "p1" } });
    const sAddr = await smtp.start(0);
    try {
      await new Promise<void>((resolve, reject) => {
        const sock = net.createConnection({ host: sAddr.host, port: sAddr.port });
        let step = 0;
        const b64 = Buffer.from("\x00a@p.test\x00p1", "utf8").toString("base64");
        sock.on("data", (d: Buffer) => {
          const t = d.toString("utf8");
          if (step === 0 && t.startsWith("220")) { step = 1; sock.write("EHLO test\r\n"); }
          else if (step === 1 && t.includes("250 ")) { step = 2; sock.write(`AUTH PLAIN ${b64}\r\n`); }
          else if (step === 2 && t.startsWith("235")) { step = 3; sock.write("MAIL FROM:<a@p.test>\r\n"); }
          else if (step === 3 && t.startsWith("250")) { step = 4; sock.write("RCPT TO:<b@p.test>\r\n"); }
          else if (step === 4 && t.startsWith("250")) { step = 5; sock.write("DATA\r\n"); }
          else if (step === 5 && t.startsWith("354")) { step = 6; sock.write("Subject: SMTP Hi\r\n\r\nHello!\r\n.\r\n"); }
          else if (step === 6 && t.startsWith("250")) { step = 7; sock.write("QUIT\r\n"); sock.end(); resolve(); }
        });
        sock.on("error", reject);
      });
      expect(smtp.receivedMessages).toHaveLength(1);
      expect(smtp.receivedMessages[0]?.parsed.subject).toBe("SMTP Hi");
    } finally {
      await smtp.stop();
    }
  });
});
