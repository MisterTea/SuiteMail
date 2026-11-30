import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, ArrowLeft, Loader2, MailX } from "lucide-react";
import { useAccountStore } from "@/stores/accountStore";
import { navigateToLabel } from "@/router/navigate";
import { ensureThreadAvailable } from "@/services/threadAvailability";
import { getThreadHint } from "@/services/notifications/openHints";
import { getThreadForReading } from "@/services/db/threadForReading";

/** How long to wait for a deep-linked thread before offering Retry. */
export const THREAD_LOAD_TIMEOUT_MS = 25_000;

type Phase = "loading" | "failed" | "gone";

interface ThreadLoadingStateProps {
  accountId: string;
  threadId: string;
  /** Called once the thread is stored and visible, so the caller can swap to it. */
  onReady: () => void;
  timeoutMs?: number;
}

const BUTTON = "min-h-11 px-4 rounded-lg text-sm font-medium";

/**
 * Shown in place of the thread view when something opened a thread that isn't stored locally yet
 * (a tapped notification whose mail the app hasn't synced). Fetches that one thread, then hands over.
 */
export function ThreadLoadingState({ accountId, threadId, onReady, timeoutMs = THREAD_LOAD_TIMEOUT_MS }: ThreadLoadingStateProps) {
  const [phase, setPhase] = useState<Phase>("loading");
  const [attempt, setAttempt] = useState(0);
  const accountEmail = useAccountStore((state) => state.accounts.find((account) => account.id === accountId)?.email);
  const hint = getThreadHint(accountId, threadId);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;

  useEffect(() => {
    let current = true;
    setPhase("loading");

    const finish = (next: Phase | "ready") => {
      if (!current) return;
      current = false;
      clearTimeout(timer);
      cleanup();
      if (next === "ready") onReadyRef.current();
      else setPhase(next);
    };

    const timer = setTimeout(() => {
      console.warn(`[notifications] Gave up loading thread ${threadId} after ${timeoutMs}ms`);
      finish("failed");
    }, timeoutMs);

    // A sync cycle can store the thread before our own fetch returns: swap as soon as it is there.
    const recheck = () => {
      void getThreadForReading(accountId, threadId).then((row) => {
        if (row?.is_filtered) finish("ready");
      }).catch(() => {});
    };
    const events = ["suitemail-sync-done", "suitemail-sync-progress", "suitemail-thread-changed"];
    for (const name of events) window.addEventListener(name, recheck);
    const cleanup = () => { for (const name of events) window.removeEventListener(name, recheck); };

    ensureThreadAvailable(accountId, threadId).then(
      (result) => finish(result === "ready" ? "ready" : "gone"),
      (error) => {
        console.warn("[notifications] Could not load the thread a notification opened:", error);
        finish("failed");
      },
    );

    return () => {
      current = false;
      clearTimeout(timer);
      cleanup();
    };
  }, [accountId, threadId, attempt, timeoutMs]);

  const goToInbox = useCallback(() => navigateToLabel("inbox"), []);

  if (phase === "loading") {
    return (
      <div data-testid="thread-loading" role="status" aria-live="polite" className="flex-1 flex flex-col h-full bg-bg-primary/50">
        <div className="px-3 pt-3">
          <button type="button" onClick={goToInbox} className={`${BUTTON} inline-flex items-center gap-2 text-accent hover:bg-bg-hover`}>
            <ArrowLeft size={18} aria-hidden="true" />
            Back
          </button>
        </div>
        <div className="flex-1 flex flex-col items-center justify-center text-center px-6 gap-3">
          <Loader2 size={32} className="animate-spin text-accent" aria-hidden="true" />
          <p className="text-base font-medium text-text-primary">Loading message…</p>
          {hint?.subject && <p className="max-w-full truncate text-sm text-text-primary" data-testid="thread-loading-subject">{hint.subject}</p>}
          {(hint?.fromAddress || accountEmail) && (
            <p className="max-w-full truncate text-xs text-text-secondary">
              {[hint?.fromAddress, accountEmail].filter(Boolean).join(" · ")}
            </p>
          )}
        </div>
      </div>
    );
  }

  const gone = phase === "gone";
  return (
    <div data-testid={gone ? "thread-gone" : "thread-load-failed"} role="alert" className="flex-1 flex flex-col items-center justify-center h-full text-center px-6 gap-3 bg-bg-primary/50">
      {gone ? <MailX size={32} className="text-text-secondary" aria-hidden="true" /> : <AlertCircle size={32} className="text-text-secondary" aria-hidden="true" />}
      <p className="text-base font-medium text-text-primary">{gone ? "This message is no longer available" : "Couldn’t load this message"}</p>
      <p className="max-w-xs text-sm text-text-secondary">
        {gone
          ? "It may have been deleted or moved on the server."
          : "Check your connection and try again. It will also show up in your inbox once the next sync finishes."}
      </p>
      {hint?.subject && <p className="max-w-full truncate text-sm text-text-secondary">{hint.subject}</p>}
      <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
        {!gone && <button type="button" onClick={() => setAttempt((value) => value + 1)} className={`${BUTTON} bg-accent text-white hover:opacity-90`}>Retry</button>}
        <button type="button" onClick={goToInbox} className={`${BUTTON} ${gone ? "bg-accent text-white hover:opacity-90" : "text-accent hover:bg-bg-hover"}`}>Go to inbox</button>
      </div>
    </div>
  );
}
