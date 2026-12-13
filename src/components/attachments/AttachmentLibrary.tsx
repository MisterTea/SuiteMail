import { searchAttachmentText } from "@/services/attachments/attachmentIndex";
import { readAttachmentBytes } from "@/services/attachments/readAttachmentBytes";
import { useNativePhone } from "@/hooks/useNativePhone";
import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { platformSaveFile } from "@/platform";
import { Paperclip, Search, LayoutGrid, List, Menu, SlidersHorizontal } from "lucide-react";
import { useAccountStore } from "@/stores/accountStore";
import { useUIStore } from "@/stores/uiStore";
import {
  getAttachmentsForAccount,
  getAttachmentSenders,
  type AttachmentWithContext,
  type AttachmentSender,
} from "@/services/db/attachments";
import { AttachmentPreview } from "@/components/email/AttachmentList";
import { AttachmentGridItem } from "./AttachmentGridItem";
import { AttachmentListItem } from "./AttachmentListItem";
import { EmptyState } from "@/components/ui/EmptyState";
import { isImage, isPdf, isDocument, isSpreadsheet, isArchive } from "@/utils/fileTypeHelpers";
import { navigateToLabel } from "@/router/navigate";

type TypeFilter = "all" | "images" | "pdfs" | "documents" | "spreadsheets" | "archives" | "other";
type DateFilter = "all" | "today" | "week" | "month" | "year";
type SizeFilter = "all" | "small" | "medium" | "large";
type ViewMode = "grid" | "list";

const TYPE_OPTIONS: { value: TypeFilter; label: string }[] = [
  { value: "all", label: "All types" },
  { value: "images", label: "Images" },
  { value: "pdfs", label: "PDFs" },
  { value: "documents", label: "Documents" },
  { value: "spreadsheets", label: "Spreadsheets" },
  { value: "archives", label: "Archives" },
  { value: "other", label: "Other" },
];

const DATE_OPTIONS: { value: DateFilter; label: string }[] = [
  { value: "all", label: "Any time" },
  { value: "today", label: "Today" },
  { value: "week", label: "Past week" },
  { value: "month", label: "Past month" },
  { value: "year", label: "Past year" },
];

const SIZE_OPTIONS: { value: SizeFilter; label: string }[] = [
  { value: "all", label: "Any size" },
  { value: "small", label: "< 1 MB" },
  { value: "medium", label: "1–10 MB" },
  { value: "large", label: "> 10 MB" },
];

function matchesType(att: AttachmentWithContext, filter: TypeFilter): boolean {
  switch (filter) {
    case "all": return true;
    case "images": return isImage(att.mime_type);
    case "pdfs": return isPdf(att.mime_type, att.filename);
    case "documents": return isDocument(att.mime_type, att.filename);
    case "spreadsheets": return isSpreadsheet(att.mime_type, att.filename);
    case "archives": return isArchive(att.mime_type);
    case "other":
      return !isImage(att.mime_type) && !isPdf(att.mime_type, att.filename) &&
        !isDocument(att.mime_type, att.filename) && !isSpreadsheet(att.mime_type, att.filename) &&
        !isArchive(att.mime_type);
  }
}

function matchesDate(att: AttachmentWithContext, filter: DateFilter): boolean {
  if (filter === "all" || !att.date) return true;
  const now = Date.now();
  const diff = now - att.date;
  switch (filter) {
    case "today": return diff < 86_400_000;
    case "week": return diff < 7 * 86_400_000;
    case "month": return diff < 30 * 86_400_000;
    case "year": return diff < 365 * 86_400_000;
  }
}

function matchesSize(att: AttachmentWithContext, filter: SizeFilter): boolean {
  if (filter === "all") return true;
  const size = att.size ?? 0;
  switch (filter) {
    case "small": return size < 1_048_576;
    case "medium": return size >= 1_048_576 && size <= 10_485_760;
    case "large": return size > 10_485_760;
  }
}

export function AttachmentLibrary() {
  const android = useNativePhone();
  const [error, setError] = useState<string | null>(null);
  const accounts = useAccountStore((s) => s.accounts);
  const activeAccountId = useAccountStore((s) => s.activeAccountId);
  const activeAccount = accounts.find((a) => a.id === activeAccountId) ?? accounts.find((a) => a.isActive);
  const accountId = activeAccount?.id ?? null;

  const [attachments, setAttachments] = useState<AttachmentWithContext[]>([]);
  const [senders, setSenders] = useState<AttachmentSender[]>([]);
  const [loading, setLoading] = useState(true);

  const [searchQuery, setSearchQuery] = useState("");
  const [contentMatches, setContentMatches] = useState<AttachmentWithContext[]>([]);
  const [searchingContents, setSearchingContents] = useState(false);
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("all");
  const [senderFilter, setSenderFilter] = useState("all");
  const [dateFilter, setDateFilter] = useState<DateFilter>("all");
  const [sizeFilter, setSizeFilter] = useState<SizeFilter>("all");
  const [viewMode, setViewMode] = useState<ViewMode>(android ? "list" : "grid");
  const [previewAttachment, setPreviewAttachment] = useState<AttachmentWithContext | null>(null);

  const loadData = useCallback(async (acctId: string) => {
    setLoading(true);
    setError(null);
    try {
      const [atts, snds] = await Promise.all([
        getAttachmentsForAccount(acctId),
        getAttachmentSenders(acctId),
      ]);
      setAttachments(atts);
      setSenders(snds);
    } catch (err) {
      console.error("Failed to load attachments:", err);
      setError("Couldn’t load attachments. Try again.");
    } finally {
      setLoading(false);
    }
  }, []);

  // Load on account change
  useEffect(() => {
    if (accountId) {
      loadData(accountId);
    } else {
      setAttachments([]);
      setSenders([]);
      setLoading(false);
    }
  }, [accountId, loadData]);

  // Refresh on sync or thread mutations (e.g., trash / spam / untrash)
  useEffect(() => {
    const handler = () => {
      if (accountId) loadData(accountId);
    };
    window.addEventListener("suitemail-sync-done", handler);
    window.addEventListener("suitemail-thread-changed", handler);
    return () => {
      window.removeEventListener("suitemail-sync-done", handler);
      window.removeEventListener("suitemail-thread-changed", handler);
    };
  }, [accountId, loadData]);

  useEffect(() => {
    setContentMatches([]);
    if (!accountId || !searchQuery.trim()) {
      setSearchingContents(false);
      return;
    }
    let active = true;
    let request = 0;
    const search = async () => {
      const current = ++request;
      setSearchingContents(true);
      try {
        const matches = await searchAttachmentText(searchQuery, accountId);
        if (active && current === request) setContentMatches(matches);
      } catch {
        if (active && current === request) setError("Couldn’t search attachment contents.");
      } finally {
        if (active && current === request) setSearchingContents(false);
      }
    };
    const timer = setTimeout(search, 220);
    window.addEventListener("suitemail-attachment-index-updated", search);
    return () => {
      active = false;
      clearTimeout(timer);
      window.removeEventListener("suitemail-attachment-index-updated", search);
    };
  }, [accountId, searchQuery]);

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const matches = new Map(contentMatches.map((att) => [att.id, att]));
    for (const attachment of attachments) {
      if (!matches.has(attachment.id)) matches.set(attachment.id, attachment);
    }
    return [...matches.values()].filter((att) => {
      if (q) {
        const matchName = att.filename?.toLowerCase().includes(q);
        const matchSubject = att.subject?.toLowerCase().includes(q);
        const matchSender = att.from_name?.toLowerCase().includes(q) || att.from_address?.toLowerCase().includes(q);
        if (!matchName && !matchSubject && !matchSender && !att.content_match) return false;
      }
      if (!matchesType(att, typeFilter)) return false;
      if (senderFilter !== "all" && att.from_address !== senderFilter) return false;
      if (!matchesDate(att, dateFilter)) return false;
      if (!matchesSize(att, sizeFilter)) return false;
      return true;
    });
  }, [attachments, contentMatches, searchQuery, typeFilter, senderFilter, dateFilter, sizeFilter]);

  const handleDownload = useCallback(async (att: AttachmentWithContext) => {
    try {
      const bytes = await readAttachmentBytes(att);
      if (!bytes) throw new Error("Attachment is unavailable");
      await platformSaveFile(att.filename ?? "attachment", bytes);
    } catch (err) {
      console.error("Download failed:", err);
      setError("Couldn’t download the attachment. Try Download again.");
    }
  }, []);

  const handlePreview = useCallback(async (att: AttachmentWithContext) => {
    if (!window.supermail?.presentFile) {
      setPreviewAttachment(att);
      return;
    }
    try {
      const bytes = await readAttachmentBytes(att);
      if (!bytes) throw new Error("Attachment is unavailable");
      await window.supermail.presentFile(att.filename ?? "attachment", bytes, true);
    } catch {
      setError("Couldn’t open the attachment. Try Open again.");
    }
  }, []);

  const handleJumpToEmail = useCallback((att: AttachmentWithContext) => {
    if (att.thread_id) {
      navigateToLabel("all", { threadId: att.thread_id });
    }
  }, []);

  // Track search input ref to avoid autofocus stealing
  const searchRef = useRef<HTMLInputElement>(null);
  const [showFilters, setShowFilters] = useState(false);
  const activeFilterCount =
    (typeFilter !== "all" ? 1 : 0) +
    (senderFilter !== "all" ? 1 : 0) +
    (dateFilter !== "all" ? 1 : 0) +
    (sizeFilter !== "all" ? 1 : 0);

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden">
      {/* Header */}
      <div className="shrink-0 px-4 py-2.5 sm:py-3 border-b border-border-primary">
        <div className="flex items-center gap-2 sm:gap-3 flex-wrap">
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="mobile-menu-button"
              onClick={() => useUIStore.getState().toggleMobileSidebar()}
              className="md:hidden w-11 h-11 min-w-[44px] min-h-[44px] -ml-2 rounded-xl text-text-secondary hover:text-text-primary hover:bg-bg-hover active:scale-95 flex items-center justify-center transition-all touch-manipulation"
              aria-label="Open navigation menu"
            >
              <Menu size={20} />
            </button>
            <Paperclip size={18} className="text-text-secondary" />
            <h1 className="text-base font-semibold text-text-primary">Attachments</h1>
            <span className="text-xs text-text-tertiary">({filtered.length})</span>
          </div>

          <div className="flex-1" />

          {android && (
            <button
              type="button"
              data-compact-toggle
              onClick={() => setShowFilters((v) => !v)}
              aria-expanded={showFilters}
              className={`px-2.5 py-1 rounded-md border text-xs font-medium inline-flex items-center gap-1.5 transition-colors touch-manipulation ${
                showFilters || activeFilterCount > 0
                  ? "border-accent/40 bg-accent/10 text-accent"
                  : "border-border-primary bg-bg-secondary text-text-secondary"
              }`}
            >
              <SlidersHorizontal size={13} />
              <span>Filters{activeFilterCount > 0 ? ` (${activeFilterCount})` : ""}</span>
            </button>
          )}

          {/* Search (+ compact view toggle on phones) */}
          <div className="flex items-center gap-2 w-full sm:w-auto">
            <div className="relative flex-1 sm:flex-initial">
              <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-text-tertiary" />
              <input
                ref={searchRef}
                type="text"
                placeholder="Search attachments..."
                aria-label="Search attachment names and contents"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-8 pr-3 py-1.5 text-xs rounded-md border border-border-primary bg-bg-secondary text-text-primary placeholder:text-text-tertiary focus:outline-none focus:ring-1 focus:ring-accent w-full sm:w-48"
              />
            </div>
            {android && (
              <div className="flex shrink-0 border border-border-primary rounded-md overflow-hidden">
                <button
                  type="button"
                  data-compact-toggle
                  onClick={() => setViewMode("grid")}
                  className={`p-2 flex items-center justify-center ${viewMode === "grid" ? "bg-accent/10 text-accent" : "text-text-tertiary hover:text-text-primary"}`}
                  title="Grid view"
                >
                  <LayoutGrid size={14} />
                </button>
                <button
                  type="button"
                  data-compact-toggle
                  onClick={() => setViewMode("list")}
                  className={`p-2 flex items-center justify-center ${viewMode === "list" ? "bg-accent/10 text-accent" : "text-text-tertiary hover:text-text-primary"}`}
                  title="List view"
                >
                  <List size={14} />
                </button>
              </div>
            )}
          </div>

          {/* Filters */}
          {(!android || showFilters) && (
            <>
              <select
                style={android ? { minHeight: 44, fontSize: 16, maxWidth: "100%" } : undefined}
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value as TypeFilter)}
                className="text-xs rounded-md border border-border-primary bg-bg-secondary text-text-primary px-2 py-1.5 focus:outline-none focus:ring-1 focus:ring-accent"
              >
                {TYPE_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>

              <select
                style={android ? { minHeight: 44, fontSize: 16, maxWidth: "100%" } : undefined}
                value={senderFilter}
                onChange={(e) => setSenderFilter(e.target.value)}
                className="text-xs rounded-md border border-border-primary bg-bg-secondary text-text-primary px-2 py-1.5 focus:outline-none focus:ring-1 focus:ring-accent max-w-40"
              >
                <option value="all">All senders</option>
                {senders.map((s) => (
                  <option key={s.from_address} value={s.from_address}>
                    {s.from_name || s.from_address} ({s.count})
                  </option>
                ))}
              </select>

              <select
                style={android ? { minHeight: 44, fontSize: 16, maxWidth: "100%" } : undefined}
                value={dateFilter}
                onChange={(e) => setDateFilter(e.target.value as DateFilter)}
                className="text-xs rounded-md border border-border-primary bg-bg-secondary text-text-primary px-2 py-1.5 focus:outline-none focus:ring-1 focus:ring-accent"
              >
                {DATE_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>

              <select
                style={android ? { minHeight: 44, fontSize: 16, maxWidth: "100%" } : undefined}
                value={sizeFilter}
                onChange={(e) => setSizeFilter(e.target.value as SizeFilter)}
                className="text-xs rounded-md border border-border-primary bg-bg-secondary text-text-primary px-2 py-1.5 focus:outline-none focus:ring-1 focus:ring-accent"
              >
                {SIZE_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
            </>
          )}

          {/* View toggle (desktop) */}
          {!android && (
            <div className="flex border border-border-primary rounded-md overflow-hidden">
            <button
              onClick={() => setViewMode("grid")}
              className={`p-1.5 ${viewMode === "grid" ? "bg-accent/10 text-accent" : "text-text-tertiary hover:text-text-primary"}`}
              title="Grid view"
            >
              <LayoutGrid size={14} />
            </button>
            <button
              onClick={() => setViewMode("list")}
              className={`p-1.5 ${viewMode === "list" ? "bg-accent/10 text-accent" : "text-text-tertiary hover:text-text-primary"}`}
              title="List view"
            >
              <List size={14} />
            </button>
            </div>
          )}
        </div>
      </div>

      {error && <div role="alert" className="p-4 text-sm text-danger">{error}<button className="min-h-12 px-4" onClick={() => accountId && loadData(accountId)}>Reload library</button></div>}
      {searchingContents && <p role="status" className="px-4 pt-2 text-xs text-text-tertiary">Searching attachment contents…</p>}
      {/* Content */}
      <div className="flex-1 overflow-y-auto p-4 pb-16 md:pb-6">
        {loading ? (
          <div className="flex items-center justify-center h-full">
            <p className="text-sm text-text-tertiary">Loading attachments...</p>
          </div>
        ) : error && attachments.length === 0 ? null : filtered.length === 0 ? (
          <EmptyState
            icon={Paperclip}
            title={attachments.length === 0 ? "No attachments yet" : "No matching attachments"}
            subtitle={attachments.length === 0 ? "Attachments from your emails will appear here" : "Try adjusting your filters or search query"}
          />
        ) : viewMode === "grid" ? (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-4">
            {filtered.map((att) => (
              <AttachmentGridItem
                key={att.id}
                attachment={att}
                onPreview={() => void handlePreview(att)}
                onDownload={() => handleDownload(att)}
                onJumpToEmail={() => handleJumpToEmail(att)}
              />
            ))}
          </div>
        ) : (
          <div className="flex flex-col gap-1 max-w-5xl">
            {filtered.map((att) => (
              <AttachmentListItem
                key={att.id}
                attachment={att}
                onPreview={() => void handlePreview(att)}
                onDownload={() => handleDownload(att)}
                onJumpToEmail={() => handleJumpToEmail(att)}
              />
            ))}
          </div>
        )}
      </div>

      {/* Preview modal */}
      {previewAttachment && (
        <AttachmentPreview
          attachment={previewAttachment}
          accountId={previewAttachment.account_id}
          messageId={previewAttachment.message_id}
          onClose={() => setPreviewAttachment(null)}
        />
      )}
    </div>
  );
}
