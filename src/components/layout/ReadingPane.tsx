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
import { ReadingPaneIllustration } from "../ui/illustrations";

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
