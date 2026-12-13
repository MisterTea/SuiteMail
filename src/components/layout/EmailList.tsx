import { isIOS } from "@/platform/ios";
import { IOSDrafts, useIOSDrafts } from "./IOSDrafts";
import { openThreadDraft } from "@/services/draft/openThreadDraft";
import { deleteDraftsForAccountThread } from "@/services/gmail/draftDeletion";
import { mapDbThread } from "@/services/db/mapThread";
import { useToastStore } from "@/stores/toastStore";
import { useEffect, useLayoutEffect, useCallback, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CSSTransition } from "react-transition-group";
import { ThreadCard } from "../email/ThreadCard";
import { MailListScrollArea } from "./MailListScrollArea";
import { CategoryTabs } from "../email/CategoryTabs";
import { SyncStatusBanner } from "./SyncStatusBanner";
import { SearchBar } from "../search/SearchBar";
import { EmailListSkeleton } from "../ui/Skeleton";
import { useThreadStore, type Thread } from "@/stores/threadStore";
import { useAccountStore } from "@/stores/accountStore";
import { isSyncInProgress, useUIStore } from "@/stores/uiStore";
import { useActiveLabel, useSelectedThreadId, useActiveCategory } from "@/hooks/useRouteNavigation";
import { useScrollReset } from "@/hooks/useScrollReset";
import { navigateToThread, navigateToLabel, isNavigationPending } from "@/router/navigate";
import { getThreadById, getThreadsForAccount, getThreadsForCategory, getThreadsForLabels, getThreadsForOtherInbox } from "@/services/db/threads";
import { gmailNavSpec, gmailViewLabelIds } from "@/constants/gmailSidebar";
import { getCategoriesForThreads, getCategoryUnreadCounts } from "@/services/db/threadCategories";
import { getActiveFollowUpThreadIds } from "@/services/db/followUpReminders";
import { getBundleRules, getHeldThreadIds, getBundleSummaries, type DbBundleRule } from "@/services/db/bundleRules";
import { useLabelStore } from "@/stores/labelStore";
import { useSmartFolderStore } from "@/stores/smartFolderStore";
import { useContextMenuStore } from "@/stores/contextMenuStore";
import { useComposerStore } from "@/stores/composerStore";
import { parseSearchQuery } from "@/services/search/searchParser";
import { getSmartFolderSearchQuery, mapSmartFolderRows, type SmartFolderRow } from "@/services/search/smartFolderQuery";
import { getDb } from "@/services/db/connection";
import { addSettingChangeListener } from "@/services/db/settings";
import { AICORE_READY_EVENT } from "@/services/ai/providers/aicoreProvider";
import { MANUAL_MAIL_REFRESH_EVENT, refreshMail } from "@/services/gmail/refreshMail";
import { archiveThread, trashThread, permanentDeleteThread, spamThread, markThreadRead, starThread } from "@/services/emailActions";
import { isPendingInboxRemoval } from "@/services/sync/pendingInboxRemovals";
import { clearVisibleMailList, setVisibleMailList } from "@/services/mailListCursor";
import { BatchActionBar } from "../email/BatchActionBar";
import { MoveToFolderDialog } from "../email/MoveToFolderDialog";
import { X, Filter, ChevronRight, Package, FolderSearch, Pin, PenSquare, Menu, RotateCcw, Search, RefreshCw } from "lucide-react";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { EmptyState } from "../ui/EmptyState";
import { InitialSyncProgress } from "./InitialSyncProgress";
import {
  NoSearchResultsIllustration,
  NoAccountIllustration,
  GenericEmptyIllustration,
  StarredEmptyIllustration,
  DraftsEmptyIllustration,
  SnoozedEmptyIllustration,
  TrashEmptyIllustration,
} from "../ui/illustrations";
import { getMailboxAiBoolean } from "@/services/ai/mailboxAiSettings";
import { Capacitor } from "@capacitor/core";
import { isAiAvailable } from "@/services/ai/providerManager";

const PAGE_SIZE = 50;

function isInboxLabelView(label: string): boolean {
  return (
    label === "inbox" ||
    label === "focused" ||
    label === "other" ||
    Boolean(gmailViewLabelIds(label)?.includes("INBOX"))
  );
}

function threadsAreEqual(a: Thread[], b: Thread[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.id !== y.id ||
      x.accountId !== y.accountId ||
      x.subject !== y.subject ||
      x.snippet !== y.snippet ||
      x.lastMessageAt !== y.lastMessageAt ||
      x.messageCount !== y.messageCount ||
      x.isRead !== y.isRead ||
      x.isStarred !== y.isStarred ||
      x.isPinned !== y.isPinned ||
      x.isMuted !== y.isMuted ||
      x.hasAttachments !== y.hasAttachments ||
      x.fromName !== y.fromName ||
      x.fromAddress !== y.fromAddress ||
      x.isFiltered !== y.isFiltered ||
      x.labelIds.length !== y.labelIds.length ||
      x.labelIds.some((id, idx) => id !== y.labelIds[idx])
    ) {
      return false;
    }
  }
  return true;
}

// Map sidebar labels to Gmail label IDs
const LABEL_MAP: Record<string, string> = {
  inbox: "INBOX",
  starred: "STARRED",
  sent: "SENT",
  drafts: "DRAFT",
  trash: "TRASH",
  spam: "SPAM",
  snoozed: "SNOOZED",
  focused: "FOCUSED",
  other: "OTHER",
  all: "", // no filter
};

export function EmailList({ width, listRef }: { width?: number; listRef?: React.Ref<HTMLDivElement> }) {
  const threads = useThreadStore((s) => s.threads);
  const selectedThreadId = useSelectedThreadId();
  const selectedThreadIds = useThreadStore((s) => s.selectedThreadIds);
  const isLoading = useThreadStore((s) => s.isLoading);
  const setThreads = useThreadStore((s) => s.setThreads);
  const setLoading = useThreadStore((s) => s.setLoading);
  const updateThread = useThreadStore((s) => s.updateThread);
  const clearMultiSelect = useThreadStore((s) => s.clearMultiSelect);
  const selectAll = useThreadStore((s) => s.selectAll);
  const activeAccountId = useAccountStore((s) => s.activeAccountId);
  const account = useAccountStore((s) => s.accounts.find((account) => account.id === activeAccountId));
  const syncProgress = useUIStore((s) => activeAccountId ? s.accountSyncProgress[activeAccountId] : undefined);
  const isAccountSyncing = isSyncInProgress(syncProgress);
  const [isCheckingForMail, setIsCheckingForMail] = useState(false);
  const showInitialSync = account?.isActive && account.initialSyncPending;
  const checkForNewMail = async () => {
    if (!activeAccountId || isAccountSyncing || isCheckingForMail) return;
    setIsCheckingForMail(true);
    try {
      await refreshMail([activeAccountId]);
    } catch (error) {
      console.error("Manual sync failed:", error);
    } finally {
      setIsCheckingForMail(false);
    }
  };
  const activeLabel = useActiveLabel();
  const deviceDrafts = useIOSDrafts(activeAccountId ?? "", isIOS() && activeLabel === "drafts");
  const isInboxView = activeLabel === "inbox" || activeLabel === "focused" || activeLabel === "other";
  const [inboxSummaryMode, setInboxSummaryMode] = useState<boolean | "mediapipe" | "heuristic">(false);

  useEffect(() => {
    if (!activeAccountId || !isInboxView || typeof IntersectionObserver === "undefined") return;
    let check = 0;
    const update = async () => {
      const current = ++check;
      setInboxSummaryMode(false);
      try {
        if (!(await getMailboxAiBoolean("ai_auto_summarize", activeAccountId)) || current !== check) return;
        if (Capacitor.getPlatform() === "android") {
          const [enabled, useModel] = await Promise.all([
            getMailboxAiBoolean("ai_enabled", activeAccountId),
            getMailboxAiBoolean("ai_mediapipe_summaries", activeAccountId),
          ]);
          if (current === check) setInboxSummaryMode(enabled && (useModel ? "mediapipe" : "heuristic"));
          return;
        }
        const available = await isAiAvailable(activeAccountId);
        if (current === check) setInboxSummaryMode(available);
      } catch {
        // Keep the message preview if AI settings are unavailable.
      }
    };
    void update();
    const unsubscribe = addSettingChangeListener(({ key }) => {
      if (
        key === "ai_enabled" ||
        key === `ai_enabled:${activeAccountId}` ||
        key === "ai_auto_summarize" ||
        key === `ai_auto_summarize:${activeAccountId}` ||
        key === "ai_mediapipe_summaries" ||
        key === `ai_mediapipe_summaries:${activeAccountId}` ||
        ["ai_provider", "ollama_server_url"].includes(key) ||
        key.endsWith("_api_key")
      ) {
        void update();
      }
    });
    window.addEventListener(AICORE_READY_EVENT, update);
    return () => {
      check++;
      unsubscribe();
      window.removeEventListener(AICORE_READY_EVENT, update);
    };
  }, [activeAccountId, isInboxView]);
  const readFilter = useUIStore((s) => s.readFilter);
  const setReadFilter = useUIStore((s) => s.setReadFilter);
  const readingPanePosition = useUIStore((s) => s.readingPanePosition);
  const userLabels = useLabelStore((s) => s.labels);
  const serverFolders = useLabelStore((s) => s.folders);
  const smartFolders = useSmartFolderStore((s) => s.folders);
  const [isMoveFolderOpen, setIsMoveFolderOpen] = useState(false);

  // Detect smart folder mode
  const isSmartFolder = activeLabel.startsWith("smart-folder:");
  const smartFolderId = isSmartFolder ? activeLabel.replace("smart-folder:", "") : null;
  const activeSmartFolder = smartFolderId ? smartFolders.find((folder) =>
    (folder.accountId === null || folder.accountId === activeAccountId)
    && (folder.id === smartFolderId || (folder.isDefault && folder.id === `${activeAccountId}:${smartFolderId}`)),
  ) ?? null : null;

  const inboxViewMode = useUIStore((s) => s.inboxViewMode);
  const routerCategory = useActiveCategory();

  // In split mode, use the router's category; in unified mode, always use "All"
  const activeCategory = inboxViewMode === "split" ? routerCategory : "All";
  const isUnreadFolder = (activeSmartFolder?.id === "sf-unread" || activeSmartFolder?.id === `${activeAccountId}:sf-unread`)
    && parseSearchQuery(activeSmartFolder?.query ?? "").isUnread === true;
  const openedUnreadIds = useMemo(
    () => new Set<string>(),
    [activeAccountId, activeLabel, activeCategory, readFilter, activeSmartFolder?.query],
  );
  const selectedThread = useThreadStore((s) => selectedThreadId ? s.threadMap.get(selectedThreadId) : undefined);
  // Capture selection before the reading pane can mark the thread as read.
  useLayoutEffect(() => {
    if ((isUnreadFolder || readFilter === "unread") && selectedThread
        && selectedThread.accountId === activeAccountId && !selectedThread.isRead) {
      openedUnreadIds.add(selectedThread.id);
    }
  }, [activeAccountId, isUnreadFolder, readFilter, selectedThread, openedUnreadIds]);

  const setActiveCategory = inboxViewMode === "split"
    ? (cat: string) => navigateToLabel("inbox", { category: cat })
    : () => {};

  const [hasMore, setHasMore] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const scrollContainerRef = useScrollReset(activeCategory);
  const [categoryMap, setCategoryMap] = useState<Map<string, string>>(() => new Map());
  const [categoryUnreadCounts, setCategoryUnreadCounts] = useState<Map<string, number>>(() => new Map());
  const [followUpThreadIds, setFollowUpThreadIds] = useState<Set<string>>(() => new Set());
  const [bundleRules, setBundleRules] = useState<DbBundleRule[]>([]);
  const [heldThreadIds, setHeldThreadIds] = useState<Set<string>>(() => new Set());
  const [expandedBundles, setExpandedBundles] = useState<Set<string>>(() => new Set());
  const [bundleSummaries, setBundleSummaries] = useState<Map<string, { count: number; latestSubject: string | null; latestSender: string | null }>>(() => new Map());

  const openMenu = useContextMenuStore((s) => s.openMenu);
  const multiSelectCount = selectedThreadIds.size;

  const multiSelectBarRef = useRef<HTMLDivElement>(null);

  const handleThreadContextMenu = useCallback((e: React.MouseEvent, threadId: string) => {
    e.preventDefault();
    openMenu("thread", { x: e.clientX, y: e.clientY }, { threadId });
  }, [openMenu]);


  const handleThreadClick = useCallback((thread: Thread) => {
    const isDraftOnlyThread =
      thread.labelIds.includes("DRAFT") &&
      !thread.labelIds.some((l) => l === "INBOX" || l === "SENT" || l === "TRASH" || l === "SPAM");
    if (activeLabel === "drafts" || isDraftOnlyThread) {
      void openThreadDraft(thread);
    } else {
      navigateToThread(thread.id);
    }
  }, [activeLabel]);

  const [showEmptyTrashConfirm, setShowEmptyTrashConfirm] = useState(false);
  const [isEmptyingTrash, setIsEmptyingTrash] = useState(false);
  const canPermanentlyDelete = account?.provider !== "gmail_api";
  const canBulkDelete = activeLabel !== "trash" || canPermanentlyDelete;

  const handleEmptyTrash = async () => {
    if (!activeAccountId || !canPermanentlyDelete || threads.length === 0) return;
    setIsEmptyingTrash(true);
    const ids = threads.map((t) => t.id);
    try {
      await Promise.all(ids.map((id) => permanentDeleteThread(activeAccountId, id, [])));
    } catch (err) {
      console.error("Empty trash failed:", err);
    } finally {
      setIsEmptyingTrash(false);
      setShowEmptyTrashConfirm(false);
    }
  };

  const handleBulkDelete = async () => {
    if (!activeAccountId || !canBulkDelete || multiSelectCount === 0) return;
    const isTrashView = activeLabel === "trash";
    const isDraftsView = activeLabel === "drafts";
    const ids = [...selectedThreadIds];
    try {
      await Promise.all(ids.map(async (id) => {
        if (isTrashView) {
          await permanentDeleteThread(activeAccountId, id, []);
        } else if (isDraftsView) {
          useThreadStore.getState().removeThread(id);
          await deleteDraftsForAccountThread(activeAccountId, id);
        } else {
          await trashThread(activeAccountId, id, []);
        }
      }));
    } catch (err) {
      console.error("Bulk delete failed:", err);
    }
  };

  const handleBulkArchive = async () => {
    if (!activeAccountId || multiSelectCount === 0) return;
    const ids = [...selectedThreadIds];
    try {
      const results = await Promise.all(ids.map((id) => archiveThread(activeAccountId, id, [])));
      const completed = results.filter(result=>result.success).length;
      useToastStore.getState().showToast({message:completed === ids.length ? `${completed} conversations archived` : `${completed} of ${ids.length} archived. Some actions need retry.`,duration:7000});
    } catch (err) {
      console.error("Bulk archive failed:", err);
    }
  };

  const handleBulkSpam = async () => {
    if (!activeAccountId || multiSelectCount === 0) return;
    const ids = [...selectedThreadIds];
    const isSpamView = activeLabel === "spam";
    try {
      await Promise.all(ids.map((id) => spamThread(activeAccountId, id, [], !isSpamView)));
    } catch (err) {
      console.error("Bulk spam failed:", err);
    }
  };

  const selectedThreads = useMemo(() => {
    return threads.filter((t) => selectedThreadIds.has(t.id));
  }, [threads, selectedThreadIds]);

  const allRead = selectedThreads.length > 0 && selectedThreads.every((t) => t.isRead);
  const allStarred = selectedThreads.length > 0 && selectedThreads.every((t) => t.isStarred);

  const handleBulkMarkRead = useCallback(async (targetRead: boolean) => {
    if (!activeAccountId || multiSelectCount === 0) return;
    const ids = [...selectedThreadIds];
    ids.forEach((id) => updateThread(id, { isRead: targetRead }));
    try {
      await Promise.all(ids.map((id) => markThreadRead(activeAccountId, id, [], targetRead)));
    } catch (err) {
      console.error("Bulk mark read failed:", err);
    }
  }, [activeAccountId, multiSelectCount, selectedThreadIds, updateThread]);

  const handleBulkStar = useCallback(async (targetStar: boolean) => {
    if (!activeAccountId || multiSelectCount === 0) return;
    const ids = [...selectedThreadIds];
    ids.forEach((id) => updateThread(id, { isStarred: targetStar }));
    try {
      await Promise.all(ids.map((id) => starThread(activeAccountId, id, [], targetStar)));
    } catch (err) {
      console.error("Bulk star failed:", err);
    }
  }, [activeAccountId, multiSelectCount, selectedThreadIds, updateThread]);

  const searchThreadIds = useThreadStore((s) => s.searchThreadIds);
  const searchQuery = useThreadStore((s) => s.searchQuery);
  const showInitialSyncReport = isInboxView && showInitialSync && !searchQuery.trim();
  // Until the first results arrive the list is still unfiltered, so its length is not a result count.
  const searchPending = searchQuery.trim().length >= 2 && searchThreadIds === null;

  const filteredThreads = useMemo(() => {
    let filtered = threads.filter((t) => t.isFiltered !== false);
    // Apply search filter
    if (searchThreadIds !== null) {
      filtered = filtered.filter((t) => searchThreadIds.has(t.id));
    }
    // Apply read filter
    if (readFilter === "unread") filtered = filtered.filter((t) => !t.isRead || openedUnreadIds.has(t.id));
    else if (readFilter === "read") filtered = filtered.filter((t) => t.isRead);
    // Dock pinned threads cleanly at the top of the list, preserving recency within pinned and unpinned groups
    return [...filtered].sort((a, b) => {
      const aPinned = a.isPinned ? 1 : 0;
      const bPinned = b.isPinned ? 1 : 0;
      if (aPinned !== bPinned) return bPinned - aPinned;
      return b.lastMessageAt - a.lastMessageAt;
    });
  }, [threads, readFilter, searchThreadIds, openedUnreadIds]);

  // Pre-compute bundled category Set for O(1) lookups in filter
  const bundledCategorySet = useMemo(
    () => new Set(bundleRules.map((r) => r.category)),
    [bundleRules],
  );

  const showBundles = activeLabel === "inbox" && activeCategory === "All" && !searchQuery.trim();
  const visibleBundleRules = useMemo(
    () => (showBundles ? bundleRules.filter((r) => (bundleSummaries.get(r.category)?.count ?? 0) > 0) : []),
    [showBundles, bundleRules, bundleSummaries],
  );

  // Memoize visible threads (excludes bundled/held threads in "All" inbox view when not searching)
  const visibleThreads = useMemo(() => {
    if (activeLabel !== "inbox" || activeCategory !== "All") return filteredThreads;
    return filteredThreads.filter((t) => {
      if (heldThreadIds.has(t.id)) return false;
      if (showBundles) {
        const cat = categoryMap.get(t.id);
        if (cat && bundledCategorySet.has(cat)) return false;
      }
      return true;
    });
  }, [filteredThreads, activeLabel, activeCategory, showBundles, categoryMap, bundledCategorySet, heldThreadIds]);

  const pinnedCount = useMemo(
    () => visibleThreads.filter((t) => t.isPinned).length,
    [visibleThreads],
  );
  const unpinnedCount = useMemo(
    () => visibleThreads.length - pinnedCount,
    [visibleThreads, pinnedCount],
  );
  const visibleIds = useMemo(() => visibleThreads.map((thread) => thread.id), [visibleThreads]);
  const pruneSelection = useThreadStore((s) => s.pruneSelection);
  useEffect(() => {
    setVisibleMailList(visibleIds);
    pruneSelection(visibleIds);
  }, [visibleIds, pruneSelection]);
  useEffect(() => {
    return () => clearVisibleMailList();
  }, []);

  const mapDbThreads = useCallback(async (dbThreads: Awaited<ReturnType<typeof getThreadsForAccount>>): Promise<Thread[]> => {
    return Promise.all(dbThreads.filter((thread) => thread.is_filtered == null || thread.is_filtered === 1).map(mapDbThread));
  }, []);

  const clearSearch = useThreadStore((s) => s.clearSearch);

  useEffect(() => {
    clearSearch();
    clearMultiSelect();
    return () => {
      clearMultiSelect();
    };
  }, [activeAccountId, activeLabel, activeCategory, clearSearch, clearMultiSelect]);

  // Keep the inbox route compatible with the selected account's provider.
  useEffect(() => {
    if (isNavigationPending?.()) return;
    const account = useAccountStore.getState().accounts.find((a) => a.id === activeAccountId);
    if (account?.provider === "ews" && activeLabel === "inbox") {
      if (selectedThreadId) navigateToLabel("focused", { threadId: selectedThreadId });
      else navigateToLabel("focused");
    } else if (account && account.provider !== "ews" && (activeLabel === "focused" || activeLabel === "other")) {
      if (selectedThreadId) navigateToLabel("inbox", { threadId: selectedThreadId });
      else navigateToLabel("inbox");
    }
  }, [activeAccountId, activeLabel, selectedThreadId]);

  const threadLoadRequest = useRef(0);
  const loadedLimitRef = useRef(PAGE_SIZE);
  const loadingMoreRef = useRef(false);

  const fetchThreadPage = useCallback(async (limit: number, offset: number) => {
    const gmailLabels = gmailViewLabelIds(activeLabel);
    if (gmailLabels) {
      return getThreadsForLabels(activeAccountId!, gmailLabels, limit, offset, readFilter);
    }
    if (activeLabel === "inbox" && activeCategory !== "All") {
      return getThreadsForCategory(activeAccountId!, activeCategory, limit, offset, readFilter);
    }
    if (activeLabel === "focused") {
      return getThreadsForLabels(activeAccountId!, ["INBOX", "FOCUSED"], limit, offset, readFilter);
    }
    if (activeLabel === "other") {
      return getThreadsForOtherInbox(activeAccountId!, limit, offset, readFilter);
    }
    const gmailLabelId = LABEL_MAP[activeLabel] ?? activeLabel;
    return getThreadsForAccount(
      activeAccountId!,
      gmailLabelId || undefined,
      limit,
      offset,
      readFilter,
    );
  }, [activeAccountId, activeLabel, activeCategory, readFilter]);

  const loadThreads = useCallback(async ({ background = false, forceUpdate = false }: { background?: boolean; forceUpdate?: boolean } = {}) => {
    const request = ++threadLoadRequest.current;
    if (!activeAccountId) {
      loadedLimitRef.current = PAGE_SIZE;
      setThreads([]);
      setLoading(false);
      return;
    }

    if (!background) {
      loadedLimitRef.current = PAGE_SIZE;
      setLoading(true);
      setHasMore(true);
    }
    const limit = background ? Math.max(PAGE_SIZE, loadedLimitRef.current) : PAGE_SIZE;

    try {
      let mapped: Thread[];
      let nextHasMore = false;

      // Smart folder query path
      if (isSmartFolder && activeSmartFolder) {
        const { sql, params } = getSmartFolderSearchQuery(
          activeSmartFolder.query,
          activeAccountId,
          PAGE_SIZE,
        );
        const db = await getDb();
        const rows = await db.select<SmartFolderRow[]>(sql, params);
        mapped = await mapSmartFolderRows(rows);
        nextHasMore = false; // Smart folders load all at once
      } else {
        const dbThreads = await fetchThreadPage(limit, 0);
        mapped = await mapDbThreads(dbThreads);
        nextHasMore = dbThreads.length === limit;
      }

      if ((isUnreadFolder || readFilter === "unread") && openedUnreadIds.size > 0) {
        const listedIds = new Set(mapped.map((thread) => thread.id));
        const currentThreads = useThreadStore.getState().threadMap;
        const candidateIds = [...openedUnreadIds].filter(
          (id) => !listedIds.has(id) && currentThreads.get(id)?.accountId === activeAccountId,
        );
        const retainedRows = await Promise.all(
          candidateIds.map((id) => getThreadById(activeAccountId, id)),
        );
        const validRetainedRows = retainedRows.filter((row): row is NonNullable<typeof row> => row !== undefined);
        const retainedRowById = new Map(validRetainedRows.map((row) => [row.id, row]));
        const retained = await mapDbThreads(validRetainedRows);
        let retainedCategories = new Map<string, string>();
        if (activeLabel === "inbox" && activeCategory !== "All" && retained.length > 0) {
          try {
            retainedCategories = await getCategoriesForThreads(activeAccountId, retained.map((t) => t.id));
          } catch {
            // Keep empty map if category lookup fails in isolated tests.
          }
        }
        const gmailLabels = gmailViewLabelIds(activeLabel);
        const targetLabelId = LABEL_MAP[activeLabel] ?? activeLabel;
        const threadMatchesCurrentView = (thread: Thread): boolean => {
          const labels = new Set(thread.labelIds);
          const isSnoozed = retainedRowById.get(thread.id)?.is_snoozed === 1;
          if (activeLabel === "trash") {
            if (!labels.has("TRASH")) return false;
          } else if (activeLabel === "spam") {
            if (!labels.has("SPAM")) return false;
          } else if (labels.has("TRASH") || labels.has("SPAM")) {
            return false;
          }
          if (activeLabel === "snoozed") {
            if (!isSnoozed && !labels.has("SNOOZED")) return false;
          } else if (activeLabel !== "trash" && activeLabel !== "spam" && activeLabel !== "drafts") {
            if (isSnoozed || labels.has("SNOOZED")) return false;
          }
          if (isUnreadFolder) return true;
          if (gmailLabels) return gmailLabels.every((lid) => labels.has(lid));
          if (activeLabel === "focused") return labels.has("INBOX") && labels.has("FOCUSED");
          if (activeLabel === "other") return labels.has("INBOX") && !labels.has("FOCUSED");
          if (activeLabel === "inbox") {
            if (!labels.has("INBOX")) return false;
            if (activeCategory !== "All") {
              const cat = retainedCategories.get(thread.id);
              if (activeCategory === "Primary") return !cat || cat === "Primary";
              return cat === activeCategory;
            }
            return true;
          }
          if (activeLabel === "starred") return thread.isStarred || labels.has("STARRED");
          if (activeLabel === "all") return true;
          if (targetLabelId) return labels.has(targetLabelId);
          return true;
        };
        const latestThreads = useThreadStore.getState().threadMap;
        const validRetained = retained.filter(
          (thread) => latestThreads.get(thread.id)?.accountId === activeAccountId && threadMatchesCurrentView(thread),
        );
        const validRetainedIds = new Set(validRetained.map((thread) => thread.id));
        for (const id of candidateIds) {
          if (!validRetainedIds.has(id)) openedUnreadIds.delete(id);
        }
        mapped.push(...validRetained);
      }

      if (isInboxLabelView(activeLabel)) {
        mapped = mapped.filter((thread) => !isPendingInboxRemoval(thread.accountId, thread.id));
      }

      if (request !== threadLoadRequest.current) return;
      if (!background || forceUpdate || !threadsAreEqual(useThreadStore.getState().threads, mapped)) {
        setThreads(mapped);
      }
      setHasMore(nextHasMore);
    } catch (err) {
      console.error("Failed to load threads:", err);
    } finally {
      if (!background && request === threadLoadRequest.current) setLoading(false);
    }
  }, [activeAccountId, activeLabel, activeCategory, isSmartFolder, activeSmartFolder, isUnreadFolder, readFilter, openedUnreadIds, fetchThreadPage, setThreads, setLoading, mapDbThreads]);

  const loadMore = useCallback(async () => {
    if (!activeAccountId || isSmartFolder || loadingMoreRef.current || !hasMore) return;

    const request = threadLoadRequest.current;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const existing = useThreadStore.getState().threads;
      const offset = existing.length;
      const dbThreads = await fetchThreadPage(PAGE_SIZE, offset);
      const mappedRaw = await mapDbThreads(dbThreads);
      const mapped = isInboxLabelView(activeLabel)
        ? mappedRaw.filter((thread) => !isPendingInboxRemoval(thread.accountId, thread.id))
        : mappedRaw;
      if (request !== threadLoadRequest.current) return;
      if (mapped.length > 0) {
        const current = useThreadStore.getState().threads;
        const seen = new Set(current.map((t) => t.id));
        const unique = mapped.filter((t) => !seen.has(t.id));
        if (unique.length > 0) {
          const next = [...current, ...unique];
          loadedLimitRef.current = Math.max(loadedLimitRef.current, next.length);
          setThreads(next);
        }
      }
      setHasMore(dbThreads.length === PAGE_SIZE);
    } catch (err) {
      console.error("Failed to load more threads:", err);
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [activeAccountId, activeLabel, isSmartFolder, hasMore, fetchThreadPage, setThreads, mapDbThreads]);

  useEffect(() => {
    void loadThreads();
    return () => { threadLoadRequest.current++; };
  }, [loadThreads]);

  // Stable thread ID key — only changes when the actual set of thread IDs changes, not on every array reference
  const threadIdKey = useMemo(() => threads.map((t) => t.id).join(","), [threads]);

  // Load all thread metadata (categories, unread counts, follow-ups, bundles) in one coordinated effect
  useEffect(() => {
    let cancelled = false;

    if (!activeAccountId) {
      setCategoryMap(new Map());
      setCategoryUnreadCounts(new Map());
      setFollowUpThreadIds(new Set());
      setBundleRules([]);
      setHeldThreadIds(new Set());
      setBundleSummaries(new Map());
      return;
    }

    const threadIds = threadIdKey ? threadIdKey.split(",") : [];
    const isInbox = activeLabel === "inbox";
    const isAllCategory = activeCategory === "All";

    const loadMetadata = async () => {
      try {
        // Build all promises based on current view
        const promises: Promise<void>[] = [];

        // Categories (only for inbox "All" tab with threads)
        if (isInbox && isAllCategory && threadIds.length > 0) {
          promises.push(
            getCategoriesForThreads(activeAccountId, threadIds).then((result) => {
              if (!cancelled) setCategoryMap(result);
            }),
          );
        } else {
          setCategoryMap(new Map());
        }

        // Unread counts (only for inbox)
        if (isInbox) {
          promises.push(
            getCategoryUnreadCounts(activeAccountId).then((result) => {
              if (!cancelled) setCategoryUnreadCounts(result);
            }),
          );
        } else {
          setCategoryUnreadCounts(new Map());
        }

        // Follow-up indicators
        if (threadIds.length > 0) {
          promises.push(
            getActiveFollowUpThreadIds(activeAccountId, threadIds).then((result) => {
              if (!cancelled) setFollowUpThreadIds(result);
            }).catch(() => {
              if (!cancelled) setFollowUpThreadIds(new Set());
            }),
          );
        } else {
          setFollowUpThreadIds(new Set());
        }

        // Bundle rules + held threads (only for inbox)
        if (isInbox) {
          promises.push(
            getBundleRules(activeAccountId).then(async (rules) => {
              if (cancelled) return;
              const bundled = rules.filter((r) => r.is_bundled);
              setBundleRules(bundled);
              // Batch-fetch all summaries in 2 queries instead of 2N
              if (bundled.length > 0) {
                const summaries = await getBundleSummaries(activeAccountId, bundled.map((r) => r.category), readFilter).catch(() => new Map());
                if (!cancelled) setBundleSummaries(summaries);
              } else {
                if (!cancelled) setBundleSummaries(new Map());
              }
            }).catch(() => {
              if (!cancelled) setBundleRules([]);
            }),
          );
          promises.push(
            getHeldThreadIds(activeAccountId).then((result) => {
              if (!cancelled) setHeldThreadIds(result);
            }).catch(() => {
              if (!cancelled) setHeldThreadIds(new Set());
            }),
          );
        } else {
          setBundleRules([]);
          setHeldThreadIds(new Set());
          setBundleSummaries(new Map());
        }

        await Promise.all(promises);
      } catch (err) {
        console.error("Failed to load thread metadata:", err);
      }
    };

    loadMetadata();
    return () => { cancelled = true; };
  }, [threadIdKey, activeLabel, activeCategory, activeAccountId, readFilter]);

  // Auto-scroll selected thread into view (triggered by keyboard navigation)
  useEffect(() => {
    if (!selectedThreadId || !scrollContainerRef.current) return;
    const el = scrollContainerRef.current.querySelector(`[data-thread-id="${CSS.escape(selectedThreadId)}"]`);
    if (el) {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [selectedThreadId]);

  // Listen for sync completion to reload (debounced to avoid waterfall from multiple emitters)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const handler = (event: Event) => {
      const eventAccountId = event instanceof CustomEvent ? event.detail?.accountId : undefined;
      if (eventAccountId && eventAccountId !== activeAccountId) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void loadThreads({ background: true }), 500);
    };
    const handleManualRefresh = (event: Event) => {
      const accountIds = (event as CustomEvent<string[]>).detail;
      if (!activeAccountId || !accountIds.includes(activeAccountId) || !openedUnreadIds.size) return;
      openedUnreadIds.clear();
      if (timer) clearTimeout(timer);
      void loadThreads({ background: true, forceUpdate: true });
    };
    window.addEventListener("suitemail-sync-done", handler);
    window.addEventListener("suitemail-sync-progress", handler);
    window.addEventListener("suitemail-thread-changed", handler);
    window.addEventListener(MANUAL_MAIL_REFRESH_EVENT, handleManualRefresh);
    return () => {
      window.removeEventListener("suitemail-sync-done", handler);
      window.removeEventListener("suitemail-sync-progress", handler);
      window.removeEventListener("suitemail-thread-changed", handler);
      window.removeEventListener(MANUAL_MAIL_REFRESH_EVENT, handleManualRefresh);
      if (timer) clearTimeout(timer);
    };
  }, [loadThreads, activeAccountId, openedUnreadIds]);

  // Infinite scroll: load more when near bottom
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const handleScroll = () => {
      const { scrollTop, scrollHeight, clientHeight } = container;
      if (scrollHeight - scrollTop - clientHeight < 200) {
        loadMore();
      }
    };

    container.addEventListener("scroll", handleScroll, { passive: true });
    return () => container.removeEventListener("scroll", handleScroll);
  }, [loadMore]);

  return (
    <div
      ref={listRef}
      className={`relative flex flex-col bg-bg-secondary/50 glass-panel overflow-hidden flex-1 ${
        readingPanePosition === "right"
          ? "w-full md:w-[var(--email-list-width,320px)] min-w-0 md:min-w-[240px] shrink-0"
          : "w-full"
      }`}
      style={
        readingPanePosition === "right" && width
          ? ({ "--email-list-width": `${width}px` } as React.CSSProperties)
          : undefined
      }
    >
      {/* Search + Mobile Menu Trigger */}
      <div className="px-2.5 py-1 sm:px-3 sm:py-2 border-b border-border-secondary flex items-center gap-2 bg-bg-secondary/30">
        <button
          onClick={() => useUIStore.getState().toggleMobileSidebar()}
          data-testid="mobile-menu-button"
          aria-label="Open menu"
          title="Open menu"
          className="md:hidden min-w-[44px] min-h-[44px] p-2.5 rounded-xl text-text-secondary hover:text-text-primary hover:bg-bg-hover active:scale-95 active:bg-bg-hover/80 transition-all shrink-0 flex items-center justify-center touch-manipulation cursor-pointer"
        >
          <Menu size={20} />
        </button>
        <div className="flex-1 min-w-0">
          <SearchBar />
        </div>
      </div>

      {/* Header */}
      <div className={`px-3 py-1.5 sm:px-4 sm:py-2.5 border-b border-border-primary/80 bg-bg-secondary/40 backdrop-blur-xs items-center justify-between gap-3 ${searchQuery.trim().length > 0 ? "hidden sm:flex" : "flex"}`}>
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-text-primary capitalize flex items-center gap-1.5">
            {isSmartFolder && <FolderSearch size={14} className="text-accent shrink-0" />}
            {isSmartFolder
              ? activeSmartFolder?.name ?? "Smart Folder"
              : gmailNavSpec(activeLabel)?.label
                ?? (activeLabel === "inbox" && inboxViewMode === "split" && activeCategory !== "All"
                  ? `Inbox — ${activeCategory}`
                  : activeLabel === "focused"
                    ? "Focused"
                    : activeLabel === "other"
                      ? "Other"
                      : LABEL_MAP[activeLabel] !== undefined
                        ? activeLabel
                        : userLabels.find((l) => l.id === activeLabel)?.name
                          ?? serverFolders.find((f) => f.id === activeLabel)?.name
                          ?? activeLabel)}
          </h2>
          <span className="text-xs text-text-tertiary flex items-center gap-1.5 mt-0.5">
            {searchQuery.trim().length > 0 ? (
              <>
                <span className="inline-block w-1.5 h-1.5 rounded-full bg-accent animate-pulse" />
                <span className="font-medium text-text-secondary">
                  {searchPending ? "Searching…" : `${filteredThreads.length} ${filteredThreads.length === 1 ? "matching conversation" : "matching conversations"}`}
                </span>
              </>
            ) : (
              `${filteredThreads.length}${hasMore && filteredThreads.length % PAGE_SIZE === 0 ? "+" : ""} conversation${filteredThreads.length === 1 && !(hasMore && filteredThreads.length % PAGE_SIZE === 0) ? "" : "s"}`
            )}
          </span>
          <SyncStatusBanner hidden={Boolean(showInitialSync)} />
        </div>
        <select
          value={readFilter}
          onChange={(e) => setReadFilter(e.target.value as "all" | "read" | "unread")}
          className="text-xs bg-bg-primary text-text-secondary px-2.5 py-1 rounded-md border border-border-primary/80 shadow-2xs hover:border-accent/40 focus:ring-1 focus:ring-accent/50 outline-none transition-all cursor-pointer"
        >
          <option value="all">All</option>
          <option value="unread">Unread</option>
          <option value="read">Read</option>
        </select>
      </div>

      {/* Category tabs (inbox + split mode only) */}
      {activeLabel === "inbox" && inboxViewMode === "split" && (
        <CategoryTabs
          activeCategory={activeCategory}
          onCategoryChange={setActiveCategory}
          unreadCounts={Object.fromEntries(categoryUnreadCounts)}
        />
      )}

      {/* Trash policy banner and empty action */}
      {activeLabel === "trash" && (
        <div className="px-3.5 sm:px-4 py-2 sm:py-2.5 border-b border-border-primary flex flex-row items-center justify-between gap-2 sm:gap-3 text-xs text-text-secondary animate-in fade-in duration-200">
          <p className="leading-snug min-w-0">
            Messages in Trash for more than 30 days are automatically deleted.
          </p>
          {canPermanentlyDelete && filteredThreads.length > 0 && (
            <button
              data-compact-toggle
              onClick={() => setShowEmptyTrashConfirm(true)}
              className="shrink-0 whitespace-nowrap font-medium text-text-primary px-2.5 py-1 rounded-full border border-border-primary hover:bg-bg-hover active:scale-95 transition-all text-xs touch-manipulation flex items-center justify-center cursor-pointer"
            >
              Empty Trash now
            </button>
          )}
        </div>
      )}

      {/* Search query chip / filter summary bar */}
      {searchQuery.trim().length > 0 && (
        <div className="px-3.5 py-1.5 bg-accent/[0.08] dark:bg-accent/[0.12] border-b border-accent/20 flex items-center justify-between gap-2 text-xs animate-in fade-in duration-150">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-text-tertiary shrink-0 text-xs font-medium hidden sm:inline">Search:</span>
            <span className="inline-flex items-center gap-1 font-semibold text-accent bg-accent/15 px-2.5 py-1 sm:py-0.5 rounded-full truncate max-w-[160px] sm:max-w-[200px] text-xs shadow-2xs">
              &ldquo;{searchQuery.trim()}&rdquo;
            </span>
          </div>
          <button
            type="button"
            onClick={clearSearch}
            className="min-h-[36px] sm:min-h-0 px-2.5 py-1 sm:py-0.5 flex items-center gap-1.5 text-xs font-medium text-text-secondary hover:text-text-primary active:scale-95 rounded-lg hover:bg-bg-hover active:bg-bg-hover/80 transition-all shrink-0 touch-manipulation border border-border-secondary/40 sm:border-transparent cursor-pointer"
            title="Clear search"
            aria-label="Clear search"
          >
            <X size={14} className="sm:w-3 sm:h-3" />
            <span>Clear</span>
          </button>
        </div>
      )}

      {/* Thread list */}
      <MailListScrollArea
        scrollRef={scrollContainerRef}
        data-email-scroll
        className={multiSelectCount > 0 ? "pb-20" : undefined}
      >
        {showInitialSyncReport ? (
          <InitialSyncProgress email={account.email} progress={syncProgress} paused={syncProgress?.paused} />
        ) : null}
        <IOSDrafts drafts={deviceDrafts} />
        {isLoading && threads.length === 0 && deviceDrafts.length === 0 ? (
          showInitialSyncReport ? null : <EmailListSkeleton />
        ) : visibleThreads.length === 0 && visibleBundleRules.length === 0 ? (
          deviceDrafts.length === 0 && !showInitialSyncReport && <EmptyStateForContext
            searchQuery={searchQuery}
            activeAccountId={activeAccountId}
            activeLabel={activeLabel}
            readFilter={readFilter}
            onClearSearch={clearSearch}
            onRefresh={checkForNewMail}
            refreshDisabled={isAccountSyncing || isCheckingForMail}
            readingPaneVisible={readingPanePosition !== "hidden"}
          />
        ) : (
          <>
            {/* Bundle rows for "All" inbox view (hidden during active search) */}
            {visibleBundleRules.map((rule) => {
              const summary = bundleSummaries.get(rule.category);
              if (!summary || summary.count === 0) return null;
              const isExpanded = expandedBundles.has(rule.category);
              const bundledThreads = isExpanded
                ? filteredThreads.filter((t) => categoryMap.get(t.id) === rule.category && !heldThreadIds.has(t.id))
                : [];
              return (
                <div key={`bundle-${rule.category}`}>
                  <button
                    onClick={() => {
                      setExpandedBundles((prev) => {
                        const next = new Set(prev);
                        if (next.has(rule.category)) next.delete(rule.category);
                        else next.add(rule.category);
                        return next;
                      });
                    }}
                    className="w-full text-left px-4 py-3 border-b border-border-secondary hover:bg-bg-hover transition-colors flex items-center gap-3"
                  >
                    <div className="w-9 h-9 rounded-full bg-accent/15 flex items-center justify-center shrink-0">
                      <Package size={16} className="text-accent" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-semibold text-text-primary">
                          {rule.category}
                        </span>
                        <span className="text-xs bg-accent/15 text-accent px-1.5 rounded-full">
                          {summary.count}
                        </span>
                      </div>
                      <span className="text-xs text-text-tertiary truncate block mt-0.5">
                        {summary.latestSender && `${summary.latestSender}: `}{summary.latestSubject ?? ""}
                      </span>
                    </div>
                    <ChevronRight
                      size={14}
                      className={`text-text-tertiary transition-transform shrink-0 ${isExpanded ? "rotate-90" : ""}`}
                    />
                  </button>
                  {isExpanded && bundledThreads.map((thread) => (
                    <div key={thread.id} className="pl-4">
                      <ThreadCard
                        thread={thread}
                        summarize={isInboxView && inboxSummaryMode}
                        isSelected={thread.id === selectedThreadId}
                        onClick={handleThreadClick}
                        onContextMenu={handleThreadContextMenu}
                        category={rule.category}
                        hasFollowUp={followUpThreadIds.has(thread.id)}
                      />
                    </div>
                  ))}
                </div>
              );
            })}
            {visibleThreads.map((thread, idx) => {
              const prevThread = idx > 0 ? visibleThreads[idx - 1] : undefined;
              const isFirstPinned = idx === 0 && thread.isPinned;
              const showDivider = prevThread?.isPinned && !thread.isPinned;
              return (
                <div
                  key={thread.id}
                  data-thread-id={thread.id}
                  className={`transition-all duration-200 ease-out ${thread.isPinned ? "bg-accent/[0.02]" : ""} ${idx < 15 ? "stagger-in" : ""}`}
                  style={idx < 15 ? { animationDelay: `${idx * 30}ms` } : undefined}
                >
                  {isFirstPinned && (
                    <div className="sticky top-0 z-10 flex items-center justify-between px-3.5 sm:px-4 py-2 text-[11px] font-bold text-accent uppercase tracking-wider bg-accent/10 dark:bg-accent/15 backdrop-blur-md border-b border-accent/20 select-none shadow-2xs">
                      <div className="flex items-center gap-1.5">
                        <div className="w-5 h-5 rounded-full bg-accent/20 flex items-center justify-center shrink-0">
                          <Pin size={11} className="fill-current -rotate-45 text-accent pin-animate" />
                        </div>
                        <span>Pinned</span>
                      </div>
                      <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-accent/20 dark:bg-accent/30 text-accent border border-accent/25 shadow-2xs">
                        {pinnedCount}
                      </span>
                    </div>
                  )}
                  {showDivider && (
                    <div className="sticky top-0 z-10 flex items-center justify-between px-3.5 sm:px-4 py-2 text-[11px] font-bold text-text-tertiary uppercase tracking-wider bg-bg-secondary/95 dark:bg-bg-secondary/90 backdrop-blur-md border-y border-border-secondary/80 select-none shadow-2xs">
                      <div className="flex items-center gap-2">
                        <div className="w-1.5 h-1.5 rounded-full bg-text-tertiary/60" />
                        <span>Other emails</span>
                      </div>
                      <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-bg-primary text-text-tertiary border border-border-secondary/60 shadow-2xs">
                        {unpinnedCount}
                      </span>
                    </div>
                  )}
                  <ThreadCard
                    thread={thread}
                    summarize={isInboxView && inboxSummaryMode}
                    isSelected={thread.id === selectedThreadId}
                    onClick={handleThreadClick}
                    onContextMenu={handleThreadContextMenu}
                    category={categoryMap.get(thread.id)}
                    showCategoryBadge={activeLabel === "inbox" && activeCategory === "All"}
                    hasFollowUp={followUpThreadIds.has(thread.id)}
                  />
                </div>
              );
            })}
            {loadingMore && (
              <div className="px-4 py-3 text-center text-xs text-text-tertiary">
                Loading more...
              </div>
            )}
            {!hasMore && threads.length > PAGE_SIZE && (
              <div className="px-4 py-3 text-center text-xs text-text-tertiary">
                All conversations loaded
              </div>
            )}
          </>
        )}
      </MailListScrollArea>

      {/* Floating Multi-select batch action bar */}
      {createPortal(
      <CSSTransition
        nodeRef={multiSelectBarRef}
        in={multiSelectCount > 0}
        timeout={200}
        classNames="batch-bar"
        unmountOnExit
      >
        <div
          ref={multiSelectBarRef}
          data-bulk-anchor
          className="fixed z-[80] bottom-[calc(max(5.25rem,4.25rem+var(--safe-area-inset-bottom,env(safe-area-inset-bottom,0px))))] md:bottom-5 left-[max(0.75rem,var(--safe-area-inset-left,env(safe-area-inset-left,0px)))] right-[max(0.75rem,var(--safe-area-inset-right,env(safe-area-inset-right,0px)))] flex justify-center pointer-events-none"
        >
          <div className="pointer-events-auto max-w-full">
          <BatchActionBar
            selectedCount={multiSelectCount}
            totalCount={visibleThreads.length}
            allRead={allRead}
            allStarred={allStarred}
            isSpamView={activeLabel === "spam"}
            onArchive={handleBulkArchive}
            onDelete={canBulkDelete ? handleBulkDelete : undefined}
            onMarkRead={handleBulkMarkRead}
            onStar={handleBulkStar}
            onMoveToFolder={() => setIsMoveFolderOpen(true)}
            onSpam={handleBulkSpam}
            onClear={clearMultiSelect}
            onSelectAll={selectAll}
          />
          </div>
        </div>
      </CSSTransition>,
      document.body,
      )}

      {/* Move to folder modal */}
      {isMoveFolderOpen && (
        <MoveToFolderDialog
          isOpen={isMoveFolderOpen}
          threadIds={[...selectedThreadIds]}
          onClose={() => {
            setIsMoveFolderOpen(false);
            clearMultiSelect();
          }}
        />
      )}

      <ConfirmDialog
        isOpen={canPermanentlyDelete && showEmptyTrashConfirm}
        onClose={() => setShowEmptyTrashConfirm(false)}
        onConfirm={handleEmptyTrash}
        title="Empty Trash"
        message={`Are you sure you want to permanently delete all ${threads.length} conversation${threads.length !== 1 ? "s" : ""} in Trash? This action cannot be undone.`}
        confirmLabel={isEmptyingTrash ? "Emptying..." : "Empty Trash"}
        variant="danger"
        loading={isEmptyingTrash}
      />
    </div>
  );
}

function EmptyStateForContext({
  searchQuery,
  activeAccountId,
  activeLabel,
  readFilter,
  onClearSearch,
  onRefresh,
  refreshDisabled,
  readingPaneVisible,
}: {
  searchQuery: string | null;
  activeAccountId: string | null;
  activeLabel: string;
  readFilter: string;
  onClearSearch?: () => void;
  onRefresh?: () => void;
  refreshDisabled: boolean;
  readingPaneVisible: boolean;
}) {
  const syncError = useUIStore((s) => (activeAccountId ? s.accountSyncError[activeAccountId] : undefined));
  if (searchQuery && searchQuery.trim().length > 0 && readingPaneVisible) {
    return (
      <div className="flex h-full items-center justify-center px-6 text-center text-sm text-text-secondary">
        No emails matching &ldquo;{searchQuery.trim()}&rdquo;
      </div>
    );
  }
  if (searchQuery && searchQuery.trim().length > 0) {
    const query = searchQuery.trim();
    return (
      <div className="flex flex-col items-center justify-center h-full text-text-tertiary px-6 py-12 text-center animate-in fade-in duration-200">
        <div className="relative mb-4">
          <NoSearchResultsIllustration size={130} className="opacity-85 drop-shadow-sm" />
          <div className="absolute -bottom-1 -right-1 w-8 h-8 rounded-full bg-accent/15 border-2 border-bg-primary flex items-center justify-center text-accent shadow-xs">
            <Search size={15} />
          </div>
        </div>
        <h3 className="text-base sm:text-lg font-semibold text-text-primary max-w-[320px] leading-snug">
          No emails matching &ldquo;{query}&rdquo;
        </h3>
        <p className="text-xs sm:text-sm mt-1.5 max-w-[280px] text-text-tertiary leading-relaxed">
          No conversations found. Check for typos or try searching with fewer keywords.
        </p>
        {onClearSearch && (
          <button
            type="button"
            onClick={onClearSearch}
            aria-label="Reset search"
            className="mt-5 min-h-[44px] px-5 py-2.5 text-xs sm:text-sm font-semibold text-white bg-accent hover:bg-accent-hover active:scale-95 rounded-xl shadow-xs transition-all flex items-center justify-center gap-2 touch-manipulation cursor-pointer"
          >
            <RotateCcw size={15} />
            <span>Reset search</span>
          </button>
        )}
      </div>
    );
  }
  if (readFilter !== "all") {
    return <EmptyState icon={Filter} title={`No ${readFilter} emails`} subtitle="Try changing the filter" />;
  }
  if (!activeAccountId) {
    return <EmptyState illustration={NoAccountIllustration} title="No account connected" subtitle="Add a mail account" />;
  }

  const refreshAction = onRefresh ? (
    <button
      type="button"
      onClick={onRefresh}
      disabled={refreshDisabled}
      className="inline-flex items-center justify-center gap-2 min-h-[44px] px-5 py-2.5 text-xs sm:text-sm font-medium text-text-primary bg-bg-secondary hover:bg-bg-hover active:bg-bg-tertiary active:scale-95 border border-border-primary/80 rounded-full shadow-xs transition-all touch-manipulation group disabled:opacity-50 cursor-pointer"
    >
      <RefreshCw
        size={14}
        className="text-accent transition-transform group-hover:rotate-180"
      />
      <span>Check for new mail</span>
    </button>
  ) : undefined;

  switch (activeLabel) {
    case "inbox":
    case "focused":
    case "other":
      return (
        <div className="flex h-full flex-col items-center justify-center gap-3 px-5 py-8 text-center">
          {syncError ? (
            <p role="alert" className="max-w-sm text-sm text-danger">
              {syncError}
            </p>
          ) : null}
          {refreshAction}
        </div>
      );
    case "starred":
      return (
        <EmptyState
          illustration={StarredEmptyIllustration}
          badge="Starred & Flagged"
          title="No starred conversations"
          subtitle="Star important emails from your inbox or press 's' to keep them easily accessible here."
        />
      );
    case "snoozed":
      return <EmptyState illustration={SnoozedEmptyIllustration} title="No snoozed emails" subtitle="Emails you snooze will take a break and return when you're ready" />;
    case "sent":
      return <EmptyState illustration={GenericEmptyIllustration} title="No sent messages" />;
    case "drafts":
      return (
        <EmptyState
          illustration={DraftsEmptyIllustration}
          title="No drafts"
          subtitle="Drafts you start composing are automatically saved here so you can pick them up anytime."
          action={
            <button
              onClick={() => useComposerStore.getState().openComposer({ mode: "new" })}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-accent hover:bg-accent-hover rounded-md shadow-xs transition-colors hover-lift press-scale"
            >
              <PenSquare size={13} />
              <span>New draft</span>
            </button>
          }
        />
      );
    case "trash":
      return (
        <EmptyState
          illustration={TrashEmptyIllustration}
          title="Trash is empty"
          subtitle="Items moved to Trash are automatically purged after 30 days"
        />
      );
    case "spam":
      return <EmptyState illustration={GenericEmptyIllustration} title="No spam" subtitle="Looking good!" />;
    case "all":
      return <EmptyState illustration={GenericEmptyIllustration} title="No emails yet" />;
    case "important":
      return <EmptyState illustration={GenericEmptyIllustration} title="No important mail" subtitle="Gmail marks priority conversations as important" />;
    case "purchases":
      return <EmptyState illustration={GenericEmptyIllustration} title="No purchases" subtitle="Order confirmations and delivery updates appear here" />;
    case "social":
      return <EmptyState illustration={GenericEmptyIllustration} title="No social mail" subtitle="Social network notifications appear here" />;
    case "updates":
      return <EmptyState illustration={GenericEmptyIllustration} title="No updates" subtitle="Receipts, bills, and notifications appear here" />;
    case "forums":
      return <EmptyState illustration={GenericEmptyIllustration} title="No forum mail" subtitle="Mailing lists and discussion groups appear here" />;
    case "promotions":
      return <EmptyState illustration={GenericEmptyIllustration} title="No promotions" subtitle="Deals and marketing emails appear here" />;
    default:
      if (activeLabel.startsWith("smart-folder:")) {
        return <EmptyState icon={FolderSearch} title="No matching emails" subtitle="Try adjusting the smart folder query" />;
      }
      return <EmptyState illustration={GenericEmptyIllustration} title="Nothing here" subtitle="No conversations with this label" />;
  }
}
