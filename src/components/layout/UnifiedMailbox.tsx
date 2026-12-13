import { isIOS } from "@/platform/ios";
import { IOSDrafts, useIOSDrafts } from "./IOSDrafts";
import { openThreadDraft } from "@/services/draft/openThreadDraft";
import { useEffect, useMemo, useState } from "react";
import { Inbox, Menu, Search, Star } from "lucide-react";
import { useAccountStore } from "@/stores/accountStore";
import { useUIStore } from "@/stores/uiStore";
import { useThreadStore, type Thread } from "@/stores/threadStore";
import { useSelectedThreadId } from "@/hooks/useRouteNavigation";
import { useScrollReset } from "@/hooks/useScrollReset";
import { useThreadSwipe, type SwipeDirection, type SwipeOutcome } from "@/hooks/useThreadSwipe";
import { navigateToLabel, navigateToThread } from "@/router/navigate";
import { getUnifiedThreads } from "@/services/db/unifiedMail";
import { getThreadById } from "@/services/db/threads";
import { mapDbThread } from "@/services/db/mapThread";
import { MANUAL_MAIL_REFRESH_EVENT } from "@/services/gmail/refreshMail";
import { isPendingInboxRemoval } from "@/services/sync/pendingInboxRemovals";
import { ThreadViewLoader } from "../email/ThreadViewLoader";
import { ThreadSwipeBackdrop } from "../email/ThreadSwipeBackdrop";
import { MailListScrollArea } from "./MailListScrollArea";
import { SyncStatusBanner } from "./SyncStatusBanner";

const PAGE_SIZE = 50;
const VIEWS = [
  { name: "Unread", label: "UNREAD" },
  { name: "Inbox", label: "INBOX" },
  { name: "All mail", label: null },
  { name: "Starred", label: "STARRED" },
  { name: "Sent", label: "SENT" },
  { name: "Drafts", label: "DRAFT" },
] as const;

function mailboxThreadKey(thread: Thread): string {
  return JSON.stringify([thread.accountId, thread.id]);
}

function toSwipeLabel(label: string | null, isSearching: boolean): string {
  if (isSearching) return "all";
  switch (label) {
    case "INBOX":
      return "inbox";
    case "STARRED":
      return "starred";
    case "SENT":
      return "sent";
    case "DRAFT":
      return "drafts";
    default:
      return "all";
  }
}

interface UnifiedThreadRowProps {
  thread: Thread;
  email?: string;
  isSelected: boolean;
  activeLabel: string;
  resetOnArchive: boolean;
  onSelect: (thread: Thread) => void;
  onSwipeComplete: (thread: Thread, direction: SwipeDirection, outcome: SwipeOutcome) => void;
}

function UnifiedThreadRow({
  thread,
  email,
  isSelected,
  activeLabel,
  resetOnArchive,
  onSelect,
  onSwipeComplete,
}: UnifiedThreadRowProps) {
  const swipe = useThreadSwipe({
    thread,
    activeLabel,
    resetOnArchive,
    onActionComplete: (direction, outcome) => onSwipeComplete(thread, direction, outcome),
  });

  const isSwiping = swipe.touchOffset !== 0 || swipe.swipeCompletion !== null;

  return (
    <div className={swipe.containerClassName}>
      <ThreadSwipeBackdrop
        touchOffset={swipe.touchOffset}
        swipeReady={swipe.swipeReady}
        isStarred={thread.isStarred}
        isDraft={swipe.isDraft}
        activeLabel={activeLabel}
      />
      <button
        type="button"
        aria-pressed={isSelected}
        {...swipe.handlers}
        style={swipe.swipeStyle}
        className={`block w-full text-left p-3 select-none [-webkit-touch-callout:none] ${
          isSwiping ? "bg-bg-primary" : isSelected ? "bg-accent/10" : "hover:bg-bg-hover"
        }`}
        onClick={(e) => {
          if (swipe.shouldSuppressClick(e)) return;
          onSelect(thread);
        }}
      >
        <span className="flex justify-between items-baseline gap-2">
          <span className={`truncate text-sm ${thread.isRead ? "" : "font-semibold"}`}>
            {thread.fromName || thread.fromAddress || "(Unknown sender)"}
          </span>
          <span className="flex items-center gap-1.5 min-w-0 max-w-1/2">
            {thread.isStarred && (
              <Star size={12} className="shrink-0 fill-amber-400 text-amber-500" aria-label="Starred" />
            )}
            <span className="text-xs text-text-tertiary truncate">{email}</span>
          </span>
        </span>
        <span className={`block truncate text-sm ${thread.isRead ? "" : "font-semibold"}`}>
          {thread.subject || "(No subject)"}
        </span>
        <span className="block truncate text-xs text-text-secondary">{thread.snippet}</span>
      </button>
    </div>
  );
}

export function UnifiedMailbox() {
  const accounts = useAccountStore((s) => s.accounts);
  const mailAccounts = useMemo(() => accounts.filter((account) => account.provider !== "caldav"), [accounts]);
  const accountIds = useMemo(() => mailAccounts.map((account) => account.id), [mailAccounts]);
  const selectedKey = useSelectedThreadId();
  const [label, setLabel] = useState<(typeof VIEWS)[number]["label"]>("UNREAD");
  const scrollRef = useScrollReset(label);
  const [query, setQuery] = useState("");
  const trimmedQuery = query.trim();
  const isUnreadView = label === "UNREAD" && !trimmedQuery;
  const sessionUnread = useMemo(() => isUnreadView ? new Map<string, [string, string]>() : null, [isUnreadView]);
  const deviceDrafts = useIOSDrafts(accountIds.join(","), isIOS() && label === "DRAFT" && !trimmedQuery);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState(false);
  const [openedThread, setOpenedThread] = useState<Thread | null>(null);
  const listedSelected = threads.find((thread) => mailboxThreadKey(thread) === selectedKey && mailAccounts.some((account) => account.id === thread.accountId)) ?? null;
  const selected = listedSelected
    ?? (openedThread && mailboxThreadKey(openedThread) === selectedKey && mailAccounts.some((account) => account.id === openedThread.accountId) ? openedThread : null);
  const readingPane = useUIStore((s) => s.readingPanePosition);

  useEffect(() => {
    if (!selectedKey || listedSelected) return;
    let target: unknown;
    try { target = JSON.parse(selectedKey); } catch { return; }
    if (!Array.isArray(target) || target.length !== 2 || typeof target[1] !== "string") return;
    const [accountId, threadId] = target;
    if (!mailAccounts.some((account) => account.id === accountId)) return;
    let current = true;
    void getThreadById(accountId, threadId).then((row) => (row ? mapDbThread(row) : null)).then((thread) => {
      if (!current) return;
      if (thread) setOpenedThread(thread);
      else setOpenedThread((prev) => (prev && mailboxThreadKey(prev) === selectedKey ? null : prev));
    }).catch(() => {});
    return () => { current = false; };
  }, [mailAccounts, selectedKey, listedSelected, revision]);

  useEffect(() => {
    if (mailAccounts.length < 2) navigateToLabel("inbox");
  }, [mailAccounts.length]);

  useEffect(() => {
    const reload = () => setRevision((value) => value + 1);
    const onManualRefresh = (event: Event) => {
      const refreshedIds = (event as CustomEvent<string[]>).detail;
      if (!refreshedIds.some((id) => accountIds.includes(id))) return;
      sessionUnread?.clear();
      reload();
    };
    window.addEventListener("suitemail-sync-done", reload);
    window.addEventListener("suitemail-sync-progress", reload);
    window.addEventListener("suitemail-thread-changed", reload);
    window.addEventListener(MANUAL_MAIL_REFRESH_EVENT, onManualRefresh);
    return () => {
      window.removeEventListener("suitemail-sync-done", reload);
      window.removeEventListener("suitemail-sync-progress", reload);
      window.removeEventListener("suitemail-thread-changed", reload);
      window.removeEventListener(MANUAL_MAIL_REFRESH_EVENT, onManualRefresh);
    };
  }, [accountIds, sessionUnread]);

  useEffect(() => {
    let current = true;
    const timer = setTimeout(async () => {
      setLoading(true);
      setError(false);
      try {
        const rows = await getUnifiedThreads(
          accountIds, trimmedQuery ? null : label, trimmedQuery, limit + 1, 0,
          sessionUnread ? [...sessionUnread.values()] : [],
        );
        const mapped = await Promise.all(rows.slice(0, limit).map(mapDbThread));
        const results = !trimmedQuery && label === "INBOX"
          ? mapped.filter((thread) => !isPendingInboxRemoval(thread.accountId, thread.id))
          : mapped;
        if (current) {
          // Remember displayed unread threads so subsequent queries can include them after they are read.
          if (sessionUnread) {
            for (const thread of results) {
              if (!thread.isRead) sessionUnread.set(mailboxThreadKey(thread), [thread.accountId, thread.id]);
            }
          }
          setThreads(results);
          setHasMore(rows.length > limit);
        }
      } catch {
        if (current) setError(true);
      } finally {
        if (current) setLoading(false);
      }
    }, 180);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [accountIds, label, trimmedQuery, limit, revision, sessionUnread]);

  return (
    <div data-mail-layout className={`flex flex-1 min-w-0 min-h-0 pb-14 md:pb-0 ${readingPane === "bottom" ? "flex-col" : "flex-row"}`}>
      <section aria-label="All accounts" className={`min-w-0 flex-col bg-bg-secondary/50 border-r border-border-primary ${selected ? "hidden md:flex" : "flex"} ${readingPane === "bottom" ? "h-2/5" : "flex-1 md:max-w-lg"} ${selected && readingPane === "hidden" ? "md:hidden" : ""}`}>
        <div className="p-3 space-y-3 border-b border-border-primary">
          <div className="flex items-center gap-2">
            <button type="button" className="md:hidden min-w-11 min-h-11" aria-label="Open menu" onClick={() => useUIStore.getState().toggleMobileSidebar()}><Menu size={20} /></button>
            <Inbox size={18} />
            <h2 className="font-semibold">All Accounts</h2>
          </div>
          <SyncStatusBanner />
          <label className="flex items-center gap-2 rounded-lg border border-border-primary px-3">
            <Search size={16} />
            <input type="search" aria-label="Search all accounts" placeholder="Search all accounts" value={query} onChange={(event) => { setQuery(event.target.value); setLimit(PAGE_SIZE); }} className="w-full bg-transparent py-2 outline-none" />
          </label>
          {!trimmedQuery && <div className="flex flex-wrap gap-1" aria-label="Mail folders">
            {VIEWS.map((view) => (
              <button key={view.name} type="button" aria-pressed={label === view.label} className={`px-2 py-2 rounded-md text-sm ${label === view.label ? "bg-accent/15 text-accent" : "hover:bg-bg-hover"}`}
                onClick={() => {
                  if (view.label !== label) {
                    setThreads([]);
                    setHasMore(false);
                    setLoading(true);
                    setError(false);
                  }
                  setLabel(view.label);
                  setLimit(PAGE_SIZE);
                  useThreadStore.getState().selectThread(null);
                  navigateToLabel("unified");
                }}>
                {view.name}
              </button>
            ))}
          </div>}
        </div>
        <MailListScrollArea unified scrollRef={scrollRef}>
          {error && <p role="alert" className="p-4 text-sm text-danger">Couldn’t load mail from your accounts.</p>}
          <IOSDrafts drafts={deviceDrafts} />
          {!error && !threads.length && !deviceDrafts.length && <p className="p-4 text-sm text-text-secondary">{loading ? "Loading mail…" : "No conversations found."}</p>}
          {threads.map((thread) => {
            const key = mailboxThreadKey(thread);
            const email = mailAccounts.find((account) => account.id === thread.accountId)?.email;
            const isSearching = Boolean(trimmedQuery);
            const activeSwipeLabel = toSwipeLabel(label, isSearching);
            const leavesViewOnArchive = !isSearching && label === "INBOX";
            return (
              <UnifiedThreadRow
                key={key}
                thread={thread}
                email={email}
                isSelected={key === selectedKey}
                activeLabel={activeSwipeLabel}
                resetOnArchive={!leavesViewOnArchive}
                onSelect={(selectedThread) => {
                  const isDraftOnlyThread =
                    selectedThread.labelIds.includes("DRAFT") &&
                    !selectedThread.labelIds.some((l) => l === "INBOX" || l === "SENT" || l === "TRASH" || l === "SPAM");
                  if (label === "DRAFT" || isDraftOnlyThread) {
                    void openThreadDraft(selectedThread);
                  } else {
                    setOpenedThread(selectedThread);
                    navigateToThread(mailboxThreadKey(selectedThread));
                  }
                }}
                onSwipeComplete={(swipedThread, _direction, outcome) => {
                  const swipedKey = mailboxThreadKey(swipedThread);
                  if (outcome === "discarded" || (outcome === "archived" && leavesViewOnArchive)) {
                    setThreads((prev) => prev.filter((t) => mailboxThreadKey(t) !== swipedKey));
                    setOpenedThread((prev) => (prev && mailboxThreadKey(prev) === swipedKey ? null : prev));
                  } else if (outcome === "starred") {
                    const nextStarred = !swipedThread.isStarred;
                    if (!isSearching && label === "STARRED" && !nextStarred) {
                      setThreads((prev) => prev.filter((t) => mailboxThreadKey(t) !== swipedKey));
                    } else {
                      setThreads((prev) =>
                        prev.map((t) => (mailboxThreadKey(t) === swipedKey ? { ...t, isStarred: nextStarred } : t)),
                      );
                    }
                    setOpenedThread((prev) =>
                      prev && mailboxThreadKey(prev) === swipedKey ? { ...prev, isStarred: nextStarred } : prev,
                    );
                  }
                }}
              />
            );
          })}
          {hasMore && <button type="button" disabled={loading} className="p-3 text-accent" onClick={() => setLimit((value) => value + PAGE_SIZE)}>Load more</button>}
        </MailListScrollArea>
      </section>
      {selected && <div className="flex flex-1 min-w-0 flex-col">
        <button type="button" onClick={() => navigateToLabel("unified")} className={`text-left px-4 py-2 text-sm text-accent ${readingPane === "hidden" ? "" : "md:hidden"}`}>Back to All Accounts</button>
        <ThreadViewLoader key={mailboxThreadKey(selected)} thread={selected} />
      </div>}
    </div>
  );
}
