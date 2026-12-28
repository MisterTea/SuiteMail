import { useComposerStore } from "../../stores/composerStore";
import { navigateToLabel } from "../../router/navigate";
import { Capacitor } from "@capacitor/core";
import { registerPluginOnce } from "@/platform/pluginRegistry";
import { LocalNotifications } from "@capacitor/local-notifications";
import { getDb } from "../db/connection";
import { getMessagesForThread } from "../db/messages";
import { getThreadById } from "../db/threads";
import { getThreadForReading } from "../db/threadForReading";
import { getVipSenders } from "../db/notificationVips";
import { useAccountStore } from "@/stores/accountStore";
import { useToastStore } from "@/stores/toastStore";
import { useUIStore } from "@/stores/uiStore";
import { areMailboxNotificationsEnabled, getAccountNotificationPreferences, isDuringQuietHours } from "./notificationPreferences";
import { createBackgroundChecker } from "../backgroundCheckers";
import { normalizeEmail } from "@/utils/emailUtils";
import { isNoReplyAddress } from "@/utils/noReply";
import { getMailboxAiBoolean } from "../ai/mailboxAiSettings";
import { isAiAvailable } from "../ai/providerManager";
import { generateSmartReplies, summarizeInboxThread } from "../ai/aiService";
import { getAllAccounts } from "../db/accounts";
import { archiveThread, markThreadRead, sendEmail } from "../emailActions";
import { escapeHtml } from "../../utils/sanitize";
import { getDefaultSignature } from "../db/signatures";
import { buildRawEmail } from "../../utils/emailBuilder";
import { upsertContact } from "../db/contacts";
import { isAppReady, whenAppReady } from "../appReady";
import { rememberThreadHint } from "./openHints";
import { executeUnsubscribe, isSafeUnsubscribeUrl, parseUnsubscribeHeaders } from "../unsubscribe/unsubscribeManager";

let nextNotificationId = Date.now() % 1_000_000_000;
const SUMMARY_TIMEOUT_MS = 20_000;
const SMART_REPLIES_TIMEOUT_MS = 5_000;

export type MailNotificationActionType = "archive" | "mark_read" | "reply" | "unsubscribe";
export type NotificationActionToastOutcome = "success" | "queued" | "failed";

export interface MailNotificationActionEvent {
  id?: string;
  action: MailNotificationActionType;
  replyText?: string;
  context?: NotificationContext;
}

/** @deprecated Use MailNotificationActionType. */
export type AndroidNotificationActionType = MailNotificationActionType;
/** @deprecated Use MailNotificationActionEvent. */
export type AndroidNotificationActionEvent = MailNotificationActionEvent;

/** iOS: categories registered natively (NotificationActions.swift) carrying Archive / Mark as read / Reply (or Unsubscribe). */
export const IOS_MAIL_NOTIFICATION_CATEGORY = "NEW_MAIL";
export const IOS_MAIL_NOTIFICATION_UNSUBSCRIBE_CATEGORY = "NEW_MAIL_UNSUBSCRIBE";

function hasActionableUnsubscribe(context?: NotificationContext): boolean {
  if (!context?.listUnsubscribe) return false;
  const parsed = parseUnsubscribeHeaders(context.listUnsubscribe, context.listUnsubscribePost ?? null);
  return Boolean((parsed.httpUrl && isSafeUnsubscribeUrl(parsed.httpUrl)) || parsed.mailtoAddress);
}

/**
 * The native side of mail notification actions. Android implements it in SuiteMailPlugin.java ("SuiteMail"),
 * iOS in SuiteMailPlugin.swift ("SuiteMailIOS"); the JS action handler below is shared.
 */
interface MailNotificationsPlugin {
  showNotification(options: {
    id: number;
    title: string;
    body: string;
    largeBody?: string;
    timestamp?: number;
    group?: string;
    groupTitle?: string;
    extra?: NotificationContext;
    smartReplies?: string[];
  }): Promise<void>;
  getPendingNotificationActions?(): Promise<{ actions: MailNotificationActionEvent[] }>;
  acknowledgeNotificationAction?(options: { id: string; outcome?: NotificationActionToastOutcome }): Promise<void>;
  showNotificationActionToast?(options: {
    action: MailNotificationActionType;
    outcome: NotificationActionToastOutcome;
  }): Promise<void>;
  clearThreadNotifications?(options: {
    accountId: string;
    threadId: string;
    messageIds?: string[];
  }): Promise<void>;
  clearAccountNotifications?(options: {
    accountId: string;
  }): Promise<void>;
  addListener(
    eventName: "mailNotificationOpened",
    listenerFunc: (context: NotificationContext) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  addListener(
    eventName: "mailNotificationAction",
    listenerFunc: (event: MailNotificationActionEvent) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

interface AndroidMailNotificationsPlugin extends MailNotificationsPlugin {
  claimGmailArrival(options: { accountId: string; messageId: string }): Promise<{ claimed: boolean }>;
}

let androidMailNotifications: AndroidMailNotificationsPlugin | null = null;
let iosMailNotifications: MailNotificationsPlugin | null = null;

function getAndroidMailNotifications(): AndroidMailNotificationsPlugin | null {
  if (Capacitor.getPlatform() !== "android") return null;
  if (!androidMailNotifications) {
    // Shared with platform/android.ts, which registers the same "SuiteMail" plugin.
    androidMailNotifications = registerPluginOnce<AndroidMailNotificationsPlugin>("SuiteMail");
  }
  return androidMailNotifications;
}

/**
 * Never return or `await` the plugin proxy itself: Capacitor proxies answer every property, `then` included,
 * so resolving a promise with one forwards `then` to native code and never settles. Load it, then read it
 * synchronously.
 */
async function loadIosMailNotifications(): Promise<void> {
  if (Capacitor.getPlatform() !== "ios" || iosMailNotifications) return;
  // Reuse the plugin proxy platform/ios.ts registered; registering "SuiteMailIOS" twice only warns.
  iosMailNotifications = (await import("@/platform/ios")).iosNative as unknown as MailNotificationsPlugin;
}

async function getNativeMailNotifications(): Promise<{ plugin: MailNotificationsPlugin | null }> {
  await loadIosMailNotifications();
  return { plugin: getAndroidMailNotifications() ?? iosMailNotifications };
}

export function normalizeNotificationTimestamp(
  value?: number | string | Date | null,
): number | undefined {
  if (value == null) return undefined;
  let ms: number;
  if (value instanceof Date) {
    ms = value.getTime();
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const numeric = Number(trimmed);
    ms = Number.isFinite(numeric) ? numeric : Date.parse(trimmed);
  } else {
    ms = value;
  }
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return Math.trunc(ms < 10_000_000_000 ? ms * 1000 : ms);
}

export async function requestMailNotificationPermission(): Promise<boolean> {
  const platform = Capacitor.getPlatform();
  if (platform === "android" || platform === "ios") {
    const current = await LocalNotifications.checkPermissions();
    return (current.display === "granted" ? current : await LocalNotifications.requestPermissions()).display === "granted";
  }
  if (typeof Notification === "undefined") return false;
  return Notification.permission === "granted" || (Notification.permission === "default" && await Notification.requestPermission() === "granted");
}

async function getNotificationSummary(accountId: string, threadId: string, signal: AbortSignal): Promise<string | null> {
  if (!(await getMailboxAiBoolean("ai_auto_summarize", accountId)) || signal.aborted) return null;
  const available = Capacitor.getPlatform() === "android"
    ? await getMailboxAiBoolean("ai_enabled", accountId)
    : await isAiAvailable(accountId);
  if (!available || signal.aborted) return null;
  const thread = await getThreadById(accountId, threadId);
  if (!thread || signal.aborted) return null;
  return summarizeInboxThread({
    accountId,
    id: threadId,
    subject: thread.subject,
    lastMessageAt: thread.last_message_at ?? 0,
    messageCount: thread.message_count,
  }, signal);
}

async function getNotificationPreview(snippet: string, context?: NotificationContext): Promise<string> {
  const fallback = snippet.replace(/\s+/g, " ").trim();
  if (!context?.accountId || !context.threadId) return fallback;

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(null);
      }, SUMMARY_TIMEOUT_MS);
    });
    const summary = await Promise.race([
      getNotificationSummary(context.accountId, context.threadId, controller.signal).catch(() => null),
      timeout,
    ]);
    return summary || fallback;
  } finally {
    clearTimeout(timer);
  }
}

async function getNotificationSmartReplies(context?: NotificationContext): Promise<string[]> {
  if (!context?.accountId || !context.threadId) return [];
  if (isNoReplyAddress(context.fromAddress ?? null)) return [];

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const fetchReplies = async (): Promise<string[]> => {
      if (!(await isAiAvailable(context.accountId))) return [];
      const messages = await getMessagesForThread(context.accountId!, context.threadId!);
      if (!messages || messages.length === 0) return [];
      const replies = await generateSmartReplies(context.threadId!, context.accountId!, messages);
      return Array.isArray(replies)
        ? replies.map((r) => r.trim()).filter(Boolean).slice(0, 3)
        : [];
    };
    const timeout = new Promise<string[]>((resolve) => {
      timer = setTimeout(() => resolve([]), SMART_REPLIES_TIMEOUT_MS);
    });
    return await Promise.race([
      fetchReplies().catch(() => []),
      timeout,
    ]);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function notifyPlatform(
  title: string,
  body: string,
  context?: NotificationContext,
  snippet?: string,
  timestamp?: number | string | Date,
  individual = false,
): Promise<void> {
  const when = normalizeNotificationTimestamp(timestamp);
  const accountId = context?.accountId;
  const mailboxGroup = accountId ? `mailbox:${accountId}` : undefined;
  const desktopGroup = accountId && !individual ? mailboxGroup : undefined;
  const groupTitle = accountId
    ? useAccountStore.getState().accounts.find((account) => account.id === accountId)?.email
    : undefined;
  try {
    if (!(await areMailboxNotificationsEnabled(accountId))) return;
    const platform = Capacitor.getPlatform();
    if (platform === "android" || platform === "ios") {
      if ((await LocalNotifications.checkPermissions()).display !== "granted") return;
      const preview = snippet === undefined ? "" : await getNotificationPreview(snippet, context);
      const canUnsubscribe = hasActionableUnsubscribe(context);
      const smartReplies = platform === "android" && snippet !== undefined && !canUnsubscribe
        ? await getNotificationSmartReplies(context)
        : [];
      if (!(await areMailboxNotificationsEnabled(accountId))) return;
      const formattedBody = preview ? `${body} — ${preview}` : body;
      const largeBody = preview ? `${body}\n${preview}` : undefined;
      if (platform === "android") {
        const nativeNotifications = getAndroidMailNotifications();
        if (nativeNotifications?.showNotification) {
          await nativeNotifications.showNotification({
            id: ++nextNotificationId,
            title,
            body: formattedBody,
            ...(largeBody ? { largeBody } : {}),
            ...(when !== undefined ? { timestamp: when } : {}),
            group: mailboxGroup,
            groupTitle,
            extra: context ?? {},
            ...(smartReplies.length > 0 ? { smartReplies } : {}),
          });
          return;
        }
      }
      const id = ++nextNotificationId;
      await LocalNotifications.schedule({ notifications: [
        {
          id,
          title,
          body: formattedBody,
          ...(largeBody ? { largeBody } : {}),
          ...(platform === "android" ? { smallIcon: "ic_launcher_foreground", isExactNotification: false } : {}),
          ...(platform === "ios" && context?.threadId && context.accountId
            ? { actionTypeId: canUnsubscribe ? IOS_MAIL_NOTIFICATION_UNSUBSCRIBE_CATEGORY : IOS_MAIL_NOTIFICATION_CATEGORY }
            : {}),
          ...(platform === "ios" && mailboxGroup ? { threadIdentifier: mailboxGroup } : {}),
          group: mailboxGroup,
          extra: context ?? {},
        },
      ] });
    } else if (typeof Notification !== "undefined" && Notification.permission === "granted") {
      const desktop = typeof window !== "undefined" ? window.supermail : undefined;
      if (accountId && desktop?.isElectron && desktop.invoke && desktop.on
        && await desktop.invoke<boolean>("show_grouped_mail_notification", {
          title, body, group: desktopGroup, groupTitle, accountId, threadId: context?.threadId,
        })) return;

      const options: NotificationOptions & { timestamp?: number } = when !== undefined
        ? { body, timestamp: when }
        : { body };
      const notification = new Notification(title, options);
      trackWebNotification(notification, context);
      notification.onclick = () => {
        untrackWebNotification(notification, context);
        void openNotification(context);
      };
    }
  } catch (error) {
    console.warn("Could not show a mail notification", error);
  }
}

let initialized = false;

interface NotificationContext {
  threadId?: string;
  accountId?: string;
  fromAddress?: string;
  subject?: string;
  listUnsubscribe?: string;
  listUnsubscribePost?: string;
}

let lastNotificationContext: NotificationContext | null = null;
const recentContexts = new Map<string, NotificationContext>();
const activeWebNotifications = new Map<string, Set<Notification>>();

function webNotificationKey(accountId: string, threadId: string): string {
  return `${accountId}\0${threadId}`;
}

function trackWebNotification(notification: Notification, context?: NotificationContext): void {
  if (!context?.accountId) return;
  const key = webNotificationKey(context.accountId, context.threadId ?? "__summary__");
  let set = activeWebNotifications.get(key);
  if (!set) {
    set = new Set();
    activeWebNotifications.set(key, set);
  }
  set.add(notification);
  const cleanup = () => untrackWebNotification(notification, context);
  notification.onclose = cleanup;
}

function untrackWebNotification(notification: Notification, context?: NotificationContext): void {
  if (!context?.accountId) return;
  const key = webNotificationKey(context.accountId, context.threadId ?? "__summary__");
  const set = activeWebNotifications.get(key);
  if (!set) return;
  set.delete(notification);
  if (set.size === 0) activeWebNotifications.delete(key);
}

export interface ThreadNotificationMessageRef {
  id: string;
  imap_folder?: string | null;
  imap_uid?: number | null;
}

function collectNotificationMessageIds(
  accountId: string,
  messages?: ThreadNotificationMessageRef[],
): string[] {
  if (!messages || messages.length === 0) return [];
  const ids = new Set<string>();
  for (const message of messages) {
    const id = message.id?.trim();
    if (id) ids.add(id);
    const folder = message.imap_folder?.trim();
    if (folder && message.imap_uid != null && Number.isFinite(message.imap_uid)) {
      ids.add(`imap:${folder}:${message.imap_uid}`);
      ids.add(`imap-${accountId}-${folder}-${message.imap_uid}`);
    }
  }
  return [...ids];
}

function prunePendingBatchForThread(accountId: string, threadId: string): void {
  const batch = pendingMailBatches.get(accountId);
  if (!batch || batch.notifications.length === 0) return;
  const before = batch.notifications.length;
  batch.notifications = batch.notifications.filter((item) => item.ctx.threadId !== threadId);
  const removed = before - batch.notifications.length;
  if (removed <= 0) return;
  batch.count = Math.max(0, batch.count - removed);
  if (batch.count === 0) {
    if (batch.timer) clearTimeout(batch.timer);
    pendingMailBatches.delete(accountId);
  }
}

/**
 * Clears any active notification for a thread the user has just opened, across
 * mobile (Android/iOS native notifications) and desktop (Electron + Web Notifications),
 * as well as any not-yet-flushed notification in the batching window.
 */
export async function clearThreadNotifications(
  accountId: string,
  threadId: string,
  messages?: ThreadNotificationMessageRef[],
): Promise<void> {
  const cleanAccountId = accountId.trim();
  const cleanThreadId = threadId.trim();
  if (!cleanAccountId || !cleanThreadId) return;

  prunePendingBatchForThread(cleanAccountId, cleanThreadId);
  const recent = recentAccountNotifications.get(cleanAccountId);
  if (recent) {
    recent.count = Math.max(0, recent.count - 1);
    if (recent.count === 0) recentAccountNotifications.delete(cleanAccountId);
  }

  const platform = Capacitor.getPlatform();
  if (platform === "android" || platform === "ios") {
    const { plugin: nativeNotifications } = await getNativeMailNotifications();
    if (!nativeNotifications?.clearThreadNotifications) return;
    const messageIds = collectNotificationMessageIds(cleanAccountId, messages);
    await nativeNotifications
      .clearThreadNotifications({
        accountId: cleanAccountId,
        threadId: cleanThreadId,
        ...(messageIds.length > 0 ? { messageIds } : {}),
      })
      .catch(() => {});
    return;
  }

  const key = webNotificationKey(cleanAccountId, cleanThreadId);
  const webNotifications = activeWebNotifications.get(key);
  if (webNotifications) {
    activeWebNotifications.delete(key);
    for (const notification of webNotifications) {
      try {
        notification.close();
      } catch {
        // Ignore notifications that are already closed.
      }
    }
  }

  const desktop = typeof window !== "undefined" ? window.supermail : undefined;
  if (desktop?.isElectron && desktop.invoke) {
    await desktop
      .invoke("clear_thread_notifications", {
        accountId: cleanAccountId,
        threadId: cleanThreadId,
      })
      .catch(() => {});
  }
}

/**
 * Clears all active notifications for an account across desktop (Electron + Web)
 * and mobile (Android/iOS), e.g. when collapsing individual notifications into a
 * single grouped summary notification.
 */
export async function clearAccountNotifications(
  accountId: string,
  { resetRecent = true }: { resetRecent?: boolean } = {},
): Promise<void> {
  const cleanAccountId = accountId.trim();
  if (!cleanAccountId) return;

  if (resetRecent) {
    recentAccountNotifications.delete(cleanAccountId);
  }

  const platform = Capacitor.getPlatform();
  if (platform === "android" || platform === "ios") {
    const { plugin: nativeNotifications } = await getNativeMailNotifications();
    if (nativeNotifications?.clearAccountNotifications) {
      await nativeNotifications
        .clearAccountNotifications({ accountId: cleanAccountId })
        .catch(() => {});
    }
    return;
  }

  const prefix = `${cleanAccountId}\0`;
  for (const [key, webNotifications] of [...activeWebNotifications.entries()]) {
    if (!key.startsWith(prefix)) continue;
    activeWebNotifications.delete(key);
    for (const notification of webNotifications) {
      try {
        notification.close();
      } catch {
        // Ignore notifications that are already closed.
      }
    }
  }

  const desktop = typeof window !== "undefined" ? window.supermail : undefined;
  if (desktop?.isElectron && desktop.invoke) {
    await desktop
      .invoke("clear_account_notifications", {
        accountId: cleanAccountId,
      })
      .catch(() => {});
  }
}

export async function showAndFocusMainWindow(): Promise<void> {
  if (typeof window !== "undefined" && window.supermail?.isElectron && window.supermail.invoke) {
    await window.supermail.invoke('show_main_window');
    return;
  }
  if (typeof window !== "undefined") {
    window.focus();
  }
}

/**
 * Initialize notification permissions and action types.
 */
export async function initNotifications(): Promise<void> {
  if (initialized) return;
  initialized = true;

  const platform = Capacitor.getPlatform();
  if (platform === "android" || platform === "ios") {
    const { plugin: nativeNotifications } = await getNativeMailNotifications();
    if (nativeNotifications?.addListener) {
      await nativeNotifications.addListener("mailNotificationOpened", (context) => {
        void openNotification(context);
      }).catch((error) => console.warn("Could not listen for mail notification clicks", error));
      await nativeNotifications.addListener("mailNotificationAction", (event) => {
        void handleMailNotificationAction(event);
      }).catch((error) => console.warn("Could not listen for mail notification actions", error));
    }
    const drainPendingActions = () => {
      if (!nativeNotifications?.getPendingNotificationActions) return;
      void nativeNotifications.getPendingNotificationActions()
        .then(({ actions }) => {
          for (const event of actions ?? []) {
            void handleMailNotificationAction(event);
          }
        })
        .catch((error) => console.warn("Could not load pending mail notification actions", error));
    };
    drainPendingActions();
    if ((platform === "android" || platform === "ios") && typeof document !== "undefined") {
      // Actions tapped while the app was suspended or queued natively run once the app is back.
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") drainPendingActions();
      });
    }
    await LocalNotifications.addListener("localNotificationActionPerformed", ({ actionId, inputValue, notification }) => {
      const context = notification.extra as NotificationContext | undefined;
      if (platform === "ios" && (actionId === "archive" || actionId === "mark_read" || actionId === "reply")) {
        // Normally handled natively; this covers a tap routed through Capacitor before the native handler attached.
        void handleMailNotificationAction({
          id: `capacitor-${notification.id}-${actionId}-${Date.now()}`,
          action: actionId,
          replyText: inputValue,
          context,
        });
        return;
      }
      if (actionId !== "dismiss") void openNotification(context);
    }).catch((error) => console.warn("Could not listen for mail notification clicks", error));
  } else if (typeof window !== "undefined" && window.supermail?.isElectron) {
    window.supermail.on?.("supermail:mail-notification-opened", (context) => {
      openNotification(context as NotificationContext);
    });
  }
  const accounts = useAccountStore.getState().accounts.filter((account) => account.isActive && account.provider !== "caldav");
  const enabled = accounts.length
    ? (await Promise.all(accounts.map((account) => areMailboxNotificationsEnabled(account.id)))).some(Boolean)
    : await areMailboxNotificationsEnabled();
  if (enabled) {
    void requestMailNotificationPermission().catch(() => {});
  }
  digestChecker.start();
}

export async function sendEmailNotification(
  title: string,
  body: string,
  context?: NotificationContext,
  timestamp?: number | string | Date,
): Promise<void> {
  if (context) {
    lastNotificationContext = context;
    if (context.threadId) {
      recentContexts.set(context.threadId, context);
      // Keep only last 20 contexts
      if (recentContexts.size > 20) {
        const firstKey = recentContexts.keys().next().value;
        if (firstKey) recentContexts.delete(firstKey);
      }
    }
  }

  await notifyPlatform(title, body, context, undefined, timestamp);
}

/**
 * Show a notification for new emails.
 * Batches per account with a trailing idle window so a large sync
 * consolidates into one notification instead of flushing mid-sync.
 */
interface PendingMailNotification {
  timestamp?: number;
  from: string;
  subject: string;
  snippet: string;
  ctx: NotificationContext;
}

interface PendingMailBatch {
  count: number;
  timestamp?: number;
  notifications: PendingMailNotification[];
  timer?: ReturnType<typeof setTimeout>;
  startedAt: number;
}

const MAIL_BATCH_IDLE_MS = 2_000;
const MAIL_BATCH_MAX_MS = 30_000;
const MAIL_BATCH_GROUP_THRESHOLD = 8;
const MAIL_ROLLING_WINDOW_MS = 2 * 60 * 1000;

interface RecentAccountNotificationState {
  count: number;
  lastAt: number;
}

const pendingMailBatches = new Map<string | undefined, PendingMailBatch>();
const recentAccountNotifications = new Map<string | undefined, RecentAccountNotificationState>();
const notifyChains = new Map<string | undefined, Promise<void>>();

function accountEmailLabel(accountId?: string): string {
  if (!accountId) return "SuiteMail";
  return useAccountStore.getState().accounts.find((account) => account.id === accountId)?.email ?? "SuiteMail";
}

async function flushMailBatch(accountId: string | undefined): Promise<void> {
  const batch = pendingMailBatches.get(accountId);
  if (!batch) return;
  pendingMailBatches.delete(accountId);
  if (batch.timer) clearTimeout(batch.timer);

  const now = Date.now();
  const prev = recentAccountNotifications.get(accountId);
  const recentCount = prev && now - prev.lastAt <= MAIL_ROLLING_WINDOW_MS ? prev.count : 0;
  const { count, timestamp: when, notifications } = batch;
  const totalCount = recentCount + count;

  recentAccountNotifications.set(accountId, { count: totalCount, lastAt: now });

  if (totalCount < MAIL_BATCH_GROUP_THRESHOLD) {
    for (const { from, subject, snippet, ctx, timestamp } of notifications) {
      void notifyPlatform(from, subject || "(No subject)", ctx, snippet, timestamp, true);
    }
    return;
  }

  // Collapse any previously posted individual notifications or earlier summary for this
  // account into one grouped summary notification so rapid waves never flood the user.
  if (recentCount > 0 && accountId) {
    await clearAccountNotifications(accountId, { resetRecent: false });
  }

  const accountEmail = accountEmailLabel(accountId);
  void notifyPlatform(
    accountEmail,
    `You have ${totalCount} new emails in account ${accountEmail}`,
    { accountId },
    undefined,
    when,
  );
}

function scheduleMailBatchFlush(accountId: string | undefined, batch: PendingMailBatch): void {
  if (batch.timer) clearTimeout(batch.timer);
  const idleDeadline = Date.now() + MAIL_BATCH_IDLE_MS;
  const maxDeadline = batch.startedAt + MAIL_BATCH_MAX_MS;
  const delay = Math.max(0, Math.min(idleDeadline, maxDeadline) - Date.now());
  batch.timer = setTimeout(() => flushMailBatch(accountId), delay);
}

export function queueNewEmailNotification(
  from: string,
  subject: string,
  threadId?: string,
  accountId?: string,
  fromAddress?: string,
  snippet = "",
  timestamp?: number | string | Date,
  gmailMessageId?: string,
  unsubscribe?: { listUnsubscribe?: string | null; listUnsubscribePost?: string | null },
): void {
  // Serialize preference checks + batch updates per account so concurrent
  // sync arrivals cannot each open their own batch.
  const previous = notifyChains.get(accountId) ?? Promise.resolve();
  const next = previous
    .then(async () => {
      if (!(await areMailboxNotificationsEnabled(accountId))) return;
      if (accountId) {
        const preferences = await getAccountNotificationPreferences(accountId);
        if (!preferences.enabled) return;
        if (isDuringQuietHours(preferences)) {
          const vip = preferences.vipBypass && fromAddress
            && (await getVipSenders(accountId)).has(normalizeEmail(fromAddress));
          if (!vip) {
            if (preferences.digest) {
              const db = await getDb();
              await db.execute(`INSERT INTO quiet_mail_digest (account_id, count) VALUES ($1, 1)
                ON CONFLICT(account_id) DO UPDATE SET count = count + 1`, [accountId]);
            }
            return;
          }
        }
      }
      if (accountId && gmailMessageId) {
        const android = getAndroidMailNotifications();
        if (android && !(await android.claimGmailArrival({ accountId, messageId: gmailMessageId })).claimed) return;
      }

      const listUnsubscribe = unsubscribe?.listUnsubscribe?.trim() || undefined;
      const listUnsubscribePost = unsubscribe?.listUnsubscribePost?.trim() || undefined;
      const ctx: NotificationContext = {
        threadId,
        accountId,
        fromAddress,
        subject,
        ...(listUnsubscribe ? { listUnsubscribe } : {}),
        ...(listUnsubscribePost ? { listUnsubscribePost } : {}),
      };
      lastNotificationContext = ctx;
      const emailTimestamp = normalizeNotificationTimestamp(timestamp);
      const notification = { from, subject, snippet, ctx, timestamp: emailTimestamp };
      const existing = pendingMailBatches.get(accountId);
      if (existing) {
        existing.count++;
        if (existing.count < MAIL_BATCH_GROUP_THRESHOLD) existing.notifications.push(notification);
        if (existing.count === MAIL_BATCH_GROUP_THRESHOLD) existing.notifications = [];
        if (emailTimestamp !== undefined && (existing.timestamp === undefined || emailTimestamp > existing.timestamp)) {
          existing.timestamp = emailTimestamp;
        }
        scheduleMailBatchFlush(accountId, existing);
        return;
      }

      const batch: PendingMailBatch = {
        count: 1,
        timestamp: emailTimestamp,
        notifications: [notification],
        startedAt: Date.now(),
      };
      pendingMailBatches.set(accountId, batch);
      scheduleMailBatchFlush(accountId, batch);
    })
    .catch((error) => console.warn("Could not queue a mail notification", error));

  notifyChains.set(accountId, next.then(() => undefined, () => undefined));
}

/**
 * Determine if a new email should trigger a notification based on smart notification settings.
 * Pure function — no I/O, all config is passed in from the sync cycle.
 */
export function shouldNotifyForMessage(
  smartEnabled: boolean,
  allowedCategories: Set<string>,
  vipSenders: Set<string>,
  threadCategory: string | null,
  fromAddress?: string,
): boolean {
  if (!smartEnabled) return true; // Smart notifications off -> notify everything
  if (fromAddress && vipSenders.has(normalizeEmail(fromAddress))) return true; // VIP always notifies
  const category = threadCategory ?? "Primary"; // uncategorized defaults to Primary
  return allowedCategories.has(category);
}

/**
 * Show a notification for a follow-up reminder that fired.
 */
export function notifyFollowUpDue(
  subject: string,
  threadId?: string,
  accountId?: string,
): void {
  const ctx = { threadId, accountId, subject };
  lastNotificationContext = ctx;
  if (threadId) recentContexts.set(threadId, ctx);
  void notifyPlatform("Follow up needed", subject || "(No subject)", ctx);
}

/**
 * Show a notification for a snoozed email returning.
 */
export function notifySnoozeReturn(subject: string): void {
  void notifyPlatform("Snoozed email returned", subject || "(No subject)");
}

/**
 * Every notification tap ends here: Electron clicks, Android intent extras (warm and cold start, retained until
 * JS listens), and iOS taps through Capacitor's localNotificationActionPerformed (including the replay of a tap that
 * cold-launched the app). A cold start can deliver the tap before the database and router are up, so wait for
 * startup first. The thread may not be stored yet (native background code posted the notification before JS synced
 * it, or sync stores headers first); the thread view shows a loading state and fetches it.
 */
export async function openNotification(context?: NotificationContext): Promise<void> {
  void showAndFocusMainWindow();
  const tappedAt = Date.now();
  const ready = isAppReady();
  if (!ready && (context?.accountId || context?.threadId)) {
    startupNotificationAccountId = context.accountId ?? useAccountStore.getState().activeAccountId ?? undefined;
  }
  await whenAppReady();
  if (!context?.accountId && !context?.threadId) return;
  console.info(`[notifications] Opening notification thread=${context.threadId ?? "-"} account=${context.accountId ?? "-"} (app ${ready ? "already running" : `started up, waited ${Date.now() - tappedAt}ms`})`);
  const { accounts, activeAccountId, setActiveAccount } = useAccountStore.getState();
  const targetAccountId = context.accountId ?? activeAccountId;
  const account = accounts.find((item) => item.id === targetAccountId);
  if (context.accountId && !account) {
    // The account was removed since the notification was posted.
    navigateToLabel("inbox");
    return;
  }
  if (ready && targetAccountId) {
    void import("../gmail/syncManager")
      .then(({ syncMailboxForOpen }) => syncMailboxForOpen(targetAccountId))
      .catch(() => {});
  }
  const inboxLabel = account?.provider === "ews" ? "focused" : "inbox";
  if (context.threadId) {
    if (targetAccountId) {
      const { readFilter, setReadFilter } = useUIStore.getState();
      if (readFilter !== "all") {
        try {
          const row = await getThreadForReading(targetAccountId, context.threadId);
          if (
            (readFilter === "unread" && row?.is_read === 1) ||
            (readFilter === "read" && row?.is_read === 0)
          ) {
            setReadFilter("all");
          }
        } catch {
          // Don't block opening the notification if the read-state lookup fails.
        }
      }
    }
    if (context.accountId) {
      setActiveAccount(context.accountId);
      rememberThreadHint(context.accountId, context.threadId, context);
    }
    navigateToLabel(inboxLabel, { threadId: context.threadId });
  } else {
    if (context.accountId) setActiveAccount(context.accountId);
    navigateToLabel(inboxLabel);
  }
}

let startupNotificationAccountId: string | undefined;

export function getStartupNotificationAccountId(): string | undefined {
  return startupNotificationAccountId;
}

let flushingDigest = false;
const digestChecker = createBackgroundChecker("QuietMailDigest", async () => {
  if (flushingDigest) return;
  flushingDigest = true;
  try {
    const db = await getDb();
    const rows = await db.select<{ account_id: string; count: number; email: string }[]>(
      "SELECT d.account_id, d.count, a.email FROM quiet_mail_digest d JOIN accounts a ON a.id = d.account_id",
    );
    for (const row of rows) {
      if (!(await areMailboxNotificationsEnabled(row.account_id))) continue;
      const preferences = await getAccountNotificationPreferences(row.account_id);
      if (preferences.enabled && preferences.digest && isDuringQuietHours(preferences)) continue;
      if (preferences.enabled && preferences.digest) {
        await notifyPlatform(row.email, `${row.count} ${row.count === 1 ? "email" : "emails"} arrived during quiet hours`, { accountId: row.account_id });
      }
      // Preserve any messages queued after this digest was read.
      await db.execute("UPDATE quiet_mail_digest SET count = count - $2 WHERE account_id = $1", [row.account_id, row.count]);
      await db.execute("DELETE FROM quiet_mail_digest WHERE account_id = $1 AND count <= 0", [row.account_id]);
    }
  } finally {
    flushingDigest = false;
  }
}, 30_000);

const handledNotificationActions = new Set<string>();

function rememberHandledAction(id: string): boolean {
  if (handledNotificationActions.has(id)) return false;
  handledNotificationActions.add(id);
  if (handledNotificationActions.size > 100) {
    const oldest = handledNotificationActions.values().next().value;
    if (oldest) handledNotificationActions.delete(oldest);
  }
  return true;
}

async function resolveAccountEmail(accountId: string): Promise<string | null> {
  const inStore = useAccountStore.getState().accounts.find((account) => account.id === accountId);
  if (inStore?.email) return inStore.email;
  try {
    const accounts = await getAllAccounts();
    return accounts.find((account) => account.id === accountId)?.email ?? null;
  } catch {
    return null;
  }
}

export function notificationActionToastOutcome(
  result: { success: boolean; queued?: boolean } | null | undefined,
): NotificationActionToastOutcome {
  if (!result?.success) return "failed";
  if (result.queued) return "queued";
  return "success";
}

const NOTIFICATION_ACTION_TOAST_MESSAGES: Record<MailNotificationActionType, Record<NotificationActionToastOutcome, string>> = {
  archive: { success: "Archived", queued: "Will archive when online", failed: "Couldn't archive" },
  mark_read: { success: "Marked as read", queued: "Will mark as read when online", failed: "Couldn't mark as read" },
  reply: { success: "Reply sent", queued: "Will send reply when online", failed: "Couldn't send reply" },
  unsubscribe: { success: "Unsubscribed", queued: "Will unsubscribe when online", failed: "Couldn't unsubscribe" },
};

/** Same wording as Android's notification_toast_* strings and the iOS native feedback. */
export function notificationActionToastMessage(
  action: MailNotificationActionType,
  outcome: NotificationActionToastOutcome,
): string | null {
  return NOTIFICATION_ACTION_TOAST_MESSAGES[action]?.[outcome] ?? null;
}

/** Android shows a native toast; iOS has none, so the open app shows its in-app toast instead. */
async function showNotificationActionResult(
  nativeNotifications: MailNotificationsPlugin | null,
  action: MailNotificationActionType,
  outcome: NotificationActionToastOutcome,
): Promise<void> {
  if (Capacitor.getPlatform() === "ios") {
    const message = notificationActionToastMessage(action, outcome);
    if (message) useToastStore.getState().showToast({ message });
    return;
  }
  if (!nativeNotifications?.showNotificationActionToast) return;
  await nativeNotifications.showNotificationActionToast({ action, outcome }).catch(() => {});
}

/**
 * Executes Archive / Mark as read / Reply from a notification, on Android and iOS. The native side queues the
 * action and calls this with the same event shape; the outcome is reported back so native code can clear the
 * action and, on iOS, remove or replace the notification.
 */
export async function handleMailNotificationAction(event: MailNotificationActionEvent): Promise<void> {
  if (event.id && !rememberHandledAction(event.id)) return;

  const { plugin: nativeNotifications } = await getNativeMailNotifications();
  let outcome: NotificationActionToastOutcome = "failed";
  const finish = async (result: NotificationActionToastOutcome) => {
    outcome = result;
    await showNotificationActionResult(nativeNotifications, event.action, result);
  };
  const acknowledge = () => {
    if (event.id && nativeNotifications?.acknowledgeNotificationAction) {
      void nativeNotifications.acknowledgeNotificationAction({ id: event.id, outcome }).catch(() => {});
    }
  };
  const toast = finish;

  const accountId = event.context?.accountId;
  const threadId = event.context?.threadId;
  if (!accountId || !threadId) {
    await toast("failed");
    acknowledge();
    return;
  }

  try {
    const messages = await getMessagesForThread(accountId, threadId).catch(() => []);
    const messageIds = messages.map((m) => m.id);

    if (event.action === "archive") {
      const result = await archiveThread(accountId, threadId, messageIds);
      await toast(notificationActionToastOutcome(result));
      return;
    }

    if (event.action === "mark_read") {
      const result = await markThreadRead(accountId, threadId, messageIds, true);
      await toast(notificationActionToastOutcome(result));
      return;
    }

    if (event.action === "unsubscribe") {
      const unsubMessage = [...messages].reverse().find((m) => m.list_unsubscribe);
      const listUnsubscribe = event.context?.listUnsubscribe ?? unsubMessage?.list_unsubscribe ?? null;
      const listUnsubscribePost = event.context?.listUnsubscribePost ?? unsubMessage?.list_unsubscribe_post ?? null;
      if (!listUnsubscribe) {
        await toast("failed");
        return;
      }
      const fromAddress = unsubMessage?.from_address ?? event.context?.fromAddress ?? "unknown";
      const fromName = unsubMessage?.from_name ?? null;
      const result = await executeUnsubscribe(
        accountId,
        threadId,
        fromAddress,
        fromName,
        listUnsubscribe,
        listUnsubscribePost,
      );
      if (result.success) {
        if (result.method !== "browser") {
          try {
            await archiveThread(accountId, threadId, messageIds);
          } catch {
            // Best-effort archive after successful unsubscribe
          }
        }
        await toast("success");
      } else {
        await toast("failed");
      }
      return;
    }

    if (event.action === "reply") {
      const replyText = event.replyText?.trim();
      if (!replyText) {
        await toast("failed");
        return;
      }

      const accountEmail = await resolveAccountEmail(accountId);
      if (!accountEmail) {
        await toast("failed");
        return;
      }

      const lastMessage = messages[messages.length - 1];
      const recipient = lastMessage?.reply_to ?? lastMessage?.from_address ?? event.context?.fromAddress;
      if (!recipient) {
        await toast("failed");
        return;
      }

      const rawSubject = lastMessage?.subject ?? event.context?.subject ?? "";
      const subject = /^re:/i.test(rawSubject) ? rawSubject : `Re: ${rawSubject}`;
      let htmlBody = `<p>${escapeHtml(replyText).replace(/\r?\n/g, "<br>")}</p>`;
      try {
        const sig = await getDefaultSignature(accountId);
        if (sig?.body_html) {
          htmlBody += `<div style="margin-top:16px;border-top:1px solid #e5e5e5;padding-top:12px">${sig.body_html}</div>`;
        }
      } catch {
        // Ignore signature lookup errors
      }

      const inReplyTo = lastMessage?.message_id_header ?? lastMessage?.id ?? undefined;
      const referencesParts = [
        lastMessage?.references_header?.trim(),
        lastMessage?.message_id_header?.trim(),
      ].filter((part): part is string => Boolean(part));
      const references = referencesParts.length > 0 ? referencesParts.join(" ") : undefined;

      const raw = buildRawEmail({
        from: accountEmail,
        to: [recipient],
        subject,
        htmlBody,
        inReplyTo,
        references,
        threadId,
      });

      const result = await sendEmail(accountId, raw, threadId);
      if (result.success) {
        try {
          await markThreadRead(accountId, threadId, messageIds, true);
        } catch {
          // Best-effort mark as read after replying
        }
        try {
          await upsertContact(recipient, null);
        } catch {
          // Best-effort contact frequency update
        }
      }
      await toast(notificationActionToastOutcome(result));
    }
  } catch (error) {
    console.warn("Could not execute mail notification action", event.action, error);
    await toast("failed");
  } finally {
    acknowledge();
  }
}

/** @deprecated Platform-neutral since iOS support; use handleMailNotificationAction. */
export const handleAndroidNotificationAction = handleMailNotificationAction;

export function handleNotificationAction(actionId: string, threadId?: string): void {
  const ctx = (threadId ? recentContexts.get(threadId) : null) ?? lastNotificationContext;

  switch (actionId) {
    case "reply":
      if (ctx?.threadId && ctx.accountId) {
        showAndFocusMainWindow();
        useComposerStore.getState().openComposer({
          mode: "reply",
          threadId: ctx.threadId,
          to: ctx.fromAddress ? [ctx.fromAddress] : [],
          subject: ctx.subject?.startsWith("Re:") ? ctx.subject : `Re: ${ctx.subject ?? ""}`,
        });
      }
      break;
    case "archive":
      // Archive action handled via emailActions if desired
      break;
    default:
      if (ctx?.threadId) {
        showAndFocusMainWindow();
        navigateToLabel("inbox", { threadId: ctx.threadId });
      }
      break;
  }
}
