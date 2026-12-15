import { useEffect, useRef } from "react";
import { CSSTransition } from "react-transition-group";
import { CheckCircle2, X, ExternalLink } from "lucide-react";
import { useComposerStore } from "@/stores/composerStore";
import { deleteScheduledEmail } from "@/services/db/scheduledEmails";
import { navigateToLabel } from "@/router/navigate";

const AUTO_DISMISS_SECONDS = 6;

export function ScheduledSendToast() {
  const { scheduledToast, setScheduledToast, openComposer } = useComposerStore();
  const toastRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!scheduledToast) {
      if (timerRef.current) clearTimeout(timerRef.current);
      return;
    }

    timerRef.current = setTimeout(() => {
      setScheduledToast(null);
    }, AUTO_DISMISS_SECONDS * 1000);

    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [scheduledToast, setScheduledToast]);

  const handleUndo = async () => {
    if (!scheduledToast) return;
    if (timerRef.current) clearTimeout(timerRef.current);

    const toastData = scheduledToast;
    setScheduledToast(null);

    try {
      if (toastData.id) {
        await deleteScheduledEmail(toastData.id);
      }
    } catch (err) {
      console.warn("Failed to delete scheduled email on undo:", err);
    }

    if (toastData.savedDraft) {
      openComposer({
        accountId: toastData.savedDraft.accountId,
        mode: toastData.savedDraft.mode,
        to: toastData.savedDraft.to,
        cc: toastData.savedDraft.cc,
        bcc: toastData.savedDraft.bcc,
        subject: toastData.savedDraft.subject,
        bodyHtml: toastData.savedDraft.bodyHtml,
        quotedHtml: toastData.savedDraft.quotedHtml,
        attachments: toastData.savedDraft.attachments,
        threadId: toastData.savedDraft.threadId,
        inReplyToMessageId: toastData.savedDraft.inReplyToMessageId,
        referencesHeader: toastData.savedDraft.referencesHeader,
        contractActive: toastData.savedDraft.contractActive,
        contractText: toastData.savedDraft.contractText,
      });
      if (toastData.savedDraft.fromEmail !== undefined) {
        useComposerStore.getState().setFromEmail(toastData.savedDraft.fromEmail);
      }
    }
  };

  const handleViewInOutbox = () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    setScheduledToast(null);
    navigateToLabel("drafts");
  };

  const handleDismiss = () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    setScheduledToast(null);
  };

  const isVisible = Boolean(scheduledToast);

  return (
    <CSSTransition
      nodeRef={toastRef}
      in={isVisible}
      timeout={200}
      classNames="toast"
      unmountOnExit
    >
      <div
        ref={toastRef}
        role="status"
        aria-live="polite"
        className="fixed bottom-[calc(max(5.5rem,4.5rem+var(--safe-area-inset-bottom,env(safe-area-inset-bottom,0px))))] md:bottom-6 left-1/2 -translate-x-1/2 z-50 w-[calc(100vw-1.5rem)] sm:w-auto sm:max-w-xl bg-text-primary text-bg-primary rounded-2xl sm:rounded-xl shadow-2xl overflow-hidden border border-border-primary/20 backdrop-blur-md transition-all"
      >
        <div className="px-3.5 sm:px-4 py-2 sm:py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 sm:gap-3">
          {/* Status icon, chip & delivery description */}
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <div className="w-6 h-6 rounded-full bg-emerald-500/20 text-emerald-400 flex items-center justify-center shrink-0 shadow-2xs">
              <CheckCircle2 size={15} />
            </div>
            <span className="hidden sm:inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[0.68rem] font-semibold bg-white/10 text-white tracking-wide uppercase shrink-0">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
              Scheduled
            </span>
            <div className="flex flex-col min-w-0 flex-1">
              <div className="text-xs font-medium text-white leading-snug sm:truncate">
                {scheduledToast ? `Delivery scheduled for ${scheduledToast.formattedTime}` : "Email scheduled"}
              </div>
              {scheduledToast?.recurrenceRule && scheduledToast.recurrenceRule !== "none" && (
                <span className="text-[0.68rem] text-white/70 truncate">
                  Repeats {scheduledToast.recurrenceRule}
                </span>
              )}
            </div>
          </div>

          {/* Action buttons */}
          <div className="flex items-center justify-end gap-1 sm:gap-1.5 pt-1 sm:pt-0 sm:pl-2 border-t border-white/10 sm:border-t-0 sm:border-l sm:border-white/15 shrink-0">
            <button
              type="button"
              data-compact-toggle
              onClick={handleViewInOutbox}
              className="px-2.5 py-1 text-xs font-semibold text-white/90 hover:text-white active:bg-white/10 rounded-lg transition-colors touch-manipulation flex items-center gap-1"
            >
              <span>View in Outbox</span>
              <ExternalLink size={12} className="opacity-70" />
            </button>
            <button
              type="button"
              data-compact-toggle
              onClick={handleUndo}
              className="px-2.5 py-1 text-xs font-semibold text-accent hover:text-accent-hover active:bg-white/10 rounded-lg transition-colors touch-manipulation flex items-center"
            >
              Undo
            </button>
            <button
              type="button"
              data-compact-toggle
              onClick={handleDismiss}
              title="Dismiss"
              aria-label="Dismiss"
              className="p-1.5 rounded-lg text-white/60 hover:text-white active:bg-white/10 transition-colors touch-manipulation flex items-center justify-center"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        {/* Countdown progress bar */}
        <div className="h-0.5 bg-white/15">
          <div
            className="h-full bg-accent rounded-full"
            style={{ animation: `countdownBar ${AUTO_DISMISS_SECONDS}s linear forwards` }}
          />
        </div>
      </div>
    </CSSTransition>
  );
}
