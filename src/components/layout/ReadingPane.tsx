import { useEffect, useState } from "react";
import { useAccountStore } from "@/stores/accountStore";
import { getThreadForReading } from "@/services/db/threadForReading";
import { mapDbThread } from "@/services/db/mapThread";
import { ThreadViewLoader } from "../email/ThreadViewLoader";
import { ThreadLoadingState } from "../email/ThreadLoadingState";
import { MessageSyncingPopover } from "../email/MessageSyncingPopover";
import { useThreadStore, type Thread } from "@/stores/threadStore";
import { useSelectedThreadId } from "@/hooks/useRouteNavigation";
import { EmptyState } from "../ui/EmptyState";
import { NoSearchResultsIllustration, ReadingPaneIllustration } from "../ui/illustrations";
import { RotateCcw, Search } from "lucide-react";

export function ReadingPane() {
  const selectedThreadId = useSelectedThreadId();
  const accountId = useAccountStore((state) => state.activeAccountId);
  const listed = useThreadStore((state) => selectedThreadId ? state.threadMap.get(selectedThreadId) : undefined);
  const [direct, setDirect] = useState<{ key: string; thread: Thread } | null>(null);
  const lookupKey = JSON.stringify([accountId, selectedThreadId]);
  const [lookupState, setLookup] = useState<{ key: string; status: "found" | "missing" } | null>(null);
  const lookup = lookupState?.key === lookupKey ? lookupState.status : "pending";
  const [reload, setReload] = useState(0);
  const selectedThread = listed?.accountId === accountId
    ? listed
    : direct?.key === lookupKey ? direct.thread : null;
  const searchQuery = useThreadStore((state) => state.searchQuery).trim();
  const searchThreadIds = useThreadStore((state) => state.searchThreadIds);
  const threads = useThreadStore((state) => state.threads);
  const searchMiss = searchQuery.length >= 2 && searchThreadIds !== null
    && !threads.some((thread) => thread.isFiltered !== false && searchThreadIds.has(thread.id));

  useEffect(() => {
    if (!accountId || !selectedThreadId || listed?.accountId === accountId) return;
    const bumpReload = (event: Event) => {
      const eventAccountId = event instanceof CustomEvent ? event.detail?.accountId : undefined;
      if (eventAccountId && eventAccountId !== accountId) return;
      setReload((value) => value + 1);
    };
    window.addEventListener("suitemail-thread-changed", bumpReload);
    window.addEventListener("suitemail-sync-done", bumpReload);
    return () => {
      window.removeEventListener("suitemail-thread-changed", bumpReload);
      window.removeEventListener("suitemail-sync-done", bumpReload);
    };
  }, [accountId, selectedThreadId, listed?.accountId]);

  useEffect(() => {
    if (!accountId || !selectedThreadId || listed?.accountId === accountId) return;
    let current = true;
    const key = JSON.stringify([accountId, selectedThreadId]);
    void getThreadForReading(accountId, selectedThreadId).then(async (row) => {
      if (!row) return null;
      // Stored by a background download but never filtered: lists wouldn't show it yet.
      if (!row.is_filtered) {
        void import("@/services/gmail/sync").then(({ filterStoredThread }) => filterStoredThread(accountId, row.id)).catch(() => {});
      }
      return mapDbThread(row);
    }).then((thread) => {
      if (!current) return;
      if (thread) setDirect({ key, thread });
      else setDirect((prev) => (prev?.key === key ? null : prev));
      setLookup({ key, status: thread ? "found" : "missing" });
    }).catch(() => { if (current) setLookup({ key, status: "missing" }); });
    return () => { current = false; };
  }, [accountId, selectedThreadId, listed?.accountId, reload]);

  // A thread we were pointed at (a tapped notification) that isn't stored yet: fetch it, showing a loading state.
  if (!selectedThread && accountId && selectedThreadId && lookup === "missing") {
    return (
      <div className="flex-1 flex flex-col bg-bg-primary/50 glass-panel">
        <ThreadLoadingState key={JSON.stringify([accountId, selectedThreadId, reload])} accountId={accountId} threadId={selectedThreadId} onReady={() => setReload((value) => value + 1)} />
      </div>
    );
  }

  if (!selectedThread && selectedThreadId && lookup === "pending") {
    return (
      <div className="relative flex-1 flex flex-col bg-bg-primary/50 glass-panel">
        <MessageSyncingPopover />
      </div>
    );
  }

  if (!selectedThread && searchMiss) {
    return (
      <div className="flex-1 flex flex-col bg-bg-primary/50 glass-panel">
        <div className="flex flex-col items-center justify-center h-full text-text-tertiary px-6 py-12 text-center">
          <div className="relative mb-4">
            <NoSearchResultsIllustration size={160} className="opacity-85 drop-shadow-sm" />
            <div className="absolute -bottom-1 -right-1 w-8 h-8 rounded-full bg-accent/15 border-2 border-bg-primary flex items-center justify-center text-accent shadow-xs">
              <Search size={15} />
            </div>
          </div>
          <h3 className="text-lg font-semibold text-text-primary max-w-[360px] leading-snug">
            No emails matching &ldquo;{searchQuery}&rdquo;
          </h3>
          <p className="text-sm mt-1.5 max-w-[320px] text-text-tertiary leading-relaxed">
            No conversations found. Check for typos or try searching with fewer keywords.
          </p>
          <button
            type="button"
            onClick={() => useThreadStore.getState().clearSearch()}
            className="mt-5 min-h-[44px] px-5 py-2.5 text-sm font-semibold text-white bg-accent hover:bg-accent-hover active:scale-95 rounded-xl shadow-xs transition-all flex items-center justify-center gap-2 cursor-pointer"
          >
            <RotateCcw size={15} />
            Reset search
          </button>
        </div>
      </div>
    );
  }

  if (!selectedThread) {
    return (
      <div className="flex-1 flex flex-col bg-bg-primary/50 glass-panel">
        <EmptyState illustration={ReadingPaneIllustration} title="SuiteMail" subtitle="Select an email to read" />
      </div>
    );
  }

  return (
    <div className="flex-1 bg-bg-primary/50 overflow-hidden glass-panel">
      <ThreadViewLoader key={JSON.stringify([selectedThread.accountId, selectedThread.id])} thread={selectedThread} />
    </div>
  );
}
