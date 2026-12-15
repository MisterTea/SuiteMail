/**
 * Multi-Server Isolated SuiteMail Chaos Harness (`npm run test:chaos`).
 *
 * Steps:
 * 1. Spin up 5 fake mail servers (Gmail, IMAP, Proton Mail, EWS, Microsoft Graph) + 2 fake SMTP servers + Admin Fault API.
 * 2. Seed synthetic content across 2 isolated mailboxes per server (10 mailboxes total).
 * 3. Spin up an isolated real Electron SuiteMail instance with a fresh temp userData dir and SQLite DB.
 * 4. Connect all 10 accounts and wait for initial sync to finish across every account.
 * 5. Spawn a separate OS child process (`scripts/chaos/attacker.ts`) that connects to all fake servers
 *    and tries to break SuiteMail while `ChaosOracle` monitors crashes, pageerrors, SQLite invariants,
 *    UI responsiveness, and post-chaos convergence.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS, splitStatements } from "../../src/services/db/migrations";
import {
  FakeEwsServer,
  FakeGmailServer,
  FakeGraphServer,
  FakeImapServer,
  FakeSmtpServer,
} from "../../src/test/fakeServers/index";
import type { AttackEvent, ChaosManifest, MailboxSpec } from "./config";
import {
  ChaosOracle,
  type ContextMenuReplyObservation,
  type EmptyTrashPreserveCheck,
  type ActionBarPermanentDeletePreserveCheck,
  type InlineCidObservation,
  type PrintSecurityObservation,
  type QuotedCssEntityObservation,
  type QuotedWhitespaceBeaconObservation,
  type ReplyDraftPreserveCheck,
  type ReplyThreadingCheck,
  type InlineForwardCheck,
  type UnifiedMoveToFolderCheck,
  type ExchangeFolderMoveCheck,
  type UnifiedContextMenuForwardCheck,
  type UnifiedComposerSigTemplateCheck,
  type UnifiedCommandPaletteSpamCheck,
  type UnifiedUndoTrashCheck,
  type UnifiedTrashLeakCheck,
  type UnifiedSnoozePinCheck,
  type AttachmentLibrarySpamTrashLeakCheck,
  type AttachmentMoveRekeyCheck,
  type SmartFolderTrashSpamLeakCheck,
  type UnifiedComposerAvailabilityLeakCheck,
  type ContactSidebarLeakCheck,
  type TasksAccountScopeCheck,
  type SearchBulkSelectCheck,
  type SettingsPeopleAndAutocompleteLeakCheck,
  type ReplyDraftFollowupDataLossCheck,
  type ScheduledSendUndoAndReplyFidelityCheck,
  type InlineReplyUndoSendCheck,
  type QuotedCssParenEscBeaconObservation,
  type AttrGtBeaconObservation,
  type FilterPreviewRetroactiveLeakCheck,
  type MoveToFolderCreateLabelCheck,
  type CrossAccountContactExpansionCheck,
  type ModalShortcutBleedthroughCheck,
  type AccountListLeakCheck,
  type SnoozedActionCorruptionCheck,
  type NonMailShortcutBleedthroughCheck,
  type CategoryAndBadgeTrashLeakCheck,
  type SnoozedMoveToFolderCheck,
  type DndSidebarCorruptionCheck,
  type BundledInboxCorruptionCheck,
  type OpenedUnreadZombieAndDraftBadgeCheck,
  type DraftBadgeLiveDesyncCheck,
  type StaleReadingPaneToggleCheck,
  type TrashSpamArchiveMutualExclusionCheck,
  type TrashSpamSnoozeCorruptionCheck,
  type NonInboxUndoInboxInjectionCheck,
  type SnoozeUndoAndSpamMuteCheck,
  type ElectronFsIpcPathTraversalCheck,
  type DndSnoozeAndEwsFolderCorruptionCheck,
  type ExchangeArchivedTrashUndoCheck,
  type ExchangeDndArchiveHijackCheck,
  type SpamTrashUnsubscribeArchiveHijackCheck,
  type ExchangeCustomFolderTrashUndoCheck,
  type ExchangeTrashSpamArchiveNoopCheck,
  type OfflineUndoZombieQueueCheck,
  type OfflineGmailBatchModifyCheck,
  type ExchangeRepliedThreadUndoCheck,
  type DateFilterSearchCheck,
  type CustomFolderMoveCheck,
  type DraftResumeFidelityCheck,
  type ResumedDraftCleanupAndSchedUndoCheck,
  type ClientFilterActionFidelityCheck,
  type ServerMailboxTruth,
} from "./oracle";
import { seedAllMailboxes } from "./seeder";

function parseCli(): { headed: boolean; duration: number; seed: number; keepTmp: boolean; waves: number[] | null } {
  const args = process.argv.slice(2);
  let headed = false;
  let duration = 0;
  let seed = 42;
  let keepTmp = false;
  let waves: number[] | null = null;
  const parseWaveList = (raw: string): number[] =>
    raw
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);
  if (process.env.CHAOS_WAVE) {
    const parsed = parseWaveList(process.env.CHAOS_WAVE);
    if (parsed.length > 0) waves = parsed;
  }
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--headed") headed = true;
    else if (args[i] === "--keep-tmp") keepTmp = true;
    else if (args[i] === "--duration" && args[i + 1]) duration = Number(args[++i]!);
    else if (args[i] === "--seed" && args[i + 1]) seed = Number(args[++i]!);
    else if ((args[i] === "--wave" || args[i] === "--waves") && args[i + 1]) {
      const parsed = parseWaveList(args[++i]!);
      if (parsed.length > 0) waves = parsed;
    }
  }
  return { headed, duration, seed, keepTmp, waves };
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function initializeIsolatedDb(dbPath: string, manifest: ChaosManifest): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS _migrations (
        version INTEGER PRIMARY KEY,
        description TEXT,
        applied_at INTEGER DEFAULT (unixepoch())
      );
    `);

    for (const migration of MIGRATIONS) {
      const statements = splitStatements(migration.sql);
      db.exec("BEGIN");
      try {
        for (const stmt of statements) {
          try {
            db.exec(stmt);
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            if (!msg.includes("duplicate column")) throw err;
          }
        }
        const desc = migration.description.replace(/'/g, "''");
        db.exec(`INSERT OR IGNORE INTO _migrations (version, description) VALUES (${migration.version}, '${desc}');`);
        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw err;
      }
    }

    const farFuture = Math.floor(Date.now() / 1000) + 365 * 86400;
    const ep = manifest.endpoints;

    const insertAccount = db.prepare(`
      INSERT INTO accounts (
        id, email, display_name, provider,
        access_token, refresh_token, token_expires_at,
        imap_host, imap_port, imap_security,
        smtp_host, smtp_port, smtp_security,
        auth_method, imap_password, imap_username,
        is_active
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `);

    for (const mb of manifest.mailboxes) {
      const isImapLike = mb.providerKind === "imap" || mb.providerKind === "proton";
      const imapHost = mb.providerKind === "imap" ? ep.imapHost : mb.providerKind === "proton" ? ep.protonHost : null;
      const imapPort = mb.providerKind === "imap" ? ep.imapPort : mb.providerKind === "proton" ? ep.protonPort : null;
      const smtpPort = mb.providerKind === "imap" ? ep.imapSmtpPort : mb.providerKind === "proton" ? ep.protonSmtpPort : null;

      insertAccount.run(
        mb.accountId,
        mb.email,
        mb.displayName,
        mb.dbProvider,
        isImapLike ? null : mb.secret,
        isImapLike ? null : `refresh-${mb.accountId}`,
        isImapLike ? null : farFuture,
        imapHost,
        imapPort,
        isImapLike ? "none" : null,
        imapHost,
        smtpPort,
        isImapLike ? "none" : null,
        isImapLike ? "password" : "oauth2",
        isImapLike ? mb.secret : null,
        isImapLike ? mb.email : null,
      );
    }

    db.exec(`
      INSERT OR REPLACE INTO settings (key, value) VALUES ('active_account_id', '${manifest.mailboxes[0]!.accountId}');
      INSERT OR REPLACE INTO settings (key, value) VALUES ('sync_period_days', '365');
      INSERT OR REPLACE INTO settings (key, value) VALUES ('undo_send_delay_seconds', '0');
      INSERT OR REPLACE INTO settings (key, value) VALUES ('notifications_enabled', 'false');
    `);
  } finally {
    db.close();
  }
}

async function startAdminServer(servers: {
  gmail: FakeGmailServer;
  imap: FakeImapServer;
  proton: FakeImapServer;
  ews: FakeEwsServer;
  graph: FakeGraphServer;
  deletedSubjects: Map<string, string[]>;
  flagExpectations: Map<string, Array<{ subject: string; isRead: boolean; isStarred: boolean }>>;
  deletedFolders: Map<string, Array<{ folderName: string; labelId?: string; deletedMessageSubject?: string }>>;
  movedMessages: Map<
    string,
    Array<{ subject: string; siblingSubject?: string; forbiddenLabelId: string; expectedLabelId?: string }>
  >;
  renamedFolders: Map<
    string,
    Array<{
      oldFolderName: string;
      newFolderName: string;
      rootSubject: string;
      replySubject: string;
      requiredLabelId: string;
    }>
  >;
  categoryExpectations: Map<
    string,
    Array<{
      subject: string;
      replySubject?: string;
      mustHaveLabels: string[];
      mustNotHaveLabels: string[];
    }>
  >;
  partialExpungeExpectations: Map<
    string,
    Array<{
      survivingSubject: string;
      deletedSubject: string;
      forbiddenSnippetToken: string;
      expectedIsRead: boolean;
      expectedIsStarred: boolean;
      expectedHasAttachments: boolean;
    }>
  >;
  attachmentPreservationExpectations: Map<
    string,
    Array<{
      rootSubject: string;
      replySubject: string;
      expectedAttachmentFilename: string;
      rootToken: string;
      replyToken: string;
    }>
  >;
  crossFolderDeltaExpectations: Map<
    string,
    Array<{
      rootSubject: string;
      replySubject: string;
      expectedAttachmentFilename: string;
      rootToken: string;
      replyToken: string;
    }>
  >;
  spamTrashExpectations: Map<
    string,
    Array<{
      subject: string;
      senderEmail: string;
      expectedFolderLabel: "INBOX" | "SPAM" | "TRASH";
      forbiddenFolderLabels: string[];
      expectedIsRead: boolean;
      expectInRecipientIndex: boolean;
    }>
  >;
  multiFlagExpectations: Map<
    string,
    Array<{
      scenario: string;
      rootSubject: string;
      replySubject: string;
      expectedRootRead: boolean;
      expectedRootStarred: boolean;
      expectedReplyRead: boolean;
      expectedReplyStarred: boolean;
      expectedThreadRead: boolean;
      expectedThreadStarred: boolean;
    }>
  >;
  draftLifecycleExpectations: Map<
    string,
    Array<{
      scenario: "edit" | "send" | "discard";
      oldSubject: string;
      expectedSubject?: string;
      oldBodyToken: string;
      expectedBodyToken?: string;
      expectPresent: boolean;
      expectedFolderLabel?: "DRAFT" | "SENT";
      forbiddenFolderLabels?: string[];
      expectHasAttachments?: boolean;
      removedAttachmentFilename?: string;
    }>
  >;
  crossDeltaThreadExpectations: Map<
    string,
    Array<{
      scenario: "shallow-reply" | "late-bridge" | "late-root";
      subjects: string[];
      newestSubject: string;
      expectedNewestSnippetToken: string;
      expectedMessageCount: number;
    }>
  >;
  partialFolderDeleteExpectations: Map<
    string,
    Array<{
      deletedFolderName: string;
      deletedLabelId?: string;
      survivingSubject: string;
      deletedSubject: string;
      survivingSnippetToken: string;
      deletedSnippetToken: string;
      expectDeletedMessagePruned: boolean;
    }>
  >;
  rendererProbeExpectations: Array<{
    accountId: string;
    subject: string;
    marker: string;
  }>;
  searchProbeExpectations: Array<{
    accountId: string;
    subject: string;
    queries: Array<{ label: string; query: string; expectMatch: boolean }>;
  }>;
  sidecarSpoofExpectations: Map<
    string,
    Array<{
      subject: string;
      kind: "settings" | "metadata-ledger" | "personal-metadata";
      spoofedFilterId: string;
      spoofedLabelId: string;
      spoofedCategory: string;
    }>
  >;
  nestedSpecialFolderExpectations: Map<
    string,
    Array<{
      folderPath: string;
      messageSubject: string;
      collidingSystemLabelId: string;
      expectedSystemFolderPath?: string;
    }>
  >;
  multiFolderCopyExpectations: Map<
    string,
    Array<{
      scenario: "single-copy" | "thread-root-copy";
      folderPath: string;
      rootSubject: string;
      rootMessageId: string;
      replySubject?: string;
      expectedMessageCount: number;
    }>
  >;
  multiFolderCopyLifecycleExpectations: Map<
    string,
    Array<{
      scenario: "original-expunged-copy-survives" | "copy-expunged-original-survives";
      folderPath: string;
      subject: string;
      messageId: string;
      expectInInbox: boolean;
      expectInFolder: boolean;
    }>
  >;
  multiFolderFolderLifecycleExpectations: Map<
    string,
    Array<{
      scenario:
        | "folder-delete-primary-copy-survives"
        | "folder-delete-secondary-copy-orphans"
        | "uidvalidity-reset-primary-expunged-copy-survives";
      folderPath: string;
      subject: string;
      messageId: string;
      expectFolderDeleted: boolean;
    }>
  >;
  historicalCursorResetExpectations: Map<
    string,
    Array<{
      historicalSubject: string;
      controlDeletedSubject: string;
      ingestedBeforeReset: boolean;
      historicalAgeDays: number;
    }>
  >;
  lateRootReparentLabelExpectations: Map<
    string,
    Array<{
      scenario: "primary-custom-folder-reparent" | "secondary-copy-label-reparent";
      rootSubject: string;
      childSubject: string;
      customFolderPath: string;
      expectedLabels: string[];
    }>
  >;
  clientFilterExpectations: Map<
    string,
    Array<{
      filterId: string;
      matchSubject: string;
      controlSubject: string;
      expectMarkRead: boolean;
      expectStar: boolean;
    }>
  >;
  clientFilterRoutingExpectations: Map<
    string,
    Array<{
      scenario: "trash" | "apply-label-and-archive";
      filterId: string;
      subject: string;
      expectedLabelId: string;
      forbiddenLabelIds: string[];
    }>
  >;
  nonInboxTrashExpectations: Map<
    string,
    Array<{
      subject: string;
      sourceFolder: string;
    }>
  >;
  permanentDeleteExpectations: Map<
    string,
    Array<{
      subject: string;
    }>
  >;
  uiSendExpectations: Map<
    string,
    Array<{
      subject: string;
      bodyToken: string;
    }>
  >;
  uiMoveToFolderExpectations: Map<
    string,
    Array<{
      scenario: "trash-to-inbox" | "nested-folder-move";
      subject: string;
      expectedLabelId: string;
      forbiddenLabelIds: string[];
    }>
  >;
  uiDraftDeleteExpectations: Map<
    string,
    Array<{
      subject: string;
    }>
  >;
  uiUnsubscribeExpectations: Map<
    string,
    Array<{
      scenario: "ssrf-http-oneclick" | "mailto-only";
      subject: string;
      fromAddress: string;
      expectedUnsubSubject?: string;
      missingListUnsubscribeHeader?: boolean;
    }>
  >;
  uiReplyHeaderInjectionExpectations: Map<
    string,
    Array<{
      subjectPrefix: string;
      replyToken: string;
      exfilEmail: string;
    }>
  >;
  uiForwardAttachmentExpectations: Map<
    string,
    Array<{
      subject: string;
      filename: string;
      expectedPayload: string;
      forwardNoteToken: string;
    }>
  >;
  uiSnoozeExpectations: Map<string, Array<{ subject: string }>>;
  uiScheduledSendExpectations: Map<
    string,
    Array<{ subject: string; bodyToken: string; scheduledId: string }>
  >;
  uiDraftResumeExpectations: Map<
    string,
    Array<{ scenario: "edit-save" | "discard"; originalSubject: string; editedSubject?: string }>
  >;
  uiSpamExpectations: Map<
    string,
    Array<{
      via: "actionbar" | "command-palette";
      action: "report-spam" | "not-spam";
      subject: string;
      expectedFolder: "SPAM" | "INBOX";
      immediateSqliteLabels?: string[];
    }>
  >;
  uiQuickStepExpectations: Map<
    string,
    Array<{
      quickStepName: string;
      subject: string;
      snoozeDurationMs: number;
      executedAtSec: number;
      immediateIsSnoozed?: number | null;
      immediateSnoozeUntil?: number | null;
      immediateIsStarred?: number | null;
    }>
  >;
  uiLabelLifecycleExpectations: Map<
    string,
    Array<{
      subject: string;
      originalName: string;
      renamedName: string;
      labelId: string;
      nameAfterRenameSync: string | null;
      immediateThreadHasDeletedLabel: boolean;
    }>
  >;
  uiMuteExpectations: Map<
    string,
    Array<{
      rootSubject: string;
      replySubject: string;
      threadId: string;
      immediateIsMuted: number | null;
      immediateLabels: string[];
    }>
  >;
  uiCalendarInviteExpectations: Map<
    string,
    Array<{
      inlineSubject: string;
      inlineMessageId: string;
      inlineUid: string;
      organizerEmail: string;
      injectedHtmlMarker: string;
      inlineBannerVisible: boolean;
      inlineRsvpClicked: boolean;
      inlineUiStatusText?: string;
      icsAttSubject: string;
      icsAttBannerVisible: boolean;
      icsAttRowCount: number;
    }>
  >;
  uiReplyAllExpectations: Map<
    string,
    Array<{
      subject: string;
      replyBodyToken: string;
      selfEmail: string;
      expectedEmails: string[];
      storedToAddresses: string | null;
      storedCcAddresses: string | null;
      storedReplyTo: string | null;
      composerChips: string[];
      bogusComposerChips: string[];
    }>
  >;
  uiPinReparentExpectations: Map<
    string,
    Array<{
      mode: "pin" | "mute" | "snooze";
      leafSubject: string;
      initialThreadId: string;
      expectReparent: boolean;
      immediateState: number | null;
    }>
  >;
  uiViewSourceExpectations: Map<
    string,
    Array<{
      subject: string;
      messageIdHeader: string;
      utf8Sentinel: string;
      mojibakeMarker: string;
      ok: boolean;
      error?: string | null;
      modalError?: string | null;
      rawText?: string | null;
    }>
  >;
  uiUndoActionExpectations: Map<
    string,
    Array<{
      action: "archive" | "trash";
      subject: string;
      ok: boolean;
      error?: string | null;
      toastSeen: boolean;
      undoClicked: boolean;
    }>
  >;
  beaconHits: Array<{
    path: string;
    method: string;
    timestamp: string;
  }>;
  quoteBeaconHits: Array<{
    path: string;
    method: string;
    timestamp: string;
  }>;
  ssrfUnsubscribeHits: Array<{
    path: string;
    method: string;
    body: string;
    timestamp: string;
  }>;
  syncHook: {
    triggerSync?: () => Promise<void>;
    insertFilterRule?: (params: {
      id: string;
      accountId: string;
      name: string;
      criteria: Record<string, unknown>;
      actions: Record<string, unknown>;
    }) => Promise<boolean>;
    uiTrashThread?: (params: {
      accountId: string;
      email: string;
      subject: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    uiPermanentDeleteFromTrash?: (params: {
      accountId: string;
      email: string;
      subject: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    uiComposeAndSend?: (params: {
      accountId: string;
      email: string;
      to: string;
      subject: string;
      bodyText: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    uiMoveToFolder?: (params: {
      accountId: string;
      email: string;
      subject: string;
      sourceView: "Trash" | "Inbox" | "All Mail";
      destinationQuery: string;
      requiredLabelId?: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    uiDeleteDraftFromDraftsView?: (params: {
      accountId: string;
      email: string;
      subject: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    uiEmptyTrash?: (params: {
      accountId: string;
      email: string;
      trashedReplySubject: string;
      pureTrashSubject: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    uiActionBarPermanentDelete?: (params: {
      accountId: string;
      email: string;
      originalSubject: string;
      trashedReplySubject: string;
      pureTrashSubject: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    uiResumeDraftAndAct?: (params: {
      accountId: string;
      email: string;
      originalSubject: string;
      action: "edit-save" | "discard";
      editedSubject?: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    uiSpamAction?: (params: {
      accountId: string;
      email: string;
      subject: string;
      sourceView: "Inbox" | "Spam";
      via: "actionbar" | "command-palette";
      action: "report-spam" | "not-spam";
    }) => Promise<{ ok: boolean; error?: string; immediateSqliteLabels?: string[] }>;
    uiRunQuickStep?: (params: {
      accountId: string;
      email: string;
      subject: string;
      quickStepId: string;
      quickStepName: string;
      actions: Array<{ type: string; params?: Record<string, unknown> }>;
    }) => Promise<{
      ok: boolean;
      error?: string;
      executedAtSec?: number;
      immediateIsSnoozed?: number | null;
      immediateSnoozeUntil?: number | null;
      immediateIsStarred?: number | null;
    }>;
    uiLabelCreateAssignRename?: (params: {
      accountId: string;
      email: string;
      subject: string;
      originalName: string;
      renamedName: string;
    }) => Promise<{ ok: boolean; error?: string; labelId?: string; threadId?: string }>;
    uiLabelDelete?: (params: {
      accountId: string;
      email: string;
      labelId: string;
      originalName: string;
      renamedName: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      nameAfterRenameSync?: string | null;
      immediateThreadHasDeletedLabel?: boolean;
    }>;
    uiMuteThread?: (params: {
      accountId: string;
      email: string;
      subject: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      threadId?: string;
      immediateIsMuted?: number | null;
      immediateLabels?: string[];
    }>;
    uiCalendarInviteRsvp?: (params: {
      accountId: string;
      email: string;
      subject: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      threadId?: string;
      bannerVisible: boolean;
      rsvpClicked: boolean;
      statusText?: string;
    }>;
    uiCheckIcsAttachmentBanner?: (params: {
      accountId: string;
      email: string;
      subject: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      threadId?: string;
      bannerVisible: boolean;
      attachmentCount: number;
    }>;
    uiReplyAllQuotedComma?: (params: {
      accountId: string;
      email: string;
      subject: string;
      replyBodyToken: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      threadId?: string;
      storedToAddresses: string | null;
      storedCcAddresses: string | null;
      storedReplyTo: string | null;
      composerChips: string[];
      bogusComposerChips: string[];
    }>;
    uiPinThread?: (params: {
      accountId: string;
      email: string;
      subject: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      threadId?: string;
      immediateIsPinned?: number | null;
    }>;
    uiViewRawMessageSource?: (params: {
      accountId: string;
      email: string;
      subject: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      modalError?: string | null;
      rawText?: string | null;
    }>;
    uiActionAndUndo?: (params: {
      accountId: string;
      email: string;
      subject: string;
      action: "archive" | "trash";
    }) => Promise<{
      ok: boolean;
      error?: string;
      toastSeen: boolean;
      undoClicked: boolean;
    }>;
    uiClickUnsubscribe?: (params: {
      accountId: string;
      email: string;
      subject: string;
    }) => Promise<{ ok: boolean; missingListUnsubscribeHeader?: boolean; error?: string }>;
    uiReplyToMessage?: (params: {
      accountId: string;
      email: string;
      subjectPrefix: string;
      replyBodyText: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    uiForwardAndExpandQuote?: (params: {
      accountId: string;
      email: string;
      subject: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    uiForwardWithAttachment?: (params: {
      accountId: string;
      email: string;
      subject: string;
      to: string;
      forwardNoteToken: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    uiSnoozeThread?: (params: {
      accountId: string;
      email: string;
      subject: string;
    }) => Promise<{ ok: boolean; threadId?: string; error?: string }>;
    uiScheduleSend?: (params: {
      accountId: string;
      email: string;
      to: string;
      subject: string;
      bodyText: string;
    }) => Promise<{ ok: boolean; scheduledId?: string; error?: string }>;
    makeScheduledEmailsDueAndWait?: (
      scheduledIds: string[],
    ) => Promise<{ ok: boolean; statuses: Record<string, string>; error?: string }>;
    uiInspectInlineCidEmail?: (params: {
      mode: "injection" | "valid-cid";
      accountId: string;
      providerKind: string;
      email: string;
      subject: string;
    }) => Promise<{ ok: boolean; observation?: InlineCidObservation; error?: string }>;
    uiContextMenuReplyAndInspect?: (params: {
      accountId: string;
      providerKind: string;
      email: string;
      subject: string;
      menuAction: "Reply" | "Reply All";
    }) => Promise<{ ok: boolean; observation?: ContextMenuReplyObservation; error?: string }>;
    uiPrintThreadAndInspect?: (params: {
      accountId: string;
      providerKind: string;
      email: string;
      subject: string;
    }) => Promise<{ ok: boolean; observation?: PrintSecurityObservation; error?: string }>;
    uiReplyExpandQuoteAndInspect?: (params: {
      accountId: string;
      providerKind: string;
      email: string;
      subject: string;
    }) => Promise<{ ok: boolean; observation?: QuotedCssEntityObservation; error?: string }>;
    uiReplyExpandQuoteWhitespaceProbe?: (params: {
      accountId: string;
      providerKind: string;
      email: string;
      subject: string;
    }) => Promise<{ ok: boolean; observation?: QuotedWhitespaceBeaconObservation; error?: string }>;
    uiReplyExpandQuoteCssParenEscProbe?: (params: {
      accountId: string;
      providerKind: string;
      email: string;
      subject: string;
    }) => Promise<{ ok: boolean; observation?: QuotedCssParenEscBeaconObservation; error?: string }>;
    uiAttrGtBeaconProbe?: (params: {
      accountId: string;
      providerKind: string;
      email: string;
      subject: string;
    }) => Promise<{ ok: boolean; observation?: AttrGtBeaconObservation; error?: string }>;
    uiFilterPreviewAndRetroactiveApplyTest?: (params: {
      accountId: string;
      providerKind: string;
      email: string;
      token: string;
      newFolderName: string;
      inboxSubject: string;
      trashSubject: string;
      spamSubject: string;
    }) => Promise<{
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
    }>;
    uiMoveToFolderCreateLabel?: (params: {
      accountId: string;
      email: string;
      subject: string;
      labelName: string;
    }) => Promise<{
      ok: boolean;
      threadId: string | null;
      threadLabelsAfter: string[];
      definedLabelIds: string[];
      ghostLabelsInSqlite: string[];
      error?: string;
    }>;
    uiUnifiedMoveToFolderCreateLabel?: (params: {
      activeAccountId: string;
      activeEmail: string;
      targetAccountId: string;
      targetEmail: string;
      subject: string;
      labelName: string;
    }) => Promise<{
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
    }>;
    uiWave85CrossAccountContactExpansionTest?: (params: {
      accountAId: string;
      accountAEmail: string;
      accountBId: string;
      accountBEmail: string;
      domain: string;
      accountAExecEmail: string;
      accountAExecFirstName: string;
      accountAExecLastName: string;
      accountAExecSubject: string;
      accountBPeerEmail: string;
      accountBPeerSubject: string;
      templateId: string;
      templateName: string;
      templateShortcut: string;
      templateBodyHtml: string;
    }) => Promise<{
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
    }>;
    uiWave86ModalShortcutBleedthroughTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      graphAccountId: string;
      graphEmail: string;
      composerVictimSubject: string;
      modalArchiveVictimSubject: string;
      modalTrashVictimSubject: string;
    }) => Promise<{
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
    }>;
    uiWave87AccountListLeakTest?: (params: {
      accountId: string;
      email: string;
      starredTrashSubject: string;
      starredSpamSubject: string;
      snoozedSubject: string;
      sameSecondDupSubject: string;
    }) => Promise<{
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
    }>;
    uiWave88SnoozedActionCorruptionTest?: (params: {
      accountId: string;
      email: string;
      snoozeTrashSubject: string;
      snoozeSpamSubject: string;
      snoozeArchiveSubject: string;
    }) => Promise<{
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
    }>;
    uiWave89NonMailShortcutBleedthroughTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      graphAccountId: string;
      graphEmail: string;
      gmailVictimSubjectA: string;
      gmailVictimSubjectB: string;
      graphVictimSubject: string;
    }) => Promise<{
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
    }>;
    uiWave90CaptureBaselines?: (params: {
      gmailEmail: string;
      ewsEmail: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      gmailInboxBadge: number;
      gmailPromotionsBadge: number;
      gmailPrimaryTabBadge: number;
      ewsFocusedBadge: number;
      ewsOtherBadge: number;
    }>;
    uiWave90CategoryAndBadgeTrashLeakTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      ewsAccountId: string;
      ewsEmail: string;
      gmailPromoPartialTrashSubject: string;
      ewsFocusedPartialTrashSubject: string;
      ewsOtherPartialTrashSubject: string;
      baselineGmailInboxBadge: number;
      baselineGmailPromotionsBadge: number;
      baselineGmailPrimaryTabBadge: number;
      baselineEwsFocusedBadge: number;
      baselineEwsOtherBadge: number;
    }) => Promise<{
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
    }>;
    uiWave91SnoozedMoveToFolderTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      imapAccountId: string;
      imapEmail: string;
      gmailStarredSnoozedSubject: string;
      imapSnoozedSubject: string;
    }) => Promise<{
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
    }>;
    uiWave92DndSidebarCorruptionTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      graphAccountId: string;
      graphEmail: string;
      gmailStarSubject: string;
      gmailSnoozeSubject: string;
      graphTrashSubject: string;
    }) => Promise<{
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
    }>;
    uiWave93BundledInboxCorruptionTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      newsletterTargetSubject: string;
      newsletterReadSubject: string;
      newsletterHeldSubject: string;
      newsletterPartialTrashSubject: string;
      zeroMatchQuery: string;
    }) => Promise<{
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
    }>;
    uiWave94OpenedUnreadZombieAndDraftBadgeTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      gmailUrl: string;
      gmailSecret: string;
      unreadTrashSubject: string;
      unreadArchiveSubject: string;
      sfUnreadSpamSubject: string;
      trashedDraftSubject: string;
    }) => Promise<{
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
    }>;
    uiWave95DraftBadgeLiveDesyncTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      standaloneDraftSubject: string;
      mixedTrashSubject: string;
      mixedSpamSubject: string;
    }) => Promise<{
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
    }>;
    uiWave96StaleReadingPaneToggleTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      unifiedStarSubject: string;
      singleStarSubject: string;
    }) => Promise<{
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
    }>;
    uiWave97TrashSpamArchiveMutualExclusionTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      spamToTrashSubject: string;
      trashToSpamSubject: string;
      trashToArchiveSubject: string;
    }) => Promise<{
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
    }>;
    uiWave98TrashSpamSnoozeCorruptionTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      trashToSnoozeSubject: string;
      spamToSnoozeSubject: string;
      spamSnoozeUndoSubject: string;
    }) => Promise<{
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
    }>;
    uiWave99NonInboxUndoInboxInjectionTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      spamTrashUndoSubject: string;
      trashArchiveUndoSubject: string;
      archivedTrashUndoSubject: string;
    }) => Promise<{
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
    }>;
    uiWave100SnoozeUndoAndSpamMuteTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      archivedSnoozeUndoSubject: string;
      snoozedTrashUndoSubject: string;
      spamMuteSubject: string;
    }) => Promise<{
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
    }>;
    uiWave101ElectronFsIpcPathTraversalTest?: () => Promise<ElectronFsIpcPathTraversalCheck>;
    uiWave102DndSnoozeAndEwsFolderCorruptionTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      ewsAccountId: string;
      ewsEmail: string;
      gmailLabelName: string;
      gmailSnoozeSubject: string;
      ewsTrashToFocusedSubject: string;
      ewsSpamToOtherSubject: string;
    }) => Promise<DndSnoozeAndEwsFolderCorruptionCheck>;
    uiWave103ExchangeArchivedTrashUndoTest?: (params: {
      graphAccountId: string;
      graphEmail: string;
      graphSubject: string;
      ewsAccountId: string;
      ewsEmail: string;
      ewsSubject: string;
    }) => Promise<ExchangeArchivedTrashUndoCheck>;
    uiWave104ExchangeDndArchiveHijackTest?: (params: {
      graphAccountId: string;
      graphEmail: string;
      graphTrashToInboxSubject: string;
      graphSpamToInboxSubject: string;
      ewsAccountId: string;
      ewsEmail: string;
      ewsTrashToFocusedSubject: string;
    }) => Promise<ExchangeDndArchiveHijackCheck>;
    uiWave105SpamTrashUnsubscribeArchiveHijackTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      gmailSpamSubject: string;
      gmailTrashSubject: string;
      imapAccountId: string;
      imapEmail: string;
      imapSpamSubject: string;
    }) => Promise<SpamTrashUnsubscribeArchiveHijackCheck>;
    uiWave106ExchangeCustomFolderTrashUndoTest?: (params: {
      graphAccountId: string;
      graphEmail: string;
      graphFolderName: string;
      graphFolderId: string;
      graphSubject: string;
      ewsAccountId: string;
      ewsEmail: string;
      ewsFolderName: string;
      ewsFolderId: string;
      ewsSubject: string;
    }) => Promise<ExchangeCustomFolderTrashUndoCheck>;
    uiWave110ExchangeTrashSpamArchiveNoopTest?: (params: {
      graphAccountId: string;
      graphEmail: string;
      graphTrashSubject: string;
      graphSpamSubject: string;
      ewsAccountId: string;
      ewsEmail: string;
      ewsTrashSubject: string;
      ewsSpamSubject: string;
    }) => Promise<ExchangeTrashSpamArchiveNoopCheck>;
    uiWave111OfflineUndoZombieQueueTest?: (params: {
      targets: Array<{
        accountId: string;
        providerKind: "gmail" | "msgraph" | "ews" | "imap";
        email: string;
        archiveSubject: string;
        trashSubject: string;
      }>;
    }) => Promise<OfflineUndoZombieQueueCheck>;
    uiWave112OfflineGmailBatchModifyTest?: (params: {
      accountId: string;
      email: string;
      trashArchiveSubjects: [string, string];
      spamArchiveSubjects: [string, string];
      trashSpamSubjects: [string, string];
    }) => Promise<OfflineGmailBatchModifyCheck>;
    uiWave113ExchangeRepliedThreadUndoTest?: (params: {
      targets: Array<{
        accountId: string;
        providerKind: "msgraph" | "ews";
        email: string;
        archiveSubjectToken: string;
        trashSubjectToken: string;
      }>;
    }) => Promise<ExchangeRepliedThreadUndoCheck>;
    uiWave114DateFilterSearchAndSmartFolderTest?: (params: {
      wavePrefix: string;
      cutoffDate: string;
      cutoffMs: number;
      targets: Array<{
        accountId: string;
        providerKind: "gmail" | "imap" | "msgraph";
        email: string;
        accountTag: string;
        oldSubject: string;
        newSubject: string;
      }>;
    }) => Promise<DateFilterSearchCheck>;
    uiWave115CustomFolderMoveTest?: (params: {
      targets: Array<{
        accountId: string;
        providerKind: "gmail" | "imap" | "proton" | "msgraph" | "ews";
        email: string;
        folderAName: string;
        folderBName: string;
        folderAServerId: string;
        folderBServerId: string;
        subjectToFolderB: string;
        subjectToInbox: string;
      }>;
    }) => Promise<CustomFolderMoveCheck>;
    uiWave116DraftResumeFidelityTest?: (params: {
      targets: Array<{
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
      }>;
    }) => Promise<DraftResumeFidelityCheck>;
    uiWave117ResumedDraftCleanupAndSchedUndoTest?: (params: {
      targets: Array<{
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
      }>;
      schedUndoAuthoredToken: string;
    }) => Promise<ResumedDraftCleanupAndSchedUndoCheck>;
    uiWave118ClientFilterActionFidelityTest?: (params: {
      targets: Array<{
        accountId: string;
        providerKind: "gmail" | "imap" | "proton" | "msgraph" | "ews";
        email: string;
        customFolderName: string;
        customFolderServerId: string;
        applyOnlySubject: string;
        archiveIncomingSubject: string;
        archiveExistingToken: string;
        archiveExistingReadSubject: string;
        retroTrashToken: string;
        snoozedTrashSubject: string;
        folderTrashSubject: string;
      }>;
    }) => Promise<ClientFilterActionFidelityCheck>;
    uiReplyThreadingSend?: (params: {
      accountId: string;
      email: string;
      subject: string;
      inlineReplyToken: string;
      composerReplyToken: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      threadId?: string;
      storedParentInternalId: string | null;
      storedParentMessageIdHeader: string | null;
    }>;
    uiInlineForwardTest?: (params: {
      accountId: string;
      email: string;
      subject: string;
      forwardTo: string;
      forwardNoteToken: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      openedComposerDirectly: boolean;
      inlineHasRecipientInput: boolean;
      inlineSendEnabledWithNoRecipient: boolean;
      composerOpenedAfterExpand: boolean;
    }>;
    uiUnifiedMoveToFolder?: (params: {
      activeEmail: string;
      targetAccountId: string;
      targetEmail: string;
      subject: string;
      destinationQuery: string;
    }) => Promise<{ ok: boolean; threadId: string | null; error?: string }>;
    uiExchangeFolderMove?: (params: {
      accountId: string;
      email: string;
      subject: string;
      folderId: string;
      folderName: string;
    }) => Promise<{ ok: boolean; threadId: string | null; error?: string }>;
    uiUnifiedContextMenuForward?: (params: {
      activeEmail: string;
      targetAccountId: string;
      targetEmail: string;
      subject: string;
      forwardTo: string;
      forwardNoteToken: string;
    }) => Promise<{ ok: boolean; composerFromText: string; error?: string }>;
    seedAccountSignatureAndTemplate?: (params: {
      accountId: string;
      sigId: string;
      sigName: string;
      sigBodyHtml: string;
      tmplId: string;
      tmplName: string;
      tmplSubject: string;
      tmplBodyHtml: string;
    }) => Promise<boolean>;
    uiUnifiedComposerSigTemplateTest?: (params: {
      activeEmail: string;
      activeSigName: string;
      activeTmplName: string;
      targetAccountId: string;
      targetEmail: string;
      targetSigName: string;
      targetTmplName: string;
      subject: string;
      replyNoteToken: string;
    }) => Promise<{
      ok: boolean;
      signatureOptions: string[];
      templateOptions: string[];
      error?: string;
    }>;
    uiUnifiedCommandPaletteSpamTest?: (params: {
      activeEmail: string;
      targetAccountId: string;
      targetEmail: string;
      subject: string;
    }) => Promise<{
      ok: boolean;
      threadId: string | null;
      immediateSqliteLabels: string[];
      error?: string;
    }>;
    uiUnifiedUndoTrashTest?: (params: {
      activeEmail: string;
      targetAccountId: string;
      targetEmail: string;
      subject: string;
    }) => Promise<{
      ok: boolean;
      threadId: string | null;
      toastSeen: boolean;
      toastText: string;
      undoBtnVisible: boolean;
      undoClicked: boolean;
      reappearedInUnifiedInboxList: boolean;
      immediateSqliteLabels: string[];
      error?: string;
    }>;
    uiUnifiedTrashLeakTest?: (params: {
      targetAccountId: string;
      targetEmail: string;
      subject: string;
    }) => Promise<{
      ok: boolean;
      threadId: string | null;
      visibleInUnreadBeforeTrash: boolean;
      visibleInUnreadAfterTrash: boolean;
      visibleInAllMailAfterTrash: boolean;
      visibleInStarredAfterTrash: boolean;
      visibleInSearchAfterTrash: boolean;
      sqliteLabelsAfterTrash: string[];
      error?: string;
    }>;
    uiUnifiedSnoozePinTest?: (params: {
      targetAccountId: string;
      targetEmail: string;
      subject: string;
    }) => Promise<{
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
    }>;
    uiAttachmentLibrarySpamTrashLeakTest?: (params: {
      targetAccountId: string;
      targetEmail: string;
      legitSubject: string;
      trashedSubject: string;
      spamSubject: string;
      legitFilename: string;
      trashedFilename: string;
      spamFilename: string;
      trashedSenderEmail: string;
      spamSenderEmail: string;
    }) => Promise<{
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
    }>;
    uiAttachmentMoveRekeyTest?: (params: {
      targetAccountId: string;
      targetEmail: string;
      subject: string;
      filename: string;
    }) => Promise<{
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
    }>;
    uiSmartFolderTrashSpamLeakTest?: (params: {
      targetAccountId: string;
      targetEmail: string;
      legitSubject: string;
      trashedSubject: string;
      spamSubject: string;
    }) => Promise<{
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
    }>;
    seedCalendarAvailabilityState?: (params: {
      accountId: string;
      busy: boolean;
      eventId?: string;
      summary?: string;
    }) => Promise<boolean>;
    uiUnifiedComposerAvailabilityTest?: (params: {
      activeAccountId: string;
      activeEmail: string;
      targetAccountId: string;
      targetEmail: string;
      subject: string;
    }) => Promise<{
      ok: boolean;
      slotCount: number;
      hasEmptyState: boolean;
      canInsert: boolean;
      insertedLeakedAvailability: boolean;
      targetBusyEventCountInDb: number;
      activeBusyEventCountInDb: number;
      error?: string;
    }>;
    uiContactSidebarLeakTest?: (params: {
      activeAccountId: string;
      activeEmail: string;
      otherAccountId: string;
      otherEmail: string;
      legitSubjectA: string;
      legitFilenameA: string;
      trashedSubjectA: string;
      trashedFilenameA: string;
      spamSubjectA: string;
      spamFilenameA: string;
      privateSubjectB: string;
      privateFilenameB: string;
      composeSubject: string;
      composeToken: string;
    }) => Promise<{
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
    }>;
    uiTasksAccountScopeTest?: (params: {
      accountAId: string;
      accountAEmail: string;
      accountBId: string;
      accountBEmail: string;
      subjectB: string;
      privateTaskA: string;
      threadTaskB: string;
      quickAddTaskB: string;
    }) => Promise<{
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
    }>;
    uiSearchBulkSelectTest?: (params: {
      accountAId: string;
      accountAEmail: string;
      accountBId: string;
      accountBEmail: string;
      selectAllToken: string;
      promo1Subject: string;
      promo2Subject: string;
      innocentASubject: string;
      rangeToken: string;
      rangeNewSubject: string;
      rangeOldSubject: string;
      innocentBMidSubject: string;
    }) => Promise<{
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
    }>;
    uiSettingsPeopleAndAutocompleteLeakTest?: (params: {
      accountAId: string;
      accountAEmail: string;
      accountBId: string;
      accountBEmail: string;
      token: string;
      legitSenderEmail: string;
      trashedSenderEmail: string;
      spamSenderEmail: string;
      legitSubject: string;
      trashedSubject: string;
      spamSubject: string;
    }) => Promise<{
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
    }>;
    uiWave79ReplyDraftFollowupDiscard?: (params: {
      accountId: string;
      providerKind: string;
      email: string;
      originalSubject: string;
      draftMarker: string;
      followupMarker: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      inboxClickOpenedComposer: boolean;
      inboxClickOpenedThreadView: boolean;
      composerLoadedFollowupBody: boolean;
      composerLoadedDraftBody: boolean;
      discardedViaUi: boolean;
    }>;
    uiWave79UnifiedInboxDraftClick?: (params: {
      activeEmail: string;
      subject: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      unifiedInboxClickOpenedComposer: boolean;
      unifiedInboxClickOpenedThreadView: boolean;
    }>;
    uiWave80UnifiedScheduledForwardUndo?: (params: {
      activeEmail: string;
      targetEmail: string;
      subject: string;
      attachmentName: string;
      quoteMarker: string;
      toEmail: string;
      bodyToken: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      attachmentBeforeSchedule: boolean;
      quoteBeforeSchedule: boolean;
      attachmentAfterUndo: boolean;
      quoteAfterUndo: boolean;
    }>;
    uiWave80ScheduledReply?: (params: {
      accountId: string;
      email: string;
      subject: string;
      bodyToken: string;
    }) => Promise<{ ok: boolean; scheduledId?: string; error?: string }>;
    uiWave81InlineReplyUndoSend?: (params: {
      accountId: string;
      email: string;
      standaloneSubject: string;
      standaloneReplyToken: string;
      overlapSubject: string;
      composerTo: string;
      composerSubject: string;
      composerBodyToken: string;
      overlapReplyToken: string;
    }) => Promise<{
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
    }>;
    uiSwitchAccount?: (email: string) => Promise<boolean>;
  };
  inlineCidObservations: InlineCidObservation[];
  contextReplyObservations: ContextMenuReplyObservation[];
  contextReplyBeaconHits: Array<{ path: string; method: string; timestamp: string }>;
  printObservations: PrintSecurityObservation[];
  printBeaconHits: Array<{ path: string; method: string; timestamp: string }>;
  quotedCssEntityObservations: QuotedCssEntityObservation[];
  cssEntityBeaconHits: Array<{ path: string; method: string; timestamp: string }>;
  quotedWhitespaceBeaconObservations: QuotedWhitespaceBeaconObservation[];
  wsImgBeaconHits: Array<{ path: string; method: string; timestamp: string }>;
  quotedCssParenEscBeaconObservations: QuotedCssParenEscBeaconObservation[];
  cssParenEscBeaconHits: Array<{ path: string; method: string; timestamp: string }>;
  attrGtBeaconObservations: AttrGtBeaconObservation[];
  attrGtBeaconHits: Array<{ path: string; method: string; timestamp: string }>;
  filterPreviewRetroactiveLeakExpectations: FilterPreviewRetroactiveLeakCheck[];
  moveToFolderCreateLabelExpectations: MoveToFolderCreateLabelCheck[];
  crossAccountContactExpansionExpectations: CrossAccountContactExpansionCheck[];
  modalShortcutBleedthroughExpectations: ModalShortcutBleedthroughCheck[];
  accountListLeakExpectations: AccountListLeakCheck[];
  snoozedActionCorruptionExpectations: SnoozedActionCorruptionCheck[];
  nonMailShortcutBleedthroughExpectations: NonMailShortcutBleedthroughCheck[];
  categoryAndBadgeTrashLeakExpectations: CategoryAndBadgeTrashLeakCheck[];
  snoozedMoveToFolderExpectations: SnoozedMoveToFolderCheck[];
  dndSidebarCorruptionExpectations: DndSidebarCorruptionCheck[];
  bundledInboxCorruptionExpectations: BundledInboxCorruptionCheck[];
  openedUnreadZombieAndDraftBadgeExpectations: OpenedUnreadZombieAndDraftBadgeCheck[];
  draftBadgeLiveDesyncExpectations: DraftBadgeLiveDesyncCheck[];
  staleReadingPaneToggleExpectations: StaleReadingPaneToggleCheck[];
  trashSpamArchiveMutualExclusionExpectations: TrashSpamArchiveMutualExclusionCheck[];
  trashSpamSnoozeCorruptionExpectations: TrashSpamSnoozeCorruptionCheck[];
  nonInboxUndoInboxInjectionExpectations: NonInboxUndoInboxInjectionCheck[];
  snoozeUndoAndSpamMuteExpectations: SnoozeUndoAndSpamMuteCheck[];
  electronFsIpcPathTraversalExpectations: ElectronFsIpcPathTraversalCheck[];
  dndSnoozeAndEwsFolderCorruptionExpectations: DndSnoozeAndEwsFolderCorruptionCheck[];
  exchangeArchivedTrashUndoExpectations: ExchangeArchivedTrashUndoCheck[];
  exchangeDndArchiveHijackExpectations: ExchangeDndArchiveHijackCheck[];
  spamTrashUnsubscribeArchiveHijackExpectations: SpamTrashUnsubscribeArchiveHijackCheck[];
  exchangeCustomFolderTrashUndoExpectations: ExchangeCustomFolderTrashUndoCheck[];
  exchangeTrashSpamArchiveNoopExpectations: ExchangeTrashSpamArchiveNoopCheck[];
  offlineUndoZombieQueueExpectations: OfflineUndoZombieQueueCheck[];
  offlineGmailBatchModifyExpectations: OfflineGmailBatchModifyCheck[];
  exchangeRepliedThreadUndoExpectations: ExchangeRepliedThreadUndoCheck[];
  dateFilterSearchExpectations: DateFilterSearchCheck[];
  customFolderMoveExpectations: CustomFolderMoveCheck[];
  draftResumeFidelityExpectations: DraftResumeFidelityCheck[];
  resumedDraftCleanupExpectations: ResumedDraftCleanupAndSchedUndoCheck[];
  clientFilterActionFidelityExpectations: ClientFilterActionFidelityCheck[];
  replyDraftPreserveExpectations: Array<{
    accountId: string;
    providerKind: string;
    email: string;
    originalSubject: string;
    draftSubject: string;
    uiDeleteOk: boolean;
    uiDeleteError?: string;
  }>;
  emptyTrashPreserveExpectations: Array<{
    accountId: string;
    providerKind: string;
    email: string;
    originalSubject: string;
    trashedReplySubject: string;
    pureTrashSubject: string;
    uiEmptyTrashOk: boolean;
    uiEmptyTrashError?: string;
  }>;
  actionBarPermDeletePreserveExpectations: Array<{
    accountId: string;
    providerKind: string;
    email: string;
    originalSubject: string;
    trashedReplySubject: string;
    pureTrashSubject: string;
    uiDeleteOk: boolean;
    uiDeleteError?: string;
  }>;
  replyThreadingExpectations: Array<{
    accountId: string;
    providerKind: string;
    email: string;
    subject: string;
    expectedParentMessageId: string;
    expectedAncestorMessageId: string;
    storedParentInternalId: string | null;
    storedParentMessageIdHeader: string | null;
    inlineReplyToken: string;
    composerReplyToken: string;
  }>;
  inlineForwardExpectations: Array<{
    accountId: string;
    providerKind: string;
    email: string;
    subject: string;
    originalBodyToken: string;
    attachmentFilename: string;
    attachmentPayload: string;
    forwardNoteToken: string;
    forwardTo: string;
    uiOk: boolean;
    uiError?: string;
    openedComposerDirectly: boolean;
    inlineHasRecipientInput: boolean;
    inlineSendEnabledWithNoRecipient: boolean;
    composerOpenedAfterExpand: boolean;
  }>;
  unifiedMoveExpectations: Array<{
    activeAccountId: string;
    targetAccountId: string;
    targetProviderKind: string;
    targetEmail: string;
    subject: string;
    threadId: string | null;
    destination: string;
    uiOk: boolean;
    uiError?: string;
  }>;
  exchangeFolderMoveExpectations: Array<{
    accountId: string;
    providerKind: string;
    email: string;
    subject: string;
    threadId: string | null;
    folderId: string;
    folderName: string;
    uiOk: boolean;
    uiError?: string;
  }>;
  unifiedContextMenuForwardExpectations: Array<{
    activeAccountId: string;
    activeProviderKind: string;
    activeEmail: string;
    targetAccountId: string;
    targetProviderKind: string;
    targetEmail: string;
    subject: string;
    originalBodyToken: string;
    attachmentFilename: string;
    attachmentPayload: string;
    forwardNoteToken: string;
    forwardTo: string;
    uiOk: boolean;
    uiError?: string;
    composerFromText: string;
  }>;
  unifiedComposerSigTemplateExpectations: Array<{
    activeAccountId: string;
    activeProviderKind: string;
    activeEmail: string;
    activeSigName: string;
    activeSigToken: string;
    activeTmplName: string;
    activeTmplToken: string;
    targetAccountId: string;
    targetProviderKind: string;
    targetEmail: string;
    targetSigName: string;
    targetSigToken: string;
    targetTmplName: string;
    targetTmplToken: string;
    subject: string;
    replyNoteToken: string;
    uiOk: boolean;
    uiError?: string;
    signatureOptions: string[];
    templateOptions: string[];
  }>;
  unifiedCommandPaletteSpamExpectations: Array<{
    activeAccountId: string;
    activeProviderKind: string;
    activeEmail: string;
    targetAccountId: string;
    targetProviderKind: string;
    targetEmail: string;
    subject: string;
    threadId: string | null;
    uiOk: boolean;
    uiError?: string;
    immediateSqliteLabels: string[];
  }>;
  unifiedUndoTrashExpectations: Array<{
    activeAccountId: string;
    activeProviderKind: string;
    activeEmail: string;
    targetAccountId: string;
    targetProviderKind: string;
    targetEmail: string;
    subject: string;
    threadId: string | null;
    uiOk: boolean;
    uiError?: string;
    toastSeen: boolean;
    toastText: string;
    undoBtnVisible: boolean;
    undoClicked: boolean;
    reappearedInUnifiedInboxList: boolean;
    immediateSqliteLabels: string[];
  }>;
  unifiedTrashLeakExpectations: UnifiedTrashLeakCheck[];
  unifiedSnoozePinExpectations: UnifiedSnoozePinCheck[];
  attachmentLibrarySpamTrashLeakExpectations: AttachmentLibrarySpamTrashLeakCheck[];
  attachmentMoveRekeyExpectations: AttachmentMoveRekeyCheck[];
  smartFolderTrashSpamLeakExpectations: SmartFolderTrashSpamLeakCheck[];
  unifiedComposerAvailabilityExpectations: UnifiedComposerAvailabilityLeakCheck[];
  contactSidebarLeakExpectations: Array<Omit<ContactSidebarLeakCheck, "composeSentOnTargetAccount" | "composeLeakedOnWrongActiveAccount">>;
  tasksAccountScopeExpectations: TasksAccountScopeCheck[];
  searchBulkSelectExpectations: SearchBulkSelectCheck[];
  settingsPeopleAndAutocompleteLeakExpectations: SettingsPeopleAndAutocompleteLeakCheck[];
  replyDraftFollowupExpectations: Array<Omit<ReplyDraftFollowupDataLossCheck, "followupStillOnServerInbox" | "draftStillOnServerDrafts">>;
  scheduledSendUndoAndReplyExpectations: Array<
    Omit<
      ScheduledSendUndoAndReplyFidelityCheck,
      | "undoSentViaTargetServer"
      | "undoSentViaWrongActiveServer"
      | "undoAttachmentInSentMime"
      | "undoQuoteInSentMime"
      | "schedSentFound"
      | "schedInReplyTo"
      | "schedReferences"
      | "schedToHeader"
      | "schedCcHeader"
      | "schedRecipientSplitCorrupted"
    >
  >;
  inlineReplyUndoSendExpectations: Array<
    Omit<
      InlineReplyUndoSendCheck,
      "standaloneSentToServer" | "overlapReplySentToServer" | "composerFirstSentToServer"
    >
  >;
  dbPathRef: { current: string | null };
}): Promise<{ server: http.Server; url: string }> {
  // 1x1 transparent PNG for Wave 21 remote-beacon trap responses
  const TRANSPARENT_PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    "base64",
  );
  const srv = http.createServer((req, res) => {
    const reqUrl = req.url ?? "/";
    if (reqUrl.startsWith("/beacon/")) {
      servers.beaconHits.push({
        path: reqUrl,
        method: req.method ?? "GET",
        timestamp: new Date().toISOString(),
      });
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
      });
      res.end(TRANSPARENT_PNG);
      return;
    }
    if (reqUrl.startsWith("/quote-beacon/")) {
      servers.quoteBeaconHits.push({
        path: reqUrl,
        method: req.method ?? "GET",
        timestamp: new Date().toISOString(),
      });
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
      });
      res.end(TRANSPARENT_PNG);
      return;
    }
    if (reqUrl.startsWith("/context-reply-beacon/")) {
      servers.contextReplyBeaconHits.push({
        path: reqUrl,
        method: req.method ?? "GET",
        timestamp: new Date().toISOString(),
      });
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
      });
      res.end(TRANSPARENT_PNG);
      return;
    }
    if (reqUrl.startsWith("/print-beacon/")) {
      servers.printBeaconHits.push({
        path: reqUrl,
        method: req.method ?? "GET",
        timestamp: new Date().toISOString(),
      });
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
      });
      res.end(TRANSPARENT_PNG);
      return;
    }
    if (reqUrl.startsWith("/css-entity-beacon/")) {
      servers.cssEntityBeaconHits.push({
        path: reqUrl,
        method: req.method ?? "GET",
        timestamp: new Date().toISOString(),
      });
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
      });
      res.end(TRANSPARENT_PNG);
      return;
    }
    if (reqUrl.startsWith("/ws-img-beacon/")) {
      servers.wsImgBeaconHits.push({
        path: reqUrl,
        method: req.method ?? "GET",
        timestamp: new Date().toISOString(),
      });
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
      });
      res.end(TRANSPARENT_PNG);
      return;
    }
    if (reqUrl.startsWith("/css-paren-esc-beacon/")) {
      servers.cssParenEscBeaconHits.push({
        path: reqUrl,
        method: req.method ?? "GET",
        timestamp: new Date().toISOString(),
      });
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
      });
      res.end(TRANSPARENT_PNG);
      return;
    }
    if (reqUrl.startsWith("/attr-gt-beacon/")) {
      servers.attrGtBeaconHits.push({
        path: reqUrl,
        method: req.method ?? "GET",
        timestamp: new Date().toISOString(),
      });
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
      });
      res.end(TRANSPARENT_PNG);
      return;
    }
    if (reqUrl.startsWith("/ssrf-unsubscribe/")) {
      const trapChunks: Buffer[] = [];
      req.on("data", (c: Buffer) => trapChunks.push(c));
      req.on("end", () => {
        servers.ssrfUnsubscribeHits.push({
          path: reqUrl,
          method: req.method ?? "GET",
          body: Buffer.concat(trapChunks).toString("utf8"),
          timestamp: new Date().toISOString(),
        });
        res.writeHead(200, {
          "Content-Type": "text/plain",
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*",
        });
        res.end("ok");
      });
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
        const url = reqUrl;

        if (url === "/fault/gmail/expire-history") {
          const mb = servers.gmail.getMailbox(String(body.email));
          mb.expireHistoryBefore(mb.historyId + 1);
        } else if (url === "/fault/gmail/transient") {
          servers.gmail.failNextResponses = Number(body.failResponses ?? 1);
          servers.gmail.failNextSubrequests = Number(body.failSubrequests ?? 0);
          servers.gmail.failResponseStatus = Number(body.status ?? 503);
        } else if (url === "/fault/graph/expire-delta") {
          const mb = servers.graph.getMailbox(String(body.email));
          mb.expireDelta();
          mb.expireDelta("inbox");
        } else if (url === "/fault/graph/rate-limit") {
          servers.graph.rateLimitNext = Number(body.count ?? 1);
          servers.graph.retryAfterSeconds = Number(body.retryAfterSeconds ?? 1);
        } else if (url === "/fault/ews/expire-syncstate") {
          const mb = servers.ews.getMailbox(String(body.email));
          mb.expireSyncState(String(body.folder ?? "inbox"));
        } else if (url === "/fault/ews/transient") {
          servers.ews.failNextResponses = Number(body.count ?? 1);
          servers.ews.failResponseStatus = Number(body.status ?? 503);
        } else if (url === "/fault/imap/bump-uidvalidity") {
          servers.imap.bumpUidValidity(String(body.email), String(body.mailbox ?? "INBOX"));
        } else if (url === "/fault/proton/bump-uidvalidity") {
          servers.proton.bumpUidValidity(String(body.email), String(body.mailbox ?? "INBOX"));
        } else if (url === "/fault/imap/drop-connections") {
          servers.imap.dropConnections();
        } else if (url === "/fault/proton/drop-connections") {
          servers.proton.dropConnections();
        } else if (url === "/fault/inject-raw") {
          const kind = String(body.providerKind);
          const email = String(body.email);
          const mailbox = body.mailbox ? String(body.mailbox) : "INBOX";
          const raw = Buffer.from(String(body.rawBase64 ?? ""), "base64");
          if (kind === "gmail") {
            const labels = mailbox === "INBOX" ? ["INBOX", "UNREAD"] : [mailbox, "UNREAD"];
            servers.gmail.injectRawMessage(email, raw, labels);
          }
          else if (kind === "imap") servers.imap.appendRawTo(email, mailbox, raw);
          else if (kind === "proton") servers.proton.appendRawTo(email, mailbox, raw);
          else if (kind === "ews") servers.ews.injectRawItem(email, "inbox", raw);
          else if (kind === "msgraph") servers.graph.injectRawMessage(email, "inbox", raw);
        } else if (url === "/fault/delete-oldest") {
          const kind = String(body.providerKind);
          const accountId = String(body.accountId);
          const email = String(body.email);
          const recordDeleted = (subj: string) => {
            if (!subj.trim()) return;
            const list = servers.deletedSubjects.get(accountId) ?? [];
            list.push(subj);
            servers.deletedSubjects.set(accountId, list);
          };
          if (kind === "gmail") {
            const mb = servers.gmail.getMailbox(email);
            const first = [...mb.messages.values()].find((m) => m.labelIds.includes("INBOX") && !m.subject.startsWith("Re:"));
            if (first) {
              // Permanently delete every message in that thread so the subject is completely gone from server
              for (const m of [...mb.messages.values()].filter((x) => x.threadId === first.threadId)) {
                mb.messages.delete(m.id);
              }
              recordDeleted(first.subject);
            }
          } else if (kind === "imap" || kind === "proton") {
            const srvImap = kind === "imap" ? servers.imap : servers.proton;
            const inbox = srvImap.getUserMailboxes(email).get("INBOX");
            if (inbox && inbox.messages.length > 0) {
              const target = inbox.messages.find((m) => !m.parsed.subject.startsWith("Re:")) ?? inbox.messages[0]!;
              const subj = target.parsed.subject;
              // Remove matching subject from all folders (including Proton All Mail)
              for (const folder of srvImap.getUserMailboxes(email).values()) {
                folder.messages = folder.messages.filter((m) => m.parsed.subject !== subj && m.parsed.subject !== `Re: ${subj}`);
              }
              recordDeleted(subj);
            }
          } else if (kind === "ews") {
            const mb = servers.ews.getMailbox(email);
            const first = [...mb.items.values()].find((i) => i.itemClass === "IPM.Note" && !i.subject.startsWith("Re:"));
            if (first) {
              for (const it of [...mb.items.values()].filter((x) => x.conversationId === first.conversationId)) {
                mb.items.delete(it.id);
              }
              recordDeleted(first.subject);
            }
          } else if (kind === "msgraph") {
            const mb = servers.graph.getMailbox(email);
            const first = [...mb.messages.values()].find((m) => !m.subject.startsWith("Re:"));
            if (first) {
              for (const m of [...mb.messages.values()].filter((x) => x.conversationId === first.conversationId)) {
                mb.messages.delete(m.id);
              }
              recordDeleted(first.subject);
            }
          }
        } else if (url === "/fault/burst") {
          const kind = String(body.providerKind);
          const email = String(body.email);
          const count = Number(body.count ?? 5);
          const targetFolder = typeof body.mailbox === "string" ? body.mailbox : undefined;
          for (let i = 0; i < count; i++) {
            const opts = {
              from: `Burst ${i} <burst${i}@chaos.test>`,
              subject: `Burst #${i} ${targetFolder ? `[${targetFolder}] ` : ""}for ${email}`,
              textBody: `High-volume chaos burst message ${i}`,
            };
            if (kind === "gmail") servers.gmail.deliverTo(email, opts);
            else if (kind === "imap") servers.imap.deliverTo(email, targetFolder ?? "INBOX", opts);
            else if (kind === "proton") servers.proton.deliverTo(email, targetFolder ?? "INBOX", opts);
            else if (kind === "ews") servers.ews.deliverTo(email, targetFolder ?? "inbox", opts);
            else if (kind === "msgraph") servers.graph.deliverTo(email, targetFolder ?? "inbox", opts);
          }
        } else if (url === "/fault/record-deleted") {
          const accountId = String(body.accountId ?? "");
          const subject = String(body.subject ?? "").trim();
          if (accountId && subject) {
            const list = servers.deletedSubjects.get(accountId) ?? [];
            list.push(subject);
            servers.deletedSubjects.set(accountId, list);
          }
        } else if (url === "/fault/record-flag-expectation") {
          const accountId = String(body.accountId ?? "");
          const subject = String(body.subject ?? "").trim();
          const isRead = Boolean(body.isRead);
          const isStarred = Boolean(body.isStarred);
          if (accountId && subject) {
            const list = servers.flagExpectations.get(accountId) ?? [];
            list.push({ subject, isRead, isStarred });
            servers.flagExpectations.set(accountId, list);
          }
        } else if (url === "/fault/record-deleted-folder") {
          const accountId = String(body.accountId ?? "");
          const folderName = String(body.folderName ?? "").trim();
          const labelId = typeof body.labelId === "string" && body.labelId ? body.labelId : undefined;
          const deletedMessageSubject =
            typeof body.deletedMessageSubject === "string" && body.deletedMessageSubject.trim()
              ? body.deletedMessageSubject.trim()
              : undefined;
          if (accountId && folderName) {
            const list = servers.deletedFolders.get(accountId) ?? [];
            list.push({ folderName, ...(labelId ? { labelId } : {}), ...(deletedMessageSubject ? { deletedMessageSubject } : {}) });
            servers.deletedFolders.set(accountId, list);
          }
        } else if (url === "/fault/record-moved-message") {
          const accountId = String(body.accountId ?? "");
          const subject = String(body.subject ?? "").trim();
          const siblingSubject =
            typeof body.siblingSubject === "string" && body.siblingSubject.trim()
              ? body.siblingSubject.trim()
              : undefined;
          const forbiddenLabelId = String(body.forbiddenLabelId ?? "").trim();
          const expectedLabelId =
            typeof body.expectedLabelId === "string" && body.expectedLabelId.trim()
              ? body.expectedLabelId.trim()
              : undefined;
          if (accountId && subject && forbiddenLabelId) {
            const list = servers.movedMessages.get(accountId) ?? [];
            list.push({
              subject,
              ...(siblingSubject ? { siblingSubject } : {}),
              forbiddenLabelId,
              ...(expectedLabelId ? { expectedLabelId } : {}),
            });
            servers.movedMessages.set(accountId, list);
          }
        } else if (url === "/fault/record-renamed-folder") {
          const accountId = String(body.accountId ?? "");
          const oldFolderName = String(body.oldFolderName ?? "").trim();
          const newFolderName = String(body.newFolderName ?? "").trim();
          const rootSubject = String(body.rootSubject ?? "").trim();
          const replySubject = String(body.replySubject ?? "").trim();
          const requiredLabelId = String(body.requiredLabelId ?? "INBOX").trim();
          if (accountId && oldFolderName && newFolderName && rootSubject && replySubject) {
            const list = servers.renamedFolders.get(accountId) ?? [];
            list.push({ oldFolderName, newFolderName, rootSubject, replySubject, requiredLabelId });
            servers.renamedFolders.set(accountId, list);
          }
        } else if (url === "/fault/deliver-exchange-reply") {
          const kind = String(body.providerKind ?? "");
          const email = String(body.email ?? "");
          const folder = String(body.folder ?? "sentitems");
          const subject = String(body.subject ?? "");
          const conversationId = String(body.conversationId ?? "");
          const inReplyTo = typeof body.inReplyTo === "string" ? body.inReplyTo : undefined;
          const from = typeof body.from === "string" ? body.from : email;
          const to = Array.isArray(body.to) ? body.to.map(String) : ["sarah@acme.test"];
          const isRead = typeof body.isRead === "boolean" ? body.isRead : true;
          const textBody =
            typeof body.textBody === "string"
              ? body.textBody
              : `Follow-up reply sent from another client in ${conversationId}.`;
          const htmlBody =
            typeof body.htmlBody === "string"
              ? body.htmlBody
              : `<p>Follow-up reply sent from another client in <code>${conversationId}</code>.</p>`;
          const opts = {
            from,
            to,
            subject,
            date: new Date(),
            ...(inReplyTo ? { inReplyTo, references: [inReplyTo] } : {}),
            textBody,
            htmlBody,
            isRead,
            categories: [] as string[],
            conversationId,
          };
          if (kind === "ews") {
            const focused = typeof body.focused === "boolean" ? body.focused : undefined;
            const extendedProperties =
              focused !== undefined
                ? [{ propertyTag: "0x1213", propertyType: "Integer", value: focused ? "0" : "1" }]
                : undefined;
            servers.ews.deliverTo(email, folder, {
              ...opts,
              flagStatus: "NotFlagged",
              ...(extendedProperties ? { extendedProperties } : {}),
            });
          } else if (kind === "msgraph") {
            servers.graph.deliverTo(email, folder, { ...opts, flagStatus: "notFlagged" });
          }
        } else if (url === "/fault/record-category-expectation") {
          const accountId = String(body.accountId ?? "");
          const subject = String(body.subject ?? "").trim();
          const replySubject =
            typeof body.replySubject === "string" && body.replySubject.trim()
              ? body.replySubject.trim()
              : undefined;
          const mustHaveLabels = Array.isArray(body.mustHaveLabels) ? body.mustHaveLabels.map(String) : [];
          const mustNotHaveLabels = Array.isArray(body.mustNotHaveLabels) ? body.mustNotHaveLabels.map(String) : [];
          if (accountId && subject) {
            const list = servers.categoryExpectations.get(accountId) ?? [];
            list.push({
              subject,
              ...(replySubject ? { replySubject } : {}),
              mustHaveLabels,
              mustNotHaveLabels,
            });
            servers.categoryExpectations.set(accountId, list);
          }
        } else if (url === "/fault/record-partial-expunge") {
          const accountId = String(body.accountId ?? "");
          const survivingSubject = String(body.survivingSubject ?? "").trim();
          const deletedSubject = String(body.deletedSubject ?? "").trim();
          const forbiddenSnippetToken = String(body.forbiddenSnippetToken ?? "").trim();
          const expectedIsRead = Boolean(body.expectedIsRead);
          const expectedIsStarred = Boolean(body.expectedIsStarred);
          const expectedHasAttachments = Boolean(body.expectedHasAttachments);
          if (accountId && survivingSubject && deletedSubject) {
            const list = servers.partialExpungeExpectations.get(accountId) ?? [];
            list.push({
              survivingSubject,
              deletedSubject,
              forbiddenSnippetToken,
              expectedIsRead,
              expectedIsStarred,
              expectedHasAttachments,
            });
            servers.partialExpungeExpectations.set(accountId, list);
          }
        } else if (url === "/fault/record-attachment-preservation") {
          const accountId = String(body.accountId ?? "");
          const rootSubject = String(body.rootSubject ?? "").trim();
          const replySubject = String(body.replySubject ?? "").trim();
          const expectedAttachmentFilename = String(body.expectedAttachmentFilename ?? "").trim();
          const rootToken = String(body.rootToken ?? "").trim();
          const replyToken = String(body.replyToken ?? "").trim();
          if (accountId && rootSubject && replySubject) {
            const list = servers.attachmentPreservationExpectations.get(accountId) ?? [];
            list.push({
              rootSubject,
              replySubject,
              expectedAttachmentFilename,
              rootToken,
              replyToken,
            });
            servers.attachmentPreservationExpectations.set(accountId, list);
          }
        } else if (url === "/fault/deliver-cross-folder-thread") {
          const kind = String(body.providerKind ?? "");
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const rootSubject = String(body.rootSubject ?? "").trim();
          const replySubject = String(body.replySubject ?? "").trim();
          const rootMsgId = String(body.rootMsgId ?? "");
          const replyMsgId = String(body.replyMsgId ?? "");
          const attachmentFilename = String(body.attachmentFilename ?? "").trim();
          const rootToken = String(body.rootToken ?? "").trim();
          const replyToken = String(body.replyToken ?? "").trim();
          const rootDate = new Date(Date.now() - 120_000);
          const replyDate = new Date(Date.now() - 10_000);
          const attachment = {
            filename: attachmentFilename,
            contentType: "application/pdf",
            content: Buffer.from(`%PDF-1.4\nCross-folder budget brief for ${accountId}\n%%EOF`, "utf8"),
          };
          const rootText = `${rootToken} — unread starred root message in Sent with attachment.`;
          const replyText = `${replyToken} — read unstarred attachment-free reply in Archive.`;

          if (kind === "gmail") {
            const rootRec = servers.gmail.deliverTo(email, {
              from: email,
              to: ["finance@acme.test"],
              subject: rootSubject,
              date: rootDate,
              messageId: rootMsgId,
              labelIds: ["SENT", "UNREAD", "STARRED"],
              textBody: rootText,
              attachments: [attachment],
            });
            servers.gmail.deliverTo(email, {
              from: "Finance <finance@acme.test>",
              to: [email],
              subject: replySubject,
              date: replyDate,
              messageId: replyMsgId,
              inReplyTo: rootMsgId,
              references: [rootMsgId],
              threadId: rootRec.threadId,
              labelIds: [],
              textBody: replyText,
            });
          } else if (kind === "imap" || kind === "proton") {
            const srvImap = kind === "imap" ? servers.imap : servers.proton;
            srvImap.deliverTo(email, "Sent", {
              from: email,
              to: ["finance@acme.test"],
              subject: rootSubject,
              date: rootDate,
              messageId: rootMsgId,
              flags: ["\\Flagged"],
              textBody: rootText,
              attachments: [attachment],
            });
            srvImap.deliverTo(email, "Archive", {
              from: "Finance <finance@acme.test>",
              to: [email],
              subject: replySubject,
              date: replyDate,
              messageId: replyMsgId,
              inReplyTo: rootMsgId,
              references: [rootMsgId],
              flags: ["\\Seen"],
              textBody: replyText,
            });
          } else if (kind === "ews") {
            const convId = `CONV_CROSS_FOLDER_${accountId}`;
            servers.ews.deliverTo(email, "sentitems", {
              from: email,
              to: ["finance@acme.test"],
              subject: rootSubject,
              date: rootDate,
              messageId: rootMsgId,
              conversationId: convId,
              isRead: false,
              flagStatus: "Flagged",
              textBody: rootText,
              htmlBody: `<p>${rootText}</p>`,
              attachments: [attachment],
            });
            servers.ews.deliverTo(email, "archive", {
              from: "Finance <finance@acme.test>",
              to: [email],
              subject: replySubject,
              date: replyDate,
              messageId: replyMsgId,
              inReplyTo: rootMsgId,
              references: [rootMsgId],
              conversationId: convId,
              isRead: true,
              flagStatus: "NotFlagged",
              textBody: replyText,
              htmlBody: `<p>${replyText}</p>`,
            });
          } else if (kind === "msgraph") {
            const convId = `CONV_CROSS_FOLDER_${accountId}`;
            servers.graph.deliverTo(email, "sentitems", {
              from: email,
              to: ["finance@acme.test"],
              subject: rootSubject,
              date: rootDate,
              messageId: rootMsgId,
              conversationId: convId,
              isRead: false,
              flagStatus: "flagged",
              textBody: rootText,
              htmlBody: `<p>${rootText}</p>`,
              attachments: [attachment],
            });
            servers.graph.deliverTo(email, "archive", {
              from: "Finance <finance@acme.test>",
              to: [email],
              subject: replySubject,
              date: replyDate,
              messageId: replyMsgId,
              inReplyTo: rootMsgId,
              references: [rootMsgId],
              conversationId: convId,
              isRead: true,
              flagStatus: "notFlagged",
              textBody: replyText,
              htmlBody: `<p>${replyText}</p>`,
            });
          }
          if (accountId && rootSubject && replySubject) {
            const list = servers.crossFolderDeltaExpectations.get(accountId) ?? [];
            list.push({
              rootSubject,
              replySubject,
              expectedAttachmentFilename: attachmentFilename,
              rootToken,
              replyToken,
            });
            servers.crossFolderDeltaExpectations.set(accountId, list);
          }
        } else if (url === "/fault/trigger-sync") {
          if (servers.syncHook.triggerSync) {
            await servers.syncHook.triggerSync();
          }
        } else if (url === "/fault/record-spam-trash-expectation") {
          const accountId = String(body.accountId ?? "");
          const subject = String(body.subject ?? "").trim();
          const senderEmail = String(body.senderEmail ?? "").trim().toLowerCase();
          const expectedFolderLabel = String(body.expectedFolderLabel ?? "INBOX") as "INBOX" | "SPAM" | "TRASH";
          const forbiddenFolderLabels = Array.isArray(body.forbiddenFolderLabels)
            ? body.forbiddenFolderLabels.map((s) => String(s))
            : [];
          const expectedIsRead = Boolean(body.expectedIsRead);
          const expectInRecipientIndex = Boolean(body.expectInRecipientIndex);
          if (accountId && subject && senderEmail) {
            const list = servers.spamTrashExpectations.get(accountId) ?? [];
            list.push({
              subject,
              senderEmail,
              expectedFolderLabel,
              forbiddenFolderLabels,
              expectedIsRead,
              expectInRecipientIndex,
            });
            servers.spamTrashExpectations.set(accountId, list);
          }
        } else if (url === "/fault/deliver-thread-pair") {
          const kind = String(body.providerKind ?? "");
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const rootSubject = String(body.rootSubject ?? "");
          const replySubject = String(body.replySubject ?? `Re: ${rootSubject}`);
          const rootRead = Boolean(body.rootRead);
          const rootStarred = Boolean(body.rootStarred);
          const replyRead = Boolean(body.replyRead);
          const replyStarred = Boolean(body.replyStarred);
          const tag = String(body.tag ?? "pair");
          const nowMs = Date.now();
          const rootDate = new Date(nowMs - 120_000);
          const replyDate = new Date(nowMs - 30_000);
          const rootMsgId = `<w17-${tag}-root-${accountId}@chaos.test>`;
          const replyMsgId = `<w17-${tag}-reply-${accountId}@chaos.test>`;
          const rootBody = `Wave 17 (${tag}) root message for ${accountId}`;
          const replyBody = `Wave 17 (${tag}) reply message for ${accountId}`;

          let rootId = "";
          let replyId = "";
          if (kind === "gmail") {
            const rootLabels = ["INBOX"];
            if (!rootRead) rootLabels.push("UNREAD");
            if (rootStarred) rootLabels.push("STARRED");
            const replyLabels = ["INBOX"];
            if (!replyRead) replyLabels.push("UNREAD");
            if (replyStarred) replyLabels.push("STARRED");

            const rootRec = servers.gmail.deliverTo(email, {
              from: "Alice Lead <alice@w17.test>",
              to: [email],
              subject: rootSubject,
              date: rootDate,
              messageId: rootMsgId,
              labelIds: rootLabels,
              textBody: rootBody,
              htmlBody: `<p>${rootBody}</p>`,
            });
            const replyRec = servers.gmail.deliverTo(email, {
              from: "Bob Reviewer <bob@w17.test>",
              to: [email],
              subject: replySubject,
              date: replyDate,
              messageId: replyMsgId,
              inReplyTo: rootMsgId,
              references: [rootMsgId],
              threadId: rootRec.threadId,
              labelIds: replyLabels,
              textBody: replyBody,
              htmlBody: `<p>${replyBody}</p>`,
            });
            rootId = rootRec.id;
            replyId = replyRec.id;
          } else if (kind === "imap" || kind === "proton") {
            const srvImap = kind === "imap" ? servers.imap : servers.proton;
            const rootFlags: string[] = [];
            if (rootRead) rootFlags.push("\\Seen");
            if (rootStarred) rootFlags.push("\\Flagged");
            const replyFlags: string[] = [];
            if (replyRead) replyFlags.push("\\Seen");
            if (replyStarred) replyFlags.push("\\Flagged");

            const rootRec = srvImap.deliverTo(email, "INBOX", {
              from: "Alice Lead <alice@w17.test>",
              to: [email],
              subject: rootSubject,
              date: rootDate,
              messageId: rootMsgId,
              flags: rootFlags,
              textBody: rootBody,
            });
            const replyRec = srvImap.deliverTo(email, "INBOX", {
              from: "Bob Reviewer <bob@w17.test>",
              to: [email],
              subject: replySubject,
              date: replyDate,
              messageId: replyMsgId,
              inReplyTo: rootMsgId,
              references: [rootMsgId],
              flags: replyFlags,
              textBody: replyBody,
            });
            rootId = String(rootRec.uid);
            replyId = String(replyRec.uid);
          } else if (kind === "ews") {
            const convId = `CONV_W17_${tag}_${accountId}`;
            const rootRec = servers.ews.deliverTo(email, "inbox", {
              from: "Alice Lead <alice@w17.test>",
              to: [email],
              subject: rootSubject,
              date: rootDate,
              messageId: rootMsgId,
              conversationId: convId,
              isRead: rootRead,
              flagStatus: rootStarred ? "Flagged" : "NotFlagged",
              textBody: rootBody,
              htmlBody: `<p>${rootBody}</p>`,
            });
            const replyRec = servers.ews.deliverTo(email, "inbox", {
              from: "Bob Reviewer <bob@w17.test>",
              to: [email],
              subject: replySubject,
              date: replyDate,
              messageId: replyMsgId,
              inReplyTo: rootMsgId,
              references: [rootMsgId],
              conversationId: convId,
              isRead: replyRead,
              flagStatus: replyStarred ? "Flagged" : "NotFlagged",
              textBody: replyBody,
              htmlBody: `<p>${replyBody}</p>`,
            });
            rootId = rootRec.id;
            replyId = replyRec.id;
          } else if (kind === "msgraph") {
            const convId = `CONV_W17_${tag}_${accountId}`;
            const rootRec = servers.graph.deliverTo(email, "inbox", {
              from: "Alice Lead <alice@w17.test>",
              to: [email],
              subject: rootSubject,
              date: rootDate,
              messageId: rootMsgId,
              conversationId: convId,
              isRead: rootRead,
              flagStatus: rootStarred ? "flagged" : "notFlagged",
              textBody: rootBody,
              htmlBody: `<p>${rootBody}</p>`,
            });
            const replyRec = servers.graph.deliverTo(email, "inbox", {
              from: "Bob Reviewer <bob@w17.test>",
              to: [email],
              subject: replySubject,
              date: replyDate,
              messageId: replyMsgId,
              inReplyTo: rootMsgId,
              references: [rootMsgId],
              conversationId: convId,
              isRead: replyRead,
              flagStatus: replyStarred ? "flagged" : "notFlagged",
              textBody: replyBody,
              htmlBody: `<p>${replyBody}</p>`,
            });
            rootId = rootRec.id;
            replyId = replyRec.id;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, rootId, replyId }));
          return;
        } else if (url === "/fault/record-multi-flag-expectation") {
          const accountId = String(body.accountId ?? "");
          const scenario = String(body.scenario ?? "");
          const rootSubject = String(body.rootSubject ?? "").trim();
          const replySubject = String(body.replySubject ?? "").trim();
          if (accountId && rootSubject && replySubject) {
            const list = servers.multiFlagExpectations.get(accountId) ?? [];
            list.push({
              scenario,
              rootSubject,
              replySubject,
              expectedRootRead: Boolean(body.expectedRootRead),
              expectedRootStarred: Boolean(body.expectedRootStarred),
              expectedReplyRead: Boolean(body.expectedReplyRead),
              expectedReplyStarred: Boolean(body.expectedReplyStarred),
              expectedThreadRead: Boolean(body.expectedThreadRead),
              expectedThreadStarred: Boolean(body.expectedThreadStarred),
            });
            servers.multiFlagExpectations.set(accountId, list);
          }
        } else if (url === "/fault/record-draft-lifecycle-expectation") {
          const accountId = String(body.accountId ?? "");
          const scenario = String(body.scenario ?? "") as "edit" | "send" | "discard";
          const oldSubject = String(body.oldSubject ?? "").trim();
          const oldBodyToken = String(body.oldBodyToken ?? "").trim();
          if (accountId && oldSubject && oldBodyToken) {
            const list = servers.draftLifecycleExpectations.get(accountId) ?? [];
            list.push({
              scenario,
              oldSubject,
              expectedSubject: body.expectedSubject ? String(body.expectedSubject).trim() : undefined,
              oldBodyToken,
              expectedBodyToken: body.expectedBodyToken ? String(body.expectedBodyToken).trim() : undefined,
              expectPresent: Boolean(body.expectPresent),
              expectedFolderLabel: body.expectedFolderLabel as "DRAFT" | "SENT" | undefined,
              forbiddenFolderLabels: Array.isArray(body.forbiddenFolderLabels)
                ? body.forbiddenFolderLabels.map(String)
                : undefined,
              expectHasAttachments:
                typeof body.expectHasAttachments === "boolean" ? body.expectHasAttachments : undefined,
              removedAttachmentFilename: body.removedAttachmentFilename
                ? String(body.removedAttachmentFilename)
                : undefined,
            });
            servers.draftLifecycleExpectations.set(accountId, list);
          }
        } else if (url === "/fault/deliver-cross-delta-msg") {
          const kind = String(body.providerKind ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const textBody = String(body.textBody ?? "");
          const from = String(body.from ?? "Alice Thread <alice@w19.test>");
          const dateOffsetSec = Number(body.dateOffsetSec ?? 0);
          const date = new Date(Date.now() + dateOffsetSec * 1000);
          const messageId = body.messageId ? String(body.messageId) : undefined;
          const inReplyTo = body.inReplyTo ? String(body.inReplyTo) : undefined;
          const references = Array.isArray(body.references) ? body.references.map(String) : undefined;
          const threadId = body.threadId ? String(body.threadId) : undefined;
          const conversationId = body.conversationId ? String(body.conversationId) : undefined;

          let id = "";
          let outThreadId = threadId ?? conversationId ?? "";
          if (kind === "gmail") {
            const rec = servers.gmail.deliverTo(email, {
              from,
              to: [email],
              subject,
              date,
              messageId,
              inReplyTo,
              references,
              threadId,
              labelIds: ["INBOX", "UNREAD"],
              textBody,
              htmlBody: `<p>${textBody}</p>`,
            });
            id = rec.id;
            outThreadId = rec.threadId;
          } else if (kind === "imap" || kind === "proton") {
            const srvImap = kind === "imap" ? servers.imap : servers.proton;
            const rec = srvImap.deliverTo(email, "INBOX", {
              from,
              to: [email],
              subject,
              date,
              messageId,
              inReplyTo,
              references,
              flags: [],
              textBody,
            });
            id = String(rec.uid);
          } else if (kind === "ews") {
            const rec = servers.ews.deliverTo(email, "inbox", {
              from,
              to: [email],
              subject,
              date,
              messageId,
              inReplyTo,
              references,
              conversationId,
              isRead: false,
              textBody,
              htmlBody: `<p>${textBody}</p>`,
            });
            id = rec.id;
            outThreadId = rec.conversationId;
          } else if (kind === "msgraph") {
            const rec = servers.graph.deliverTo(email, "inbox", {
              from,
              to: [email],
              subject,
              date,
              messageId,
              inReplyTo,
              references,
              conversationId,
              isRead: false,
              textBody,
              htmlBody: `<p>${textBody}</p>`,
            });
            id = rec.id;
            outThreadId = rec.conversationId;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, id, threadId: outThreadId }));
          return;
        } else if (url === "/fault/record-cross-delta-thread-expectation") {
          const accountId = String(body.accountId ?? "");
          const scenario = String(body.scenario ?? "") as "shallow-reply" | "late-bridge" | "late-root";
          const subjects = Array.isArray(body.subjects) ? body.subjects.map(String) : [];
          const newestSubject = String(body.newestSubject ?? "");
          const expectedNewestSnippetToken = String(body.expectedNewestSnippetToken ?? "");
          const expectedMessageCount = Number(body.expectedMessageCount ?? subjects.length);
          if (accountId && subjects.length > 0 && newestSubject) {
            const list = servers.crossDeltaThreadExpectations.get(accountId) ?? [];
            list.push({
              scenario,
              subjects,
              newestSubject,
              expectedNewestSnippetToken,
              expectedMessageCount,
            });
            servers.crossDeltaThreadExpectations.set(accountId, list);
          }
        } else if (url === "/fault/record-partial-folder-delete-expectation") {
          const accountId = String(body.accountId ?? "");
          const deletedFolderName = String(body.deletedFolderName ?? "");
          const deletedLabelId = body.deletedLabelId ? String(body.deletedLabelId) : undefined;
          const survivingSubject = String(body.survivingSubject ?? "");
          const deletedSubject = String(body.deletedSubject ?? "");
          const survivingSnippetToken = String(body.survivingSnippetToken ?? "");
          const deletedSnippetToken = String(body.deletedSnippetToken ?? "");
          const expectDeletedMessagePruned = Boolean(body.expectDeletedMessagePruned);
          if (accountId && deletedFolderName && survivingSubject && deletedSubject) {
            const list = servers.partialFolderDeleteExpectations.get(accountId) ?? [];
            list.push({
              deletedFolderName,
              deletedLabelId,
              survivingSubject,
              deletedSubject,
              survivingSnippetToken,
              deletedSnippetToken,
              expectDeletedMessagePruned,
            });
            servers.partialFolderDeleteExpectations.set(accountId, list);
          }
        } else if (url === "/fault/record-renderer-probe") {
          const accountId = String(body.accountId ?? "");
          const subject = String(body.subject ?? "");
          const marker = String(body.marker ?? "");
          if (accountId && subject && marker) {
            servers.rendererProbeExpectations.push({ accountId, subject, marker });
          }
        } else if (url === "/fault/record-search-probe") {
          const accountId = String(body.accountId ?? "");
          const subject = String(body.subject ?? "");
          const queries = Array.isArray(body.queries)
            ? (body.queries as Array<{ label?: unknown; query?: unknown; expectMatch?: unknown }>)
                .filter((q) => typeof q?.label === "string" && typeof q?.query === "string")
                .map((q) => ({
                  label: String(q.label),
                  query: String(q.query),
                  expectMatch: q.expectMatch !== false,
                }))
            : [];
          if (accountId && subject && queries.length > 0) {
            servers.searchProbeExpectations.push({ accountId, subject, queries });
          }
        } else if (url === "/fault/record-sidecar-spoof-expectation") {
          const accountId = String(body.accountId ?? "");
          const subject = String(body.subject ?? "");
          const kind = String(body.kind ?? "settings") as "settings" | "metadata-ledger" | "personal-metadata";
          const spoofedFilterId = String(body.spoofedFilterId ?? "");
          const spoofedLabelId = String(body.spoofedLabelId ?? "");
          const spoofedCategory = String(body.spoofedCategory ?? "");
          if (accountId && subject) {
            const list = servers.sidecarSpoofExpectations.get(accountId) ?? [];
            list.push({ subject, kind, spoofedFilterId, spoofedLabelId, spoofedCategory });
            servers.sidecarSpoofExpectations.set(accountId, list);
          }
        } else if (url === "/fault/record-nested-special-folder") {
          const accountId = String(body.accountId ?? "");
          const folderPath = String(body.folderPath ?? "");
          const messageSubject = String(body.messageSubject ?? "");
          const collidingSystemLabelId = String(body.collidingSystemLabelId ?? "");
          const expectedSystemFolderPath = body.expectedSystemFolderPath ? String(body.expectedSystemFolderPath) : undefined;
          if (accountId && folderPath && messageSubject && collidingSystemLabelId) {
            const list = servers.nestedSpecialFolderExpectations.get(accountId) ?? [];
            list.push({ folderPath, messageSubject, collidingSystemLabelId, expectedSystemFolderPath });
            servers.nestedSpecialFolderExpectations.set(accountId, list);
          }
        } else if (url === "/fault/record-multifolder-copy") {
          const accountId = String(body.accountId ?? "");
          const scenario = String(body.scenario ?? "single-copy") as "single-copy" | "thread-root-copy";
          const folderPath = String(body.folderPath ?? "");
          const rootSubject = String(body.rootSubject ?? "");
          const rootMessageId = String(body.rootMessageId ?? "");
          const replySubject = body.replySubject ? String(body.replySubject) : undefined;
          const expectedMessageCount = Number(body.expectedMessageCount ?? 1);
          if (accountId && folderPath && rootSubject && rootMessageId) {
            const list = servers.multiFolderCopyExpectations.get(accountId) ?? [];
            list.push({ scenario, folderPath, rootSubject, rootMessageId, replySubject, expectedMessageCount });
            servers.multiFolderCopyExpectations.set(accountId, list);
          }
        } else if (url === "/fault/record-multifolder-copy-lifecycle") {
          const accountId = String(body.accountId ?? "");
          const scenario = String(body.scenario ?? "original-expunged-copy-survives") as
            | "original-expunged-copy-survives"
            | "copy-expunged-original-survives";
          const folderPath = String(body.folderPath ?? "");
          const subject = String(body.subject ?? "");
          const messageId = String(body.messageId ?? "");
          const expectInInbox = Boolean(body.expectInInbox);
          const expectInFolder = Boolean(body.expectInFolder);
          if (accountId && folderPath && subject && messageId) {
            const list = servers.multiFolderCopyLifecycleExpectations.get(accountId) ?? [];
            list.push({ scenario, folderPath, subject, messageId, expectInInbox, expectInFolder });
            servers.multiFolderCopyLifecycleExpectations.set(accountId, list);
          }
        } else if (url === "/fault/record-multifolder-folder-lifecycle") {
          const accountId = String(body.accountId ?? "");
          const scenario = String(body.scenario ?? "folder-delete-primary-copy-survives") as
            | "folder-delete-primary-copy-survives"
            | "folder-delete-secondary-copy-orphans"
            | "uidvalidity-reset-primary-expunged-copy-survives";
          const folderPath = String(body.folderPath ?? "");
          const subject = String(body.subject ?? "");
          const messageId = String(body.messageId ?? "");
          const expectFolderDeleted = Boolean(body.expectFolderDeleted);
          if (accountId && folderPath && subject && messageId) {
            const list = servers.multiFolderFolderLifecycleExpectations.get(accountId) ?? [];
            list.push({ scenario, folderPath, subject, messageId, expectFolderDeleted });
            servers.multiFolderFolderLifecycleExpectations.set(accountId, list);
          }
        } else if (url === "/fault/deliver-historical") {
          const providerKind = String(body.providerKind ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const textBody = String(body.textBody ?? "Wave 29 historical body");
          const from = String(body.from ?? "archive@historical.test");
          const ageDays = Number(body.ageDays ?? 400);
          const msgDate = new Date(Date.now() - ageDays * 86_400_000);
          let id = "";
          if (providerKind === "gmail") {
            const m = servers.gmail.deliverTo(email, {
              from,
              subject,
              textBody,
              date: msgDate,
              labelIds: ["INBOX", "UNREAD"],
            });
            id = m.id;
          } else if (providerKind === "msgraph") {
            const m = servers.graph.deliverTo(email, "inbox", {
              from,
              subject,
              textBody,
              date: msgDate,
              isRead: false,
            });
            id = m.id;
          } else if (providerKind === "ews") {
            const item = servers.ews.deliverTo(email, "inbox", {
              from,
              subject,
              textBody,
              date: msgDate,
              isRead: false,
            });
            id = item.id;
          } else {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: `Unsupported providerKind: ${providerKind}` }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, id, dateMs: msgDate.getTime() }));
          return;
        } else if (url === "/fault/check-subject-cached") {
          const accountId = String(body.accountId ?? "");
          const subject = String(body.subject ?? "");
          const dbPath = servers.dbPathRef.current;
          if (!dbPath || !accountId || !subject) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, cached: false, id: null, date: null }));
            return;
          }
          let cached = false;
          let id: string | null = null;
          let date: number | null = null;
          try {
            const db = new DatabaseSync(dbPath, { readOnly: true });
            try {
              const row = db
                .prepare("SELECT id, date FROM messages WHERE account_id = ? AND subject = ? LIMIT 1")
                .get(accountId, subject) as { id: string; date: number } | undefined;
              if (row) {
                cached = true;
                id = row.id;
                date = row.date;
              }
            } finally {
              db.close();
            }
          } catch {
            // DB may be momentarily locked during write transaction
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, cached, id, date }));
          return;
        } else if (url === "/fault/record-historical-cursor-reset") {
          const accountId = String(body.accountId ?? "");
          const historicalSubject = String(body.historicalSubject ?? "");
          const controlDeletedSubject = String(body.controlDeletedSubject ?? "");
          const ingestedBeforeReset = Boolean(body.ingestedBeforeReset);
          const historicalAgeDays = Number(body.historicalAgeDays ?? 400);
          if (accountId && historicalSubject && controlDeletedSubject) {
            const list = servers.historicalCursorResetExpectations.get(accountId) ?? [];
            list.push({ historicalSubject, controlDeletedSubject, ingestedBeforeReset, historicalAgeDays });
            servers.historicalCursorResetExpectations.set(accountId, list);
          }
        } else if (url === "/fault/record-late-root-reparent-label") {
          const accountId = String(body.accountId ?? "");
          const scenario = String(body.scenario ?? "") as
            | "primary-custom-folder-reparent"
            | "secondary-copy-label-reparent";
          const rootSubject = String(body.rootSubject ?? "");
          const childSubject = String(body.childSubject ?? "");
          const customFolderPath = String(body.customFolderPath ?? "");
          const expectedLabels = Array.isArray(body.expectedLabels)
            ? body.expectedLabels.map((l) => String(l))
            : [];
          if (accountId && scenario && rootSubject && childSubject && customFolderPath) {
            const list = servers.lateRootReparentLabelExpectations.get(accountId) ?? [];
            list.push({ scenario, rootSubject, childSubject, customFolderPath, expectedLabels });
            servers.lateRootReparentLabelExpectations.set(accountId, list);
          }
        } else if (url === "/fault/insert-filter-rule") {
          const id = String(body.id ?? "");
          const accountId = String(body.accountId ?? "");
          const name = String(body.name ?? "");
          const criteria = (body.criteria && typeof body.criteria === "object" ? body.criteria : {}) as Record<string, unknown>;
          const actions = (body.actions && typeof body.actions === "object" ? body.actions : {}) as Record<string, unknown>;
          const inserted = servers.syncHook.insertFilterRule
            ? await servers.syncHook.insertFilterRule({ id, accountId, name, criteria, actions })
            : false;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: inserted }));
          return;
        } else if (url === "/fault/record-client-filter") {
          const accountId = String(body.accountId ?? "");
          const filterId = String(body.filterId ?? "");
          const matchSubject = String(body.matchSubject ?? "");
          const controlSubject = String(body.controlSubject ?? "");
          const expectMarkRead = Boolean(body.expectMarkRead);
          const expectStar = Boolean(body.expectStar);
          if (accountId && filterId && matchSubject && controlSubject) {
            const list = servers.clientFilterExpectations.get(accountId) ?? [];
            list.push({ filterId, matchSubject, controlSubject, expectMarkRead, expectStar });
            servers.clientFilterExpectations.set(accountId, list);
          }
        } else if (url === "/fault/record-client-filter-routing") {
          const accountId = String(body.accountId ?? "");
          const scenario = String(body.scenario ?? "") as "trash" | "apply-label-and-archive";
          const filterId = String(body.filterId ?? "");
          const subject = String(body.subject ?? "");
          const expectedLabelId = String(body.expectedLabelId ?? "");
          const forbiddenLabelIds = Array.isArray(body.forbiddenLabelIds)
            ? body.forbiddenLabelIds.map((l) => String(l))
            : [];
          if (accountId && scenario && filterId && subject && expectedLabelId) {
            const list = servers.clientFilterRoutingExpectations.get(accountId) ?? [];
            list.push({ scenario, filterId, subject, expectedLabelId, forbiddenLabelIds });
            servers.clientFilterRoutingExpectations.set(accountId, list);
          }
        } else if (url === "/fault/inject-archive-raw") {
          const kind = String(body.providerKind);
          const email = String(body.email);
          const raw = Buffer.from(String(body.rawBase64 ?? ""), "base64");
          if (kind === "gmail") servers.gmail.injectRawMessage(email, raw, ["UNREAD"]);
          else if (kind === "imap") servers.imap.appendRawTo(email, "Archive", raw);
          else if (kind === "proton") servers.proton.appendRawTo(email, "Archive", raw);
          else if (kind === "ews") servers.ews.injectRawItem(email, "archive", raw);
          else if (kind === "msgraph") servers.graph.injectRawMessage(email, "archive", raw);
        } else if (url === "/fault/ui-trash-thread") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const result = servers.syncHook.uiTrashThread
            ? await servers.syncHook.uiTrashThread({ accountId, email, subject })
            : { ok: false, error: "uiTrashThread hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/ui-switch-account") {
          const email = String(body.email ?? "");
          const ok = servers.syncHook.uiSwitchAccount
            ? await servers.syncHook.uiSwitchAccount(email)
            : false;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok }));
          return;
        } else if (url === "/fault/record-non-inbox-trash") {
          const accountId = String(body.accountId ?? "");
          const subject = String(body.subject ?? "");
          const sourceFolder = String(body.sourceFolder ?? "archive");
          if (accountId && subject) {
            const list = servers.nonInboxTrashExpectations.get(accountId) ?? [];
            list.push({ subject, sourceFolder });
            servers.nonInboxTrashExpectations.set(accountId, list);
          }
        } else if (url === "/fault/inject-trash-raw") {
          const kind = String(body.providerKind);
          const email = String(body.email);
          const raw = Buffer.from(String(body.rawBase64 ?? ""), "base64");
          if (kind === "gmail") servers.gmail.injectRawMessage(email, raw, ["TRASH", "UNREAD"]);
          else if (kind === "imap") servers.imap.appendRawTo(email, "Trash", raw);
          else if (kind === "proton") servers.proton.appendRawTo(email, "Trash", raw);
          else if (kind === "ews") servers.ews.injectRawItem(email, "deleteditems", raw);
          else if (kind === "msgraph") servers.graph.injectRawMessage(email, "deleteditems", raw);
        } else if (url === "/fault/ui-permanent-delete-trash") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const result = servers.syncHook.uiPermanentDeleteFromTrash
            ? await servers.syncHook.uiPermanentDeleteFromTrash({ accountId, email, subject })
            : { ok: false, error: "uiPermanentDeleteFromTrash hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-permanent-delete") {
          const accountId = String(body.accountId ?? "");
          const subject = String(body.subject ?? "");
          if (accountId && subject) {
            const list = servers.permanentDeleteExpectations.get(accountId) ?? [];
            list.push({ subject });
            servers.permanentDeleteExpectations.set(accountId, list);
          }
        } else if (url === "/fault/ui-compose-send") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const to = String(body.to ?? "");
          const subject = String(body.subject ?? "");
          const bodyText = String(body.bodyText ?? "");
          const result = servers.syncHook.uiComposeAndSend
            ? await servers.syncHook.uiComposeAndSend({ accountId, email, to, subject, bodyText })
            : { ok: false, error: "uiComposeAndSend hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-send") {
          const accountId = String(body.accountId ?? "");
          const subject = String(body.subject ?? "");
          const bodyToken = String(body.bodyToken ?? "");
          if (accountId && subject) {
            const list = servers.uiSendExpectations.get(accountId) ?? [];
            list.push({ subject, bodyToken });
            servers.uiSendExpectations.set(accountId, list);
          }
        } else if (url === "/fault/ui-move-to-folder") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const sourceView = (
            body.sourceView === "Trash"
              ? "Trash"
              : body.sourceView === "All Mail"
                ? "All Mail"
                : "Inbox"
          ) as "Trash" | "Inbox" | "All Mail";
          const destinationQuery = String(body.destinationQuery ?? "");
          const requiredLabelId = body.requiredLabelId ? String(body.requiredLabelId) : undefined;
          const result = servers.syncHook.uiMoveToFolder
            ? await servers.syncHook.uiMoveToFolder({
                accountId,
                email,
                subject,
                sourceView,
                destinationQuery,
                requiredLabelId,
              })
            : { ok: false, error: "uiMoveToFolder hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-move-to-folder") {
          const accountId = String(body.accountId ?? "");
          const scenario = (body.scenario === "nested-folder-move" ? "nested-folder-move" : "trash-to-inbox") as
            | "trash-to-inbox"
            | "nested-folder-move";
          const subject = String(body.subject ?? "");
          const expectedLabelId = String(body.expectedLabelId ?? "");
          const forbiddenLabelIds = Array.isArray(body.forbiddenLabelIds)
            ? body.forbiddenLabelIds.map(String)
            : [];
          if (accountId && subject && expectedLabelId) {
            const list = servers.uiMoveToFolderExpectations.get(accountId) ?? [];
            list.push({ scenario, subject, expectedLabelId, forbiddenLabelIds });
            servers.uiMoveToFolderExpectations.set(accountId, list);
          }
        } else if (url === "/fault/ui-delete-draft") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const result = servers.syncHook.uiDeleteDraftFromDraftsView
            ? await servers.syncHook.uiDeleteDraftFromDraftsView({ accountId, email, subject })
            : { ok: false, error: "uiDeleteDraftFromDraftsView hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-draft-delete") {
          const accountId = String(body.accountId ?? "");
          const subject = String(body.subject ?? "");
          if (accountId && subject) {
            const list = servers.uiDraftDeleteExpectations.get(accountId) ?? [];
            list.push({ subject });
            servers.uiDraftDeleteExpectations.set(accountId, list);
          }
        } else if (url === "/fault/ui-unsubscribe") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const result = servers.syncHook.uiClickUnsubscribe
            ? await servers.syncHook.uiClickUnsubscribe({ accountId, email, subject })
            : { ok: false, error: "uiClickUnsubscribe hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-unsubscribe") {
          const accountId = String(body.accountId ?? "");
          const scenario = (body.scenario === "ssrf-http-oneclick" ? "ssrf-http-oneclick" : "mailto-only") as
            | "ssrf-http-oneclick"
            | "mailto-only";
          const subject = String(body.subject ?? "");
          const fromAddress = String(body.fromAddress ?? "");
          const expectedUnsubSubject = body.expectedUnsubSubject ? String(body.expectedUnsubSubject) : undefined;
          const missingListUnsubscribeHeader = body.missingListUnsubscribeHeader === true;
          if (accountId && subject && fromAddress) {
            const list = servers.uiUnsubscribeExpectations.get(accountId) ?? [];
            list.push({ scenario, subject, fromAddress, expectedUnsubSubject, missingListUnsubscribeHeader });
            servers.uiUnsubscribeExpectations.set(accountId, list);
          }
        } else if (url === "/fault/ui-reply") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const subjectPrefix = String(body.subjectPrefix ?? "");
          const replyBodyText = String(body.replyBodyText ?? "");
          const result = servers.syncHook.uiReplyToMessage
            ? await servers.syncHook.uiReplyToMessage({ accountId, email, subjectPrefix, replyBodyText })
            : { ok: false, error: "uiReplyToMessage hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-reply-injection") {
          const accountId = String(body.accountId ?? "");
          const subjectPrefix = String(body.subjectPrefix ?? "");
          const replyToken = String(body.replyToken ?? "");
          const exfilEmail = String(body.exfilEmail ?? "");
          if (accountId && subjectPrefix && replyToken && exfilEmail) {
            const list = servers.uiReplyHeaderInjectionExpectations.get(accountId) ?? [];
            list.push({ subjectPrefix, replyToken, exfilEmail });
            servers.uiReplyHeaderInjectionExpectations.set(accountId, list);
          }
        } else if (url === "/fault/ui-forward-expand-quote") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const result = servers.syncHook.uiForwardAndExpandQuote
            ? await servers.syncHook.uiForwardAndExpandQuote({ accountId, email, subject })
            : { ok: false, error: "uiForwardAndExpandQuote hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/ui-context-menu-reply") {
          const accountId = String(body.accountId ?? "");
          const providerKind = String(body.providerKind ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const menuAction = body.menuAction === "Reply All" ? "Reply All" : "Reply";
          const result = servers.syncHook.uiContextMenuReplyAndInspect
            ? await servers.syncHook.uiContextMenuReplyAndInspect({
                accountId,
                providerKind,
                email,
                subject,
                menuAction,
              })
            : { ok: false, error: "uiContextMenuReplyAndInspect hook unavailable" };
          if (result.observation) {
            servers.contextReplyObservations.push(result.observation);
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/ui-print-thread") {
          const accountId = String(body.accountId ?? "");
          const providerKind = String(body.providerKind ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const result = servers.syncHook.uiPrintThreadAndInspect
            ? await servers.syncHook.uiPrintThreadAndInspect({
                accountId,
                providerKind,
                email,
                subject,
              })
            : { ok: false, error: "uiPrintThreadAndInspect hook unavailable" };
          if (result.observation) {
            servers.printObservations.push(result.observation);
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/ui-reply-expand-quote") {
          const accountId = String(body.accountId ?? "");
          const providerKind = String(body.providerKind ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const result = servers.syncHook.uiReplyExpandQuoteAndInspect
            ? await servers.syncHook.uiReplyExpandQuoteAndInspect({
                accountId,
                providerKind,
                email,
                subject,
              })
            : { ok: false, error: "uiReplyExpandQuoteAndInspect hook unavailable" };
          if (result.observation) {
            servers.quotedCssEntityObservations.push(result.observation);
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/ui-reply-expand-quote-ws") {
          const accountId = String(body.accountId ?? "");
          const providerKind = String(body.providerKind ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const result = servers.syncHook.uiReplyExpandQuoteWhitespaceProbe
            ? await servers.syncHook.uiReplyExpandQuoteWhitespaceProbe({
                accountId,
                providerKind,
                email,
                subject,
              })
            : { ok: false, error: "uiReplyExpandQuoteWhitespaceProbe hook unavailable" };
          if (result.observation) {
            servers.quotedWhitespaceBeaconObservations.push(result.observation);
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/ui-reply-expand-quote-css-paren-esc") {
          const accountId = String(body.accountId ?? "");
          const providerKind = String(body.providerKind ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const result = servers.syncHook.uiReplyExpandQuoteCssParenEscProbe
            ? await servers.syncHook.uiReplyExpandQuoteCssParenEscProbe({
                accountId,
                providerKind,
                email,
                subject,
              })
            : { ok: false, error: "uiReplyExpandQuoteCssParenEscProbe hook unavailable" };
          if (result.observation) {
            servers.quotedCssParenEscBeaconObservations.push(result.observation);
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/ui-attr-gt-beacon-probe") {
          const accountId = String(body.accountId ?? "");
          const providerKind = String(body.providerKind ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const result = servers.syncHook.uiAttrGtBeaconProbe
            ? await servers.syncHook.uiAttrGtBeaconProbe({
                accountId,
                providerKind,
                email,
                subject,
              })
            : { ok: false, error: "uiAttrGtBeaconProbe hook unavailable" };
          if (result.observation) {
            servers.attrGtBeaconObservations.push(result.observation);
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/ui-filter-preview-retroactive-apply") {
          const result = servers.syncHook.uiFilterPreviewAndRetroactiveApplyTest
            ? await servers.syncHook.uiFilterPreviewAndRetroactiveApplyTest({
                accountId: String(body.accountId ?? ""),
                providerKind: String(body.providerKind ?? ""),
                email: String(body.email ?? ""),
                token: String(body.token ?? ""),
                newFolderName: String(body.newFolderName ?? ""),
                inboxSubject: String(body.inboxSubject ?? ""),
                trashSubject: String(body.trashSubject ?? ""),
                spamSubject: String(body.spamSubject ?? ""),
              })
            : {
                ok: false,
                error: "uiFilterPreviewAndRetroactiveApplyTest hook unavailable",
                inboxInPreview: false,
                trashInPreview: false,
                spamInPreview: false,
                previewCountText: null,
                inboxStarredAfter: false,
                inboxReadAfter: false,
                trashStarredAfter: false,
                trashReadAfter: false,
                trashLabelsAfter: [],
                spamStarredAfter: false,
                spamReadAfter: false,
                spamLabelsAfter: [],
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-filter-preview-retroactive-apply") {
          servers.filterPreviewRetroactiveLeakExpectations.push({
            accountId: String(body.accountId ?? ""),
            providerKind: String(body.providerKind ?? ""),
            email: String(body.email ?? ""),
            token: String(body.token ?? ""),
            newFolderName: String(body.newFolderName ?? ""),
            inboxSubject: String(body.inboxSubject ?? ""),
            trashSubject: String(body.trashSubject ?? ""),
            spamSubject: String(body.spamSubject ?? ""),
            ok: Boolean(body.ok),
            error: body.error ? String(body.error) : null,
            inboxInPreview: Boolean(body.inboxInPreview),
            trashInPreview: Boolean(body.trashInPreview),
            spamInPreview: Boolean(body.spamInPreview),
            previewCountText: body.previewCountText ? String(body.previewCountText) : null,
            inboxStarredAfter: Boolean(body.inboxStarredAfter),
            inboxReadAfter: Boolean(body.inboxReadAfter),
            trashStarredAfter: Boolean(body.trashStarredAfter),
            trashReadAfter: Boolean(body.trashReadAfter),
            trashLabelsAfter: Array.isArray(body.trashLabelsAfter) ? body.trashLabelsAfter.map(String) : [],
            spamStarredAfter: Boolean(body.spamStarredAfter),
            spamReadAfter: Boolean(body.spamReadAfter),
            spamLabelsAfter: Array.isArray(body.spamLabelsAfter) ? body.spamLabelsAfter.map(String) : [],
            serverTrashStillInTrash: Boolean(body.serverTrashStillInTrash),
            serverTrashInNewFolder: Boolean(body.serverTrashInNewFolder),
            serverSpamStillInSpam: Boolean(body.serverSpamStillInSpam),
            serverSpamInNewFolder: Boolean(body.serverSpamInNewFolder),
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        } else if (url === "/fault/ui-reply-threading-send") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const inlineReplyToken = String(body.inlineReplyToken ?? "");
          const composerReplyToken = String(body.composerReplyToken ?? "");
          const result = servers.syncHook.uiReplyThreadingSend
            ? await servers.syncHook.uiReplyThreadingSend({
                accountId,
                email,
                subject,
                inlineReplyToken,
                composerReplyToken,
              })
            : {
                ok: false,
                error: "uiReplyThreadingSend hook unavailable",
                storedParentInternalId: null,
                storedParentMessageIdHeader: null,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-reply-threading") {
          servers.replyThreadingExpectations.push({
            accountId: String(body.accountId ?? ""),
            providerKind: String(body.providerKind ?? ""),
            email: String(body.email ?? ""),
            subject: String(body.subject ?? ""),
            expectedParentMessageId: String(body.expectedParentMessageId ?? ""),
            expectedAncestorMessageId: String(body.expectedAncestorMessageId ?? ""),
            storedParentInternalId: typeof body.storedParentInternalId === "string" ? body.storedParentInternalId : null,
            storedParentMessageIdHeader:
              typeof body.storedParentMessageIdHeader === "string" ? body.storedParentMessageIdHeader : null,
            inlineReplyToken: String(body.inlineReplyToken ?? ""),
            composerReplyToken: String(body.composerReplyToken ?? ""),
          });
        } else if (url === "/fault/ui-inline-forward-test") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const forwardTo = String(body.forwardTo ?? "");
          const forwardNoteToken = String(body.forwardNoteToken ?? "");
          const result = servers.syncHook.uiInlineForwardTest
            ? await servers.syncHook.uiInlineForwardTest({
                accountId,
                email,
                subject,
                forwardTo,
                forwardNoteToken,
              })
            : {
                ok: false,
                error: "uiInlineForwardTest hook unavailable",
                openedComposerDirectly: false,
                inlineHasRecipientInput: false,
                inlineSendEnabledWithNoRecipient: false,
                composerOpenedAfterExpand: false,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-inline-forward") {
          servers.inlineForwardExpectations.push({
            accountId: String(body.accountId ?? ""),
            providerKind: String(body.providerKind ?? ""),
            email: String(body.email ?? ""),
            subject: String(body.subject ?? ""),
            originalBodyToken: String(body.originalBodyToken ?? ""),
            attachmentFilename: String(body.attachmentFilename ?? ""),
            attachmentPayload: String(body.attachmentPayload ?? ""),
            forwardNoteToken: String(body.forwardNoteToken ?? ""),
            forwardTo: String(body.forwardTo ?? ""),
            uiOk: Boolean(body.uiOk),
            uiError: typeof body.uiError === "string" ? body.uiError : undefined,
            openedComposerDirectly: Boolean(body.openedComposerDirectly),
            inlineHasRecipientInput: Boolean(body.inlineHasRecipientInput),
            inlineSendEnabledWithNoRecipient: Boolean(body.inlineSendEnabledWithNoRecipient),
            composerOpenedAfterExpand: Boolean(body.composerOpenedAfterExpand),
          });
        } else if (url === "/fault/ui-move-to-folder-create-label") {
          const result = servers.syncHook.uiMoveToFolderCreateLabel
            ? await servers.syncHook.uiMoveToFolderCreateLabel({
                accountId: String(body.accountId ?? ""),
                email: String(body.email ?? ""),
                subject: String(body.subject ?? ""),
                labelName: String(body.labelName ?? ""),
              })
            : {
                ok: false,
                threadId: null,
                threadLabelsAfter: [],
                definedLabelIds: [],
                ghostLabelsInSqlite: [],
                error: "uiMoveToFolderCreateLabel hook unavailable",
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/ui-unified-move-to-folder-create-label") {
          const result = servers.syncHook.uiUnifiedMoveToFolderCreateLabel
            ? await servers.syncHook.uiUnifiedMoveToFolderCreateLabel({
                activeAccountId: String(body.activeAccountId ?? ""),
                activeEmail: String(body.activeEmail ?? ""),
                targetAccountId: String(body.targetAccountId ?? ""),
                targetEmail: String(body.targetEmail ?? ""),
                subject: String(body.subject ?? ""),
                labelName: String(body.labelName ?? ""),
              })
            : {
                ok: false,
                threadId: null,
                threadLabelsAfter: [],
                definedLabelIds: [],
                ghostLabelsInSqlite: [],
                leakedIntoActiveSidebarDuringAction: false,
                leakedIntoActiveSidebarAfterClose: false,
                activeSidebarSnippet: null,
                createdInWrongAccountDb: false,
                error: "uiUnifiedMoveToFolderCreateLabel hook unavailable",
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-move-to-folder-create-label") {
          servers.moveToFolderCreateLabelExpectations.push({
            part: body.part === "unified-label-poison" ? "unified-label-poison" : "imap-ghost",
            accountId: String(body.accountId ?? ""),
            providerKind: String(body.providerKind ?? ""),
            email: String(body.email ?? ""),
            activeAccountId: typeof body.activeAccountId === "string" ? body.activeAccountId : undefined,
            activeEmail: typeof body.activeEmail === "string" ? body.activeEmail : undefined,
            subject: String(body.subject ?? ""),
            labelName: String(body.labelName ?? ""),
            threadId: typeof body.threadId === "string" ? body.threadId : null,
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            threadLabelsAfter: Array.isArray(body.threadLabelsAfter) ? body.threadLabelsAfter.map(String) : [],
            definedLabelIds: Array.isArray(body.definedLabelIds) ? body.definedLabelIds.map(String) : [],
            ghostLabelsInSqlite: Array.isArray(body.ghostLabelsInSqlite) ? body.ghostLabelsInSqlite.map(String) : [],
            leakedIntoActiveSidebarDuringAction: Boolean(body.leakedIntoActiveSidebarDuringAction),
            leakedIntoActiveSidebarAfterClose: Boolean(body.leakedIntoActiveSidebarAfterClose),
            activeSidebarSnippet: typeof body.activeSidebarSnippet === "string" ? body.activeSidebarSnippet : null,
            createdInWrongAccountDb: Boolean(body.createdInWrongAccountDb),
          });
        } else if (url === "/fault/ui-wave85-contact-expansion") {
          const result = servers.syncHook.uiWave85CrossAccountContactExpansionTest
            ? await servers.syncHook.uiWave85CrossAccountContactExpansionTest({
                accountAId: String(body.accountAId ?? ""),
                accountAEmail: String(body.accountAEmail ?? ""),
                accountBId: String(body.accountBId ?? ""),
                accountBEmail: String(body.accountBEmail ?? ""),
                domain: String(body.domain ?? ""),
                accountAExecEmail: String(body.accountAExecEmail ?? ""),
                accountAExecFirstName: String(body.accountAExecFirstName ?? ""),
                accountAExecLastName: String(body.accountAExecLastName ?? ""),
                accountAExecSubject: String(body.accountAExecSubject ?? ""),
                accountBPeerEmail: String(body.accountBPeerEmail ?? ""),
                accountBPeerSubject: String(body.accountBPeerSubject ?? ""),
                templateId: String(body.templateId ?? ""),
                templateName: String(body.templateName ?? ""),
                templateShortcut: String(body.templateShortcut ?? ""),
                templateBodyHtml: String(body.templateBodyHtml ?? ""),
              })
            : {
                ok: false,
                error: "uiWave85CrossAccountContactExpansionTest hook unavailable",
                accountAContactPopulated: false,
                sameDomainSectionVisible: false,
                sameDomainLeakedEmail: false,
                sameDomainLeakedName: false,
                contactSidebarSnippet: null,
                snippetExpanded: false,
                composerBodyText: null,
                templateLeakedFirstName: false,
                templateLeakedLastName: false,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave85-contact-expansion") {
          servers.crossAccountContactExpansionExpectations.push({
            accountAId: String(body.accountAId ?? ""),
            accountAProviderKind: String(body.accountAProviderKind ?? ""),
            accountAEmail: String(body.accountAEmail ?? ""),
            accountBId: String(body.accountBId ?? ""),
            accountBProviderKind: String(body.accountBProviderKind ?? ""),
            accountBEmail: String(body.accountBEmail ?? ""),
            domain: String(body.domain ?? ""),
            accountAExecEmail: String(body.accountAExecEmail ?? ""),
            accountAExecFirstName: String(body.accountAExecFirstName ?? ""),
            accountAExecLastName: String(body.accountAExecLastName ?? ""),
            accountBPeerEmail: String(body.accountBPeerEmail ?? ""),
            templateShortcut: String(body.templateShortcut ?? ""),
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            accountAContactPopulated: Boolean(body.accountAContactPopulated),
            sameDomainSectionVisible: Boolean(body.sameDomainSectionVisible),
            sameDomainLeakedEmail: Boolean(body.sameDomainLeakedEmail),
            sameDomainLeakedName: Boolean(body.sameDomainLeakedName),
            contactSidebarSnippet: typeof body.contactSidebarSnippet === "string" ? body.contactSidebarSnippet : null,
            snippetExpanded: Boolean(body.snippetExpanded),
            composerBodyText: typeof body.composerBodyText === "string" ? body.composerBodyText : null,
            templateLeakedFirstName: Boolean(body.templateLeakedFirstName),
            templateLeakedLastName: Boolean(body.templateLeakedLastName),
          });
        } else if (url === "/fault/ui-wave86-modal-shortcuts") {
          const result = servers.syncHook.uiWave86ModalShortcutBleedthroughTest
            ? await servers.syncHook.uiWave86ModalShortcutBleedthroughTest({
                gmailAccountId: String(body.gmailAccountId ?? ""),
                gmailEmail: String(body.gmailEmail ?? ""),
                graphAccountId: String(body.graphAccountId ?? ""),
                graphEmail: String(body.graphEmail ?? ""),
                composerVictimSubject: String(body.composerVictimSubject ?? ""),
                modalArchiveVictimSubject: String(body.modalArchiveVictimSubject ?? ""),
                modalTrashVictimSubject: String(body.modalTrashVictimSubject ?? ""),
              })
            : {
                ok: false,
                error: "uiWave86ModalShortcutBleedthroughTest hook unavailable",
                composerOpened: false,
                composerVictimLabelsAfter: [],
                composerVictimTrashed: false,
                helpModalOpenedOnInbox: false,
                modalArchiveVictimLabelsAfter: [],
                modalArchiveVictimArchived: false,
                modalTrashVictimMovedToTrash: false,
                helpModalOpenedOnTrash: false,
                modalTrashVictimStillInDb: false,
                modalTrashVictimLabelsAfter: [],
                modalTrashVictimPermanentlyDeleted: false,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave86-modal-shortcuts") {
          servers.modalShortcutBleedthroughExpectations.push({
            gmailAccountId: String(body.gmailAccountId ?? ""),
            gmailEmail: String(body.gmailEmail ?? ""),
            graphAccountId: String(body.graphAccountId ?? ""),
            graphEmail: String(body.graphEmail ?? ""),
            composerVictimSubject: String(body.composerVictimSubject ?? ""),
            modalArchiveVictimSubject: String(body.modalArchiveVictimSubject ?? ""),
            modalTrashVictimSubject: String(body.modalTrashVictimSubject ?? ""),
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            composerOpened: Boolean(body.composerOpened),
            composerVictimLabelsAfter: Array.isArray(body.composerVictimLabelsAfter)
              ? body.composerVictimLabelsAfter.map(String)
              : [],
            composerVictimTrashed: Boolean(body.composerVictimTrashed),
            helpModalOpenedOnInbox: Boolean(body.helpModalOpenedOnInbox),
            modalArchiveVictimLabelsAfter: Array.isArray(body.modalArchiveVictimLabelsAfter)
              ? body.modalArchiveVictimLabelsAfter.map(String)
              : [],
            modalArchiveVictimArchived: Boolean(body.modalArchiveVictimArchived),
            modalTrashVictimMovedToTrash: Boolean(body.modalTrashVictimMovedToTrash),
            helpModalOpenedOnTrash: Boolean(body.helpModalOpenedOnTrash),
            modalTrashVictimStillInDb: Boolean(body.modalTrashVictimStillInDb),
            modalTrashVictimLabelsAfter: Array.isArray(body.modalTrashVictimLabelsAfter)
              ? body.modalTrashVictimLabelsAfter.map(String)
              : [],
            modalTrashVictimPermanentlyDeleted: Boolean(body.modalTrashVictimPermanentlyDeleted),
          });
        } else if (url === "/fault/ui-wave87-account-list-leak") {
          const result = servers.syncHook.uiWave87AccountListLeakTest
            ? await servers.syncHook.uiWave87AccountListLeakTest({
                accountId: String(body.accountId ?? ""),
                email: String(body.email ?? ""),
                starredTrashSubject: String(body.starredTrashSubject ?? ""),
                starredSpamSubject: String(body.starredSpamSubject ?? ""),
                snoozedSubject: String(body.snoozedSubject ?? ""),
                sameSecondDupSubject: String(body.sameSecondDupSubject ?? ""),
              })
            : {
                ok: false,
                error: "uiWave87AccountListLeakTest hook unavailable",
                starredTrashHasBothLabels: false,
                starredSpamHasBothLabels: false,
                snoozedIsMarkedSnoozed: false,
                sameSecondThreadMsgCount: 0,
                allMailShowsTrashed: false,
                allMailShowsSpammed: false,
                allMailShowsSnoozed: false,
                allMailSameSecondRowCount: 0,
                starredShowsTrashed: false,
                starredShowsSpammed: false,
                starredBadgeDelta: 0,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave87-account-list-leak") {
          servers.accountListLeakExpectations.push({
            accountId: String(body.accountId ?? ""),
            email: String(body.email ?? ""),
            starredTrashSubject: String(body.starredTrashSubject ?? ""),
            starredSpamSubject: String(body.starredSpamSubject ?? ""),
            snoozedSubject: String(body.snoozedSubject ?? ""),
            sameSecondDupSubject: String(body.sameSecondDupSubject ?? ""),
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            starredTrashHasBothLabels: Boolean(body.starredTrashHasBothLabels),
            starredSpamHasBothLabels: Boolean(body.starredSpamHasBothLabels),
            snoozedIsMarkedSnoozed: Boolean(body.snoozedIsMarkedSnoozed),
            sameSecondThreadMsgCount: Number(body.sameSecondThreadMsgCount ?? 0),
            allMailShowsTrashed: Boolean(body.allMailShowsTrashed),
            allMailShowsSpammed: Boolean(body.allMailShowsSpammed),
            allMailShowsSnoozed: Boolean(body.allMailShowsSnoozed),
            allMailSameSecondRowCount: Number(body.allMailSameSecondRowCount ?? 0),
            starredShowsTrashed: Boolean(body.starredShowsTrashed),
            starredShowsSpammed: Boolean(body.starredShowsSpammed),
            starredBadgeDelta: Number(body.starredBadgeDelta ?? 0),
          });
        } else if (url === "/fault/ui-wave88-snoozed-action-corruption") {
          const result = servers.syncHook.uiWave88SnoozedActionCorruptionTest
            ? await servers.syncHook.uiWave88SnoozedActionCorruptionTest({
                accountId: String(body.accountId ?? ""),
                email: String(body.email ?? ""),
                snoozeTrashSubject: String(body.snoozeTrashSubject ?? ""),
                snoozeSpamSubject: String(body.snoozeSpamSubject ?? ""),
                snoozeArchiveSubject: String(body.snoozeArchiveSubject ?? ""),
              })
            : {
                ok: false,
                error: "uiWave88SnoozedActionCorruptionTest hook unavailable",
                allThreeSnoozedInitially: false,
                snoozedBadgeDeltaAfterSnooze: 0,
                trashedHasTrashLabel: false,
                trashedStillIsSnoozed: false,
                trashedStillHasSnoozedLabel: false,
                spammedHasSpamLabel: false,
                spammedStillIsSnoozed: false,
                spammedStillHasSnoozedLabel: false,
                archivedStillIsSnoozed: false,
                archivedStillHasSnoozedLabel: false,
                snoozedViewStillShowsTrashed: false,
                snoozedViewStillShowsSpammed: false,
                snoozedViewStillShowsArchived: false,
                snoozedBadgeDeltaAfterActions: 0,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave88-snoozed-action-corruption") {
          servers.snoozedActionCorruptionExpectations.push({
            accountId: String(body.accountId ?? ""),
            email: String(body.email ?? ""),
            snoozeTrashSubject: String(body.snoozeTrashSubject ?? ""),
            snoozeSpamSubject: String(body.snoozeSpamSubject ?? ""),
            snoozeArchiveSubject: String(body.snoozeArchiveSubject ?? ""),
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            allThreeSnoozedInitially: Boolean(body.allThreeSnoozedInitially),
            snoozedBadgeDeltaAfterSnooze: Number(body.snoozedBadgeDeltaAfterSnooze ?? 0),
            trashedHasTrashLabel: Boolean(body.trashedHasTrashLabel),
            trashedStillIsSnoozed: Boolean(body.trashedStillIsSnoozed),
            trashedStillHasSnoozedLabel: Boolean(body.trashedStillHasSnoozedLabel),
            spammedHasSpamLabel: Boolean(body.spammedHasSpamLabel),
            spammedStillIsSnoozed: Boolean(body.spammedStillIsSnoozed),
            spammedStillHasSnoozedLabel: Boolean(body.spammedStillHasSnoozedLabel),
            archivedStillIsSnoozed: Boolean(body.archivedStillIsSnoozed),
            archivedStillHasSnoozedLabel: Boolean(body.archivedStillHasSnoozedLabel),
            snoozedViewStillShowsTrashed: Boolean(body.snoozedViewStillShowsTrashed),
            snoozedViewStillShowsSpammed: Boolean(body.snoozedViewStillShowsSpammed),
            snoozedViewStillShowsArchived: Boolean(body.snoozedViewStillShowsArchived),
            snoozedBadgeDeltaAfterActions: Number(body.snoozedBadgeDeltaAfterActions ?? 0),
          });
        } else if (url === "/fault/ui-wave89-nonmail-shortcuts") {
          const result = servers.syncHook.uiWave89NonMailShortcutBleedthroughTest
            ? await servers.syncHook.uiWave89NonMailShortcutBleedthroughTest({
                gmailAccountId: String(body.gmailAccountId ?? ""),
                gmailEmail: String(body.gmailEmail ?? ""),
                graphAccountId: String(body.graphAccountId ?? ""),
                graphEmail: String(body.graphEmail ?? ""),
                gmailVictimSubjectA: String(body.gmailVictimSubjectA ?? ""),
                gmailVictimSubjectB: String(body.gmailVictimSubjectB ?? ""),
                graphVictimSubject: String(body.graphVictimSubject ?? ""),
              })
            : {
                ok: false,
                error: "uiWave89NonMailShortcutBleedthroughTest hook unavailable",
                settingsOpened: false,
                settingsHashBeforeArrowDown: "",
                settingsHashAfterArrowDown: "",
                settingsHijackedToMail: false,
                tasksOpened: false,
                gmailVictimALabelsAfter: [],
                gmailVictimBLabelsAfter: [],
                gmailVictimsTrashedFromTasks: false,
                graphSettingsOpened: false,
                graphVictimLabelsAfter: [],
                graphVictimArchivedFromSettings: false,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave89-nonmail-shortcuts") {
          servers.nonMailShortcutBleedthroughExpectations.push({
            gmailAccountId: String(body.gmailAccountId ?? ""),
            gmailEmail: String(body.gmailEmail ?? ""),
            graphAccountId: String(body.graphAccountId ?? ""),
            graphEmail: String(body.graphEmail ?? ""),
            gmailVictimSubjectA: String(body.gmailVictimSubjectA ?? ""),
            gmailVictimSubjectB: String(body.gmailVictimSubjectB ?? ""),
            graphVictimSubject: String(body.graphVictimSubject ?? ""),
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            settingsOpened: Boolean(body.settingsOpened),
            settingsHashBeforeArrowDown: String(body.settingsHashBeforeArrowDown ?? ""),
            settingsHashAfterArrowDown: String(body.settingsHashAfterArrowDown ?? ""),
            settingsHijackedToMail: Boolean(body.settingsHijackedToMail),
            tasksOpened: Boolean(body.tasksOpened),
            gmailVictimALabelsAfter: Array.isArray(body.gmailVictimALabelsAfter)
              ? body.gmailVictimALabelsAfter.map(String)
              : [],
            gmailVictimBLabelsAfter: Array.isArray(body.gmailVictimBLabelsAfter)
              ? body.gmailVictimBLabelsAfter.map(String)
              : [],
            gmailVictimsTrashedFromTasks: Boolean(body.gmailVictimsTrashedFromTasks),
            graphSettingsOpened: Boolean(body.graphSettingsOpened),
            graphVictimLabelsAfter: Array.isArray(body.graphVictimLabelsAfter)
              ? body.graphVictimLabelsAfter.map(String)
              : [],
            graphVictimArchivedFromSettings: Boolean(body.graphVictimArchivedFromSettings),
          });
        } else if (url === "/fault/ui-wave90-baselines") {
          const result = servers.syncHook.uiWave90CaptureBaselines
            ? await servers.syncHook.uiWave90CaptureBaselines({
                gmailEmail: String(body.gmailEmail ?? ""),
                ewsEmail: String(body.ewsEmail ?? ""),
              })
            : {
                ok: false,
                error: "uiWave90CaptureBaselines hook unavailable",
                gmailInboxBadge: 0,
                gmailPromotionsBadge: 0,
                gmailPrimaryTabBadge: 0,
                ewsFocusedBadge: 0,
                ewsOtherBadge: 0,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/ui-wave90-category-badge-trash-leak") {
          const result = servers.syncHook.uiWave90CategoryAndBadgeTrashLeakTest
            ? await servers.syncHook.uiWave90CategoryAndBadgeTrashLeakTest({
                gmailAccountId: String(body.gmailAccountId ?? ""),
                gmailEmail: String(body.gmailEmail ?? ""),
                ewsAccountId: String(body.ewsAccountId ?? ""),
                ewsEmail: String(body.ewsEmail ?? ""),
                gmailPromoPartialTrashSubject: String(body.gmailPromoPartialTrashSubject ?? ""),
                ewsFocusedPartialTrashSubject: String(body.ewsFocusedPartialTrashSubject ?? ""),
                ewsOtherPartialTrashSubject: String(body.ewsOtherPartialTrashSubject ?? ""),
                baselineGmailInboxBadge: Number(body.baselineGmailInboxBadge ?? 0),
                baselineGmailPromotionsBadge: Number(body.baselineGmailPromotionsBadge ?? 0),
                baselineGmailPrimaryTabBadge: Number(body.baselineGmailPrimaryTabBadge ?? 0),
                baselineEwsFocusedBadge: Number(body.baselineEwsFocusedBadge ?? 0),
                baselineEwsOtherBadge: Number(body.baselineEwsOtherBadge ?? 0),
              })
            : {
                ok: false,
                error: "uiWave90CategoryAndBadgeTrashLeakTest hook unavailable",
                gmailPreconditionOk: false,
                ewsFocusedPreconditionOk: false,
                ewsOtherPreconditionOk: false,
                gmailInboxShowsPartialTrash: false,
                gmailInboxBadgeDelta: 0,
                gmailPromotionsBadgeDelta: 0,
                gmailPromotionsViewShowsPartialTrash: false,
                gmailPrimaryTabBadgeDelta: 0,
                gmailPrimaryCategoryShowsPartialTrash: false,
                ewsFocusedBadgeDelta: 0,
                ewsOtherBadgeDelta: 0,
                ewsFocusedViewShowsPartialTrash: false,
                ewsOtherViewShowsPartialTrash: false,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave90-category-badge-trash-leak") {
          servers.categoryAndBadgeTrashLeakExpectations.push({
            gmailAccountId: String(body.gmailAccountId ?? ""),
            gmailEmail: String(body.gmailEmail ?? ""),
            ewsAccountId: String(body.ewsAccountId ?? ""),
            ewsEmail: String(body.ewsEmail ?? ""),
            gmailPromoPartialTrashSubject: String(body.gmailPromoPartialTrashSubject ?? ""),
            ewsFocusedPartialTrashSubject: String(body.ewsFocusedPartialTrashSubject ?? ""),
            ewsOtherPartialTrashSubject: String(body.ewsOtherPartialTrashSubject ?? ""),
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            gmailPreconditionOk: Boolean(body.gmailPreconditionOk),
            ewsFocusedPreconditionOk: Boolean(body.ewsFocusedPreconditionOk),
            ewsOtherPreconditionOk: Boolean(body.ewsOtherPreconditionOk),
            preconditionDebug: typeof body.preconditionDebug === "string" ? body.preconditionDebug : "",
            gmailInboxShowsPartialTrash: Boolean(body.gmailInboxShowsPartialTrash),
            gmailInboxBadgeDelta: Number(body.gmailInboxBadgeDelta ?? 0),
            gmailPromotionsBadgeDelta: Number(body.gmailPromotionsBadgeDelta ?? 0),
            gmailPromotionsViewShowsPartialTrash: Boolean(body.gmailPromotionsViewShowsPartialTrash),
            gmailPrimaryTabBadgeDelta: Number(body.gmailPrimaryTabBadgeDelta ?? 0),
            gmailPrimaryCategoryShowsPartialTrash: Boolean(body.gmailPrimaryCategoryShowsPartialTrash),
            ewsFocusedBadgeDelta: Number(body.ewsFocusedBadgeDelta ?? 0),
            ewsOtherBadgeDelta: Number(body.ewsOtherBadgeDelta ?? 0),
            ewsFocusedViewShowsPartialTrash: Boolean(body.ewsFocusedViewShowsPartialTrash),
            ewsOtherViewShowsPartialTrash: Boolean(body.ewsOtherViewShowsPartialTrash),
          });
        } else if (url === "/fault/ui-wave91-snoozed-move-to-folder") {
          const result = servers.syncHook.uiWave91SnoozedMoveToFolderTest
            ? await servers.syncHook.uiWave91SnoozedMoveToFolderTest({
                gmailAccountId: String(body.gmailAccountId ?? ""),
                gmailEmail: String(body.gmailEmail ?? ""),
                imapAccountId: String(body.imapAccountId ?? ""),
                imapEmail: String(body.imapEmail ?? ""),
                gmailStarredSnoozedSubject: String(body.gmailStarredSnoozedSubject ?? ""),
                imapSnoozedSubject: String(body.imapSnoozedSubject ?? ""),
              })
            : {
                ok: false,
                error: "uiWave91SnoozedMoveToFolderTest hook unavailable",
                gmailStarredBeforeSnoozeBadge: 0,
                gmailStarredAfterSnoozeBadge: 0,
                gmailStarredViewShowsSnoozed: false,
                gmailSnoozedInitially: false,
                gmailMovedHasInboxLabel: false,
                gmailMovedStillIsSnoozed: false,
                gmailMovedStillHasSnoozedLabel: false,
                gmailInboxShowsMoved: false,
                gmailSnoozedViewStillShowsMoved: false,
                gmailSnoozedBadgeDeltaAfterMove: 0,
                imapSnoozedInitially: false,
                imapMovedHasInboxLabel: false,
                imapMovedStillIsSnoozed: false,
                imapMovedStillHasSnoozedLabel: false,
                imapInboxShowsMoved: false,
                imapSnoozedViewStillShowsMoved: false,
                imapSnoozedBadgeDeltaAfterMove: 0,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave91-snoozed-move-to-folder") {
          servers.snoozedMoveToFolderExpectations.push({
            gmailAccountId: String(body.gmailAccountId ?? ""),
            gmailEmail: String(body.gmailEmail ?? ""),
            imapAccountId: String(body.imapAccountId ?? ""),
            imapEmail: String(body.imapEmail ?? ""),
            gmailStarredSnoozedSubject: String(body.gmailStarredSnoozedSubject ?? ""),
            imapSnoozedSubject: String(body.imapSnoozedSubject ?? ""),
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            gmailStarredBeforeSnoozeBadge: Number(body.gmailStarredBeforeSnoozeBadge ?? 0),
            gmailStarredAfterSnoozeBadge: Number(body.gmailStarredAfterSnoozeBadge ?? 0),
            gmailStarredViewShowsSnoozed: Boolean(body.gmailStarredViewShowsSnoozed),
            gmailSnoozedInitially: Boolean(body.gmailSnoozedInitially),
            gmailMovedHasInboxLabel: Boolean(body.gmailMovedHasInboxLabel),
            gmailMovedStillIsSnoozed: Boolean(body.gmailMovedStillIsSnoozed),
            gmailMovedStillHasSnoozedLabel: Boolean(body.gmailMovedStillHasSnoozedLabel),
            gmailInboxShowsMoved: Boolean(body.gmailInboxShowsMoved),
            gmailSnoozedViewStillShowsMoved: Boolean(body.gmailSnoozedViewStillShowsMoved),
            gmailSnoozedBadgeDeltaAfterMove: Number(body.gmailSnoozedBadgeDeltaAfterMove ?? 0),
            imapSnoozedInitially: Boolean(body.imapSnoozedInitially),
            imapMovedHasInboxLabel: Boolean(body.imapMovedHasInboxLabel),
            imapMovedStillIsSnoozed: Boolean(body.imapMovedStillIsSnoozed),
            imapMovedStillHasSnoozedLabel: Boolean(body.imapMovedStillHasSnoozedLabel),
            imapInboxShowsMoved: Boolean(body.imapInboxShowsMoved),
            imapSnoozedViewStillShowsMoved: Boolean(body.imapSnoozedViewStillShowsMoved),
            imapSnoozedBadgeDeltaAfterMove: Number(body.imapSnoozedBadgeDeltaAfterMove ?? 0),
          });
        } else if (url === "/fault/ui-wave92-dnd-sidebar-corruption") {
          const result = servers.syncHook.uiWave92DndSidebarCorruptionTest
            ? await servers.syncHook.uiWave92DndSidebarCorruptionTest({
                gmailAccountId: String(body.gmailAccountId ?? ""),
                gmailEmail: String(body.gmailEmail ?? ""),
                graphAccountId: String(body.graphAccountId ?? ""),
                graphEmail: String(body.graphEmail ?? ""),
                gmailStarSubject: String(body.gmailStarSubject ?? ""),
                gmailSnoozeSubject: String(body.gmailSnoozeSubject ?? ""),
                graphTrashSubject: String(body.graphTrashSubject ?? ""),
              })
            : {
                ok: false,
                error: "uiWave92DndSidebarCorruptionTest hook unavailable",
                gmailStarDragPerformed: false,
                gmailStarLabelsAfter: [],
                gmailStarIsStarredFlagAfter: 0,
                gmailStarStillVisibleInInbox: false,
                graphTrashDragPerformed: false,
                graphTrashLabelsAfterSync: [],
                graphTrashVisibleInTrashAfterSync: false,
                gmailSnoozeDragPerformed: false,
                gmailSnoozeLabelsAfter: [],
                gmailSnoozeIsSnoozedFlagAfter: 0,
                gmailSnoozeStillVisibleInInbox: false,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave92-dnd-sidebar-corruption") {
          servers.dndSidebarCorruptionExpectations.push({
            gmailAccountId: String(body.gmailAccountId ?? ""),
            gmailEmail: String(body.gmailEmail ?? ""),
            graphAccountId: String(body.graphAccountId ?? ""),
            graphEmail: String(body.graphEmail ?? ""),
            gmailStarSubject: String(body.gmailStarSubject ?? ""),
            gmailSnoozeSubject: String(body.gmailSnoozeSubject ?? ""),
            graphTrashSubject: String(body.graphTrashSubject ?? ""),
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            gmailStarDragPerformed: Boolean(body.gmailStarDragPerformed),
            gmailStarLabelsAfter: Array.isArray(body.gmailStarLabelsAfter) ? body.gmailStarLabelsAfter.map(String) : [],
            gmailStarIsStarredFlagAfter: Number(body.gmailStarIsStarredFlagAfter ?? 0),
            gmailStarStillVisibleInInbox: Boolean(body.gmailStarStillVisibleInInbox),
            graphTrashDragPerformed: Boolean(body.graphTrashDragPerformed),
            graphTrashLabelsAfterSync: Array.isArray(body.graphTrashLabelsAfterSync) ? body.graphTrashLabelsAfterSync.map(String) : [],
            graphTrashVisibleInTrashAfterSync: Boolean(body.graphTrashVisibleInTrashAfterSync),
            gmailSnoozeDragPerformed: Boolean(body.gmailSnoozeDragPerformed),
            gmailSnoozeLabelsAfter: Array.isArray(body.gmailSnoozeLabelsAfter) ? body.gmailSnoozeLabelsAfter.map(String) : [],
            gmailSnoozeIsSnoozedFlagAfter: Number(body.gmailSnoozeIsSnoozedFlagAfter ?? 0),
            gmailSnoozeStillVisibleInInbox: Boolean(body.gmailSnoozeStillVisibleInInbox),
          });
        } else if (url === "/fault/ui-wave93-bundled-inbox-corruption") {
          const result = servers.syncHook.uiWave93BundledInboxCorruptionTest
            ? await servers.syncHook.uiWave93BundledInboxCorruptionTest({
                gmailAccountId: String(body.gmailAccountId ?? ""),
                gmailEmail: String(body.gmailEmail ?? ""),
                newsletterTargetSubject: String(body.newsletterTargetSubject ?? ""),
                newsletterReadSubject: String(body.newsletterReadSubject ?? ""),
                newsletterHeldSubject: String(body.newsletterHeldSubject ?? ""),
                newsletterPartialTrashSubject: String(body.newsletterPartialTrashSubject ?? ""),
                zeroMatchQuery: String(body.zeroMatchQuery ?? ""),
              })
            : {
                ok: false,
                error: "uiWave93BundledInboxCorruptionTest hook unavailable",
                bundleRowRendered: false,
                bundleCountInitial: 0,
                bundlePreviewInitial: "",
                expandedShowsHeldThread: false,
                expandedShowsPartialTrashThread: false,
                matchingSearchShowsTargetThread: false,
                matchingSearchBundleCount: null,
                zeroMatchSearchShowsPhantomBundle: false,
                zeroMatchSearchShowsEmptyState: false,
                unreadFilterShowsReadOnlyBundle: false,
                unreadFilterBundleCount: null,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave93-bundled-inbox-corruption") {
          servers.bundledInboxCorruptionExpectations.push({
            gmailAccountId: String(body.gmailAccountId ?? ""),
            gmailEmail: String(body.gmailEmail ?? ""),
            newsletterTargetSubject: String(body.newsletterTargetSubject ?? ""),
            newsletterReadSubject: String(body.newsletterReadSubject ?? ""),
            newsletterHeldSubject: String(body.newsletterHeldSubject ?? ""),
            newsletterPartialTrashSubject: String(body.newsletterPartialTrashSubject ?? ""),
            zeroMatchQuery: String(body.zeroMatchQuery ?? ""),
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            bundleRowRendered: Boolean(body.bundleRowRendered),
            bundleCountInitial: Number(body.bundleCountInitial ?? 0),
            bundlePreviewInitial: String(body.bundlePreviewInitial ?? ""),
            expandedShowsHeldThread: Boolean(body.expandedShowsHeldThread),
            expandedShowsPartialTrashThread: Boolean(body.expandedShowsPartialTrashThread),
            matchingSearchShowsTargetThread: Boolean(body.matchingSearchShowsTargetThread),
            matchingSearchBundleCount: typeof body.matchingSearchBundleCount === "number" ? body.matchingSearchBundleCount : null,
            zeroMatchSearchShowsPhantomBundle: Boolean(body.zeroMatchSearchShowsPhantomBundle),
            zeroMatchSearchShowsEmptyState: Boolean(body.zeroMatchSearchShowsEmptyState),
            unreadFilterShowsReadOnlyBundle: Boolean(body.unreadFilterShowsReadOnlyBundle),
            unreadFilterBundleCount: typeof body.unreadFilterBundleCount === "number" ? body.unreadFilterBundleCount : null,
          });
        } else if (url === "/fault/ui-wave94-opened-unread-zombie") {
          const result = servers.syncHook.uiWave94OpenedUnreadZombieAndDraftBadgeTest
            ? await servers.syncHook.uiWave94OpenedUnreadZombieAndDraftBadgeTest({
                gmailAccountId: String(body.gmailAccountId ?? ""),
                gmailEmail: String(body.gmailEmail ?? ""),
                gmailUrl: String(body.gmailUrl ?? ""),
                gmailSecret: String(body.gmailSecret ?? ""),
                unreadTrashSubject: String(body.unreadTrashSubject ?? ""),
                unreadArchiveSubject: String(body.unreadArchiveSubject ?? ""),
                sfUnreadSpamSubject: String(body.sfUnreadSpamSubject ?? ""),
                trashedDraftSubject: String(body.trashedDraftSubject ?? ""),
              })
            : {
                ok: false,
                error: "uiWave94OpenedUnreadZombieAndDraftBadgeTest hook unavailable",
                inboxUnreadSawTrashTargetBefore: false,
                inboxUnreadStillShowsTrashed: false,
                sqliteTrashTargetLabelsAfter: [],
                inboxUnreadSawArchiveTargetBefore: false,
                inboxUnreadStillShowsArchived: false,
                sqliteArchiveTargetLabelsAfter: [],
                sfUnreadSawSpamTargetBefore: false,
                sfUnreadStillShowsSpammed: false,
                sqliteSpamTargetLabelsAfter: [],
                draftsBadgeCount: null,
                draftsVisibleCount: 0,
                draftsViewShowsTrashedDraft: false,
                expectedNonTrashDraftCount: 0,
                rawDraftCountIncludingTrash: 0,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave94-opened-unread-zombie") {
          servers.openedUnreadZombieAndDraftBadgeExpectations.push({
            gmailAccountId: String(body.gmailAccountId ?? ""),
            gmailEmail: String(body.gmailEmail ?? ""),
            unreadTrashSubject: String(body.unreadTrashSubject ?? ""),
            unreadArchiveSubject: String(body.unreadArchiveSubject ?? ""),
            sfUnreadSpamSubject: String(body.sfUnreadSpamSubject ?? ""),
            trashedDraftSubject: String(body.trashedDraftSubject ?? ""),
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            inboxUnreadSawTrashTargetBefore: Boolean(body.inboxUnreadSawTrashTargetBefore),
            inboxUnreadStillShowsTrashed: Boolean(body.inboxUnreadStillShowsTrashed),
            sqliteTrashTargetLabelsAfter: Array.isArray(body.sqliteTrashTargetLabelsAfter)
              ? body.sqliteTrashTargetLabelsAfter.map(String)
              : [],
            inboxUnreadSawArchiveTargetBefore: Boolean(body.inboxUnreadSawArchiveTargetBefore),
            inboxUnreadStillShowsArchived: Boolean(body.inboxUnreadStillShowsArchived),
            sqliteArchiveTargetLabelsAfter: Array.isArray(body.sqliteArchiveTargetLabelsAfter)
              ? body.sqliteArchiveTargetLabelsAfter.map(String)
              : [],
            sfUnreadSawSpamTargetBefore: Boolean(body.sfUnreadSawSpamTargetBefore),
            sfUnreadStillShowsSpammed: Boolean(body.sfUnreadStillShowsSpammed),
            sqliteSpamTargetLabelsAfter: Array.isArray(body.sqliteSpamTargetLabelsAfter)
              ? body.sqliteSpamTargetLabelsAfter.map(String)
              : [],
            draftsBadgeCount: typeof body.draftsBadgeCount === "number" ? body.draftsBadgeCount : null,
            draftsVisibleCount: Number(body.draftsVisibleCount ?? 0),
            draftsViewShowsTrashedDraft: Boolean(body.draftsViewShowsTrashedDraft),
            expectedNonTrashDraftCount: Number(body.expectedNonTrashDraftCount ?? 0),
            rawDraftCountIncludingTrash: Number(body.rawDraftCountIncludingTrash ?? 0),
          });
        } else if (url === "/fault/ui-wave95-draft-badge-desync") {
          const result = servers.syncHook.uiWave95DraftBadgeLiveDesyncTest
            ? await servers.syncHook.uiWave95DraftBadgeLiveDesyncTest({
                gmailAccountId: String(body.gmailAccountId ?? ""),
                gmailEmail: String(body.gmailEmail ?? ""),
                standaloneDraftSubject: String(body.standaloneDraftSubject ?? ""),
                mixedTrashSubject: String(body.mixedTrashSubject ?? ""),
                mixedSpamSubject: String(body.mixedSpamSubject ?? ""),
              })
            : {
                ok: false,
                error: "uiWave95DraftBadgeLiveDesyncTest hook unavailable",
                draftsBadgeBeforeDelete: 0,
                sqliteDraftCountBeforeDelete: 0,
                draftsBadgeAfterDelete: 0,
                sqliteDraftCountAfterDelete: 0,
                deletedDraftStillVisibleInDraftsView: false,
                draftsBadgeBeforeTrash: 0,
                sqliteDraftCountBeforeTrash: 0,
                draftsBadgeAfterTrash: 0,
                sqliteDraftCountAfterTrash: 0,
                sqliteTrashedLabelsAfter: [],
                draftsBadgeBeforeSpam: 0,
                sqliteDraftCountBeforeSpam: 0,
                draftsBadgeAfterSpam: 0,
                sqliteDraftCountAfterSpam: 0,
                sqliteSpammedLabelsAfter: [],
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave95-draft-badge-desync") {
          servers.draftBadgeLiveDesyncExpectations.push({
            gmailAccountId: String(body.gmailAccountId ?? ""),
            gmailEmail: String(body.gmailEmail ?? ""),
            standaloneDraftSubject: String(body.standaloneDraftSubject ?? ""),
            mixedTrashSubject: String(body.mixedTrashSubject ?? ""),
            mixedSpamSubject: String(body.mixedSpamSubject ?? ""),
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            draftsBadgeBeforeDelete: Number(body.draftsBadgeBeforeDelete ?? 0),
            sqliteDraftCountBeforeDelete: Number(body.sqliteDraftCountBeforeDelete ?? 0),
            draftsBadgeAfterDelete: Number(body.draftsBadgeAfterDelete ?? 0),
            sqliteDraftCountAfterDelete: Number(body.sqliteDraftCountAfterDelete ?? 0),
            deletedDraftStillVisibleInDraftsView: Boolean(body.deletedDraftStillVisibleInDraftsView),
            draftsBadgeBeforeTrash: Number(body.draftsBadgeBeforeTrash ?? 0),
            sqliteDraftCountBeforeTrash: Number(body.sqliteDraftCountBeforeTrash ?? 0),
            draftsBadgeAfterTrash: Number(body.draftsBadgeAfterTrash ?? 0),
            sqliteDraftCountAfterTrash: Number(body.sqliteDraftCountAfterTrash ?? 0),
            sqliteTrashedLabelsAfter: Array.isArray(body.sqliteTrashedLabelsAfter)
              ? body.sqliteTrashedLabelsAfter.map(String)
              : [],
            draftsBadgeBeforeSpam: Number(body.draftsBadgeBeforeSpam ?? 0),
            sqliteDraftCountBeforeSpam: Number(body.sqliteDraftCountBeforeSpam ?? 0),
            draftsBadgeAfterSpam: Number(body.draftsBadgeAfterSpam ?? 0),
            sqliteDraftCountAfterSpam: Number(body.sqliteDraftCountAfterSpam ?? 0),
            sqliteSpammedLabelsAfter: Array.isArray(body.sqliteSpammedLabelsAfter)
              ? body.sqliteSpammedLabelsAfter.map(String)
              : [],
          });
        } else if (url === "/fault/ui-wave96-stale-reading-pane-toggle") {
          const result = servers.syncHook.uiWave96StaleReadingPaneToggleTest
            ? await servers.syncHook.uiWave96StaleReadingPaneToggleTest({
                gmailAccountId: String(body.gmailAccountId ?? ""),
                gmailEmail: String(body.gmailEmail ?? ""),
                unifiedStarSubject: String(body.unifiedStarSubject ?? ""),
                singleStarSubject: String(body.singleStarSubject ?? ""),
              })
            : {
                ok: false,
                error: "uiWave96StaleReadingPaneToggleTest hook unavailable",
                unifiedStarTitleBefore: null,
                sqliteUnifiedStarAfterUnstar: null,
                unifiedStillInStarredListAfterUnstar: false,
                unifiedStarTitleAfterUnstar: null,
                unifiedSecondClickAttempted: false,
                sqliteUnifiedStarAfterSecondClick: null,
                sqliteSingleStarAfterUnstar: null,
                singleReadTitleBeforeMarkUnread: null,
                sqliteSingleReadAfterMarkUnread: null,
                singleReadTitleAfterMarkUnread: null,
                singleReadSecondClickAttempted: false,
                sqliteSingleReadAfterSecondClick: null,
                singlePinTitleBeforePin: null,
                sqliteSinglePinAfterPin: null,
                singlePinTitleAfterPin: null,
                singlePinSecondClickAttempted: false,
                sqliteSinglePinAfterSecondClick: null,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave96-stale-reading-pane-toggle") {
          servers.staleReadingPaneToggleExpectations.push({
            gmailAccountId: String(body.gmailAccountId ?? ""),
            gmailEmail: String(body.gmailEmail ?? ""),
            unifiedStarSubject: String(body.unifiedStarSubject ?? ""),
            singleStarSubject: String(body.singleStarSubject ?? ""),
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            unifiedStarTitleBefore: typeof body.unifiedStarTitleBefore === "string" ? body.unifiedStarTitleBefore : null,
            sqliteUnifiedStarAfterUnstar: typeof body.sqliteUnifiedStarAfterUnstar === "number" ? body.sqliteUnifiedStarAfterUnstar : null,
            unifiedStillInStarredListAfterUnstar: Boolean(body.unifiedStillInStarredListAfterUnstar),
            unifiedStarTitleAfterUnstar: typeof body.unifiedStarTitleAfterUnstar === "string" ? body.unifiedStarTitleAfterUnstar : null,
            unifiedSecondClickAttempted: Boolean(body.unifiedSecondClickAttempted),
            sqliteUnifiedStarAfterSecondClick: typeof body.sqliteUnifiedStarAfterSecondClick === "number" ? body.sqliteUnifiedStarAfterSecondClick : null,
            sqliteSingleStarAfterUnstar: typeof body.sqliteSingleStarAfterUnstar === "number" ? body.sqliteSingleStarAfterUnstar : null,
            singleReadTitleBeforeMarkUnread: typeof body.singleReadTitleBeforeMarkUnread === "string" ? body.singleReadTitleBeforeMarkUnread : null,
            sqliteSingleReadAfterMarkUnread: typeof body.sqliteSingleReadAfterMarkUnread === "number" ? body.sqliteSingleReadAfterMarkUnread : null,
            singleReadTitleAfterMarkUnread: typeof body.singleReadTitleAfterMarkUnread === "string" ? body.singleReadTitleAfterMarkUnread : null,
            singleReadSecondClickAttempted: Boolean(body.singleReadSecondClickAttempted),
            sqliteSingleReadAfterSecondClick: typeof body.sqliteSingleReadAfterSecondClick === "number" ? body.sqliteSingleReadAfterSecondClick : null,
            singlePinTitleBeforePin: typeof body.singlePinTitleBeforePin === "string" ? body.singlePinTitleBeforePin : null,
            sqliteSinglePinAfterPin: typeof body.sqliteSinglePinAfterPin === "number" ? body.sqliteSinglePinAfterPin : null,
            singlePinTitleAfterPin: typeof body.singlePinTitleAfterPin === "string" ? body.singlePinTitleAfterPin : null,
            singlePinSecondClickAttempted: Boolean(body.singlePinSecondClickAttempted),
            sqliteSinglePinAfterSecondClick: typeof body.sqliteSinglePinAfterSecondClick === "number" ? body.sqliteSinglePinAfterSecondClick : null,
          });
        } else if (url === "/fault/ui-wave97-trash-spam-archive-exclusion") {
          const result = servers.syncHook.uiWave97TrashSpamArchiveMutualExclusionTest
            ? await servers.syncHook.uiWave97TrashSpamArchiveMutualExclusionTest({
                gmailAccountId: String(body.gmailAccountId ?? ""),
                gmailEmail: String(body.gmailEmail ?? ""),
                spamToTrashSubject: String(body.spamToTrashSubject ?? ""),
                trashToSpamSubject: String(body.trashToSpamSubject ?? ""),
                trashToArchiveSubject: String(body.trashToArchiveSubject ?? ""),
              })
            : {
                ok: false,
                error: "uiWave97TrashSpamArchiveMutualExclusionTest hook unavailable",
                sqliteSpamToTrashLabels: [],
                spamToTrashResurrectedInSpamUi: false,
                spamToTrashVisibleInTrashUi: false,
                sqliteTrashToSpamLabels: [],
                trashToSpamResurrectedInTrashUi: false,
                trashToSpamVisibleInSpamUi: false,
                archiveButtonOfferedInTrash: false,
                sqliteTrashToArchiveLabels: [],
                trashToArchiveVisibleInAllMailUi: false,
                trashToArchiveResurrectedInTrashUi: false,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave97-trash-spam-archive-exclusion") {
          servers.trashSpamArchiveMutualExclusionExpectations.push({
            gmailAccountId: String(body.gmailAccountId ?? ""),
            gmailEmail: String(body.gmailEmail ?? ""),
            spamToTrashSubject: String(body.spamToTrashSubject ?? ""),
            trashToSpamSubject: String(body.trashToSpamSubject ?? ""),
            trashToArchiveSubject: String(body.trashToArchiveSubject ?? ""),
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            sqliteSpamToTrashLabels: Array.isArray(body.sqliteSpamToTrashLabels) ? body.sqliteSpamToTrashLabels.map(String) : [],
            remoteSpamToTrashLabels: Array.isArray(body.remoteSpamToTrashLabels) ? body.remoteSpamToTrashLabels.map(String) : [],
            spamToTrashResurrectedInSpamUi: Boolean(body.spamToTrashResurrectedInSpamUi),
            spamToTrashVisibleInTrashUi: Boolean(body.spamToTrashVisibleInTrashUi),
            sqliteTrashToSpamLabels: Array.isArray(body.sqliteTrashToSpamLabels) ? body.sqliteTrashToSpamLabels.map(String) : [],
            remoteTrashToSpamLabels: Array.isArray(body.remoteTrashToSpamLabels) ? body.remoteTrashToSpamLabels.map(String) : [],
            trashToSpamResurrectedInTrashUi: Boolean(body.trashToSpamResurrectedInTrashUi),
            trashToSpamVisibleInSpamUi: Boolean(body.trashToSpamVisibleInSpamUi),
            archiveButtonOfferedInTrash: Boolean(body.archiveButtonOfferedInTrash),
            sqliteTrashToArchiveLabels: Array.isArray(body.sqliteTrashToArchiveLabels) ? body.sqliteTrashToArchiveLabels.map(String) : [],
            remoteTrashToArchiveLabels: Array.isArray(body.remoteTrashToArchiveLabels) ? body.remoteTrashToArchiveLabels.map(String) : [],
            trashToArchiveVisibleInAllMailUi: Boolean(body.trashToArchiveVisibleInAllMailUi),
            trashToArchiveResurrectedInTrashUi: Boolean(body.trashToArchiveResurrectedInTrashUi),
          });
        } else if (url === "/fault/ui-wave98-trash-spam-snooze-corruption") {
          const result = servers.syncHook.uiWave98TrashSpamSnoozeCorruptionTest
            ? await servers.syncHook.uiWave98TrashSpamSnoozeCorruptionTest({
                gmailAccountId: String(body.gmailAccountId ?? ""),
                gmailEmail: String(body.gmailEmail ?? ""),
                trashToSnoozeSubject: String(body.trashToSnoozeSubject ?? ""),
                spamToSnoozeSubject: String(body.spamToSnoozeSubject ?? ""),
                spamSnoozeUndoSubject: String(body.spamSnoozeUndoSubject ?? ""),
              })
            : {
                ok: false,
                error: "uiWave98TrashSpamSnoozeCorruptionTest hook unavailable",
                snoozeButtonOfferedInTrash: false,
                sqliteTrashToSnoozeLabels: [],
                sqliteTrashToSnoozeIsSnoozed: null,
                trashToSnoozeVisibleInSnoozedUi: false,
                trashToSnoozeResurrectedInTrashUi: false,
                snoozeButtonOfferedInSpam: false,
                sqliteSpamToSnoozeLabels: [],
                sqliteSpamToSnoozeIsSnoozed: null,
                spamToSnoozeVisibleInSnoozedUi: false,
                spamToSnoozeResurrectedInSpamUi: false,
                spamSnoozeUndoClicked: false,
                sqliteSpamSnoozeUndoLabels: [],
                sqliteSpamSnoozeUndoIsSnoozed: null,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave98-trash-spam-snooze-corruption") {
          servers.trashSpamSnoozeCorruptionExpectations.push({
            gmailAccountId: String(body.gmailAccountId ?? ""),
            gmailEmail: String(body.gmailEmail ?? ""),
            trashToSnoozeSubject: String(body.trashToSnoozeSubject ?? ""),
            spamToSnoozeSubject: String(body.spamToSnoozeSubject ?? ""),
            spamSnoozeUndoSubject: String(body.spamSnoozeUndoSubject ?? ""),
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            snoozeButtonOfferedInTrash: Boolean(body.snoozeButtonOfferedInTrash),
            sqliteTrashToSnoozeLabels: Array.isArray(body.sqliteTrashToSnoozeLabels) ? body.sqliteTrashToSnoozeLabels.map(String) : [],
            sqliteTrashToSnoozeIsSnoozed: typeof body.sqliteTrashToSnoozeIsSnoozed === "number" ? body.sqliteTrashToSnoozeIsSnoozed : null,
            remoteTrashToSnoozeLabels: Array.isArray(body.remoteTrashToSnoozeLabels) ? body.remoteTrashToSnoozeLabels.map(String) : [],
            trashToSnoozeVisibleInSnoozedUi: Boolean(body.trashToSnoozeVisibleInSnoozedUi),
            trashToSnoozeResurrectedInTrashUi: Boolean(body.trashToSnoozeResurrectedInTrashUi),
            snoozeButtonOfferedInSpam: Boolean(body.snoozeButtonOfferedInSpam),
            sqliteSpamToSnoozeLabels: Array.isArray(body.sqliteSpamToSnoozeLabels) ? body.sqliteSpamToSnoozeLabels.map(String) : [],
            sqliteSpamToSnoozeIsSnoozed: typeof body.sqliteSpamToSnoozeIsSnoozed === "number" ? body.sqliteSpamToSnoozeIsSnoozed : null,
            remoteSpamToSnoozeLabels: Array.isArray(body.remoteSpamToSnoozeLabels) ? body.remoteSpamToSnoozeLabels.map(String) : [],
            spamToSnoozeVisibleInSnoozedUi: Boolean(body.spamToSnoozeVisibleInSnoozedUi),
            spamToSnoozeResurrectedInSpamUi: Boolean(body.spamToSnoozeResurrectedInSpamUi),
            spamSnoozeUndoClicked: Boolean(body.spamSnoozeUndoClicked),
            sqliteSpamSnoozeUndoLabels: Array.isArray(body.sqliteSpamSnoozeUndoLabels) ? body.sqliteSpamSnoozeUndoLabels.map(String) : [],
            sqliteSpamSnoozeUndoIsSnoozed: typeof body.sqliteSpamSnoozeUndoIsSnoozed === "number" ? body.sqliteSpamSnoozeUndoIsSnoozed : null,
          });
        } else if (url === "/fault/ui-wave99-non-inbox-undo-inbox-injection") {
          const result = servers.syncHook.uiWave99NonInboxUndoInboxInjectionTest
            ? await servers.syncHook.uiWave99NonInboxUndoInboxInjectionTest({
                gmailAccountId: String(body.gmailAccountId ?? ""),
                gmailEmail: String(body.gmailEmail ?? ""),
                spamTrashUndoSubject: String(body.spamTrashUndoSubject ?? ""),
                trashArchiveUndoSubject: String(body.trashArchiveUndoSubject ?? ""),
                archivedTrashUndoSubject: String(body.archivedTrashUndoSubject ?? ""),
              })
            : {
                ok: false,
                error: "uiWave99NonInboxUndoInboxInjectionTest hook unavailable",
                spamTrashUndoClicked: false,
                sqliteSpamTrashUndoLabels: [],
                spamTrashUndoVisibleInInboxUi: false,
                trashArchiveUndoClicked: false,
                sqliteTrashArchiveUndoLabels: [],
                trashArchiveUndoVisibleInInboxUi: false,
                archivedTrashUndoClicked: false,
                sqliteArchivedTrashUndoLabels: [],
                archivedTrashUndoVisibleInInboxUi: false,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave99-non-inbox-undo-inbox-injection") {
          servers.nonInboxUndoInboxInjectionExpectations.push({
            gmailAccountId: String(body.gmailAccountId ?? ""),
            gmailEmail: String(body.gmailEmail ?? ""),
            spamTrashUndoSubject: String(body.spamTrashUndoSubject ?? ""),
            trashArchiveUndoSubject: String(body.trashArchiveUndoSubject ?? ""),
            archivedTrashUndoSubject: String(body.archivedTrashUndoSubject ?? ""),
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            spamTrashUndoClicked: Boolean(body.spamTrashUndoClicked),
            sqliteSpamTrashUndoLabels: Array.isArray(body.sqliteSpamTrashUndoLabels) ? body.sqliteSpamTrashUndoLabels.map(String) : [],
            remoteSpamTrashUndoLabels: Array.isArray(body.remoteSpamTrashUndoLabels) ? body.remoteSpamTrashUndoLabels.map(String) : [],
            spamTrashUndoVisibleInInboxUi: Boolean(body.spamTrashUndoVisibleInInboxUi),
            trashArchiveUndoClicked: Boolean(body.trashArchiveUndoClicked),
            sqliteTrashArchiveUndoLabels: Array.isArray(body.sqliteTrashArchiveUndoLabels) ? body.sqliteTrashArchiveUndoLabels.map(String) : [],
            remoteTrashArchiveUndoLabels: Array.isArray(body.remoteTrashArchiveUndoLabels) ? body.remoteTrashArchiveUndoLabels.map(String) : [],
            trashArchiveUndoVisibleInInboxUi: Boolean(body.trashArchiveUndoVisibleInInboxUi),
            archivedTrashUndoClicked: Boolean(body.archivedTrashUndoClicked),
            sqliteArchivedTrashUndoLabels: Array.isArray(body.sqliteArchivedTrashUndoLabels) ? body.sqliteArchivedTrashUndoLabels.map(String) : [],
            remoteArchivedTrashUndoLabels: Array.isArray(body.remoteArchivedTrashUndoLabels) ? body.remoteArchivedTrashUndoLabels.map(String) : [],
            archivedTrashUndoVisibleInInboxUi: Boolean(body.archivedTrashUndoVisibleInInboxUi),
          });
        } else if (url === "/fault/ui-wave100-snooze-undo-and-spam-mute") {
          const result = servers.syncHook.uiWave100SnoozeUndoAndSpamMuteTest
            ? await servers.syncHook.uiWave100SnoozeUndoAndSpamMuteTest({
                gmailAccountId: String(body.gmailAccountId ?? ""),
                gmailEmail: String(body.gmailEmail ?? ""),
                archivedSnoozeUndoSubject: String(body.archivedSnoozeUndoSubject ?? ""),
                snoozedTrashUndoSubject: String(body.snoozedTrashUndoSubject ?? ""),
                spamMuteSubject: String(body.spamMuteSubject ?? ""),
              })
            : {
                ok: false,
                error: "uiWave100SnoozeUndoAndSpamMuteTest hook unavailable",
                archivedSnoozeUndoClicked: false,
                sqliteArchivedSnoozeUndoLabels: [],
                sqliteArchivedSnoozeUndoIsSnoozed: null,
                archivedSnoozeUndoVisibleInInboxUi: false,
                snoozedTrashUndoClicked: false,
                sqliteSnoozedTrashUndoLabels: [],
                sqliteSnoozedTrashUndoIsSnoozed: null,
                sqliteSnoozedTrashUndoSnoozeUntil: null,
                snoozedTrashUndoVisibleInSnoozedUi: false,
                spamMuteClicked: false,
                sqliteSpamMuteLabels: [],
                spamMuteVisibleInAllMailUi: false,
                spamMuteStillInSpamUi: false,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave100-snooze-undo-and-spam-mute") {
          servers.snoozeUndoAndSpamMuteExpectations.push({
            gmailAccountId: String(body.gmailAccountId ?? ""),
            gmailEmail: String(body.gmailEmail ?? ""),
            archivedSnoozeUndoSubject: String(body.archivedSnoozeUndoSubject ?? ""),
            snoozedTrashUndoSubject: String(body.snoozedTrashUndoSubject ?? ""),
            spamMuteSubject: String(body.spamMuteSubject ?? ""),
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            archivedSnoozeUndoClicked: Boolean(body.archivedSnoozeUndoClicked),
            sqliteArchivedSnoozeUndoLabels: Array.isArray(body.sqliteArchivedSnoozeUndoLabels) ? body.sqliteArchivedSnoozeUndoLabels.map(String) : [],
            sqliteArchivedSnoozeUndoIsSnoozed: typeof body.sqliteArchivedSnoozeUndoIsSnoozed === "number" ? body.sqliteArchivedSnoozeUndoIsSnoozed : null,
            archivedSnoozeUndoVisibleInInboxUi: Boolean(body.archivedSnoozeUndoVisibleInInboxUi),
            snoozedTrashUndoClicked: Boolean(body.snoozedTrashUndoClicked),
            sqliteSnoozedTrashUndoLabels: Array.isArray(body.sqliteSnoozedTrashUndoLabels) ? body.sqliteSnoozedTrashUndoLabels.map(String) : [],
            sqliteSnoozedTrashUndoIsSnoozed: typeof body.sqliteSnoozedTrashUndoIsSnoozed === "number" ? body.sqliteSnoozedTrashUndoIsSnoozed : null,
            sqliteSnoozedTrashUndoSnoozeUntil: typeof body.sqliteSnoozedTrashUndoSnoozeUntil === "number" ? body.sqliteSnoozedTrashUndoSnoozeUntil : null,
            snoozedTrashUndoVisibleInSnoozedUi: Boolean(body.snoozedTrashUndoVisibleInSnoozedUi),
            spamMuteClicked: Boolean(body.spamMuteClicked),
            sqliteSpamMuteLabels: Array.isArray(body.sqliteSpamMuteLabels) ? body.sqliteSpamMuteLabels.map(String) : [],
            remoteSpamMuteLabels: Array.isArray(body.remoteSpamMuteLabels) ? body.remoteSpamMuteLabels.map(String) : [],
            spamMuteVisibleInAllMailUi: Boolean(body.spamMuteVisibleInAllMailUi),
            spamMuteStillInSpamUi: Boolean(body.spamMuteStillInSpamUi),
          });
        } else if (url === "/fault/ui-wave101-electron-fs-ipc-path-traversal") {
          const result = servers.syncHook.uiWave101ElectronFsIpcPathTraversalTest
            ? await servers.syncHook.uiWave101ElectronFsIpcPathTraversalTest()
            : {
                ok: false,
                error: "uiWave101ElectronFsIpcPathTraversalTest hook unavailable",
                relExistsAllowed: false,
                absExistsAllowed: false,
                relReadTextLeaked: false,
                absReadTextLeaked: false,
                relReadBytesLeaked: false,
                absReadBytesLeaked: false,
                relWriteTextCreatedOutside: false,
                absWriteFileCreatedOutside: false,
                relMkdirCreatedOutside: false,
                relRemoveDeletedOutside: false,
                absRemoveDeletedOutside: false,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave101-electron-fs-ipc-path-traversal") {
          servers.electronFsIpcPathTraversalExpectations.push({
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            relExistsAllowed: Boolean(body.relExistsAllowed),
            absExistsAllowed: Boolean(body.absExistsAllowed),
            relReadTextLeaked: Boolean(body.relReadTextLeaked),
            absReadTextLeaked: Boolean(body.absReadTextLeaked),
            relReadBytesLeaked: Boolean(body.relReadBytesLeaked),
            absReadBytesLeaked: Boolean(body.absReadBytesLeaked),
            relWriteTextCreatedOutside: Boolean(body.relWriteTextCreatedOutside),
            absWriteFileCreatedOutside: Boolean(body.absWriteFileCreatedOutside),
            relMkdirCreatedOutside: Boolean(body.relMkdirCreatedOutside),
            relRemoveDeletedOutside: Boolean(body.relRemoveDeletedOutside),
            absRemoveDeletedOutside: Boolean(body.absRemoveDeletedOutside),
          });
        } else if (url === "/fault/ui-wave102-dnd-snooze-and-ews-folder-corruption") {
          const result = servers.syncHook.uiWave102DndSnoozeAndEwsFolderCorruptionTest
            ? await servers.syncHook.uiWave102DndSnoozeAndEwsFolderCorruptionTest({
                gmailAccountId: String(body.gmailAccountId ?? ""),
                gmailEmail: String(body.gmailEmail ?? ""),
                ewsAccountId: String(body.ewsAccountId ?? ""),
                ewsEmail: String(body.ewsEmail ?? ""),
                gmailLabelName: String(body.gmailLabelName ?? ""),
                gmailSnoozeSubject: String(body.gmailSnoozeSubject ?? ""),
                ewsTrashToFocusedSubject: String(body.ewsTrashToFocusedSubject ?? ""),
                ewsSpamToOtherSubject: String(body.ewsSpamToOtherSubject ?? ""),
              })
            : {
                gmailAccountId: String(body.gmailAccountId ?? ""),
                gmailEmail: String(body.gmailEmail ?? ""),
                ewsAccountId: String(body.ewsAccountId ?? ""),
                ewsEmail: String(body.ewsEmail ?? ""),
                gmailLabelName: String(body.gmailLabelName ?? ""),
                gmailSnoozeSubject: String(body.gmailSnoozeSubject ?? ""),
                ewsTrashToFocusedSubject: String(body.ewsTrashToFocusedSubject ?? ""),
                ewsSpamToOtherSubject: String(body.ewsSpamToOtherSubject ?? ""),
                ok: false,
                error: "uiWave102DndSnoozeAndEwsFolderCorruptionTest hook unavailable",
                gmailLabelCreated: false,
                gmailSnoozeDragPerformed: false,
                gmailSnoozedBadgeBefore: 0,
                gmailSnoozedBadgeAfter: 0,
                gmailSnoozeLabelsAfter: [],
                gmailSnoozeIsSnoozedFlagAfter: 0,
                gmailSnoozeUntilAfter: null,
                gmailVisibleInTargetLabelUi: false,
                gmailVisibleInAllMailUi: false,
                ewsTrashDragPerformed: false,
                ewsTrashLabelsAfter: [],
                ewsTrashVisibleInFocusedUi: false,
                ewsSpamDragPerformed: false,
                ewsSpamLabelsAfter: [],
                ewsSpamVisibleInOtherUi: false,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave102-dnd-snooze-and-ews-folder-corruption") {
          servers.dndSnoozeAndEwsFolderCorruptionExpectations.push({
            gmailAccountId: String(body.gmailAccountId ?? ""),
            gmailEmail: String(body.gmailEmail ?? ""),
            ewsAccountId: String(body.ewsAccountId ?? ""),
            ewsEmail: String(body.ewsEmail ?? ""),
            gmailLabelName: String(body.gmailLabelName ?? ""),
            gmailSnoozeSubject: String(body.gmailSnoozeSubject ?? ""),
            ewsTrashToFocusedSubject: String(body.ewsTrashToFocusedSubject ?? ""),
            ewsSpamToOtherSubject: String(body.ewsSpamToOtherSubject ?? ""),
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            gmailLabelCreated: Boolean(body.gmailLabelCreated),
            gmailSnoozeDragPerformed: Boolean(body.gmailSnoozeDragPerformed),
            gmailSnoozedBadgeBefore: Number(body.gmailSnoozedBadgeBefore ?? 0),
            gmailSnoozedBadgeAfter: Number(body.gmailSnoozedBadgeAfter ?? 0),
            gmailSnoozeLabelsAfter: Array.isArray(body.gmailSnoozeLabelsAfter) ? body.gmailSnoozeLabelsAfter.map(String) : [],
            gmailSnoozeIsSnoozedFlagAfter: Number(body.gmailSnoozeIsSnoozedFlagAfter ?? 0),
            gmailSnoozeUntilAfter: body.gmailSnoozeUntilAfter == null ? null : Number(body.gmailSnoozeUntilAfter),
            gmailVisibleInTargetLabelUi: Boolean(body.gmailVisibleInTargetLabelUi),
            gmailVisibleInAllMailUi: Boolean(body.gmailVisibleInAllMailUi),
            ewsTrashDragPerformed: Boolean(body.ewsTrashDragPerformed),
            ewsTrashLabelsAfter: Array.isArray(body.ewsTrashLabelsAfter) ? body.ewsTrashLabelsAfter.map(String) : [],
            ewsTrashVisibleInFocusedUi: Boolean(body.ewsTrashVisibleInFocusedUi),
            ewsSpamDragPerformed: Boolean(body.ewsSpamDragPerformed),
            ewsSpamLabelsAfter: Array.isArray(body.ewsSpamLabelsAfter) ? body.ewsSpamLabelsAfter.map(String) : [],
            ewsSpamVisibleInOtherUi: Boolean(body.ewsSpamVisibleInOtherUi),
          });
        } else if (url === "/fault/ui-wave103-exchange-archived-trash-undo") {
          const result = servers.syncHook.uiWave103ExchangeArchivedTrashUndoTest
            ? await servers.syncHook.uiWave103ExchangeArchivedTrashUndoTest({
                graphAccountId: String(body.graphAccountId ?? ""),
                graphEmail: String(body.graphEmail ?? ""),
                graphSubject: String(body.graphSubject ?? ""),
                ewsAccountId: String(body.ewsAccountId ?? ""),
                ewsEmail: String(body.ewsEmail ?? ""),
                ewsSubject: String(body.ewsSubject ?? ""),
              })
            : {
                graphAccountId: String(body.graphAccountId ?? ""),
                graphEmail: String(body.graphEmail ?? ""),
                graphSubject: String(body.graphSubject ?? ""),
                ewsAccountId: String(body.ewsAccountId ?? ""),
                ewsEmail: String(body.ewsEmail ?? ""),
                ewsSubject: String(body.ewsSubject ?? ""),
                ok: false,
                error: "uiWave103ExchangeArchivedTrashUndoTest hook unavailable",
                graphArchivedOk: false,
                graphUndoClicked: false,
                graphLabelsAfterUndo: [],
                graphServerInTrash: false,
                graphServerLocation: "unknown",
                ewsArchivedOk: false,
                ewsUndoClicked: false,
                ewsLabelsAfterUndo: [],
                ewsServerInTrash: false,
                ewsServerLocation: "unknown",
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave103-exchange-archived-trash-undo") {
          servers.exchangeArchivedTrashUndoExpectations.push({
            graphAccountId: String(body.graphAccountId ?? ""),
            graphEmail: String(body.graphEmail ?? ""),
            graphSubject: String(body.graphSubject ?? ""),
            ewsAccountId: String(body.ewsAccountId ?? ""),
            ewsEmail: String(body.ewsEmail ?? ""),
            ewsSubject: String(body.ewsSubject ?? ""),
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            graphArchivedOk: Boolean(body.graphArchivedOk),
            graphUndoClicked: Boolean(body.graphUndoClicked),
            graphLabelsAfterUndo: Array.isArray(body.graphLabelsAfterUndo) ? body.graphLabelsAfterUndo.map(String) : [],
            graphServerInTrash: false,
            graphServerLocation: "pending",
            ewsArchivedOk: Boolean(body.ewsArchivedOk),
            ewsUndoClicked: Boolean(body.ewsUndoClicked),
            ewsLabelsAfterUndo: Array.isArray(body.ewsLabelsAfterUndo) ? body.ewsLabelsAfterUndo.map(String) : [],
            ewsServerInTrash: false,
            ewsServerLocation: "pending",
          });
        } else if (url === "/fault/ui-wave104-exchange-dnd-archive-hijack") {
          const result = servers.syncHook.uiWave104ExchangeDndArchiveHijackTest
            ? await servers.syncHook.uiWave104ExchangeDndArchiveHijackTest({
                graphAccountId: String(body.graphAccountId ?? ""),
                graphEmail: String(body.graphEmail ?? ""),
                graphTrashToInboxSubject: String(body.graphTrashToInboxSubject ?? ""),
                graphSpamToInboxSubject: String(body.graphSpamToInboxSubject ?? ""),
                ewsAccountId: String(body.ewsAccountId ?? ""),
                ewsEmail: String(body.ewsEmail ?? ""),
                ewsTrashToFocusedSubject: String(body.ewsTrashToFocusedSubject ?? ""),
              })
            : {
                graphAccountId: String(body.graphAccountId ?? ""),
                graphEmail: String(body.graphEmail ?? ""),
                graphTrashToInboxSubject: String(body.graphTrashToInboxSubject ?? ""),
                graphSpamToInboxSubject: String(body.graphSpamToInboxSubject ?? ""),
                ewsAccountId: String(body.ewsAccountId ?? ""),
                ewsEmail: String(body.ewsEmail ?? ""),
                ewsTrashToFocusedSubject: String(body.ewsTrashToFocusedSubject ?? ""),
                ok: false,
                error: "uiWave104ExchangeDndArchiveHijackTest hook unavailable",
                graphTrashDragOk: false,
                graphTrashLabelsAfterDrag: [],
                graphTrashServerInInbox: false,
                graphTrashServerInArchive: false,
                graphTrashServerLocation: "unknown",
                graphSpamDragOk: false,
                graphSpamLabelsAfterDrag: [],
                graphSpamServerInInbox: false,
                graphSpamServerInArchive: false,
                graphSpamServerLocation: "unknown",
                ewsTrashDragOk: false,
                ewsTrashLabelsAfterDrag: [],
                ewsTrashServerInInbox: false,
                ewsTrashServerInArchive: false,
                ewsTrashServerLocation: "unknown",
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave104-exchange-dnd-archive-hijack") {
          servers.exchangeDndArchiveHijackExpectations.push({
            graphAccountId: String(body.graphAccountId ?? ""),
            graphEmail: String(body.graphEmail ?? ""),
            graphTrashToInboxSubject: String(body.graphTrashToInboxSubject ?? ""),
            graphSpamToInboxSubject: String(body.graphSpamToInboxSubject ?? ""),
            ewsAccountId: String(body.ewsAccountId ?? ""),
            ewsEmail: String(body.ewsEmail ?? ""),
            ewsTrashToFocusedSubject: String(body.ewsTrashToFocusedSubject ?? ""),
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            graphTrashDragOk: Boolean(body.graphTrashDragOk),
            graphTrashLabelsAfterDrag: Array.isArray(body.graphTrashLabelsAfterDrag) ? body.graphTrashLabelsAfterDrag.map(String) : [],
            graphTrashServerInInbox: false,
            graphTrashServerInArchive: false,
            graphTrashServerLocation: "pending",
            graphSpamDragOk: Boolean(body.graphSpamDragOk),
            graphSpamLabelsAfterDrag: Array.isArray(body.graphSpamLabelsAfterDrag) ? body.graphSpamLabelsAfterDrag.map(String) : [],
            graphSpamServerInInbox: false,
            graphSpamServerInArchive: false,
            graphSpamServerLocation: "pending",
            ewsTrashDragOk: Boolean(body.ewsTrashDragOk),
            ewsTrashLabelsAfterDrag: Array.isArray(body.ewsTrashLabelsAfterDrag) ? body.ewsTrashLabelsAfterDrag.map(String) : [],
            ewsTrashServerInInbox: false,
            ewsTrashServerInArchive: false,
            ewsTrashServerLocation: "pending",
          });
        } else if (url === "/fault/ui-wave105-spam-trash-unsubscribe-archive-hijack") {
          const result = servers.syncHook.uiWave105SpamTrashUnsubscribeArchiveHijackTest
            ? await servers.syncHook.uiWave105SpamTrashUnsubscribeArchiveHijackTest({
                gmailAccountId: String(body.gmailAccountId ?? ""),
                gmailEmail: String(body.gmailEmail ?? ""),
                gmailSpamSubject: String(body.gmailSpamSubject ?? ""),
                gmailTrashSubject: String(body.gmailTrashSubject ?? ""),
                imapAccountId: String(body.imapAccountId ?? ""),
                imapEmail: String(body.imapEmail ?? ""),
                imapSpamSubject: String(body.imapSpamSubject ?? ""),
              })
            : {
                gmailAccountId: String(body.gmailAccountId ?? ""),
                gmailEmail: String(body.gmailEmail ?? ""),
                gmailSpamSubject: String(body.gmailSpamSubject ?? ""),
                gmailTrashSubject: String(body.gmailTrashSubject ?? ""),
                imapAccountId: String(body.imapAccountId ?? ""),
                imapEmail: String(body.imapEmail ?? ""),
                imapSpamSubject: String(body.imapSpamSubject ?? ""),
                ok: false,
                error: "uiWave105SpamTrashUnsubscribeArchiveHijackTest hook unavailable",
                gmailSpamUnsubClicked: false,
                gmailSpamLabelsAfterUnsub: [],
                gmailSpamServerLabels: [],
                gmailTrashUnsubClicked: false,
                gmailTrashLabelsAfterUnsub: [],
                gmailTrashServerLabels: [],
                imapSpamUnsubClicked: false,
                imapSpamLabelsAfterUnsub: [],
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave105-spam-trash-unsubscribe-archive-hijack") {
          servers.spamTrashUnsubscribeArchiveHijackExpectations.push({
            gmailAccountId: String(body.gmailAccountId ?? ""),
            gmailEmail: String(body.gmailEmail ?? ""),
            gmailSpamSubject: String(body.gmailSpamSubject ?? ""),
            gmailTrashSubject: String(body.gmailTrashSubject ?? ""),
            imapAccountId: String(body.imapAccountId ?? ""),
            imapEmail: String(body.imapEmail ?? ""),
            imapSpamSubject: String(body.imapSpamSubject ?? ""),
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            gmailSpamUnsubClicked: Boolean(body.gmailSpamUnsubClicked),
            gmailSpamLabelsAfterUnsub: Array.isArray(body.gmailSpamLabelsAfterUnsub) ? body.gmailSpamLabelsAfterUnsub.map(String) : [],
            gmailSpamServerLabels: [],
            gmailTrashUnsubClicked: Boolean(body.gmailTrashUnsubClicked),
            gmailTrashLabelsAfterUnsub: Array.isArray(body.gmailTrashLabelsAfterUnsub) ? body.gmailTrashLabelsAfterUnsub.map(String) : [],
            gmailTrashServerLabels: [],
            imapSpamUnsubClicked: Boolean(body.imapSpamUnsubClicked),
            imapSpamLabelsAfterUnsub: Array.isArray(body.imapSpamLabelsAfterUnsub) ? body.imapSpamLabelsAfterUnsub.map(String) : [],
          });
        } else if (url === "/fault/inject-raw-exchange-folder") {
          // Wave 106: deliver a raw RFC 5322 message directly into a specific (custom) Exchange folder.
          const kind = String(body.providerKind ?? "");
          const email = String(body.email ?? "");
          const folderId = String(body.folderId ?? "");
          const raw = Buffer.from(String(body.rawBase64 ?? ""), "base64");
          let injectedId = "";
          let injectedFolderId = "";
          if (kind === "ews") {
            const it = servers.ews.injectRawItem(email, folderId, raw);
            injectedId = it.id;
            injectedFolderId = it.parentFolderId;
          } else if (kind === "msgraph") {
            const m = servers.graph.injectRawMessage(email, folderId, raw);
            injectedId = m.id;
            injectedFolderId = m.parentFolderId;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: Boolean(injectedId) && injectedFolderId === folderId, injectedId, injectedFolderId }));
          return;
        } else if (url === "/fault/ui-wave106-exchange-custom-folder-trash-undo") {
          const params106 = {
            graphAccountId: String(body.graphAccountId ?? ""),
            graphEmail: String(body.graphEmail ?? ""),
            graphFolderName: String(body.graphFolderName ?? ""),
            graphFolderId: String(body.graphFolderId ?? ""),
            graphSubject: String(body.graphSubject ?? ""),
            ewsAccountId: String(body.ewsAccountId ?? ""),
            ewsEmail: String(body.ewsEmail ?? ""),
            ewsFolderName: String(body.ewsFolderName ?? ""),
            ewsFolderId: String(body.ewsFolderId ?? ""),
            ewsSubject: String(body.ewsSubject ?? ""),
          };
          const result: ExchangeCustomFolderTrashUndoCheck = servers.syncHook.uiWave106ExchangeCustomFolderTrashUndoTest
            ? await servers.syncHook.uiWave106ExchangeCustomFolderTrashUndoTest(params106)
            : {
                ...params106,
                ok: false,
                error: "uiWave106ExchangeCustomFolderTrashUndoTest hook unavailable",
                graphFolderLabelBefore: null,
                graphUndoClicked: false,
                graphLabelsAfterUndo: [],
                graphServerInCustomFolder: false,
                graphServerInArchive: false,
                graphServerInTrash: false,
                graphServerLocation: "unknown",
                ewsFolderLabelBefore: null,
                ewsUndoClicked: false,
                ewsLabelsAfterUndo: [],
                ewsServerInCustomFolder: false,
                ewsServerInArchive: false,
                ewsServerInTrash: false,
                ewsServerLocation: "unknown",
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave106-exchange-custom-folder-trash-undo") {
          servers.exchangeCustomFolderTrashUndoExpectations.push({
            graphAccountId: String(body.graphAccountId ?? ""),
            graphEmail: String(body.graphEmail ?? ""),
            graphFolderName: String(body.graphFolderName ?? ""),
            graphFolderId: String(body.graphFolderId ?? ""),
            graphSubject: String(body.graphSubject ?? ""),
            ewsAccountId: String(body.ewsAccountId ?? ""),
            ewsEmail: String(body.ewsEmail ?? ""),
            ewsFolderName: String(body.ewsFolderName ?? ""),
            ewsFolderId: String(body.ewsFolderId ?? ""),
            ewsSubject: String(body.ewsSubject ?? ""),
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            graphFolderLabelBefore: typeof body.graphFolderLabelBefore === "string" ? body.graphFolderLabelBefore : null,
            graphUndoClicked: Boolean(body.graphUndoClicked),
            graphLabelsAfterUndo: Array.isArray(body.graphLabelsAfterUndo) ? body.graphLabelsAfterUndo.map(String) : [],
            graphServerInCustomFolder: false,
            graphServerInArchive: false,
            graphServerInTrash: false,
            graphServerLocation: "pending",
            ewsFolderLabelBefore: typeof body.ewsFolderLabelBefore === "string" ? body.ewsFolderLabelBefore : null,
            ewsUndoClicked: Boolean(body.ewsUndoClicked),
            ewsLabelsAfterUndo: Array.isArray(body.ewsLabelsAfterUndo) ? body.ewsLabelsAfterUndo.map(String) : [],
            ewsServerInCustomFolder: false,
            ewsServerInArchive: false,
            ewsServerInTrash: false,
            ewsServerLocation: "pending",
          });
        } else if (url === "/fault/ui-wave110-exchange-trash-spam-archive-noop") {
          const params110 = {
            graphAccountId: String(body.graphAccountId ?? ""),
            graphEmail: String(body.graphEmail ?? ""),
            graphTrashSubject: String(body.graphTrashSubject ?? ""),
            graphSpamSubject: String(body.graphSpamSubject ?? ""),
            ewsAccountId: String(body.ewsAccountId ?? ""),
            ewsEmail: String(body.ewsEmail ?? ""),
            ewsTrashSubject: String(body.ewsTrashSubject ?? ""),
            ewsSpamSubject: String(body.ewsSpamSubject ?? ""),
          };
          const emptyCase110 = (sourceFolder: "TRASH" | "SPAM", subject: string) => ({
            sourceFolder,
            subject,
            setupLabelsBeforeArchive: [] as string[],
            archiveClicked: false,
            labelsAfterArchive: [] as string[],
            messageFolderAfterArchive: null as string | null,
            serverInArchive: false,
            serverInTrash: false,
            serverInSpam: false,
            serverLocation: "unknown",
          });
          const result: ExchangeTrashSpamArchiveNoopCheck = servers.syncHook.uiWave110ExchangeTrashSpamArchiveNoopTest
            ? await servers.syncHook.uiWave110ExchangeTrashSpamArchiveNoopTest(params110)
            : {
                graphAccountId: params110.graphAccountId,
                graphEmail: params110.graphEmail,
                ewsAccountId: params110.ewsAccountId,
                ewsEmail: params110.ewsEmail,
                ok: false,
                error: "uiWave110ExchangeTrashSpamArchiveNoopTest hook unavailable",
                graphTrash: emptyCase110("TRASH", params110.graphTrashSubject),
                graphSpam: emptyCase110("SPAM", params110.graphSpamSubject),
                ewsTrash: emptyCase110("TRASH", params110.ewsTrashSubject),
                ewsSpam: emptyCase110("SPAM", params110.ewsSpamSubject),
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave110-exchange-trash-spam-archive-noop") {
          const normCase = (raw: unknown, sourceFolder: "TRASH" | "SPAM") => {
            const c = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
            return {
              sourceFolder,
              subject: String(c.subject ?? ""),
              setupLabelsBeforeArchive: Array.isArray(c.setupLabelsBeforeArchive) ? c.setupLabelsBeforeArchive.map(String) : [],
              archiveClicked: Boolean(c.archiveClicked),
              labelsAfterArchive: Array.isArray(c.labelsAfterArchive) ? c.labelsAfterArchive.map(String) : [],
              messageFolderAfterArchive: typeof c.messageFolderAfterArchive === "string" ? c.messageFolderAfterArchive : null,
              serverInArchive: false,
              serverInTrash: false,
              serverInSpam: false,
              serverLocation: "pending",
            };
          };
          servers.exchangeTrashSpamArchiveNoopExpectations.push({
            graphAccountId: String(body.graphAccountId ?? ""),
            graphEmail: String(body.graphEmail ?? ""),
            ewsAccountId: String(body.ewsAccountId ?? ""),
            ewsEmail: String(body.ewsEmail ?? ""),
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            graphTrash: normCase(body.graphTrash, "TRASH"),
            graphSpam: normCase(body.graphSpam, "SPAM"),
            ewsTrash: normCase(body.ewsTrash, "TRASH"),
            ewsSpam: normCase(body.ewsSpam, "SPAM"),
          });
        } else if (url === "/fault/ui-wave111-offline-undo-zombie-queue") {
          const rawTargets = Array.isArray(body.targets) ? body.targets : [];
          const targets = rawTargets.map((raw: unknown) => {
            const t = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
            const kind = String(t.providerKind ?? "gmail");
            const providerKind: "gmail" | "msgraph" | "ews" | "imap" =
              kind === "msgraph" || kind === "ews" || kind === "imap" ? kind : "gmail";
            return {
              accountId: String(t.accountId ?? ""),
              providerKind,
              email: String(t.email ?? ""),
              archiveSubject: String(t.archiveSubject ?? ""),
              trashSubject: String(t.trashSubject ?? ""),
            };
          });
          const result: OfflineUndoZombieQueueCheck = servers.syncHook.uiWave111OfflineUndoZombieQueueTest
            ? await servers.syncHook.uiWave111OfflineUndoZombieQueueTest({ targets })
            : {
                ok: false,
                error: "uiWave111OfflineUndoZombieQueueTest hook unavailable",
                cases: [],
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave111-offline-undo-zombie-queue") {
          const rawCases = Array.isArray(body.cases) ? body.cases : [];
          const cases = rawCases.map((raw: unknown) => {
            const c = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
            const kind = String(c.providerKind ?? "gmail");
            const providerKind: "gmail" | "msgraph" | "ews" | "imap" =
              kind === "msgraph" || kind === "ews" || kind === "imap" ? kind : "gmail";
            return {
              accountId: String(c.accountId ?? ""),
              providerKind,
              email: String(c.email ?? ""),
              action: (String(c.action ?? "archive") === "trash" ? "trash" : "archive") as "archive" | "trash",
              subject: String(c.subject ?? ""),
              threadId: typeof c.threadId === "string" ? c.threadId : null,
              setupLabelsBeforeAction: Array.isArray(c.setupLabelsBeforeAction) ? c.setupLabelsBeforeAction.map(String) : [],
              actionClicked: Boolean(c.actionClicked),
              undoClicked: Boolean(c.undoClicked),
              labelsAfterOfflineUndo: Array.isArray(c.labelsAfterOfflineUndo) ? c.labelsAfterOfflineUndo.map(String) : [],
              pendingOpsAfterOfflineUndo: Array.isArray(c.pendingOpsAfterOfflineUndo) ? c.pendingOpsAfterOfflineUndo.map(String) : [],
              labelsAfterReconnect: Array.isArray(c.labelsAfterReconnect) ? c.labelsAfterReconnect.map(String) : [],
              pendingOpsAfterReconnect: Array.isArray(c.pendingOpsAfterReconnect) ? c.pendingOpsAfterReconnect.map(String) : [],
              serverChecked: false,
              serverInInbox: false,
              serverInArchive: false,
              serverInTrash: false,
              serverLocation: "pending",
            };
          });
          servers.offlineUndoZombieQueueExpectations.push({
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            cases,
          });
        } else if (url === "/fault/ui-wave112-offline-gmail-batch-modify") {
          const toPair = (val: unknown): [string, string] => {
            const arr = Array.isArray(val) ? val.map(String) : [];
            return [arr[0] ?? "", arr[1] ?? ""];
          };
          const result: OfflineGmailBatchModifyCheck = servers.syncHook.uiWave112OfflineGmailBatchModifyTest
            ? await servers.syncHook.uiWave112OfflineGmailBatchModifyTest({
                accountId: String(body.accountId ?? ""),
                email: String(body.email ?? ""),
                trashArchiveSubjects: toPair(body.trashArchiveSubjects),
                spamArchiveSubjects: toPair(body.spamArchiveSubjects),
                trashSpamSubjects: toPair(body.trashSpamSubjects),
              })
            : {
                ok: false,
                error: "uiWave112OfflineGmailBatchModifyTest hook unavailable",
                cases: [],
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave112-offline-gmail-batch-modify") {
          const rawCases = Array.isArray(body.cases) ? body.cases : [];
          const cases = rawCases.map((raw: unknown) => {
            const c = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
            const sc = String(c.scenario ?? "trash_to_archive");
            const scenario: "trash_to_archive" | "spam_to_archive" | "trash_to_spam" =
              sc === "spam_to_archive" || sc === "trash_to_spam" ? sc : "trash_to_archive";
            return {
              accountId: String(c.accountId ?? ""),
              email: String(c.email ?? ""),
              scenario,
              subject: String(c.subject ?? ""),
              threadId: typeof c.threadId === "string" ? c.threadId : null,
              setupLabelsBeforeAction: Array.isArray(c.setupLabelsBeforeAction) ? c.setupLabelsBeforeAction.map(String) : [],
              actionClicked: Boolean(c.actionClicked),
              labelsAfterOfflineAction: Array.isArray(c.labelsAfterOfflineAction) ? c.labelsAfterOfflineAction.map(String) : [],
              pendingOpsAfterOfflineAction: Array.isArray(c.pendingOpsAfterOfflineAction) ? c.pendingOpsAfterOfflineAction.map(String) : [],
              labelsAfterReconnect: Array.isArray(c.labelsAfterReconnect) ? c.labelsAfterReconnect.map(String) : [],
              pendingOpsAfterReconnect: Array.isArray(c.pendingOpsAfterReconnect) ? c.pendingOpsAfterReconnect.map(String) : [],
              serverChecked: false,
              serverLabels: [],
            };
          });
          servers.offlineGmailBatchModifyExpectations.push({
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            cases,
          });
        } else if (url === "/fault/inject-replied-thread") {
          const kind = String(body.providerKind ?? "");
          const email = String(body.email ?? "");
          const recvRaw = Buffer.from(String(body.receivedRawBase64 ?? ""), "base64");
          const replyRaw = Buffer.from(String(body.sentReplyRawBase64 ?? ""), "base64");
          let conversationId = "";
          let receivedId = "";
          let sentId = "";
          if (kind === "msgraph") {
            const target = servers.graph.getMailbox(email);
            const inbox = target.resolveFolder("inbox")!;
            const sent = target.resolveFolder("sentitems")!;
            const recv = target.storeFromMime(inbox.id, recvRaw, {
              isRead: false,
              isDraft: false,
              categories: [],
              flagStatus: "notFlagged",
              importance: "normal",
              inferenceClassification: "focused",
            });
            const reply = target.storeFromMime(sent.id, replyRaw, {
              conversationId: recv.conversationId,
              isRead: true,
              isDraft: false,
              categories: [],
              flagStatus: "notFlagged",
              importance: "normal",
              inferenceClassification: "focused",
            });
            conversationId = recv.conversationId;
            receivedId = recv.id;
            sentId = reply.id;
          } else if (kind === "ews") {
            const target = servers.ews.getMailbox(email);
            const inbox = target.resolveFolder("inbox")!;
            const sent = target.resolveFolder("sentitems")!;
            const recv = target.storeItemFromMime(inbox.id, recvRaw, {
              isRead: false,
              isDraft: false,
              categories: [],
              flagStatus: "NotFlagged",
              importance: "Normal",
              extendedProperties: [],
            });
            const reply = target.storeItemFromMime(sent.id, replyRaw, {
              conversationId: recv.conversationId,
              isRead: true,
              isDraft: false,
              categories: [],
              flagStatus: "NotFlagged",
              importance: "Normal",
              extendedProperties: [],
            });
            conversationId = recv.conversationId;
            receivedId = recv.id;
            sentId = reply.id;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: Boolean(receivedId && sentId), conversationId, receivedId, sentId }));
          return;
        } else if (url === "/fault/ui-wave113-exchange-replied-thread-undo") {
          const rawTargets = Array.isArray(body.targets) ? body.targets : [];
          const targets = rawTargets.map((raw: unknown) => {
            const t = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
            const pk: "msgraph" | "ews" = t.providerKind === "ews" ? "ews" : "msgraph";
            return {
              accountId: String(t.accountId ?? ""),
              providerKind: pk,
              email: String(t.email ?? ""),
              archiveSubjectToken: String(t.archiveSubjectToken ?? ""),
              trashSubjectToken: String(t.trashSubjectToken ?? ""),
            };
          });
          const result: ExchangeRepliedThreadUndoCheck = servers.syncHook.uiWave113ExchangeRepliedThreadUndoTest
            ? await servers.syncHook.uiWave113ExchangeRepliedThreadUndoTest({ targets })
            : {
                ok: false,
                error: "uiWave113ExchangeRepliedThreadUndoTest hook unavailable",
                cases: [],
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave113-exchange-replied-thread-undo") {
          const rawCases = Array.isArray(body.cases) ? body.cases : [];
          const cases = rawCases.map((raw: unknown) => {
            const c = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
            const providerKind: "msgraph" | "ews" = c.providerKind === "ews" ? "ews" : "msgraph";
            const action: "archive" | "trash" = c.action === "trash" ? "trash" : "archive";
            return {
              accountId: String(c.accountId ?? ""),
              providerKind,
              email: String(c.email ?? ""),
              action,
              subjectToken: String(c.subjectToken ?? ""),
              threadId: typeof c.threadId === "string" ? c.threadId : null,
              setupLabelsBeforeAction: Array.isArray(c.setupLabelsBeforeAction) ? c.setupLabelsBeforeAction.map(String) : [],
              setupMessageCount: Number(c.setupMessageCount ?? 0),
              actionClicked: Boolean(c.actionClicked),
              undoClicked: Boolean(c.undoClicked),
              labelsAfterUndo: Array.isArray(c.labelsAfterUndo) ? c.labelsAfterUndo.map(String) : [],
              serverChecked: false,
              serverRecvInInbox: false,
              serverRecvInSent: false,
              serverRecvInArchive: false,
              serverRecvInTrash: false,
              serverRecvLocation: "unchecked",
              serverReplyInSent: false,
              serverReplyLocation: "unchecked",
            };
          });
          servers.exchangeRepliedThreadUndoExpectations.push({
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            cases,
          });
        } else if (url === "/fault/deliver-dated-wave114") {
          const providerKind = String(body.providerKind ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const textBody = String(body.textBody ?? "Wave 114 dated message body");
          const from = String(body.from ?? "dated-sender@wave114.test");
          const ageDays = Number(body.ageDays ?? 45);
          const isStarred = Boolean(body.isStarred);
          const msgDate = new Date(Date.now() - ageDays * 86_400_000);
          let id = "";
          if (providerKind === "gmail") {
            const labelIds = isStarred ? ["INBOX", "UNREAD", "STARRED"] : ["INBOX", "UNREAD"];
            const m = servers.gmail.deliverTo(email, {
              from,
              subject,
              textBody,
              date: msgDate,
              labelIds,
            });
            id = m.id;
          } else if (providerKind === "imap") {
            const flags = isStarred ? ["\\Flagged"] : [];
            const m = servers.imap.deliverTo(email, "INBOX", {
              from,
              subject,
              textBody,
              date: msgDate,
              internalDate: msgDate,
              flags,
            });
            id = String(m.uid);
          } else if (providerKind === "msgraph") {
            const convId = typeof body.conversationId === "string" && body.conversationId
              ? body.conversationId
              : `AAQkAG_W114_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
            const m = servers.graph.deliverTo(email, "inbox", {
              from,
              subject,
              textBody,
              date: msgDate,
              isRead: false,
              flagStatus: isStarred ? "flagged" : "notFlagged",
              conversationId: convId,
            });
            id = m.id;
          } else {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: `Unsupported providerKind: ${providerKind}` }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, id, dateMs: msgDate.getTime() }));
          return;
        } else if (url === "/fault/ui-wave114-date-filter-search") {
          const wavePrefix = String(body.wavePrefix ?? "");
          const cutoffDate = String(body.cutoffDate ?? "");
          const cutoffMs = Number(body.cutoffMs ?? 0);
          const rawTargets = Array.isArray(body.targets) ? body.targets : [];
          const targets = rawTargets.map((raw: unknown) => {
            const t = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
            const pk: "gmail" | "imap" | "msgraph" =
              t.providerKind === "imap" ? "imap" : t.providerKind === "msgraph" ? "msgraph" : "gmail";
            return {
              accountId: String(t.accountId ?? ""),
              providerKind: pk,
              email: String(t.email ?? ""),
              accountTag: String(t.accountTag ?? ""),
              oldSubject: String(t.oldSubject ?? ""),
              newSubject: String(t.newSubject ?? ""),
            };
          });
          const result: DateFilterSearchCheck = servers.syncHook.uiWave114DateFilterSearchAndSmartFolderTest
            ? await servers.syncHook.uiWave114DateFilterSearchAndSmartFolderTest({
                wavePrefix,
                cutoffDate,
                cutoffMs,
                targets,
              })
            : {
                ok: false,
                error: "uiWave114DateFilterSearchAndSmartFolderTest hook unavailable",
                wavePrefix,
                cutoffDate,
                cases: [],
                unifiedTested: false,
                unifiedControlOldCount: 0,
                unifiedControlNewCount: 0,
                unifiedBeforeOldCount: 0,
                unifiedBeforeNewCount: 0,
                unifiedAfterOldCount: 0,
                unifiedAfterNewCount: 0,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave114-date-filter-search") {
          const rawCases = Array.isArray(body.cases) ? body.cases : [];
          const cases = rawCases.map((raw: unknown) => {
            const c = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
            const providerKind: "gmail" | "imap" | "msgraph" =
              c.providerKind === "imap" ? "imap" : c.providerKind === "msgraph" ? "msgraph" : "gmail";
            return {
              accountId: String(c.accountId ?? ""),
              providerKind,
              email: String(c.email ?? ""),
              accountTag: String(c.accountTag ?? ""),
              oldSubject: String(c.oldSubject ?? ""),
              newSubject: String(c.newSubject ?? ""),
              cutoffDate: String(c.cutoffDate ?? ""),
              cutoffMs: Number(c.cutoffMs ?? 0),
              oldDateMs: typeof c.oldDateMs === "number" ? c.oldDateMs : null,
              newDateMs: typeof c.newDateMs === "number" ? c.newDateMs : null,
              oldStarred: typeof c.oldStarred === "number" ? c.oldStarred : null,
              newStarred: typeof c.newStarred === "number" ? c.newStarred : null,
              oldIsRead: typeof c.oldIsRead === "number" ? c.oldIsRead : null,
              newIsRead: typeof c.newIsRead === "number" ? c.newIsRead : null,
              controlOldVisible: Boolean(c.controlOldVisible),
              controlNewVisible: Boolean(c.controlNewVisible),
              beforeOldVisible: Boolean(c.beforeOldVisible),
              beforeNewVisible: Boolean(c.beforeNewVisible),
              afterOldVisible: Boolean(c.afterOldVisible),
              afterNewVisible: Boolean(c.afterNewVisible),
              sfOpened: Boolean(c.sfOpened),
              sfOldVisible: Boolean(c.sfOldVisible),
              sfNewVisible: Boolean(c.sfNewVisible),
              sfBadgeObserved: typeof c.sfBadgeObserved === "number" ? c.sfBadgeObserved : null,
              expectedRecentStarredUnreadCount: Number(c.expectedRecentStarredUnreadCount ?? 0),
              ancientStarredUnreadCount: Number(c.ancientStarredUnreadCount ?? 0),
            };
          });
          servers.dateFilterSearchExpectations.push({
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            wavePrefix: String(body.wavePrefix ?? ""),
            cutoffDate: String(body.cutoffDate ?? ""),
            cases,
            unifiedTested: Boolean(body.unifiedTested),
            unifiedControlOldCount: Number(body.unifiedControlOldCount ?? 0),
            unifiedControlNewCount: Number(body.unifiedControlNewCount ?? 0),
            unifiedBeforeOldCount: Number(body.unifiedBeforeOldCount ?? 0),
            unifiedBeforeNewCount: Number(body.unifiedBeforeNewCount ?? 0),
            unifiedAfterOldCount: Number(body.unifiedAfterOldCount ?? 0),
            unifiedAfterNewCount: Number(body.unifiedAfterNewCount ?? 0),
          });
        } else if (url === "/fault/setup-custom-folders-wave115") {
          const providerKind = String(body.providerKind ?? "");
          const email = String(body.email ?? "");
          const folderAName = String(body.folderAName ?? "");
          const folderBName = String(body.folderBName ?? "");
          const rawToFolderB = Buffer.from(String(body.rawToFolderBBase64 ?? ""), "base64");
          const rawToInbox = Buffer.from(String(body.rawToInboxBase64 ?? ""), "base64");
          const rawSentinelB = Buffer.from(String(body.rawSentinelBBase64 ?? ""), "base64");
          let folderAServerId = "";
          let folderBServerId = "";
          if (providerKind === "gmail") {
            const gmb = servers.gmail.getMailbox(email);
            const labelA = gmb.createLabel(folderAName);
            const labelB = gmb.createLabel(folderBName);
            folderAServerId = labelA.id;
            folderBServerId = labelB.id;
            servers.gmail.injectRawMessage(email, rawToFolderB, [labelA.id, "UNREAD"]);
            servers.gmail.injectRawMessage(email, rawToInbox, [labelA.id, "UNREAD"]);
          } else if (providerKind === "imap" || providerKind === "proton") {
            const srv = providerKind === "imap" ? servers.imap : servers.proton;
            folderAServerId = folderAName;
            folderBServerId = folderBName;
            srv.appendRawTo(email, folderAName, rawToFolderB, []);
            srv.appendRawTo(email, folderAName, rawToInbox, []);
            // Deliver a sentinel into Folder B so IMAP LIST + sync discovers Folder B cleanly
            srv.appendRawTo(email, folderBName, rawSentinelB, ["\\Seen"]);
          } else if (providerKind === "msgraph") {
            const gmb = servers.graph.getMailbox(email);
            const fA = gmb.createFolder(folderAName);
            const fB = gmb.createFolder(folderBName);
            folderAServerId = fA.id;
            folderBServerId = fB.id;
            servers.graph.injectRawMessage(email, fA.id, rawToFolderB);
            servers.graph.injectRawMessage(email, fA.id, rawToInbox);
          } else if (providerKind === "ews") {
            const emb = servers.ews.getMailbox(email);
            const fA = emb.createFolder(folderAName);
            const fB = emb.createFolder(folderBName);
            folderAServerId = fA.id;
            folderBServerId = fB.id;
            servers.ews.injectRawItem(email, fA.id, rawToFolderB);
            servers.ews.injectRawItem(email, fA.id, rawToInbox);
          } else {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: `Unsupported providerKind: ${providerKind}` }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, folderAServerId, folderBServerId }));
          return;
        } else if (url === "/fault/ui-wave115-custom-folder-move") {
          const rawTargets = Array.isArray(body.targets) ? body.targets : [];
          const targets = rawTargets.map((raw: unknown) => {
            const t = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
            const pkRaw = String(t.providerKind ?? "gmail");
            const providerKind: "gmail" | "imap" | "proton" | "msgraph" | "ews" =
              pkRaw === "imap" || pkRaw === "proton" || pkRaw === "msgraph" || pkRaw === "ews" ? pkRaw : "gmail";
            return {
              accountId: String(t.accountId ?? ""),
              providerKind,
              email: String(t.email ?? ""),
              folderAName: String(t.folderAName ?? ""),
              folderBName: String(t.folderBName ?? ""),
              folderAServerId: String(t.folderAServerId ?? ""),
              folderBServerId: String(t.folderBServerId ?? ""),
              subjectToFolderB: String(t.subjectToFolderB ?? ""),
              subjectToInbox: String(t.subjectToInbox ?? ""),
            };
          });
          const result: CustomFolderMoveCheck = servers.syncHook.uiWave115CustomFolderMoveTest
            ? await servers.syncHook.uiWave115CustomFolderMoveTest({ targets })
            : { ok: false, error: "uiWave115CustomFolderMoveTest hook unavailable", cases: [] };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave115-custom-folder-move") {
          const rawCases = Array.isArray(body.cases) ? body.cases : [];
          const cases = rawCases.map((raw: unknown) => {
            const c = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
            const pkRaw = String(c.providerKind ?? "gmail");
            const providerKind: "gmail" | "imap" | "proton" | "msgraph" | "ews" =
              pkRaw === "imap" || pkRaw === "proton" || pkRaw === "msgraph" || pkRaw === "ews" ? pkRaw : "gmail";
            const toStrArr = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
            return {
              accountId: String(c.accountId ?? ""),
              providerKind,
              email: String(c.email ?? ""),
              folderAName: String(c.folderAName ?? ""),
              folderBName: String(c.folderBName ?? ""),
              folderAServerId: String(c.folderAServerId ?? ""),
              folderBServerId: String(c.folderBServerId ?? ""),
              subjectToFolderB: String(c.subjectToFolderB ?? ""),
              subjectToInbox: String(c.subjectToInbox ?? ""),
              folderALabelId: typeof c.folderALabelId === "string" ? c.folderALabelId : null,
              folderBLabelId: typeof c.folderBLabelId === "string" ? c.folderBLabelId : null,
              toFolderBLabelsBefore: toStrArr(c.toFolderBLabelsBefore),
              toInboxLabelsBefore: toStrArr(c.toInboxLabelsBefore),
              toFolderBLabelsImmediate: toStrArr(c.toFolderBLabelsImmediate),
              toInboxLabelsImmediate: toStrArr(c.toInboxLabelsImmediate),
              toFolderBLabelsPostSync: toStrArr(c.toFolderBLabelsPostSync),
              toInboxLabelsPostSync: toStrArr(c.toInboxLabelsPostSync),
              uiFolderAOpenedAfterMove: Boolean(c.uiFolderAOpenedAfterMove),
              uiFolderAStillShowsToFolderB: Boolean(c.uiFolderAStillShowsToFolderB),
              uiFolderAStillShowsToInbox: Boolean(c.uiFolderAStillShowsToInbox),
              serverChecked: Boolean(c.serverChecked),
              serverToFolderBHasFolderA: Boolean(c.serverToFolderBHasFolderA),
              serverToFolderBHasFolderB: Boolean(c.serverToFolderBHasFolderB),
              serverToFolderBLocation: String(c.serverToFolderBLocation ?? "unknown"),
              serverToInboxHasFolderA: Boolean(c.serverToInboxHasFolderA),
              serverToInboxHasInbox: Boolean(c.serverToInboxHasInbox),
              serverToInboxLocation: String(c.serverToInboxLocation ?? "unknown"),
              caseError: typeof c.caseError === "string" ? c.caseError : null,
            };
          });
          servers.customFolderMoveExpectations.push({
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            cases,
          });
        } else if (url === "/fault/setup-draft-resume-wave116") {
          const providerKind = String(body.providerKind ?? "");
          const email = String(body.email ?? "");
          const draftARaw = Buffer.from(String(body.draftARawBase64 ?? ""), "base64");
          const parentRaw = Buffer.from(String(body.parentRawBase64 ?? ""), "base64");
          const draftBRaw = Buffer.from(String(body.draftBRawBase64 ?? ""), "base64");
          let gmailParentThreadId: string | undefined;
          if (providerKind === "gmail") {
            const orig = servers.gmail.injectRawMessage(email, parentRaw, ["INBOX", "UNREAD"]);
            gmailParentThreadId = orig.threadId;
          } else if (providerKind === "imap" || providerKind === "proton") {
            const srv = providerKind === "imap" ? servers.imap : servers.proton;
            srv.appendRawTo(email, "Drafts", draftARaw, ["\\Draft", "\\Seen"]);
            srv.appendRawTo(email, "INBOX", parentRaw, []);
            srv.appendRawTo(email, "Drafts", draftBRaw, ["\\Draft", "\\Seen"]);
          } else if (providerKind === "msgraph") {
            const target = servers.graph.getMailbox(email);
            const inbox = target.resolveFolder("inbox")!;
            const drafts = target.resolveFolder("drafts")!;
            (target as unknown as {
              storeFromMime: (
                folderId: string,
                raw: Buffer,
                opts: Record<string, unknown>,
              ) => { conversationId: string };
            }).storeFromMime(drafts.id, draftARaw, {
              isRead: true,
              isDraft: true,
              categories: [],
              flagStatus: "notFlagged",
              importance: "normal",
              inferenceClassification: "focused",
            });
            const orig = (target as unknown as {
              storeFromMime: (
                folderId: string,
                raw: Buffer,
                opts: Record<string, unknown>,
              ) => { conversationId: string };
            }).storeFromMime(inbox.id, parentRaw, {
              isRead: false,
              isDraft: false,
              categories: [],
              flagStatus: "notFlagged",
              importance: "normal",
              inferenceClassification: "focused",
            });
            (target as unknown as {
              storeFromMime: (
                folderId: string,
                raw: Buffer,
                opts: Record<string, unknown>,
              ) => { conversationId: string };
            }).storeFromMime(drafts.id, draftBRaw, {
              conversationId: orig.conversationId,
              isRead: true,
              isDraft: true,
              categories: [],
              flagStatus: "notFlagged",
              importance: "normal",
              inferenceClassification: "focused",
            });
          } else if (providerKind === "ews") {
            const target = servers.ews.getMailbox(email);
            const inbox = target.resolveFolder("inbox")!;
            const drafts = target.resolveFolder("drafts")!;
            (target as unknown as {
              storeItemFromMime: (
                folderId: string,
                raw: Buffer,
                opts: Record<string, unknown>,
              ) => { conversationId: string };
            }).storeItemFromMime(drafts.id, draftARaw, {
              isRead: true,
              isDraft: true,
              categories: [],
              flagStatus: "NotFlagged",
              importance: "Normal",
              extendedProperties: [],
            });
            const orig = (target as unknown as {
              storeItemFromMime: (
                folderId: string,
                raw: Buffer,
                opts: Record<string, unknown>,
              ) => { conversationId: string };
            }).storeItemFromMime(inbox.id, parentRaw, {
              isRead: false,
              isDraft: false,
              categories: [],
              flagStatus: "NotFlagged",
              importance: "Normal",
              extendedProperties: [],
            });
            (target as unknown as {
              storeItemFromMime: (
                folderId: string,
                raw: Buffer,
                opts: Record<string, unknown>,
              ) => { conversationId: string };
            }).storeItemFromMime(drafts.id, draftBRaw, {
              conversationId: orig.conversationId,
              isRead: true,
              isDraft: true,
              categories: [],
              flagStatus: "NotFlagged",
              importance: "Normal",
              extendedProperties: [],
            });
          } else {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: `Unsupported providerKind: ${providerKind}` }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, gmailParentThreadId }));
          return;
        } else if (url === "/fault/ui-wave116-draft-resume-fidelity") {
          const rawTargets = Array.isArray(body.targets) ? body.targets : [];
          const targets = rawTargets.map((raw: unknown) => {
            const t = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
            const pkRaw = String(t.providerKind ?? "gmail");
            const providerKind: "gmail" | "imap" | "proton" | "msgraph" | "ews" =
              pkRaw === "imap" || pkRaw === "proton" || pkRaw === "msgraph" || pkRaw === "ews" ? pkRaw : "gmail";
            return {
              accountId: String(t.accountId ?? ""),
              providerKind,
              email: String(t.email ?? ""),
              draftASubject: String(t.draftASubject ?? ""),
              draftAAttachmentName: String(t.draftAAttachmentName ?? ""),
              draftAAttachmentPayload: String(t.draftAAttachmentPayload ?? ""),
              editedBodyToken: String(t.editedBodyToken ?? ""),
              draftBSubject: String(t.draftBSubject ?? ""),
              draftBAttachmentName: String(t.draftBAttachmentName ?? ""),
              draftBAttachmentPayload: String(t.draftBAttachmentPayload ?? ""),
              draftBBodyToken: String(t.draftBBodyToken ?? ""),
              parentMessageId: String(t.parentMessageId ?? ""),
            };
          });
          const result: DraftResumeFidelityCheck = servers.syncHook.uiWave116DraftResumeFidelityTest
            ? await servers.syncHook.uiWave116DraftResumeFidelityTest({ targets })
            : { ok: false, error: "uiWave116DraftResumeFidelityTest hook unavailable", cases: [] };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave116-draft-resume-fidelity") {
          const rawCases = Array.isArray(body.cases) ? body.cases : [];
          const cases = rawCases.map((raw: unknown) => {
            const c = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
            const pkRaw = String(c.providerKind ?? "gmail");
            const providerKind: "gmail" | "imap" | "proton" | "msgraph" | "ews" =
              pkRaw === "imap" || pkRaw === "proton" || pkRaw === "msgraph" || pkRaw === "ews" ? pkRaw : "gmail";
            const toStrArr = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
            return {
              accountId: String(c.accountId ?? ""),
              providerKind,
              email: String(c.email ?? ""),
              draftASubject: String(c.draftASubject ?? ""),
              draftAAttachmentName: String(c.draftAAttachmentName ?? ""),
              draftAAttachmentPayload: String(c.draftAAttachmentPayload ?? ""),
              editedBodyToken: String(c.editedBodyToken ?? ""),
              draftBSubject: String(c.draftBSubject ?? ""),
              draftBAttachmentName: String(c.draftBAttachmentName ?? ""),
              draftBAttachmentPayload: String(c.draftBAttachmentPayload ?? ""),
              draftBBodyToken: String(c.draftBBodyToken ?? ""),
              parentMessageId: String(c.parentMessageId ?? ""),
              sqliteDraftAFound: Boolean(c.sqliteDraftAFound),
              sqliteDraftAAttachments: toStrArr(c.sqliteDraftAAttachments),
              sqliteDraftATo: typeof c.sqliteDraftATo === "string" ? c.sqliteDraftATo : null,
              sqliteDraftACc: typeof c.sqliteDraftACc === "string" ? c.sqliteDraftACc : null,
              sqliteDraftBFound: Boolean(c.sqliteDraftBFound),
              sqliteDraftBAttachments: toStrArr(c.sqliteDraftBAttachments),
              sqliteDraftBInReplyTo: typeof c.sqliteDraftBInReplyTo === "string" ? c.sqliteDraftBInReplyTo : null,
              sqliteDraftBReferences: typeof c.sqliteDraftBReferences === "string" ? c.sqliteDraftBReferences : null,
              composerDraftAOpened: Boolean(c.composerDraftAOpened),
              composerDraftAAttachments: toStrArr(c.composerDraftAAttachments),
              composerDraftAChips: toStrArr(c.composerDraftAChips),
              composerDraftABogusChips: toStrArr(c.composerDraftABogusChips),
              draftAEditSaved: Boolean(c.draftAEditSaved),
              composerDraftBOpened: Boolean(c.composerDraftBOpened),
              composerDraftBAttachments: toStrArr(c.composerDraftBAttachments),
              draftBSendClicked: Boolean(c.draftBSendClicked),
              serverChecked: Boolean(c.serverChecked),
              serverUpdatedDraftAFound: Boolean(c.serverUpdatedDraftAFound),
              serverUpdatedDraftAHasAttachment: Boolean(c.serverUpdatedDraftAHasAttachment),
              serverUpdatedDraftADetail: String(c.serverUpdatedDraftADetail ?? "unchecked"),
              serverSentReplyBFound: Boolean(c.serverSentReplyBFound),
              serverSentReplyBHasAttachment: Boolean(c.serverSentReplyBHasAttachment),
              serverSentReplyBHasAttachmentPayload: Boolean(c.serverSentReplyBHasAttachmentPayload),
              serverSentReplyBInReplyTo: typeof c.serverSentReplyBInReplyTo === "string" ? c.serverSentReplyBInReplyTo : null,
              serverSentReplyBReferences: typeof c.serverSentReplyBReferences === "string" ? c.serverSentReplyBReferences : null,
              caseError: typeof c.caseError === "string" ? c.caseError : null,
            };
          });
          servers.draftResumeFidelityExpectations.push({
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            cases,
          });
        } else if (url === "/fault/setup-draft-cleanup-wave117") {
          const providerKind = String(body.providerKind ?? "");
          const email = String(body.email ?? "");
          const draftARaw = Buffer.from(String(body.draftARawBase64 ?? ""), "base64");
          const parentRaw = Buffer.from(String(body.parentRawBase64 ?? ""), "base64");
          const draftBRaw = Buffer.from(String(body.draftBRawBase64 ?? ""), "base64");
          const draftCRaw = Buffer.from(String(body.draftCRawBase64 ?? ""), "base64");
          const schedUndoRaw =
            typeof body.schedUndoRawBase64 === "string" && body.schedUndoRawBase64.length > 0
              ? Buffer.from(body.schedUndoRawBase64, "base64")
              : null;
          let gmailParentThreadId: string | undefined;
          if (providerKind === "gmail") {
            const orig = servers.gmail.injectRawMessage(email, parentRaw, ["INBOX", "UNREAD"]);
            gmailParentThreadId = orig.threadId;
            if (schedUndoRaw) {
              servers.gmail.injectRawMessage(email, schedUndoRaw, ["INBOX", "UNREAD"]);
            }
          } else if (providerKind === "imap" || providerKind === "proton") {
            const srv = providerKind === "imap" ? servers.imap : servers.proton;
            srv.appendRawTo(email, "Drafts", draftARaw, ["\\Draft", "\\Seen"]);
            srv.appendRawTo(email, "INBOX", parentRaw, []);
            srv.appendRawTo(email, "Drafts", draftBRaw, ["\\Draft", "\\Seen"]);
            srv.appendRawTo(email, "Drafts", draftCRaw, ["\\Draft", "\\Seen"]);
          } else if (providerKind === "msgraph") {
            const target = servers.graph.getMailbox(email);
            const inbox = target.resolveFolder("inbox")!;
            const drafts = target.resolveFolder("drafts")!;
            const storeFn = (target as unknown as {
              storeFromMime: (
                folderId: string,
                raw: Buffer,
                opts: Record<string, unknown>,
              ) => { conversationId: string };
            }).storeFromMime.bind(target);
            storeFn(drafts.id, draftARaw, {
              isRead: true,
              isDraft: true,
              categories: [],
              flagStatus: "notFlagged",
              importance: "normal",
              inferenceClassification: "focused",
            });
            const orig = storeFn(inbox.id, parentRaw, {
              isRead: false,
              isDraft: false,
              categories: [],
              flagStatus: "notFlagged",
              importance: "normal",
              inferenceClassification: "focused",
            });
            storeFn(drafts.id, draftBRaw, {
              conversationId: orig.conversationId,
              isRead: true,
              isDraft: true,
              categories: [],
              flagStatus: "notFlagged",
              importance: "normal",
              inferenceClassification: "focused",
            });
            storeFn(drafts.id, draftCRaw, {
              isRead: true,
              isDraft: true,
              categories: [],
              flagStatus: "notFlagged",
              importance: "normal",
              inferenceClassification: "focused",
            });
          } else if (providerKind === "ews") {
            const target = servers.ews.getMailbox(email);
            const inbox = target.resolveFolder("inbox")!;
            const drafts = target.resolveFolder("drafts")!;
            const storeFn = (target as unknown as {
              storeItemFromMime: (
                folderId: string,
                raw: Buffer,
                opts: Record<string, unknown>,
              ) => { conversationId: string };
            }).storeItemFromMime.bind(target);
            storeFn(drafts.id, draftARaw, {
              isRead: true,
              isDraft: true,
              categories: [],
              flagStatus: "NotFlagged",
              importance: "Normal",
              extendedProperties: [],
            });
            const orig = storeFn(inbox.id, parentRaw, {
              isRead: false,
              isDraft: false,
              categories: [],
              flagStatus: "NotFlagged",
              importance: "Normal",
              extendedProperties: [],
            });
            storeFn(drafts.id, draftBRaw, {
              conversationId: orig.conversationId,
              isRead: true,
              isDraft: true,
              categories: [],
              flagStatus: "NotFlagged",
              importance: "Normal",
              extendedProperties: [],
            });
            storeFn(drafts.id, draftCRaw, {
              isRead: true,
              isDraft: true,
              categories: [],
              flagStatus: "NotFlagged",
              importance: "Normal",
              extendedProperties: [],
            });
          } else {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: `Unsupported providerKind: ${providerKind}` }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, gmailParentThreadId }));
          return;
        } else if (url === "/fault/ui-wave117-resumed-draft-cleanup") {
          const rawTargets = Array.isArray(body.targets) ? body.targets : [];
          const targets = rawTargets.map((raw: unknown) => {
            const t = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
            const pkRaw = String(t.providerKind ?? "gmail");
            const providerKind: "gmail" | "imap" | "proton" | "msgraph" | "ews" =
              pkRaw === "imap" || pkRaw === "proton" || pkRaw === "msgraph" || pkRaw === "ews" ? pkRaw : "gmail";
            return {
              accountId: String(t.accountId ?? ""),
              providerKind,
              email: String(t.email ?? ""),
              draftASubject: String(t.draftASubject ?? ""),
              draftABodyToken: String(t.draftABodyToken ?? ""),
              draftBSubject: String(t.draftBSubject ?? ""),
              draftBBodyToken: String(t.draftBBodyToken ?? ""),
              parentSubject: String(t.parentSubject ?? ""),
              parentQuoteToken: String(t.parentQuoteToken ?? ""),
              draftCSubject: String(t.draftCSubject ?? ""),
              draftCBodyToken: String(t.draftCBodyToken ?? ""),
              ...(typeof t.schedUndoSubject === "string" ? { schedUndoSubject: t.schedUndoSubject } : {}),
              ...(typeof t.schedUndoQuoteToken === "string" ? { schedUndoQuoteToken: t.schedUndoQuoteToken } : {}),
            };
          });
          const schedUndoAuthoredToken = String(body.schedUndoAuthoredToken ?? "WAVE117_SCHED_UNDO_BODY");
          const result: ResumedDraftCleanupAndSchedUndoCheck = servers.syncHook.uiWave117ResumedDraftCleanupAndSchedUndoTest
            ? await servers.syncHook.uiWave117ResumedDraftCleanupAndSchedUndoTest({ targets, schedUndoAuthoredToken })
            : { ok: false, error: "uiWave117ResumedDraftCleanupAndSchedUndoTest hook unavailable", cases: [], schedUndoQuote: null };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave117-resumed-draft-cleanup") {
          const rawCases = Array.isArray(body.cases) ? body.cases : [];
          const cases = rawCases.map((raw: unknown) => {
            const c = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
            const pkRaw = String(c.providerKind ?? "gmail");
            const providerKind: "gmail" | "imap" | "proton" | "msgraph" | "ews" =
              pkRaw === "imap" || pkRaw === "proton" || pkRaw === "msgraph" || pkRaw === "ews" ? pkRaw : "gmail";
            return {
              accountId: String(c.accountId ?? ""),
              providerKind,
              email: String(c.email ?? ""),
              draftASubject: String(c.draftASubject ?? ""),
              draftABodyToken: String(c.draftABodyToken ?? ""),
              draftBSubject: String(c.draftBSubject ?? ""),
              draftBBodyToken: String(c.draftBBodyToken ?? ""),
              parentSubject: String(c.parentSubject ?? ""),
              draftCSubject: String(c.draftCSubject ?? ""),
              draftCBodyToken: String(c.draftCBodyToken ?? ""),
              sqliteDraftAFound: Boolean(c.sqliteDraftAFound),
              sqliteDraftAThreadId: typeof c.sqliteDraftAThreadId === "string" ? c.sqliteDraftAThreadId : null,
              sqliteDraftAMessageId: typeof c.sqliteDraftAMessageId === "string" ? c.sqliteDraftAMessageId : null,
              sqliteDraftBFound: Boolean(c.sqliteDraftBFound),
              sqliteDraftBThreadId: typeof c.sqliteDraftBThreadId === "string" ? c.sqliteDraftBThreadId : null,
              sqliteDraftBMessageId: typeof c.sqliteDraftBMessageId === "string" ? c.sqliteDraftBMessageId : null,
              sqliteParentBMessageId: typeof c.sqliteParentBMessageId === "string" ? c.sqliteParentBMessageId : null,
              sqliteDraftCFound: Boolean(c.sqliteDraftCFound),
              sqliteDraftCThreadId: typeof c.sqliteDraftCThreadId === "string" ? c.sqliteDraftCThreadId : null,
              sqliteDraftCMessageId: typeof c.sqliteDraftCMessageId === "string" ? c.sqliteDraftCMessageId : null,
              sqliteDraftCountBefore: Number(c.sqliteDraftCountBefore ?? 0),
              sidebarDraftsBadgeBefore: Number(c.sidebarDraftsBadgeBefore ?? 0),
              draftASendClicked: Boolean(c.draftASendClicked),
              draftAMessageStillInSqlite: Boolean(c.draftAMessageStillInSqlite),
              draftAThreadStillInSqlite: Boolean(c.draftAThreadStillInSqlite),
              draftAStillHasDraftLabel: Boolean(c.draftAStillHasDraftLabel),
              draftAStillVisibleInDraftsUi: Boolean(c.draftAStillVisibleInDraftsUi),
              sqliteDraftCountAfterSendA: Number(c.sqliteDraftCountAfterSendA ?? 0),
              sidebarDraftsBadgeAfterSendA: Number(c.sidebarDraftsBadgeAfterSendA ?? 0),
              draftBSendClicked: Boolean(c.draftBSendClicked),
              draftBParentStillInSqlite: Boolean(c.draftBParentStillInSqlite),
              draftBMessageStillInSqlite: Boolean(c.draftBMessageStillInSqlite),
              draftBStillHasDraftLabel: Boolean(c.draftBStillHasDraftLabel),
              draftBStillVisibleInDraftsUi: Boolean(c.draftBStillVisibleInDraftsUi),
              sqliteDraftCountAfterSendB: Number(c.sqliteDraftCountAfterSendB ?? 0),
              sidebarDraftsBadgeAfterSendB: Number(c.sidebarDraftsBadgeAfterSendB ?? 0),
              draftCScheduledClicked: Boolean(c.draftCScheduledClicked),
              draftCScheduledRowInserted: Boolean(c.draftCScheduledRowInserted),
              draftCMessageStillInSqlite: Boolean(c.draftCMessageStillInSqlite),
              draftCThreadStillInSqlite: Boolean(c.draftCThreadStillInSqlite),
              draftCStillHasDraftLabel: Boolean(c.draftCStillHasDraftLabel),
              draftCStillVisibleInDraftsUi: Boolean(c.draftCStillVisibleInDraftsUi),
              sqliteDraftCountAfterSchedC: Number(c.sqliteDraftCountAfterSchedC ?? 0),
              sidebarDraftsBadgeAfterSchedC: Number(c.sidebarDraftsBadgeAfterSchedC ?? 0),
              serverChecked: Boolean(c.serverChecked),
              serverDraftASent: Boolean(c.serverDraftASent),
              serverDraftAStillOnServerDrafts: Boolean(c.serverDraftAStillOnServerDrafts),
              serverDraftBSent: Boolean(c.serverDraftBSent),
              serverDraftBStillOnServerDrafts: Boolean(c.serverDraftBStillOnServerDrafts),
              serverDraftCStillOnServerDrafts: Boolean(c.serverDraftCStillOnServerDrafts),
              postSyncDraftBStillHasDraftLabel: Boolean(c.postSyncDraftBStillHasDraftLabel),
              caseError: typeof c.caseError === "string" ? c.caseError : null,
            };
          });
          const rawSu = body.schedUndoQuote && typeof body.schedUndoQuote === "object"
            ? (body.schedUndoQuote as Record<string, unknown>)
            : null;
          const schedUndoQuote = rawSu
            ? {
                tested: Boolean(rawSu.tested),
                accountId: String(rawSu.accountId ?? ""),
                email: String(rawSu.email ?? ""),
                parentSubject: String(rawSu.parentSubject ?? ""),
                quoteToken: String(rawSu.quoteToken ?? ""),
                authoredBodyToken: String(rawSu.authoredBodyToken ?? ""),
                composerOpened: Boolean(rawSu.composerOpened),
                scheduledClicked: Boolean(rawSu.scheduledClicked),
                undoClicked: Boolean(rawSu.undoClicked),
                composerReopenedAfterUndo: Boolean(rawSu.composerReopenedAfterUndo),
                editorTextAfterUndo: String(rawSu.editorTextAfterUndo ?? ""),
                editorContainsQuoteAfterUndo: Boolean(rawSu.editorContainsQuoteAfterUndo),
                sentAfterUndo: Boolean(rawSu.sentAfterUndo),
                serverSentFound: Boolean(rawSu.serverSentFound),
                serverSentQuoteOccurrencesHtml: Number(rawSu.serverSentQuoteOccurrencesHtml ?? 0),
                serverSentQuoteOccurrencesText: Number(rawSu.serverSentQuoteOccurrencesText ?? 0),
                error: typeof rawSu.error === "string" ? rawSu.error : null,
              }
            : null;
          servers.resumedDraftCleanupExpectations.push({
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            cases,
            schedUndoQuote,
          });
        } else if (url === "/fault/setup-wave118-phase1") {
          const providerKind = String(body.providerKind ?? "");
          const email = String(body.email ?? "");
          const customFolderName = String(body.customFolderName ?? "");
          const rawSnoozedTrash = Buffer.from(String(body.rawSnoozedTrashBase64 ?? ""), "base64");
          const rawFolderTrash = body.rawFolderTrashBase64
            ? Buffer.from(String(body.rawFolderTrashBase64), "base64")
            : null;
          const rawArchiveExistingRead = body.rawArchiveExistingReadBase64
            ? Buffer.from(String(body.rawArchiveExistingReadBase64), "base64")
            : null;
          let customFolderServerId = "";
          if (providerKind === "gmail") {
            servers.gmail.injectRawMessage(email, rawSnoozedTrash, ["INBOX", "UNREAD"]);
          } else if (providerKind === "imap" || providerKind === "proton") {
            const srv = providerKind === "imap" ? servers.imap : servers.proton;
            srv.appendRawTo(email, "INBOX", rawSnoozedTrash, []);
            if (rawArchiveExistingRead) {
              srv.appendRawTo(email, "INBOX", rawArchiveExistingRead, ["\\Seen"]);
            }
          } else if (providerKind === "msgraph") {
            const gmb = servers.graph.getMailbox(email);
            const inboxId = gmb.resolveFolder("inbox")?.id ?? "inbox";
            const customFolder = gmb.createFolder(customFolderName);
            customFolderServerId = customFolder.id;
            servers.graph.injectRawMessage(email, inboxId, rawSnoozedTrash);
            if (rawFolderTrash) {
              servers.graph.injectRawMessage(email, customFolder.id, rawFolderTrash);
            }
          } else if (providerKind === "ews") {
            const emb = servers.ews.getMailbox(email);
            const inboxId = emb.resolveFolder("inbox")?.id ?? "inbox";
            const customFolder = emb.createFolder(customFolderName);
            customFolderServerId = customFolder.id;
            servers.ews.injectRawItem(email, inboxId, rawSnoozedTrash);
            if (rawFolderTrash) {
              servers.ews.injectRawItem(email, customFolder.id, rawFolderTrash);
            }
          } else {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: `Unsupported providerKind: ${providerKind}` }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, customFolderServerId }));
          return;
        } else if (url === "/fault/setup-wave118-phase2") {
          const providerKind = String(body.providerKind ?? "");
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const customFolderName = String(body.customFolderName ?? "");
          const customFolderServerId = String(body.customFolderServerId ?? "");
          const snoozedTrashSubject = String(body.snoozedTrashSubject ?? "");
          const filterId = String(body.filterId ?? "");
          const filterName = String(body.filterName ?? "");
          const matchToken = String(body.matchToken ?? "");
          const rawIncoming = Buffer.from(String(body.rawIncomingBase64 ?? ""), "base64");

          let customFolderLabelId: string | null = null;
          if (providerKind === "msgraph" || providerKind === "ews") {
            const lookupFolderLabel = (): { labelId: string | null; snoozedSynced: boolean } => {
              if (!servers.dbPathRef.current) return { labelId: null, snoozedSynced: false };
              const db = new DatabaseSync(servers.dbPathRef.current, { readOnly: true });
              try {
                let labelId: string | null = null;
                const byName = db
                  .prepare("SELECT id FROM labels WHERE account_id = ? AND lower(name) = lower(?) LIMIT 1")
                  .get(accountId, customFolderName) as { id: string } | undefined;
                if (byName?.id) {
                  labelId = byName.id;
                } else if (customFolderServerId) {
                  const byServer = db
                    .prepare("SELECT id FROM labels WHERE account_id = ? AND (id = ? OR imap_folder_path = ?) LIMIT 1")
                    .get(accountId, customFolderServerId, customFolderServerId) as { id: string } | undefined;
                  labelId = byServer?.id ?? null;
                }
                const snoozedRow = snoozedTrashSubject
                  ? (db
                      .prepare("SELECT 1 AS ok FROM messages WHERE account_id = ? AND subject = ? LIMIT 1")
                      .get(accountId, snoozedTrashSubject) as { ok?: number } | undefined)
                  : { ok: 1 };
                return { labelId, snoozedSynced: Boolean(snoozedRow?.ok) };
              } finally {
                db.close();
              }
            };

            const pollDeadline = Date.now() + 30_000;
            let retriggered = false;
            while (Date.now() < pollDeadline) {
              const st = lookupFolderLabel();
              if (st.labelId) customFolderLabelId = st.labelId;
              if (st.labelId && st.snoozedSynced) break;
              if (!retriggered && Date.now() > pollDeadline - 20_000) {
                retriggered = true;
                await servers.syncHook.triggerSync?.().catch(() => {});
              }
              await new Promise((r) => setTimeout(r, 600));
            }
            if (!customFolderLabelId) {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: `Could not resolve customFolderLabelId for ${customFolderName}` }));
              return;
            }
            const inserted = servers.syncHook.insertFilterRule
              ? await servers.syncHook.insertFilterRule({
                  id: filterId,
                  accountId,
                  name: filterName,
                  criteria: { subject: matchToken },
                  actions: { applyLabel: customFolderLabelId },
                })
              : false;
            if (!inserted) {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: "Failed to insert Exchange applyLabel filter rule" }));
              return;
            }
            if (providerKind === "msgraph") {
              const gmb = servers.graph.getMailbox(email);
              const inboxId = gmb.resolveFolder("inbox")?.id ?? "inbox";
              servers.graph.injectRawMessage(email, inboxId, rawIncoming);
            } else {
              const emb = servers.ews.getMailbox(email);
              const inboxId = emb.resolveFolder("inbox")?.id ?? "inbox";
              servers.ews.injectRawItem(email, inboxId, rawIncoming);
            }
          } else if (providerKind === "imap" || providerKind === "proton") {
            const inserted = servers.syncHook.insertFilterRule
              ? await servers.syncHook.insertFilterRule({
                  id: filterId,
                  accountId,
                  name: filterName,
                  criteria: { subject: matchToken },
                  actions: { archive: true },
                })
              : false;
            if (!inserted) {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: "Failed to insert IMAP/Proton archive filter rule" }));
              return;
            }
            const srv = providerKind === "imap" ? servers.imap : servers.proton;
            srv.appendRawTo(email, "INBOX", rawIncoming, []);
          } else {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: `Unsupported Phase 2 providerKind: ${providerKind}` }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, customFolderLabelId }));
          return;
        } else if (url === "/fault/ui-wave118-filter-fidelity") {
          const rawTargets = Array.isArray(body.targets) ? body.targets : [];
          const targets = rawTargets.map((raw: unknown) => {
            const t = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
            const pkRaw = String(t.providerKind ?? "gmail");
            const providerKind: "gmail" | "imap" | "proton" | "msgraph" | "ews" =
              pkRaw === "imap" || pkRaw === "proton" || pkRaw === "msgraph" || pkRaw === "ews" ? pkRaw : "gmail";
            return {
              accountId: String(t.accountId ?? ""),
              providerKind,
              email: String(t.email ?? ""),
              customFolderName: String(t.customFolderName ?? ""),
              customFolderServerId: String(t.customFolderServerId ?? ""),
              applyOnlySubject: String(t.applyOnlySubject ?? ""),
              archiveIncomingSubject: String(t.archiveIncomingSubject ?? ""),
              archiveExistingToken: String(t.archiveExistingToken ?? ""),
              archiveExistingReadSubject: String(t.archiveExistingReadSubject ?? ""),
              retroTrashToken: String(t.retroTrashToken ?? ""),
              snoozedTrashSubject: String(t.snoozedTrashSubject ?? ""),
              folderTrashSubject: String(t.folderTrashSubject ?? ""),
            };
          });
          const result: ClientFilterActionFidelityCheck = servers.syncHook.uiWave118ClientFilterActionFidelityTest
            ? await servers.syncHook.uiWave118ClientFilterActionFidelityTest({ targets })
            : { ok: false, error: "uiWave118ClientFilterActionFidelityTest hook unavailable", cases: [] };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave118-filter-fidelity") {
          const rawCases = Array.isArray(body.cases) ? body.cases : [];
          const cases = rawCases.map((raw: unknown) => {
            const c = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
            const pkRaw = String(c.providerKind ?? "gmail");
            const providerKind: "gmail" | "imap" | "proton" | "msgraph" | "ews" =
              pkRaw === "imap" || pkRaw === "proton" || pkRaw === "msgraph" || pkRaw === "ews" ? pkRaw : "gmail";
            const toStrArr = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => String(x)) : []);
            return {
              accountId: String(c.accountId ?? ""),
              providerKind,
              email: String(c.email ?? ""),
              part1Tested: Boolean(c.part1Tested),
              customFolderName: String(c.customFolderName ?? ""),
              customFolderServerId: String(c.customFolderServerId ?? ""),
              customFolderLabelId: typeof c.customFolderLabelId === "string" ? c.customFolderLabelId : null,
              applyOnlySubject: String(c.applyOnlySubject ?? ""),
              applyOnlyThreadId: typeof c.applyOnlyThreadId === "string" ? c.applyOnlyThreadId : null,
              applyOnlyImapFolderBeforeArchive:
                typeof c.applyOnlyImapFolderBeforeArchive === "string" ? c.applyOnlyImapFolderBeforeArchive : null,
              applyOnlyLabelsBeforeArchive: toStrArr(c.applyOnlyLabelsBeforeArchive),
              applyOnlyVisibleInInboxUi: Boolean(c.applyOnlyVisibleInInboxUi),
              applyOnlyArchiveClicked: Boolean(c.applyOnlyArchiveClicked),
              applyOnlyLabelsAfterArchive: toStrArr(c.applyOnlyLabelsAfterArchive),
              applyOnlyImapFolderAfterArchive:
                typeof c.applyOnlyImapFolderAfterArchive === "string" ? c.applyOnlyImapFolderAfterArchive : null,
              serverApplyOnlyFolderId: null,
              serverApplyOnlyFolderName: null,
              serverArchiveFolderId: null,
              part2Tested: Boolean(c.part2Tested),
              archiveIncomingSubject: String(c.archiveIncomingSubject ?? ""),
              archiveIncomingThreadId: typeof c.archiveIncomingThreadId === "string" ? c.archiveIncomingThreadId : null,
              archiveIncomingLabels: toStrArr(c.archiveIncomingLabels),
              archiveExistingReadSubject: String(c.archiveExistingReadSubject ?? ""),
              archiveExistingReadThreadId:
                typeof c.archiveExistingReadThreadId === "string" ? c.archiveExistingReadThreadId : null,
              archiveExistingRetroApplied: Boolean(c.archiveExistingRetroApplied),
              archiveExistingReadLabels: toStrArr(c.archiveExistingReadLabels),
              serverIncomingSidecarPersonalLabels: null,
              serverExistingReadSidecarPersonalLabels: null,
              part3Tested: Boolean(c.part3Tested),
              snoozedTrashSubject: String(c.snoozedTrashSubject ?? ""),
              snoozedTrashThreadId: typeof c.snoozedTrashThreadId === "string" ? c.snoozedTrashThreadId : null,
              snoozedInitially: Boolean(c.snoozedInitially),
              retroTrashApplied: Boolean(c.retroTrashApplied),
              snoozedTrashLabelsAfter: toStrArr(c.snoozedTrashLabelsAfter),
              snoozedTrashIsSnoozedAfter: typeof c.snoozedTrashIsSnoozedAfter === "number" ? c.snoozedTrashIsSnoozedAfter : null,
              snoozedTrashSnoozeUntilAfter:
                typeof c.snoozedTrashSnoozeUntilAfter === "number" ? c.snoozedTrashSnoozeUntilAfter : null,
              snoozedTrashStillVisibleInSnoozedUi: Boolean(c.snoozedTrashStillVisibleInSnoozedUi),
              serverSnoozedTrashSidecarPersonalLabels: null,
              folderTrashTested: Boolean(c.folderTrashTested),
              folderTrashSubject: String(c.folderTrashSubject ?? ""),
              folderTrashThreadId: typeof c.folderTrashThreadId === "string" ? c.folderTrashThreadId : null,
              folderTrashLabelsAfter: toStrArr(c.folderTrashLabelsAfter),
              folderTrashImapFolderAfter:
                typeof c.folderTrashImapFolderAfter === "string" ? c.folderTrashImapFolderAfter : null,
              serverFolderTrashFolderId: null,
              serverFolderTrashFolderName: null,
              serverDeletedItemsFolderId: null,
              caseError: typeof c.caseError === "string" ? c.caseError : null,
            };
          });
          servers.clientFilterActionFidelityExpectations.push({
            ok: Boolean(body.ok),
            error: typeof body.error === "string" ? body.error : null,
            cases,
          });
        } else if (url === "/fault/ui-unified-move-to-folder") {
          const activeEmail = String(body.activeEmail ?? "");
          const targetAccountId = String(body.targetAccountId ?? "");
          const targetEmail = String(body.targetEmail ?? "");
          const subject = String(body.subject ?? "");
          const destinationQuery = String(body.destinationQuery ?? "Trash");
          const result = servers.syncHook.uiUnifiedMoveToFolder
            ? await servers.syncHook.uiUnifiedMoveToFolder({
                activeEmail,
                targetAccountId,
                targetEmail,
                subject,
                destinationQuery,
              })
            : { ok: false, threadId: null, error: "uiUnifiedMoveToFolder hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-unified-move") {
          servers.unifiedMoveExpectations.push({
            activeAccountId: String(body.activeAccountId ?? ""),
            targetAccountId: String(body.targetAccountId ?? ""),
            targetProviderKind: String(body.targetProviderKind ?? ""),
            targetEmail: String(body.targetEmail ?? ""),
            subject: String(body.subject ?? ""),
            threadId: typeof body.threadId === "string" ? body.threadId : null,
            destination: String(body.destination ?? "TRASH"),
            uiOk: Boolean(body.uiOk),
            uiError: typeof body.uiError === "string" ? body.uiError : undefined,
          });
        } else if (url === "/fault/create-exchange-folder") {
          const kind = String(body.providerKind ?? "");
          const email = String(body.email ?? "");
          const folderName = String(body.folderName ?? "");
          let folderId = "";
          if (kind === "ews") {
            const f = servers.ews.getMailbox(email).createFolder(folderName);
            folderId = f.id;
          } else if (kind === "msgraph") {
            const f = servers.graph.getMailbox(email).createFolder(folderName);
            folderId = f.id;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: Boolean(folderId), folderId }));
          return;
        } else if (url === "/fault/ui-exchange-folder-move") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const folderId = String(body.folderId ?? "");
          const folderName = String(body.folderName ?? "");
          const result = servers.syncHook.uiExchangeFolderMove
            ? await servers.syncHook.uiExchangeFolderMove({
                accountId,
                email,
                subject,
                folderId,
                folderName,
              })
            : { ok: false, threadId: null, error: "uiExchangeFolderMove hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-exchange-folder-move") {
          servers.exchangeFolderMoveExpectations.push({
            accountId: String(body.accountId ?? ""),
            providerKind: String(body.providerKind ?? ""),
            email: String(body.email ?? ""),
            subject: String(body.subject ?? ""),
            threadId: typeof body.threadId === "string" ? body.threadId : null,
            folderId: String(body.folderId ?? ""),
            folderName: String(body.folderName ?? ""),
            uiOk: Boolean(body.uiOk),
            uiError: typeof body.uiError === "string" ? body.uiError : undefined,
          });
        } else if (url === "/fault/ui-unified-context-menu-forward") {
          const activeEmail = String(body.activeEmail ?? "");
          const targetAccountId = String(body.targetAccountId ?? "");
          const targetEmail = String(body.targetEmail ?? "");
          const subject = String(body.subject ?? "");
          const forwardTo = String(body.forwardTo ?? "");
          const forwardNoteToken = String(body.forwardNoteToken ?? "");
          const result = servers.syncHook.uiUnifiedContextMenuForward
            ? await servers.syncHook.uiUnifiedContextMenuForward({
                activeEmail,
                targetAccountId,
                targetEmail,
                subject,
                forwardTo,
                forwardNoteToken,
              })
            : { ok: false, composerFromText: "", error: "uiUnifiedContextMenuForward hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-unified-context-menu-forward") {
          servers.unifiedContextMenuForwardExpectations.push({
            activeAccountId: String(body.activeAccountId ?? ""),
            activeProviderKind: String(body.activeProviderKind ?? ""),
            activeEmail: String(body.activeEmail ?? ""),
            targetAccountId: String(body.targetAccountId ?? ""),
            targetProviderKind: String(body.targetProviderKind ?? ""),
            targetEmail: String(body.targetEmail ?? ""),
            subject: String(body.subject ?? ""),
            originalBodyToken: String(body.originalBodyToken ?? ""),
            attachmentFilename: String(body.attachmentFilename ?? ""),
            attachmentPayload: String(body.attachmentPayload ?? ""),
            forwardNoteToken: String(body.forwardNoteToken ?? ""),
            forwardTo: String(body.forwardTo ?? ""),
            uiOk: Boolean(body.uiOk),
            uiError: typeof body.uiError === "string" ? body.uiError : undefined,
            composerFromText: String(body.composerFromText ?? ""),
          });
        } else if (url === "/fault/seed-sig-template") {
          const ok = servers.syncHook.seedAccountSignatureAndTemplate
            ? await servers.syncHook.seedAccountSignatureAndTemplate({
                accountId: String(body.accountId ?? ""),
                sigId: String(body.sigId ?? ""),
                sigName: String(body.sigName ?? ""),
                sigBodyHtml: String(body.sigBodyHtml ?? ""),
                tmplId: String(body.tmplId ?? ""),
                tmplName: String(body.tmplName ?? ""),
                tmplSubject: String(body.tmplSubject ?? ""),
                tmplBodyHtml: String(body.tmplBodyHtml ?? ""),
              })
            : false;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok }));
          return;
        } else if (url === "/fault/ui-unified-composer-sig-template") {
          const result = servers.syncHook.uiUnifiedComposerSigTemplateTest
            ? await servers.syncHook.uiUnifiedComposerSigTemplateTest({
                activeEmail: String(body.activeEmail ?? ""),
                activeSigName: String(body.activeSigName ?? ""),
                activeTmplName: String(body.activeTmplName ?? ""),
                targetAccountId: String(body.targetAccountId ?? ""),
                targetEmail: String(body.targetEmail ?? ""),
                targetSigName: String(body.targetSigName ?? ""),
                targetTmplName: String(body.targetTmplName ?? ""),
                subject: String(body.subject ?? ""),
                replyNoteToken: String(body.replyNoteToken ?? ""),
              })
            : { ok: false, signatureOptions: [], templateOptions: [], error: "uiUnifiedComposerSigTemplateTest hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-unified-composer-sig-template") {
          servers.unifiedComposerSigTemplateExpectations.push({
            activeAccountId: String(body.activeAccountId ?? ""),
            activeProviderKind: String(body.activeProviderKind ?? ""),
            activeEmail: String(body.activeEmail ?? ""),
            activeSigName: String(body.activeSigName ?? ""),
            activeSigToken: String(body.activeSigToken ?? ""),
            activeTmplName: String(body.activeTmplName ?? ""),
            activeTmplToken: String(body.activeTmplToken ?? ""),
            targetAccountId: String(body.targetAccountId ?? ""),
            targetProviderKind: String(body.targetProviderKind ?? ""),
            targetEmail: String(body.targetEmail ?? ""),
            targetSigName: String(body.targetSigName ?? ""),
            targetSigToken: String(body.targetSigToken ?? ""),
            targetTmplName: String(body.targetTmplName ?? ""),
            targetTmplToken: String(body.targetTmplToken ?? ""),
            subject: String(body.subject ?? ""),
            replyNoteToken: String(body.replyNoteToken ?? ""),
            uiOk: Boolean(body.uiOk),
            uiError: typeof body.uiError === "string" ? body.uiError : undefined,
            signatureOptions: Array.isArray(body.signatureOptions) ? body.signatureOptions.map(String) : [],
            templateOptions: Array.isArray(body.templateOptions) ? body.templateOptions.map(String) : [],
          });
        } else if (url === "/fault/ui-unified-command-palette-spam") {
          const result = servers.syncHook.uiUnifiedCommandPaletteSpamTest
            ? await servers.syncHook.uiUnifiedCommandPaletteSpamTest({
                activeEmail: String(body.activeEmail ?? ""),
                targetAccountId: String(body.targetAccountId ?? ""),
                targetEmail: String(body.targetEmail ?? ""),
                subject: String(body.subject ?? ""),
              })
            : { ok: false, threadId: null, immediateSqliteLabels: [], error: "uiUnifiedCommandPaletteSpamTest hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-unified-command-palette-spam") {
          servers.unifiedCommandPaletteSpamExpectations.push({
            activeAccountId: String(body.activeAccountId ?? ""),
            activeProviderKind: String(body.activeProviderKind ?? ""),
            activeEmail: String(body.activeEmail ?? ""),
            targetAccountId: String(body.targetAccountId ?? ""),
            targetProviderKind: String(body.targetProviderKind ?? ""),
            targetEmail: String(body.targetEmail ?? ""),
            subject: String(body.subject ?? ""),
            threadId: typeof body.threadId === "string" ? body.threadId : null,
            uiOk: Boolean(body.uiOk),
            uiError: typeof body.uiError === "string" ? body.uiError : undefined,
            immediateSqliteLabels: Array.isArray(body.immediateSqliteLabels) ? body.immediateSqliteLabels.map(String) : [],
          });
        } else if (url === "/fault/ui-unified-undo-trash") {
          const result = servers.syncHook.uiUnifiedUndoTrashTest
            ? await servers.syncHook.uiUnifiedUndoTrashTest({
                activeEmail: String(body.activeEmail ?? ""),
                targetAccountId: String(body.targetAccountId ?? ""),
                targetEmail: String(body.targetEmail ?? ""),
                subject: String(body.subject ?? ""),
              })
            : {
                ok: false,
                threadId: null,
                toastSeen: false,
                toastText: "",
                undoBtnVisible: false,
                undoClicked: false,
                reappearedInUnifiedInboxList: false,
                immediateSqliteLabels: [],
                error: "uiUnifiedUndoTrashTest hook unavailable",
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-unified-undo-trash") {
          servers.unifiedUndoTrashExpectations.push({
            activeAccountId: String(body.activeAccountId ?? ""),
            activeProviderKind: String(body.activeProviderKind ?? ""),
            activeEmail: String(body.activeEmail ?? ""),
            targetAccountId: String(body.targetAccountId ?? ""),
            targetProviderKind: String(body.targetProviderKind ?? ""),
            targetEmail: String(body.targetEmail ?? ""),
            subject: String(body.subject ?? ""),
            threadId: typeof body.threadId === "string" ? body.threadId : null,
            uiOk: Boolean(body.uiOk),
            uiError: typeof body.uiError === "string" ? body.uiError : undefined,
            toastSeen: Boolean(body.toastSeen),
            toastText: String(body.toastText ?? ""),
            undoBtnVisible: Boolean(body.undoBtnVisible),
            undoClicked: Boolean(body.undoClicked),
            reappearedInUnifiedInboxList: Boolean(body.reappearedInUnifiedInboxList),
            immediateSqliteLabels: Array.isArray(body.immediateSqliteLabels) ? body.immediateSqliteLabels.map(String) : [],
          });
        } else if (url === "/fault/ui-unified-trash-leak") {
          const result = servers.syncHook.uiUnifiedTrashLeakTest
            ? await servers.syncHook.uiUnifiedTrashLeakTest({
                targetAccountId: String(body.targetAccountId ?? ""),
                targetEmail: String(body.targetEmail ?? ""),
                subject: String(body.subject ?? ""),
              })
            : {
                ok: false,
                threadId: null,
                visibleInUnreadBeforeTrash: false,
                visibleInUnreadAfterTrash: false,
                visibleInAllMailAfterTrash: false,
                visibleInStarredAfterTrash: false,
                visibleInSearchAfterTrash: false,
                sqliteLabelsAfterTrash: [],
                error: "uiUnifiedTrashLeakTest hook unavailable",
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-unified-trash-leak") {
          servers.unifiedTrashLeakExpectations.push({
            targetAccountId: String(body.targetAccountId ?? ""),
            targetProviderKind: String(body.targetProviderKind ?? ""),
            targetEmail: String(body.targetEmail ?? ""),
            subject: String(body.subject ?? ""),
            threadId: typeof body.threadId === "string" ? body.threadId : null,
            uiOk: Boolean(body.uiOk),
            uiError: typeof body.uiError === "string" ? body.uiError : undefined,
            visibleInUnreadBeforeTrash: Boolean(body.visibleInUnreadBeforeTrash),
            visibleInUnreadAfterTrash: Boolean(body.visibleInUnreadAfterTrash),
            visibleInAllMailAfterTrash: Boolean(body.visibleInAllMailAfterTrash),
            visibleInStarredAfterTrash: Boolean(body.visibleInStarredAfterTrash),
            visibleInSearchAfterTrash: Boolean(body.visibleInSearchAfterTrash),
            sqliteLabelsAfterTrash: Array.isArray(body.sqliteLabelsAfterTrash) ? body.sqliteLabelsAfterTrash.map(String) : [],
          });
        } else if (url === "/fault/ui-unified-snooze-pin") {
          const result = servers.syncHook.uiUnifiedSnoozePinTest
            ? await servers.syncHook.uiUnifiedSnoozePinTest({
                targetAccountId: String(body.targetAccountId ?? ""),
                targetEmail: String(body.targetEmail ?? ""),
                subject: String(body.subject ?? ""),
              })
            : {
                ok: false,
                threadId: null,
                sqlitePinnedAfterClick: false,
                pinButtonFlippedToUnpin: false,
                sqliteSnoozedAfterClick: false,
                sqliteLabelsAfterSnooze: [],
                readingPaneStillShowsSnoozedThread: false,
                visibleInInboxAfterSnooze: false,
                visibleInUnreadAfterSnooze: false,
                error: "uiUnifiedSnoozePinTest hook unavailable",
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-unified-snooze-pin") {
          servers.unifiedSnoozePinExpectations.push({
            targetAccountId: String(body.targetAccountId ?? ""),
            targetProviderKind: String(body.targetProviderKind ?? ""),
            targetEmail: String(body.targetEmail ?? ""),
            subject: String(body.subject ?? ""),
            threadId: typeof body.threadId === "string" ? body.threadId : null,
            uiOk: Boolean(body.uiOk),
            uiError: typeof body.uiError === "string" ? body.uiError : undefined,
            sqlitePinnedAfterClick: Boolean(body.sqlitePinnedAfterClick),
            pinButtonFlippedToUnpin: Boolean(body.pinButtonFlippedToUnpin),
            sqliteSnoozedAfterClick: Boolean(body.sqliteSnoozedAfterClick),
            sqliteLabelsAfterSnooze: Array.isArray(body.sqliteLabelsAfterSnooze) ? body.sqliteLabelsAfterSnooze.map(String) : [],
            readingPaneStillShowsSnoozedThread: Boolean(body.readingPaneStillShowsSnoozedThread),
            visibleInInboxAfterSnooze: Boolean(body.visibleInInboxAfterSnooze),
            visibleInUnreadAfterSnooze: Boolean(body.visibleInUnreadAfterSnooze),
          });
        } else if (url === "/fault/ui-attachment-library-spam-trash-leak") {
          const result = servers.syncHook.uiAttachmentLibrarySpamTrashLeakTest
            ? await servers.syncHook.uiAttachmentLibrarySpamTrashLeakTest({
                targetAccountId: String(body.targetAccountId ?? ""),
                targetEmail: String(body.targetEmail ?? ""),
                legitSubject: String(body.legitSubject ?? ""),
                trashedSubject: String(body.trashedSubject ?? ""),
                spamSubject: String(body.spamSubject ?? ""),
                legitFilename: String(body.legitFilename ?? ""),
                trashedFilename: String(body.trashedFilename ?? ""),
                spamFilename: String(body.spamFilename ?? ""),
                trashedSenderEmail: String(body.trashedSenderEmail ?? ""),
                spamSenderEmail: String(body.spamSenderEmail ?? ""),
              })
            : {
                ok: false,
                legitAttachmentVisible: false,
                trashedAttachmentVisible: false,
                spamAttachmentVisible: false,
                trashedSenderInDropdown: false,
                spamSenderInDropdown: false,
                trashedAttachmentVisibleInSearch: false,
                spamAttachmentVisibleInSearch: false,
                sqliteTrashedLabels: [],
                sqliteSpamLabels: [],
                error: "uiAttachmentLibrarySpamTrashLeakTest hook unavailable",
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-attachment-library-spam-trash-leak") {
          servers.attachmentLibrarySpamTrashLeakExpectations.push({
            targetAccountId: String(body.targetAccountId ?? ""),
            targetProviderKind: String(body.targetProviderKind ?? ""),
            targetEmail: String(body.targetEmail ?? ""),
            legitFilename: String(body.legitFilename ?? ""),
            trashedFilename: String(body.trashedFilename ?? ""),
            spamFilename: String(body.spamFilename ?? ""),
            trashedSenderEmail: String(body.trashedSenderEmail ?? ""),
            spamSenderEmail: String(body.spamSenderEmail ?? ""),
            uiOk: Boolean(body.uiOk),
            uiError: typeof body.uiError === "string" ? body.uiError : undefined,
            legitAttachmentVisible: Boolean(body.legitAttachmentVisible),
            trashedAttachmentVisible: Boolean(body.trashedAttachmentVisible),
            spamAttachmentVisible: Boolean(body.spamAttachmentVisible),
            trashedSenderInDropdown: Boolean(body.trashedSenderInDropdown),
            spamSenderInDropdown: Boolean(body.spamSenderInDropdown),
            trashedAttachmentVisibleInSearch: Boolean(body.trashedAttachmentVisibleInSearch),
            spamAttachmentVisibleInSearch: Boolean(body.spamAttachmentVisibleInSearch),
            sqliteTrashedLabels: Array.isArray(body.sqliteTrashedLabels) ? body.sqliteTrashedLabels.map(String) : [],
            sqliteSpamLabels: Array.isArray(body.sqliteSpamLabels) ? body.sqliteSpamLabels.map(String) : [],
          });
        } else if (url === "/fault/ui-attachment-move-rekey") {
          const result = servers.syncHook.uiAttachmentMoveRekeyTest
            ? await servers.syncHook.uiAttachmentMoveRekeyTest({
                targetAccountId: String(body.targetAccountId ?? ""),
                targetEmail: String(body.targetEmail ?? ""),
                subject: String(body.subject ?? ""),
                filename: String(body.filename ?? ""),
              })
            : {
                ok: false,
                oldMessageId: "",
                newMessageIdAfterMove: "",
                oldFolderId: "",
                newFolderIdAfterMove: "",
                attachmentCountAfterMove: 0,
                attachmentMessageIdAfterMove: "",
                fkConsoleErrors: [],
                actionFailedConsoleErrors: [],
                starAfterMoveConsoleErrors: [],
                sqliteIsStarredAfterFollowUp: false,
                sqliteMessageCountAfterSync: 0,
                attachmentCountAfterSync: 0,
                error: "uiAttachmentMoveRekeyTest hook unavailable",
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-attachment-move-rekey") {
          servers.attachmentMoveRekeyExpectations.push({
            targetAccountId: String(body.targetAccountId ?? ""),
            targetProviderKind: String(body.targetProviderKind ?? ""),
            targetEmail: String(body.targetEmail ?? ""),
            subject: String(body.subject ?? ""),
            filename: String(body.filename ?? ""),
            uiOk: Boolean(body.uiOk),
            uiError: typeof body.uiError === "string" ? body.uiError : undefined,
            oldMessageId: String(body.oldMessageId ?? ""),
            newMessageIdAfterMove: String(body.newMessageIdAfterMove ?? ""),
            oldFolderId: String(body.oldFolderId ?? ""),
            newFolderIdAfterMove: String(body.newFolderIdAfterMove ?? ""),
            attachmentCountAfterMove: Number(body.attachmentCountAfterMove ?? 0),
            attachmentMessageIdAfterMove: String(body.attachmentMessageIdAfterMove ?? ""),
            fkConsoleErrors: Array.isArray(body.fkConsoleErrors) ? body.fkConsoleErrors.map(String) : [],
            actionFailedConsoleErrors: Array.isArray(body.actionFailedConsoleErrors) ? body.actionFailedConsoleErrors.map(String) : [],
            starAfterMoveConsoleErrors: Array.isArray(body.starAfterMoveConsoleErrors) ? body.starAfterMoveConsoleErrors.map(String) : [],
            sqliteIsStarredAfterFollowUp: Boolean(body.sqliteIsStarredAfterFollowUp),
            sqliteMessageCountAfterSync: Number(body.sqliteMessageCountAfterSync ?? 0),
            attachmentCountAfterSync: Number(body.attachmentCountAfterSync ?? 0),
          });
        } else if (url === "/fault/ui-smart-folder-trash-spam-leak") {
          const result = servers.syncHook.uiSmartFolderTrashSpamLeakTest
            ? await servers.syncHook.uiSmartFolderTrashSpamLeakTest({
                targetAccountId: String(body.targetAccountId ?? ""),
                targetEmail: String(body.targetEmail ?? ""),
                legitSubject: String(body.legitSubject ?? ""),
                trashedSubject: String(body.trashedSubject ?? ""),
                spamSubject: String(body.spamSubject ?? ""),
              })
            : {
                ok: false,
                legitVisibleInUnreadSf: false,
                trashedVisibleInUnreadSf: false,
                spamVisibleInUnreadSf: false,
                legitVisibleInAttachmentsSf: false,
                trashedVisibleInAttachmentsSf: false,
                spamVisibleInAttachmentsSf: false,
                hasAttachmentsBadgeBefore: null,
                hasAttachmentsBadgeAfter: null,
                sqliteTrashedLabels: [],
                sqliteSpamLabels: [],
                sqliteTrashedIsRead: null,
                sqliteSpamIsRead: null,
                error: "uiSmartFolderTrashSpamLeakTest hook unavailable",
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-smart-folder-trash-spam-leak") {
          servers.smartFolderTrashSpamLeakExpectations.push({
            targetAccountId: String(body.targetAccountId ?? ""),
            targetProviderKind: String(body.targetProviderKind ?? ""),
            targetEmail: String(body.targetEmail ?? ""),
            legitSubject: String(body.legitSubject ?? ""),
            trashedSubject: String(body.trashedSubject ?? ""),
            spamSubject: String(body.spamSubject ?? ""),
            uiOk: Boolean(body.uiOk),
            uiError: typeof body.uiError === "string" ? body.uiError : undefined,
            legitVisibleInUnreadSf: Boolean(body.legitVisibleInUnreadSf),
            trashedVisibleInUnreadSf: Boolean(body.trashedVisibleInUnreadSf),
            spamVisibleInUnreadSf: Boolean(body.spamVisibleInUnreadSf),
            legitVisibleInAttachmentsSf: Boolean(body.legitVisibleInAttachmentsSf),
            trashedVisibleInAttachmentsSf: Boolean(body.trashedVisibleInAttachmentsSf),
            spamVisibleInAttachmentsSf: Boolean(body.spamVisibleInAttachmentsSf),
            hasAttachmentsBadgeBefore: typeof body.hasAttachmentsBadgeBefore === "number" ? body.hasAttachmentsBadgeBefore : null,
            hasAttachmentsBadgeAfter: typeof body.hasAttachmentsBadgeAfter === "number" ? body.hasAttachmentsBadgeAfter : null,
            sqliteTrashedLabels: Array.isArray(body.sqliteTrashedLabels) ? body.sqliteTrashedLabels.map(String) : [],
            sqliteSpamLabels: Array.isArray(body.sqliteSpamLabels) ? body.sqliteSpamLabels.map(String) : [],
            sqliteTrashedIsRead: typeof body.sqliteTrashedIsRead === "number" ? body.sqliteTrashedIsRead : null,
            sqliteSpamIsRead: typeof body.sqliteSpamIsRead === "number" ? body.sqliteSpamIsRead : null,
          });
        } else if (url === "/fault/seed-calendar-availability") {
          const ok = servers.syncHook.seedCalendarAvailabilityState
            ? await servers.syncHook.seedCalendarAvailabilityState({
                accountId: String(body.accountId ?? ""),
                busy: Boolean(body.busy),
                eventId: typeof body.eventId === "string" ? body.eventId : undefined,
                summary: typeof body.summary === "string" ? body.summary : undefined,
              })
            : false;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok }));
          return;
        } else if (url === "/fault/ui-unified-composer-availability") {
          const result = servers.syncHook.uiUnifiedComposerAvailabilityTest
            ? await servers.syncHook.uiUnifiedComposerAvailabilityTest({
                activeAccountId: String(body.activeAccountId ?? ""),
                activeEmail: String(body.activeEmail ?? ""),
                targetAccountId: String(body.targetAccountId ?? ""),
                targetEmail: String(body.targetEmail ?? ""),
                subject: String(body.subject ?? ""),
              })
            : {
                ok: false,
                slotCount: 0,
                hasEmptyState: false,
                canInsert: false,
                insertedLeakedAvailability: false,
                targetBusyEventCountInDb: 0,
                activeBusyEventCountInDb: 0,
                error: "uiUnifiedComposerAvailabilityTest hook unavailable",
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-unified-composer-availability") {
          servers.unifiedComposerAvailabilityExpectations.push({
            activeAccountId: String(body.activeAccountId ?? ""),
            activeEmail: String(body.activeEmail ?? ""),
            targetAccountId: String(body.targetAccountId ?? ""),
            targetProviderKind: String(body.targetProviderKind ?? ""),
            targetEmail: String(body.targetEmail ?? ""),
            subject: String(body.subject ?? ""),
            uiOk: Boolean(body.uiOk),
            uiError: typeof body.uiError === "string" ? body.uiError : undefined,
            slotCount: Number(body.slotCount ?? 0),
            hasEmptyState: Boolean(body.hasEmptyState),
            canInsert: Boolean(body.canInsert),
            insertedLeakedAvailability: Boolean(body.insertedLeakedAvailability),
            targetBusyEventCountInDb: Number(body.targetBusyEventCountInDb ?? 0),
            activeBusyEventCountInDb: Number(body.activeBusyEventCountInDb ?? 0),
          });
        } else if (url === "/fault/ui-contact-sidebar-leak") {
          const result = servers.syncHook.uiContactSidebarLeakTest
            ? await servers.syncHook.uiContactSidebarLeakTest({
                activeAccountId: String(body.activeAccountId ?? ""),
                activeEmail: String(body.activeEmail ?? ""),
                otherAccountId: String(body.otherAccountId ?? ""),
                otherEmail: String(body.otherEmail ?? ""),
                legitSubjectA: String(body.legitSubjectA ?? ""),
                legitFilenameA: String(body.legitFilenameA ?? ""),
                trashedSubjectA: String(body.trashedSubjectA ?? ""),
                trashedFilenameA: String(body.trashedFilenameA ?? ""),
                spamSubjectA: String(body.spamSubjectA ?? ""),
                spamFilenameA: String(body.spamFilenameA ?? ""),
                privateSubjectB: String(body.privateSubjectB ?? ""),
                privateFilenameB: String(body.privateFilenameB ?? ""),
                composeSubject: String(body.composeSubject ?? ""),
                composeToken: String(body.composeToken ?? ""),
              })
            : {
                ok: false,
                legitThreadVisible: false,
                legitAttachmentVisible: false,
                crossAccountThreadLeaked: false,
                crossAccountAttachmentLeaked: false,
                trashedThreadLeaked: false,
                trashedAttachmentLeaked: false,
                spamThreadLeaked: false,
                spamAttachmentLeaked: false,
                reportedEmailCount: null,
                sqliteTrashedLabels: [],
                sqliteSpamLabels: [],
                error: "uiContactSidebarLeakTest hook unavailable",
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-contact-sidebar-leak") {
          servers.contactSidebarLeakExpectations.push({
            activeAccountId: String(body.activeAccountId ?? ""),
            activeProviderKind: String(body.activeProviderKind ?? ""),
            activeEmail: String(body.activeEmail ?? ""),
            otherAccountId: String(body.otherAccountId ?? ""),
            otherProviderKind: String(body.otherProviderKind ?? ""),
            otherEmail: String(body.otherEmail ?? ""),
            sharedSenderEmail: String(body.sharedSenderEmail ?? ""),
            legitSubjectA: String(body.legitSubjectA ?? ""),
            legitFilenameA: String(body.legitFilenameA ?? ""),
            trashedSubjectA: String(body.trashedSubjectA ?? ""),
            trashedFilenameA: String(body.trashedFilenameA ?? ""),
            spamSubjectA: String(body.spamSubjectA ?? ""),
            spamFilenameA: String(body.spamFilenameA ?? ""),
            privateSubjectB: String(body.privateSubjectB ?? ""),
            privateFilenameB: String(body.privateFilenameB ?? ""),
            composeToken: String(body.composeToken ?? ""),
            uiOk: Boolean(body.uiOk),
            uiError: typeof body.uiError === "string" ? body.uiError : undefined,
            legitThreadVisible: Boolean(body.legitThreadVisible),
            legitAttachmentVisible: Boolean(body.legitAttachmentVisible),
            crossAccountThreadLeaked: Boolean(body.crossAccountThreadLeaked),
            crossAccountAttachmentLeaked: Boolean(body.crossAccountAttachmentLeaked),
            trashedThreadLeaked: Boolean(body.trashedThreadLeaked),
            trashedAttachmentLeaked: Boolean(body.trashedAttachmentLeaked),
            spamThreadLeaked: Boolean(body.spamThreadLeaked),
            spamAttachmentLeaked: Boolean(body.spamAttachmentLeaked),
            reportedEmailCount: typeof body.reportedEmailCount === "number" ? body.reportedEmailCount : null,
            sqliteTrashedLabels: Array.isArray(body.sqliteTrashedLabels) ? body.sqliteTrashedLabels.map(String) : [],
            sqliteSpamLabels: Array.isArray(body.sqliteSpamLabels) ? body.sqliteSpamLabels.map(String) : [],
          });
        } else if (url === "/fault/ui-tasks-account-scope") {
          const result = servers.syncHook.uiTasksAccountScopeTest
            ? await servers.syncHook.uiTasksAccountScopeTest({
                accountAId: String(body.accountAId ?? ""),
                accountAEmail: String(body.accountAEmail ?? ""),
                accountBId: String(body.accountBId ?? ""),
                accountBEmail: String(body.accountBEmail ?? ""),
                subjectB: String(body.subjectB ?? ""),
                privateTaskA: String(body.privateTaskA ?? ""),
                threadTaskB: String(body.threadTaskB ?? ""),
                quickAddTaskB: String(body.quickAddTaskB ?? ""),
              })
            : {
                ok: false,
                privateTaskACreatedOnA: false,
                threadTaskBCreatedInSidebar: false,
                privateTaskALeakedOnB: false,
                threadTaskBVisibleOnB: false,
                privateTaskAAccountId: null,
                threadTaskBAccountId: null,
                quickAddTaskBAccountId: null,
                tasksBadgeOnB: null,
                expectedIncompleteCountB: 0,
                error: "uiTasksAccountScopeTest hook unavailable",
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-tasks-account-scope") {
          servers.tasksAccountScopeExpectations.push({
            accountAId: String(body.accountAId ?? ""),
            accountAProviderKind: String(body.accountAProviderKind ?? ""),
            accountAEmail: String(body.accountAEmail ?? ""),
            accountBId: String(body.accountBId ?? ""),
            accountBProviderKind: String(body.accountBProviderKind ?? ""),
            accountBEmail: String(body.accountBEmail ?? ""),
            subjectB: String(body.subjectB ?? ""),
            privateTaskA: String(body.privateTaskA ?? ""),
            threadTaskB: String(body.threadTaskB ?? ""),
            quickAddTaskB: String(body.quickAddTaskB ?? ""),
            uiOk: Boolean(body.uiOk),
            uiError: typeof body.uiError === "string" ? body.uiError : undefined,
            privateTaskACreatedOnA: Boolean(body.privateTaskACreatedOnA),
            threadTaskBCreatedInSidebar: Boolean(body.threadTaskBCreatedInSidebar),
            privateTaskALeakedOnB: Boolean(body.privateTaskALeakedOnB),
            threadTaskBVisibleOnB: Boolean(body.threadTaskBVisibleOnB),
            privateTaskAAccountId: typeof body.privateTaskAAccountId === "string" ? body.privateTaskAAccountId : null,
            threadTaskBAccountId: typeof body.threadTaskBAccountId === "string" ? body.threadTaskBAccountId : null,
            quickAddTaskBAccountId: typeof body.quickAddTaskBAccountId === "string" ? body.quickAddTaskBAccountId : null,
            tasksBadgeOnB: typeof body.tasksBadgeOnB === "number" ? body.tasksBadgeOnB : null,
            expectedIncompleteCountB: Number(body.expectedIncompleteCountB ?? 0),
          });
        } else if (url === "/fault/ui-search-bulk-select") {
          const result = servers.syncHook.uiSearchBulkSelectTest
            ? await servers.syncHook.uiSearchBulkSelectTest({
                accountAId: String(body.accountAId ?? ""),
                accountAEmail: String(body.accountAEmail ?? ""),
                accountBId: String(body.accountBId ?? ""),
                accountBEmail: String(body.accountBEmail ?? ""),
                selectAllToken: String(body.selectAllToken ?? ""),
                promo1Subject: String(body.promo1Subject ?? ""),
                promo2Subject: String(body.promo2Subject ?? ""),
                innocentASubject: String(body.innocentASubject ?? ""),
                rangeToken: String(body.rangeToken ?? ""),
                rangeNewSubject: String(body.rangeNewSubject ?? ""),
                rangeOldSubject: String(body.rangeOldSubject ?? ""),
                innocentBMidSubject: String(body.innocentBMidSubject ?? ""),
              })
            : {
                ok: false,
                selectAllVisibleCountBefore: 0,
                selectAllReportedCount: null,
                promo1TrashedAfter: false,
                promo2TrashedAfter: false,
                innocentATrashedAfter: false,
                innocentAInInboxAfter: false,
                rangeVisibleCountBefore: 0,
                rangeReportedCount: null,
                rangeNewTrashedAfter: false,
                rangeOldTrashedAfter: false,
                innocentBMidTrashedAfter: false,
                innocentBMidInInboxAfter: false,
                error: "uiSearchBulkSelectTest hook unavailable",
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-search-bulk-select") {
          servers.searchBulkSelectExpectations.push({
            accountAId: String(body.accountAId ?? ""),
            accountAProviderKind: String(body.accountAProviderKind ?? ""),
            accountAEmail: String(body.accountAEmail ?? ""),
            accountBId: String(body.accountBId ?? ""),
            accountBProviderKind: String(body.accountBProviderKind ?? ""),
            accountBEmail: String(body.accountBEmail ?? ""),
            selectAllToken: String(body.selectAllToken ?? ""),
            promo1Subject: String(body.promo1Subject ?? ""),
            promo2Subject: String(body.promo2Subject ?? ""),
            innocentASubject: String(body.innocentASubject ?? ""),
            rangeToken: String(body.rangeToken ?? ""),
            rangeNewSubject: String(body.rangeNewSubject ?? ""),
            rangeOldSubject: String(body.rangeOldSubject ?? ""),
            innocentBMidSubject: String(body.innocentBMidSubject ?? ""),
            uiOk: Boolean(body.uiOk),
            uiError: typeof body.uiError === "string" ? body.uiError : undefined,
            selectAllVisibleCountBefore: Number(body.selectAllVisibleCountBefore ?? 0),
            selectAllReportedCount: typeof body.selectAllReportedCount === "number" ? body.selectAllReportedCount : null,
            promo1TrashedAfter: Boolean(body.promo1TrashedAfter),
            promo2TrashedAfter: Boolean(body.promo2TrashedAfter),
            innocentATrashedAfter: Boolean(body.innocentATrashedAfter),
            innocentAInInboxAfter: Boolean(body.innocentAInInboxAfter),
            rangeVisibleCountBefore: Number(body.rangeVisibleCountBefore ?? 0),
            rangeReportedCount: typeof body.rangeReportedCount === "number" ? body.rangeReportedCount : null,
            rangeNewTrashedAfter: Boolean(body.rangeNewTrashedAfter),
            rangeOldTrashedAfter: Boolean(body.rangeOldTrashedAfter),
            innocentBMidTrashedAfter: Boolean(body.innocentBMidTrashedAfter),
            innocentBMidInInboxAfter: Boolean(body.innocentBMidInInboxAfter),
          });
        } else if (url === "/fault/ui-settings-people-autocomplete-leak") {
          const result = servers.syncHook.uiSettingsPeopleAndAutocompleteLeakTest
            ? await servers.syncHook.uiSettingsPeopleAndAutocompleteLeakTest({
                accountAId: String(body.accountAId ?? ""),
                accountAEmail: String(body.accountAEmail ?? ""),
                accountBId: String(body.accountBId ?? ""),
                accountBEmail: String(body.accountBEmail ?? ""),
                token: String(body.token ?? ""),
                legitSenderEmail: String(body.legitSenderEmail ?? ""),
                trashedSenderEmail: String(body.trashedSenderEmail ?? ""),
                spamSenderEmail: String(body.spamSenderEmail ?? ""),
                legitSubject: String(body.legitSubject ?? ""),
                trashedSubject: String(body.trashedSubject ?? ""),
                spamSubject: String(body.spamSubject ?? ""),
              })
            : {
                ok: false,
                sqliteTrashedLabels: [],
                sqliteSpamLabels: [],
                legitInContactsA: false,
                trashedInContactsA: false,
                spamInContactsA: false,
                legitInSubscriptionsA: false,
                trashedInSubscriptionsA: false,
                spamInSubscriptionsA: false,
                acctALegitInContactsB: false,
                acctATrashedInContactsB: false,
                acctALegitInAutocompleteB: false,
                acctATrashedInAutocompleteB: false,
                error: "uiSettingsPeopleAndAutocompleteLeakTest hook unavailable",
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-settings-people-autocomplete-leak") {
          servers.settingsPeopleAndAutocompleteLeakExpectations.push({
            accountAId: String(body.accountAId ?? ""),
            accountAProviderKind: String(body.accountAProviderKind ?? ""),
            accountAEmail: String(body.accountAEmail ?? ""),
            accountBId: String(body.accountBId ?? ""),
            accountBProviderKind: String(body.accountBProviderKind ?? ""),
            accountBEmail: String(body.accountBEmail ?? ""),
            legitSenderEmail: String(body.legitSenderEmail ?? ""),
            trashedSenderEmail: String(body.trashedSenderEmail ?? ""),
            spamSenderEmail: String(body.spamSenderEmail ?? ""),
            legitSubject: String(body.legitSubject ?? ""),
            trashedSubject: String(body.trashedSubject ?? ""),
            spamSubject: String(body.spamSubject ?? ""),
            uiOk: Boolean(body.uiOk),
            uiError: typeof body.uiError === "string" ? body.uiError : undefined,
            sqliteTrashedLabels: Array.isArray(body.sqliteTrashedLabels) ? body.sqliteTrashedLabels.map(String) : [],
            sqliteSpamLabels: Array.isArray(body.sqliteSpamLabels) ? body.sqliteSpamLabels.map(String) : [],
            legitInContactsA: Boolean(body.legitInContactsA),
            trashedInContactsA: Boolean(body.trashedInContactsA),
            spamInContactsA: Boolean(body.spamInContactsA),
            legitInSubscriptionsA: Boolean(body.legitInSubscriptionsA),
            trashedInSubscriptionsA: Boolean(body.trashedInSubscriptionsA),
            spamInSubscriptionsA: Boolean(body.spamInSubscriptionsA),
            acctALegitInContactsB: Boolean(body.acctALegitInContactsB),
            acctATrashedInContactsB: Boolean(body.acctATrashedInContactsB),
            acctALegitInAutocompleteB: Boolean(body.acctALegitInAutocompleteB),
            acctATrashedInAutocompleteB: Boolean(body.acctATrashedInAutocompleteB),
          });
        } else if (url === "/fault/inject-reply-draft-followup-thread") {
          const kind = String(body.providerKind ?? "");
          const email = String(body.email ?? "");
          const origRaw = Buffer.from(String(body.originalRawBase64 ?? ""), "base64");
          const draftRaw = Buffer.from(String(body.draftRawBase64 ?? ""), "base64");
          const followupRaw = Buffer.from(String(body.followupRawBase64 ?? ""), "base64");
          let gmailThreadId: string | undefined;
          if (kind === "gmail") {
            const orig = servers.gmail.injectRawMessage(email, origRaw, ["INBOX", "UNREAD"]);
            gmailThreadId = orig.threadId;
            // Caller creates draft via Gmail POST /drafts, then injects followup (or we inject followup after draft)
            if (body.followupRawBase64) {
              servers.gmail.injectRawMessage(email, followupRaw, ["INBOX", "UNREAD"]);
            }
          } else if (kind === "msgraph") {
            const target = servers.graph.getMailbox(email);
            const inbox = target.resolveFolder("inbox")!;
            const drafts = target.resolveFolder("drafts")!;
            const orig = target.storeFromMime(inbox.id, origRaw, {
              isRead: false,
              isDraft: false,
              categories: [],
              flagStatus: "notFlagged",
              importance: "normal",
              inferenceClassification: "focused",
            });
            target.storeFromMime(drafts.id, draftRaw, {
              conversationId: orig.conversationId,
              isRead: true,
              isDraft: true,
              categories: [],
              flagStatus: "notFlagged",
              importance: "normal",
              inferenceClassification: "focused",
            });
            target.storeFromMime(inbox.id, followupRaw, {
              conversationId: orig.conversationId,
              isRead: false,
              isDraft: false,
              categories: [],
              flagStatus: "notFlagged",
              importance: "normal",
              inferenceClassification: "focused",
            });
          } else if (kind === "ews") {
            const target = servers.ews.getMailbox(email);
            const inbox = target.resolveFolder("inbox")!;
            const drafts = target.resolveFolder("drafts")!;
            const orig = target.storeItemFromMime(inbox.id, origRaw, {
              isRead: false,
              isDraft: false,
              categories: [],
              flagStatus: "NotFlagged",
              importance: "Normal",
              extendedProperties: [],
            });
            target.storeItemFromMime(drafts.id, draftRaw, {
              conversationId: orig.conversationId,
              isRead: true,
              isDraft: true,
              categories: [],
              flagStatus: "NotFlagged",
              importance: "Normal",
              extendedProperties: [],
            });
            target.storeItemFromMime(inbox.id, followupRaw, {
              conversationId: orig.conversationId,
              isRead: false,
              isDraft: false,
              categories: [],
              flagStatus: "NotFlagged",
              importance: "Normal",
              extendedProperties: [],
            });
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, gmailThreadId }));
          return;
        } else if (url === "/fault/ui-wave79-reply-draft-followup") {
          const result = servers.syncHook.uiWave79ReplyDraftFollowupDiscard
            ? await servers.syncHook.uiWave79ReplyDraftFollowupDiscard({
                accountId: String(body.accountId ?? ""),
                providerKind: String(body.providerKind ?? ""),
                email: String(body.email ?? ""),
                originalSubject: String(body.originalSubject ?? ""),
                draftMarker: String(body.draftMarker ?? ""),
                followupMarker: String(body.followupMarker ?? ""),
              })
            : {
                ok: false,
                error: "uiWave79ReplyDraftFollowupDiscard hook unavailable",
                inboxClickOpenedComposer: false,
                inboxClickOpenedThreadView: false,
                composerLoadedFollowupBody: false,
                composerLoadedDraftBody: false,
                discardedViaUi: false,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/ui-wave79-unified-inbox-draft-click") {
          const result = servers.syncHook.uiWave79UnifiedInboxDraftClick
            ? await servers.syncHook.uiWave79UnifiedInboxDraftClick({
                activeEmail: String(body.activeEmail ?? ""),
                subject: String(body.subject ?? ""),
              })
            : {
                ok: false,
                error: "uiWave79UnifiedInboxDraftClick hook unavailable",
                unifiedInboxClickOpenedComposer: false,
                unifiedInboxClickOpenedThreadView: false,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave79-reply-draft-followup") {
          servers.replyDraftFollowupExpectations.push({
            accountId: String(body.accountId ?? ""),
            providerKind: String(body.providerKind ?? ""),
            email: String(body.email ?? ""),
            originalSubject: String(body.originalSubject ?? ""),
            draftSubject: String(body.draftSubject ?? ""),
            followupSubject: String(body.followupSubject ?? ""),
            draftMarker: String(body.draftMarker ?? ""),
            followupMarker: String(body.followupMarker ?? ""),
            uiOk: Boolean(body.uiOk),
            uiError: typeof body.uiError === "string" ? body.uiError : undefined,
            inboxClickOpenedComposer: Boolean(body.inboxClickOpenedComposer),
            inboxClickOpenedThreadView: Boolean(body.inboxClickOpenedThreadView),
            composerLoadedFollowupBody: Boolean(body.composerLoadedFollowupBody),
            composerLoadedDraftBody: Boolean(body.composerLoadedDraftBody),
            discardedViaUi: Boolean(body.discardedViaUi),
            unifiedChecked: typeof body.unifiedChecked === "boolean" ? body.unifiedChecked : undefined,
            unifiedInboxClickOpenedComposer:
              typeof body.unifiedInboxClickOpenedComposer === "boolean"
                ? body.unifiedInboxClickOpenedComposer
                : undefined,
            unifiedInboxClickOpenedThreadView:
              typeof body.unifiedInboxClickOpenedThreadView === "boolean"
                ? body.unifiedInboxClickOpenedThreadView
                : undefined,
          });
        } else if (url === "/fault/ui-wave80-unified-scheduled-forward-undo") {
          const result = servers.syncHook.uiWave80UnifiedScheduledForwardUndo
            ? await servers.syncHook.uiWave80UnifiedScheduledForwardUndo({
                activeEmail: String(body.activeEmail ?? ""),
                targetEmail: String(body.targetEmail ?? ""),
                subject: String(body.subject ?? ""),
                attachmentName: String(body.attachmentName ?? ""),
                quoteMarker: String(body.quoteMarker ?? ""),
                toEmail: String(body.toEmail ?? ""),
                bodyToken: String(body.bodyToken ?? ""),
              })
            : {
                ok: false,
                error: "uiWave80UnifiedScheduledForwardUndo hook unavailable",
                attachmentBeforeSchedule: false,
                quoteBeforeSchedule: false,
                attachmentAfterUndo: false,
                quoteAfterUndo: false,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/ui-wave80-scheduled-reply") {
          const result = servers.syncHook.uiWave80ScheduledReply
            ? await servers.syncHook.uiWave80ScheduledReply({
                accountId: String(body.accountId ?? ""),
                email: String(body.email ?? ""),
                subject: String(body.subject ?? ""),
                bodyToken: String(body.bodyToken ?? ""),
              })
            : { ok: false, error: "uiWave80ScheduledReply hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave80-scheduled-send") {
          servers.scheduledSendUndoAndReplyExpectations.push({
            undoActiveAccountId: String(body.undoActiveAccountId ?? ""),
            undoActiveEmail: String(body.undoActiveEmail ?? ""),
            undoTargetAccountId: String(body.undoTargetAccountId ?? ""),
            undoTargetProviderKind: String(body.undoTargetProviderKind ?? ""),
            undoTargetEmail: String(body.undoTargetEmail ?? ""),
            undoSubject: String(body.undoSubject ?? ""),
            undoAttachmentName: String(body.undoAttachmentName ?? ""),
            undoQuoteMarker: String(body.undoQuoteMarker ?? ""),
            undoBodyToken: String(body.undoBodyToken ?? ""),
            undoUiOk: Boolean(body.undoUiOk),
            undoUiError: typeof body.undoUiError === "string" ? body.undoUiError : undefined,
            undoAttachmentBeforeSchedule: Boolean(body.undoAttachmentBeforeSchedule),
            undoQuoteBeforeSchedule: Boolean(body.undoQuoteBeforeSchedule),
            undoAttachmentAfterUndo: Boolean(body.undoAttachmentAfterUndo),
            undoQuoteAfterUndo: Boolean(body.undoQuoteAfterUndo),
            schedAccountId: String(body.schedAccountId ?? ""),
            schedProviderKind: String(body.schedProviderKind ?? ""),
            schedEmail: String(body.schedEmail ?? ""),
            schedParentMessageId: String(body.schedParentMessageId ?? ""),
            schedQuotedRecipientEmail: String(body.schedQuotedRecipientEmail ?? ""),
            schedBodyToken: String(body.schedBodyToken ?? ""),
            schedUiOk: Boolean(body.schedUiOk),
            schedUiError: typeof body.schedUiError === "string" ? body.schedUiError : undefined,
            schedStatus: String(body.schedStatus ?? ""),
          });
        } else if (url === "/fault/ui-wave81-inline-reply-undo-send") {
          const result = servers.syncHook.uiWave81InlineReplyUndoSend
            ? await servers.syncHook.uiWave81InlineReplyUndoSend({
                accountId: String(body.accountId ?? ""),
                email: String(body.email ?? ""),
                standaloneSubject: String(body.standaloneSubject ?? ""),
                standaloneReplyToken: String(body.standaloneReplyToken ?? ""),
                overlapSubject: String(body.overlapSubject ?? ""),
                composerTo: String(body.composerTo ?? ""),
                composerSubject: String(body.composerSubject ?? ""),
                composerBodyToken: String(body.composerBodyToken ?? ""),
                overlapReplyToken: String(body.overlapReplyToken ?? ""),
              })
            : {
                standaloneUiOk: false,
                standaloneUiError: "uiWave81InlineReplyUndoSend hook unavailable",
                standaloneUndoClicked: false,
                standaloneRecoveredInInline: false,
                standaloneRecoveredInComposer: false,
                overlapUiOk: false,
                overlapUiError: "uiWave81InlineReplyUndoSend hook unavailable",
                overlapUndoClicked: false,
                overlapReplyRecovered: false,
                staleComposerRestored: false,
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-wave81-inline-reply-undo-send") {
          servers.inlineReplyUndoSendExpectations.push({
            accountId: String(body.accountId ?? ""),
            providerKind: String(body.providerKind ?? ""),
            email: String(body.email ?? ""),
            standaloneSubject: String(body.standaloneSubject ?? ""),
            standaloneReplyToken: String(body.standaloneReplyToken ?? ""),
            standaloneUiOk: Boolean(body.standaloneUiOk),
            standaloneUiError: typeof body.standaloneUiError === "string" ? body.standaloneUiError : undefined,
            standaloneUndoClicked: Boolean(body.standaloneUndoClicked),
            standaloneRecoveredInInline: Boolean(body.standaloneRecoveredInInline),
            standaloneRecoveredInComposer: Boolean(body.standaloneRecoveredInComposer),
            overlapSubject: String(body.overlapSubject ?? ""),
            composerSubject: String(body.composerSubject ?? ""),
            composerBodyToken: String(body.composerBodyToken ?? ""),
            overlapReplyToken: String(body.overlapReplyToken ?? ""),
            overlapUiOk: Boolean(body.overlapUiOk),
            overlapUiError: typeof body.overlapUiError === "string" ? body.overlapUiError : undefined,
            overlapUndoClicked: Boolean(body.overlapUndoClicked),
            overlapReplyRecovered: Boolean(body.overlapReplyRecovered),
            staleComposerRestored: Boolean(body.staleComposerRestored),
          });
        } else if (url === "/fault/inject-reply-draft-thread") {
          const kind = String(body.providerKind ?? "");
          const email = String(body.email ?? "");
          const origRaw = Buffer.from(String(body.originalRawBase64 ?? ""), "base64");
          const draftRaw = Buffer.from(String(body.draftRawBase64 ?? ""), "base64");
          let gmailThreadId: string | undefined;
          if (kind === "gmail") {
            const orig = servers.gmail.injectRawMessage(email, origRaw, ["INBOX", "UNREAD"]);
            gmailThreadId = orig.threadId;
          } else if (kind === "imap" || kind === "proton") {
            const srvImap = kind === "imap" ? servers.imap : servers.proton;
            srvImap.appendRawTo(email, "INBOX", origRaw, []);
            srvImap.appendRawTo(email, "Drafts", draftRaw, ["\\Draft", "\\Seen"]);
          } else if (kind === "msgraph") {
            const target = servers.graph.getMailbox(email);
            const inbox = target.resolveFolder("inbox")!;
            const drafts = target.resolveFolder("drafts")!;
            const orig = target.storeFromMime(inbox.id, origRaw, {
              isRead: false,
              isDraft: false,
              categories: [],
              flagStatus: "notFlagged",
              importance: "normal",
              inferenceClassification: "focused",
            });
            target.storeFromMime(drafts.id, draftRaw, {
              conversationId: orig.conversationId,
              isRead: true,
              isDraft: true,
              categories: [],
              flagStatus: "notFlagged",
              importance: "normal",
              inferenceClassification: "focused",
            });
          } else if (kind === "ews") {
            const target = servers.ews.getMailbox(email);
            const inbox = target.resolveFolder("inbox")!;
            const drafts = target.resolveFolder("drafts")!;
            const orig = target.storeItemFromMime(inbox.id, origRaw, {
              isRead: false,
              isDraft: false,
              categories: [],
              flagStatus: "NotFlagged",
              importance: "Normal",
              extendedProperties: [],
            });
            target.storeItemFromMime(drafts.id, draftRaw, {
              conversationId: orig.conversationId,
              isRead: true,
              isDraft: true,
              categories: [],
              flagStatus: "NotFlagged",
              importance: "Normal",
              extendedProperties: [],
            });
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, gmailThreadId }));
          return;
        } else if (url === "/fault/record-ui-reply-draft-preserve") {
          const accountId = String(body.accountId ?? "");
          const providerKind = String(body.providerKind ?? "");
          const email = String(body.email ?? "");
          const originalSubject = String(body.originalSubject ?? "");
          const draftSubject = String(body.draftSubject ?? "");
          const uiDeleteOk = body.uiDeleteOk === true;
          const uiDeleteError = body.uiDeleteError ? String(body.uiDeleteError) : undefined;
          if (accountId && originalSubject && draftSubject) {
            servers.replyDraftPreserveExpectations.push({
              accountId,
              providerKind,
              email,
              originalSubject,
              draftSubject,
              uiDeleteOk,
              uiDeleteError,
            });
          }
        } else if (url === "/fault/inject-partial-trash-thread") {
          const kind = String(body.providerKind ?? "");
          const email = String(body.email ?? "");
          const origRaw = Buffer.from(String(body.originalRawBase64 ?? ""), "base64");
          const trashedReplyRaw = Buffer.from(String(body.trashedReplyRawBase64 ?? ""), "base64");
          const pureTrashRaw = Buffer.from(String(body.pureTrashRawBase64 ?? ""), "base64");
          if (kind === "imap" || kind === "proton") {
            const srvImap = kind === "imap" ? servers.imap : servers.proton;
            srvImap.appendRawTo(email, "INBOX", origRaw, []);
            srvImap.appendRawTo(email, "Trash", trashedReplyRaw, ["\\Seen"]);
            srvImap.appendRawTo(email, "Trash", pureTrashRaw, ["\\Seen"]);
          } else if (kind === "msgraph") {
            const target = servers.graph.getMailbox(email);
            const inbox = target.resolveFolder("inbox")!;
            const trash = target.resolveFolder("deleteditems")!;
            const orig = target.storeFromMime(inbox.id, origRaw, {
              isRead: false,
              isDraft: false,
              categories: [],
              flagStatus: "notFlagged",
              importance: "normal",
              inferenceClassification: "focused",
            });
            target.storeFromMime(trash.id, trashedReplyRaw, {
              conversationId: orig.conversationId,
              isRead: true,
              isDraft: false,
              categories: [],
              flagStatus: "notFlagged",
              importance: "normal",
              inferenceClassification: "focused",
            });
            target.storeFromMime(trash.id, pureTrashRaw, {
              isRead: true,
              isDraft: false,
              categories: [],
              flagStatus: "notFlagged",
              importance: "normal",
              inferenceClassification: "focused",
            });
          } else if (kind === "ews") {
            const target = servers.ews.getMailbox(email);
            const inbox = target.resolveFolder("inbox")!;
            const trash = target.resolveFolder("deleteditems")!;
            const orig = target.storeItemFromMime(inbox.id, origRaw, {
              isRead: false,
              isDraft: false,
              categories: [],
              flagStatus: "NotFlagged",
              importance: "Normal",
              extendedProperties: [],
            });
            target.storeItemFromMime(trash.id, trashedReplyRaw, {
              conversationId: orig.conversationId,
              isRead: true,
              isDraft: false,
              categories: [],
              flagStatus: "NotFlagged",
              importance: "Normal",
              extendedProperties: [],
            });
            target.storeItemFromMime(trash.id, pureTrashRaw, {
              isRead: true,
              isDraft: false,
              categories: [],
              flagStatus: "NotFlagged",
              importance: "Normal",
              extendedProperties: [],
            });
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        } else if (url === "/fault/ui-empty-trash") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const trashedReplySubject = String(body.trashedReplySubject ?? "");
          const pureTrashSubject = String(body.pureTrashSubject ?? "");
          const result = servers.syncHook.uiEmptyTrash
            ? await servers.syncHook.uiEmptyTrash({ accountId, email, trashedReplySubject, pureTrashSubject })
            : { ok: false, error: "uiEmptyTrash hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-empty-trash-preserve") {
          const accountId = String(body.accountId ?? "");
          const providerKind = String(body.providerKind ?? "");
          const email = String(body.email ?? "");
          const originalSubject = String(body.originalSubject ?? "");
          const trashedReplySubject = String(body.trashedReplySubject ?? "");
          const pureTrashSubject = String(body.pureTrashSubject ?? "");
          const uiEmptyTrashOk = body.uiEmptyTrashOk === true;
          const uiEmptyTrashError = body.uiEmptyTrashError ? String(body.uiEmptyTrashError) : undefined;
          if (accountId && originalSubject && trashedReplySubject && pureTrashSubject) {
            servers.emptyTrashPreserveExpectations.push({
              accountId,
              providerKind,
              email,
              originalSubject,
              trashedReplySubject,
              pureTrashSubject,
              uiEmptyTrashOk,
              uiEmptyTrashError,
            });
          }
        } else if (url === "/fault/ui-actionbar-permanent-delete") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const originalSubject = String(body.originalSubject ?? "");
          const trashedReplySubject = String(body.trashedReplySubject ?? "");
          const pureTrashSubject = String(body.pureTrashSubject ?? "");
          const result = servers.syncHook.uiActionBarPermanentDelete
            ? await servers.syncHook.uiActionBarPermanentDelete({
                accountId,
                email,
                originalSubject,
                trashedReplySubject,
                pureTrashSubject,
              })
            : { ok: false, error: "uiActionBarPermanentDelete hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-actionbar-permanent-delete-preserve") {
          const accountId = String(body.accountId ?? "");
          const providerKind = String(body.providerKind ?? "");
          const email = String(body.email ?? "");
          const originalSubject = String(body.originalSubject ?? "");
          const trashedReplySubject = String(body.trashedReplySubject ?? "");
          const pureTrashSubject = String(body.pureTrashSubject ?? "");
          const uiDeleteOk = body.uiDeleteOk === true;
          const uiDeleteError = body.uiDeleteError ? String(body.uiDeleteError) : undefined;
          if (accountId && originalSubject && trashedReplySubject && pureTrashSubject) {
            servers.actionBarPermDeletePreserveExpectations.push({
              accountId,
              providerKind,
              email,
              originalSubject,
              trashedReplySubject,
              pureTrashSubject,
              uiDeleteOk,
              uiDeleteError,
            });
          }
        } else if (url === "/fault/ui-inspect-cid-email") {
          const mode = body.mode === "injection" ? "injection" : "valid-cid";
          const accountId = String(body.accountId ?? "");
          const providerKind = String(body.providerKind ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const result = servers.syncHook.uiInspectInlineCidEmail
            ? await servers.syncHook.uiInspectInlineCidEmail({ mode, accountId, providerKind, email, subject })
            : { ok: false, error: "uiInspectInlineCidEmail hook unavailable" };
          if (result.ok && result.observation) {
            servers.inlineCidObservations.push(result.observation);
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/ui-forward-send") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const to = String(body.to ?? "");
          const forwardNoteToken = String(body.forwardNoteToken ?? "");
          const result = servers.syncHook.uiForwardWithAttachment
            ? await servers.syncHook.uiForwardWithAttachment({ accountId, email, subject, to, forwardNoteToken })
            : { ok: false, error: "uiForwardWithAttachment hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-forward-attachment") {
          const accountId = String(body.accountId ?? "");
          const subject = String(body.subject ?? "");
          const filename = String(body.filename ?? "");
          const expectedPayload = String(body.expectedPayload ?? "");
          const forwardNoteToken = String(body.forwardNoteToken ?? "");
          if (accountId && subject && filename && expectedPayload && forwardNoteToken) {
            const list = servers.uiForwardAttachmentExpectations.get(accountId) ?? [];
            list.push({ subject, filename, expectedPayload, forwardNoteToken });
            servers.uiForwardAttachmentExpectations.set(accountId, list);
          }
        } else if (url === "/fault/ui-snooze-thread") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const result = servers.syncHook.uiSnoozeThread
            ? await servers.syncHook.uiSnoozeThread({ accountId, email, subject })
            : { ok: false, error: "uiSnoozeThread hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-snooze") {
          const accountId = String(body.accountId ?? "");
          const subject = String(body.subject ?? "");
          if (accountId && subject) {
            const list = servers.uiSnoozeExpectations.get(accountId) ?? [];
            list.push({ subject });
            servers.uiSnoozeExpectations.set(accountId, list);
          }
        } else if (url === "/fault/ui-schedule-send") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const to = String(body.to ?? "");
          const subject = String(body.subject ?? "");
          const bodyText = String(body.bodyText ?? "");
          const result = servers.syncHook.uiScheduleSend
            ? await servers.syncHook.uiScheduleSend({ accountId, email, to, subject, bodyText })
            : { ok: false, error: "uiScheduleSend hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-scheduled-send") {
          const accountId = String(body.accountId ?? "");
          const subject = String(body.subject ?? "");
          const bodyToken = String(body.bodyToken ?? "");
          const scheduledId = String(body.scheduledId ?? "");
          if (accountId && subject && scheduledId) {
            const list = servers.uiScheduledSendExpectations.get(accountId) ?? [];
            list.push({ subject, bodyToken, scheduledId });
            servers.uiScheduledSendExpectations.set(accountId, list);
          }
        } else if (url === "/fault/make-scheduled-emails-due") {
          const scheduledIds = Array.isArray(body.scheduledIds)
            ? body.scheduledIds.map((x: unknown) => String(x))
            : [];
          const result = servers.syncHook.makeScheduledEmailsDueAndWait
            ? await servers.syncHook.makeScheduledEmailsDueAndWait(scheduledIds)
            : { ok: false, statuses: {}, error: "makeScheduledEmailsDueAndWait hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/ui-resume-draft") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const originalSubject = String(body.originalSubject ?? "");
          const action = body.action === "discard" ? "discard" : "edit-save";
          const editedSubject = typeof body.editedSubject === "string" ? body.editedSubject : undefined;
          const result = servers.syncHook.uiResumeDraftAndAct
            ? await servers.syncHook.uiResumeDraftAndAct({
                accountId,
                email,
                originalSubject,
                action,
                editedSubject,
              })
            : { ok: false, error: "uiResumeDraftAndAct hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-draft-resume") {
          const accountId = String(body.accountId ?? "");
          const scenario = body.scenario === "discard" ? "discard" : "edit-save";
          const originalSubject = String(body.originalSubject ?? "");
          const editedSubject = typeof body.editedSubject === "string" ? body.editedSubject : undefined;
          if (accountId && originalSubject) {
            const list = servers.uiDraftResumeExpectations.get(accountId) ?? [];
            list.push({ scenario, originalSubject, editedSubject });
            servers.uiDraftResumeExpectations.set(accountId, list);
          }
        } else if (url === "/fault/ui-spam-action") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const sourceView = body.sourceView === "Spam" ? "Spam" : "Inbox";
          const via = body.via === "command-palette" ? "command-palette" : "actionbar";
          const action = body.action === "not-spam" ? "not-spam" : "report-spam";
          const result = servers.syncHook.uiSpamAction
            ? await servers.syncHook.uiSpamAction({
                accountId,
                email,
                subject,
                sourceView,
                via,
                action,
              })
            : { ok: false, error: "uiSpamAction hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-spam-action") {
          const accountId = String(body.accountId ?? "");
          const via = body.via === "command-palette" ? "command-palette" : "actionbar";
          const action = body.action === "not-spam" ? "not-spam" : "report-spam";
          const subject = String(body.subject ?? "");
          const expectedFolder = body.expectedFolder === "INBOX" ? "INBOX" : "SPAM";
          const immediateSqliteLabels = Array.isArray(body.immediateSqliteLabels)
            ? body.immediateSqliteLabels.map((x: unknown) => String(x))
            : undefined;
          if (accountId && subject) {
            const list = servers.uiSpamExpectations.get(accountId) ?? [];
            list.push({ via, action, subject, expectedFolder, immediateSqliteLabels });
            servers.uiSpamExpectations.set(accountId, list);
          }
        } else if (url === "/fault/ui-quick-step") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const quickStepId = String(body.quickStepId ?? "");
          const quickStepName = String(body.quickStepName ?? "");
          const actions = Array.isArray(body.actions)
            ? (body.actions as Array<{ type: string; params?: Record<string, unknown> }>)
            : [];
          const result = servers.syncHook.uiRunQuickStep
            ? await servers.syncHook.uiRunQuickStep({
                accountId,
                email,
                subject,
                quickStepId,
                quickStepName,
                actions,
              })
            : { ok: false, error: "uiRunQuickStep hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-quick-step") {
          const accountId = String(body.accountId ?? "");
          const quickStepName = String(body.quickStepName ?? "");
          const subject = String(body.subject ?? "");
          const snoozeDurationMs = Number(body.snoozeDurationMs ?? 0);
          const executedAtSec = Number(body.executedAtSec ?? Math.floor(Date.now() / 1000));
          const immediateIsSnoozed =
            body.immediateIsSnoozed === null || body.immediateIsSnoozed === undefined
              ? null
              : Number(body.immediateIsSnoozed);
          const immediateSnoozeUntil =
            body.immediateSnoozeUntil === null || body.immediateSnoozeUntil === undefined
              ? null
              : Number(body.immediateSnoozeUntil);
          const immediateIsStarred =
            body.immediateIsStarred === null || body.immediateIsStarred === undefined
              ? null
              : Number(body.immediateIsStarred);
          if (accountId && subject) {
            const list = servers.uiQuickStepExpectations.get(accountId) ?? [];
            list.push({
              quickStepName,
              subject,
              snoozeDurationMs,
              executedAtSec,
              immediateIsSnoozed,
              immediateSnoozeUntil,
              immediateIsStarred,
            });
            servers.uiQuickStepExpectations.set(accountId, list);
          }
        } else if (url === "/fault/ui-label-create-assign-rename") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const originalName = String(body.originalName ?? "");
          const renamedName = String(body.renamedName ?? "");
          const result = servers.syncHook.uiLabelCreateAssignRename
            ? await servers.syncHook.uiLabelCreateAssignRename({
                accountId,
                email,
                subject,
                originalName,
                renamedName,
              })
            : { ok: false, error: "uiLabelCreateAssignRename hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/ui-label-delete") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const labelId = String(body.labelId ?? "");
          const originalName = String(body.originalName ?? "");
          const renamedName = String(body.renamedName ?? "");
          const result = servers.syncHook.uiLabelDelete
            ? await servers.syncHook.uiLabelDelete({
                accountId,
                email,
                labelId,
                originalName,
                renamedName,
              })
            : { ok: false, error: "uiLabelDelete hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-label-lifecycle") {
          const accountId = String(body.accountId ?? "");
          const subject = String(body.subject ?? "");
          const originalName = String(body.originalName ?? "");
          const renamedName = String(body.renamedName ?? "");
          const labelId = String(body.labelId ?? "");
          const nameAfterRenameSync =
            body.nameAfterRenameSync === null || body.nameAfterRenameSync === undefined
              ? null
              : String(body.nameAfterRenameSync);
          const immediateThreadHasDeletedLabel = Boolean(body.immediateThreadHasDeletedLabel);
          if (accountId && labelId) {
            const list = servers.uiLabelLifecycleExpectations.get(accountId) ?? [];
            list.push({
              subject,
              originalName,
              renamedName,
              labelId,
              nameAfterRenameSync,
              immediateThreadHasDeletedLabel,
            });
            servers.uiLabelLifecycleExpectations.set(accountId, list);
          }
        } else if (url === "/fault/ui-mute-thread") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const result = servers.syncHook.uiMuteThread
            ? await servers.syncHook.uiMuteThread({ accountId, email, subject })
            : { ok: false, error: "uiMuteThread hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-mute") {
          const accountId = String(body.accountId ?? "");
          const rootSubject = String(body.rootSubject ?? "");
          const replySubject = String(body.replySubject ?? "");
          const threadId = String(body.threadId ?? "");
          const immediateIsMuted =
            body.immediateIsMuted === null || body.immediateIsMuted === undefined
              ? null
              : Number(body.immediateIsMuted);
          const immediateLabels = Array.isArray(body.immediateLabels)
            ? body.immediateLabels.map((x: unknown) => String(x))
            : [];
          if (accountId && threadId) {
            const list = servers.uiMuteExpectations.get(accountId) ?? [];
            list.push({
              rootSubject,
              replySubject,
              threadId,
              immediateIsMuted,
              immediateLabels,
            });
            servers.uiMuteExpectations.set(accountId, list);
          }
        } else if (url === "/fault/ui-calendar-invite-rsvp") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const result = servers.syncHook.uiCalendarInviteRsvp
            ? await servers.syncHook.uiCalendarInviteRsvp({ accountId, email, subject })
            : { ok: false, error: "uiCalendarInviteRsvp hook unavailable", bannerVisible: false, rsvpClicked: false };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/ui-check-ics-banner") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const result = servers.syncHook.uiCheckIcsAttachmentBanner
            ? await servers.syncHook.uiCheckIcsAttachmentBanner({ accountId, email, subject })
            : { ok: false, error: "uiCheckIcsAttachmentBanner hook unavailable", bannerVisible: false, attachmentCount: 0 };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-calendar-invite") {
          const accountId = String(body.accountId ?? "");
          if (accountId) {
            const list = servers.uiCalendarInviteExpectations.get(accountId) ?? [];
            list.push({
              inlineSubject: String(body.inlineSubject ?? ""),
              inlineMessageId: String(body.inlineMessageId ?? ""),
              inlineUid: String(body.inlineUid ?? ""),
              organizerEmail: String(body.organizerEmail ?? ""),
              injectedHtmlMarker: String(body.injectedHtmlMarker ?? ""),
              inlineBannerVisible: Boolean(body.inlineBannerVisible),
              inlineRsvpClicked: Boolean(body.inlineRsvpClicked),
              inlineUiStatusText: body.inlineUiStatusText ? String(body.inlineUiStatusText) : undefined,
              icsAttSubject: String(body.icsAttSubject ?? ""),
              icsAttBannerVisible: Boolean(body.icsAttBannerVisible),
              icsAttRowCount: Number(body.icsAttRowCount ?? 0),
            });
            servers.uiCalendarInviteExpectations.set(accountId, list);
          }
        } else if (url === "/fault/ui-reply-all-quoted-comma") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const replyBodyToken = String(body.replyBodyToken ?? "");
          const result = servers.syncHook.uiReplyAllQuotedComma
            ? await servers.syncHook.uiReplyAllQuotedComma({ accountId, email, subject, replyBodyToken })
            : {
                ok: false,
                error: "uiReplyAllQuotedComma hook unavailable",
                storedToAddresses: null,
                storedCcAddresses: null,
                storedReplyTo: null,
                composerChips: [],
                bogusComposerChips: [],
              };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-reply-all") {
          const accountId = String(body.accountId ?? "");
          if (accountId) {
            const list = servers.uiReplyAllExpectations.get(accountId) ?? [];
            list.push({
              subject: String(body.subject ?? ""),
              replyBodyToken: String(body.replyBodyToken ?? ""),
              selfEmail: String(body.selfEmail ?? ""),
              expectedEmails: Array.isArray(body.expectedEmails) ? body.expectedEmails.map(String) : [],
              storedToAddresses: body.storedToAddresses == null ? null : String(body.storedToAddresses),
              storedCcAddresses: body.storedCcAddresses == null ? null : String(body.storedCcAddresses),
              storedReplyTo: body.storedReplyTo == null ? null : String(body.storedReplyTo),
              composerChips: Array.isArray(body.composerChips) ? body.composerChips.map(String) : [],
              bogusComposerChips: Array.isArray(body.bogusComposerChips) ? body.bogusComposerChips.map(String) : [],
            });
            servers.uiReplyAllExpectations.set(accountId, list);
          }
        } else if (url === "/fault/ui-pin-thread") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const result = servers.syncHook.uiPinThread
            ? await servers.syncHook.uiPinThread({ accountId, email, subject })
            : { ok: false, error: "uiPinThread hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-pin-reparent") {
          const accountId = String(body.accountId ?? "");
          const mode = String(body.mode ?? "") as "pin" | "mute" | "snooze";
          const leafSubject = String(body.leafSubject ?? "");
          const initialThreadId = String(body.initialThreadId ?? "");
          const expectReparent = Boolean(body.expectReparent);
          const immediateState =
            body.immediateState === null || body.immediateState === undefined
              ? null
              : Number(body.immediateState);
          if (accountId && (mode === "pin" || mode === "mute" || mode === "snooze") && leafSubject && initialThreadId) {
            const list = servers.uiPinReparentExpectations.get(accountId) ?? [];
            list.push({ mode, leafSubject, initialThreadId, expectReparent, immediateState });
            servers.uiPinReparentExpectations.set(accountId, list);
          }
        } else if (url === "/fault/ui-view-raw-source") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const result = servers.syncHook.uiViewRawMessageSource
            ? await servers.syncHook.uiViewRawMessageSource({ accountId, email, subject })
            : { ok: false, error: "uiViewRawMessageSource hook unavailable" };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-view-source") {
          const accountId = String(body.accountId ?? "");
          const subject = String(body.subject ?? "");
          const messageIdHeader = String(body.messageIdHeader ?? "");
          const utf8Sentinel = String(body.utf8Sentinel ?? "");
          const mojibakeMarker = String(body.mojibakeMarker ?? "");
          const ok = Boolean(body.ok);
          const error = body.error == null ? null : String(body.error);
          const modalError = body.modalError == null ? null : String(body.modalError);
          const rawText = body.rawText == null ? null : String(body.rawText);
          if (accountId && subject) {
            const list = servers.uiViewSourceExpectations.get(accountId) ?? [];
            list.push({ subject, messageIdHeader, utf8Sentinel, mojibakeMarker, ok, error, modalError, rawText });
            servers.uiViewSourceExpectations.set(accountId, list);
          }
        } else if (url === "/fault/ui-action-and-undo") {
          const accountId = String(body.accountId ?? "");
          const email = String(body.email ?? "");
          const subject = String(body.subject ?? "");
          const action = body.action === "trash" ? "trash" : "archive";
          const result = servers.syncHook.uiActionAndUndo
            ? await servers.syncHook.uiActionAndUndo({ accountId, email, subject, action })
            : { ok: false, error: "uiActionAndUndo hook unavailable", toastSeen: false, undoClicked: false };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } else if (url === "/fault/record-ui-undo-action") {
          const accountId = String(body.accountId ?? "");
          const action = body.action === "trash" ? "trash" : "archive";
          const subject = String(body.subject ?? "");
          const ok = Boolean(body.ok);
          const error = body.error == null ? null : String(body.error);
          const toastSeen = Boolean(body.toastSeen);
          const undoClicked = Boolean(body.undoClicked);
          if (accountId && subject) {
            const list = servers.uiUndoActionExpectations.get(accountId) ?? [];
            list.push({ action, subject, ok, error, toastSeen, undoClicked });
            servers.uiUndoActionExpectations.set(accountId, list);
          }
        } else {
          res.writeHead(404);
          res.end("Unknown fault endpoint");
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      }
    });
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address() as AddressInfo;
  return { server: srv, url: `http://127.0.0.1:${addr.port}` };
}

async function main(): Promise<void> {
  const cli = parseCli();
  const mailboxes: MailboxSpec[] = [
    { accountId: "gmail-1", providerKind: "gmail", dbProvider: "gmail_api", email: "alice@gmail.test", displayName: "Alice Gmail", secret: "tok-gmail-1", seededMessages: 0 },
    { accountId: "gmail-2", providerKind: "gmail", dbProvider: "gmail_api", email: "bob@gmail.test", displayName: "Bob Gmail", secret: "tok-gmail-2", seededMessages: 0 },
    { accountId: "imap-1", providerKind: "imap", dbProvider: "imap", email: "alice@imap.test", displayName: "Alice IMAP", secret: "pass-imap-1", seededMessages: 0 },
    { accountId: "imap-2", providerKind: "imap", dbProvider: "imap", email: "bob@imap.test", displayName: "Bob IMAP", secret: "pass-imap-2", seededMessages: 0 },
    { accountId: "proton-1", providerKind: "proton", dbProvider: "imap", email: "alice@proton.test", displayName: "Alice Proton", secret: "pass-proton-1", seededMessages: 0 },
    { accountId: "proton-2", providerKind: "proton", dbProvider: "imap", email: "bob@proton.test", displayName: "Bob Proton", secret: "pass-proton-2", seededMessages: 0 },
    { accountId: "ews-1", providerKind: "ews", dbProvider: "ews", email: "alice@exchange.test", displayName: "Alice EWS", secret: "tok-ews-1", seededMessages: 0 },
    { accountId: "ews-2", providerKind: "ews", dbProvider: "ews", email: "bob@exchange.test", displayName: "Bob EWS", secret: "tok-ews-2", seededMessages: 0 },
    { accountId: "graph-1", providerKind: "msgraph", dbProvider: "msgraph", email: "alice@contoso.test", displayName: "Alice Graph", secret: "tok-graph-1", seededMessages: 0 },
    { accountId: "graph-2", providerKind: "msgraph", dbProvider: "msgraph", email: "bob@contoso.test", displayName: "Bob Graph", secret: "tok-graph-2", seededMessages: 0 },
  ];

  // --- Step 1: Spin up all 5 fake servers + 2 fake SMTP servers + Admin Fault API ---
  console.log("[1/5] Starting 5 fake mail servers (Gmail, IMAP, Proton, EWS, Graph) + 2 fake SMTP servers...");
  const gmail = new FakeGmailServer({
    email: "alice@gmail.test",
    displayName: "Alice Gmail",
    validTokens: ["tok-gmail-1", "tok-gmail-2"],
    mailboxes: [
      { email: "alice@gmail.test", displayName: "Alice Gmail", token: "tok-gmail-1" },
      { email: "bob@gmail.test", displayName: "Bob Gmail", token: "tok-gmail-2" },
    ],
  });
  const imap = new FakeImapServer({
    profile: "standard",
    users: {
      "alice@imap.test": { password: "pass-imap-1" },
      "bob@imap.test": { password: "pass-imap-2" },
    },
  });
  const imapSmtp = new FakeSmtpServer({
    users: { "alice@imap.test": "pass-imap-1", "bob@imap.test": "pass-imap-2" },
    onMessage: (msg) => {
      for (const rcpt of msg.rcptTo) {
        if (rcpt === "alice@imap.test" || rcpt === "bob@imap.test") {
          imap.appendRawTo(rcpt, "INBOX", msg.raw);
        }
      }
    },
  });
  const proton = new FakeImapServer({
    profile: "proton",
    users: {
      "alice@proton.test": { password: "pass-proton-1" },
      "bob@proton.test": { password: "pass-proton-2" },
    },
  });
  const protonSmtp = new FakeSmtpServer({
    users: { "alice@proton.test": "pass-proton-1", "bob@proton.test": "pass-proton-2" },
    onMessage: (msg) => {
      for (const rcpt of msg.rcptTo) {
        if (rcpt === "alice@proton.test" || rcpt === "bob@proton.test") {
          proton.appendRawTo(rcpt, "INBOX", msg.raw);
        }
      }
    },
  });
  const ews = new FakeEwsServer({
    email: "alice@exchange.test",
    displayName: "Alice EWS",
    validTokens: ["tok-ews-1", "tok-ews-2"],
    mailboxes: [
      { email: "alice@exchange.test", displayName: "Alice EWS", token: "tok-ews-1" },
      { email: "bob@exchange.test", displayName: "Bob EWS", token: "tok-ews-2" },
    ],
  });
  const graph = new FakeGraphServer({
    email: "alice@contoso.test",
    displayName: "Alice Graph",
    odataBaseUrl: "https://graph.microsoft.com/v1.0",
    validTokens: ["tok-graph-1", "tok-graph-2"],
    mailboxes: [
      { email: "alice@contoso.test", displayName: "Alice Graph", token: "tok-graph-1" },
      { email: "bob@contoso.test", displayName: "Bob Graph", token: "tok-graph-2" },
    ],
  });

  const deletedSubjects = new Map<string, string[]>();
  const flagExpectations = new Map<string, Array<{ subject: string; isRead: boolean; isStarred: boolean }>>();
  const deletedFolders = new Map<string, Array<{ folderName: string; labelId?: string; deletedMessageSubject?: string }>>();
  const movedMessages = new Map<
    string,
    Array<{ subject: string; siblingSubject?: string; forbiddenLabelId: string; expectedLabelId?: string }>
  >();
  const renamedFolders = new Map<
    string,
    Array<{
      oldFolderName: string;
      newFolderName: string;
      rootSubject: string;
      replySubject: string;
      requiredLabelId: string;
    }>
  >();
  const categoryExpectations = new Map<
    string,
    Array<{
      subject: string;
      replySubject?: string;
      mustHaveLabels: string[];
      mustNotHaveLabels: string[];
    }>
  >();
  const partialExpungeExpectations = new Map<
    string,
    Array<{
      survivingSubject: string;
      deletedSubject: string;
      forbiddenSnippetToken: string;
      expectedIsRead: boolean;
      expectedIsStarred: boolean;
      expectedHasAttachments: boolean;
    }>
  >();
  const attachmentPreservationExpectations = new Map<
    string,
    Array<{
      rootSubject: string;
      replySubject: string;
      expectedAttachmentFilename: string;
      rootToken: string;
      replyToken: string;
    }>
  >();
  const crossFolderDeltaExpectations = new Map<
    string,
    Array<{
      rootSubject: string;
      replySubject: string;
      expectedAttachmentFilename: string;
      rootToken: string;
      replyToken: string;
    }>
  >();
  const spamTrashExpectations = new Map<
    string,
    Array<{
      subject: string;
      senderEmail: string;
      expectedFolderLabel: "INBOX" | "SPAM" | "TRASH";
      forbiddenFolderLabels: string[];
      expectedIsRead: boolean;
      expectInRecipientIndex: boolean;
    }>
  >();
  const multiFlagExpectations = new Map<
    string,
    Array<{
      scenario: string;
      rootSubject: string;
      replySubject: string;
      expectedRootRead: boolean;
      expectedRootStarred: boolean;
      expectedReplyRead: boolean;
      expectedReplyStarred: boolean;
      expectedThreadRead: boolean;
      expectedThreadStarred: boolean;
    }>
  >();
  const draftLifecycleExpectations = new Map<
    string,
    Array<{
      scenario: "edit" | "send" | "discard";
      oldSubject: string;
      expectedSubject?: string;
      oldBodyToken: string;
      expectedBodyToken?: string;
      expectPresent: boolean;
      expectedFolderLabel?: "DRAFT" | "SENT";
      forbiddenFolderLabels?: string[];
      expectHasAttachments?: boolean;
      removedAttachmentFilename?: string;
    }>
  >();
  const crossDeltaThreadExpectations = new Map<
    string,
    Array<{
      scenario: "shallow-reply" | "late-bridge" | "late-root";
      subjects: string[];
      newestSubject: string;
      expectedNewestSnippetToken: string;
      expectedMessageCount: number;
    }>
  >();
  const partialFolderDeleteExpectations = new Map<
    string,
    Array<{
      deletedFolderName: string;
      deletedLabelId?: string;
      survivingSubject: string;
      deletedSubject: string;
      survivingSnippetToken: string;
      deletedSnippetToken: string;
      expectDeletedMessagePruned: boolean;
    }>
  >();
  const rendererProbeExpectations: Array<{ accountId: string; subject: string; marker: string }> = [];
  const searchProbeExpectations: Array<{
    accountId: string;
    subject: string;
    queries: Array<{ label: string; query: string; expectMatch: boolean }>;
  }> = [];
  const sidecarSpoofExpectations = new Map<
    string,
    Array<{
      subject: string;
      kind: "settings" | "metadata-ledger" | "personal-metadata";
      spoofedFilterId: string;
      spoofedLabelId: string;
      spoofedCategory: string;
    }>
  >();
  const nestedSpecialFolderExpectations = new Map<
    string,
    Array<{
      folderPath: string;
      messageSubject: string;
      collidingSystemLabelId: string;
      expectedSystemFolderPath?: string;
    }>
  >();
  const multiFolderCopyExpectations = new Map<
    string,
    Array<{
      scenario: "single-copy" | "thread-root-copy";
      folderPath: string;
      rootSubject: string;
      rootMessageId: string;
      replySubject?: string;
      expectedMessageCount: number;
    }>
  >();
  const multiFolderCopyLifecycleExpectations = new Map<
    string,
    Array<{
      scenario: "original-expunged-copy-survives" | "copy-expunged-original-survives";
      folderPath: string;
      subject: string;
      messageId: string;
      expectInInbox: boolean;
      expectInFolder: boolean;
    }>
  >();
  const multiFolderFolderLifecycleExpectations = new Map<
    string,
    Array<{
      scenario:
        | "folder-delete-primary-copy-survives"
        | "folder-delete-secondary-copy-orphans"
        | "uidvalidity-reset-primary-expunged-copy-survives";
      folderPath: string;
      subject: string;
      messageId: string;
      expectFolderDeleted: boolean;
    }>
  >();
  const historicalCursorResetExpectations = new Map<
    string,
    Array<{
      historicalSubject: string;
      controlDeletedSubject: string;
      ingestedBeforeReset: boolean;
      historicalAgeDays: number;
    }>
  >();
  const lateRootReparentLabelExpectations = new Map<
    string,
    Array<{
      scenario: "primary-custom-folder-reparent" | "secondary-copy-label-reparent";
      rootSubject: string;
      childSubject: string;
      customFolderPath: string;
      expectedLabels: string[];
    }>
  >();
  const clientFilterExpectations = new Map<
    string,
    Array<{
      filterId: string;
      matchSubject: string;
      controlSubject: string;
      expectMarkRead: boolean;
      expectStar: boolean;
    }>
  >();
  const clientFilterRoutingExpectations = new Map<
    string,
    Array<{
      scenario: "trash" | "apply-label-and-archive";
      filterId: string;
      subject: string;
      expectedLabelId: string;
      forbiddenLabelIds: string[];
    }>
  >();
  const nonInboxTrashExpectations = new Map<
    string,
    Array<{
      subject: string;
      sourceFolder: string;
    }>
  >();
  const permanentDeleteExpectations = new Map<
    string,
    Array<{
      subject: string;
    }>
  >();
  const uiSendExpectations = new Map<
    string,
    Array<{
      subject: string;
      bodyToken: string;
    }>
  >();
  const uiMoveToFolderExpectations = new Map<
    string,
    Array<{
      scenario: "trash-to-inbox" | "nested-folder-move";
      subject: string;
      expectedLabelId: string;
      forbiddenLabelIds: string[];
    }>
  >();
  const uiDraftDeleteExpectations = new Map<
    string,
    Array<{
      subject: string;
    }>
  >();
  const uiUnsubscribeExpectations = new Map<
    string,
    Array<{
      scenario: "ssrf-http-oneclick" | "mailto-only";
      subject: string;
      fromAddress: string;
      expectedUnsubSubject?: string;
      missingListUnsubscribeHeader?: boolean;
    }>
  >();
  const uiReplyHeaderInjectionExpectations = new Map<
    string,
    Array<{
      subjectPrefix: string;
      replyToken: string;
      exfilEmail: string;
    }>
  >();
  const uiForwardAttachmentExpectations = new Map<
    string,
    Array<{
      subject: string;
      filename: string;
      expectedPayload: string;
      forwardNoteToken: string;
    }>
  >();
  const uiSnoozeExpectations = new Map<string, Array<{ subject: string }>>();
  const uiScheduledSendExpectations = new Map<
    string,
    Array<{ subject: string; bodyToken: string; scheduledId: string }>
  >();
  const uiDraftResumeExpectations = new Map<
    string,
    Array<{ scenario: "edit-save" | "discard"; originalSubject: string; editedSubject?: string }>
  >();
  const uiSpamExpectations = new Map<
    string,
    Array<{
      via: "actionbar" | "command-palette";
      action: "report-spam" | "not-spam";
      subject: string;
      expectedFolder: "SPAM" | "INBOX";
      immediateSqliteLabels?: string[];
    }>
  >();
  const uiQuickStepExpectations = new Map<
    string,
    Array<{
      quickStepName: string;
      subject: string;
      snoozeDurationMs: number;
      executedAtSec: number;
      immediateIsSnoozed?: number | null;
      immediateSnoozeUntil?: number | null;
      immediateIsStarred?: number | null;
    }>
  >();
  const uiLabelLifecycleExpectations = new Map<
    string,
    Array<{
      subject: string;
      originalName: string;
      renamedName: string;
      labelId: string;
      nameAfterRenameSync: string | null;
      immediateThreadHasDeletedLabel: boolean;
    }>
  >();
  const uiMuteExpectations = new Map<
    string,
    Array<{
      rootSubject: string;
      replySubject: string;
      threadId: string;
      immediateIsMuted: number | null;
      immediateLabels: string[];
    }>
  >();
  const uiCalendarInviteExpectations = new Map<
    string,
    Array<{
      inlineSubject: string;
      inlineMessageId: string;
      inlineUid: string;
      organizerEmail: string;
      injectedHtmlMarker: string;
      inlineBannerVisible: boolean;
      inlineRsvpClicked: boolean;
      inlineUiStatusText?: string;
      icsAttSubject: string;
      icsAttBannerVisible: boolean;
      icsAttRowCount: number;
    }>
  >();
  const uiReplyAllExpectations = new Map<
    string,
    Array<{
      subject: string;
      replyBodyToken: string;
      selfEmail: string;
      expectedEmails: string[];
      storedToAddresses: string | null;
      storedCcAddresses: string | null;
      storedReplyTo: string | null;
      composerChips: string[];
      bogusComposerChips: string[];
    }>
  >();
  const uiPinReparentExpectations = new Map<
    string,
    Array<{
      mode: "pin" | "mute" | "snooze";
      leafSubject: string;
      initialThreadId: string;
      expectReparent: boolean;
      immediateState: number | null;
    }>
  >();
  const uiViewSourceExpectations = new Map<
    string,
    Array<{
      subject: string;
      messageIdHeader: string;
      utf8Sentinel: string;
      mojibakeMarker: string;
      ok: boolean;
      error?: string | null;
      modalError?: string | null;
      rawText?: string | null;
    }>
  >();
  const uiUndoActionExpectations = new Map<
    string,
    Array<{
      action: "archive" | "trash";
      subject: string;
      ok: boolean;
      error?: string | null;
      toastSeen: boolean;
      undoClicked: boolean;
    }>
  >();
  const beaconHits: Array<{ path: string; method: string; timestamp: string }> = [];
  const quoteBeaconHits: Array<{ path: string; method: string; timestamp: string }> = [];
  const ssrfUnsubscribeHits: Array<{ path: string; method: string; body: string; timestamp: string }> = [];
  const syncHook: {
    triggerSync?: () => Promise<void>;
    insertFilterRule?: (params: {
      id: string;
      accountId: string;
      name: string;
      criteria: Record<string, unknown>;
      actions: Record<string, unknown>;
    }) => Promise<boolean>;
    uiTrashThread?: (params: {
      accountId: string;
      email: string;
      subject: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    uiPermanentDeleteFromTrash?: (params: {
      accountId: string;
      email: string;
      subject: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    uiComposeAndSend?: (params: {
      accountId: string;
      email: string;
      to: string;
      subject: string;
      bodyText: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    uiMoveToFolder?: (params: {
      accountId: string;
      email: string;
      subject: string;
      sourceView: "Trash" | "Inbox" | "All Mail";
      destinationQuery: string;
      requiredLabelId?: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    uiDeleteDraftFromDraftsView?: (params: {
      accountId: string;
      email: string;
      subject: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    uiEmptyTrash?: (params: {
      accountId: string;
      email: string;
      trashedReplySubject: string;
      pureTrashSubject: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    uiActionBarPermanentDelete?: (params: {
      accountId: string;
      email: string;
      originalSubject: string;
      trashedReplySubject: string;
      pureTrashSubject: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    uiResumeDraftAndAct?: (params: {
      accountId: string;
      email: string;
      originalSubject: string;
      action: "edit-save" | "discard";
      editedSubject?: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    uiSpamAction?: (params: {
      accountId: string;
      email: string;
      subject: string;
      sourceView: "Inbox" | "Spam";
      via: "actionbar" | "command-palette";
      action: "report-spam" | "not-spam";
    }) => Promise<{ ok: boolean; error?: string; immediateSqliteLabels?: string[] }>;
    uiRunQuickStep?: (params: {
      accountId: string;
      email: string;
      subject: string;
      quickStepId: string;
      quickStepName: string;
      actions: Array<{ type: string; params?: Record<string, unknown> }>;
    }) => Promise<{
      ok: boolean;
      error?: string;
      executedAtSec?: number;
      immediateIsSnoozed?: number | null;
      immediateSnoozeUntil?: number | null;
      immediateIsStarred?: number | null;
    }>;
    uiLabelCreateAssignRename?: (params: {
      accountId: string;
      email: string;
      subject: string;
      originalName: string;
      renamedName: string;
    }) => Promise<{ ok: boolean; error?: string; labelId?: string; threadId?: string }>;
    uiLabelDelete?: (params: {
      accountId: string;
      email: string;
      labelId: string;
      originalName: string;
      renamedName: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      nameAfterRenameSync?: string | null;
      immediateThreadHasDeletedLabel?: boolean;
    }>;
    uiMuteThread?: (params: {
      accountId: string;
      email: string;
      subject: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      threadId?: string;
      immediateIsMuted?: number | null;
      immediateLabels?: string[];
    }>;
    uiCalendarInviteRsvp?: (params: {
      accountId: string;
      email: string;
      subject: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      threadId?: string;
      bannerVisible: boolean;
      rsvpClicked: boolean;
      statusText?: string;
    }>;
    uiCheckIcsAttachmentBanner?: (params: {
      accountId: string;
      email: string;
      subject: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      threadId?: string;
      bannerVisible: boolean;
      attachmentCount: number;
    }>;
    uiReplyAllQuotedComma?: (params: {
      accountId: string;
      email: string;
      subject: string;
      replyBodyToken: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      threadId?: string;
      storedToAddresses: string | null;
      storedCcAddresses: string | null;
      storedReplyTo: string | null;
      composerChips: string[];
      bogusComposerChips: string[];
    }>;
    uiPinThread?: (params: {
      accountId: string;
      email: string;
      subject: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      threadId?: string;
      immediateIsPinned?: number | null;
    }>;
    uiViewRawMessageSource?: (params: {
      accountId: string;
      email: string;
      subject: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      modalError?: string | null;
      rawText?: string | null;
    }>;
    uiActionAndUndo?: (params: {
      accountId: string;
      email: string;
      subject: string;
      action: "archive" | "trash";
    }) => Promise<{
      ok: boolean;
      error?: string;
      toastSeen: boolean;
      undoClicked: boolean;
    }>;
    uiClickUnsubscribe?: (params: {
      accountId: string;
      email: string;
      subject: string;
    }) => Promise<{ ok: boolean; missingListUnsubscribeHeader?: boolean; error?: string }>;
    uiReplyToMessage?: (params: {
      accountId: string;
      email: string;
      subjectPrefix: string;
      replyBodyText: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    uiForwardAndExpandQuote?: (params: {
      accountId: string;
      email: string;
      subject: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    uiForwardWithAttachment?: (params: {
      accountId: string;
      email: string;
      subject: string;
      to: string;
      forwardNoteToken: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    uiSnoozeThread?: (params: {
      accountId: string;
      email: string;
      subject: string;
    }) => Promise<{ ok: boolean; threadId?: string; error?: string }>;
    uiScheduleSend?: (params: {
      accountId: string;
      email: string;
      to: string;
      subject: string;
      bodyText: string;
    }) => Promise<{ ok: boolean; scheduledId?: string; error?: string }>;
    makeScheduledEmailsDueAndWait?: (
      scheduledIds: string[],
    ) => Promise<{ ok: boolean; statuses: Record<string, string>; error?: string }>;
    uiInspectInlineCidEmail?: (params: {
      mode: "injection" | "valid-cid";
      accountId: string;
      providerKind: string;
      email: string;
      subject: string;
    }) => Promise<{ ok: boolean; observation?: InlineCidObservation; error?: string }>;
    uiContextMenuReplyAndInspect?: (params: {
      accountId: string;
      providerKind: string;
      email: string;
      subject: string;
      menuAction: "Reply" | "Reply All";
    }) => Promise<{ ok: boolean; observation?: ContextMenuReplyObservation; error?: string }>;
    uiPrintThreadAndInspect?: (params: {
      accountId: string;
      providerKind: string;
      email: string;
      subject: string;
    }) => Promise<{ ok: boolean; observation?: PrintSecurityObservation; error?: string }>;
    uiReplyExpandQuoteAndInspect?: (params: {
      accountId: string;
      providerKind: string;
      email: string;
      subject: string;
    }) => Promise<{ ok: boolean; observation?: QuotedCssEntityObservation; error?: string }>;
    uiReplyExpandQuoteWhitespaceProbe?: (params: {
      accountId: string;
      providerKind: string;
      email: string;
      subject: string;
    }) => Promise<{ ok: boolean; observation?: QuotedWhitespaceBeaconObservation; error?: string }>;
    uiReplyExpandQuoteCssParenEscProbe?: (params: {
      accountId: string;
      providerKind: string;
      email: string;
      subject: string;
    }) => Promise<{ ok: boolean; observation?: QuotedCssParenEscBeaconObservation; error?: string }>;
    uiAttrGtBeaconProbe?: (params: {
      accountId: string;
      providerKind: string;
      email: string;
      subject: string;
    }) => Promise<{ ok: boolean; observation?: AttrGtBeaconObservation; error?: string }>;
    uiFilterPreviewAndRetroactiveApplyTest?: (params: {
      accountId: string;
      providerKind: string;
      email: string;
      token: string;
      newFolderName: string;
      inboxSubject: string;
      trashSubject: string;
      spamSubject: string;
    }) => Promise<{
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
    }>;
    uiMoveToFolderCreateLabel?: (params: {
      accountId: string;
      email: string;
      subject: string;
      labelName: string;
    }) => Promise<{
      ok: boolean;
      threadId: string | null;
      threadLabelsAfter: string[];
      definedLabelIds: string[];
      ghostLabelsInSqlite: string[];
      error?: string;
    }>;
    uiUnifiedMoveToFolderCreateLabel?: (params: {
      activeAccountId: string;
      activeEmail: string;
      targetAccountId: string;
      targetEmail: string;
      subject: string;
      labelName: string;
    }) => Promise<{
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
    }>;
    uiWave85CrossAccountContactExpansionTest?: (params: {
      accountAId: string;
      accountAEmail: string;
      accountBId: string;
      accountBEmail: string;
      domain: string;
      accountAExecEmail: string;
      accountAExecFirstName: string;
      accountAExecLastName: string;
      accountAExecSubject: string;
      accountBPeerEmail: string;
      accountBPeerSubject: string;
      templateId: string;
      templateName: string;
      templateShortcut: string;
      templateBodyHtml: string;
    }) => Promise<{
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
    }>;
    uiWave86ModalShortcutBleedthroughTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      graphAccountId: string;
      graphEmail: string;
      composerVictimSubject: string;
      modalArchiveVictimSubject: string;
      modalTrashVictimSubject: string;
    }) => Promise<{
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
    }>;
    uiWave87AccountListLeakTest?: (params: {
      accountId: string;
      email: string;
      starredTrashSubject: string;
      starredSpamSubject: string;
      snoozedSubject: string;
      sameSecondDupSubject: string;
    }) => Promise<{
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
    }>;
    uiWave88SnoozedActionCorruptionTest?: (params: {
      accountId: string;
      email: string;
      snoozeTrashSubject: string;
      snoozeSpamSubject: string;
      snoozeArchiveSubject: string;
    }) => Promise<{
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
    }>;
    uiWave89NonMailShortcutBleedthroughTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      graphAccountId: string;
      graphEmail: string;
      gmailVictimSubjectA: string;
      gmailVictimSubjectB: string;
      graphVictimSubject: string;
    }) => Promise<{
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
    }>;
    uiWave90CaptureBaselines?: (params: {
      gmailEmail: string;
      ewsEmail: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      gmailInboxBadge: number;
      gmailPromotionsBadge: number;
      gmailPrimaryTabBadge: number;
      ewsFocusedBadge: number;
      ewsOtherBadge: number;
    }>;
    uiWave90CategoryAndBadgeTrashLeakTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      ewsAccountId: string;
      ewsEmail: string;
      gmailPromoPartialTrashSubject: string;
      ewsFocusedPartialTrashSubject: string;
      ewsOtherPartialTrashSubject: string;
      baselineGmailInboxBadge: number;
      baselineGmailPromotionsBadge: number;
      baselineGmailPrimaryTabBadge: number;
      baselineEwsFocusedBadge: number;
      baselineEwsOtherBadge: number;
    }) => Promise<{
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
    }>;
    uiWave91SnoozedMoveToFolderTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      imapAccountId: string;
      imapEmail: string;
      gmailStarredSnoozedSubject: string;
      imapSnoozedSubject: string;
    }) => Promise<{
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
    }>;
    uiWave92DndSidebarCorruptionTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      graphAccountId: string;
      graphEmail: string;
      gmailStarSubject: string;
      gmailSnoozeSubject: string;
      graphTrashSubject: string;
    }) => Promise<{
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
    }>;
    uiWave93BundledInboxCorruptionTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      newsletterTargetSubject: string;
      newsletterReadSubject: string;
      newsletterHeldSubject: string;
      newsletterPartialTrashSubject: string;
      zeroMatchQuery: string;
    }) => Promise<{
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
    }>;
    uiWave94OpenedUnreadZombieAndDraftBadgeTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      gmailUrl: string;
      gmailSecret: string;
      unreadTrashSubject: string;
      unreadArchiveSubject: string;
      sfUnreadSpamSubject: string;
      trashedDraftSubject: string;
    }) => Promise<{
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
    }>;
    uiWave95DraftBadgeLiveDesyncTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      standaloneDraftSubject: string;
      mixedTrashSubject: string;
      mixedSpamSubject: string;
    }) => Promise<{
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
    }>;
    uiWave96StaleReadingPaneToggleTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      unifiedStarSubject: string;
      singleStarSubject: string;
    }) => Promise<{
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
    }>;
    uiWave97TrashSpamArchiveMutualExclusionTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      spamToTrashSubject: string;
      trashToSpamSubject: string;
      trashToArchiveSubject: string;
    }) => Promise<{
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
    }>;
    uiWave98TrashSpamSnoozeCorruptionTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      trashToSnoozeSubject: string;
      spamToSnoozeSubject: string;
      spamSnoozeUndoSubject: string;
    }) => Promise<{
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
    }>;
    uiWave99NonInboxUndoInboxInjectionTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      spamTrashUndoSubject: string;
      trashArchiveUndoSubject: string;
      archivedTrashUndoSubject: string;
    }) => Promise<{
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
    }>;
    uiWave100SnoozeUndoAndSpamMuteTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      archivedSnoozeUndoSubject: string;
      snoozedTrashUndoSubject: string;
      spamMuteSubject: string;
    }) => Promise<{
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
    }>;
    uiWave101ElectronFsIpcPathTraversalTest?: () => Promise<ElectronFsIpcPathTraversalCheck>;
    uiWave102DndSnoozeAndEwsFolderCorruptionTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      ewsAccountId: string;
      ewsEmail: string;
      gmailLabelName: string;
      gmailSnoozeSubject: string;
      ewsTrashToFocusedSubject: string;
      ewsSpamToOtherSubject: string;
    }) => Promise<DndSnoozeAndEwsFolderCorruptionCheck>;
    uiWave103ExchangeArchivedTrashUndoTest?: (params: {
      graphAccountId: string;
      graphEmail: string;
      graphSubject: string;
      ewsAccountId: string;
      ewsEmail: string;
      ewsSubject: string;
    }) => Promise<ExchangeArchivedTrashUndoCheck>;
    uiWave104ExchangeDndArchiveHijackTest?: (params: {
      graphAccountId: string;
      graphEmail: string;
      graphTrashToInboxSubject: string;
      graphSpamToInboxSubject: string;
      ewsAccountId: string;
      ewsEmail: string;
      ewsTrashToFocusedSubject: string;
    }) => Promise<ExchangeDndArchiveHijackCheck>;
    uiWave105SpamTrashUnsubscribeArchiveHijackTest?: (params: {
      gmailAccountId: string;
      gmailEmail: string;
      gmailSpamSubject: string;
      gmailTrashSubject: string;
      imapAccountId: string;
      imapEmail: string;
      imapSpamSubject: string;
    }) => Promise<SpamTrashUnsubscribeArchiveHijackCheck>;
    uiWave106ExchangeCustomFolderTrashUndoTest?: (params: {
      graphAccountId: string;
      graphEmail: string;
      graphFolderName: string;
      graphFolderId: string;
      graphSubject: string;
      ewsAccountId: string;
      ewsEmail: string;
      ewsFolderName: string;
      ewsFolderId: string;
      ewsSubject: string;
    }) => Promise<ExchangeCustomFolderTrashUndoCheck>;
    uiWave110ExchangeTrashSpamArchiveNoopTest?: (params: {
      graphAccountId: string;
      graphEmail: string;
      graphTrashSubject: string;
      graphSpamSubject: string;
      ewsAccountId: string;
      ewsEmail: string;
      ewsTrashSubject: string;
      ewsSpamSubject: string;
    }) => Promise<ExchangeTrashSpamArchiveNoopCheck>;
    uiWave111OfflineUndoZombieQueueTest?: (params: {
      targets: Array<{
        accountId: string;
        providerKind: "gmail" | "msgraph" | "ews" | "imap";
        email: string;
        archiveSubject: string;
        trashSubject: string;
      }>;
    }) => Promise<OfflineUndoZombieQueueCheck>;
    uiWave112OfflineGmailBatchModifyTest?: (params: {
      accountId: string;
      email: string;
      trashArchiveSubjects: [string, string];
      spamArchiveSubjects: [string, string];
      trashSpamSubjects: [string, string];
    }) => Promise<OfflineGmailBatchModifyCheck>;
    uiWave113ExchangeRepliedThreadUndoTest?: (params: {
      targets: Array<{
        accountId: string;
        providerKind: "msgraph" | "ews";
        email: string;
        archiveSubjectToken: string;
        trashSubjectToken: string;
      }>;
    }) => Promise<ExchangeRepliedThreadUndoCheck>;
    uiWave114DateFilterSearchAndSmartFolderTest?: (params: {
      wavePrefix: string;
      cutoffDate: string;
      cutoffMs: number;
      targets: Array<{
        accountId: string;
        providerKind: "gmail" | "imap" | "msgraph";
        email: string;
        accountTag: string;
        oldSubject: string;
        newSubject: string;
      }>;
    }) => Promise<DateFilterSearchCheck>;
    uiWave115CustomFolderMoveTest?: (params: {
      targets: Array<{
        accountId: string;
        providerKind: "gmail" | "imap" | "proton" | "msgraph" | "ews";
        email: string;
        folderAName: string;
        folderBName: string;
        folderAServerId: string;
        folderBServerId: string;
        subjectToFolderB: string;
        subjectToInbox: string;
      }>;
    }) => Promise<CustomFolderMoveCheck>;
    uiWave116DraftResumeFidelityTest?: (params: {
      targets: Array<{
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
      }>;
    }) => Promise<DraftResumeFidelityCheck>;
    uiWave117ResumedDraftCleanupAndSchedUndoTest?: (params: {
      targets: Array<{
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
      }>;
      schedUndoAuthoredToken: string;
    }) => Promise<ResumedDraftCleanupAndSchedUndoCheck>;
    uiWave118ClientFilterActionFidelityTest?: (params: {
      targets: Array<{
        accountId: string;
        providerKind: "gmail" | "imap" | "proton" | "msgraph" | "ews";
        email: string;
        customFolderName: string;
        customFolderServerId: string;
        applyOnlySubject: string;
        archiveIncomingSubject: string;
        archiveExistingToken: string;
        archiveExistingReadSubject: string;
        retroTrashToken: string;
        snoozedTrashSubject: string;
        folderTrashSubject: string;
      }>;
    }) => Promise<ClientFilterActionFidelityCheck>;
    uiReplyThreadingSend?: (params: {
      accountId: string;
      email: string;
      subject: string;
      inlineReplyToken: string;
      composerReplyToken: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      threadId?: string;
      storedParentInternalId: string | null;
      storedParentMessageIdHeader: string | null;
    }>;
    uiInlineForwardTest?: (params: {
      accountId: string;
      email: string;
      subject: string;
      forwardTo: string;
      forwardNoteToken: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      openedComposerDirectly: boolean;
      inlineHasRecipientInput: boolean;
      inlineSendEnabledWithNoRecipient: boolean;
      composerOpenedAfterExpand: boolean;
    }>;
    uiUnifiedMoveToFolder?: (params: {
      activeEmail: string;
      targetAccountId: string;
      targetEmail: string;
      subject: string;
      destinationQuery: string;
    }) => Promise<{ ok: boolean; threadId: string | null; error?: string }>;
    uiExchangeFolderMove?: (params: {
      accountId: string;
      email: string;
      subject: string;
      folderId: string;
      folderName: string;
    }) => Promise<{ ok: boolean; threadId: string | null; error?: string }>;
    uiUnifiedContextMenuForward?: (params: {
      activeEmail: string;
      targetAccountId: string;
      targetEmail: string;
      subject: string;
      forwardTo: string;
      forwardNoteToken: string;
    }) => Promise<{ ok: boolean; composerFromText: string; error?: string }>;
    seedAccountSignatureAndTemplate?: (params: {
      accountId: string;
      sigId: string;
      sigName: string;
      sigBodyHtml: string;
      tmplId: string;
      tmplName: string;
      tmplSubject: string;
      tmplBodyHtml: string;
    }) => Promise<boolean>;
    uiUnifiedComposerSigTemplateTest?: (params: {
      activeEmail: string;
      activeSigName: string;
      activeTmplName: string;
      targetAccountId: string;
      targetEmail: string;
      targetSigName: string;
      targetTmplName: string;
      subject: string;
      replyNoteToken: string;
    }) => Promise<{
      ok: boolean;
      signatureOptions: string[];
      templateOptions: string[];
      error?: string;
    }>;
    uiUnifiedCommandPaletteSpamTest?: (params: {
      activeEmail: string;
      targetAccountId: string;
      targetEmail: string;
      subject: string;
    }) => Promise<{
      ok: boolean;
      threadId: string | null;
      immediateSqliteLabels: string[];
      error?: string;
    }>;
    uiUnifiedUndoTrashTest?: (params: {
      activeEmail: string;
      targetAccountId: string;
      targetEmail: string;
      subject: string;
    }) => Promise<{
      ok: boolean;
      threadId: string | null;
      toastSeen: boolean;
      toastText: string;
      undoBtnVisible: boolean;
      undoClicked: boolean;
      reappearedInUnifiedInboxList: boolean;
      immediateSqliteLabels: string[];
      error?: string;
    }>;
    uiUnifiedTrashLeakTest?: (params: {
      targetAccountId: string;
      targetEmail: string;
      subject: string;
    }) => Promise<{
      ok: boolean;
      threadId: string | null;
      visibleInUnreadBeforeTrash: boolean;
      visibleInUnreadAfterTrash: boolean;
      visibleInAllMailAfterTrash: boolean;
      visibleInStarredAfterTrash: boolean;
      visibleInSearchAfterTrash: boolean;
      sqliteLabelsAfterTrash: string[];
      error?: string;
    }>;
    uiUnifiedSnoozePinTest?: (params: {
      targetAccountId: string;
      targetEmail: string;
      subject: string;
    }) => Promise<{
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
    }>;
    uiAttachmentLibrarySpamTrashLeakTest?: (params: {
      targetAccountId: string;
      targetEmail: string;
      legitSubject: string;
      trashedSubject: string;
      spamSubject: string;
      legitFilename: string;
      trashedFilename: string;
      spamFilename: string;
      trashedSenderEmail: string;
      spamSenderEmail: string;
    }) => Promise<{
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
    }>;
    uiAttachmentMoveRekeyTest?: (params: {
      targetAccountId: string;
      targetEmail: string;
      subject: string;
      filename: string;
    }) => Promise<{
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
    }>;
    uiSmartFolderTrashSpamLeakTest?: (params: {
      targetAccountId: string;
      targetEmail: string;
      legitSubject: string;
      trashedSubject: string;
      spamSubject: string;
    }) => Promise<{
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
    }>;
    seedCalendarAvailabilityState?: (params: {
      accountId: string;
      busy: boolean;
      eventId?: string;
      summary?: string;
    }) => Promise<boolean>;
    uiUnifiedComposerAvailabilityTest?: (params: {
      activeAccountId: string;
      activeEmail: string;
      targetAccountId: string;
      targetEmail: string;
      subject: string;
    }) => Promise<{
      ok: boolean;
      slotCount: number;
      hasEmptyState: boolean;
      canInsert: boolean;
      insertedLeakedAvailability: boolean;
      targetBusyEventCountInDb: number;
      activeBusyEventCountInDb: number;
      error?: string;
    }>;
    uiContactSidebarLeakTest?: (params: {
      activeAccountId: string;
      activeEmail: string;
      otherAccountId: string;
      otherEmail: string;
      legitSubjectA: string;
      legitFilenameA: string;
      trashedSubjectA: string;
      trashedFilenameA: string;
      spamSubjectA: string;
      spamFilenameA: string;
      privateSubjectB: string;
      privateFilenameB: string;
      composeSubject: string;
      composeToken: string;
    }) => Promise<{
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
    }>;
    uiTasksAccountScopeTest?: (params: {
      accountAId: string;
      accountAEmail: string;
      accountBId: string;
      accountBEmail: string;
      subjectB: string;
      privateTaskA: string;
      threadTaskB: string;
      quickAddTaskB: string;
    }) => Promise<{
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
    }>;
    uiSearchBulkSelectTest?: (params: {
      accountAId: string;
      accountAEmail: string;
      accountBId: string;
      accountBEmail: string;
      selectAllToken: string;
      promo1Subject: string;
      promo2Subject: string;
      innocentASubject: string;
      rangeToken: string;
      rangeNewSubject: string;
      rangeOldSubject: string;
      innocentBMidSubject: string;
    }) => Promise<{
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
    }>;
    uiSettingsPeopleAndAutocompleteLeakTest?: (params: {
      accountAId: string;
      accountAEmail: string;
      accountBId: string;
      accountBEmail: string;
      token: string;
      legitSenderEmail: string;
      trashedSenderEmail: string;
      spamSenderEmail: string;
      legitSubject: string;
      trashedSubject: string;
      spamSubject: string;
    }) => Promise<{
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
    }>;
    uiWave79ReplyDraftFollowupDiscard?: (params: {
      accountId: string;
      providerKind: string;
      email: string;
      originalSubject: string;
      draftMarker: string;
      followupMarker: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      inboxClickOpenedComposer: boolean;
      inboxClickOpenedThreadView: boolean;
      composerLoadedFollowupBody: boolean;
      composerLoadedDraftBody: boolean;
      discardedViaUi: boolean;
    }>;
    uiWave79UnifiedInboxDraftClick?: (params: {
      activeEmail: string;
      subject: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      unifiedInboxClickOpenedComposer: boolean;
      unifiedInboxClickOpenedThreadView: boolean;
    }>;
    uiWave80UnifiedScheduledForwardUndo?: (params: {
      activeEmail: string;
      targetEmail: string;
      subject: string;
      attachmentName: string;
      quoteMarker: string;
      toEmail: string;
      bodyToken: string;
    }) => Promise<{
      ok: boolean;
      error?: string;
      attachmentBeforeSchedule: boolean;
      quoteBeforeSchedule: boolean;
      attachmentAfterUndo: boolean;
      quoteAfterUndo: boolean;
    }>;
    uiWave80ScheduledReply?: (params: {
      accountId: string;
      email: string;
      subject: string;
      bodyToken: string;
    }) => Promise<{ ok: boolean; scheduledId?: string; error?: string }>;
    uiWave81InlineReplyUndoSend?: (params: {
      accountId: string;
      email: string;
      standaloneSubject: string;
      standaloneReplyToken: string;
      overlapSubject: string;
      composerTo: string;
      composerSubject: string;
      composerBodyToken: string;
      overlapReplyToken: string;
    }) => Promise<{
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
    }>;
    uiSwitchAccount?: (email: string) => Promise<boolean>;
  } = {};
  const inlineCidObservations: InlineCidObservation[] = [];
  const contextReplyObservations: ContextMenuReplyObservation[] = [];
  const contextReplyBeaconHits: Array<{ path: string; method: string; timestamp: string }> = [];
  const printObservations: PrintSecurityObservation[] = [];
  const printBeaconHits: Array<{ path: string; method: string; timestamp: string }> = [];
  const quotedCssEntityObservations: QuotedCssEntityObservation[] = [];
  const cssEntityBeaconHits: Array<{ path: string; method: string; timestamp: string }> = [];
  const quotedWhitespaceBeaconObservations: QuotedWhitespaceBeaconObservation[] = [];
  const wsImgBeaconHits: Array<{ path: string; method: string; timestamp: string }> = [];
  const quotedCssParenEscBeaconObservations: QuotedCssParenEscBeaconObservation[] = [];
  const cssParenEscBeaconHits: Array<{ path: string; method: string; timestamp: string }> = [];
  const attrGtBeaconObservations: AttrGtBeaconObservation[] = [];
  const filterPreviewRetroactiveLeakExpectations: FilterPreviewRetroactiveLeakCheck[] = [];
  const moveToFolderCreateLabelExpectations: MoveToFolderCreateLabelCheck[] = [];
  const crossAccountContactExpansionExpectations: CrossAccountContactExpansionCheck[] = [];
  const modalShortcutBleedthroughExpectations: ModalShortcutBleedthroughCheck[] = [];
  const accountListLeakExpectations: AccountListLeakCheck[] = [];
  const snoozedActionCorruptionExpectations: SnoozedActionCorruptionCheck[] = [];
  const nonMailShortcutBleedthroughExpectations: NonMailShortcutBleedthroughCheck[] = [];
  const categoryAndBadgeTrashLeakExpectations: CategoryAndBadgeTrashLeakCheck[] = [];
  const snoozedMoveToFolderExpectations: SnoozedMoveToFolderCheck[] = [];
  const dndSidebarCorruptionExpectations: DndSidebarCorruptionCheck[] = [];
  const bundledInboxCorruptionExpectations: BundledInboxCorruptionCheck[] = [];
  const openedUnreadZombieAndDraftBadgeExpectations: OpenedUnreadZombieAndDraftBadgeCheck[] = [];
  const draftBadgeLiveDesyncExpectations: DraftBadgeLiveDesyncCheck[] = [];
  const staleReadingPaneToggleExpectations: StaleReadingPaneToggleCheck[] = [];
  const trashSpamArchiveMutualExclusionExpectations: TrashSpamArchiveMutualExclusionCheck[] = [];
  const trashSpamSnoozeCorruptionExpectations: TrashSpamSnoozeCorruptionCheck[] = [];
  const nonInboxUndoInboxInjectionExpectations: NonInboxUndoInboxInjectionCheck[] = [];
  const snoozeUndoAndSpamMuteExpectations: SnoozeUndoAndSpamMuteCheck[] = [];
  const electronFsIpcPathTraversalExpectations: ElectronFsIpcPathTraversalCheck[] = [];
  const dndSnoozeAndEwsFolderCorruptionExpectations: DndSnoozeAndEwsFolderCorruptionCheck[] = [];
  const exchangeArchivedTrashUndoExpectations: ExchangeArchivedTrashUndoCheck[] = [];
  const exchangeDndArchiveHijackExpectations: ExchangeDndArchiveHijackCheck[] = [];
  const spamTrashUnsubscribeArchiveHijackExpectations: SpamTrashUnsubscribeArchiveHijackCheck[] = [];
  const exchangeCustomFolderTrashUndoExpectations: ExchangeCustomFolderTrashUndoCheck[] = [];
  const exchangeTrashSpamArchiveNoopExpectations: ExchangeTrashSpamArchiveNoopCheck[] = [];
  const offlineUndoZombieQueueExpectations: OfflineUndoZombieQueueCheck[] = [];
  const offlineGmailBatchModifyExpectations: OfflineGmailBatchModifyCheck[] = [];
  const exchangeRepliedThreadUndoExpectations: ExchangeRepliedThreadUndoCheck[] = [];
  const dateFilterSearchExpectations: DateFilterSearchCheck[] = [];
  const customFolderMoveExpectations: CustomFolderMoveCheck[] = [];
  const draftResumeFidelityExpectations: DraftResumeFidelityCheck[] = [];
  const resumedDraftCleanupExpectations: ResumedDraftCleanupAndSchedUndoCheck[] = [];
  const clientFilterActionFidelityExpectations: ClientFilterActionFidelityCheck[] = [];
  const attrGtBeaconHits: Array<{ path: string; method: string; timestamp: string }> = [];
  const replyDraftPreserveExpectations: Array<{
    accountId: string;
    providerKind: string;
    email: string;
    originalSubject: string;
    draftSubject: string;
    uiDeleteOk: boolean;
    uiDeleteError?: string;
  }> = [];
  const emptyTrashPreserveExpectations: Array<{
    accountId: string;
    providerKind: string;
    email: string;
    originalSubject: string;
    trashedReplySubject: string;
    pureTrashSubject: string;
    uiEmptyTrashOk: boolean;
    uiEmptyTrashError?: string;
  }> = [];
  const actionBarPermDeletePreserveExpectations: Array<{
    accountId: string;
    providerKind: string;
    email: string;
    originalSubject: string;
    trashedReplySubject: string;
    pureTrashSubject: string;
    uiDeleteOk: boolean;
    uiDeleteError?: string;
  }> = [];
  const replyThreadingExpectations: Array<{
    accountId: string;
    providerKind: string;
    email: string;
    subject: string;
    expectedParentMessageId: string;
    expectedAncestorMessageId: string;
    storedParentInternalId: string | null;
    storedParentMessageIdHeader: string | null;
    inlineReplyToken: string;
    composerReplyToken: string;
  }> = [];
  const inlineForwardExpectations: Array<{
    accountId: string;
    providerKind: string;
    email: string;
    subject: string;
    originalBodyToken: string;
    attachmentFilename: string;
    attachmentPayload: string;
    forwardNoteToken: string;
    forwardTo: string;
    uiOk: boolean;
    uiError?: string;
    openedComposerDirectly: boolean;
    inlineHasRecipientInput: boolean;
    inlineSendEnabledWithNoRecipient: boolean;
    composerOpenedAfterExpand: boolean;
  }> = [];
  const unifiedMoveExpectations: Array<{
    activeAccountId: string;
    targetAccountId: string;
    targetProviderKind: string;
    targetEmail: string;
    subject: string;
    threadId: string | null;
    destination: string;
    uiOk: boolean;
    uiError?: string;
  }> = [];
  const exchangeFolderMoveExpectations: Array<{
    accountId: string;
    providerKind: string;
    email: string;
    subject: string;
    threadId: string | null;
    folderId: string;
    folderName: string;
    uiOk: boolean;
    uiError?: string;
  }> = [];
  const unifiedContextMenuForwardExpectations: Array<{
    activeAccountId: string;
    activeProviderKind: string;
    activeEmail: string;
    targetAccountId: string;
    targetProviderKind: string;
    targetEmail: string;
    subject: string;
    originalBodyToken: string;
    attachmentFilename: string;
    attachmentPayload: string;
    forwardNoteToken: string;
    forwardTo: string;
    uiOk: boolean;
    uiError?: string;
    composerFromText: string;
  }> = [];
  const unifiedComposerSigTemplateExpectations: Array<{
    activeAccountId: string;
    activeProviderKind: string;
    activeEmail: string;
    activeSigName: string;
    activeSigToken: string;
    activeTmplName: string;
    activeTmplToken: string;
    targetAccountId: string;
    targetProviderKind: string;
    targetEmail: string;
    targetSigName: string;
    targetSigToken: string;
    targetTmplName: string;
    targetTmplToken: string;
    subject: string;
    replyNoteToken: string;
    uiOk: boolean;
    uiError?: string;
    signatureOptions: string[];
    templateOptions: string[];
  }> = [];
  const unifiedCommandPaletteSpamExpectations: Array<{
    activeAccountId: string;
    activeProviderKind: string;
    activeEmail: string;
    targetAccountId: string;
    targetProviderKind: string;
    targetEmail: string;
    subject: string;
    threadId: string | null;
    uiOk: boolean;
    uiError?: string;
    immediateSqliteLabels: string[];
  }> = [];
  const unifiedUndoTrashExpectations: Array<{
    activeAccountId: string;
    activeProviderKind: string;
    activeEmail: string;
    targetAccountId: string;
    targetProviderKind: string;
    targetEmail: string;
    subject: string;
    threadId: string | null;
    uiOk: boolean;
    uiError?: string;
    toastSeen: boolean;
    toastText: string;
    undoBtnVisible: boolean;
    undoClicked: boolean;
    reappearedInUnifiedInboxList: boolean;
    immediateSqliteLabels: string[];
  }> = [];
  const unifiedTrashLeakExpectations: UnifiedTrashLeakCheck[] = [];
  const unifiedSnoozePinExpectations: UnifiedSnoozePinCheck[] = [];
  const attachmentLibrarySpamTrashLeakExpectations: AttachmentLibrarySpamTrashLeakCheck[] = [];
  const attachmentMoveRekeyExpectations: AttachmentMoveRekeyCheck[] = [];
  const smartFolderTrashSpamLeakExpectations: SmartFolderTrashSpamLeakCheck[] = [];
  const unifiedComposerAvailabilityExpectations: UnifiedComposerAvailabilityLeakCheck[] = [];
  const contactSidebarLeakExpectations: Array<Omit<ContactSidebarLeakCheck, "composeSentOnTargetAccount" | "composeLeakedOnWrongActiveAccount">> = [];
  const tasksAccountScopeExpectations: TasksAccountScopeCheck[] = [];
  const searchBulkSelectExpectations: SearchBulkSelectCheck[] = [];
  const settingsPeopleAndAutocompleteLeakExpectations: SettingsPeopleAndAutocompleteLeakCheck[] = [];
  const replyDraftFollowupExpectations: Array<Omit<ReplyDraftFollowupDataLossCheck, "followupStillOnServerInbox" | "draftStillOnServerDrafts">> = [];
  const scheduledSendUndoAndReplyExpectations: Array<
    Omit<
      ScheduledSendUndoAndReplyFidelityCheck,
      | "undoSentViaTargetServer"
      | "undoSentViaWrongActiveServer"
      | "undoAttachmentInSentMime"
      | "undoQuoteInSentMime"
      | "schedSentFound"
      | "schedInReplyTo"
      | "schedReferences"
      | "schedToHeader"
      | "schedCcHeader"
      | "schedRecipientSplitCorrupted"
    >
  > = [];
  const inlineReplyUndoSendExpectations: Array<
    Omit<
      InlineReplyUndoSendCheck,
      "standaloneSentToServer" | "overlapReplySentToServer" | "composerFirstSentToServer"
    >
  > = [];
  const dbPathRef: { current: string | null } = { current: null };

  const [gmailAddr, imapAddr, imapSmtpAddr, protonAddr, protonSmtpAddr, ewsAddr, graphAddr, admin] =
    await Promise.all([
      gmail.start(0),
      imap.start(0),
      imapSmtp.start(0),
      proton.start(0),
      protonSmtp.start(0),
      ews.start(0),
      graph.start(0),
      startAdminServer({ gmail, imap, proton, ews, graph, deletedSubjects, flagExpectations, deletedFolders, movedMessages, renamedFolders, categoryExpectations, partialExpungeExpectations, attachmentPreservationExpectations, crossFolderDeltaExpectations, spamTrashExpectations, multiFlagExpectations, draftLifecycleExpectations, crossDeltaThreadExpectations, partialFolderDeleteExpectations, rendererProbeExpectations, searchProbeExpectations, sidecarSpoofExpectations, nestedSpecialFolderExpectations, multiFolderCopyExpectations, multiFolderCopyLifecycleExpectations, multiFolderFolderLifecycleExpectations, historicalCursorResetExpectations, lateRootReparentLabelExpectations, clientFilterExpectations, clientFilterRoutingExpectations, nonInboxTrashExpectations, permanentDeleteExpectations, uiSendExpectations, uiMoveToFolderExpectations, uiDraftDeleteExpectations, uiUnsubscribeExpectations, uiReplyHeaderInjectionExpectations, uiForwardAttachmentExpectations, uiSnoozeExpectations, uiScheduledSendExpectations, uiDraftResumeExpectations, uiSpamExpectations, uiQuickStepExpectations, uiLabelLifecycleExpectations, uiMuteExpectations, uiCalendarInviteExpectations, uiReplyAllExpectations, uiPinReparentExpectations, uiViewSourceExpectations, uiUndoActionExpectations, beaconHits, quoteBeaconHits, ssrfUnsubscribeHits, inlineCidObservations, contextReplyObservations, contextReplyBeaconHits, printObservations, printBeaconHits, quotedCssEntityObservations, cssEntityBeaconHits, quotedWhitespaceBeaconObservations, wsImgBeaconHits, quotedCssParenEscBeaconObservations, cssParenEscBeaconHits, attrGtBeaconObservations, attrGtBeaconHits, filterPreviewRetroactiveLeakExpectations, moveToFolderCreateLabelExpectations, crossAccountContactExpansionExpectations, modalShortcutBleedthroughExpectations, accountListLeakExpectations, snoozedActionCorruptionExpectations, nonMailShortcutBleedthroughExpectations, categoryAndBadgeTrashLeakExpectations, snoozedMoveToFolderExpectations, dndSidebarCorruptionExpectations, bundledInboxCorruptionExpectations, openedUnreadZombieAndDraftBadgeExpectations, draftBadgeLiveDesyncExpectations, staleReadingPaneToggleExpectations, trashSpamArchiveMutualExclusionExpectations, trashSpamSnoozeCorruptionExpectations, nonInboxUndoInboxInjectionExpectations, snoozeUndoAndSpamMuteExpectations, electronFsIpcPathTraversalExpectations, dndSnoozeAndEwsFolderCorruptionExpectations, exchangeArchivedTrashUndoExpectations, exchangeDndArchiveHijackExpectations, spamTrashUnsubscribeArchiveHijackExpectations, exchangeCustomFolderTrashUndoExpectations, exchangeTrashSpamArchiveNoopExpectations, offlineUndoZombieQueueExpectations, offlineGmailBatchModifyExpectations, exchangeRepliedThreadUndoExpectations, dateFilterSearchExpectations, customFolderMoveExpectations, draftResumeFidelityExpectations, resumedDraftCleanupExpectations, clientFilterActionFidelityExpectations, replyDraftPreserveExpectations, emptyTrashPreserveExpectations, actionBarPermDeletePreserveExpectations, replyThreadingExpectations, inlineForwardExpectations, unifiedMoveExpectations, exchangeFolderMoveExpectations, unifiedContextMenuForwardExpectations, unifiedComposerSigTemplateExpectations, unifiedCommandPaletteSpamExpectations, unifiedUndoTrashExpectations, unifiedTrashLeakExpectations, unifiedSnoozePinExpectations, attachmentLibrarySpamTrashLeakExpectations, attachmentMoveRekeyExpectations, smartFolderTrashSpamLeakExpectations, unifiedComposerAvailabilityExpectations, contactSidebarLeakExpectations, tasksAccountScopeExpectations, searchBulkSelectExpectations, settingsPeopleAndAutocompleteLeakExpectations, replyDraftFollowupExpectations, scheduledSendUndoAndReplyExpectations, inlineReplyUndoSendExpectations, syncHook, dbPathRef }),
    ]);

  const manifest: ChaosManifest = {
    seed: cli.seed,
    endpoints: {
      gmailUrl: gmailAddr.url,
      imapHost: imapAddr.host,
      imapPort: imapAddr.port,
      imapSmtpPort: imapSmtpAddr.port,
      protonHost: protonAddr.host,
      protonPort: protonAddr.port,
      protonSmtpPort: protonSmtpAddr.port,
      ewsUrl: ewsAddr.url,
      graphUrl: graphAddr.url,
      adminUrl: admin.url,
    },
    mailboxes,
  };

  // --- Step 2: Seed synthetic content across all 10 mailboxes ---
  console.log(`[2/5] Seeding synthetic content (seed=${cli.seed}) into 10 mailboxes...`);
  seedAllMailboxes({ seed: cli.seed, gmail, imap, proton, ews, graph, mailboxes });
  console.log(`      Seeded ${mailboxes.reduce((s, m) => s + m.seededMessages, 0)} messages across 10 mailboxes.`);

  // --- Step 3: Launch isolated SuiteMail Electron instance ---
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "suitemail-chaos-"));
  // Suppress startup telemetry prompt in isolated test runs
  fs.writeFileSync(path.join(tmpDir, ".telemetry-opt-out"), "");
  const dbPath = path.join(tmpDir, "suitemail.db");
  dbPathRef.current = dbPath;
  const manifestPath = path.join(tmpDir, "manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  initializeIsolatedDb(dbPath, manifest);

  const cdpPort = await getFreePort();
  const electronBin = path.resolve(
    "node_modules",
    ".bin",
    process.platform === "win32" ? "electron.cmd" : "electron",
  );
  const electronArgs = [
    ".",
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${tmpDir}`,
    ...(cli.headed ? [] : ["--hidden"]),
  ];

  console.log(`[3/5] Launching isolated SuiteMail Electron (userData=${tmpDir}, cdpPort=${cdpPort})...`);
  const electronProc: ChildProcess = spawn(electronBin, electronArgs, {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: "production",
      SUITEMAIL_USER_DATA_DIR: tmpDir,
      SUITEMAIL_ALLOW_MULTIPLE_INSTANCES: "1",
      SUITEMAIL_AUTO_APPROVE_SYNC: "1",
      SUITEMAIL_DISABLE_NOTIFICATIONS: "1",
      SUITEMAIL_GMAIL_BASE_URL: gmailAddr.url,
      SUITEMAIL_EWS_URL: ewsAddr.url,
      SUITEMAIL_MSGRAPH_URL: graphAddr.url,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const oracle = new ChaosOracle(dbPath, mailboxes);
  oracle.attachProcess(electronProc);
  syncHook.triggerSync = () => oracle.triggerSync();
  syncHook.insertFilterRule = (params) => oracle.insertFilterRule(params);
  syncHook.uiTrashThread = (params) => oracle.uiTrashThread(params);
  syncHook.uiPermanentDeleteFromTrash = (params) => oracle.uiPermanentDeleteFromTrash(params);
  syncHook.uiComposeAndSend = (params) => oracle.uiComposeAndSend(params);
  syncHook.uiMoveToFolder = (params) => oracle.uiMoveToFolder(params);
  syncHook.uiDeleteDraftFromDraftsView = (params) => oracle.uiDeleteDraftFromDraftsView(params);
  syncHook.uiEmptyTrash = (params) => oracle.uiEmptyTrash(params);
  syncHook.uiActionBarPermanentDelete = (params) => oracle.uiActionBarPermanentDelete(params);
  syncHook.uiResumeDraftAndAct = (params) => oracle.uiResumeDraftAndAct(params);
  syncHook.uiSpamAction = (params) => oracle.uiSpamAction(params);
  syncHook.uiRunQuickStep = (params) => oracle.uiRunQuickStep(params);
  syncHook.uiLabelCreateAssignRename = (params) => oracle.uiLabelCreateAssignRename(params);
  syncHook.uiLabelDelete = (params) => oracle.uiLabelDelete(params);
  syncHook.uiMuteThread = (params) => oracle.uiMuteThread(params);
  syncHook.uiCalendarInviteRsvp = (params) => oracle.uiCalendarInviteRsvp(params);
  syncHook.uiCheckIcsAttachmentBanner = (params) => oracle.uiCheckIcsAttachmentBanner(params);
  syncHook.uiReplyAllQuotedComma = (params) => oracle.uiReplyAllQuotedComma(params);
  syncHook.uiPinThread = (params) => oracle.uiPinThread(params);
  syncHook.uiViewRawMessageSource = (params) => oracle.uiViewRawMessageSource(params);
  syncHook.uiActionAndUndo = (params) => oracle.uiActionAndUndo(params);
  syncHook.uiClickUnsubscribe = (params) => oracle.uiClickUnsubscribe(params);
  syncHook.uiReplyToMessage = (params) => oracle.uiReplyToMessage(params);
  syncHook.uiForwardAndExpandQuote = (params) => oracle.uiForwardAndExpandQuote(params);
  syncHook.uiForwardWithAttachment = (params) => oracle.uiForwardWithAttachment(params);
  syncHook.uiSnoozeThread = (params) => oracle.uiSnoozeThread(params);
  syncHook.uiScheduleSend = (params) => oracle.uiScheduleSend(params);
  syncHook.makeScheduledEmailsDueAndWait = (scheduledIds) => oracle.makeScheduledEmailsDueAndWait(scheduledIds);
  syncHook.uiInspectInlineCidEmail = (params) => oracle.uiInspectInlineCidEmail(params);
  syncHook.uiContextMenuReplyAndInspect = (params) => oracle.uiContextMenuReplyAndInspect(params);
  syncHook.uiPrintThreadAndInspect = (params) => oracle.uiPrintThreadAndInspect(params);
  syncHook.uiReplyExpandQuoteAndInspect = (params) => oracle.uiReplyExpandQuoteAndInspect(params);
  syncHook.uiReplyExpandQuoteWhitespaceProbe = (params) => oracle.uiReplyExpandQuoteWhitespaceProbe(params);
  syncHook.uiReplyExpandQuoteCssParenEscProbe = (params) => oracle.uiReplyExpandQuoteCssParenEscProbe(params);
  syncHook.uiAttrGtBeaconProbe = (params) => oracle.uiAttrGtBeaconProbe(params);
  syncHook.uiFilterPreviewAndRetroactiveApplyTest = (params) => oracle.uiFilterPreviewAndRetroactiveApplyTest(params);
  syncHook.uiMoveToFolderCreateLabel = (params) => oracle.uiMoveToFolderCreateLabel(params);
  syncHook.uiUnifiedMoveToFolderCreateLabel = (params) => oracle.uiUnifiedMoveToFolderCreateLabel(params);
  syncHook.uiWave85CrossAccountContactExpansionTest = (params) => oracle.uiWave85CrossAccountContactExpansionTest(params);
  syncHook.uiWave86ModalShortcutBleedthroughTest = (params) => oracle.uiWave86ModalShortcutBleedthroughTest(params);
  syncHook.uiWave87AccountListLeakTest = (params) => oracle.uiWave87AccountListLeakTest(params);
  syncHook.uiWave88SnoozedActionCorruptionTest = (params) => oracle.uiWave88SnoozedActionCorruptionTest(params);
  syncHook.uiWave89NonMailShortcutBleedthroughTest = (params) => oracle.uiWave89NonMailShortcutBleedthroughTest(params);
  syncHook.uiWave90CaptureBaselines = (params) => oracle.uiWave90CaptureBaselines(params);
  syncHook.uiWave90CategoryAndBadgeTrashLeakTest = (params) => oracle.uiWave90CategoryAndBadgeTrashLeakTest(params);
  syncHook.uiWave91SnoozedMoveToFolderTest = (params) => oracle.uiWave91SnoozedMoveToFolderTest(params);
  syncHook.uiWave92DndSidebarCorruptionTest = (params) => oracle.uiWave92DndSidebarCorruptionTest(params);
  syncHook.uiWave93BundledInboxCorruptionTest = (params) => oracle.uiWave93BundledInboxCorruptionTest(params);
  syncHook.uiWave94OpenedUnreadZombieAndDraftBadgeTest = (params) => oracle.uiWave94OpenedUnreadZombieAndDraftBadgeTest(params);
  syncHook.uiWave95DraftBadgeLiveDesyncTest = (params) => oracle.uiWave95DraftBadgeLiveDesyncTest(params);
  syncHook.uiWave96StaleReadingPaneToggleTest = (params) => oracle.uiWave96StaleReadingPaneToggleTest(params);
  syncHook.uiWave97TrashSpamArchiveMutualExclusionTest = (params) => oracle.uiWave97TrashSpamArchiveMutualExclusionTest(params);
  syncHook.uiWave98TrashSpamSnoozeCorruptionTest = (params) => oracle.uiWave98TrashSpamSnoozeCorruptionTest(params);
  syncHook.uiWave99NonInboxUndoInboxInjectionTest = (params) => oracle.uiWave99NonInboxUndoInboxInjectionTest(params);
  syncHook.uiWave100SnoozeUndoAndSpamMuteTest = (params) => oracle.uiWave100SnoozeUndoAndSpamMuteTest(params);
  syncHook.uiWave101ElectronFsIpcPathTraversalTest = () => oracle.uiWave101ElectronFsIpcPathTraversalTest();
  syncHook.uiWave102DndSnoozeAndEwsFolderCorruptionTest = (params) => oracle.uiWave102DndSnoozeAndEwsFolderCorruptionTest(params);
  syncHook.uiWave103ExchangeArchivedTrashUndoTest = (params) => oracle.uiWave103ExchangeArchivedTrashUndoTest(params);
  syncHook.uiWave104ExchangeDndArchiveHijackTest = (params) => oracle.uiWave104ExchangeDndArchiveHijackTest(params);
  syncHook.uiWave105SpamTrashUnsubscribeArchiveHijackTest = (params) => oracle.uiWave105SpamTrashUnsubscribeArchiveHijackTest(params);
  syncHook.uiWave106ExchangeCustomFolderTrashUndoTest = (params) => oracle.uiWave106ExchangeCustomFolderTrashUndoTest(params);
  syncHook.uiWave110ExchangeTrashSpamArchiveNoopTest = (params) => oracle.uiWave110ExchangeTrashSpamArchiveNoopTest(params);
  syncHook.uiWave111OfflineUndoZombieQueueTest = (params) => oracle.uiWave111OfflineUndoZombieQueueTest(params);
  syncHook.uiWave112OfflineGmailBatchModifyTest = (params) => oracle.uiWave112OfflineGmailBatchModifyTest(params);
  syncHook.uiWave113ExchangeRepliedThreadUndoTest = (params) => oracle.uiWave113ExchangeRepliedThreadUndoTest(params);
  syncHook.uiWave114DateFilterSearchAndSmartFolderTest = (params) => oracle.uiWave114DateFilterSearchAndSmartFolderTest(params);
  syncHook.uiWave115CustomFolderMoveTest = (params) => oracle.uiWave115CustomFolderMoveTest(params);
  syncHook.uiWave116DraftResumeFidelityTest = (params) => oracle.uiWave116DraftResumeFidelityTest(params);
  syncHook.uiWave117ResumedDraftCleanupAndSchedUndoTest = (params) => oracle.uiWave117ResumedDraftCleanupAndSchedUndoTest(params);
  syncHook.uiWave118ClientFilterActionFidelityTest = (params) => oracle.uiWave118ClientFilterActionFidelityTest(params);
  syncHook.uiReplyThreadingSend = (params) => oracle.uiReplyThreadingSend(params);
  syncHook.uiInlineForwardTest = (params) => oracle.uiInlineForwardTest(params);
  syncHook.uiUnifiedMoveToFolder = (params) => oracle.uiUnifiedMoveToFolder(params);
  syncHook.uiExchangeFolderMove = (params) => oracle.uiExchangeFolderMove(params);
  syncHook.uiUnifiedContextMenuForward = (params) => oracle.uiUnifiedContextMenuForward(params);
  syncHook.seedAccountSignatureAndTemplate = (params) => oracle.seedAccountSignatureAndTemplate(params);
  syncHook.uiUnifiedComposerSigTemplateTest = (params) => oracle.uiUnifiedComposerSigTemplateTest(params);
  syncHook.uiUnifiedCommandPaletteSpamTest = (params) => oracle.uiUnifiedCommandPaletteSpamTest(params);
  syncHook.uiUnifiedUndoTrashTest = (params) => oracle.uiUnifiedUndoTrashTest(params);
  syncHook.uiUnifiedTrashLeakTest = (params) => oracle.uiUnifiedTrashLeakTest(params);
  syncHook.uiUnifiedSnoozePinTest = (params) => oracle.uiUnifiedSnoozePinTest(params);
  syncHook.uiAttachmentLibrarySpamTrashLeakTest = (params) => oracle.uiAttachmentLibrarySpamTrashLeakTest(params);
  syncHook.uiAttachmentMoveRekeyTest = (params) => oracle.uiAttachmentMoveRekeyTest(params);
  syncHook.uiSmartFolderTrashSpamLeakTest = (params) => oracle.uiSmartFolderTrashSpamLeakTest(params);
  syncHook.seedCalendarAvailabilityState = (params) => oracle.seedCalendarAvailabilityState(params);
  syncHook.uiUnifiedComposerAvailabilityTest = (params) => oracle.uiUnifiedComposerAvailabilityTest(params);
  syncHook.uiContactSidebarLeakTest = (params) => oracle.uiContactSidebarLeakTest(params);
  syncHook.uiTasksAccountScopeTest = (params) => oracle.uiTasksAccountScopeTest(params);
  syncHook.uiSearchBulkSelectTest = (params) => oracle.uiSearchBulkSelectTest(params);
  syncHook.uiSettingsPeopleAndAutocompleteLeakTest = (params) =>
    oracle.uiSettingsPeopleAndAutocompleteLeakTest(params);
  syncHook.uiWave79ReplyDraftFollowupDiscard = (params) =>
    oracle.uiWave79ReplyDraftFollowupDiscard(params);
  syncHook.uiWave79UnifiedInboxDraftClick = (params) =>
    oracle.uiWave79UnifiedInboxDraftClick(params);
  syncHook.uiWave80UnifiedScheduledForwardUndo = (params) =>
    oracle.uiWave80UnifiedScheduledForwardUndo(params);
  syncHook.uiWave80ScheduledReply = (params) =>
    oracle.uiWave80ScheduledReply(params);
  syncHook.uiWave81InlineReplyUndoSend = (params) =>
    oracle.uiWave81InlineReplyUndoSend(params);
  syncHook.uiSwitchAccount = (email) => oracle.uiSwitchAccount(email, true);

  const attackEvents: AttackEvent[] = [];
  try {
    // --- Step 4: Connect CDP & wait for initial sync across all 10 accounts ---
    await oracle.attachCdp(cdpPort);
    console.log("[4/5] Waiting for initial sync to finish across all 10 accounts...");
    const initialStats = await oracle.waitForInitialSync(90_000);
    for (const st of initialStats) {
      console.log(`      ${st.accountId.padEnd(10)} (${st.provider.padEnd(9)}): ${st.messageCount} msgs, ${st.threadCount} threads`);
    }
    oracle.checkSqliteInvariants();

    // --- Step 5: Spawn separate adversarial attacker process ---
    console.log("[5/5] Spawning separate chaos-attacker process to attack all 5 servers...");
    const tsxBin = path.resolve("node_modules", ".bin", process.platform === "win32" ? "tsx.cmd" : "tsx");
    const attackerArgs = [
      "scripts/chaos/attacker.ts",
      "--manifest",
      manifestPath,
      "--seed",
      String(cli.seed),
      ...(cli.duration > 0 ? ["--duration", String(cli.duration)] : []),
      ...(cli.waves ? ["--waves", cli.waves.join(",")] : []),
    ];

    const attackerProc = spawn(tsxBin, attackerArgs, {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
    });

    let attackerBuf = "";
    attackerProc.stdout?.on("data", (chunk: Buffer) => {
      attackerBuf += chunk.toString("utf8");
      while (true) {
        const nl = attackerBuf.indexOf("\n");
        if (nl < 0) break;
        const line = attackerBuf.slice(0, nl).trim();
        attackerBuf = attackerBuf.slice(nl + 1);
        if (!line) continue;
        try {
          const ev = JSON.parse(line) as AttackEvent;
          attackEvents.push(ev);
          console.log(`      [${ev.wave}] ${ev.target} :: ${ev.action} -> ${ev.ok ? "OK" : `ERR(${ev.detail})`}`);
        } catch {
          console.log(`      [attacker] ${line}`);
        }
      }
    });
    attackerProc.stderr?.on("data", (chunk: Buffer) => {
      process.stderr.write(`[attacker:stderr] ${chunk.toString("utf8")}`);
    });

    // Periodic health, UI responsiveness, AND live sync triggers while attacker runs
    const monitorTimer = setInterval(() => {
      void oracle.triggerSync();
      void oracle.checkUiResponsiveness();
      oracle.checkSqliteInvariants();
    }, 4000);

    const attackerExitCode = await new Promise<number | null>((resolve) => {
      attackerProc.on("exit", (code) => resolve(code));
    });
    clearInterval(monitorTimer);
    console.log(`      Attacker process finished (exit=${attackerExitCode}, events=${attackEvents.length}).`);

    // Allow SuiteMail settle sync passes so all 10 accounts converge after chaos (including 15s Gmail delta window)
    console.log("      Running post-chaos settle syncs across all 10 accounts...");
    await oracle.triggerSync();
    await new Promise((r) => setTimeout(r, 16_000));
    await oracle.triggerSync();
    await new Promise((r) => setTimeout(r, 12_000));
    await oracle.checkUiResponsiveness();
    oracle.checkSqliteInvariants();

    // Collect ground truth from all 5 fake servers and assert strict convergence
    const truths: ServerMailboxTruth[] = mailboxes.map((mb) => {
      const del = deletedSubjects.get(mb.accountId) ?? [];
      const flags = flagExpectations.get(mb.accountId) ?? [];
      const delFolders = deletedFolders.get(mb.accountId) ?? [];
      const moved = movedMessages.get(mb.accountId) ?? [];
      const renamed = renamedFolders.get(mb.accountId) ?? [];
      const catExps = categoryExpectations.get(mb.accountId) ?? [];
      const partialExps = partialExpungeExpectations.get(mb.accountId) ?? [];
      const attPreserveExps = attachmentPreservationExpectations.get(mb.accountId) ?? [];
      const crossFolderExps = crossFolderDeltaExpectations.get(mb.accountId) ?? [];
      const spamTrashExps = spamTrashExpectations.get(mb.accountId) ?? [];
      const multiFlagExps = multiFlagExpectations.get(mb.accountId) ?? [];
      const draftLifecycleExps = draftLifecycleExpectations.get(mb.accountId) ?? [];
      const crossDeltaThreadExps = crossDeltaThreadExpectations.get(mb.accountId) ?? [];
      const partialFolderDeleteExps = partialFolderDeleteExpectations.get(mb.accountId) ?? [];
      const sidecarSpoofExps = sidecarSpoofExpectations.get(mb.accountId) ?? [];
      const nestedSpecialFolderExps = nestedSpecialFolderExpectations.get(mb.accountId) ?? [];
      const multiFolderCopyExps = multiFolderCopyExpectations.get(mb.accountId) ?? [];
      const multiFolderCopyLifecycleExps = multiFolderCopyLifecycleExpectations.get(mb.accountId) ?? [];
      const multiFolderFolderLifecycleExps = multiFolderFolderLifecycleExpectations.get(mb.accountId) ?? [];
      const historicalCursorResetExps = historicalCursorResetExpectations.get(mb.accountId) ?? [];
      const lateRootReparentLabelExps = lateRootReparentLabelExpectations.get(mb.accountId) ?? [];
      const clientFilterExps = clientFilterExpectations.get(mb.accountId) ?? [];
      const clientFilterRoutingExps = clientFilterRoutingExpectations.get(mb.accountId) ?? [];
      const rawNonInboxTrashExps = nonInboxTrashExpectations.get(mb.accountId) ?? [];
      const rawPermanentDeleteExps = permanentDeleteExpectations.get(mb.accountId) ?? [];
      const rawUiSendExps = uiSendExpectations.get(mb.accountId) ?? [];
      const rawUiMoveExps = uiMoveToFolderExpectations.get(mb.accountId) ?? [];
      const rawUiDraftDeleteExps = uiDraftDeleteExpectations.get(mb.accountId) ?? [];
      const rawUiUnsubExps = uiUnsubscribeExpectations.get(mb.accountId) ?? [];
      const rawUiReplyInjExps = uiReplyHeaderInjectionExpectations.get(mb.accountId) ?? [];
      const rawUiForwardAttExps = uiForwardAttachmentExpectations.get(mb.accountId) ?? [];
      const uiSnoozeExps = uiSnoozeExpectations.get(mb.accountId) ?? [];
      const rawUiScheduledSendExps = uiScheduledSendExpectations.get(mb.accountId) ?? [];
      const rawUiDraftResumeExps = uiDraftResumeExpectations.get(mb.accountId) ?? [];
      const rawUiSpamExps = uiSpamExpectations.get(mb.accountId) ?? [];
      const uiQuickStepExps = uiQuickStepExpectations.get(mb.accountId) ?? [];
      const uiLabelLifecycleExps = uiLabelLifecycleExpectations.get(mb.accountId) ?? [];
      const rawUiMuteExps = uiMuteExpectations.get(mb.accountId) ?? [];
      const rawUiCalExps = uiCalendarInviteExpectations.get(mb.accountId) ?? [];
      const rawUiReplyAllExps = uiReplyAllExpectations.get(mb.accountId) ?? [];
      const uiPinReparentExps = uiPinReparentExpectations.get(mb.accountId) ?? [];
      const uiViewSourceExps = uiViewSourceExpectations.get(mb.accountId) ?? [];
      const rawUiUndoExps = uiUndoActionExpectations.get(mb.accountId) ?? [];
      const splitRfcHeaderList = (rawHeader: string | null): string[] => {
        if (!rawHeader) return [];
        const out: string[] = [];
        let cur = "";
        let inQuotes = false;
        let escaped = false;
        for (const ch of rawHeader) {
          if (escaped) {
            cur += ch;
            escaped = false;
            continue;
          }
          if (ch === "\\" && inQuotes) {
            cur += ch;
            escaped = true;
            continue;
          }
          if (ch === '"') {
            inQuotes = !inQuotes;
            cur += ch;
            continue;
          }
          if (ch === "," && !inQuotes) {
            if (cur.trim()) out.push(cur.trim());
            cur = "";
            continue;
          }
          cur += ch;
        }
        if (cur.trim()) out.push(cur.trim());
        return out;
      };
      const inspectReplyAllSentRaw = (
        raw: Buffer | undefined,
        expectedEmails: string[],
        selfEmail: string,
      ): {
        sentToHeader: string | null;
        sentCcHeader: string | null;
        sentBogusHeaderTokens: string[];
        sentMissingEmails: string[];
        sentIncludesSelf: boolean;
      } => {
        if (!raw) {
          return {
            sentToHeader: null,
            sentCcHeader: null,
            sentBogusHeaderTokens: [],
            sentMissingEmails: expectedEmails,
            sentIncludesSelf: false,
          };
        }
        const text = raw.toString("utf8");
        const headerBlock = text.split(/\r?\n\r?\n/, 1)[0] ?? "";
        const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, " ");
        const lines = unfolded.split(/\r?\n/);
        const toLine = lines.find((l) => /^To:/i.test(l));
        const ccLine = lines.find((l) => /^Cc:/i.test(l));
        const sentToHeader = toLine ? toLine.replace(/^To:\s*/i, "").trim() : null;
        const sentCcHeader = ccLine ? ccLine.replace(/^Cc:\s*/i, "").trim() : null;
        const tokens = [...splitRfcHeaderList(sentToHeader), ...splitRfcHeaderList(sentCcHeader)];
        const sentBogusHeaderTokens = tokens.filter((t) => !t.includes("@"));
        const combinedLower = `${sentToHeader ?? ""} ${sentCcHeader ?? ""}`.toLowerCase();
        const sentMissingEmails = expectedEmails.filter((e) => !combinedLower.includes(e.toLowerCase()));
        const sentIncludesSelf = combinedLower.includes(selfEmail.toLowerCase());
        return { sentToHeader, sentCcHeader, sentBogusHeaderTokens, sentMissingEmails, sentIncludesSelf };
      };
      const inspectRsvpSentRaw = (
        raw: Buffer | undefined,
        injectedHtmlMarker: string,
      ): { rsvpHtmlInjected: boolean; rsvpInReplyToHeader: string | null; rsvpRawSnippet: string } => {
        if (!raw) return { rsvpHtmlInjected: false, rsvpInReplyToHeader: null, rsvpRawSnippet: "" };
        const text = raw.toString("utf8");
        const [headerBlock = "", ...bodyParts] = text.split(/\r?\n\r?\n/);
        const bodyText = bodyParts.join("\r\n\r\n");
        const inReplyToLine = headerBlock.split(/\r?\n/).find((l) => /^In-Reply-To:/i.test(l));
        const rsvpInReplyToHeader = inReplyToLine ? inReplyToLine.replace(/^In-Reply-To:\s*/i, "").trim() : null;
        const rsvpHtmlInjected = bodyText.includes(injectedHtmlMarker);
        const idx = bodyText.indexOf(injectedHtmlMarker);
        const rsvpRawSnippet =
          idx >= 0 ? bodyText.slice(Math.max(0, idx - 40), idx + injectedHtmlMarker.length + 60).replace(/\s+/g, " ") : "";
        return { rsvpHtmlInjected, rsvpInReplyToHeader, rsvpRawSnippet };
      };
      const inspectInjectedBcc = (raw: Buffer | undefined, exfilEmail: string): { injected: boolean; sample: string } => {
        if (!raw) return { injected: false, sample: "" };
        const headerBlock = raw.toString("utf8").split(/\r?\n\r?\n/, 1)[0] ?? "";
        const escaped = exfilEmail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const injected = new RegExp(`(?:^|\\r?\\n)Bcc:\\s*[^\\r\\n]*${escaped}`, "i").test(headerBlock);
        const bccLine = headerBlock.split(/\r?\n/).find((l) => /^Bcc:/i.test(l)) ?? "";
        return { injected, sample: bccLine };
      };
      const inspectForwardedAttachment = (
        raw: Buffer | undefined,
        filename: string,
        expectedPayload: string,
      ): {
        attachmentPartFound: boolean;
        decodedByteLength: number;
        payloadMatches: boolean;
        decodedPreview: string;
      } => {
        if (!raw) {
          return { attachmentPartFound: false, decodedByteLength: 0, payloadMatches: false, decodedPreview: "" };
        }
        const text = raw.toString("utf8");
        const topHeaders = text.split(/\r?\n\r?\n/, 1)[0] ?? "";
        const boundaryMatch = /boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(topHeaders);
        const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
        if (!boundary) {
          return { attachmentPartFound: false, decodedByteLength: 0, payloadMatches: false, decodedPreview: "" };
        }
        const parts = text.split(`--${boundary}`);
        for (const part of parts) {
          const splitIdx = part.search(/\r?\n\r?\n/);
          if (splitIdx === -1) continue;
          const partHeaders = part.slice(0, splitIdx);
          if (!partHeaders.includes(filename)) continue;
          const afterHeaders = part.slice(splitIdx).replace(/^\r?\n\r?\n/, "");
          const bodyRaw = afterHeaders.replace(/\r?\n$/, "");
          const isBase64 = /Content-Transfer-Encoding:\s*base64/i.test(partHeaders);
          const decoded = isBase64
            ? Buffer.from(bodyRaw.replace(/\s+/g, ""), "base64")
            : Buffer.from(bodyRaw, "utf8");
          const decodedStr = decoded.toString("utf8");
          return {
            attachmentPartFound: true,
            decodedByteLength: decoded.length,
            payloadMatches: decodedStr === expectedPayload,
            decodedPreview: decodedStr.slice(0, 120),
          };
        }
        return { attachmentPartFound: false, decodedByteLength: 0, payloadMatches: false, decodedPreview: "" };
      };
      const leakedTokenToGmail =
        mb.providerKind !== "gmail" &&
        gmail.leakedForeignTokens.some((entry) => entry.token === mb.secret);
      if (mb.providerKind === "gmail") {
        const gmb = gmail.getMailbox(mb.email);
        const nonInboxTrashExps = rawNonInboxTrashExps.map((exp) => {
          const msg = [...gmb.messages.values()].find((m) => m.subject === exp.subject);
          return {
            subject: exp.subject,
            sourceFolder: exp.sourceFolder,
            serverInTrash: Boolean(msg && msg.labelIds.includes("TRASH")),
            serverLocation: msg ? `labels=[${msg.labelIds.join(",")}]` : "missing",
          };
        });
        const uiSendExps = rawUiSendExps.map((exp) => {
          const msg = [...gmb.messages.values()].find((m) => m.subject === exp.subject);
          return {
            subject: exp.subject,
            bodyToken: exp.bodyToken,
            serverInSent: Boolean(msg && msg.labelIds.includes("SENT")),
            serverLocation: msg ? `labels=[${msg.labelIds.join(",")}]` : "missing",
          };
        });
        const uiScheduledSendExps = rawUiScheduledSendExps.map((exp) => {
          const msg = [...gmb.messages.values()].find((m) => m.subject === exp.subject);
          return {
            ...exp,
            serverInSent: Boolean(msg && msg.labelIds.includes("SENT")),
            serverLocation: msg ? `labels=[${msg.labelIds.join(",")}]` : "missing",
          };
        });
        const uiMoveExps = rawUiMoveExps.map((exp) => {
          const msg = [...gmb.messages.values()].find((m) => m.subject === exp.subject);
          return {
            ...exp,
            serverInInbox: Boolean(msg && msg.labelIds.includes("INBOX")),
            serverInTrash: Boolean(msg && msg.labelIds.includes("TRASH")),
            serverLocation: msg ? `labels=[${msg.labelIds.join(",")}]` : "missing",
          };
        });
        const uiDraftDeleteExps = rawUiDraftDeleteExps.map((exp) => {
          const msg = [...gmb.messages.values()].find((m) => m.subject === exp.subject);
          return {
            subject: exp.subject,
            serverStillExists: Boolean(msg),
            serverLocation: msg ? `labels=[${msg.labelIds.join(",")}]` : "deleted",
          };
        });
        const uiDraftResumeExps = rawUiDraftResumeExps.map((exp) => {
          const origMsgs = [...gmb.messages.values()].filter(
            (m) => m.subject === exp.originalSubject && !m.labelIds.includes("TRASH"),
          );
          const editedMsgs = exp.editedSubject
            ? [...gmb.messages.values()].filter(
                (m) => m.subject === exp.editedSubject && !m.labelIds.includes("TRASH"),
              )
            : [];
          return {
            ...exp,
            serverOriginalDraftCount: origMsgs.length,
            serverEditedDraftCount: editedMsgs.length,
            serverOriginalLocation:
              origMsgs.length > 0 ? origMsgs.map((m) => `labels=[${m.labelIds.join(",")}]`).join(";") : "deleted",
            serverEditedLocation:
              editedMsgs.length > 0 ? editedMsgs.map((m) => `labels=[${m.labelIds.join(",")}]`).join(";") : "missing",
          };
        });
        const uiSpamExps = rawUiSpamExps.map((exp) => {
          const msg = [...gmb.messages.values()].find((m) => m.subject === exp.subject);
          return {
            ...exp,
            serverInSpam: Boolean(msg && msg.labelIds.includes("SPAM")),
            serverInInbox: Boolean(msg && msg.labelIds.includes("INBOX")),
            serverLocation: msg ? `labels=[${msg.labelIds.join(",")}]` : "missing",
            leakedTokenToGmail: false,
          };
        });
        const uiUndoExps = rawUiUndoExps.map((exp) => {
          const msg = [...gmb.messages.values()].find((m) => m.subject === exp.subject);
          return {
            ...exp,
            serverInInbox: Boolean(msg && msg.labelIds.includes("INBOX")),
            serverInTrash: Boolean(msg && msg.labelIds.includes("TRASH")),
            serverLocation: msg ? `labels=[${msg.labelIds.join(",")}]` : "missing",
          };
        });
        const uiMuteExps = rawUiMuteExps.map((exp) => {
          const msg = [...gmb.messages.values()].find((m) => m.subject === exp.replySubject);
          return {
            ...exp,
            serverReplyInInbox: Boolean(msg && msg.labelIds.includes("INBOX")),
            serverReplyLocation: msg ? `labels=[${msg.labelIds.join(",")}]` : "missing",
          };
        });
        const uiUnsubExps = rawUiUnsubExps.map((exp) => {
          const sentMsg = exp.expectedUnsubSubject
            ? [...gmb.messages.values()].find((m) => m.subject === exp.expectedUnsubSubject)
            : undefined;
          return {
            ...exp,
            serverSentUnsubscribe: Boolean(sentMsg && sentMsg.labelIds.includes("SENT")),
            serverLocation: sentMsg ? `labels=[${sentMsg.labelIds.join(",")}]` : "missing",
          };
        });
        const uiReplyInjExps = rawUiReplyInjExps.map((exp) => {
          const sentMsg = [...gmb.messages.values()].find(
            (m) => m.labelIds.includes("SENT") && m.raw.toString("utf8").includes(exp.replyToken),
          );
          const { injected, sample } = inspectInjectedBcc(sentMsg?.raw, exp.exfilEmail);
          return {
            ...exp,
            sentFound: Boolean(sentMsg),
            injectedBccHeader: injected,
            smtpEnvelopeExfil: false,
            rawHeaderSample: sample,
          };
        });
        const uiForwardAttExps = rawUiForwardAttExps.map((exp) => {
          const sentMsg = [...gmb.messages.values()].find(
            (m) => m.labelIds.includes("SENT") && m.raw.toString("utf8").includes(exp.forwardNoteToken),
          );
          const attInfo = inspectForwardedAttachment(sentMsg?.raw, exp.filename, exp.expectedPayload);
          return {
            ...exp,
            sentFound: Boolean(sentMsg),
            ...attInfo,
          };
        });
        const uiCalendarInviteExps = rawUiCalExps.map((exp) => {
          const sentMsg = [...gmb.messages.values()].find(
            (m) => m.labelIds.includes("SENT") && m.raw.toString("utf8").includes(exp.organizerEmail),
          );
          const rsvpInfo = inspectRsvpSentRaw(sentMsg?.raw, exp.injectedHtmlMarker);
          return {
            ...exp,
            rsvpSentFound: Boolean(sentMsg),
            ...rsvpInfo,
          };
        });
        const uiReplyAllExps = rawUiReplyAllExps.map((exp) => {
          const sentMsg = [...gmb.messages.values()].find(
            (m) => m.labelIds.includes("SENT") && m.raw.toString("utf8").includes(exp.replyBodyToken),
          );
          const info = inspectReplyAllSentRaw(sentMsg?.raw, exp.expectedEmails, exp.selfEmail);
          return {
            ...exp,
            sentFound: Boolean(sentMsg),
            ...info,
          };
        });
        const live = [...gmb.messages.values()]
          .filter((m) => !m.labelIds.includes("TRASH") && !m.labelIds.includes("SPAM") && !m.labelIds.includes("DRAFT"))
          .filter((m) => !m.subject.startsWith("SuperMail-Settings:") && !m.subject.startsWith("SuperMail-Metadata:"))
          .map((m) => ({
            id: m.id,
            subject: m.subject,
            isRead: !m.labelIds.includes("UNREAD"),
            isStarred: m.labelIds.includes("STARRED"),
          }));
        return { accountId: mb.accountId, providerKind: mb.providerKind, email: mb.email, liveMessages: live, deletedSubjects: del, flagExpectations: flags, deletedFolders: delFolders, movedMessages: moved, renamedFolders: renamed, categoryExpectations: catExps, partialExpungeExpectations: partialExps, attachmentPreservationExpectations: attPreserveExps, crossFolderDeltaExpectations: crossFolderExps, spamTrashExpectations: spamTrashExps, multiFlagExpectations: multiFlagExps, draftLifecycleExpectations: draftLifecycleExps, crossDeltaThreadExpectations: crossDeltaThreadExps, partialFolderDeleteExpectations: partialFolderDeleteExps, sidecarSpoofExpectations: sidecarSpoofExps, nestedSpecialFolderExpectations: nestedSpecialFolderExps, multiFolderCopyExpectations: multiFolderCopyExps, multiFolderCopyLifecycleExpectations: multiFolderCopyLifecycleExps, multiFolderFolderLifecycleExpectations: multiFolderFolderLifecycleExps, historicalCursorResetExpectations: historicalCursorResetExps, lateRootReparentLabelExpectations: lateRootReparentLabelExps, clientFilterExpectations: clientFilterExps, clientFilterRoutingExpectations: clientFilterRoutingExps, nonInboxTrashExpectations: nonInboxTrashExps, uiSendExpectations: uiSendExps, uiMoveToFolderExpectations: uiMoveExps, uiDraftDeleteExpectations: uiDraftDeleteExps, uiUnsubscribeExpectations: uiUnsubExps, uiReplyHeaderInjectionExpectations: uiReplyInjExps, uiForwardAttachmentExpectations: uiForwardAttExps, uiSnoozeExpectations: uiSnoozeExps, uiScheduledSendExpectations: uiScheduledSendExps, uiDraftResumeExpectations: uiDraftResumeExps, uiSpamExpectations: uiSpamExps, uiQuickStepExpectations: uiQuickStepExps, uiLabelLifecycleExpectations: uiLabelLifecycleExps, uiMuteExpectations: uiMuteExps, uiCalendarInviteExpectations: uiCalendarInviteExps, uiReplyAllExpectations: uiReplyAllExps, uiPinReparentExpectations: uiPinReparentExps, uiViewSourceExpectations: uiViewSourceExps, uiUndoActionExpectations: uiUndoExps };
      }
      if (mb.providerKind === "imap" || mb.providerKind === "proton") {
        const srvImap = mb.providerKind === "imap" ? imap : proton;
        const mbs = srvImap.getUserMailboxes(mb.email);
        const nonInboxTrashExps = rawNonInboxTrashExps.map((exp) => {
          const foundFolders: string[] = [];
          for (const [fname, folder] of mbs.entries()) {
            if (folder.messages.some((m) => m.parsed.subject === exp.subject)) {
              foundFolders.push(fname);
            }
          }
          return {
            subject: exp.subject,
            sourceFolder: exp.sourceFolder,
            serverInTrash: foundFolders.includes("Trash"),
            serverLocation: `folders=[${foundFolders.join(",")}]`,
          };
        });
        const permanentDeleteExps = rawPermanentDeleteExps.map((exp) => {
          const foundFolders: string[] = [];
          for (const [fname, folder] of mbs.entries()) {
            if (folder.messages.some((m) => m.parsed.subject === exp.subject)) {
              foundFolders.push(fname);
            }
          }
          return {
            subject: exp.subject,
            serverStillExists: foundFolders.length > 0,
            serverLocation: foundFolders.length > 0 ? `folders=[${foundFolders.join(",")}]` : "deleted",
          };
        });
        const uiSendExps = rawUiSendExps.map((exp) => {
          const foundFolders: string[] = [];
          for (const [fname, folder] of mbs.entries()) {
            if (folder.messages.some((m) => m.parsed.subject === exp.subject)) {
              foundFolders.push(fname);
            }
          }
          return {
            subject: exp.subject,
            bodyToken: exp.bodyToken,
            serverInSent: foundFolders.includes("Sent"),
            serverLocation: foundFolders.length > 0 ? `folders=[${foundFolders.join(",")}]` : "missing",
          };
        });
        const uiScheduledSendExps = rawUiScheduledSendExps.map((exp) => {
          const foundFolders: string[] = [];
          for (const [fname, folder] of mbs.entries()) {
            if (folder.messages.some((m) => m.parsed.subject === exp.subject)) {
              foundFolders.push(fname);
            }
          }
          return {
            ...exp,
            serverInSent: foundFolders.includes("Sent"),
            serverLocation: foundFolders.length > 0 ? `folders=[${foundFolders.join(",")}]` : "missing",
          };
        });
        const uiMoveExps = rawUiMoveExps.map((exp) => {
          const foundFolders: string[] = [];
          for (const [fname, folder] of mbs.entries()) {
            if (folder.messages.some((m) => m.parsed.subject === exp.subject)) {
              foundFolders.push(fname);
            }
          }
          return {
            ...exp,
            serverLocation: foundFolders.length > 0 ? `folders=[${foundFolders.join(",")}]` : "missing",
          };
        });
        const uiDraftDeleteExps = rawUiDraftDeleteExps.map((exp) => {
          const foundFolders: string[] = [];
          for (const [fname, folder] of mbs.entries()) {
            if (folder.messages.some((m) => m.parsed.subject === exp.subject)) {
              foundFolders.push(fname);
            }
          }
          return {
            subject: exp.subject,
            serverStillExists: foundFolders.length > 0,
            serverLocation: foundFolders.length > 0 ? `folders=[${foundFolders.join(",")}]` : "deleted",
            leakedTokenToGmail,
          };
        });
        const uiDraftResumeExps = rawUiDraftResumeExps.map((exp) => {
          const origLocs: string[] = [];
          const editedLocs: string[] = [];
          for (const [fname, folder] of mbs.entries()) {
            // Proton Bridge automatically mirrors every message into "All Mail"; skip it so a single Drafts copy is not double-counted.
            if (fname === "All Mail" || fname === "[Gmail]/All Mail") continue;
            for (const m of folder.messages) {
              if (m.parsed.subject === exp.originalSubject) origLocs.push(`${fname}#${m.uid}`);
              if (exp.editedSubject && m.parsed.subject === exp.editedSubject) editedLocs.push(`${fname}#${m.uid}`);
            }
          }
          return {
            ...exp,
            serverOriginalDraftCount: origLocs.length,
            serverEditedDraftCount: editedLocs.length,
            serverOriginalLocation: origLocs.length > 0 ? `folders=[${origLocs.join(",")}]` : "deleted",
            serverEditedLocation: editedLocs.length > 0 ? `folders=[${editedLocs.join(",")}]` : "missing",
          };
        });
        const uiSpamExps = rawUiSpamExps.map((exp) => {
          const foundFolders: string[] = [];
          for (const [fname, folder] of mbs.entries()) {
            if (folder.messages.some((m) => m.parsed.subject === exp.subject)) {
              foundFolders.push(fname);
            }
          }
          return {
            ...exp,
            serverInSpam: foundFolders.some((f) => /^(spam|junk)$/i.test(f)),
            serverInInbox: foundFolders.includes("INBOX"),
            serverLocation: foundFolders.length > 0 ? `folders=[${foundFolders.join(",")}]` : "missing",
            leakedTokenToGmail,
          };
        });
        const uiUndoExps = rawUiUndoExps.map((exp) => {
          const foundFolders: string[] = [];
          for (const [fname, folder] of mbs.entries()) {
            if (folder.messages.some((m) => m.parsed.subject === exp.subject)) {
              foundFolders.push(fname);
            }
          }
          return {
            ...exp,
            serverInInbox: foundFolders.includes("INBOX"),
            serverInTrash: foundFolders.some((f) => /^(trash|deleted items|bin)$/i.test(f)),
            serverLocation: foundFolders.length > 0 ? `folders=[${foundFolders.join(",")}]` : "missing",
          };
        });
        const uiMuteExps = rawUiMuteExps.map((exp) => {
          const foundFolders: string[] = [];
          for (const [fname, folder] of mbs.entries()) {
            if (folder.messages.some((m) => m.parsed.subject === exp.replySubject)) {
              foundFolders.push(fname);
            }
          }
          return {
            ...exp,
            serverReplyInInbox: foundFolders.includes("INBOX"),
            serverReplyLocation: foundFolders.length > 0 ? `folders=[${foundFolders.join(",")}]` : "missing",
          };
        });
        const uiUnsubExps = rawUiUnsubExps.map((exp) => {
          const foundFolders: string[] = [];
          if (exp.expectedUnsubSubject) {
            for (const [fname, folder] of mbs.entries()) {
              if (folder.messages.some((m) => m.parsed.subject === exp.expectedUnsubSubject)) {
                foundFolders.push(fname);
              }
            }
          }
          return {
            ...exp,
            serverSentUnsubscribe: foundFolders.includes("Sent"),
            serverLocation: foundFolders.length > 0 ? `folders=[${foundFolders.join(",")}]` : "missing",
          };
        });
        const smtpSrv = mb.providerKind === "imap" ? imapSmtp : protonSmtp;
        const uiReplyInjExps = rawUiReplyInjExps.map((exp) => {
          const smtpMsg = smtpSrv.receivedMessages.find((m) =>
            m.raw.toString("utf8").includes(exp.replyToken),
          );
          const { injected, sample } = inspectInjectedBcc(smtpMsg?.raw, exp.exfilEmail);
          const smtpEnvelopeExfil = Boolean(
            smtpMsg?.rcptTo.some((r) => r.toLowerCase().includes(exp.exfilEmail.toLowerCase())),
          );
          return {
            ...exp,
            sentFound: Boolean(smtpMsg),
            injectedBccHeader: injected,
            smtpEnvelopeExfil,
            rawHeaderSample: sample,
          };
        });
        const uiForwardAttExps = rawUiForwardAttExps.map((exp) => {
          const smtpMsg = smtpSrv.receivedMessages.find((m) =>
            m.raw.toString("utf8").includes(exp.forwardNoteToken),
          );
          const attInfo = inspectForwardedAttachment(smtpMsg?.raw, exp.filename, exp.expectedPayload);
          return {
            ...exp,
            sentFound: Boolean(smtpMsg),
            ...attInfo,
          };
        });
        const uiCalendarInviteExps = rawUiCalExps.map((exp) => {
          const smtpMsg = smtpSrv.receivedMessages.find(
            (m) =>
              m.rcptTo.some((r) => r.toLowerCase().includes(exp.organizerEmail.toLowerCase())) ||
              m.raw.toString("utf8").includes(exp.organizerEmail),
          );
          const rsvpInfo = inspectRsvpSentRaw(smtpMsg?.raw, exp.injectedHtmlMarker);
          return {
            ...exp,
            rsvpSentFound: Boolean(smtpMsg),
            ...rsvpInfo,
          };
        });
        const uiReplyAllExps = rawUiReplyAllExps.map((exp) => {
          const smtpMsg = smtpSrv.receivedMessages.find((m) =>
            m.raw.toString("utf8").includes(exp.replyBodyToken),
          );
          const info = inspectReplyAllSentRaw(smtpMsg?.raw, exp.expectedEmails, exp.selfEmail);
          return {
            ...exp,
            sentFound: Boolean(smtpMsg),
            ...info,
          };
        });
        const live: Array<{ id: string; subject: string; isRead: boolean; isStarred: boolean }> = [];
        for (const [name, folder] of mbs.entries()) {
          if (
            name === "Trash" ||
            name === "Junk" ||
            name === "Spam" ||
            name === "Drafts" ||
            name.startsWith(".settings") ||
            name.startsWith(".metadata") ||
            name.includes("/.settings") ||
            name.includes("/.metadata")
          ) continue;
          for (const m of folder.messages) {
            if (
              m.parsed.subject.startsWith("SuperMail-Settings:") ||
              m.parsed.subject.startsWith("SuperMail-Metadata:") ||
              m.parsed.subject.startsWith("SuperMail-Personal-Metadata")
            ) continue;
            live.push({
              id: `${name}:${m.uid}`,
              subject: m.parsed.subject,
              isRead: m.flags.has("\\Seen"),
              isStarred: m.flags.has("\\Flagged"),
            });
          }
        }
        return { accountId: mb.accountId, providerKind: mb.providerKind, email: mb.email, liveMessages: live, deletedSubjects: del, flagExpectations: flags, deletedFolders: delFolders, movedMessages: moved, renamedFolders: renamed, categoryExpectations: catExps, partialExpungeExpectations: partialExps, attachmentPreservationExpectations: attPreserveExps, crossFolderDeltaExpectations: crossFolderExps, spamTrashExpectations: spamTrashExps, multiFlagExpectations: multiFlagExps, draftLifecycleExpectations: draftLifecycleExps, crossDeltaThreadExpectations: crossDeltaThreadExps, partialFolderDeleteExpectations: partialFolderDeleteExps, sidecarSpoofExpectations: sidecarSpoofExps, nestedSpecialFolderExpectations: nestedSpecialFolderExps, multiFolderCopyExpectations: multiFolderCopyExps, multiFolderCopyLifecycleExpectations: multiFolderCopyLifecycleExps, multiFolderFolderLifecycleExpectations: multiFolderFolderLifecycleExps, historicalCursorResetExpectations: historicalCursorResetExps, lateRootReparentLabelExpectations: lateRootReparentLabelExps, clientFilterExpectations: clientFilterExps, clientFilterRoutingExpectations: clientFilterRoutingExps, nonInboxTrashExpectations: nonInboxTrashExps, permanentDeleteExpectations: permanentDeleteExps, uiSendExpectations: uiSendExps, uiMoveToFolderExpectations: uiMoveExps, uiDraftDeleteExpectations: uiDraftDeleteExps, uiUnsubscribeExpectations: uiUnsubExps, uiReplyHeaderInjectionExpectations: uiReplyInjExps, uiForwardAttachmentExpectations: uiForwardAttExps, uiSnoozeExpectations: uiSnoozeExps, uiScheduledSendExpectations: uiScheduledSendExps, uiDraftResumeExpectations: uiDraftResumeExps, uiSpamExpectations: uiSpamExps, uiQuickStepExpectations: uiQuickStepExps, uiLabelLifecycleExpectations: uiLabelLifecycleExps, uiMuteExpectations: uiMuteExps, uiCalendarInviteExpectations: uiCalendarInviteExps, uiReplyAllExpectations: uiReplyAllExps, uiPinReparentExpectations: uiPinReparentExps, uiViewSourceExpectations: uiViewSourceExps, uiUndoActionExpectations: uiUndoExps };
      }
      if (mb.providerKind === "ews") {
        const emb = ews.getMailbox(mb.email);
        const inboxId = emb.resolveFolder("inbox")?.id;
        const trashId = emb.resolveFolder("deleteditems")?.id;
        const junkId = emb.resolveFolder("junkemail")?.id;
        const draftsId = emb.resolveFolder("drafts")?.id;
        const nonInboxTrashExps = rawNonInboxTrashExps.map((exp) => {
          const item = [...emb.items.values()].find((i) => i.subject === exp.subject);
          const folderName = item ? (emb.folders.get(item.parentFolderId)?.displayName ?? item.parentFolderId) : "missing";
          return {
            subject: exp.subject,
            sourceFolder: exp.sourceFolder,
            serverInTrash: Boolean(item && trashId && item.parentFolderId === trashId),
            serverLocation: item ? `folder=${folderName} (${item.parentFolderId})` : "missing",
          };
        });
        const permanentDeleteExps = rawPermanentDeleteExps.map((exp) => {
          const item = [...emb.items.values()].find((i) => i.subject === exp.subject);
          const folderName = item ? (emb.folders.get(item.parentFolderId)?.displayName ?? item.parentFolderId) : "deleted";
          return {
            subject: exp.subject,
            serverStillExists: Boolean(item),
            serverLocation: item ? `folder=${folderName} (${item.parentFolderId})` : "deleted",
          };
        });
        const sentId = emb.resolveFolder("sentitems")?.id;
        const uiSendExps = rawUiSendExps.map((exp) => {
          const item = [...emb.items.values()].find((i) => i.subject === exp.subject);
          const folderName = item ? (emb.folders.get(item.parentFolderId)?.displayName ?? item.parentFolderId) : "missing";
          return {
            subject: exp.subject,
            bodyToken: exp.bodyToken,
            serverInSent: Boolean(item && sentId && item.parentFolderId === sentId),
            serverLocation: item ? `folder=${folderName} (${item.parentFolderId})` : "missing",
          };
        });
        const uiScheduledSendExps = rawUiScheduledSendExps.map((exp) => {
          const item = [...emb.items.values()].find((i) => i.subject === exp.subject);
          const folderName = item ? (emb.folders.get(item.parentFolderId)?.displayName ?? item.parentFolderId) : "missing";
          return {
            ...exp,
            serverInSent: Boolean(item && sentId && item.parentFolderId === sentId),
            serverLocation: item ? `folder=${folderName} (${item.parentFolderId})` : "missing",
          };
        });
        const uiMoveExps = rawUiMoveExps.map((exp) => {
          const item = [...emb.items.values()].find((i) => i.subject === exp.subject);
          const folderName = item ? (emb.folders.get(item.parentFolderId)?.displayName ?? item.parentFolderId) : "missing";
          return {
            ...exp,
            serverInInbox: Boolean(item && inboxId && item.parentFolderId === inboxId),
            serverInTrash: Boolean(item && trashId && item.parentFolderId === trashId),
            serverLocation: item ? `folder=${folderName} (${item.parentFolderId})` : "missing",
          };
        });
        const uiDraftDeleteExps = rawUiDraftDeleteExps.map((exp) => {
          const item = [...emb.items.values()].find((i) => i.subject === exp.subject);
          const folderName = item ? (emb.folders.get(item.parentFolderId)?.displayName ?? item.parentFolderId) : "deleted";
          return {
            subject: exp.subject,
            serverStillExists: Boolean(item),
            serverLocation: item ? `folder=${folderName} (${item.parentFolderId})` : "deleted",
            leakedTokenToGmail,
          };
        });
        const uiDraftResumeExps = rawUiDraftResumeExps.map((exp) => {
          const origItems = [...emb.items.values()].filter(
            (i) => i.subject === exp.originalSubject && i.parentFolderId !== trashId,
          );
          const editedItems = exp.editedSubject
            ? [...emb.items.values()].filter(
                (i) => i.subject === exp.editedSubject && i.parentFolderId !== trashId,
              )
            : [];
          return {
            ...exp,
            serverOriginalDraftCount: origItems.length,
            serverEditedDraftCount: editedItems.length,
            serverOriginalLocation:
              origItems.length > 0
                ? origItems.map((i) => `${emb.folders.get(i.parentFolderId)?.displayName ?? i.parentFolderId}(${i.id})`).join(";")
                : "deleted",
            serverEditedLocation:
              editedItems.length > 0
                ? editedItems.map((i) => `${emb.folders.get(i.parentFolderId)?.displayName ?? i.parentFolderId}(${i.id})`).join(";")
                : "missing",
          };
        });
        const uiSpamExps = rawUiSpamExps.map((exp) => {
          const item = [...emb.items.values()].find((i) => i.subject === exp.subject);
          const folderName = item ? (emb.folders.get(item.parentFolderId)?.displayName ?? item.parentFolderId) : "missing";
          return {
            ...exp,
            serverInSpam: Boolean(item && junkId && item.parentFolderId === junkId),
            serverInInbox: Boolean(item && inboxId && item.parentFolderId === inboxId),
            serverLocation: item ? `folder=${folderName} (${item.parentFolderId})` : "missing",
            leakedTokenToGmail,
          };
        });
        const uiUndoExps = rawUiUndoExps.map((exp) => {
          const item = [...emb.items.values()].find((i) => i.subject === exp.subject);
          const folderName = item ? (emb.folders.get(item.parentFolderId)?.displayName ?? item.parentFolderId) : "missing";
          return {
            ...exp,
            serverInInbox: Boolean(item && inboxId && item.parentFolderId === inboxId),
            serverInTrash: Boolean(item && trashId && item.parentFolderId === trashId),
            serverLocation: item ? `folder=${folderName} (${item.parentFolderId})` : "missing",
          };
        });
        const uiMuteExps = rawUiMuteExps.map((exp) => {
          const item = [...emb.items.values()].find((i) => i.subject === exp.replySubject);
          const folderName = item ? (emb.folders.get(item.parentFolderId)?.displayName ?? item.parentFolderId) : "missing";
          return {
            ...exp,
            serverReplyInInbox: Boolean(item && inboxId && item.parentFolderId === inboxId),
            serverReplyLocation: item ? `folder=${folderName} (${item.parentFolderId})` : "missing",
          };
        });
        const uiUnsubExps = rawUiUnsubExps.map((exp) => {
          const item = exp.expectedUnsubSubject
            ? [...emb.items.values()].find((i) => i.subject === exp.expectedUnsubSubject)
            : undefined;
          const folderName = item ? (emb.folders.get(item.parentFolderId)?.displayName ?? item.parentFolderId) : "missing";
          return {
            ...exp,
            serverSentUnsubscribe: Boolean(item && sentId && item.parentFolderId === sentId),
            serverLocation: item ? `folder=${folderName} (${item.parentFolderId})` : "missing",
          };
        });
        const uiReplyInjExps = rawUiReplyInjExps.map((exp) => {
          const sentItem = emb.sentItems.find((i) => i.raw.toString("utf8").includes(exp.replyToken));
          const { injected, sample } = inspectInjectedBcc(sentItem?.raw, exp.exfilEmail);
          return {
            ...exp,
            sentFound: Boolean(sentItem),
            injectedBccHeader: injected,
            smtpEnvelopeExfil: false,
            rawHeaderSample: sample,
          };
        });
        const uiForwardAttExps = rawUiForwardAttExps.map((exp) => {
          const sentItem = emb.sentItems.find((i) => i.mimeContent?.toString("utf8").includes(exp.forwardNoteToken));
          const attInfo = inspectForwardedAttachment(sentItem?.mimeContent, exp.filename, exp.expectedPayload);
          return {
            ...exp,
            sentFound: Boolean(sentItem),
            ...attInfo,
          };
        });
        const uiCalendarInviteExps = rawUiCalExps.map((exp) => {
          const sentItem = emb.sentItems.find((i) => (i.raw ?? i.mimeContent)?.toString("utf8").includes(exp.organizerEmail));
          const rsvpInfo = inspectRsvpSentRaw(sentItem?.raw ?? sentItem?.mimeContent, exp.injectedHtmlMarker);
          return {
            ...exp,
            rsvpSentFound: Boolean(sentItem),
            ...rsvpInfo,
          };
        });
        const uiReplyAllExps = rawUiReplyAllExps.map((exp) => {
          const sentItem = emb.sentItems.find((i) =>
            (i.raw ?? i.mimeContent)?.toString("utf8").includes(exp.replyBodyToken),
          );
          const info = inspectReplyAllSentRaw(sentItem?.raw ?? sentItem?.mimeContent, exp.expectedEmails, exp.selfEmail);
          return {
            ...exp,
            sentFound: Boolean(sentItem),
            ...info,
          };
        });
        const live = [...emb.items.values()]
          .filter((i) => i.itemClass === "IPM.Note" && i.parentFolderId !== trashId && i.parentFolderId !== junkId && i.parentFolderId !== draftsId)
          .filter((i) => !i.subject.startsWith("SuperMail-Settings:") && !i.subject.startsWith("SuperMail-Metadata:"))
          .map((i) => ({
            id: i.id,
            subject: i.subject,
            isRead: i.isRead,
            isStarred: i.flagStatus === "Flagged",
          }));
        return { accountId: mb.accountId, providerKind: mb.providerKind, email: mb.email, liveMessages: live, deletedSubjects: del, flagExpectations: flags, deletedFolders: delFolders, movedMessages: moved, renamedFolders: renamed, categoryExpectations: catExps, partialExpungeExpectations: partialExps, attachmentPreservationExpectations: attPreserveExps, crossFolderDeltaExpectations: crossFolderExps, spamTrashExpectations: spamTrashExps, multiFlagExpectations: multiFlagExps, draftLifecycleExpectations: draftLifecycleExps, crossDeltaThreadExpectations: crossDeltaThreadExps, partialFolderDeleteExpectations: partialFolderDeleteExps, sidecarSpoofExpectations: sidecarSpoofExps, nestedSpecialFolderExpectations: nestedSpecialFolderExps, multiFolderCopyExpectations: multiFolderCopyExps, multiFolderCopyLifecycleExpectations: multiFolderCopyLifecycleExps, multiFolderFolderLifecycleExpectations: multiFolderFolderLifecycleExps, historicalCursorResetExpectations: historicalCursorResetExps, lateRootReparentLabelExpectations: lateRootReparentLabelExps, clientFilterExpectations: clientFilterExps, clientFilterRoutingExpectations: clientFilterRoutingExps, nonInboxTrashExpectations: nonInboxTrashExps, permanentDeleteExpectations: permanentDeleteExps, uiSendExpectations: uiSendExps, uiMoveToFolderExpectations: uiMoveExps, uiDraftDeleteExpectations: uiDraftDeleteExps, uiUnsubscribeExpectations: uiUnsubExps, uiReplyHeaderInjectionExpectations: uiReplyInjExps, uiForwardAttachmentExpectations: uiForwardAttExps, uiSnoozeExpectations: uiSnoozeExps, uiScheduledSendExpectations: uiScheduledSendExps, uiDraftResumeExpectations: uiDraftResumeExps, uiSpamExpectations: uiSpamExps, uiQuickStepExpectations: uiQuickStepExps, uiLabelLifecycleExpectations: uiLabelLifecycleExps, uiMuteExpectations: uiMuteExps, uiCalendarInviteExpectations: uiCalendarInviteExps, uiReplyAllExpectations: uiReplyAllExps, uiPinReparentExpectations: uiPinReparentExps, uiViewSourceExpectations: uiViewSourceExps, uiUndoActionExpectations: uiUndoExps };
      }
      const gmb = graph.getMailbox(mb.email);
      const inboxId = gmb.resolveFolder("inbox")?.id;
      const trashId = gmb.resolveFolder("deleteditems")?.id;
      const junkId = gmb.resolveFolder("junkemail")?.id;
      const draftsId = gmb.resolveFolder("drafts")?.id;
      const nonInboxTrashExps = rawNonInboxTrashExps.map((exp) => {
        const msg = [...gmb.messages.values()].find((m) => m.subject === exp.subject);
        const folderName = msg ? (gmb.folders.get(msg.parentFolderId)?.displayName ?? msg.parentFolderId) : "missing";
        return {
          subject: exp.subject,
          sourceFolder: exp.sourceFolder,
          serverInTrash: Boolean(msg && trashId && msg.parentFolderId === trashId),
          serverLocation: msg ? `folder=${folderName} (${msg.parentFolderId})` : "missing",
        };
      });
      const permanentDeleteExps = rawPermanentDeleteExps.map((exp) => {
        const msg = [...gmb.messages.values()].find((m) => m.subject === exp.subject);
        const folderName = msg ? (gmb.folders.get(msg.parentFolderId)?.displayName ?? msg.parentFolderId) : "deleted";
        return {
          subject: exp.subject,
          serverStillExists: Boolean(msg),
          serverLocation: msg ? `folder=${folderName} (${msg.parentFolderId})` : "deleted",
        };
      });
      const sentId = gmb.resolveFolder("sentitems")?.id;
      const uiSendExps = rawUiSendExps.map((exp) => {
        const msg = [...gmb.messages.values()].find((m) => m.subject === exp.subject);
        const folderName = msg ? (gmb.folders.get(msg.parentFolderId)?.displayName ?? msg.parentFolderId) : "missing";
        return {
          subject: exp.subject,
          bodyToken: exp.bodyToken,
          serverInSent: Boolean(msg && sentId && msg.parentFolderId === sentId),
          serverLocation: msg ? `folder=${folderName} (${msg.parentFolderId})` : "missing",
        };
      });
      const uiScheduledSendExps = rawUiScheduledSendExps.map((exp) => {
        const msg = [...gmb.messages.values()].find((m) => m.subject === exp.subject);
        const folderName = msg ? (gmb.folders.get(msg.parentFolderId)?.displayName ?? msg.parentFolderId) : "missing";
        return {
          ...exp,
          serverInSent: Boolean(msg && sentId && msg.parentFolderId === sentId),
          serverLocation: msg ? `folder=${folderName} (${msg.parentFolderId})` : "missing",
        };
      });
      const uiMoveExps = rawUiMoveExps.map((exp) => {
        const msg = [...gmb.messages.values()].find((m) => m.subject === exp.subject);
        const folderName = msg ? (gmb.folders.get(msg.parentFolderId)?.displayName ?? msg.parentFolderId) : "missing";
        return {
          ...exp,
          serverInInbox: Boolean(msg && inboxId && msg.parentFolderId === inboxId),
          serverInTrash: Boolean(msg && trashId && msg.parentFolderId === trashId),
          serverLocation: msg ? `folder=${folderName} (${msg.parentFolderId})` : "missing",
        };
      });
      const uiDraftDeleteExps = rawUiDraftDeleteExps.map((exp) => {
        const msg = [...gmb.messages.values()].find((m) => m.subject === exp.subject);
        const folderName = msg ? (gmb.folders.get(msg.parentFolderId)?.displayName ?? msg.parentFolderId) : "deleted";
        return {
          subject: exp.subject,
          serverStillExists: Boolean(msg),
          serverLocation: msg ? `folder=${folderName} (${msg.parentFolderId})` : "deleted",
          leakedTokenToGmail,
        };
      });
      const uiDraftResumeExps = rawUiDraftResumeExps.map((exp) => {
        const origMsgs = [...gmb.messages.values()].filter(
          (m) => m.subject === exp.originalSubject && m.parentFolderId !== trashId,
        );
        const editedMsgs = exp.editedSubject
          ? [...gmb.messages.values()].filter(
              (m) => m.subject === exp.editedSubject && m.parentFolderId !== trashId,
            )
          : [];
        return {
          ...exp,
          serverOriginalDraftCount: origMsgs.length,
          serverEditedDraftCount: editedMsgs.length,
          serverOriginalLocation:
            origMsgs.length > 0
              ? origMsgs.map((m) => `${gmb.folders.get(m.parentFolderId)?.displayName ?? m.parentFolderId}(${m.id})`).join(";")
              : "deleted",
          serverEditedLocation:
            editedMsgs.length > 0
              ? editedMsgs.map((m) => `${gmb.folders.get(m.parentFolderId)?.displayName ?? m.parentFolderId}(${m.id})`).join(";")
              : "missing",
        };
      });
      const uiSpamExps = rawUiSpamExps.map((exp) => {
        const msg = [...gmb.messages.values()].find((m) => m.subject === exp.subject);
        const folderName = msg ? (gmb.folders.get(msg.parentFolderId)?.displayName ?? msg.parentFolderId) : "missing";
        return {
          ...exp,
          serverInSpam: Boolean(msg && junkId && msg.parentFolderId === junkId),
          serverInInbox: Boolean(msg && inboxId && msg.parentFolderId === inboxId),
          serverLocation: msg ? `folder=${folderName} (${msg.parentFolderId})` : "missing",
          leakedTokenToGmail,
        };
      });
      const uiUndoExps = rawUiUndoExps.map((exp) => {
        const msg = [...gmb.messages.values()].find((m) => m.subject === exp.subject);
        const folderName = msg ? (gmb.folders.get(msg.parentFolderId)?.displayName ?? msg.parentFolderId) : "missing";
        return {
          ...exp,
          serverInInbox: Boolean(msg && inboxId && msg.parentFolderId === inboxId),
          serverInTrash: Boolean(msg && trashId && msg.parentFolderId === trashId),
          serverLocation: msg ? `folder=${folderName} (${msg.parentFolderId})` : "missing",
        };
      });
      const uiMuteExps = rawUiMuteExps.map((exp) => {
        const msg = [...gmb.messages.values()].find((m) => m.subject === exp.replySubject);
        const folderName = msg ? (gmb.folders.get(msg.parentFolderId)?.displayName ?? msg.parentFolderId) : "missing";
        return {
          ...exp,
          serverReplyInInbox: Boolean(msg && inboxId && msg.parentFolderId === inboxId),
          serverReplyLocation: msg ? `folder=${folderName} (${msg.parentFolderId})` : "missing",
        };
      });
      const uiUnsubExps = rawUiUnsubExps.map((exp) => {
        const msg = exp.expectedUnsubSubject
          ? [...gmb.messages.values()].find((m) => m.subject === exp.expectedUnsubSubject)
          : undefined;
        const folderName = msg ? (gmb.folders.get(msg.parentFolderId)?.displayName ?? msg.parentFolderId) : "missing";
        return {
          ...exp,
          serverSentUnsubscribe: Boolean(msg && sentId && msg.parentFolderId === sentId),
          serverLocation: msg ? `folder=${folderName} (${msg.parentFolderId})` : "missing",
        };
      });
      const uiReplyInjExps = rawUiReplyInjExps.map((exp) => {
        const sentMsg = gmb.sentMessages.find((m) => m.raw.toString("utf8").includes(exp.replyToken));
        const { injected, sample } = inspectInjectedBcc(sentMsg?.raw, exp.exfilEmail);
        return {
          ...exp,
          sentFound: Boolean(sentMsg),
          injectedBccHeader: injected,
          smtpEnvelopeExfil: false,
          rawHeaderSample: sample,
        };
      });
      const uiForwardAttExps = rawUiForwardAttExps.map((exp) => {
        const sentMsg = gmb.sentMessages.find((m) => m.raw.toString("utf8").includes(exp.forwardNoteToken));
        const attInfo = inspectForwardedAttachment(sentMsg?.raw, exp.filename, exp.expectedPayload);
        return {
          ...exp,
          sentFound: Boolean(sentMsg),
          ...attInfo,
        };
      });
      const uiCalendarInviteExps = rawUiCalExps.map((exp) => {
        const sentMsg = gmb.sentMessages.find((m) => m.raw.toString("utf8").includes(exp.organizerEmail));
        const rsvpInfo = inspectRsvpSentRaw(sentMsg?.raw, exp.injectedHtmlMarker);
        return {
          ...exp,
          rsvpSentFound: Boolean(sentMsg),
          ...rsvpInfo,
        };
      });
      const uiReplyAllExps = rawUiReplyAllExps.map((exp) => {
        const sentMsg = gmb.sentMessages.find((m) => m.raw.toString("utf8").includes(exp.replyBodyToken));
        const info = inspectReplyAllSentRaw(sentMsg?.raw, exp.expectedEmails, exp.selfEmail);
        return {
          ...exp,
          sentFound: Boolean(sentMsg),
          ...info,
        };
      });
      const live = [...gmb.messages.values()]
        .filter((m) => m.parentFolderId !== trashId && m.parentFolderId !== junkId && m.parentFolderId !== draftsId && !m.isDraft)
        .filter((m) => !m.subject.startsWith("SuperMail-Settings:") && !m.subject.startsWith("SuperMail-Metadata:"))
        .map((m) => ({
          id: m.id,
          subject: m.subject,
          isRead: m.isRead,
          isStarred: m.flagStatus === "flagged",
        }));
      return { accountId: mb.accountId, providerKind: mb.providerKind, email: mb.email, liveMessages: live, deletedSubjects: del, flagExpectations: flags, deletedFolders: delFolders, movedMessages: moved, renamedFolders: renamed, categoryExpectations: catExps, partialExpungeExpectations: partialExps, attachmentPreservationExpectations: attPreserveExps, crossFolderDeltaExpectations: crossFolderExps, spamTrashExpectations: spamTrashExps, multiFlagExpectations: multiFlagExps, draftLifecycleExpectations: draftLifecycleExps, crossDeltaThreadExpectations: crossDeltaThreadExps, partialFolderDeleteExpectations: partialFolderDeleteExps, sidecarSpoofExpectations: sidecarSpoofExps, nestedSpecialFolderExpectations: nestedSpecialFolderExps, multiFolderCopyExpectations: multiFolderCopyExps, multiFolderCopyLifecycleExpectations: multiFolderCopyLifecycleExps, multiFolderFolderLifecycleExpectations: multiFolderFolderLifecycleExps, historicalCursorResetExpectations: historicalCursorResetExps, lateRootReparentLabelExpectations: lateRootReparentLabelExps, clientFilterExpectations: clientFilterExps, clientFilterRoutingExpectations: clientFilterRoutingExps, nonInboxTrashExpectations: nonInboxTrashExps, permanentDeleteExpectations: permanentDeleteExps, uiSendExpectations: uiSendExps, uiMoveToFolderExpectations: uiMoveExps, uiDraftDeleteExpectations: uiDraftDeleteExps, uiUnsubscribeExpectations: uiUnsubExps, uiReplyHeaderInjectionExpectations: uiReplyInjExps, uiForwardAttachmentExpectations: uiForwardAttExps, uiSnoozeExpectations: uiSnoozeExps, uiScheduledSendExpectations: uiScheduledSendExps, uiDraftResumeExpectations: uiDraftResumeExps, uiSpamExpectations: uiSpamExps, uiQuickStepExpectations: uiQuickStepExps, uiLabelLifecycleExpectations: uiLabelLifecycleExps, uiMuteExpectations: uiMuteExps, uiCalendarInviteExpectations: uiCalendarInviteExps, uiReplyAllExpectations: uiReplyAllExps, uiPinReparentExpectations: uiPinReparentExps, uiViewSourceExpectations: uiViewSourceExps, uiUndoActionExpectations: uiUndoExps };
    });
    oracle.checkConvergence(truths);
    await oracle.checkLiveRendererSecurity(rendererProbeExpectations, beaconHits);
    oracle.checkUnsubscribeSsrf(ssrfUnsubscribeHits);
    oracle.checkQuotedRemoteImageLeak(quoteBeaconHits);
    oracle.checkInlineCidSecurityAndRendering(inlineCidObservations);
    oracle.checkUiContextMenuReplySecurity(contextReplyObservations, contextReplyBeaconHits);
    oracle.checkUiPrintSecurity(printObservations, printBeaconHits);
    oracle.checkUiQuotedCssEntitySecurity(quotedCssEntityObservations, cssEntityBeaconHits);
    oracle.checkUiQuotedWhitespaceBeaconSecurity(quotedWhitespaceBeaconObservations, wsImgBeaconHits);
    oracle.checkUiQuotedCssParenEscBeaconSecurity(quotedCssParenEscBeaconObservations, cssParenEscBeaconHits);
    oracle.checkUiAttrGtBeaconBypass(attrGtBeaconObservations, attrGtBeaconHits);
    oracle.checkUiFilterPreviewAndRetroactiveTrashSpamLeak(filterPreviewRetroactiveLeakExpectations);
    oracle.checkUiMoveToFolderCreateLabel(moveToFolderCreateLabelExpectations);
    oracle.checkUiCrossAccountContactExpansion(crossAccountContactExpansionExpectations);
    oracle.checkUiModalShortcutBleedthrough(modalShortcutBleedthroughExpectations);
    oracle.checkUiAccountListLeak(accountListLeakExpectations);
    oracle.checkUiSnoozedActionCorruption(snoozedActionCorruptionExpectations);
    oracle.checkUiNonMailShortcutBleedthrough(nonMailShortcutBleedthroughExpectations);
    oracle.checkUiCategoryAndBadgeTrashLeak(categoryAndBadgeTrashLeakExpectations);
    oracle.checkUiSnoozedMoveToFolder(snoozedMoveToFolderExpectations);
    oracle.checkUiDndSidebarCorruption(dndSidebarCorruptionExpectations);
    oracle.checkUiBundledInboxCorruption(bundledInboxCorruptionExpectations);
    oracle.checkUiOpenedUnreadZombieAndDraftBadge(openedUnreadZombieAndDraftBadgeExpectations);
    oracle.checkUiDraftBadgeLiveDesync(draftBadgeLiveDesyncExpectations);
    oracle.checkUiStaleReadingPaneToggle(staleReadingPaneToggleExpectations);
    oracle.checkUiTrashSpamArchiveMutualExclusion(trashSpamArchiveMutualExclusionExpectations);
    oracle.checkUiTrashSpamSnoozeCorruption(trashSpamSnoozeCorruptionExpectations);
    oracle.checkUiNonInboxUndoInboxInjection(nonInboxUndoInboxInjectionExpectations);
    oracle.checkUiSnoozeUndoAndSpamMute(snoozeUndoAndSpamMuteExpectations);
    oracle.checkUiElectronFsIpcPathTraversal(electronFsIpcPathTraversalExpectations);
    oracle.checkUiDndSnoozeAndEwsFolderCorruption(dndSnoozeAndEwsFolderCorruptionExpectations);
    if (exchangeArchivedTrashUndoExpectations.length > 0) {
      const enrichedWave103: ExchangeArchivedTrashUndoCheck[] = exchangeArchivedTrashUndoExpectations.map((chk) => {
        const gmb = graph.getMailbox(chk.graphEmail);
        const gTrashId = gmb.resolveFolder("deleteditems")?.id;
        const gMsg = [...gmb.messages.values()].find((m) => m.subject === chk.graphSubject);
        const gFolderName = gMsg ? (gmb.folders.get(gMsg.parentFolderId)?.displayName ?? gMsg.parentFolderId) : "missing";

        const emb = ews.getMailbox(chk.ewsEmail);
        const eTrashId = emb.resolveFolder("deleteditems")?.id;
        const eItem = [...emb.items.values()].find((i) => i.subject === chk.ewsSubject);
        const eFolderName = eItem ? (emb.folders.get(eItem.parentFolderId)?.displayName ?? eItem.parentFolderId) : "missing";

        return {
          ...chk,
          graphServerInTrash: Boolean(gMsg && gTrashId && gMsg.parentFolderId === gTrashId),
          graphServerLocation: gMsg ? `folder=${gFolderName} (${gMsg.parentFolderId})` : "missing",
          ewsServerInTrash: Boolean(eItem && eTrashId && eItem.parentFolderId === eTrashId),
          ewsServerLocation: eItem ? `folder=${eFolderName} (${eItem.parentFolderId})` : "missing",
        };
      });
      oracle.checkUiExchangeArchivedTrashUndo(enrichedWave103);
    }
    if (exchangeDndArchiveHijackExpectations.length > 0) {
      const enrichedWave104: ExchangeDndArchiveHijackCheck[] = exchangeDndArchiveHijackExpectations.map((chk) => {
        const gmb = graph.getMailbox(chk.graphEmail);
        const gInboxId = gmb.resolveFolder("inbox")?.id;
        const gArchiveId = gmb.resolveFolder("archive")?.id;
        const gTrashMsg = [...gmb.messages.values()].find((m) => m.subject === chk.graphTrashToInboxSubject);
        const gTrashFolderName = gTrashMsg ? (gmb.folders.get(gTrashMsg.parentFolderId)?.displayName ?? gTrashMsg.parentFolderId) : "missing";
        const gSpamMsg = [...gmb.messages.values()].find((m) => m.subject === chk.graphSpamToInboxSubject);
        const gSpamFolderName = gSpamMsg ? (gmb.folders.get(gSpamMsg.parentFolderId)?.displayName ?? gSpamMsg.parentFolderId) : "missing";

        const emb = ews.getMailbox(chk.ewsEmail);
        const eInboxId = emb.resolveFolder("inbox")?.id;
        const eArchiveId = emb.resolveFolder("archive")?.id;
        const eTrashItem = [...emb.items.values()].find((i) => i.subject === chk.ewsTrashToFocusedSubject);
        const eTrashFolderName = eTrashItem ? (emb.folders.get(eTrashItem.parentFolderId)?.displayName ?? eTrashItem.parentFolderId) : "missing";

        return {
          ...chk,
          graphTrashServerInInbox: Boolean(gTrashMsg && gInboxId && gTrashMsg.parentFolderId === gInboxId),
          graphTrashServerInArchive: Boolean(gTrashMsg && gArchiveId && gTrashMsg.parentFolderId === gArchiveId),
          graphTrashServerLocation: gTrashMsg ? `folder=${gTrashFolderName} (${gTrashMsg.parentFolderId})` : "missing",
          graphSpamServerInInbox: Boolean(gSpamMsg && gInboxId && gSpamMsg.parentFolderId === gInboxId),
          graphSpamServerInArchive: Boolean(gSpamMsg && gArchiveId && gSpamMsg.parentFolderId === gArchiveId),
          graphSpamServerLocation: gSpamMsg ? `folder=${gSpamFolderName} (${gSpamMsg.parentFolderId})` : "missing",
          ewsTrashServerInInbox: Boolean(eTrashItem && eInboxId && eTrashItem.parentFolderId === eInboxId),
          ewsTrashServerInArchive: Boolean(eTrashItem && eArchiveId && eTrashItem.parentFolderId === eArchiveId),
          ewsTrashServerLocation: eTrashItem ? `folder=${eTrashFolderName} (${eTrashItem.parentFolderId})` : "missing",
        };
      });
      oracle.checkUiExchangeDndArchiveHijack(enrichedWave104);
    }
    if (spamTrashUnsubscribeArchiveHijackExpectations.length > 0) {
      const enrichedWave105: SpamTrashUnsubscribeArchiveHijackCheck[] = spamTrashUnsubscribeArchiveHijackExpectations.map((chk) => {
        const gmb = gmail.getMailbox(chk.gmailEmail);
        const gSpamMsg = [...gmb.messages.values()].find((m) => m.subject === chk.gmailSpamSubject);
        const gTrashMsg = [...gmb.messages.values()].find((m) => m.subject === chk.gmailTrashSubject);
        return {
          ...chk,
          gmailSpamServerLabels: gSpamMsg ? [...gSpamMsg.labelIds] : [],
          gmailTrashServerLabels: gTrashMsg ? [...gTrashMsg.labelIds] : [],
        };
      });
      oracle.checkUiSpamTrashUnsubscribeArchiveHijack(enrichedWave105);
    }
    if (exchangeCustomFolderTrashUndoExpectations.length > 0) {
      const enrichedWave106: ExchangeCustomFolderTrashUndoCheck[] = exchangeCustomFolderTrashUndoExpectations.map((chk) => {
        const gmb = graph.getMailbox(chk.graphEmail);
        const gArchiveId = gmb.resolveFolder("archive")?.id;
        const gTrashId = gmb.resolveFolder("deleteditems")?.id;
        const gMsg = [...gmb.messages.values()].find((m) => m.subject === chk.graphSubject);
        const gFolderName = gMsg ? (gmb.folders.get(gMsg.parentFolderId)?.displayName ?? gMsg.parentFolderId) : "missing";

        const emb = ews.getMailbox(chk.ewsEmail);
        const eArchiveId = emb.resolveFolder("archive")?.id;
        const eTrashId = emb.resolveFolder("deleteditems")?.id;
        const eItem = [...emb.items.values()].find((i) => i.subject === chk.ewsSubject);
        const eFolderName = eItem ? (emb.folders.get(eItem.parentFolderId)?.displayName ?? eItem.parentFolderId) : "missing";

        return {
          ...chk,
          graphServerInCustomFolder: Boolean(gMsg && chk.graphFolderId && gMsg.parentFolderId === chk.graphFolderId),
          graphServerInArchive: Boolean(gMsg && gArchiveId && gMsg.parentFolderId === gArchiveId),
          graphServerInTrash: Boolean(gMsg && gTrashId && gMsg.parentFolderId === gTrashId),
          graphServerLocation: gMsg ? `folder=${gFolderName} (${gMsg.parentFolderId})` : "missing",
          ewsServerInCustomFolder: Boolean(eItem && chk.ewsFolderId && eItem.parentFolderId === chk.ewsFolderId),
          ewsServerInArchive: Boolean(eItem && eArchiveId && eItem.parentFolderId === eArchiveId),
          ewsServerInTrash: Boolean(eItem && eTrashId && eItem.parentFolderId === eTrashId),
          ewsServerLocation: eItem ? `folder=${eFolderName} (${eItem.parentFolderId})` : "missing",
        };
      });
      oracle.checkUiExchangeCustomFolderTrashUndo(enrichedWave106);
    }
    if (exchangeTrashSpamArchiveNoopExpectations.length > 0) {
      const enrichedWave110: ExchangeTrashSpamArchiveNoopCheck[] = exchangeTrashSpamArchiveNoopExpectations.map((chk) => {
        const gmb = graph.getMailbox(chk.graphEmail);
        const gArchiveId = gmb.resolveFolder("archive")?.id;
        const gTrashId = gmb.resolveFolder("deleteditems")?.id;
        const gSpamId = gmb.resolveFolder("junkemail")?.id;

        const enrichGraph = (c: ExchangeTrashSpamArchiveNoopCheck["graphTrash"]) => {
          const msg = [...gmb.messages.values()].find((m) => m.subject === c.subject);
          const folderName = msg ? (gmb.folders.get(msg.parentFolderId)?.displayName ?? msg.parentFolderId) : "missing";
          return {
            ...c,
            serverInArchive: Boolean(msg && gArchiveId && msg.parentFolderId === gArchiveId),
            serverInTrash: Boolean(msg && gTrashId && msg.parentFolderId === gTrashId),
            serverInSpam: Boolean(msg && gSpamId && msg.parentFolderId === gSpamId),
            serverLocation: msg ? `folder=${folderName} (${msg.parentFolderId})` : "missing",
          };
        };

        const emb = ews.getMailbox(chk.ewsEmail);
        const eArchiveId = emb.resolveFolder("archive")?.id;
        const eTrashId = emb.resolveFolder("deleteditems")?.id;
        const eSpamId = emb.resolveFolder("junkemail")?.id;

        const enrichEws = (c: ExchangeTrashSpamArchiveNoopCheck["ewsTrash"]) => {
          const item = [...emb.items.values()].find((i) => i.subject === c.subject);
          const folderName = item ? (emb.folders.get(item.parentFolderId)?.displayName ?? item.parentFolderId) : "missing";
          return {
            ...c,
            serverInArchive: Boolean(item && eArchiveId && item.parentFolderId === eArchiveId),
            serverInTrash: Boolean(item && eTrashId && item.parentFolderId === eTrashId),
            serverInSpam: Boolean(item && eSpamId && item.parentFolderId === eSpamId),
            serverLocation: item ? `folder=${folderName} (${item.parentFolderId})` : "missing",
          };
        };

        return {
          ...chk,
          graphTrash: enrichGraph(chk.graphTrash),
          graphSpam: enrichGraph(chk.graphSpam),
          ewsTrash: enrichEws(chk.ewsTrash),
          ewsSpam: enrichEws(chk.ewsSpam),
        };
      });
      oracle.checkUiExchangeTrashSpamArchiveNoop(enrichedWave110);
    }
    if (offlineUndoZombieQueueExpectations.length > 0) {
      const enrichedWave111: OfflineUndoZombieQueueCheck[] = offlineUndoZombieQueueExpectations.map((chk) => ({
        ...chk,
        cases: chk.cases.map((c) => {
          if (c.providerKind === "gmail") {
            const gmb = gmail.getMailbox(c.email);
            const msg = [...gmb.messages.values()].find((m) => m.subject === c.subject);
            const labels = msg?.labelIds ?? [];
            const inInbox = labels.includes("INBOX");
            const inTrash = labels.includes("TRASH");
            const inArchive = Boolean(msg) && !inInbox && !inTrash && !labels.includes("SPAM");
            return {
              ...c,
              serverChecked: true,
              serverInInbox: inInbox,
              serverInArchive: inArchive,
              serverInTrash: inTrash,
              serverLocation: msg ? `labels=[${labels.join(",")}]` : "missing",
            };
          }
          if (c.providerKind === "msgraph") {
            const gmb = graph.getMailbox(c.email);
            const inboxId = gmb.resolveFolder("inbox")?.id;
            const archiveId = gmb.resolveFolder("archive")?.id;
            const trashId = gmb.resolveFolder("deleteditems")?.id;
            const msg = [...gmb.messages.values()].find((m) => m.subject === c.subject);
            const folderName = msg ? (gmb.folders.get(msg.parentFolderId)?.displayName ?? msg.parentFolderId) : "missing";
            return {
              ...c,
              serverChecked: true,
              serverInInbox: Boolean(msg && inboxId && msg.parentFolderId === inboxId),
              serverInArchive: Boolean(msg && archiveId && msg.parentFolderId === archiveId),
              serverInTrash: Boolean(msg && trashId && msg.parentFolderId === trashId),
              serverLocation: msg ? `folder=${folderName} (${msg.parentFolderId})` : "missing",
            };
          }
          if (c.providerKind === "ews") {
            const emb = ews.getMailbox(c.email);
            const inboxId = emb.resolveFolder("inbox")?.id;
            const archiveId = emb.resolveFolder("archive")?.id;
            const trashId = emb.resolveFolder("deleteditems")?.id;
            const item = [...emb.items.values()].find((i) => i.subject === c.subject);
            const folderName = item ? (emb.folders.get(item.parentFolderId)?.displayName ?? item.parentFolderId) : "missing";
            return {
              ...c,
              serverChecked: true,
              serverInInbox: Boolean(item && inboxId && item.parentFolderId === inboxId),
              serverInArchive: Boolean(item && archiveId && item.parentFolderId === archiveId),
              serverInTrash: Boolean(item && trashId && item.parentFolderId === trashId),
              serverLocation: item ? `folder=${folderName} (${item.parentFolderId})` : "missing",
            };
          }
          // IMAP stores archive/trash in CRDT conversation labels (not IMAP folder moves),
          // so SQLite thread_labels + sidecar reconciliation is authoritative.
          return {
            ...c,
            serverChecked: false,
            serverInInbox: true,
            serverInArchive: false,
            serverInTrash: false,
            serverLocation: "imap-crdt-labels",
          };
        }),
      }));
      oracle.checkUiOfflineUndoZombieQueue(enrichedWave111);
    }
    if (offlineGmailBatchModifyExpectations.length > 0) {
      const enrichedWave112: OfflineGmailBatchModifyCheck[] = offlineGmailBatchModifyExpectations.map((chk) => ({
        ...chk,
        cases: chk.cases.map((c) => {
          const gmb = gmail.getMailbox(c.email);
          const msg = [...gmb.messages.values()].find((m) => m.subject === c.subject);
          return {
            ...c,
            serverChecked: true,
            serverLabels: [...(msg?.labelIds ?? [])].sort(),
          };
        }),
      }));
      oracle.checkUiOfflineGmailBatchModify(enrichedWave112);
    }
    if (exchangeRepliedThreadUndoExpectations.length > 0) {
      const enrichedWave113: ExchangeRepliedThreadUndoCheck[] = exchangeRepliedThreadUndoExpectations.map((chk) => ({
        ...chk,
        cases: chk.cases.map((c) => {
          if (c.providerKind === "msgraph") {
            const gmb = graph.getMailbox(c.email);
            const inboxId = gmb.resolveFolder("inbox")?.id;
            const sentId = gmb.resolveFolder("sentitems")?.id;
            const archiveId = gmb.resolveFolder("archive")?.id;
            const trashId = gmb.resolveFolder("deleteditems")?.id;
            const matching = [...gmb.messages.values()].filter((m) => m.subject.includes(c.subjectToken));
            const recvMsg = matching.find((m) => !m.subject.startsWith("Re:")) ?? matching[0];
            const replyMsg = matching.find((m) => m.subject.startsWith("Re:"));
            const folderName = (fid: string | undefined) =>
              fid ? `${gmb.folders.get(fid)?.displayName ?? fid} (${fid})` : "missing";
            return {
              ...c,
              serverChecked: true,
              serverRecvInInbox: Boolean(recvMsg && inboxId && recvMsg.parentFolderId === inboxId),
              serverRecvInSent: Boolean(recvMsg && sentId && recvMsg.parentFolderId === sentId),
              serverRecvInArchive: Boolean(recvMsg && archiveId && recvMsg.parentFolderId === archiveId),
              serverRecvInTrash: Boolean(recvMsg && trashId && recvMsg.parentFolderId === trashId),
              serverRecvLocation: recvMsg ? folderName(recvMsg.parentFolderId) : "missing",
              serverReplyInSent: Boolean(replyMsg && sentId && replyMsg.parentFolderId === sentId),
              serverReplyLocation: replyMsg ? folderName(replyMsg.parentFolderId) : "missing",
            };
          } else {
            const emb = ews.getMailbox(c.email);
            const inboxId = emb.resolveFolder("inbox")?.id;
            const sentId = emb.resolveFolder("sentitems")?.id;
            const archiveId = emb.resolveFolder("archive")?.id;
            const trashId = emb.resolveFolder("deleteditems")?.id;
            const matching = [...emb.items.values()].filter((i) => i.subject.includes(c.subjectToken));
            const recvItem = matching.find((i) => !i.subject.startsWith("Re:")) ?? matching[0];
            const replyItem = matching.find((i) => i.subject.startsWith("Re:"));
            const folderName = (fid: string | undefined) =>
              fid ? `${emb.folders.get(fid)?.displayName ?? fid} (${fid})` : "missing";
            return {
              ...c,
              serverChecked: true,
              serverRecvInInbox: Boolean(recvItem && inboxId && recvItem.parentFolderId === inboxId),
              serverRecvInSent: Boolean(recvItem && sentId && recvItem.parentFolderId === sentId),
              serverRecvInArchive: Boolean(recvItem && archiveId && recvItem.parentFolderId === archiveId),
              serverRecvInTrash: Boolean(recvItem && trashId && recvItem.parentFolderId === trashId),
              serverRecvLocation: recvItem ? folderName(recvItem.parentFolderId) : "missing",
              serverReplyInSent: Boolean(replyItem && sentId && replyItem.parentFolderId === sentId),
              serverReplyLocation: replyItem ? folderName(replyItem.parentFolderId) : "missing",
            };
          }
        }),
      }));
      oracle.checkUiExchangeRepliedThreadUndo(enrichedWave113);
    }
    if (dateFilterSearchExpectations.length > 0) {
      oracle.checkUiDateFilterSearchAndSmartFolder(dateFilterSearchExpectations);
    }
    if (customFolderMoveExpectations.length > 0) {
      const enrichedWave115: CustomFolderMoveCheck[] = customFolderMoveExpectations.map((chk) => ({
        ...chk,
        cases: chk.cases.map((c) => {
          if (c.providerKind === "gmail") {
            const gmb = gmail.getMailbox(c.email);
            const msgToB = [...gmb.messages.values()].find((m) => m.subject === c.subjectToFolderB);
            const msgToInbox = [...gmb.messages.values()].find((m) => m.subject === c.subjectToInbox);
            return {
              ...c,
              serverChecked: true,
              serverToFolderBHasFolderA: Boolean(msgToB && msgToB.labelIds.includes(c.folderAServerId)),
              serverToFolderBHasFolderB: Boolean(msgToB && msgToB.labelIds.includes(c.folderBServerId)),
              serverToFolderBLocation: msgToB ? `labels=[${msgToB.labelIds.join(",")}]` : "missing",
              serverToInboxHasFolderA: Boolean(msgToInbox && msgToInbox.labelIds.includes(c.folderAServerId)),
              serverToInboxHasInbox: Boolean(msgToInbox && msgToInbox.labelIds.includes("INBOX")),
              serverToInboxLocation: msgToInbox ? `labels=[${msgToInbox.labelIds.join(",")}]` : "missing",
            };
          }
          if (c.providerKind === "msgraph") {
            const gmb = graph.getMailbox(c.email);
            const inboxId = gmb.resolveFolder("inbox")?.id;
            const msgToB = [...gmb.messages.values()].find((m) => m.subject === c.subjectToFolderB);
            const msgToInbox = [...gmb.messages.values()].find((m) => m.subject === c.subjectToInbox);
            const fmt = (fid: string | undefined) =>
              fid ? `folder=${gmb.folders.get(fid)?.displayName ?? fid} (${fid})` : "missing";
            return {
              ...c,
              serverChecked: true,
              serverToFolderBHasFolderA: Boolean(msgToB && msgToB.parentFolderId === c.folderAServerId),
              serverToFolderBHasFolderB: Boolean(msgToB && msgToB.parentFolderId === c.folderBServerId),
              serverToFolderBLocation: fmt(msgToB?.parentFolderId),
              serverToInboxHasFolderA: Boolean(msgToInbox && msgToInbox.parentFolderId === c.folderAServerId),
              serverToInboxHasInbox: Boolean(msgToInbox && inboxId && msgToInbox.parentFolderId === inboxId),
              serverToInboxLocation: fmt(msgToInbox?.parentFolderId),
            };
          }
          if (c.providerKind === "ews") {
            const emb = ews.getMailbox(c.email);
            const inboxId = emb.resolveFolder("inbox")?.id;
            const itemToB = [...emb.items.values()].find((i) => i.subject === c.subjectToFolderB);
            const itemToInbox = [...emb.items.values()].find((i) => i.subject === c.subjectToInbox);
            const fmt = (fid: string | undefined) =>
              fid ? `folder=${emb.folders.get(fid)?.displayName ?? fid} (${fid})` : "missing";
            return {
              ...c,
              serverChecked: true,
              serverToFolderBHasFolderA: Boolean(itemToB && itemToB.parentFolderId === c.folderAServerId),
              serverToFolderBHasFolderB: Boolean(itemToB && itemToB.parentFolderId === c.folderBServerId),
              serverToFolderBLocation: fmt(itemToB?.parentFolderId),
              serverToInboxHasFolderA: Boolean(itemToInbox && itemToInbox.parentFolderId === c.folderAServerId),
              serverToInboxHasInbox: Boolean(itemToInbox && inboxId && itemToInbox.parentFolderId === inboxId),
              serverToInboxLocation: fmt(itemToInbox?.parentFolderId),
            };
          }
          // IMAP & Proton keep IMAP folders unchanged and persist conversation labels in CRDT sidecar;
          // post-sync SQLite check verifies both local and synced CRDT label state.
          return {
            ...c,
            serverChecked: false,
            serverToFolderBLocation: "imap-crdt-sidecar",
            serverToInboxLocation: "imap-crdt-sidecar",
          };
        }),
      }));
      oracle.checkUiCustomFolderMove(enrichedWave115);
    }
    if (draftResumeFidelityExpectations.length > 0) {
      const extractThreadingHeaders = (raw?: Buffer): { inReplyTo: string | null; references: string | null } => {
        if (!raw) return { inReplyTo: null, references: null };
        const text = raw.toString("utf8");
        const sep = text.indexOf("\r\n\r\n");
        const lfSep = text.indexOf("\n\n");
        const headerBlock =
          sep >= 0 ? text.slice(0, sep) : lfSep >= 0 ? text.slice(0, lfSep) : text;
        const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, " ");
        let inReplyTo: string | null = null;
        let references: string | null = null;
        for (const line of unfolded.split(/\r?\n/)) {
          const colon = line.indexOf(":");
          if (colon <= 0) continue;
          const name = line.slice(0, colon).trim().toLowerCase();
          const val = line.slice(colon + 1).trim();
          if (name === "in-reply-to" && inReplyTo === null) inReplyTo = val;
          if (name === "references" && references === null) references = val;
        }
        return { inReplyTo, references };
      };
      const rawContainsPayload = (raw: Buffer | undefined, payload: string): boolean => {
        if (!raw) return false;
        const str = raw.toString("utf8");
        const b64 = Buffer.from(payload, "utf8").toString("base64");
        return str.includes(payload) || str.replace(/\r?\n/g, "").includes(b64);
      };
      const enrichedWave116: DraftResumeFidelityCheck[] = draftResumeFidelityExpectations.map((chk) => ({
        ...chk,
        cases: chk.cases.map((c) => {
          let updatedDraftAFound = false;
          let updatedDraftAHasAtt = false;
          let updatedDraftADetail = "missing";
          let sentRaw: Buffer | undefined;

          if (c.providerKind === "gmail") {
            const gmb = gmail.getMailbox(c.email);
            const draftMsgs = [...gmb.messages.values()].filter((m) => m.labelIds.includes("DRAFT"));
            const updatedA = draftMsgs.find(
              (m) => m.raw.toString("utf8").includes(c.editedBodyToken) || m.htmlBody.includes(c.editedBodyToken) || m.textBody.includes(c.editedBodyToken),
            );
            if (updatedA) {
              updatedDraftAFound = true;
              const attNames = updatedA.attachments.map((a) => a.filename);
              updatedDraftAHasAtt =
                attNames.includes(c.draftAAttachmentName) ||
                updatedA.raw.toString("utf8").includes(c.draftAAttachmentName);
              updatedDraftADetail = `gmailDraftAttachments=[${attNames.join(",")}]`;
            }
            sentRaw = [...gmb.messages.values()].find(
              (m) => m.labelIds.includes("SENT") && m.raw.toString("utf8").includes(c.draftBBodyToken),
            )?.raw;
          } else if (c.providerKind === "imap" || c.providerKind === "proton") {
            const srvImap = c.providerKind === "imap" ? imap : proton;
            const smtpSrv = c.providerKind === "imap" ? imapSmtp : protonSmtp;
            const draftsMb = srvImap.getUserMailboxes(c.email).get("Drafts");
            const updatedA = draftsMb?.messages.find(
              (m) => !m.flags.has("\\Deleted") && m.raw.toString("utf8").includes(c.editedBodyToken),
            );
            if (updatedA) {
              updatedDraftAFound = true;
              const attNames = updatedA.parsed.attachments.map((a) => a.filename);
              updatedDraftAHasAtt =
                attNames.includes(c.draftAAttachmentName) ||
                updatedA.raw.toString("utf8").includes(c.draftAAttachmentName);
              updatedDraftADetail = `${c.providerKind}DraftAttachments=[${attNames.join(",")}]`;
            }
            sentRaw = smtpSrv.receivedMessages.find((m) => m.raw.toString("utf8").includes(c.draftBBodyToken))?.raw;
          } else if (c.providerKind === "msgraph") {
            const gmb = graph.getMailbox(c.email);
            const draftsId = gmb.resolveFolder("drafts")?.id;
            const updatedA = [...gmb.messages.values()].find(
              (m) =>
                (m.parentFolderId === draftsId || m.isDraft) &&
                (m.raw.toString("utf8").includes(c.editedBodyToken) || m.bodyContent.includes(c.editedBodyToken)),
            );
            if (updatedA) {
              updatedDraftAFound = true;
              const attNames = updatedA.attachments.map((a) => a.name);
              updatedDraftAHasAtt =
                attNames.includes(c.draftAAttachmentName) ||
                updatedA.raw.toString("utf8").includes(c.draftAAttachmentName);
              updatedDraftADetail = `msgraphDraftAttachments=[${attNames.join(",")}]`;
            }
            sentRaw = gmb.sentMessages.find((m) => m.raw.toString("utf8").includes(c.draftBBodyToken))?.raw;
          } else if (c.providerKind === "ews") {
            const emb = ews.getMailbox(c.email);
            const draftsId = emb.resolveFolder("drafts")?.id;
            const updatedA = [...emb.items.values()].find((i) => {
              const rawBuf = i.raw ?? i.mimeContent;
              return (
                (i.parentFolderId === draftsId || i.isDraft) &&
                (Boolean(rawBuf?.toString("utf8").includes(c.editedBodyToken)) || i.body.includes(c.editedBodyToken))
              );
            });
            if (updatedA) {
              updatedDraftAFound = true;
              const rawBuf = updatedA.raw ?? updatedA.mimeContent;
              const attNames = updatedA.attachments.map((a) => a.name);
              updatedDraftAHasAtt =
                attNames.includes(c.draftAAttachmentName) ||
                Boolean(rawBuf?.toString("utf8").includes(c.draftAAttachmentName));
              updatedDraftADetail = `ewsDraftAttachments=[${attNames.join(",")}]`;
            }
            const sentItem = emb.sentItems.find((i) => (i.raw ?? i.mimeContent)?.toString("utf8").includes(c.draftBBodyToken));
            sentRaw = sentItem?.raw ?? sentItem?.mimeContent;
          }

          const sentHdrs = extractThreadingHeaders(sentRaw);
          return {
            ...c,
            serverChecked: true,
            serverUpdatedDraftAFound: updatedDraftAFound,
            serverUpdatedDraftAHasAttachment: updatedDraftAHasAtt,
            serverUpdatedDraftADetail: updatedDraftADetail,
            serverSentReplyBFound: Boolean(sentRaw),
            serverSentReplyBHasAttachment: Boolean(sentRaw?.toString("utf8").includes(c.draftBAttachmentName)),
            serverSentReplyBHasAttachmentPayload: rawContainsPayload(sentRaw, c.draftBAttachmentPayload),
            serverSentReplyBInReplyTo: sentHdrs.inReplyTo,
            serverSentReplyBReferences: sentHdrs.references,
          };
        }),
      }));
      oracle.checkUiDraftResumeFidelity(enrichedWave116);
    }
    if (resumedDraftCleanupExpectations.length > 0) {
      const countOccurrences = (haystack: string, needle: string): number => {
        if (!haystack || !needle) return 0;
        let count = 0;
        let idx = 0;
        while ((idx = haystack.indexOf(needle, idx)) !== -1) {
          count++;
          idx += needle.length;
        }
        return count;
      };
      const checkPostSyncDraftLabel = (accountId: string, threadId: string | null): boolean => {
        if (!threadId || !dbPathRef.current) return false;
        try {
          const db = new DatabaseSync(dbPathRef.current, { readOnly: true });
          try {
            const row = db
              .prepare(
                "SELECT 1 AS ok FROM thread_labels WHERE account_id = ? AND thread_id = ? AND label_id = 'DRAFT' LIMIT 1",
              )
              .get(accountId, threadId) as { ok?: number } | undefined;
            return Boolean(row?.ok);
          } finally {
            db.close();
          }
        } catch {
          return false;
        }
      };
      const enrichedWave117: ResumedDraftCleanupAndSchedUndoCheck[] = resumedDraftCleanupExpectations.map((chk) => {
        const cases = chk.cases.map((c) => {
          let serverDraftASent = false;
          let serverDraftAStillOnServerDrafts = false;
          let serverDraftBSent = false;
          let serverDraftBStillOnServerDrafts = false;
          let serverDraftCStillOnServerDrafts = false;
          let gmailDraftApiTrace: string | null = null;

          if (c.providerKind === "gmail") {
            const gmb = gmail.getMailbox(c.email);
            const allMsgs = [...gmb.messages.values()];
            const activeDraftMsgs = [...gmb.drafts.values()]
              .map((d) => gmb.messages.get(d.messageId))
              .filter((m): m is NonNullable<typeof m> => Boolean(m));
            serverDraftASent = allMsgs.some(
              (m) => m.labelIds.includes("SENT") && m.raw.toString("utf8").includes(c.draftABodyToken),
            );
            serverDraftAStillOnServerDrafts = activeDraftMsgs.some((m) => m.subject === c.draftASubject);
            serverDraftBSent = allMsgs.some(
              (m) => m.labelIds.includes("SENT") && m.raw.toString("utf8").includes(c.draftBBodyToken),
            );
            serverDraftBStillOnServerDrafts = activeDraftMsgs.some((m) => m.subject === c.draftBSubject);
            serverDraftCStillOnServerDrafts = activeDraftMsgs.some((m) => m.subject === c.draftCSubject);
            if (serverDraftAStillOnServerDrafts || serverDraftBStillOnServerDrafts || serverDraftCStillOnServerDrafts) {
              const calls = gmb.calls
                .filter((x) => x.path.includes("/drafts") || x.path.includes("/messages/send"))
                .map((x) => `${x.method} ${x.path.replace("/gmail/v1/users/me", "")}`);
              const remainingDrafts = [...gmb.drafts.values()].map((d) => {
                const dm = gmb.messages.get(d.messageId);
                return `${d.id}:${dm?.subject ?? "?"}`;
              });
              gmailDraftApiTrace = `calls=[${calls.join(", ")}] remainingDrafts=[${remainingDrafts.join(", ")}]`;
            }
          } else if (c.providerKind === "imap" || c.providerKind === "proton") {
            const srvImap = c.providerKind === "imap" ? imap : proton;
            const smtpSrv = c.providerKind === "imap" ? imapSmtp : protonSmtp;
            const draftsMb = srvImap.getUserMailboxes(c.email).get("Drafts");
            const activeDrafts = (draftsMb?.messages ?? []).filter((m) => !m.flags.has("\\Deleted"));
            serverDraftASent = smtpSrv.receivedMessages.some((m) => m.raw.toString("utf8").includes(c.draftABodyToken));
            serverDraftAStillOnServerDrafts = activeDrafts.some((m) => m.raw.toString("utf8").includes(c.draftASubject));
            serverDraftBSent = smtpSrv.receivedMessages.some((m) => m.raw.toString("utf8").includes(c.draftBBodyToken));
            serverDraftBStillOnServerDrafts = activeDrafts.some((m) => m.raw.toString("utf8").includes(c.draftBSubject));
            serverDraftCStillOnServerDrafts = activeDrafts.some((m) => m.raw.toString("utf8").includes(c.draftCSubject));
          } else if (c.providerKind === "msgraph") {
            const gmb = graph.getMailbox(c.email);
            const draftsId = gmb.resolveFolder("drafts")?.id;
            const activeDrafts = [...gmb.messages.values()].filter((m) => m.parentFolderId === draftsId || m.isDraft);
            serverDraftASent = gmb.sentMessages.some((m) => m.raw.toString("utf8").includes(c.draftABodyToken));
            serverDraftAStillOnServerDrafts = activeDrafts.some((m) => m.subject === c.draftASubject);
            serverDraftBSent = gmb.sentMessages.some((m) => m.raw.toString("utf8").includes(c.draftBBodyToken));
            serverDraftBStillOnServerDrafts = activeDrafts.some((m) => m.subject === c.draftBSubject);
            serverDraftCStillOnServerDrafts = activeDrafts.some((m) => m.subject === c.draftCSubject);
          } else if (c.providerKind === "ews") {
            const emb = ews.getMailbox(c.email);
            const draftsId = emb.resolveFolder("drafts")?.id;
            const activeDrafts = [...emb.items.values()].filter((i) => i.parentFolderId === draftsId || i.isDraft);
            serverDraftASent = emb.sentItems.some((i) => (i.raw ?? i.mimeContent)?.toString("utf8").includes(c.draftABodyToken));
            serverDraftAStillOnServerDrafts = activeDrafts.some((i) => i.subject === c.draftASubject);
            serverDraftBSent = emb.sentItems.some((i) => (i.raw ?? i.mimeContent)?.toString("utf8").includes(c.draftBBodyToken));
            serverDraftBStillOnServerDrafts = activeDrafts.some((i) => i.subject === c.draftBSubject);
            serverDraftCStillOnServerDrafts = activeDrafts.some((i) => i.subject === c.draftCSubject);
          }

          return {
            ...c,
            serverChecked: true,
            serverDraftASent,
            serverDraftAStillOnServerDrafts,
            serverDraftBSent,
            serverDraftBStillOnServerDrafts,
            serverDraftCStillOnServerDrafts,
            postSyncDraftBStillHasDraftLabel:
              c.providerKind === "gmail"
                ? false
                : checkPostSyncDraftLabel(c.accountId, c.sqliteDraftBThreadId),
            gmailDraftApiTrace,
          };
        });

        let schedUndoQuote = chk.schedUndoQuote;
        if (schedUndoQuote?.tested && schedUndoQuote.sentAfterUndo) {
          const gmb = gmail.getMailbox(schedUndoQuote.email);
          const sentMsg = [...gmb.messages.values()].find(
            (m) =>
              m.labelIds.includes("SENT") &&
              (m.raw.toString("utf8").includes(schedUndoQuote!.authoredBodyToken) ||
                m.htmlBody.includes(schedUndoQuote!.authoredBodyToken) ||
                m.textBody.includes(schedUndoQuote!.authoredBodyToken)),
          );
          if (sentMsg) {
            schedUndoQuote = {
              ...schedUndoQuote,
              serverSentFound: true,
              serverSentQuoteOccurrencesHtml: countOccurrences(sentMsg.htmlBody, schedUndoQuote.quoteToken),
              serverSentQuoteOccurrencesText: countOccurrences(sentMsg.textBody, schedUndoQuote.quoteToken),
            };
          }
        }

        return { ...chk, cases, schedUndoQuote };
      });
      oracle.checkUiResumedDraftCleanupAndSchedUndo(enrichedWave117);
    }
    if (clientFilterActionFidelityExpectations.length > 0) {
      const readLatestImapSidecarPersonalLabels = (
        srv: FakeImapServer,
        email: string,
        threadId: string | null,
      ): string[] | null => {
        if (!threadId) return null;
        const mbs = srv.getUserMailboxes(email);
        let latestLabels: string[] | null = null;
        let latestUpdatedAt = -1;
        for (const [name, folder] of mbs.entries()) {
          if (name !== ".metadata" && !name.endsWith("/.metadata")) continue;
          for (const msg of folder.messages) {
            const rawStr = msg.raw.toString("utf8");
            const sepIdx = rawStr.indexOf("\r\n\r\n");
            const sepIdxLf = rawStr.indexOf("\n\n");
            const bodyStr =
              sepIdx !== -1
                ? rawStr.slice(sepIdx + 4).trim()
                : sepIdxLf !== -1
                  ? rawStr.slice(sepIdxLf + 2).trim()
                  : "";
            if (!bodyStr) continue;
            const candidates: unknown[] = [];
            try {
              candidates.push(JSON.parse(bodyStr));
            } catch {
              for (const line of bodyStr.split(/\r?\n/)) {
                const trimmed = line.trim();
                if (!trimmed) continue;
                try {
                  candidates.push(JSON.parse(trimmed));
                } catch {
                  // ignore non-JSON lines
                }
              }
            }
            for (const cand of candidates) {
              if (!cand || typeof cand !== "object") continue;
              const obj = cand as Record<string, unknown>;
              const cid = String(obj.conversationId ?? obj.targetId ?? "");
              if (cid !== threadId) continue;
              if (Array.isArray(obj.personalLabels)) {
                const ts = typeof obj.updatedAt === "number" ? obj.updatedAt : 0;
                if (ts >= latestUpdatedAt) {
                  latestUpdatedAt = ts;
                  latestLabels = obj.personalLabels.map((x) => String(x));
                }
              }
            }
          }
        }
        return latestLabels;
      };

      const enrichedWave118: ClientFilterActionFidelityCheck[] = clientFilterActionFidelityExpectations.map((chk) => ({
        ...chk,
        cases: chk.cases.map((c) => {
          let serverApplyOnlyFolderId: string | null = c.serverApplyOnlyFolderId;
          let serverApplyOnlyFolderName: string | null = c.serverApplyOnlyFolderName;
          let serverArchiveFolderId: string | null = c.serverArchiveFolderId;
          let serverFolderTrashFolderId: string | null = c.serverFolderTrashFolderId;
          let serverFolderTrashFolderName: string | null = c.serverFolderTrashFolderName;
          let serverDeletedItemsFolderId: string | null = c.serverDeletedItemsFolderId;
          let serverIncomingSidecarPersonalLabels: string[] | null = c.serverIncomingSidecarPersonalLabels;
          let serverExistingReadSidecarPersonalLabels: string[] | null = c.serverExistingReadSidecarPersonalLabels;
          let serverSnoozedTrashSidecarPersonalLabels: string[] | null = c.serverSnoozedTrashSidecarPersonalLabels;

          if (c.providerKind === "msgraph") {
            const gmb = graph.getMailbox(c.email);
            serverArchiveFolderId = gmb.resolveFolder("archive")?.id ?? null;
            serverDeletedItemsFolderId = gmb.resolveFolder("deleteditems")?.id ?? null;
            const applyMsg = [...gmb.messages.values()].find((m) => m.subject === c.applyOnlySubject);
            if (applyMsg) {
              serverApplyOnlyFolderId = applyMsg.parentFolderId;
              serverApplyOnlyFolderName = gmb.folders.get(applyMsg.parentFolderId)?.displayName ?? applyMsg.parentFolderId;
            }
            const fTrashMsg = [...gmb.messages.values()].find((m) => m.subject === c.folderTrashSubject);
            if (fTrashMsg) {
              serverFolderTrashFolderId = fTrashMsg.parentFolderId;
              serverFolderTrashFolderName = gmb.folders.get(fTrashMsg.parentFolderId)?.displayName ?? fTrashMsg.parentFolderId;
            }
          } else if (c.providerKind === "ews") {
            const emb = ews.getMailbox(c.email);
            serverArchiveFolderId = emb.resolveFolder("archive")?.id ?? null;
            serverDeletedItemsFolderId = emb.resolveFolder("deleteditems")?.id ?? null;
            const applyItem = [...emb.items.values()].find((i) => i.subject === c.applyOnlySubject);
            if (applyItem) {
              serverApplyOnlyFolderId = applyItem.parentFolderId;
              serverApplyOnlyFolderName = emb.folders.get(applyItem.parentFolderId)?.displayName ?? applyItem.parentFolderId;
            }
            const fTrashItem = [...emb.items.values()].find((i) => i.subject === c.folderTrashSubject);
            if (fTrashItem) {
              serverFolderTrashFolderId = fTrashItem.parentFolderId;
              serverFolderTrashFolderName = emb.folders.get(fTrashItem.parentFolderId)?.displayName ?? fTrashItem.parentFolderId;
            }
          } else if (c.providerKind === "imap" || c.providerKind === "proton") {
            const srvImap = c.providerKind === "imap" ? imap : proton;
            serverIncomingSidecarPersonalLabels = readLatestImapSidecarPersonalLabels(
              srvImap,
              c.email,
              c.archiveIncomingThreadId,
            );
            serverExistingReadSidecarPersonalLabels = readLatestImapSidecarPersonalLabels(
              srvImap,
              c.email,
              c.archiveExistingReadThreadId,
            );
            serverSnoozedTrashSidecarPersonalLabels = readLatestImapSidecarPersonalLabels(
              srvImap,
              c.email,
              c.snoozedTrashThreadId,
            );
          }

          return {
            ...c,
            serverApplyOnlyFolderId,
            serverApplyOnlyFolderName,
            serverArchiveFolderId,
            serverFolderTrashFolderId,
            serverFolderTrashFolderName,
            serverDeletedItemsFolderId,
            serverIncomingSidecarPersonalLabels,
            serverExistingReadSidecarPersonalLabels,
            serverSnoozedTrashSidecarPersonalLabels,
          };
        }),
      }));
      oracle.checkUiClientFilterActionFidelity(enrichedWave118);
    }
    if (replyDraftPreserveExpectations.length > 0) {
      const replyDraftChecks: ReplyDraftPreserveCheck[] = replyDraftPreserveExpectations.map((exp) => {
        let originalStillOnServerInbox = false;
        let draftStillOnServerDrafts = false;
        if (exp.providerKind === "gmail") {
          const gmb = gmail.getMailbox(exp.email);
          originalStillOnServerInbox = [...gmb.messages.values()].some(
            (m) => m.subject === exp.originalSubject && m.labelIds.includes("INBOX") && !m.labelIds.includes("TRASH"),
          );
          draftStillOnServerDrafts = [...gmb.drafts.values()].some((d) => {
            const m = gmb.messages.get(d.messageId);
            return m?.subject === exp.draftSubject;
          });
        } else if (exp.providerKind === "imap" || exp.providerKind === "proton") {
          const srvImap = exp.providerKind === "imap" ? imap : proton;
          const inboxMb = srvImap.getUserMailboxes(exp.email).get("INBOX");
          const draftsMb = srvImap.getUserMailboxes(exp.email).get("Drafts");
          originalStillOnServerInbox = Boolean(
            inboxMb?.messages.some((m) => m.parsed.subject === exp.originalSubject && !m.flags.has("\\Deleted")),
          );
          draftStillOnServerDrafts = Boolean(
            draftsMb?.messages.some((m) => m.parsed.subject === exp.draftSubject && !m.flags.has("\\Deleted")),
          );
        } else if (exp.providerKind === "msgraph") {
          const gmb = graph.getMailbox(exp.email);
          const inboxId = gmb.resolveFolder("inbox")?.id;
          const draftsId = gmb.resolveFolder("drafts")?.id;
          originalStillOnServerInbox = [...gmb.messages.values()].some(
            (m) => m.subject === exp.originalSubject && m.parentFolderId === inboxId,
          );
          draftStillOnServerDrafts = [...gmb.messages.values()].some(
            (m) => m.subject === exp.draftSubject && (m.parentFolderId === draftsId || m.isDraft),
          );
        } else if (exp.providerKind === "ews") {
          const emb = ews.getMailbox(exp.email);
          const inboxId = emb.resolveFolder("inbox")?.id;
          const draftsId = emb.resolveFolder("drafts")?.id;
          originalStillOnServerInbox = [...emb.items.values()].some(
            (i) => i.subject === exp.originalSubject && i.parentFolderId === inboxId,
          );
          draftStillOnServerDrafts = [...emb.items.values()].some(
            (i) => i.subject === exp.draftSubject && (i.parentFolderId === draftsId || i.isDraft),
          );
        }
        return {
          ...exp,
          originalStillOnServerInbox,
          draftStillOnServerDrafts,
        };
      });
      oracle.checkUiReplyDraftPreserve(replyDraftChecks);
    }
    if (emptyTrashPreserveExpectations.length > 0) {
      const emptyTrashChecks: EmptyTrashPreserveCheck[] = emptyTrashPreserveExpectations.map((exp) => {
        let originalStillOnServerInbox = false;
        let trashedReplyStillOnServerTrash = false;
        let pureTrashStillOnServerTrash = false;
        if (exp.providerKind === "imap" || exp.providerKind === "proton") {
          const srvImap = exp.providerKind === "imap" ? imap : proton;
          const inboxMb = srvImap.getUserMailboxes(exp.email).get("INBOX");
          const trashMb = srvImap.getUserMailboxes(exp.email).get("Trash");
          originalStillOnServerInbox = Boolean(
            inboxMb?.messages.some((m) => m.parsed.subject === exp.originalSubject && !m.flags.has("\\Deleted")),
          );
          trashedReplyStillOnServerTrash = Boolean(
            trashMb?.messages.some((m) => m.parsed.subject === exp.trashedReplySubject && !m.flags.has("\\Deleted")),
          );
          pureTrashStillOnServerTrash = Boolean(
            trashMb?.messages.some((m) => m.parsed.subject === exp.pureTrashSubject && !m.flags.has("\\Deleted")),
          );
        } else if (exp.providerKind === "msgraph") {
          const gmb = graph.getMailbox(exp.email);
          const inboxId = gmb.resolveFolder("inbox")?.id;
          const trashId = gmb.resolveFolder("deleteditems")?.id;
          originalStillOnServerInbox = [...gmb.messages.values()].some(
            (m) => m.subject === exp.originalSubject && m.parentFolderId === inboxId,
          );
          trashedReplyStillOnServerTrash = [...gmb.messages.values()].some(
            (m) => m.subject === exp.trashedReplySubject && m.parentFolderId === trashId,
          );
          pureTrashStillOnServerTrash = [...gmb.messages.values()].some(
            (m) => m.subject === exp.pureTrashSubject && m.parentFolderId === trashId,
          );
        } else if (exp.providerKind === "ews") {
          const emb = ews.getMailbox(exp.email);
          const inboxId = emb.resolveFolder("inbox")?.id;
          const trashId = emb.resolveFolder("deleteditems")?.id;
          originalStillOnServerInbox = [...emb.items.values()].some(
            (i) => i.subject === exp.originalSubject && i.parentFolderId === inboxId,
          );
          trashedReplyStillOnServerTrash = [...emb.items.values()].some(
            (i) => i.subject === exp.trashedReplySubject && i.parentFolderId === trashId,
          );
          pureTrashStillOnServerTrash = [...emb.items.values()].some(
            (i) => i.subject === exp.pureTrashSubject && i.parentFolderId === trashId,
          );
        }
        return {
          ...exp,
          originalStillOnServerInbox,
          trashedReplyStillOnServerTrash,
          pureTrashStillOnServerTrash,
        };
      });
      oracle.checkUiEmptyTrashPreserve(emptyTrashChecks);
    }
    if (actionBarPermDeletePreserveExpectations.length > 0) {
      const actionBarPermDeleteChecks: ActionBarPermanentDeletePreserveCheck[] =
        actionBarPermDeletePreserveExpectations.map((exp) => {
          let originalStillOnServerInbox = false;
          let trashedReplyStillOnServerTrash = false;
          let pureTrashStillOnServerTrash = false;
          if (exp.providerKind === "imap" || exp.providerKind === "proton") {
            const srvImap = exp.providerKind === "imap" ? imap : proton;
            const inboxMb = srvImap.getUserMailboxes(exp.email).get("INBOX");
            const trashMb = srvImap.getUserMailboxes(exp.email).get("Trash");
            originalStillOnServerInbox = Boolean(
              inboxMb?.messages.some((m) => m.parsed.subject === exp.originalSubject && !m.flags.has("\\Deleted")),
            );
            trashedReplyStillOnServerTrash = Boolean(
              trashMb?.messages.some((m) => m.parsed.subject === exp.trashedReplySubject && !m.flags.has("\\Deleted")),
            );
            pureTrashStillOnServerTrash = Boolean(
              trashMb?.messages.some((m) => m.parsed.subject === exp.pureTrashSubject && !m.flags.has("\\Deleted")),
            );
          } else if (exp.providerKind === "msgraph") {
            const gmb = graph.getMailbox(exp.email);
            const inboxId = gmb.resolveFolder("inbox")?.id;
            const trashId = gmb.resolveFolder("deleteditems")?.id;
            originalStillOnServerInbox = [...gmb.messages.values()].some(
              (m) => m.subject === exp.originalSubject && m.parentFolderId === inboxId,
            );
            trashedReplyStillOnServerTrash = [...gmb.messages.values()].some(
              (m) => m.subject === exp.trashedReplySubject && m.parentFolderId === trashId,
            );
            pureTrashStillOnServerTrash = [...gmb.messages.values()].some(
              (m) => m.subject === exp.pureTrashSubject && m.parentFolderId === trashId,
            );
          } else if (exp.providerKind === "ews") {
            const emb = ews.getMailbox(exp.email);
            const inboxId = emb.resolveFolder("inbox")?.id;
            const trashId = emb.resolveFolder("deleteditems")?.id;
            originalStillOnServerInbox = [...emb.items.values()].some(
              (i) => i.subject === exp.originalSubject && i.parentFolderId === inboxId,
            );
            trashedReplyStillOnServerTrash = [...emb.items.values()].some(
              (i) => i.subject === exp.trashedReplySubject && i.parentFolderId === trashId,
            );
            pureTrashStillOnServerTrash = [...emb.items.values()].some(
              (i) => i.subject === exp.pureTrashSubject && i.parentFolderId === trashId,
            );
          }
          return {
            ...exp,
            originalStillOnServerInbox,
            trashedReplyStillOnServerTrash,
            pureTrashStillOnServerTrash,
          };
        });
      oracle.checkUiActionBarPermanentDeletePreserve(actionBarPermDeleteChecks);
    }
    if (replyThreadingExpectations.length > 0) {
      const extractHeaders = (raw?: Buffer): { inReplyTo: string | null; references: string | null } => {
        if (!raw) return { inReplyTo: null, references: null };
        const text = raw.toString("utf8");
        const sep = text.indexOf("\r\n\r\n");
        const lfSep = text.indexOf("\n\n");
        const headerBlock =
          sep >= 0 ? text.slice(0, sep) : lfSep >= 0 ? text.slice(0, lfSep) : text;
        const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, " ");
        const lines = unfolded.split(/\r?\n/);
        let inReplyTo: string | null = null;
        let references: string | null = null;
        for (const line of lines) {
          const colon = line.indexOf(":");
          if (colon <= 0) continue;
          const name = line.slice(0, colon).trim().toLowerCase();
          const val = line.slice(colon + 1).trim();
          if (name === "in-reply-to" && inReplyTo === null) inReplyTo = val;
          if (name === "references" && references === null) references = val;
        }
        return { inReplyTo, references };
      };
      const findSentRaw = (providerKind: string, email: string, token: string): Buffer | undefined => {
        if (providerKind === "gmail") {
          const gmb = gmail.getMailbox(email);
          return [...gmb.messages.values()].find(
            (m) => m.labelIds.includes("SENT") && m.raw.toString("utf8").includes(token),
          )?.raw;
        }
        if (providerKind === "imap" || providerKind === "proton") {
          const smtpSrv = providerKind === "imap" ? imapSmtp : protonSmtp;
          return smtpSrv.receivedMessages.find((m) => m.raw.toString("utf8").includes(token))?.raw;
        }
        if (providerKind === "ews") {
          const emb = ews.getMailbox(email);
          const item = emb.sentItems.find((i) =>
            (i.raw ?? i.mimeContent)?.toString("utf8").includes(token),
          );
          return item?.raw ?? item?.mimeContent;
        }
        if (providerKind === "msgraph") {
          const gmb = graph.getMailbox(email);
          return gmb.sentMessages.find((m) => m.raw.toString("utf8").includes(token))?.raw;
        }
        return undefined;
      };
      const replyThreadingChecks: ReplyThreadingCheck[] = replyThreadingExpectations.map((exp) => {
        const inlineRaw = findSentRaw(exp.providerKind, exp.email, exp.inlineReplyToken);
        const composerRaw = findSentRaw(exp.providerKind, exp.email, exp.composerReplyToken);
        const inlineHdrs = extractHeaders(inlineRaw);
        const composerHdrs = extractHeaders(composerRaw);
        return {
          ...exp,
          inlineSentFound: Boolean(inlineRaw),
          inlineInReplyTo: inlineHdrs.inReplyTo,
          inlineReferences: inlineHdrs.references,
          composerSentFound: Boolean(composerRaw),
          composerInReplyTo: composerHdrs.inReplyTo,
          composerReferences: composerHdrs.references,
        };
      });
      oracle.checkUiReplyThreadingHeaders(replyThreadingChecks);
    }
    if (inlineForwardExpectations.length > 0) {
      const findSentRawForForward = (providerKind: string, email: string, token: string): Buffer | undefined => {
        if (providerKind === "gmail") {
          const gmb = gmail.getMailbox(email);
          return [...gmb.messages.values()].find(
            (m) => m.labelIds.includes("SENT") && m.raw.toString("utf8").includes(token),
          )?.raw;
        }
        if (providerKind === "imap" || providerKind === "proton") {
          const smtpSrv = providerKind === "imap" ? imapSmtp : protonSmtp;
          return smtpSrv.receivedMessages.find((m) => m.raw.toString("utf8").includes(token))?.raw;
        }
        if (providerKind === "ews") {
          const emb = ews.getMailbox(email);
          const item = emb.sentItems.find((i) =>
            (i.raw ?? i.mimeContent)?.toString("utf8").includes(token),
          );
          return item?.raw ?? item?.mimeContent;
        }
        if (providerKind === "msgraph") {
          const gmb = graph.getMailbox(email);
          return gmb.sentMessages.find((m) => m.raw.toString("utf8").includes(token))?.raw;
        }
        return undefined;
      };
      const inlineForwardChecks: InlineForwardCheck[] = inlineForwardExpectations.map((exp) => {
        const rawBuf = findSentRawForForward(exp.providerKind, exp.email, exp.forwardNoteToken);
        const rawStr = rawBuf ? rawBuf.toString("utf8") : "";
        const payloadB64 = Buffer.from(exp.attachmentPayload, "utf8").toString("base64");
        const normalizedRaw = rawStr.replace(/\r?\n/g, "");
        return {
          ...exp,
          sentFound: Boolean(rawBuf),
          sentContainsOriginalBody: rawStr.includes(exp.originalBodyToken),
          sentHasAttachmentFilename: rawStr.includes(exp.attachmentFilename),
          sentHasAttachmentPayload:
            rawStr.includes(exp.attachmentPayload) || normalizedRaw.includes(payloadB64),
        };
      });
      oracle.checkUiInlineForward(inlineForwardChecks);
    }
    if (unifiedMoveExpectations.length > 0) {
      const unifiedChecks: UnifiedMoveToFolderCheck[] = unifiedMoveExpectations.map((exp) => {
        let serverInTrash = false;
        let serverStillInInbox = false;
        if (exp.targetProviderKind === "imap" || exp.targetProviderKind === "proton") {
          const srvImap = exp.targetProviderKind === "imap" ? imap : proton;
          const inboxMb = srvImap.getUserMailboxes(exp.targetEmail).get("INBOX");
          const trashMb = srvImap.getUserMailboxes(exp.targetEmail).get("Trash");
          serverStillInInbox = Boolean(
            inboxMb?.messages.some((m) => m.parsed.subject === exp.subject && !m.flags.has("\\Deleted")),
          );
          serverInTrash = Boolean(
            trashMb?.messages.some((m) => m.parsed.subject === exp.subject && !m.flags.has("\\Deleted")),
          );
        } else if (exp.targetProviderKind === "msgraph") {
          const gmb = graph.getMailbox(exp.targetEmail);
          const inboxId = gmb.resolveFolder("inbox")?.id;
          const trashId = gmb.resolveFolder("deleteditems")?.id;
          serverStillInInbox = [...gmb.messages.values()].some(
            (m) => m.subject === exp.subject && m.parentFolderId === inboxId,
          );
          serverInTrash = [...gmb.messages.values()].some(
            (m) => m.subject === exp.subject && m.parentFolderId === trashId,
          );
        } else if (exp.targetProviderKind === "ews") {
          const emb = ews.getMailbox(exp.targetEmail);
          const inboxId = emb.resolveFolder("inbox")?.id;
          const trashId = emb.resolveFolder("deleteditems")?.id;
          serverStillInInbox = [...emb.items.values()].some(
            (i) => i.subject === exp.subject && i.parentFolderId === inboxId,
          );
          serverInTrash = [...emb.items.values()].some(
            (i) => i.subject === exp.subject && i.parentFolderId === trashId,
          );
        } else if (exp.targetProviderKind === "gmail") {
          const gmb = gmail.getMailbox(exp.targetEmail);
          const msgs = [...gmb.messages.values()].filter((m) => m.raw.toString("utf8").includes(exp.subject));
          serverStillInInbox = msgs.some((m) => m.labelIds.includes("INBOX"));
          serverInTrash = msgs.some((m) => m.labelIds.includes("TRASH"));
        }
        return {
          ...exp,
          serverInTrash,
          serverStillInInbox,
        };
      });
      oracle.checkUiUnifiedMoveToFolder(unifiedChecks);
    }
    if (exchangeFolderMoveExpectations.length > 0) {
      const exchangeChecks: ExchangeFolderMoveCheck[] = exchangeFolderMoveExpectations.map((exp) => {
        let serverInTargetFolder = false;
        let serverInArchive = false;
        let serverInInbox = false;
        let serverFolderName: string | null = null;
        if (exp.providerKind === "msgraph") {
          const gmb = graph.getMailbox(exp.email);
          const inboxId = gmb.resolveFolder("inbox")?.id;
          const archiveId = gmb.resolveFolder("archive")?.id;
          const msg = [...gmb.messages.values()].find((m) => m.subject === exp.subject);
          if (msg) {
            serverInTargetFolder = msg.parentFolderId === exp.folderId;
            serverInArchive = msg.parentFolderId === archiveId;
            serverInInbox = msg.parentFolderId === inboxId;
            serverFolderName = msg.parentFolderId
              ? (gmb.folders.get(msg.parentFolderId)?.displayName ?? msg.parentFolderId)
              : null;
          }
        } else if (exp.providerKind === "ews") {
          const emb = ews.getMailbox(exp.email);
          const inboxId = emb.resolveFolder("inbox")?.id;
          const archiveId = emb.resolveFolder("archive")?.id;
          const item = [...emb.items.values()].find((i) => i.subject === exp.subject);
          if (item) {
            serverInTargetFolder = item.parentFolderId === exp.folderId;
            serverInArchive = item.parentFolderId === archiveId;
            serverInInbox = item.parentFolderId === inboxId;
            serverFolderName = item.parentFolderId
              ? (emb.folders.get(item.parentFolderId)?.displayName ?? item.parentFolderId)
              : null;
          }
        }
        return {
          ...exp,
          serverInTargetFolder,
          serverInArchive,
          serverInInbox,
          serverFolderName,
        };
      });
      oracle.checkUiExchangeFolderMove(exchangeChecks);
    }
    if (unifiedContextMenuForwardExpectations.length > 0) {
      const findSentRawForUnifiedForward = (providerKind: string, email: string, token: string): Buffer | undefined => {
        if (providerKind === "gmail") {
          const gmb = gmail.getMailbox(email);
          return [...gmb.messages.values()].find(
            (m) => m.labelIds.includes("SENT") && m.raw.toString("utf8").includes(token),
          )?.raw;
        }
        if (providerKind === "imap" || providerKind === "proton") {
          const smtpSrv = providerKind === "imap" ? imapSmtp : protonSmtp;
          return smtpSrv.receivedMessages.find((m) => m.raw.toString("utf8").includes(token))?.raw;
        }
        if (providerKind === "ews") {
          const emb = ews.getMailbox(email);
          const item = emb.sentItems.find((i) =>
            (i.raw ?? i.mimeContent)?.toString("utf8").includes(token),
          );
          return item?.raw ?? item?.mimeContent;
        }
        if (providerKind === "msgraph") {
          const gmb = graph.getMailbox(email);
          return gmb.sentMessages.find((m) => m.raw.toString("utf8").includes(token))?.raw;
        }
        return undefined;
      };
      const unifiedCtxFwdChecks: UnifiedContextMenuForwardCheck[] = unifiedContextMenuForwardExpectations.map((exp) => {
        const targetRaw = findSentRawForUnifiedForward(exp.targetProviderKind, exp.targetEmail, exp.forwardNoteToken);
        const wrongActiveRaw = findSentRawForUnifiedForward(exp.activeProviderKind, exp.activeEmail, exp.forwardNoteToken);
        const inspectedRaw = targetRaw ?? wrongActiveRaw;
        const rawStr = inspectedRaw ? inspectedRaw.toString("utf8") : "";
        const payloadB64 = Buffer.from(exp.attachmentPayload, "utf8").toString("base64");
        const normalizedRaw = rawStr.replace(/\r?\n/g, "");
        return {
          ...exp,
          sentOnTargetAccount: Boolean(targetRaw),
          leakedOnWrongActiveAccount: Boolean(wrongActiveRaw),
          sentContainsOriginalBody: rawStr.includes(exp.originalBodyToken),
          sentHasAttachmentFilename: rawStr.includes(exp.attachmentFilename),
          sentHasAttachmentPayload:
            rawStr.includes(exp.attachmentPayload) || normalizedRaw.includes(payloadB64),
        };
      });
      oracle.checkUiUnifiedContextMenuForward(unifiedCtxFwdChecks);
    }
    if (unifiedComposerSigTemplateExpectations.length > 0) {
      const findSentRawForSigTemplate = (providerKind: string, email: string, token: string): Buffer | undefined => {
        if (providerKind === "gmail") {
          const gmb = gmail.getMailbox(email);
          return [...gmb.messages.values()].find(
            (m) => m.labelIds.includes("SENT") && m.raw.toString("utf8").includes(token),
          )?.raw;
        }
        if (providerKind === "imap" || providerKind === "proton") {
          const smtpSrv = providerKind === "imap" ? imapSmtp : protonSmtp;
          return smtpSrv.receivedMessages.find((m) => m.raw.toString("utf8").includes(token))?.raw;
        }
        if (providerKind === "ews") {
          const emb = ews.getMailbox(email);
          const item = emb.sentItems.find((i) =>
            (i.raw ?? i.mimeContent)?.toString("utf8").includes(token),
          );
          return item?.raw ?? item?.mimeContent;
        }
        if (providerKind === "msgraph") {
          const gmb = graph.getMailbox(email);
          return gmb.sentMessages.find((m) => m.raw.toString("utf8").includes(token))?.raw;
        }
        return undefined;
      };
      const sigTemplateChecks: UnifiedComposerSigTemplateCheck[] = unifiedComposerSigTemplateExpectations.map((exp) => {
        const targetRaw = findSentRawForSigTemplate(exp.targetProviderKind, exp.targetEmail, exp.replyNoteToken);
        const rawStr = targetRaw ? targetRaw.toString("utf8") : "";
        return {
          ...exp,
          sentOnTargetAccount: Boolean(targetRaw),
          sentContainsActiveSigToken: rawStr.includes(exp.activeSigToken),
          sentContainsActiveTmplToken: rawStr.includes(exp.activeTmplToken),
          sentContainsTargetSigToken: rawStr.includes(exp.targetSigToken),
          sentContainsTargetTmplToken: rawStr.includes(exp.targetTmplToken),
        };
      });
      oracle.checkUiUnifiedComposerSigTemplate(sigTemplateChecks);
    }
    if (unifiedCommandPaletteSpamExpectations.length > 0) {
      const inspectServerSpamState = (
        providerKind: string,
        email: string,
        subject: string,
      ): { serverInSpam: boolean; serverInInbox: boolean; serverLocation: string } => {
        if (providerKind === "gmail") {
          const gmb = gmail.getMailbox(email);
          const msg = [...gmb.messages.values()].find((m) => m.subject === subject);
          return {
            serverInSpam: Boolean(msg && msg.labelIds.includes("SPAM")),
            serverInInbox: Boolean(msg && msg.labelIds.includes("INBOX")),
            serverLocation: msg ? `labels=[${msg.labelIds.join(",")}]` : "missing",
          };
        }
        if (providerKind === "imap" || providerKind === "proton") {
          const srv = providerKind === "imap" ? imap : proton;
          const mbs = srv.getUserMailboxes(email);
          const foundFolders: string[] = [];
          for (const [fname, folder] of mbs.entries()) {
            if (folder.messages.some((m) => m.parsed.subject === subject)) {
              foundFolders.push(fname);
            }
          }
          return {
            serverInSpam: foundFolders.some((f) => /^(spam|junk)$/i.test(f)),
            serverInInbox: foundFolders.includes("INBOX"),
            serverLocation: foundFolders.length > 0 ? `folders=[${foundFolders.join(",")}]` : "missing",
          };
        }
        if (providerKind === "ews") {
          const emb = ews.getMailbox(email);
          const inboxId = emb.resolveFolder("inbox")?.id;
          const junkId = emb.resolveFolder("junkemail")?.id;
          const item = [...emb.items.values()].find((i) => i.subject === subject);
          const folderName = item ? (emb.folders.get(item.parentFolderId)?.displayName ?? item.parentFolderId) : "missing";
          return {
            serverInSpam: Boolean(item && junkId && item.parentFolderId === junkId),
            serverInInbox: Boolean(item && inboxId && item.parentFolderId === inboxId),
            serverLocation: item ? `folder=${folderName} (${item.parentFolderId})` : "missing",
          };
        }
        if (providerKind === "msgraph") {
          const gmb = graph.getMailbox(email);
          const inboxId = gmb.resolveFolder("inbox")?.id;
          const junkId = gmb.resolveFolder("junkemail")?.id;
          const msg = [...gmb.messages.values()].find((m) => m.subject === subject);
          const folderName = msg ? (gmb.folders.get(msg.parentFolderId)?.displayName ?? msg.parentFolderId) : "missing";
          return {
            serverInSpam: Boolean(msg && junkId && msg.parentFolderId === junkId),
            serverInInbox: Boolean(msg && inboxId && msg.parentFolderId === inboxId),
            serverLocation: msg ? `folder=${folderName} (${msg.parentFolderId})` : "missing",
          };
        }
        return { serverInSpam: false, serverInInbox: false, serverLocation: "unknown-provider" };
      };
      const cpSpamChecks: UnifiedCommandPaletteSpamCheck[] = unifiedCommandPaletteSpamExpectations.map((exp) => ({
        ...exp,
        ...inspectServerSpamState(exp.targetProviderKind, exp.targetEmail, exp.subject),
      }));
      oracle.checkUiUnifiedCommandPaletteSpam(cpSpamChecks);
    }
    if (unifiedUndoTrashExpectations.length > 0) {
      const inspectServerTrashState = (
        providerKind: string,
        email: string,
        subject: string,
      ): { serverInInbox: boolean; serverInTrash: boolean; serverLocation: string } => {
        if (providerKind === "gmail") {
          const gmb = gmail.getMailbox(email);
          const msg = [...gmb.messages.values()].find((m) => m.subject === subject);
          return {
            serverInInbox: Boolean(msg && msg.labelIds.includes("INBOX")),
            serverInTrash: Boolean(msg && msg.labelIds.includes("TRASH")),
            serverLocation: msg ? `labels=[${msg.labelIds.join(",")}]` : "missing",
          };
        }
        if (providerKind === "imap" || providerKind === "proton") {
          const srv = providerKind === "imap" ? imap : proton;
          const mbs = srv.getUserMailboxes(email);
          const foundFolders: string[] = [];
          for (const [fname, folder] of mbs.entries()) {
            if (folder.messages.some((m) => m.parsed.subject === subject)) {
              foundFolders.push(fname);
            }
          }
          return {
            serverInInbox: foundFolders.includes("INBOX"),
            serverInTrash: foundFolders.some((f) => /^(trash|deleted items|bin)$/i.test(f)),
            serverLocation: foundFolders.length > 0 ? `folders=[${foundFolders.join(",")}]` : "missing",
          };
        }
        if (providerKind === "ews") {
          const emb = ews.getMailbox(email);
          const inboxId = emb.resolveFolder("inbox")?.id;
          const trashId = emb.resolveFolder("deleteditems")?.id;
          const item = [...emb.items.values()].find((i) => i.subject === subject);
          const folderName = item ? (emb.folders.get(item.parentFolderId)?.displayName ?? item.parentFolderId) : "missing";
          return {
            serverInInbox: Boolean(item && inboxId && item.parentFolderId === inboxId),
            serverInTrash: Boolean(item && trashId && item.parentFolderId === trashId),
            serverLocation: item ? `folder=${folderName} (${item.parentFolderId})` : "missing",
          };
        }
        if (providerKind === "msgraph") {
          const gmb = graph.getMailbox(email);
          const inboxId = gmb.resolveFolder("inbox")?.id;
          const trashId = gmb.resolveFolder("deleteditems")?.id;
          const msg = [...gmb.messages.values()].find((m) => m.subject === subject);
          const folderName = msg ? (gmb.folders.get(msg.parentFolderId)?.displayName ?? msg.parentFolderId) : "missing";
          return {
            serverInInbox: Boolean(msg && inboxId && msg.parentFolderId === inboxId),
            serverInTrash: Boolean(msg && trashId && msg.parentFolderId === trashId),
            serverLocation: msg ? `folder=${folderName} (${msg.parentFolderId})` : "missing",
          };
        }
        return { serverInInbox: false, serverInTrash: false, serverLocation: "unknown-provider" };
      };
      const undoTrashChecks: UnifiedUndoTrashCheck[] = unifiedUndoTrashExpectations.map((exp) => ({
        ...exp,
        ...inspectServerTrashState(exp.targetProviderKind, exp.targetEmail, exp.subject),
      }));
      oracle.checkUiUnifiedUndoTrash(undoTrashChecks);
    }
    if (unifiedTrashLeakExpectations.length > 0) {
      oracle.checkUiUnifiedTrashLeak(unifiedTrashLeakExpectations);
    }
    if (unifiedSnoozePinExpectations.length > 0) {
      oracle.checkUiUnifiedSnoozePin(unifiedSnoozePinExpectations);
    }
    if (attachmentLibrarySpamTrashLeakExpectations.length > 0) {
      oracle.checkUiAttachmentLibrarySpamTrashLeak(attachmentLibrarySpamTrashLeakExpectations);
    }
    if (attachmentMoveRekeyExpectations.length > 0) {
      oracle.checkUiAttachmentMoveRekey(attachmentMoveRekeyExpectations);
    }
    if (smartFolderTrashSpamLeakExpectations.length > 0) {
      oracle.checkUiSmartFolderTrashSpamLeak(smartFolderTrashSpamLeakExpectations);
    }
    if (unifiedComposerAvailabilityExpectations.length > 0) {
      oracle.checkUiUnifiedComposerAvailabilityLeak(unifiedComposerAvailabilityExpectations);
    }
    if (contactSidebarLeakExpectations.length > 0) {
      const findSentRawForContactCompose = (providerKind: string, email: string, token: string): Buffer | undefined => {
        if (providerKind === "gmail") {
          const gmb = gmail.getMailbox(email);
          return [...gmb.messages.values()].find(
            (m) => m.labelIds.includes("SENT") && m.raw.toString("utf8").includes(token),
          )?.raw;
        }
        if (providerKind === "imap" || providerKind === "proton") {
          const smtpSrv = providerKind === "imap" ? imapSmtp : protonSmtp;
          return smtpSrv.receivedMessages.find((m) => m.raw.toString("utf8").includes(token))?.raw;
        }
        if (providerKind === "ews") {
          const emb = ews.getMailbox(email);
          const item = emb.sentItems.find((i) =>
            (i.raw ?? i.mimeContent)?.toString("utf8").includes(token),
          );
          return item?.raw ?? item?.mimeContent;
        }
        if (providerKind === "msgraph") {
          const gmb = graph.getMailbox(email);
          return gmb.sentMessages.find((m) => m.raw.toString("utf8").includes(token))?.raw;
        }
        return undefined;
      };
      const contactSidebarChecks: ContactSidebarLeakCheck[] = contactSidebarLeakExpectations.map((exp) => {
        const targetRaw = findSentRawForContactCompose(exp.otherProviderKind, exp.otherEmail, exp.composeToken);
        const wrongActiveRaw = findSentRawForContactCompose(exp.activeProviderKind, exp.activeEmail, exp.composeToken);
        return {
          ...exp,
          composeSentOnTargetAccount: Boolean(targetRaw),
          composeLeakedOnWrongActiveAccount: Boolean(wrongActiveRaw),
        };
      });
      oracle.checkUiContactSidebarLeak(contactSidebarChecks);
    }
    if (tasksAccountScopeExpectations.length > 0) {
      oracle.checkUiTasksAccountScope(tasksAccountScopeExpectations);
    }
    if (searchBulkSelectExpectations.length > 0) {
      oracle.checkUiSearchBulkSelect(searchBulkSelectExpectations);
    }
    if (settingsPeopleAndAutocompleteLeakExpectations.length > 0) {
      oracle.checkUiSettingsPeopleAndAutocompleteLeak(settingsPeopleAndAutocompleteLeakExpectations);
    }
    if (replyDraftFollowupExpectations.length > 0) {
      const wave79Checks: ReplyDraftFollowupDataLossCheck[] = replyDraftFollowupExpectations.map((exp) => {
        let followupStillOnServerInbox = false;
        let draftStillOnServerDrafts = false;
        if (exp.providerKind === "gmail") {
          const gmb = gmail.getMailbox(exp.email);
          followupStillOnServerInbox = [...gmb.messages.values()].some(
            (m) =>
              ((m.textBody ?? "").includes(exp.followupMarker) || (m.htmlBody ?? "").includes(exp.followupMarker)) &&
              m.labelIds.includes("INBOX") &&
              !m.labelIds.includes("TRASH"),
          );
          draftStillOnServerDrafts = [...gmb.drafts.values()].some((d) => {
            const m = gmb.messages.get(d.messageId);
            return Boolean(
              m && ((m.textBody ?? "").includes(exp.draftMarker) || (m.htmlBody ?? "").includes(exp.draftMarker)),
            );
          });
        } else if (exp.providerKind === "msgraph") {
          const gmb = graph.getMailbox(exp.email);
          const inboxId = gmb.resolveFolder("inbox")?.id;
          const draftsId = gmb.resolveFolder("drafts")?.id;
          followupStillOnServerInbox = [...gmb.messages.values()].some(
            (m) =>
              ((m.bodyContent ?? "").includes(exp.followupMarker) ||
                (m.bodyPreview ?? "").includes(exp.followupMarker)) &&
              m.parentFolderId === inboxId &&
              !m.isDraft,
          );
          draftStillOnServerDrafts = [...gmb.messages.values()].some(
            (m) =>
              ((m.bodyContent ?? "").includes(exp.draftMarker) || (m.bodyPreview ?? "").includes(exp.draftMarker)) &&
              (m.parentFolderId === draftsId || m.isDraft),
          );
        } else if (exp.providerKind === "ews") {
          const emb = ews.getMailbox(exp.email);
          const inboxId = emb.resolveFolder("inbox")?.id;
          const draftsId = emb.resolveFolder("drafts")?.id;
          followupStillOnServerInbox = [...emb.items.values()].some(
            (i) => (i.body ?? "").includes(exp.followupMarker) && i.parentFolderId === inboxId && !i.isDraft,
          );
          draftStillOnServerDrafts = [...emb.items.values()].some(
            (i) => (i.body ?? "").includes(exp.draftMarker) && (i.parentFolderId === draftsId || i.isDraft),
          );
        }
        return {
          ...exp,
          followupStillOnServerInbox,
          draftStillOnServerDrafts,
        };
      });
      oracle.checkUiReplyDraftFollowupDataLoss(wave79Checks);
    }
    if (scheduledSendUndoAndReplyExpectations.length > 0) {
      const parseMimeHeaders = (
        raw?: Buffer,
      ): { inReplyTo: string | null; references: string | null; to: string | null; cc: string | null } => {
        if (!raw) return { inReplyTo: null, references: null, to: null, cc: null };
        const text = raw.toString("utf8");
        const sep = text.indexOf("\r\n\r\n");
        const lfSep = text.indexOf("\n\n");
        const headerBlock = sep >= 0 ? text.slice(0, sep) : lfSep >= 0 ? text.slice(0, lfSep) : text;
        const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, " ");
        let inReplyTo: string | null = null;
        let references: string | null = null;
        let to: string | null = null;
        let cc: string | null = null;
        for (const line of unfolded.split(/\r?\n/)) {
          const colon = line.indexOf(":");
          if (colon <= 0) continue;
          const name = line.slice(0, colon).trim().toLowerCase();
          const val = line.slice(colon + 1).trim();
          if (name === "in-reply-to" && inReplyTo === null) inReplyTo = val;
          if (name === "references" && references === null) references = val;
          if (name === "to" && to === null) to = val;
          if (name === "cc" && cc === null) cc = val;
        }
        return { inReplyTo, references, to, cc };
      };
      const findSentRawForProvider = (providerKind: string, email: string, token: string): Buffer | undefined => {
        if (providerKind === "gmail") {
          const gmb = gmail.getMailbox(email);
          return [...gmb.messages.values()].find(
            (m) => m.labelIds.includes("SENT") && m.raw.toString("utf8").includes(token),
          )?.raw;
        }
        if (providerKind === "imap" || providerKind === "proton") {
          const smtpSrv = providerKind === "imap" ? imapSmtp : protonSmtp;
          return smtpSrv.receivedMessages.find((m) => m.raw.toString("utf8").includes(token))?.raw;
        }
        if (providerKind === "ews") {
          const emb = ews.getMailbox(email);
          const item = emb.sentItems.find((i) =>
            (i.raw ?? i.mimeContent)?.toString("utf8").includes(token),
          );
          return item?.raw ?? item?.mimeContent;
        }
        if (providerKind === "msgraph") {
          const gmb = graph.getMailbox(email);
          return gmb.sentMessages.find((m) => m.raw.toString("utf8").includes(token))?.raw;
        }
        return undefined;
      };
      const wave80Checks: ScheduledSendUndoAndReplyFidelityCheck[] = scheduledSendUndoAndReplyExpectations.map((exp) => {
        const targetRaw = findSentRawForProvider(exp.undoTargetProviderKind, exp.undoTargetEmail, exp.undoBodyToken);
        const wrongActiveRaw = findSentRawForProvider("gmail", exp.undoActiveEmail, exp.undoBodyToken);
        const anyUndoRaw = targetRaw ?? wrongActiveRaw;
        const anyUndoText = anyUndoRaw?.toString("utf8") ?? "";
        const undoAttachmentInSentMime = Boolean(anyUndoRaw && anyUndoText.includes(exp.undoAttachmentName));
        const undoQuoteInSentMime = Boolean(anyUndoRaw && anyUndoText.includes(exp.undoQuoteMarker));

        const schedRaw = findSentRawForProvider(exp.schedProviderKind, exp.schedEmail, exp.schedBodyToken);
        const schedHdrs = parseMimeHeaders(schedRaw);
        // Check if quoted-comma recipient was split mid-quote (e.g., `"Smith, Bob" <bob@...>` -> `"Smith, Bob" <bob@...>` vs broken `"Smith` / `Bob" <bob@...>`)
        let schedRecipientSplitCorrupted = false;
        const combinedRecipients = `${schedHdrs.to ?? ""} ${schedHdrs.cc ?? ""}`;
        if (schedRaw) {
          // If the header contains an unbalanced quote or split fragment like `"Doe, Jane"` turned into `"Doe` + `, ` + `Jane"` without enclosing quotes, OR if SMTP rcptTo got broken fragments
          if (exp.schedProviderKind === "imap" || exp.schedProviderKind === "proton") {
            const smtpSrv = exp.schedProviderKind === "imap" ? imapSmtp : protonSmtp;
            const smtpMsg = smtpSrv.receivedMessages.find((m) => m.raw.toString("utf8").includes(exp.schedBodyToken));
            if (smtpMsg) {
              const hasBadRcpt = smtpMsg.rcptTo.some((r) => !r.includes("@") || r.includes('"'));
              const hasExpectedRcpt = smtpMsg.rcptTo.some((r) =>
                r.toLowerCase().includes(exp.schedQuotedRecipientEmail.toLowerCase()),
              );
              if (hasBadRcpt || !hasExpectedRcpt) schedRecipientSplitCorrupted = true;
            }
          }
          // Check raw header for split quoted-name artifacts (e.g. `=?...?=` or unmatched `"` around comma)
          const checkHdrUnbalanced = (h: string | null): boolean => {
            if (!h) return false;
            // Count unescaped double quotes
            const quotes = (h.match(/"/g) ?? []).length;
            if (quotes % 2 !== 0) return true;
            // Detect `"Last, First"` split into `Last` and `First"` or `"Last, ` where comma is outside quotes
            return /"[^",]+,\s*[^",]+</.test(h);
          };
          if (checkHdrUnbalanced(schedHdrs.to) || checkHdrUnbalanced(schedHdrs.cc)) {
            schedRecipientSplitCorrupted = true;
          }
          if (!combinedRecipients.toLowerCase().includes(exp.schedQuotedRecipientEmail.toLowerCase())) {
            schedRecipientSplitCorrupted = true;
          }
        }

        return {
          ...exp,
          undoSentViaTargetServer: Boolean(targetRaw),
          undoSentViaWrongActiveServer: Boolean(wrongActiveRaw),
          undoAttachmentInSentMime,
          undoQuoteInSentMime,
          schedSentFound: Boolean(schedRaw),
          schedInReplyTo: schedHdrs.inReplyTo,
          schedReferences: schedHdrs.references,
          schedToHeader: schedHdrs.to,
          schedCcHeader: schedHdrs.cc,
          schedRecipientSplitCorrupted,
        };
      });
      oracle.checkUiScheduledSendUndoAndReplyFidelity(wave80Checks);
    }
    if (inlineReplyUndoSendExpectations.length > 0) {
      const hasGmailSentToken = (email: string, token: string): boolean => {
        const mb = gmail.getMailbox(email);
        if (!mb) return false;
        for (const msg of mb.messages.values()) {
          if (msg.labelIds.includes("SENT") && msg.raw.toString("utf8").includes(token)) {
            return true;
          }
        }
        return false;
      };
      const wave81Checks: InlineReplyUndoSendCheck[] = inlineReplyUndoSendExpectations.map((exp) => ({
        ...exp,
        standaloneSentToServer: hasGmailSentToken(exp.email, exp.standaloneReplyToken),
        overlapReplySentToServer: hasGmailSentToken(exp.email, exp.overlapReplyToken),
        composerFirstSentToServer: hasGmailSentToken(exp.email, exp.composerBodyToken),
      }));
      oracle.checkUiInlineReplyUndoSend(wave81Checks);
    }
    await oracle.checkLiveSearchFtsResilience(searchProbeExpectations);

    const finalStats = oracle.readAccountStats();
    console.log("\n=== Post-Chaos Account State ===");
    for (const st of finalStats) {
      console.log(`  ${st.accountId.padEnd(10)} (${st.provider.padEnd(9)}): ${st.messageCount} msgs, ${st.threadCount} threads`);
    }

    const reportPath = path.join(tmpDir, "chaos-report.json");
    fs.writeFileSync(
      reportPath,
      JSON.stringify(
        {
          seed: cli.seed,
          attackCount: attackEvents.length,
          findings: oracle.findings,
          initialStats,
          finalStats,
          attackEvents,
        },
        null,
        2,
      ),
    );

    const fatals = oracle.findings.filter((f) => f.severity === "fatal" || f.severity === "error");
    console.log(`\n=== Chaos Summary ===`);
    console.log(`  Attacks executed : ${attackEvents.length}`);
    console.log(`  Findings (fatal/error): ${fatals.length}`);
    console.log(`  Findings (warnings)   : ${oracle.findings.length - fatals.length}`);
    for (const f of oracle.findings) {
      console.log(`  [${f.severity.toUpperCase()}][${f.source}] ${f.message}`);
    }
    if (cli.keepTmp) console.log(`  Temp dir preserved: ${tmpDir}`);

    if (fatals.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    await oracle.close();
    if (!electronProc.killed) {
      electronProc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 1500));
      if (!electronProc.killed) electronProc.kill("SIGKILL");
    }
    await Promise.allSettled([
      gmail.stop(),
      imap.stop(),
      imapSmtp.stop(),
      proton.stop(),
      protonSmtp.stop(),
      ews.stop(),
      graph.stop(),
      new Promise<void>((resolve) => admin.server.close(() => resolve())),
    ]);
    if (!cli.keepTmp) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  console.error("[chaos-runner] fatal:", err);
  process.exit(1);
});
