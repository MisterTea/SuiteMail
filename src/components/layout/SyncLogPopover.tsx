import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Download, X } from "lucide-react";
import {
  exportDiagnosticLogs,
  getDiagnosticLogEntries,
  subscribeDiagnosticLogs,
  type DiagnosticLogEntry,
} from "@/services/diagnostics/diagnosticLogs";

export interface SyncLogPopoverProps {
  onClose: () => void;
}

function formatTime(iso: string): string {
  const idx = iso.indexOf("T");
  if (idx === -1) return iso;
  return iso.slice(idx + 1, idx + 9);
}

export function SyncLogPopover({ onClose }: SyncLogPopoverProps) {
  const [entries, setEntries] = useState<DiagnosticLogEntry[]>(() => getDiagnosticLogEntries());
  const [exporting, setExporting] = useState(false);
  const [exportNote, setExportNote] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setEntries(getDiagnosticLogEntries());
    return subscribeDiagnosticLogs(() => {
      setEntries(getDiagnosticLogEntries());
    });
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [entries.length]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  async function handleExport() {
    if (exporting) return;
    setExporting(true);
    setExportNote("");
    try {
      const { filename, method } = await exportDiagnosticLogs();
      setExportNote(method === "share" ? `Ready to share ${filename}` : `Saved ${filename}`);
    } catch (err) {
      setExportNote(err instanceof Error ? err.message : "Could not package logs.");
    } finally {
      setExporting(false);
    }
  }

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="sync-log-popover-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-lg max-h-[min(80vh,calc(var(--mobile-viewport-height,100dvh)-var(--safe-area-inset-top,env(safe-area-inset-top,0px))-var(--safe-area-inset-bottom,env(safe-area-inset-bottom,0px))-2rem))] flex flex-col rounded-xl border border-border-primary bg-bg-primary shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-border-primary">
          <div className="min-w-0">
            <h3 id="sync-log-popover-title" className="text-sm font-semibold text-text-primary">
              Sync Activity Log
            </h3>
            <p className="text-xs text-text-tertiary">
              {entries.length} recent {entries.length === 1 ? "event" : "events"}
            </p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={handleExport}
              disabled={exporting}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-md border border-border-primary bg-bg-tertiary text-text-primary hover:bg-bg-hover disabled:opacity-50"
            >
              <Download size={12} aria-hidden="true" />
              {exporting ? "Packaging..." : "Package logs"}
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close sync log"
              className="p-1.5 rounded-md text-text-secondary hover:text-text-primary hover:bg-bg-hover"
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </div>

        {exportNote ? (
          <div className="px-4 py-1.5 text-xs text-text-secondary bg-bg-secondary border-b border-border-primary">
            {exportNote}
          </div>
        ) : null}

        <div
          ref={scrollRef}
          className="flex-1 overflow-y-auto px-3 py-2 font-mono text-[11px] leading-relaxed bg-bg-secondary/40 space-y-1"
        >
          {entries.length === 0 ? (
            <p className="text-text-tertiary py-6 text-center font-sans text-xs">
              No sync activity logged yet.
            </p>
          ) : (
            entries.map((entry, idx) => {
              const levelColor =
                entry.level === "error"
                  ? "text-danger"
                  : entry.level === "warn"
                    ? "text-amber-500"
                    : "text-text-tertiary";
              return (
                <div
                  key={`${entry.timestamp}-${idx}`}
                  className="break-words whitespace-pre-wrap text-text-primary"
                >
                  <span className="text-text-tertiary mr-1.5">{formatTime(entry.timestamp)}</span>
                  <span className={`font-semibold mr-1.5 uppercase ${levelColor}`}>
                    [{entry.level}]
                  </span>
                  <span>{entry.message}</span>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
