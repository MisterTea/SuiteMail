import { isIOS } from "@/platform/ios";
import { notifyNewlySyncedMail } from "../notifications/newMail";
import { importBackgroundMail } from "./androidBackgroundSync";
import { getGmailClient } from "./tokenManager";
import { initialSync, deltaSync, syncInitialChanges, syncLabels, backfillBodies, filterUnfilteredThreads, BODY_PREFETCH_DAYS, type SyncProgress } from "./sync";
import { getAccount, clearAccountHistoryId } from "../db/accounts";
import { setSetting } from "../db/settings";
import { getThreadCountForAccount, deleteAllThreadsForAccount } from "../db/threads";
import { deleteAllMessagesForAccount } from "../db/messages";
import { imapInitialSync, imapDeltaSync } from "../imap/imapSync";
import {
  restoreSettingsForAccount,
  supportsSettingsSidecarSync,
  syncSettingsForAccount,
} from "../imap/settingsSidecarSync";
import {
  syncGmailSidecarMetadata,
  syncPendingDeepEmailInspectionMetadata,
} from "../imap/metadataSidecarSync";
import { syncGraphAccount } from "../microsoft/graphSync";
import { syncEwsAccount } from "../microsoft/ewsSync";
import { clearAllFolderSyncStates } from "../db/folderSyncState";
import { ensureFreshToken } from "../oauth/oauthTokenManager";
import { hasCalendarSupport, getCalendarProvider } from "../calendar/providerFactory";
import { getVisibleCalendars, upsertCalendar, updateCalendarSyncToken } from "../db/calendars";
import { upsertCalendarEvent, deleteEventByRemoteId } from "../db/calendarEvents";
import { classifyError } from "@/utils/networkErrors";
import { platformInvoke } from "@/platform";
import { isEmbeddedProtonHost } from "@/services/proton/androidProtonBridge";
import { getMailboxSyncPeriod } from "../sync/mailboxSyncPeriod";
import { accountsChangingProvider } from "../sync/accountsChangingProvider";

const SYNC_INTERVAL_MS = 60_000; // 60 seconds — delta syncs are lightweight (single API call when idle)
const RECENT_DELTA_WINDOW_MS = 15_000;
/**
 * Wall-clock budget per sync cycle for backfill work (initial listing, then body downloads), shared by
 * the Gmail accounts being synced. New-mail polling always runs first and is not limited.
 */
export const GMAIL_BACKFILL_BUDGET_MS = 45_000;
const BACKFILL_CONTINUE_DELAY_MS = 2_000;
const MAX_CONCURRENT_BACKFILLS = 2;
const ANDROID_RESUME_WINDOW_MS = 15_000;
const ANDROID_RESUME_RETRY_MS = 1_000;

interface PrioritySyncEntry {
  done: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
}

let syncTimer: ReturnType<typeof setInterval> | null = null;
const backfillContinueTimers = new Map<string, ReturnType<typeof setTimeout>>();
const accountSyncs = new Map<string, Promise<void>>();
const pendingFullSync = new Set<string>();
const pendingPrioritySync = new Map<string, PrioritySyncEntry>();
const pendingMailboxChanges = new Set<string>();
const recentDeltas = new Map<string, number>();
const fastRetryAt = new Map<string, number>();
let backgroundImportPromise: Promise<void> | null = null;
let activeBackfills = 0;
const backfillWaiters: Array<() => void> = [];
let androidSyncForeground: boolean | undefined;
let androidResumedAt: number | undefined;

export function setAndroidSyncForeground(isActive: boolean | undefined): void {
  if (androidSyncForeground === isActive) return;
  androidSyncForeground = isActive;
  androidResumedAt = isActive ? Date.now() : undefined;
}

function isAndroidSyncPaused(): boolean {
  return androidSyncForeground === false;
}

async function withBackfillSlot<T>(work: () => Promise<T>): Promise<T> {
  if (activeBackfills >= MAX_CONCURRENT_BACKFILLS) {
    await new Promise<void>((resolve) => backfillWaiters.push(resolve));
  }
  activeBackfills++;
  try {
    return await work();
  } finally {
    activeBackfills--;
    const next = backfillWaiters.shift();
    if (next) next();
  }
}

function importBackgroundMailOnce(): Promise<void> {
  if (!backgroundImportPromise) {
    backgroundImportPromise = importBackgroundMail()
      .then(() => undefined)
      .catch((error) => {
        console.warn("Background mail import failed:", error);
      })
      .finally(() => {
        backgroundImportPromise = null;
      });
  }
  return backgroundImportPromise!;
}

export type SyncStatusCallback = (
  accountId: string,
  status: "syncing" | "done" | "waiting" | "interrupted" | "error",
  progress?: SyncProgress,
  error?: string,
) => void;

let statusCallback: SyncStatusCallback | null = null;

export function onSyncStatus(cb: SyncStatusCallback): () => void {
  statusCallback = cb;
  return () => {
    statusCallback = null;
  };
}

function reportSyncedMessages(accountId: string, count: number): void {
  if (count > 0) statusCallback?.(accountId, "syncing", { phase: "messages", current: count, total: 0 });
}

/**
 * Run a sync for a single Gmail API account (initial or delta).
 */
async function syncGmailAccount(accountId: string): Promise<{ hasCursor: boolean; storedAny: boolean; complete: boolean }> {
  const client = await getGmailClient(accountId);
  const account = await getAccount(accountId);

  if (!account) {
    throw new Error("Account not found");
  }

  const syncDays = await getMailboxSyncPeriod(accountId);
  // Always sync .settings/* (filters, rules, general settings, image allowlist) across all time,
  // regardless of the mailbox retention/sync period.
  const settingsSync = syncSettingsForAccount(accountId).catch((err) => {
    console.warn("[syncManager] Could not refresh Gmail .settings sidecars:", err);
  });
  let messagesSynced = 0;
  let storedAny = false;
  let reportedDeltaTotal = false;
  const noteStored = (count: number) => {
    if (count > 0) storedAny = true;
  };
  const onMessagesStored = (count: number) => {
    noteStored(count);
    messagesSynced += count;
    if (account.history_id) {
      if (!reportedDeltaTotal) reportSyncedMessages(accountId, messagesSynced);
    } else {
      statusCallback?.(accountId, "syncing", { phase: "recent", current: messagesSynced, total: 0 });
    }
  };
  // Backfill until this account's cycle budget is used, then resume next cycle.
  const deadline = Date.now() + GMAIL_BACKFILL_BUDGET_MS;
  // A new sync request for this mailbox or a background pause takes priority over backfill.
  const shouldStop = () => isAndroidSyncPaused() || pendingFullSync.has(accountId) ||
    pendingMailboxChanges.has(accountId) || pendingPrioritySync.has(accountId);
  // Threads stored without client-side filtering are hidden from mail lists; filtering them is local-only,
  // so it goes before the network-bound backfill uses up the budget.
  const filterStored = async () => {
    const marked = await filterUnfilteredThreads(accountId, { deadline, shouldStop });
    if (marked > 0) storedAny = true;
    return marked;
  };
  // Historical backfill runs silently — don't mix older mail into the header's "X messages synced" counter.
  const backfill = async (reportProgress = false, pruneMissingThreads = false) => {
    await filterStored();
    await withBackfillSlot(() =>
      initialSync(client, accountId, syncDays, reportProgress ? (progress) => {
        statusCallback?.(accountId, "syncing", {
          ...progress,
          phase: progress.phase === "messages" ? "threads" : progress.phase,
        });
      } : undefined, { deadline, shouldStop, onMessagesStored: noteStored, ...(pruneMissingThreads ? { pruneMissingThreads: true } : {}) }),
    );
  };

  const started = Date.now();
  await settingsSync;
  await syncGmailSidecarMetadata(accountId, syncDays).catch((err) => {
    console.warn("[syncManager] Could not refresh Gmail .metadata sidecar:", err);
  });
  void syncPendingDeepEmailInspectionMetadata(accountId);
  console.info(`[sync] Gmail ${account.history_id ? "delta" : "initial"} sync for ${accountId} started`);
  let deltaPaused = false;
  if (account.history_id) {
    // Delta sync
    try {
      if (!hasRecentDelta(accountId) && canCheckMail(accountId)) {
        if (typeof client.listLabels === "function") {
          await syncLabels(client, accountId).catch((err) => {
            console.warn(`[syncManager] Could not refresh Gmail labels for ${accountId}:`, err);
          });
        }
        await deltaSync(client, accountId, account.history_id, undefined, onMessagesStored, (progress) => {
          if (progress.total > 0) reportedDeltaTotal = true;
          statusCallback?.(accountId, "syncing", progress);
        }, {
          shouldStop: isAndroidSyncPaused,
          onPaused: () => { deltaPaused = true; },
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err ?? "");
      if (message === "HISTORY_EXPIRED") {
        // Persist prune intent BEFORE clearing the cursor so a transient error during
        // getProfile()/listThreads() cannot lose pruneMissingThreads on the next retry.
        await setSetting(`gmail_needs_prune:${accountId}`, "1", { skipNotify: true });
        // Clear the expired account cursor so subsequent cycles can poll live changes during backfill.
        await clearAccountHistoryId(accountId);
        await backfill(false, true);
      } else {
        throw err;
      }
    }
  } else {
    // New mail gets priority; a bounded backfill must not hold the queue for hours.
    statusCallback?.(accountId, "syncing", { phase: "recent", current: 0, total: 0 });
    await syncInitialChanges(client, accountId, onMessagesStored);
    await backfill(true);
  }

  await filterStored();

  // Low priority: bodies for mail stored from metadata, recent mail first. Only once the listing is done.
  const listingComplete = Boolean((await getAccount(accountId))?.history_id);
  if (Date.now() < deadline && listingComplete && !deltaPaused && !shouldStop()) {
    await withBackfillSlot(async () => {
      await backfillBodies(client, accountId, { deadline, shouldStop, sinceMs: Date.now() - BODY_PREFETCH_DAYS * 86_400_000 });
      await backfillBodies(client, accountId, { deadline, shouldStop });
    });
  }
  const hasCursor = listingComplete;
  const complete = hasCursor && !deltaPaused;
  // console.log (not info) so this lands in the same diagnostic channel as "Syncing account".
  // A cycle that returns without a cursor used to leave no completion line at all.
  console.log(`[syncManager] Gmail sync cycle for ${accountId} ${complete ? "finished" : "paused"} (has_sync_cursor=${hasCursor}, stored_mail=${storedAny}, new_messages=${messagesSynced}, ${Math.round((Date.now() - started) / 100) / 10}s)`);
  if (!hasCursor) {
    console.log(`[syncManager] Initial Gmail sync for ${accountId} has no sync cursor yet and will resume on the next cycle`);
  }
  return { hasCursor, storedAny, complete };
}

/**
 * Run a sync for a single IMAP account (initial or delta).
 */
async function syncImapAccount(accountId: string, shouldYield: () => boolean): Promise<{ complete: boolean; ranInitialSync: boolean }> {
  const account = await getAccount(accountId);

  if (!account) {
    throw new Error("Account not found");
  }

  // Refresh OAuth2 token before syncing (if applicable)
  if (account.auth_method === "oauth2") {
    await ensureFreshToken(account);
  }

  const syncDays = await getMailboxSyncPeriod(accountId);
  const embeddedProton = isEmbeddedProtonHost(account.imap_host);

  if (account.history_id) {
    // Delta sync — IMAP uses folder-level UID tracking
    const result = await imapDeltaSync(accountId, syncDays, (count) => reportSyncedMessages(accountId, count), {
      shouldStop: () => isAndroidSyncPaused() || shouldYield(),
    });

    // Recovery: if delta sync found nothing new but the DB has no threads,
    // the previous initial sync likely failed or stored data incorrectly.
    // Force a full re-sync to recover.
    if (!result.complete || result.messages.length > 0 || await getThreadCountForAccount(accountId) !== 0) {
      return { complete: result.complete, ranInitialSync: false };
    }
    console.warn(`[syncManager] IMAP delta sync returned 0 new messages and DB has 0 threads for ${accountId} — forcing full re-sync`);
    await clearAccountHistoryId(accountId);
    await clearAllFolderSyncStates(accountId);
  }

  // On a fresh embedded Proton Mail account, Bridge downloads and decrypts the mailbox
  // into its local IMAP cache asynchronously after login. Wait for it (reporting progress)
  // so initial sync doesn't complete early with 0 conversations.
  if (embeddedProton) {
    await waitForEmbeddedProtonBridgeSync(accountId, account.email);
  }

  await withBackfillSlot(() =>
    imapInitialSync(accountId, syncDays, (progress) => {
      if (account.history_id) {
        if (progress.phase === "messages") reportSyncedMessages(accountId, progress.current);
        return;
      }
      const phase = progress.phase === "folders" ? "labels"
        : progress.phase === "threading" || progress.phase === "storing_threads" ? "organizing"
        : progress.phase;
      if (phase !== "done") {
        statusCallback?.(accountId, "syncing", { phase, current: progress.current, total: progress.total });
      }
    }),
  );

  // If Bridge is still syncing after the first pass and the DB still has 0 threads,
  // wait for Bridge to finish and run one more pass before leaving the syncing state.
  if (embeddedProton && (await getThreadCountForAccount(accountId)) === 0) {
    const stillSyncing = await waitForEmbeddedProtonBridgeSync(accountId, account.email, 120_000);
    if (stillSyncing) {
      await clearAccountHistoryId(accountId);
      await clearAllFolderSyncStates(accountId);
      await withBackfillSlot(() =>
        imapInitialSync(accountId, syncDays, (progress) => {
          const phase = progress.phase === "folders" ? "labels"
            : progress.phase === "threading" || progress.phase === "storing_threads" ? "organizing"
            : progress.phase;
          if (phase !== "done") {
            statusCallback?.(accountId, "syncing", { phase, current: progress.current, total: progress.total });
          }
        }),
      );
    }
  }

  return { complete: Boolean((await getAccount(accountId))?.history_id), ranInitialSync: true };
}

interface ProtonBridgeSyncStatus {
  syncing?: boolean;
  syncProgress?: number;
  syncFinished?: boolean;
}

async function isEmbeddedProtonBridgeSyncing(account: { imap_host?: string | null; email: string }): Promise<boolean> {
  if (!isEmbeddedProtonHost(account.imap_host)) return false;
  try {
    const status = await platformInvoke<ProtonBridgeSyncStatus>("proton_status", { email: account.email });
    return Boolean(status?.syncing);
  } catch {
    return false;
  }
}

/**
 * Poll the embedded Proton Bridge until its initial mailbox sync finishes (or maxWaitMs elapses),
 * forwarding sync progress to the UI so the user sees live progress instead of an empty inbox.
 * Returns true if Bridge was actively syncing during the wait.
 */
async function waitForEmbeddedProtonBridgeSync(
  accountId: string,
  email: string,
  maxWaitMs = 45_000,
): Promise<boolean> {
  const pollIntervalMs = 1_200;
  const deadline = Date.now() + maxWaitMs;
  let sawSyncing = false;

  while (Date.now() < deadline) {
    let status: ProtonBridgeSyncStatus | null = null;
    try {
      status = await platformInvoke<ProtonBridgeSyncStatus>("proton_status", { email });
    } catch {
      return sawSyncing;
    }
    if (!status?.syncing) {
      return sawSyncing;
    }
    sawSyncing = true;
    const raw = typeof status.syncProgress === "number" && Number.isFinite(status.syncProgress)
      ? Math.max(0, Math.min(1, status.syncProgress))
      : 0;
    const pct = Math.round(raw * 100);
    statusCallback?.(accountId, "syncing", {
      phase: pct > 0 ? "messages" : "labels",
      current: pct,
      total: 100,
    });
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
  return sawSyncing;
}

/**
 * Sync calendars for a single account via the CalendarProvider abstraction.
 * Discovers calendars, syncs events for each visible calendar, stores results in DB.
 */
async function syncCalendarForAccount(accountId: string): Promise<void> {
  if (isIOS()) return;
  try {
    const supported = await hasCalendarSupport(accountId);
    if (!supported) return;

    const provider = await getCalendarProvider(accountId);

    // Discover/update calendars
    const calendarInfos = await provider.listCalendars();
    for (const cal of calendarInfos) {
      await upsertCalendar({
        accountId,
        provider: provider.type,
        remoteId: cal.remoteId,
        displayName: cal.displayName,
        color: cal.color,
        isPrimary: cal.isPrimary,
      });
    }

    // Sync events for each visible calendar
    const visibleCals = await getVisibleCalendars(accountId);
    for (const cal of visibleCals) {
      try {
        const syncResult = await provider.syncEvents(cal.remote_id, cal.sync_token ?? undefined);

        // Upsert created/updated events
        for (const event of [...syncResult.created, ...syncResult.updated]) {
          await upsertCalendarEvent({
            accountId,
            googleEventId: event.remoteEventId,
            summary: event.summary,
            description: event.description,
            location: event.location,
            startTime: event.startTime,
            endTime: event.endTime,
            isAllDay: event.isAllDay,
            status: event.status,
            organizerEmail: event.organizerEmail,
            attendeesJson: event.attendeesJson,
            htmlLink: event.htmlLink,
            calendarId: cal.id,
            remoteEventId: event.remoteEventId,
            etag: event.etag,
            icalData: event.icalData,
            uid: event.uid,
          });
        }

        // Delete removed events
        for (const remoteId of syncResult.deletedRemoteIds) {
          await deleteEventByRemoteId(cal.id, remoteId);
        }

        // Update sync token
        if (syncResult.newSyncToken || syncResult.newCtag) {
          await updateCalendarSyncToken(cal.id, syncResult.newSyncToken, syncResult.newCtag);
        }
      } catch (err) {
        console.warn(`[syncManager] Calendar sync failed for ${cal.display_name ?? cal.remote_id}:`, err);
      }
    }

    // Emit event for UI update
    window.dispatchEvent(new CustomEvent("suitemail-calendar-sync-done"));
  } catch (err) {
    console.warn(`[syncManager] Calendar sync failed for account ${accountId}:`, err);
  }
}

/**
 * Run a sync for a single account (initial or delta).
 * Routes to Gmail or IMAP sync based on account provider.
 * Returns true if the account's initial sync is still incomplete and should continue soon.
 */
async function syncAccountInternal(accountId: string, shouldYield: () => boolean, canRetry = true): Promise<boolean> {
  if (accountsChangingProvider.has(accountId)) return false;
  const resumedAtStart = androidResumedAt;
  const startedOnResume = resumedAtStart !== undefined && Date.now() - resumedAtStart < ANDROID_RESUME_WINDOW_MS;
  try {
    const account = await getAccount(accountId);

    if (!account) {
      throw new Error("Account not found");
    }
    if (account.is_active === 0) return false;
    if (!canCheckMail(accountId)) return false;

    if (!account.history_id && account.provider !== "sandbox" && account.provider !== "caldav") {
      statusCallback?.(accountId, "syncing", { phase: "connecting", current: 0, total: 0 });
    } else {
      statusCallback?.(accountId, "syncing");
    }

    console.log(`[syncManager] Syncing account ${accountId} (provider=${account.provider}, has_sync_cursor=${Boolean(account.history_id)})`);
    let gmailCycle: { hasCursor: boolean; storedAny: boolean; complete: boolean } | undefined;

    if (account.provider === "sandbox") {
      statusCallback?.(accountId, "done", { phase: "done", current: 0, total: 0 });
      return false;
    }

    if (account.provider === "caldav") {
      // CalDAV-only accounts — skip email sync, only sync calendar
      await syncCalendarForAccount(accountId);
      statusCallback?.(accountId, "done", { phase: "done", current: 0, total: 0 });
      return false;
    }

    let complete = true;
    let ranInitialSync = !account.history_id;
    const shouldYieldPagedSync = () => isAndroidSyncPaused() || shouldYield();
    if (account.provider === "ews") {
      complete = await syncEwsAccount(accountId, (phase, current, total) => {
        statusCallback?.(accountId, "syncing", {
          phase: phase === "folders" ? "labels" : phase === "done" ? "done" : "messages",
          current,
          total,
        });
      }, undefined, {
        shouldYield: shouldYieldPagedSync,
      });
    } else if (account.provider === "msgraph") {
      const result = await syncGraphAccount(accountId, (phase, current, total) => {
        statusCallback?.(accountId, "syncing", {
          phase: phase === "folders" ? "labels" : phase === "done" ? "done" : "messages",
          current,
          total,
        });
      }, undefined, {
        skipDelta: hasRecentDelta(accountId),
        shouldYield: shouldYieldPagedSync,
      });
      complete = result?.complete ?? true;
    } else if (account.provider === "imap") {
      const imapResult = await syncImapAccount(accountId, shouldYield);
      complete = imapResult.complete;
      ranInitialSync = ranInitialSync || imapResult.ranInitialSync;
    } else {
      gmailCycle = await syncGmailAccount(accountId);
      complete = gmailCycle.complete;
    }

    if (account.provider === "imap" || account.provider === "ews" || account.provider === "msgraph") {
      // Never send notifications during initial sync (including forced re-syncs,
      // incomplete multi-cycle initial syncs, or while embedded Proton Bridge is still syncing).
      const shouldNotify =
        Boolean(account.history_id) &&
        complete &&
        !ranInitialSync &&
        !(await isEmbeddedProtonBridgeSyncing(account));
      await notifyNewlySyncedMail(accountId, account.last_sync_at, shouldNotify).catch((error) => {
        console.warn("Could not process new mail notifications", error);
      });
    }

    // "waiting" means the first sync is unfinished. Pass phase "done" only when this
    // cycle saved mail, so the UI can drop the error without pretending the listing finished.
    const savedMail = Boolean(gmailCycle?.storedAny);
    if (savedMail) statusCallback?.(accountId, complete ? "done" : "waiting", { phase: "done", current: 0, total: 0 });
    else statusCallback?.(accountId, complete ? "done" : "waiting");

    // Sync calendar alongside email (non-blocking — calendar errors don't affect email sync)
    syncCalendarForAccount(accountId).catch((err) => {
      console.warn(`[syncManager] Calendar sync error for ${accountId}:`, err);
    });
    return !complete && savedMail;
  } catch (err) {
    const { type, message } = classifyError(err);
    if (type === "network") {
      if (isAndroidSyncPaused()) {
        statusCallback?.(accountId, "interrupted");
        return false;
      }
      if (canRetry && androidSyncForeground && (startedOnResume || resumedAtStart !== androidResumedAt)) {
        console.warn(`[syncManager] Retrying account ${accountId} after Android resumed:`, message);
        await new Promise<void>((resolve) => setTimeout(resolve, ANDROID_RESUME_RETRY_MS));
        if (androidSyncForeground) {
          return await syncAccountInternal(accountId, shouldYield, false);
        } else {
          statusCallback?.(accountId, "interrupted");
        }
        return false;
      }
    }
    console.error(`[syncManager] Sync failed for account ${accountId}:`, message);
    if (type === "server" || type === "network" || type === "quota") {
      console.log(`[syncManager] Sync for account ${accountId} will retry on the next cycle (${type})`);
    }
    statusCallback?.(accountId, "error", undefined, message);
    return false;
  }
}

function hasRecentDelta(accountId: string): boolean {
  const last = recentDeltas.get(accountId);
  return last !== undefined && Date.now() - last < RECENT_DELTA_WINDOW_MS;
}

function online(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

function canCheckMail(accountId: string): boolean {
  return Date.now() >= (fastRetryAt.get(accountId) ?? 0);
}

async function drainMailboxChange(id: string): Promise<void> {
  if (isAndroidSyncPaused() || !online()) return;
  if (accountsChangingProvider.has(id) || !canCheckMail(id)) return;
  try {
    const account = await getAccount(id);
    if (!account?.is_active || !account.history_id) return;
    let complete = true;
    let changed: boolean;
    if (account.provider === "imap") {
      if (account.auth_method === "oauth2") await ensureFreshToken(account);
      const days = await getMailboxSyncPeriod(id);
      const result = await imapDeltaSync(id, days, undefined, {
        inboxOnly: true,
        shouldStop: isAndroidSyncPaused,
      });
      complete = result.complete;
      changed = result.messages.length > 0 || result.recoveredFilters;
    } else if (account.provider === "msgraph") {
      const result = await syncGraphAccount(id, undefined, undefined, { deltaOnly: true });
      complete = result?.complete ?? false;
      changed = result?.changed ?? false;
    } else if (account.provider === "gmail_api" || account.provider === "gmail") {
      const client = await getGmailClient(id);
      changed = await deltaSync(client, id, account.history_id, undefined, undefined, undefined, {
        shouldStop: isAndroidSyncPaused,
        onPaused: () => { complete = false; },
      });
    } else {
      return;
    }
    if (complete) recentDeltas.set(id, Date.now());
    fastRetryAt.delete(id);
    if (!changed) return;
    if (account.provider === "imap" || account.provider === "msgraph") {
      const shouldNotify = complete && !(await isEmbeddedProtonBridgeSyncing(account));
      await notifyNewlySyncedMail(id, account.last_sync_at, shouldNotify);
    }
    statusCallback?.(id, complete ? "done" : "waiting");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("HISTORY_EXPIRED") || message.includes("DELTA_EXPIRED")) {
      await clearAccountHistoryId(id);
      pendingFullSync.add(id);
    } else {
      const retryAfter = Number(message.match(/retry[- ]after[:= ]+(\d+)/i)?.[1] ?? 0);
      fastRetryAt.set(id, Date.now() + Math.max(60, retryAfter) * 1_000);
    }
  }
}

function clearBackfillTimer(accountId: string): void {
  const timer = backfillContinueTimers.get(accountId);
  if (timer) {
    clearTimeout(timer);
    backfillContinueTimers.delete(accountId);
  }
}

function runAccountSync(accountId: string, requestFull: boolean): Promise<void> {
  if (isAndroidSyncPaused() || !online()) return Promise.resolve();
  if (requestFull) pendingFullSync.add(accountId);

  const existing = accountSyncs.get(accountId);
  if (existing) return existing;

  clearBackfillTimer(accountId);

  let incomplete = false;
  const loop = (async () => {
    try {
      if (pendingFullSync.has(accountId) || pendingPrioritySync.has(accountId)) {
        await importBackgroundMailOnce();
      }
      while (!isAndroidSyncPaused() && online()) {
        const priority = pendingPrioritySync.get(accountId);
        if (priority) {
          pendingFullSync.delete(accountId);
          pendingMailboxChanges.delete(accountId);
          recentDeltas.delete(accountId);
          fastRetryAt.delete(accountId);
          incomplete = await syncAccountInternal(accountId, () => false);
          if (!isAndroidSyncPaused() && online()) {
            pendingPrioritySync.delete(accountId);
            priority.resolve();
          }
          continue;
        }
        if (pendingMailboxChanges.has(accountId)) {
          pendingMailboxChanges.delete(accountId);
          await drainMailboxChange(accountId);
          continue;
        }
        if (pendingFullSync.has(accountId)) {
          pendingFullSync.delete(accountId);
          incomplete = await syncAccountInternal(accountId, () => pendingPrioritySync.has(accountId));
          continue;
        }
        break;
      }
      if (!online()) {
        const priority = pendingPrioritySync.get(accountId);
        if (priority) {
          pendingPrioritySync.delete(accountId);
          priority.reject(new Error("Network is offline"));
        }
      }
    } catch (error) {
      const priority = pendingPrioritySync.get(accountId);
      if (priority) {
        pendingPrioritySync.delete(accountId);
        priority.reject(error);
      }
      throw error;
    } finally {
      accountSyncs.delete(accountId);
    }

    // While foreground periodic sync is active, continue incomplete initial backfills shortly after
    // yielding instead of idling for the full 60s polling interval.
    if (syncTimer && incomplete && !isAndroidSyncPaused() && online()) {
      clearBackfillTimer(accountId);
      const timer = setTimeout(() => {
        backfillContinueTimers.delete(accountId);
        if (syncTimer && !isAndroidSyncPaused() && online()) void runAccountSync(accountId, true);
      }, BACKFILL_CONTINUE_DELAY_MS);
      backfillContinueTimers.set(accountId, timer);
    }
  })();

  accountSyncs.set(accountId, loop);
  return loop;
}

export function requestMailboxSync(accountId: string): void {
  if (isAndroidSyncPaused() || !online()) return;
  pendingMailboxChanges.add(accountId);
  void runAccountSync(accountId, false);
}

export async function withAccountSyncPaused<T>(accountId: string, work: () => Promise<T>): Promise<T> {
  if (accountsChangingProvider.has(accountId)) throw new Error("This account is already being updated.");
  accountsChangingProvider.add(accountId);
  try {
    await accountSyncs.get(accountId);
    return await work();
  } finally {
    accountsChangingProvider.delete(accountId);
    recentDeltas.delete(accountId);
    fastRetryAt.delete(accountId);
  }
}

async function runSync(accountIds: string[]): Promise<void> {
  if (isAndroidSyncPaused() || !online()) return;
  const uniqueIds = [...new Set(accountIds)];
  if (uniqueIds.length === 0) return;
  await Promise.all(uniqueIds.map((id) => runAccountSync(id, true)));
}

/** Sync a mailbox needed for a message or notification the user is opening. */
export function syncMailboxForOpen(accountId: string): Promise<void> {
  if (!online()) return Promise.reject(new Error("Network is offline"));
  const existing = pendingPrioritySync.get(accountId);
  if (existing) return existing.done;
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const done = new Promise<void>((resolveSync, rejectSync) => {
    resolve = resolveSync;
    reject = rejectSync;
  });
  pendingPrioritySync.set(accountId, { done, resolve, reject });
  void runAccountSync(accountId, false).catch(() => {});
  return done;
}

/**
 * Run sync for a single account, queuing a follow-up if already running.
 */
export async function syncAccount(accountId: string): Promise<void> {
  return runAccountSync(accountId, true);
}

/**
 * Start the background sync timer for all accounts.
 * When `skipImmediateSync` is true the first periodic sync is deferred to the
 * next interval tick — useful when the caller already triggered a sync for a
 * newly-added account and doesn't want existing accounts to block it.
 */
export function startBackgroundSync(accountIds: string[], skipImmediateSync = false, firstAccountId?: string): void {
  stopBackgroundSync();

  if (!skipImmediateSync) {
    const immediateIds = firstAccountId && accountIds.includes(firstAccountId)
      ? [firstAccountId, ...accountIds.filter((id) => id !== firstAccountId)]
      : accountIds;
    void runSync(immediateIds);
  }

  // Periodic sync
  syncTimer = setInterval(() => {
    void runSync(accountIds);
  }, SYNC_INTERVAL_MS);
}

/**
 * Stop the background sync timer.
 */
export function stopBackgroundSync(): void {
  pendingMailboxChanges.clear();
  recentDeltas.clear();
  for (const timer of backfillContinueTimers.values()) {
    clearTimeout(timer);
  }
  backfillContinueTimers.clear();
  if (syncTimer) {
    clearInterval(syncTimer);
    syncTimer = null;
  }
}

/**
 * Trigger an immediate sync for all provided accounts.
 * Waits for completion even if a background sync is in progress.
 */
export async function triggerSync(accountIds: string[]): Promise<void> {
  for (const id of accountIds) {
    recentDeltas.delete(id);
    fastRetryAt.delete(id);
  }
  await runSync(accountIds);
}

async function resetMailboxSync(accountId: string): Promise<void> {
  await clearAccountHistoryId(accountId);
  await setSetting(`gmail_initial_sync:${accountId}`, "", { skipNotify: true });
  await clearAllFolderSyncStates(accountId);
}

/**
 * Clear history IDs and perform a full re-sync for all provided accounts.
 * This re-downloads all threads from scratch.
 */
export async function forceFullSync(accountIds: string[]): Promise<void> {
  let repairedProton = false;
  const ready: string[] = [];
  const failures: unknown[] = [];
  for (const id of accountIds) {
    try {
      await withAccountSyncPaused(id, async () => {
        const account = await getAccount(id);
        if (!repairedProton && isEmbeddedProtonHost(account?.imap_host)) {
          repairedProton = true;
          try {
            await platformInvoke("proton_repair");
          } catch (err) {
            console.warn("[syncManager] Proton Bridge repair failed before full resync:", err);
          }
        }
        if (account?.is_active && supportsSettingsSidecarSync(account)) await restoreSettingsForAccount(account);
        await resetMailboxSync(id);
      });
      ready.push(id);
    } catch (err) {
      failures.push(err);
    }
  }
  if (ready.length) await runSync(ready);
  if (failures.length) throw new AggregateError(failures, "Could not prepare all mailboxes for full resync");
}

/**
 * Restore mailbox settings from IMAP, clear cached mail, and run a fresh sync.
 */
export async function resyncAccount(accountId: string): Promise<void> {
  await withAccountSyncPaused(accountId, async () => {
    const account = await getAccount(accountId);
    if (isEmbeddedProtonHost(account?.imap_host)) {
      try {
        await platformInvoke("proton_repair");
      } catch (err) {
        console.warn("[syncManager] Proton Bridge repair failed before resync:", err);
      }
    }
    if (account && supportsSettingsSidecarSync(account)) await restoreSettingsForAccount(account);
    await deleteAllThreadsForAccount(accountId);
    await deleteAllMessagesForAccount(accountId);
    await resetMailboxSync(accountId);
  });
  await runSync([accountId]);
}
