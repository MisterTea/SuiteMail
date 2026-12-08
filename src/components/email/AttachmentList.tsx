import { readAttachmentBytes } from "@/services/attachments/readAttachmentBytes";
import { useNativePhone } from "@/hooks/useNativePhone";
import { useState, useCallback, useRef, useEffect, useMemo } from "react";
import { platformSaveFile, type RenderedPdfPage } from "@/platform";
import { getAttachmentsForMessage, type DbAttachment } from "@/services/db/attachments";
import { getEmailProvider } from "@/services/email/providerFactory";
import { hasCalendarSupport } from "@/services/calendar/providerFactory";
import {
  addIcsEventsToAccount,
  addToCalendarActionState,
  CALENDAR_UNAVAILABLE_REASON,
  isCalendarAttachment,
  setImportedEventResponse,
  type ImportedCalendarEvent,
} from "@/services/calendar/icsImport";
import type { InviteResponseStatus } from "@/services/calendar/types";
import { AttendancePrompt } from "./AttendancePrompt";
import { useToastStore } from "@/stores/toastStore";
import { Modal } from "@/components/ui/Modal";
import { CalendarPlus, Download, Eye, Paperclip } from "lucide-react";
import { formatFileSize, isImage, isPdf, isText, canPreview, getFileTypeMeta } from "@/utils/fileTypeHelpers";
import { calendarPreviewEvents } from "@/services/calendar/eventPreview";
import { FileTypeIcon } from "@/components/attachments/FileTypeIcon";

/** Dedup attachments by filename+size (content-based) */
function dedup(attachments: DbAttachment[]): DbAttachment[] {
  const seen = new Set<string>();
  return attachments.filter((a) => {
    const key = `${a.filename}:${a.size}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

interface AttachmentListProps {
  accountId: string;
  messageId: string;
  attachments: DbAttachment[];
  referencedCids?: Set<string>;
}

export function AttachmentList({ accountId, messageId, attachments, referencedCids }: AttachmentListProps) {
  const android = useNativePhone();
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [preview, setPreview] = useState<DbAttachment | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [calendarSupported, setCalendarSupported] = useState<boolean | null>(null);
  const [addingId, setAddingId] = useState<string | null>(null);
  const addingRef = useRef<string | null>(null);
  const [rsvpQueue, setRsvpQueue] = useState<ImportedCalendarEvent[]>([]);
  const [responding, setResponding] = useState(false);

  // Filter out CID images rendered in the email body and true inline parts, then dedup
  const fileAttachments = dedup(attachments.filter((a) => {
    // Skip attachments whose CID is referenced in the email body (already rendered inline)
    if (a.content_id && referencedCids?.has(a.content_id)) return false;
    // True inline: marked inline with no filename
    if (a.is_inline && !a.filename) return false;
    return true;
  }));

  const totalSize = useMemo(() => {
    return fileAttachments.reduce((sum, a) => sum + (a.size ?? 0), 0);
  }, [fileAttachments]);

  const hasCalendarFile = fileAttachments.some((att) => isCalendarAttachment(att.filename, att.mime_type));

  useEffect(() => {
    if (!hasCalendarFile) return;
    let cancelled = false;
    setCalendarSupported(null);
    hasCalendarSupport(accountId).then(
      (supported) => { if (!cancelled) setCalendarSupported(supported); },
      () => { if (!cancelled) setCalendarSupported(false); },
    );
    return () => { cancelled = true; };
  }, [accountId, hasCalendarFile]);

  const handleAddToCalendar = useCallback(async (att: DbAttachment, e?: React.MouseEvent) => {
    e?.stopPropagation();
    const state = addToCalendarActionState({
      filename: att.filename,
      mimeType: att.mime_type,
      calendarSupported,
    });
    if (state === "disabled") {
      useToastStore.getState().showToast({ message: CALENDAR_UNAVAILABLE_REASON });
      return;
    }
    if (state !== "enabled" || addingRef.current === att.id) return;
    addingRef.current = att.id;
    setAddingId(att.id);
    setDownloadError(null);
    try {
      const bytes = await readAttachmentBytes({ ...att, account_id: accountId, message_id: messageId });
      if (!bytes) throw new Error("Couldn’t read this calendar file.");
      const result = await addIcsEventsToAccount(accountId, new TextDecoder().decode(bytes));
      useToastStore.getState().showToast({ message: calendarAddedMessage(result) });
      if (result.created.length > 0) setRsvpQueue(result.created);
    } catch (err) {
      useToastStore.getState().showToast({
        message: err instanceof Error && err.message ? err.message : "Couldn’t add this event to your calendar.",
      });
    } finally {
      addingRef.current = null;
      setAddingId(null);
    }
  }, [accountId, messageId, calendarSupported]);

  const handleRsvp = useCallback(async (response: InviteResponseStatus) => {
    const event = rsvpQueue[0];
    if (!event || responding) return;
    setResponding(true);
    try {
      const result = await setImportedEventResponse(accountId, event, response);
      const word = response === "accepted" ? "Yes" : response === "declined" ? "No" : "Maybe";
      const notice = result.organizerNotified ? ` Saved ${word}. The organizer was notified.` : ` Saved ${word}.`;
      useToastStore.getState().showToast({ message: notice.trim() });
      setRsvpQueue((queue) => queue.slice(1));
    } catch (err) {
      useToastStore.getState().showToast({
        message: err instanceof Error && err.message ? err.message : "Couldn’t save your response. The event is still on your calendar.",
      });
    } finally {
      setResponding(false);
    }
  }, [accountId, responding, rsvpQueue]);

  const dismissRsvp = useCallback(() => {
    if (responding) return;
    setRsvpQueue((queue) => queue.slice(1));
  }, [responding]);

  const handleDownloadAttachment = useCallback(async (att: DbAttachment, e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (!att.gmail_attachment_id || downloadingId === att.id) return;
    setDownloadingId(att.id);
    setDownloadError(null);
    try {
      const provider = await getEmailProvider(accountId);
      const response = await provider.fetchAttachment(messageId, att.gmail_attachment_id);
      const base64 = response.data.replace(/-/g, "+").replace(/_/g, "/");
      const binaryStr = atob(base64);
      const bytes = new Uint8Array(binaryStr.length);
      for (let i = 0; i < binaryStr.length; i++) {
        bytes[i] = binaryStr.charCodeAt(i);
      }
      await platformSaveFile(att.filename ?? "attachment", bytes);
    } catch (err) {
      console.error("Failed to save attachment:", err);
      setDownloadError("Couldn’t download the attachment. Try Download again.");
    } finally {
      setDownloadingId(null);
    }
  }, [accountId, messageId, downloadingId]);

  const openAttachment = useCallback(async (att: DbAttachment) => {
    if (isCalendarAttachment(att.filename, att.mime_type) || !window.supermail?.presentFile || !canPreview(att.mime_type, att.filename)) {
      setPreview(att);
      return;
    }
    setDownloadError(null);
    try {
      const bytes = await readAttachmentBytes({ ...att, account_id: accountId, message_id: messageId });
      if (!bytes) throw new Error("Attachment is unavailable");
      await window.supermail.presentFile(att.filename ?? "attachment", bytes, true);
    } catch {
      setDownloadError("Couldn’t open the attachment. Try Open again.");
    }
  }, [accountId, messageId]);

  const handleDownloadAll = useCallback(async () => {
    for (const att of fileAttachments) {
      if (att.gmail_attachment_id) {
        await handleDownloadAttachment(att);
      }
    }
  }, [fileAttachments, handleDownloadAttachment]);

  if (fileAttachments.length === 0) return null;

  return (
    <>
      <div className="mt-3 pt-3 border-t border-border-secondary">
        {downloadError && <p role="alert" className="text-sm text-danger">{downloadError}</p>}
        {/* Header bar */}
        <div className="flex items-center justify-between gap-2 mb-2.5">
          <div className="flex items-center gap-1.5 text-xs text-text-tertiary">
            <Paperclip size={13} className="text-text-tertiary" />
            <span className="font-medium text-text-secondary">
              {fileAttachments.length} attachment{fileAttachments.length !== 1 ? "s" : ""}
            </span>
            {totalSize > 0 && (
              <span className="text-[11px] text-text-tertiary">
                ({formatFileSize(totalSize)})
              </span>
            )}
          </div>

          {fileAttachments.length > 1 && (
            <button
              style={android ? { minHeight: 48, minWidth: 48 } : undefined}
              onClick={handleDownloadAll}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-text-tertiary hover:text-accent transition-colors py-0.5 px-1.5 rounded hover:bg-bg-hover"
              title="Download all attachments"
            >
              <Download size={12} />
              <span>Download all</span>
            </button>
          )}
        </div>

        {/* Attachment chips */}
        <div className="flex flex-wrap gap-2.5">
          {fileAttachments.map((att) => {
            const isPreviewable = canPreview(att.mime_type, att.filename);
            const meta = getFileTypeMeta(att.mime_type, att.filename);

            return (
              <div
                key={att.id}
                style={android ? { flexWrap: "wrap" } : undefined}
                onClick={() => void openAttachment(att)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    void openAttachment(att);
                  }
                }}
                className={`group relative flex items-center gap-2.5 pl-2.5 pr-2 py-2 min-h-[48px] sm:min-h-0 rounded-xl sm:rounded-lg border border-border-primary/80 bg-bg-secondary/40 hover:bg-bg-secondary hover:border-border-secondary hover:shadow-xs transition-all duration-150 w-full sm:w-auto max-w-full sm:max-w-[260px] cursor-pointer text-left select-none touch-manipulation active:scale-[0.99] ${meta.cardBorderHover}`}
              >
                {/* File Icon with subtle pastel accent */}
                <FileTypeIcon mimeType={att.mime_type} filename={att.filename} size={16} />

                {/* File details */}
                <div className="flex flex-col min-w-0 flex-1">
                  <span
                    className={android ? "text-base font-medium text-text-primary break-all" : "text-xs font-medium text-text-primary truncate"}
                    title={att.filename ?? undefined}
                  >
                    {att.filename ?? "Unnamed"}
                  </span>
                  <div className="flex items-center gap-1.5 text-[10px] text-text-tertiary">
                    {att.size != null && (
                      <span className="font-mono">{formatFileSize(att.size)}</span>
                    )}
                    <span className="text-border-primary">•</span>
                    <span className={`uppercase font-semibold tracking-wider text-[9px] ${meta.badgeText}`}>
                      {meta.extension}
                    </span>
                  </div>
                </div>

                {/* Touch/hover action buttons */}
                <div className="flex flex-wrap items-center gap-1 w-full sm:w-auto">
                  {isPreviewable && (
                    <button
                      style={android ? { minHeight: 48, minWidth: 48 } : undefined}
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void openAttachment(att);
                      }}
                      className="min-h-9 px-2 rounded-lg text-text-secondary hover:text-text-primary hover:bg-bg-tertiary active:scale-95 transition-all flex items-center justify-center gap-1 touch-manipulation"
                      title="Preview"
                      aria-label={`Preview ${att.filename ?? "file"}`}
                    >
                      <Eye size={14} /><span className="text-[11px] font-medium">Preview</span>
                    </button>
                  )}
                  <button
                    style={android ? { minHeight: 48, minWidth: 48 } : undefined}
                    type="button"
                    onClick={(e) => handleDownloadAttachment(att, e)}
                    disabled={downloadingId === att.id}
                    className="min-h-9 px-2 rounded-lg text-text-secondary hover:text-text-primary hover:bg-bg-tertiary active:scale-95 transition-all flex items-center justify-center gap-1 touch-manipulation disabled:opacity-50"
                    title="Download"
                    aria-label={`Download ${att.filename ?? "file"}`}
                  >
                    <Download size={14} /><span className="text-[11px] font-medium">{downloadingId === att.id ? "Downloading…" : "Download"}</span>
                  </button>
                  <AddToCalendarButton
                    attachment={att}
                    android={android}
                    calendarSupported={calendarSupported}
                    adding={addingId === att.id}
                    onAdd={handleAddToCalendar}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {preview && (
        <AttachmentPreview
          attachment={preview}
          accountId={accountId}
          messageId={messageId}
          onClose={() => setPreview(null)}
        />
      )}
      <AttendancePrompt
        event={rsvpQueue[0] ?? null}
        remaining={rsvpQueue.length}
        submitting={responding}
        onRespond={(response) => { void handleRsvp(response); }}
        onDismiss={dismissRsvp}
      />
    </>
  );
}

function AddToCalendarButton({
  attachment,
  android,
  calendarSupported,
  adding,
  onAdd,
}: {
  attachment: DbAttachment;
  android: boolean;
  calendarSupported: boolean | null;
  adding: boolean;
  onAdd: (attachment: DbAttachment, event?: React.MouseEvent) => void;
}) {
  const state = addToCalendarActionState({
    filename: attachment.filename,
    mimeType: attachment.mime_type,
    calendarSupported,
  });
  if (state === "hidden" || state === "pending") return null;
  const unavailable = state === "disabled";
  const label = adding ? "Adding…" : "Add to calendar";
  return (
    <>
    <button
      style={android ? { minHeight: 48, minWidth: 48 } : undefined}
      type="button"
      aria-disabled={unavailable || adding}
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => onAdd(attachment, event)}
      className={`min-h-9 px-2 rounded-lg text-text-secondary hover:text-text-primary hover:bg-bg-tertiary active:scale-95 transition-all flex items-center justify-center gap-1 touch-manipulation ${unavailable ? "opacity-70" : ""}`}
      title={unavailable ? CALENDAR_UNAVAILABLE_REASON : "Add to calendar"}
      aria-label={unavailable
        ? `Add to calendar unavailable. ${CALENDAR_UNAVAILABLE_REASON}`
        : `Add ${attachment.filename ?? "calendar file"} to calendar`}
    >
      <CalendarPlus size={14} /><span className="text-[11px] font-medium">{label}</span>
    </button>
    {unavailable && (
      <p className="basis-full text-[11px] text-text-secondary leading-snug">{CALENDAR_UNAVAILABLE_REASON}</p>
    )}
    </>
  );
}

function calendarAddedMessage(result: { added: number; skipped: number; summaries: string[] }): string {
  if (result.added === 0 && result.skipped > 0) {
    return result.skipped === 1 ? "Already on your calendar." : "These events are already on your calendar.";
  }
  const title = result.summaries[0];
  const addedText = result.added === 1
    ? `Added “${title ?? "event"}” to your calendar.`
    : `Added ${result.added} events to your calendar.`;
  if (result.skipped > 0) return `${addedText} ${result.skipped} already there.`;
  return addedText;
}

const PDF_PAGE_BATCH_SIZE = 10;

function getPdfRenderWidth(): number {
  if (typeof window === "undefined") return 1080;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  return Math.min(1440, Math.max(720, Math.round(window.innerWidth * dpr)));
}

export function AttachmentPreview({
  attachment,
  accountId,
  messageId,
  onClose,
}: {
  attachment: DbAttachment;
  accountId: string;
  messageId: string;
  onClose: () => void;
}) {
  const android = useNativePhone();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [calendarText, setCalendarText] = useState<string | null>(null);
  const [pdfPages, setPdfPages] = useState<RenderedPdfPage[] | null>(null);
  const [pdfPageCount, setPdfPageCount] = useState(0);
  const [loadingMorePages, setLoadingMorePages] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bytesRef = useRef<Uint8Array | null>(null);

  const isPreviewable = canPreview(attachment.mime_type, attachment.filename);
  const pdfAttachment = isPdf(attachment.mime_type, attachment.filename);
  const calendarAttachment = isCalendarAttachment(attachment.filename, attachment.mime_type);

  const fetchData = useCallback(async (): Promise<Uint8Array> => {
    if (bytesRef.current) return bytesRef.current;

    const bytes = await readAttachmentBytes({ ...attachment, account_id: accountId, message_id: messageId });
    if (!bytes) throw new Error("Attachment is unavailable");
    bytesRef.current = bytes;
    return bytes;
  }, [accountId, messageId, attachment]);

  const handlePreviewLoad = useCallback(async () => {
    if (!isPreviewable || blobUrl || pdfPages || calendarText) return;

    setLoading(true);
    try {
      const bytes = await fetchData();
      if (calendarAttachment) {
        setCalendarText(new TextDecoder().decode(bytes));
        return;
      }
      if (pdfAttachment && window.supermail?.renderPdfPages) {
        const result = await window.supermail.renderPdfPages(bytes, {
          startPage: 0,
          maxPages: PDF_PAGE_BATCH_SIZE,
          maxWidth: getPdfRenderWidth(),
        });
        if (result.pages.length === 0) {
          setError("This PDF has no pages to display");
        } else {
          setPdfPages(result.pages);
          setPdfPageCount(result.pageCount);
        }
        return;
      }
      const effectiveMime = pdfAttachment
        ? "application/pdf"
        : (attachment.mime_type ?? "application/octet-stream");
      const blob = new Blob([bytes.buffer as ArrayBuffer], { type: effectiveMime });
      setBlobUrl(URL.createObjectURL(blob));
    } catch (err) {
      console.error("Failed to load preview:", err);
      const message = err instanceof Error && err.message.includes("password-protected")
        ? err.message
        : "Failed to load preview";
      setError(message);
    } finally {
      setLoading(false);
    }
  }, [attachment, isPreviewable, pdfAttachment, calendarAttachment, blobUrl, pdfPages, calendarText, fetchData]);

  const handleLoadMorePages = useCallback(async () => {
    if (!window.supermail?.renderPdfPages || loadingMorePages || !pdfPages || pdfPages.length >= pdfPageCount) {
      return;
    }
    setLoadingMorePages(true);
    try {
      const bytes = await fetchData();
      const result = await window.supermail.renderPdfPages(bytes, {
        startPage: pdfPages.length,
        maxPages: PDF_PAGE_BATCH_SIZE,
        maxWidth: getPdfRenderWidth(),
      });
      setPdfPages((prev) => (prev ? [...prev, ...result.pages] : result.pages));
      setPdfPageCount(result.pageCount);
    } catch (err) {
      console.error("Failed to load additional PDF pages:", err);
      setError("Failed to load additional PDF pages");
    } finally {
      setLoadingMorePages(false);
    }
  }, [fetchData, loadingMorePages, pdfPages, pdfPageCount]);

  // Trigger preview load for previewable types
  useEffect(() => {
    if (isPreviewable && !blobUrl && !pdfPages && !calendarText && !loading && !error) {
      handlePreviewLoad();
    }
  }, [isPreviewable, blobUrl, pdfPages, calendarText, loading, error, handlePreviewLoad]);

  const handleDownload = async () => {
    if (saving) return;

    setSaving(true);
    try {
      const bytes = await fetchData();
      await platformSaveFile(attachment.filename ?? "attachment", bytes);
    } catch (err) {
      console.error("Failed to save attachment:", err);
    } finally {
      setSaving(false);
    }
  };

  const handleClose = () => {
    if (blobUrl) URL.revokeObjectURL(blobUrl);
    onClose();
  };

  const meta = getFileTypeMeta(attachment.mime_type, attachment.filename);

  const header = (
    <div className="px-4 py-3 border-b border-border-primary flex items-center justify-between shrink-0 bg-bg-secondary/40">
      <div className="flex items-center gap-3 min-w-0">
        <FileTypeIcon mimeType={attachment.mime_type} filename={attachment.filename} size={18} />
        <div className="flex flex-col min-w-0">
          <span className="text-sm font-semibold text-text-primary truncate">
            {attachment.filename ?? "Unnamed"}
          </span>
          <div className="flex items-center gap-1.5 text-xs text-text-tertiary">
            {attachment.size != null && (
              <span className="font-mono">{formatFileSize(attachment.size)}</span>
            )}
            <span className="text-border-primary">•</span>
            <span className={`uppercase font-semibold tracking-wider text-[10px] ${meta.badgeText}`}>
              {meta.extension}
            </span>
          </div>
        </div>
      </div>
      <div className="flex items-center gap-2 shrink-0 ml-4">
        <button
              style={android ? { minHeight: 48, minWidth: 48 } : undefined}
          onClick={handleDownload}
          disabled={saving}
          className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-accent hover:bg-accent-hover rounded-md transition-colors disabled:opacity-50 shadow-2xs"
        >
          <Download size={13} />
          {saving ? "Saving..." : "Download"}
        </button>
        <button
              style={android ? { minHeight: 48, minWidth: 48 } : undefined}
          onClick={handleClose}
          className="p-1 rounded-md text-text-tertiary hover:text-text-primary hover:bg-bg-hover transition-colors text-lg leading-none"
          title="Close"
        >
          ×
        </button>
      </div>
    </div>
  );

  const showingNativePdf = !loading && !error && pdfPages !== null && pdfPages.length > 0;

  return (
    <Modal
      isOpen={true}
      onClose={handleClose}
      title={attachment.filename ?? "Attachment"}
      width="w-[800px]"
      panelClassName="max-w-[90vw] max-h-[85vh] flex flex-col"
      renderHeader={header}
    >
      {/* Allow native right-click in preview (save image, copy, etc.) */}
      <div
        className={`flex-1 overflow-auto min-h-[200px] flex ${showingNativePdf ? "items-start justify-center p-2 sm:p-4" : "items-center justify-center p-4"}`}
        data-native-context-menu
      >
        {loading && (
          <p className="text-sm text-text-tertiary">Loading preview...</p>
        )}
        {error && (
          <p className="text-sm text-text-tertiary">{error}</p>
        )}
        {!loading && !error && blobUrl && isImage(attachment.mime_type) && (
          <img
            src={blobUrl}
            alt={attachment.filename ?? "Attachment"}
            className="max-w-full max-h-[70vh] object-contain rounded"
          />
        )}
        {showingNativePdf && (
          <div className="w-full flex flex-col items-center gap-3 pb-2" data-testid="native-pdf-preview">
            {pdfPages.map((page) => (
              <figure key={page.pageNumber} className="w-full flex flex-col items-center gap-1">
                <img
                  src={page.dataUrl}
                  alt={`${attachment.filename ?? "PDF"} - Page ${page.pageNumber}`}
                  width={page.width}
                  height={page.height}
                  className="w-full h-auto rounded shadow-sm bg-white block"
                />
                {pdfPageCount > 1 && (
                  <figcaption className="text-[11px] text-text-tertiary">
                    Page {page.pageNumber} of {pdfPageCount}
                  </figcaption>
                )}
              </figure>
            ))}
            {pdfPages.length < pdfPageCount && (
              <button
                type="button"
                style={android ? { minHeight: 48, minWidth: 48 } : undefined}
                onClick={() => void handleLoadMorePages()}
                disabled={loadingMorePages}
                className="px-4 py-2 text-xs font-medium text-text-primary bg-bg-secondary hover:bg-bg-hover border border-border-primary rounded-lg transition-colors disabled:opacity-50"
              >
                {loadingMorePages
                  ? "Loading pages..."
                  : `Load more pages (${pdfPages.length} of ${pdfPageCount} shown)`}
              </button>
            )}
          </div>
        )}
        {!loading && !error && blobUrl && !pdfPages && pdfAttachment && (
          <iframe
            src={blobUrl}
            title={attachment.filename ?? "PDF preview"}
            className="w-full h-[70vh] border-0 rounded"
          />
        )}
        {!loading && !error && calendarText !== null && (
          <CalendarEventSummary text={calendarText} />
        )}
        {!loading && !error && blobUrl && isText(attachment.mime_type) && !calendarAttachment && (
          <TextPreview url={blobUrl} />
        )}
        {!isPreviewable && !loading && (
          <div className="flex flex-col items-center gap-3 text-text-tertiary">
            <Eye size={40} strokeWidth={1} />
            <p className="text-sm">Preview not available for this file type</p>
            <p className="text-xs">{attachment.mime_type ?? "Unknown type"}</p>
          </div>
        )}
      </div>
    </Modal>
  );
}

function CalendarEventSummary({ text }: { text: string }) {
  const events = calendarPreviewEvents(text);
  if (events.length === 0) return <p className="text-sm text-text-secondary">This calendar file has no events to show.</p>;
  return (
    <div className="w-full max-w-lg space-y-3 text-left">
      {events.map((event) => (
        <article key={`${event.title}-${event.when}`} className="rounded-xl border border-border-primary bg-bg-secondary/60 p-4">
          <h3 className="text-base font-semibold text-text-primary">{event.title}</h3>
          <p className="mt-1 text-sm text-text-secondary">{event.when}</p>
          {event.location && <p className="mt-1 text-sm text-text-secondary">Location: {event.location}</p>}
          {event.organizer && <p className="mt-1 text-sm text-text-secondary">Organizer: {event.organizer}</p>}
        </article>
      ))}
    </div>
  );
}

function TextPreview({ url }: { url: string }) {
  const [text, setText] = useState<string | null>(null);

  useEffect(() => {
    fetch(url).then((r) => r.text()).then(setText).catch(() => setText("Failed to load text"));
  }, [url]);

  return (
    <pre className="text-xs text-text-secondary whitespace-pre-wrap font-mono w-full max-h-[70vh] overflow-auto bg-bg-tertiary rounded p-4">
      {text ?? "Loading..."}
    </pre>
  );
}

export { getAttachmentsForMessage };
