import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";

/** Default delay before showing the syncing popover when opening a message. */
export const MESSAGE_SYNCING_POPOVER_DELAY_MS = 2_000;

interface MessageSyncingPopoverProps {
  delayMs?: number;
}

/**
 * Floating popover shown if opening/fetching a tapped message takes longer than
 * `delayMs` (default ~2 seconds), letting the user know syncing/fetching is in progress.
 */
export function MessageSyncingPopover({
  delayMs = MESSAGE_SYNCING_POPOVER_DELAY_MS,
}: MessageSyncingPopoverProps) {
  const [visible, setVisible] = useState(delayMs <= 0);

  useEffect(() => {
    if (delayMs <= 0) {
      setVisible(true);
      return;
    }
    const timer = setTimeout(() => setVisible(true), delayMs);
    return () => clearTimeout(timer);
  }, [delayMs]);

  if (!visible) return null;

  return (
    <div
      className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center p-4"
      data-testid="message-syncing-popover"
    >
      <div
        role="status"
        aria-live="polite"
        className="pointer-events-auto inline-flex items-center gap-3 rounded-2xl border border-border-primary bg-bg-primary/95 px-5 py-3.5 text-sm font-medium text-text-primary shadow-xl backdrop-blur-md"
      >
        <Loader2 size={18} className="animate-spin text-accent shrink-0" aria-hidden="true" />
        <span>Syncing and fetching message...</span>
      </div>
    </div>
  );
}
