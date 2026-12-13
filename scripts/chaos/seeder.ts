/**
 * Deterministic synthetic content seeder for all 10 mailboxes
 * (2x Gmail, 2x IMAP, 2x Proton, 2x EWS, 2x Microsoft Graph).
 */
import type {
  FakeEwsServer,
  FakeGmailServer,
  FakeGraphServer,
  FakeImapServer,
} from "../../src/test/fakeServers/index";
import type { MailboxSpec } from "./config";

function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

const SENDERS = [
  { name: "Sarah Chen", address: "sarah@acme.test" },
  { name: "Marcus Vance", address: "marcus@acme.test" },
  { name: "Priya Nair", address: "priya@partner.test" },
  { name: "DevOps Alerts", address: "alerts@infra.test" },
  { name: "Finance Team", address: "billing@vendor.test" },
  { name: "Weekly Digest", address: "digest@newsletter.test" },
];

const TOPICS = [
  "Q4 Architecture Review",
  "Release 2.4 Checklist",
  "Invoice #4082 Attached",
  "Customer Escalation: Sync Latency",
  "Offsite Travel Itinerary",
  "Security Audit Follow-up",
  "Design System Tokens",
  "Weekly Engineering Standup",
];

export interface SeedServersInput {
  seed: number;
  gmail: FakeGmailServer;
  imap: FakeImapServer;
  proton: FakeImapServer;
  ews: FakeEwsServer;
  graph: FakeGraphServer;
  mailboxes: MailboxSpec[];
}

export function seedAllMailboxes(input: SeedServersInput): void {
  const rand = createPrng(input.seed);
  const now = Date.now();

  for (const mb of input.mailboxes) {
    let delivered = 0;
    const threadCount = 6;

    for (let t = 0; t < threadCount; t++) {
      const sender = SENDERS[(t + Math.floor(rand() * SENDERS.length)) % SENDERS.length]!;
      const topic = `${TOPICS[t % TOPICS.length]!} [${mb.accountId}]`;
      const msgCount = t < 2 ? 3 : 2;
      const baseAgeHours = 2 + Math.floor(rand() * 240);
      const isUnread = t % 2 === 0;
      const hasAtt = t === 0 || t === 2;
      const rootMsgId = `<root-${mb.accountId}-${t}@seed.test>`;
      let gmailThreadId: string | undefined;

      for (let m = 0; m < msgCount; m++) {
        const date = new Date(now - (baseAgeHours - m) * 3_600_000);
        const isFollowUp = m > 0;
        const msgId = m === 0 ? rootMsgId : `<msg-${mb.accountId}-${t}-${m}@seed.test>`;
        const subject = isFollowUp ? `Re: ${topic}` : topic;
        const textBody = `Synthetic message ${m + 1}/${msgCount} for ${mb.email} on topic "${topic}". Seed=${input.seed}.`;
        const htmlBody = `<p>Synthetic message <strong>${m + 1}/${msgCount}</strong> for <code>${mb.email}</code> on topic "${topic}".</p>`;
        const attachments =
          hasAtt && m === 0
            ? [
                {
                  filename: `report-${t}.txt`,
                  contentType: "text/plain",
                  content: Buffer.from(`Synthetic attachment content for ${mb.email} thread ${t}`),
                },
              ]
            : [];

        const common = {
          from: isFollowUp && m === 1 ? { name: mb.displayName, address: mb.email } : sender,
          to: [mb.email],
          subject,
          date,
          messageId: msgId,
          ...(isFollowUp ? { inReplyTo: rootMsgId, references: [rootMsgId] } : {}),
          textBody,
          htmlBody,
          attachments,
        };

        if (mb.providerKind === "gmail") {
          const labels =
            m === 1
              ? ["SENT"]
              : ["INBOX", ...(isUnread && m === msgCount - 1 ? ["UNREAD"] : []), ...(t === 0 ? ["STARRED"] : [])];
          const rec = input.gmail.deliverTo(mb.email, {
            ...common,
            threadId: gmailThreadId,
            labelIds: labels,
          });
          if (!gmailThreadId) gmailThreadId = rec.threadId;
          delivered++;
        } else if (mb.providerKind === "imap") {
          const folder = m === 1 ? "Sent" : t === 5 ? "Archive" : "INBOX";
          const flags = [
            ...(!isUnread || m < msgCount - 1 ? ["\\Seen"] : []),
            ...(t === 0 ? ["\\Flagged"] : []),
          ];
          input.imap.deliverTo(mb.email, folder, { ...common, flags, internalDate: date });
          delivered++;
        } else if (mb.providerKind === "proton") {
          const folder = m === 1 ? "Sent" : t === 5 ? "Archive" : "INBOX";
          const flags = [
            ...(!isUnread || m < msgCount - 1 ? ["\\Seen"] : []),
            ...(t === 0 ? ["\\Flagged"] : []),
          ];
          input.proton.deliverTo(mb.email, folder, { ...common, flags, internalDate: date });
          delivered++;
        } else if (mb.providerKind === "ews") {
          const folder = m === 1 ? "sentitems" : t === 5 ? "archive" : "inbox";
          input.ews.deliverTo(mb.email, folder, {
            ...common,
            isRead: !isUnread || m < msgCount - 1,
            flagStatus: t === 0 ? "Flagged" : "NotFlagged",
            categories: t === 1 ? ["Blue category"] : [],
            conversationId: `CONV_${mb.accountId}_${t}`,
          });
          delivered++;
        } else if (mb.providerKind === "msgraph") {
          const folder = m === 1 ? "sentitems" : t === 5 ? "archive" : "inbox";
          input.graph.deliverTo(mb.email, folder, {
            ...common,
            isRead: !isUnread || m < msgCount - 1,
            flagStatus: t === 0 ? "flagged" : "notFlagged",
            categories: t === 1 ? ["Project Alpha"] : [],
            conversationId: `CONV_${mb.accountId}_${t}`,
          });
          delivered++;
        }
      }
    }

    // Seed a custom folder/label with a synced message on every mailbox for Wave 9 (server-side folder deletion).
    const doomedFolderName = `DoomedFolder_${mb.accountId}`;
    const doomedSubject = `Doomed Folder Msg [${mb.accountId}]`;
    const doomedDate = new Date(now - 3 * 3_600_000);
    const doomedCommon = {
      from: { name: "Archive Bot", address: "bot@acme.test" },
      to: [mb.email],
      subject: doomedSubject,
      date: doomedDate,
      messageId: `<doomed-${mb.accountId}@seed.test>`,
      textBody: `Message inside custom folder ${doomedFolderName} that will be deleted server-side.`,
      htmlBody: `<p>Message inside custom folder <strong>${doomedFolderName}</strong>.</p>`,
    };
    if (mb.providerKind === "gmail") {
      const label = input.gmail.getMailbox(mb.email).createLabel(doomedFolderName);
      input.gmail.deliverTo(mb.email, { ...doomedCommon, labelIds: ["INBOX", label.id] });
      delivered++;
    } else if (mb.providerKind === "imap") {
      input.imap.deliverTo(mb.email, doomedFolderName, { ...doomedCommon, flags: ["\\Seen"], internalDate: doomedDate });
      delivered++;
    } else if (mb.providerKind === "proton") {
      input.proton.deliverTo(mb.email, doomedFolderName, { ...doomedCommon, flags: ["\\Seen"], internalDate: doomedDate });
      delivered++;
    } else if (mb.providerKind === "ews") {
      const folder = input.ews.getMailbox(mb.email).createFolder(doomedFolderName);
      input.ews.deliverTo(mb.email, folder.id, {
        ...doomedCommon,
        isRead: true,
        flagStatus: "NotFlagged",
        conversationId: `CONV_DOOMED_${mb.accountId}`,
      });
      delivered++;
    } else if (mb.providerKind === "msgraph") {
      const folder = input.graph.getMailbox(mb.email).createFolder(doomedFolderName);
      input.graph.deliverTo(mb.email, folder.id, {
        ...doomedCommon,
        isRead: true,
        flagStatus: "notFlagged",
        conversationId: `CONV_DOOMED_${mb.accountId}`,
      });
      delivered++;
    }

    // Seed a custom folder/label with a 2-message conversation (root filed in custom folder,
    // newer reply in INBOX) on every mailbox for Wave 11 (server-side folder/label rename).
    const renameFolderName = `RenameOrig_${mb.accountId}`;
    const renameRootSubject = `Renamed Folder Root [${mb.accountId}]`;
    const renameReplySubject = `Re: ${renameRootSubject}`;
    const renameRootId = `<rename-root-${mb.accountId}@seed.test>`;
    const renameReplyId = `<rename-reply-${mb.accountId}@seed.test>`;
    const renameRootDate = new Date(now - 6 * 3_600_000);
    const renameReplyDate = new Date(now - 2 * 3_600_000);
    const renameRootCommon = {
      from: { name: "Sarah Chen", address: "sarah@acme.test" },
      to: [mb.email],
      subject: renameRootSubject,
      date: renameRootDate,
      messageId: renameRootId,
      textBody: `Original message filed into ${renameFolderName} before server-side rename.`,
      htmlBody: `<p>Original message filed into <strong>${renameFolderName}</strong> before server-side rename.</p>`,
    };
    const renameReplyCommon = {
      from: { name: "Marcus Vance", address: "marcus@acme.test" },
      to: [mb.email],
      subject: renameReplySubject,
      date: renameReplyDate,
      messageId: renameReplyId,
      inReplyTo: renameRootId,
      references: [renameRootId],
      textBody: `Follow-up reply in INBOX on the ${renameFolderName} conversation.`,
      htmlBody: `<p>Follow-up reply in <strong>INBOX</strong> on the ${renameFolderName} conversation.</p>`,
    };
    if (mb.providerKind === "gmail") {
      const label = input.gmail.getMailbox(mb.email).createLabel(renameFolderName);
      const rootRec = input.gmail.deliverTo(mb.email, { ...renameRootCommon, labelIds: [label.id] });
      input.gmail.deliverTo(mb.email, {
        ...renameReplyCommon,
        threadId: rootRec.threadId,
        labelIds: ["INBOX", "UNREAD", label.id],
      });
      delivered += 2;
    } else if (mb.providerKind === "imap") {
      input.imap.deliverTo(mb.email, renameFolderName, {
        ...renameRootCommon,
        flags: ["\\Seen"],
        internalDate: renameRootDate,
      });
      input.imap.deliverTo(mb.email, "INBOX", {
        ...renameReplyCommon,
        flags: [],
        internalDate: renameReplyDate,
      });
      delivered += 2;
    } else if (mb.providerKind === "proton") {
      input.proton.deliverTo(mb.email, renameFolderName, {
        ...renameRootCommon,
        flags: ["\\Seen"],
        internalDate: renameRootDate,
      });
      input.proton.deliverTo(mb.email, "INBOX", {
        ...renameReplyCommon,
        flags: [],
        internalDate: renameReplyDate,
      });
      delivered += 2;
    } else if (mb.providerKind === "ews") {
      const folder = input.ews.getMailbox(mb.email).createFolder(renameFolderName);
      input.ews.deliverTo(mb.email, folder.id, {
        ...renameRootCommon,
        isRead: true,
        flagStatus: "NotFlagged",
        conversationId: `CONV_RENAME_${mb.accountId}`,
      });
      input.ews.deliverTo(mb.email, "inbox", {
        ...renameReplyCommon,
        isRead: false,
        flagStatus: "NotFlagged",
        conversationId: `CONV_RENAME_${mb.accountId}`,
      });
      delivered += 2;
    } else if (mb.providerKind === "msgraph") {
      const folder = input.graph.getMailbox(mb.email).createFolder(renameFolderName);
      input.graph.deliverTo(mb.email, folder.id, {
        ...renameRootCommon,
        isRead: true,
        flagStatus: "notFlagged",
        conversationId: `CONV_RENAME_${mb.accountId}`,
      });
      input.graph.deliverTo(mb.email, "inbox", {
        ...renameReplyCommon,
        isRead: false,
        flagStatus: "notFlagged",
        conversationId: `CONV_RENAME_${mb.accountId}`,
      });
      delivered += 2;
    }

    // Seed Exchange/Graph categorized + Focused threads for Wave 12
    // (partial-thread delta clobbering + server-side category/Focused mutations).
    if (mb.providerKind === "ews" || mb.providerKind === "msgraph") {
      const catRootDate = new Date(now - 5 * 3_600_000);
      const catRootCommon = {
        from: { name: "Sarah Chen", address: "sarah@acme.test" },
        to: [mb.email],
        subject: `Categorized Thread Root [${mb.accountId}]`,
        date: catRootDate,
        messageId: `<cat-root-${mb.accountId}@seed.test>`,
        textBody: `Initial categorized message for ${mb.accountId} before follow-up reply arrives.`,
        htmlBody: `<p>Initial categorized message for <strong>${mb.accountId}</strong>.</p>`,
      };
      const catUpdateDate = new Date(now - 4 * 3_600_000);
      const catUpdateCommon = {
        from: { name: "Priya Nair", address: "priya@partner.test" },
        to: [mb.email],
        subject: `Category Update Target [${mb.accountId}]`,
        date: catUpdateDate,
        messageId: `<cat-update-${mb.accountId}@seed.test>`,
        textBody: `Single-message thread for server-side category & Focused/Other mutation on ${mb.accountId}.`,
        htmlBody: `<p>Single-message thread for category mutation on <strong>${mb.accountId}</strong>.</p>`,
      };

      if (mb.providerKind === "ews") {
        input.ews.deliverTo(mb.email, "inbox", {
          ...catRootCommon,
          isRead: true,
          flagStatus: "NotFlagged",
          categories: ["BoardReview"],
          conversationId: `CONV_CAT_FOCUSED_${mb.accountId}`,
          extendedProperties: [{ propertyTag: "0x1213", propertyType: "Integer", value: "0" }],
        });
        input.ews.deliverTo(mb.email, "inbox", {
          ...catUpdateCommon,
          isRead: true,
          flagStatus: "NotFlagged",
          categories: ["OldTag"],
          conversationId: `CONV_CAT_UPDATE_${mb.accountId}`,
          extendedProperties: [{ propertyTag: "0x1213", propertyType: "Integer", value: "0" }],
        });
      } else {
        input.graph.deliverTo(mb.email, "inbox", {
          ...catRootCommon,
          isRead: true,
          flagStatus: "notFlagged",
          categories: ["BoardReview"],
          conversationId: `CONV_CAT_FOCUSED_${mb.accountId}`,
        });
        input.graph.deliverTo(mb.email, "inbox", {
          ...catUpdateCommon,
          isRead: true,
          flagStatus: "notFlagged",
          categories: ["OldTag"],
          conversationId: `CONV_CAT_UPDATE_${mb.accountId}`,
        });
      }
      delivered += 2;

      // Seed Wave 22 multi-message threads on Graph + EWS:
      //  22A: 2-msg thread (INBOX root with category "Priority" + Sent reply with categories=[])
      //       -> Wave 22 clears "Priority" from ONLY the INBOX root (partial-thread delta).
      //  22B: 2-msg thread (INBOX root with category "LegalHold" & Focused + Sent reply with none)
      //       -> Wave 22 permanently deletes ONLY the INBOX root (partial-thread expunge).
      //  22C (EWS): 2-msg INBOX thread (root Focused 0x1213=0 + reply Other 0x1213=1)
      //       -> Wave 22 reclassifies ONLY the root from Focused -> Other (partial-INBOX delta).
      const w22ClearConvId = `CONV_W22_CAT_CLEAR_${mb.accountId}`;
      const w22ClearRootSubject = `Wave22 Partial Cat Clear Root [${mb.accountId}]`;
      const w22ClearReplySubject = `Re: ${w22ClearRootSubject}`;
      const w22ClearRootMsgId = `<w22-cat-clear-root-${mb.accountId}@seed.test>`;
      const w22ClearReplyMsgId = `<w22-cat-clear-reply-${mb.accountId}@seed.test>`;

      const w22ExpungeConvId = `CONV_W22_CAT_EXPUNGE_${mb.accountId}`;
      const w22ExpungeRootSubject = `Wave22 Partial Cat Expunge Root [${mb.accountId}]`;
      const w22ExpungeReplySubject = `Re: ${w22ExpungeRootSubject}`;
      const w22ExpungeRootMsgId = `<w22-cat-expunge-root-${mb.accountId}@seed.test>`;
      const w22ExpungeReplyMsgId = `<w22-cat-expunge-reply-${mb.accountId}@seed.test>`;

      if (mb.providerKind === "ews") {
        input.ews.deliverTo(mb.email, "inbox", {
          from: { name: "Nadia Chen", address: "nadia@partner.test" },
          to: [mb.email],
          subject: w22ClearRootSubject,
          date: new Date(now - 5 * 3_600_000),
          messageId: w22ClearRootMsgId,
          textBody: `Wave22 22A root with Priority category for ${mb.accountId}.`,
          htmlBody: `<p>Wave22 22A root with Priority category for <strong>${mb.accountId}</strong>.</p>`,
          isRead: true,
          flagStatus: "NotFlagged",
          categories: ["Priority"],
          conversationId: w22ClearConvId,
        });
        input.ews.deliverTo(mb.email, "sentitems", {
          from: { name: mb.displayName, address: mb.email },
          to: ["nadia@partner.test"],
          subject: w22ClearReplySubject,
          date: new Date(now - 4 * 3_600_000),
          messageId: w22ClearReplyMsgId,
          inReplyTo: w22ClearRootMsgId,
          references: [w22ClearRootMsgId],
          textBody: `Wave22 22A Sent reply without categories for ${mb.accountId}.`,
          htmlBody: `<p>Wave22 22A Sent reply without categories.</p>`,
          isRead: true,
          flagStatus: "NotFlagged",
          categories: [],
          conversationId: w22ClearConvId,
        });

        input.ews.deliverTo(mb.email, "inbox", {
          from: { name: "Legal Desk", address: "legal@partner.test" },
          to: [mb.email],
          subject: w22ExpungeRootSubject,
          date: new Date(now - 5 * 3_600_000),
          messageId: w22ExpungeRootMsgId,
          textBody: `Wave22 22B root with LegalHold + Focused for ${mb.accountId}.`,
          htmlBody: `<p>Wave22 22B root with LegalHold + Focused.</p>`,
          isRead: true,
          flagStatus: "NotFlagged",
          categories: ["LegalHold"],
          conversationId: w22ExpungeConvId,
          extendedProperties: [{ propertyTag: "0x1213", propertyType: "Integer", value: "0" }],
        });
        input.ews.deliverTo(mb.email, "sentitems", {
          from: { name: mb.displayName, address: mb.email },
          to: ["legal@partner.test"],
          subject: w22ExpungeReplySubject,
          date: new Date(now - 4 * 3_600_000),
          messageId: w22ExpungeReplyMsgId,
          inReplyTo: w22ExpungeRootMsgId,
          references: [w22ExpungeRootMsgId],
          textBody: `Wave22 22B Sent reply without LegalHold or Focused for ${mb.accountId}.`,
          htmlBody: `<p>Wave22 22B Sent reply without LegalHold or Focused.</p>`,
          isRead: true,
          flagStatus: "NotFlagged",
          categories: [],
          conversationId: w22ExpungeConvId,
        });

        // 22C (EWS): 2-message INBOX thread (root=Focused, reply=Other)
        const w22FocusedConvId = `CONV_W22_FOCUSED_RECLASS_${mb.accountId}`;
        const w22FocusedRootSubject = `Wave22 Partial Focused Root [${mb.accountId}]`;
        const w22FocusedReplySubject = `Re: ${w22FocusedRootSubject}`;
        const w22FocusedRootMsgId = `<w22-focused-root-${mb.accountId}@seed.test>`;
        const w22FocusedReplyMsgId = `<w22-focused-reply-${mb.accountId}@seed.test>`;

        input.ews.deliverTo(mb.email, "inbox", {
          from: { name: "Triage Bot", address: "triage@partner.test" },
          to: [mb.email],
          subject: w22FocusedRootSubject,
          date: new Date(now - 5 * 3_600_000),
          messageId: w22FocusedRootMsgId,
          textBody: `Wave22 22C Focused INBOX root for ${mb.accountId}.`,
          htmlBody: `<p>Wave22 22C Focused INBOX root.</p>`,
          isRead: true,
          flagStatus: "NotFlagged",
          conversationId: w22FocusedConvId,
          extendedProperties: [{ propertyTag: "0x1213", propertyType: "Integer", value: "0" }],
        });
        input.ews.deliverTo(mb.email, "inbox", {
          from: { name: "Triage Bot", address: "triage@partner.test" },
          to: [mb.email],
          subject: w22FocusedReplySubject,
          date: new Date(now - 4 * 3_600_000),
          messageId: w22FocusedReplyMsgId,
          inReplyTo: w22FocusedRootMsgId,
          references: [w22FocusedRootMsgId],
          textBody: `Wave22 22C Other INBOX reply for ${mb.accountId}.`,
          htmlBody: `<p>Wave22 22C Other INBOX reply.</p>`,
          isRead: true,
          flagStatus: "NotFlagged",
          conversationId: w22FocusedConvId,
          extendedProperties: [{ propertyTag: "0x1213", propertyType: "Integer", value: "1" }],
        });
        delivered += 6;
      } else {
        input.graph.deliverTo(mb.email, "inbox", {
          from: { name: "Nadia Chen", address: "nadia@partner.test" },
          to: [mb.email],
          subject: w22ClearRootSubject,
          date: new Date(now - 5 * 3_600_000),
          messageId: w22ClearRootMsgId,
          textBody: `Wave22 22A root with Priority category for ${mb.accountId}.`,
          htmlBody: `<p>Wave22 22A root with Priority category for <strong>${mb.accountId}</strong>.</p>`,
          isRead: true,
          flagStatus: "notFlagged",
          categories: ["Priority"],
          conversationId: w22ClearConvId,
        });
        input.graph.deliverTo(mb.email, "sentitems", {
          from: { name: mb.displayName, address: mb.email },
          to: ["nadia@partner.test"],
          subject: w22ClearReplySubject,
          date: new Date(now - 4 * 3_600_000),
          messageId: w22ClearReplyMsgId,
          inReplyTo: w22ClearRootMsgId,
          references: [w22ClearRootMsgId],
          textBody: `Wave22 22A Sent reply without categories for ${mb.accountId}.`,
          htmlBody: `<p>Wave22 22A Sent reply without categories.</p>`,
          isRead: true,
          flagStatus: "notFlagged",
          categories: [],
          conversationId: w22ClearConvId,
        });

        input.graph.deliverTo(mb.email, "inbox", {
          from: { name: "Legal Desk", address: "legal@partner.test" },
          to: [mb.email],
          subject: w22ExpungeRootSubject,
          date: new Date(now - 5 * 3_600_000),
          messageId: w22ExpungeRootMsgId,
          textBody: `Wave22 22B root with LegalHold for ${mb.accountId}.`,
          htmlBody: `<p>Wave22 22B root with LegalHold.</p>`,
          isRead: true,
          flagStatus: "notFlagged",
          categories: ["LegalHold"],
          conversationId: w22ExpungeConvId,
        });
        input.graph.deliverTo(mb.email, "sentitems", {
          from: { name: mb.displayName, address: mb.email },
          to: ["legal@partner.test"],
          subject: w22ExpungeReplySubject,
          date: new Date(now - 4 * 3_600_000),
          messageId: w22ExpungeReplyMsgId,
          inReplyTo: w22ExpungeRootMsgId,
          references: [w22ExpungeRootMsgId],
          textBody: `Wave22 22B Sent reply without LegalHold for ${mb.accountId}.`,
          htmlBody: `<p>Wave22 22B Sent reply without LegalHold.</p>`,
          isRead: true,
          flagStatus: "notFlagged",
          categories: [],
          conversationId: w22ExpungeConvId,
        });
        delivered += 4;
      }
    }

    // Seed a 2-message INBOX thread on EVERY mailbox for Wave 13 (partial-thread single-message expunge):
    // - msg1 (older, read=true, starred=false, NO attachments) survives
    // - msg2 (newer by 5h, unread=true, starred=true, WITH attachment, distinct secret snippet) is deleted in Wave 13
    const partialRootDate = new Date(now - 6 * 3_600_000);
    const partialReplyDate = new Date(now - 1 * 3_600_000);
    const partialRootMsgId = `<partial-root-${mb.accountId}@seed.test>`;
    const partialReplyMsgId = `<partial-reply-${mb.accountId}@seed.test>`;
    const partialRootSubject = `Partial Expunge Thread [${mb.accountId}]`;
    const partialReplySubject = `Re: Partial Expunge Thread [${mb.accountId}]`;

    const partialRootCommon = {
      from: { name: "Sarah Chen", address: "sarah@acme.test" },
      to: [mb.email],
      subject: partialRootSubject,
      date: partialRootDate,
      messageId: partialRootMsgId,
      textBody: `Surviving root message for ${mb.accountId} — safe original content.`,
      htmlBody: `<p>Surviving root message for <strong>${mb.accountId}</strong> — safe original content.</p>`,
      attachments: [],
    };
    const partialReplyCommon = {
      from: { name: "Marcus Vance", address: "marcus@acme.test" },
      to: [mb.email],
      subject: partialReplySubject,
      date: partialReplyDate,
      messageId: partialReplyMsgId,
      inReplyTo: partialRootMsgId,
      references: [partialRootMsgId],
      textBody: `EPHEMERAL_DELETED_SECRET_${mb.accountId} — newest reply with attachment to be permanently expunged.`,
      htmlBody: `<p>EPHEMERAL_DELETED_SECRET_${mb.accountId} — newest reply with attachment to be permanently expunged.</p>`,
      attachments: [
        {
          filename: `ephemeral-${mb.accountId}.txt`,
          contentType: "text/plain",
          content: Buffer.from(`Confidential attachment on deleted msg2 for ${mb.accountId}`),
        },
      ],
    };

    if (mb.providerKind === "gmail") {
      const rootRec = input.gmail.deliverTo(mb.email, {
        ...partialRootCommon,
        labelIds: ["INBOX"],
      });
      input.gmail.deliverTo(mb.email, {
        ...partialReplyCommon,
        threadId: rootRec.threadId,
        labelIds: ["INBOX", "UNREAD", "STARRED"],
      });
      delivered += 2;
    } else if (mb.providerKind === "imap") {
      input.imap.deliverTo(mb.email, "INBOX", {
        ...partialRootCommon,
        flags: ["\\Seen"],
        internalDate: partialRootDate,
      });
      input.imap.deliverTo(mb.email, "INBOX", {
        ...partialReplyCommon,
        flags: ["\\Flagged"],
        internalDate: partialReplyDate,
      });
      delivered += 2;
    } else if (mb.providerKind === "proton") {
      input.proton.deliverTo(mb.email, "INBOX", {
        ...partialRootCommon,
        flags: ["\\Seen"],
        internalDate: partialRootDate,
      });
      input.proton.deliverTo(mb.email, "INBOX", {
        ...partialReplyCommon,
        flags: ["\\Flagged"],
        internalDate: partialReplyDate,
      });
      delivered += 2;
    } else if (mb.providerKind === "ews") {
      input.ews.deliverTo(mb.email, "inbox", {
        ...partialRootCommon,
        isRead: true,
        flagStatus: "NotFlagged",
        conversationId: `CONV_PARTIAL_EXPUNGE_${mb.accountId}`,
      });
      input.ews.deliverTo(mb.email, "inbox", {
        ...partialReplyCommon,
        isRead: false,
        flagStatus: "Flagged",
        conversationId: `CONV_PARTIAL_EXPUNGE_${mb.accountId}`,
      });
      delivered += 2;
    } else if (mb.providerKind === "msgraph") {
      input.graph.deliverTo(mb.email, "inbox", {
        ...partialRootCommon,
        isRead: true,
        flagStatus: "notFlagged",
        conversationId: `CONV_PARTIAL_EXPUNGE_${mb.accountId}`,
      });
      input.graph.deliverTo(mb.email, "inbox", {
        ...partialReplyCommon,
        isRead: false,
        flagStatus: "flagged",
        conversationId: `CONV_PARTIAL_EXPUNGE_${mb.accountId}`,
      });
      delivered += 2;
    }

    // Seed a 1-message attachment-bearing INBOX thread on EVERY mailbox for Wave 14
    // (attachment-free follow-up reply arriving in incremental sync):
    // - msg1 (older, read=true, starred=false, WITH attachment `signed-contract.pdf`)
    // - Wave 14 delivers an unread, attachment-free reply into the same thread and verifies
    //   that `threads.has_attachments` stays 1 and `attachments` + `messages_fts` stay consistent.
    const attRootDate = new Date(now - 4 * 3_600_000);
    const attRootMsgId = `<att-preserve-root-${mb.accountId}@seed.test>`;
    const attRootSubject = `Attachment Preservation Thread [${mb.accountId}]`;
    const attRootCommon = {
      from: { name: "Sarah Chen", address: "sarah@acme.test" },
      to: [mb.email],
      subject: attRootSubject,
      date: attRootDate,
      messageId: attRootMsgId,
      textBody: `ATT_PRESERVE_ROOT_${mb.accountId} — attached is the signed contract.`,
      htmlBody: `<p>ATT_PRESERVE_ROOT_${mb.accountId} — attached is the signed contract.</p>`,
      attachments: [
        {
          filename: `signed-contract-${mb.accountId}.pdf`,
          contentType: "application/pdf",
          content: Buffer.from(`%PDF-1.4 Synthetic signed contract for ${mb.accountId}`),
        },
      ],
    };

    if (mb.providerKind === "gmail") {
      input.gmail.deliverTo(mb.email, {
        ...attRootCommon,
        labelIds: ["INBOX"],
      });
      delivered += 1;
    } else if (mb.providerKind === "imap") {
      input.imap.deliverTo(mb.email, "INBOX", {
        ...attRootCommon,
        flags: ["\\Seen"],
        internalDate: attRootDate,
      });
      delivered += 1;
    } else if (mb.providerKind === "proton") {
      input.proton.deliverTo(mb.email, "INBOX", {
        ...attRootCommon,
        flags: ["\\Seen"],
        internalDate: attRootDate,
      });
      delivered += 1;
    } else if (mb.providerKind === "ews") {
      input.ews.deliverTo(mb.email, "inbox", {
        ...attRootCommon,
        isRead: true,
        flagStatus: "NotFlagged",
        conversationId: `CONV_ATT_PRESERVE_${mb.accountId}`,
      });
      delivered += 1;
    } else if (mb.providerKind === "msgraph") {
      input.graph.deliverTo(mb.email, "inbox", {
        ...attRootCommon,
        isRead: true,
        flagStatus: "notFlagged",
        conversationId: `CONV_ATT_PRESERVE_${mb.accountId}`,
      });
      delivered += 1;
    }

    // Seed 3 single-message UNREAD INBOX threads on EVERY mailbox for Wave 16
    // (server-side Spam & Trash lifecycle: INBOX -> SPAM -> INBOX rescue, permanent SPAM, permanent TRASH).
    const wave16Seeds = [
      {
        key: "spam-rescue",
        subject: `Spam Rescue Target [${mb.accountId}]`,
        from: { name: "Trusted Partner", address: `spam-rescue-${mb.accountId}@trusted-partner.test` },
        ageOffsetMs: 5 * 3_600_000,
        body: `WAVE16_SPAM_RESCUE_${mb.accountId} — legitimate message mistakenly marked spam then rescued.`,
      },
      {
        key: "perm-spam",
        subject: `Permanent Spam Target [${mb.accountId}]`,
        from: { name: "Junk Sender", address: `perm-spam-${mb.accountId}@junk.test` },
        ageOffsetMs: 5.5 * 3_600_000,
        body: `WAVE16_PERM_SPAM_${mb.accountId} — unsolicited message quarantined to SPAM.`,
      },
      {
        key: "perm-trash",
        subject: `Trash Quarantine Target [${mb.accountId}]`,
        from: { name: "Promo Sender", address: `trash-target-${mb.accountId}@promo.test` },
        ageOffsetMs: 6 * 3_600_000,
        body: `WAVE16_PERM_TRASH_${mb.accountId} — message moved to TRASH and marked read.`,
      },
    ];
    for (const s of wave16Seeds) {
      const msgDate = new Date(now - s.ageOffsetMs);
      const msgCommon = {
        from: s.from,
        to: [mb.email],
        subject: s.subject,
        date: msgDate,
        messageId: `<wave16-${s.key}-${mb.accountId}@seed.test>`,
        textBody: s.body,
        htmlBody: `<p>${s.body}</p>`,
      };
      if (mb.providerKind === "gmail") {
        input.gmail.deliverTo(mb.email, {
          ...msgCommon,
          labelIds: ["INBOX", "UNREAD"],
        });
        delivered += 1;
      } else if (mb.providerKind === "imap") {
        input.imap.deliverTo(mb.email, "INBOX", {
          ...msgCommon,
          flags: [],
          internalDate: msgDate,
        });
        delivered += 1;
      } else if (mb.providerKind === "proton") {
        input.proton.deliverTo(mb.email, "INBOX", {
          ...msgCommon,
          flags: [],
          internalDate: msgDate,
        });
        delivered += 1;
      } else if (mb.providerKind === "ews") {
        input.ews.deliverTo(mb.email, "inbox", {
          ...msgCommon,
          isRead: false,
          flagStatus: "NotFlagged",
          conversationId: `CONV_W16_${s.key}_${mb.accountId}`,
        });
        delivered += 1;
      } else if (mb.providerKind === "msgraph") {
        input.graph.deliverTo(mb.email, "inbox", {
          ...msgCommon,
          isRead: false,
          flagStatus: "notFlagged",
          conversationId: `CONV_W16_${s.key}_${mb.accountId}`,
        });
        delivered += 1;
      }
    }

    // Seed a 2-message cross-folder thread for Wave 20 (server-side custom folder deletion on a partial thread):
    //   - Message 1 (older, READ, UNSTARRED, NO attachments) lives in INBOX and survives.
    //   - Message 2 (newer, UNREAD, STARRED, WITH attachment) lives in custom folder `DoomedPartial_<accountId>`
    //     which Wave 20 deletes server-side. Surviving thread metadata (message_count, is_read, is_starred,
    //     has_attachments, snippet, last_message_at, STARRED/UNREAD thread_labels) must be recomputed.
    const w20FolderName = `DoomedPartial_${mb.accountId}`;
    const w20RootSubject = `Wave20 Partial FolderDel Root [${mb.accountId}]`;
    const w20DoomedSubject = `Re: ${w20RootSubject}`;
    const w20RootMsgId = `<w20-partial-root-${mb.accountId}@seed.test>`;
    const w20DoomedMsgId = `<w20-partial-doomed-${mb.accountId}@seed.test>`;
    const w20RootDate = new Date(now - 6 * 3_600_000);
    const w20DoomedDate = new Date(now - 30 * 60_000);
    const w20RootCommon = {
      from: { name: "Sarah Chen", address: "sarah@acme.test" },
      to: [mb.email],
      subject: w20RootSubject,
      date: w20RootDate,
      messageId: w20RootMsgId,
      textBody: `W20_SURV_${mb.accountId} — surviving root message in INBOX.`,
      htmlBody: `<p>W20_SURV_${mb.accountId} — surviving root message in <strong>INBOX</strong>.</p>`,
      attachments: [],
    };
    const w20DoomedCommon = {
      from: { name: "Marcus Vance", address: "marcus@acme.test" },
      to: [mb.email],
      subject: w20DoomedSubject,
      date: w20DoomedDate,
      messageId: w20DoomedMsgId,
      inReplyTo: w20RootMsgId,
      references: [w20RootMsgId],
      textBody: `W20_DOOMED_${mb.accountId} — newer reply inside custom folder with attachment.`,
      htmlBody: `<p>W20_DOOMED_${mb.accountId} — newer reply inside custom folder with attachment.</p>`,
      attachments: [
        {
          filename: `w20-doomed-${mb.accountId}.pdf`,
          contentType: "application/pdf",
          content: Buffer.from(`%PDF-1.4 Doomed folder attachment for ${mb.accountId}`),
        },
      ],
    };

    if (mb.providerKind === "gmail") {
      const label = input.gmail.getMailbox(mb.email).createLabel(w20FolderName);
      const rootRec = input.gmail.deliverTo(mb.email, {
        ...w20RootCommon,
        labelIds: ["INBOX"],
      });
      input.gmail.deliverTo(mb.email, {
        ...w20DoomedCommon,
        threadId: rootRec.threadId,
        labelIds: ["INBOX", "UNREAD", "STARRED", label.id],
      });
      delivered += 2;
    } else if (mb.providerKind === "imap") {
      input.imap.deliverTo(mb.email, "INBOX", {
        ...w20RootCommon,
        flags: ["\\Seen"],
        internalDate: w20RootDate,
      });
      input.imap.deliverTo(mb.email, w20FolderName, {
        ...w20DoomedCommon,
        flags: ["\\Flagged"],
        internalDate: w20DoomedDate,
      });
      delivered += 2;
    } else if (mb.providerKind === "proton") {
      input.proton.deliverTo(mb.email, "INBOX", {
        ...w20RootCommon,
        flags: ["\\Seen"],
        internalDate: w20RootDate,
      });
      input.proton.deliverTo(mb.email, w20FolderName, {
        ...w20DoomedCommon,
        flags: ["\\Flagged"],
        internalDate: w20DoomedDate,
      });
      delivered += 2;
    } else if (mb.providerKind === "ews") {
      const folder = input.ews.getMailbox(mb.email).createFolder(w20FolderName);
      const convId = `CONV_W20_PARTIAL_${mb.accountId}`;
      input.ews.deliverTo(mb.email, "inbox", {
        ...w20RootCommon,
        isRead: true,
        flagStatus: "NotFlagged",
        conversationId: convId,
      });
      input.ews.deliverTo(mb.email, folder.id, {
        ...w20DoomedCommon,
        isRead: false,
        flagStatus: "Flagged",
        conversationId: convId,
      });
      delivered += 2;
    } else if (mb.providerKind === "msgraph") {
      const folder = input.graph.getMailbox(mb.email).createFolder(w20FolderName);
      const convId = `CONV_W20_PARTIAL_${mb.accountId}`;
      input.graph.deliverTo(mb.email, "inbox", {
        ...w20RootCommon,
        isRead: true,
        flagStatus: "notFlagged",
        conversationId: convId,
      });
      input.graph.deliverTo(mb.email, folder.id, {
        ...w20DoomedCommon,
        isRead: false,
        flagStatus: "flagged",
        conversationId: convId,
      });
      delivered += 2;
    }

    mb.seededMessages = delivered;
  }
}
