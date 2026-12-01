import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import "./feedback.css";
import { X } from "lucide-react";
import { submitFeedbackIssue } from "./feedback-service";
import type { IssueResult } from "./feedback-service";
import {
  exportDiagnosticLogs,
  getRecentLogsForBugReport,
} from "@/services/diagnostics/diagnosticLogs";

export interface FeedbackDialogProps {
  screenshot: string;
  onRemoveScreenshot: () => void;
  onClose: () => void;
}

export function FeedbackDialog({ screenshot, onRemoveScreenshot, onClose }: FeedbackDialogProps) {
  const [type, setType] = useState<"bug" | "feature">("bug");
  const [text, setText] = useState("");
  const [includeLogs, setIncludeLogs] = useState(true);
  const [exportingLogs, setExportingLogs] = useState(false);
  const [exportStatus, setExportStatus] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<IssueResult | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const previousFocus = document.activeElement as HTMLElement | null;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Tab") {
        const controls = dialogRef.current?.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), textarea:not(:disabled)',
        );
        if (controls?.length) {
          const first = controls[0];
          const last = controls[controls.length - 1];
          if (e.shiftKey && document.activeElement === first) {
            e.preventDefault(); last?.focus();
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault(); first?.focus();
          }
        }
      }
      if (e.key === "Escape" && !submitting) {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      previousFocus?.focus();
    };
  }, [onClose, submitting]);

  async function handleSubmit() {
    const trimmed = text.trim();
    if (!trimmed) {
      setError("Please write a description before submitting.");
      textareaRef.current?.focus();
      return;
    }

    setSubmitting(true);
    setError("");

    try {
      const diagnosticLogs =
        type === "bug" && includeLogs
          ? await getRecentLogsForBugReport().catch(() => undefined)
          : undefined;
      const res = await submitFeedbackIssue({
        type,
        text: trimmed,
        screenshotDataUrl: screenshot || undefined,
        diagnosticLogs,
      });

      if (res.success) {
        setResult(res);
      } else {
        setError(res.error || "Failed to create issue. Please try again.");
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function handleExportLogs() {
    if (exportingLogs) return;
    setExportingLogs(true);
    setExportStatus("");
    try {
      const { filename, method } = await exportDiagnosticLogs();
      setExportStatus(method === "share" ? `Ready to share ${filename}` : `Saved ${filename}`);
    } catch (err) {
      setExportStatus(err instanceof Error ? err.message : "Could not export logs.");
    } finally {
      setExportingLogs(false);
    }
  }

  return createPortal(
    <div
      className="feedback-popover-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="feedback-dialog-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) {
          onClose();
        }
      }}
    >
      <div ref={dialogRef} className="feedback-popover">
        <div className="feedback-popover-header">
          <h2 id="feedback-dialog-title">
            {type === "bug" ? "Report a Bug" : "Request a Feature"}
          </h2>
          <button
            type="button"
            className="close-btn"
            onClick={onClose}
            disabled={submitting}
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        {result?.success ? (
          <div className="feedback-success">
            <p>
              Thanks! Your {type === "bug" ? "bug report" : "feature request"} was filed
              {result.number ? ` as #${result.number}` : ""}.
            </p>
            <div className="feedback-actions">
              <button
                type="button"
                className="dialog-primary-btn"
                onClick={onClose}
              >
                Close
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="feedback-thumbnail-wrapper">
              <div className="feedback-thumbnail-header">
                <span>Screenshot Preview</span>
                {screenshot ? (
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => {
                      onRemoveScreenshot();
                      textareaRef.current?.focus();
                    }}
                  >
                    Remove screenshot
                  </button>
                ) : null}
              </div>
              <div className="feedback-thumbnail-container">
                {screenshot ? (
                  <img
                    src={screenshot}
                    alt="Screenshot of current application window"
                    className="feedback-thumbnail"
                  />
                ) : (
                  <div className="feedback-no-screenshot">
                    No screenshot attached
                  </div>
                )}
              </div>
            </div>

            <div className="feedback-type-section">
              <span className="feedback-section-title">
                What are you reporting?
              </span>
              <div className="feedback-type-group" role="radiogroup" aria-label="What are you reporting?">
                <label className="feedback-type-label">
                  <input
                    type="radio"
                    name="feedback-kind"
                    value="bug"
                    disabled={submitting}
                    checked={type === "bug"}
                    onChange={() => setType("bug")}
                  />
                  Bug report
                </label>
                <label className="feedback-type-label">
                  <input
                    type="radio"
                    name="feedback-kind"
                    value="feature"
                    disabled={submitting}
                    checked={type === "feature"}
                    onChange={() => setType("feature")}
                  />
                  New feature
                </label>
              </div>
            </div>

            <div className="feedback-textarea-section">
              <label htmlFor="feedback-textarea" className="feedback-section-title">
                {type === "bug" ? "Bug Details" : "Feature Details"}
              </label>
              <textarea
                id="feedback-textarea"
                ref={textareaRef}
                className={`feedback-textarea${error ? " has-error" : ""}`}
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  if (error) setError("");
                }}
                placeholder={
                  type === "bug"
                    ? "What went wrong? Describe what you saw and what you expected."
                    : "Describe the feature you would like to see in SuperMail."
                }
                rows={4}
                maxLength={20000}
                disabled={submitting}
                autoFocus
              />
              {error ? (
                <p className="feedback-error" role="alert">
                  {error}
                </p>
              ) : null}
              {type === "bug" ? (
                <label className="feedback-type-label" style={{ marginTop: 8 }}>
                  <input
                    type="checkbox"
                    checked={includeLogs}
                    disabled={submitting}
                    onChange={(e) => setIncludeLogs(e.target.checked)}
                  />
                  Include recent diagnostic logs (redacted)
                </label>
              ) : null}
              {exportStatus ? (
                <p className="text-xs text-text-secondary" style={{ marginTop: 6 }}>
                  {exportStatus}
                </p>
              ) : null}
            </div>

            <div className="feedback-actions">
              <button
                type="button"
                className="dialog-text-btn"
                onClick={handleExportLogs}
                disabled={submitting || exportingLogs}
                style={{ marginRight: "auto" }}
              >
                {exportingLogs ? "Packaging..." : "Package logs"}
              </button>
              <button
                type="button"
                className="dialog-text-btn"
                onClick={onClose}
                disabled={submitting}
              >
                Cancel
              </button>
              <button
                type="button"
                className="dialog-primary-btn"
                onClick={handleSubmit}
                disabled={submitting}
              >
                {submitting ? "Submitting..." : "Submit"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
