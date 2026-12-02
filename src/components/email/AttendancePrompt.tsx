import { useNativePhone } from "@/hooks/useNativePhone";
import { Modal } from "@/components/ui/Modal";
import type { ImportedCalendarEvent } from "@/services/calendar/icsImport";
import type { InviteResponseStatus } from "@/services/calendar/types";

interface AttendancePromptProps {
  event: ImportedCalendarEvent | null;
  remaining: number;
  submitting: boolean;
  onRespond: (response: InviteResponseStatus) => void;
  onDismiss: () => void;
}

export function AttendancePrompt({ event, remaining, submitting, onRespond, onDismiss }: AttendancePromptProps) {
  const android = useNativePhone();
  return (
    <Modal isOpen={event !== null} onClose={onDismiss} title="Are you going?" width="w-96">
      {event && (
        <div className="p-4 space-y-4">
          <p className="text-sm text-text-secondary">
            <span className="font-medium text-text-primary">{event.summary}</span>
            {" "}was added to your calendar. Choose a response, or close this to leave it as no response.
          </p>
          {remaining > 1 && (
            <p className="text-xs text-text-tertiary">{remaining} events still need a response.</p>
          )}
          <div className="grid grid-cols-3 gap-2">
            <ResponseButton label="Yes" tone="yes" disabled={submitting} android={android} onClick={() => onRespond("accepted")} />
            <ResponseButton label="Maybe" tone="maybe" disabled={submitting} android={android} onClick={() => onRespond("tentative")} />
            <ResponseButton label="No" tone="no" disabled={submitting} android={android} onClick={() => onRespond("declined")} />
          </div>
        </div>
      )}
    </Modal>
  );
}

function ResponseButton({ label, tone, disabled, android, onClick }: {
  label: string;
  tone: "yes" | "maybe" | "no";
  disabled: boolean;
  android: boolean;
  onClick: () => void;
}) {
  const toneClass = tone === "yes"
    ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/25 hover:bg-emerald-500/20"
    : tone === "maybe"
      ? "bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/25 hover:bg-amber-500/20"
      : "bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/25 hover:bg-rose-500/20";
  return (
    <button
      type="button"
      style={android ? { minHeight: 48 } : undefined}
      disabled={disabled}
      onClick={onClick}
      className={`min-h-[42px] rounded-xl border px-2 py-2 text-sm font-semibold transition-colors disabled:opacity-50 ${toneClass}`}
    >
      {label}
    </button>
  );
}
