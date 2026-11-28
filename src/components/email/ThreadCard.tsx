import { useNativePhone } from "@/hooks/useNativePhone";
import { memo, useId, useMemo, useState, useRef, useEffect } from "react";
import { useDraggable } from "@dnd-kit/core";
import type { Thread } from "@/stores/threadStore";
import { useThreadStore } from "@/stores/threadStore";
import { useUIStore } from "@/stores/uiStore";
import { useActiveLabel } from "@/hooks/useRouteNavigation";
import { formatRelativeDate } from "@/utils/date";
import { Paperclip, Star, Check, Pin, BellRing, VolumeX, Archive, Trash2, FileEdit, Clock } from "lucide-react";
import type { DragData } from "@/components/dnd/DndProvider";

const CATEGORY_COLORS: Record<string, string> = {
  Updates: "bg-yellow-500/15 text-yellow-600 dark:text-yellow-400",
  Promotions: "bg-green-500/15 text-green-600 dark:text-green-400",
  Social: "bg-purple-500/15 text-purple-600 dark:text-purple-400",
  Newsletters: "bg-orange-500/15 text-orange-600 dark:text-orange-400",
};

const SWIPE_TRANSITION_MS = 200;
const SWIPE_DEADZONE_PX = 24;
const VERTICAL_SCROLL_CANCEL_PX = 12;
const HORIZONTAL_SWIPE_RATIO = 1.5;

interface ThreadCardProps {
  thread: Thread;
  summarize?: boolean;
  isSelected: boolean;
  onClick: (thread: Thread) => void;
  onContextMenu?: (e: React.MouseEvent, threadId: string) => void;
  category?: string;
  showCategoryBadge?: boolean;
  hasFollowUp?: boolean;
}

function highlightMatch(text: string | null | undefined, query?: string | null) {
  if (!text) return text ?? "";
  if (!query || typeof query !== "string") return text;
  const trimmed = query.trim();
  if (trimmed.length < 2) return text;
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = text.split(new RegExp(`(${escaped})`, "gi"));
  if (parts.length <= 1) return text;
  return parts.map((part, i) =>
    part.toLowerCase() === trimmed.toLowerCase() ? (
      <mark
        key={i}
        className="bg-accent/20 text-accent font-semibold px-0.5 rounded-xs dark:bg-accent/30 dark:text-accent-hover"
      >
        {part}
      </mark>
    ) : (
      part
    ),
  );
}

export const ThreadCard = memo(function ThreadCard({ thread, summarize, isSelected, onClick, onContextMenu, category, showCategoryBadge, hasFollowUp }: ThreadCardProps) {
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const consumedLongPress = useRef(false);
  const [touchOffset, setTouchOffset] = useState(0);
  const [swipeCompletion, setSwipeCompletion] = useState<"exit" | "star" | null>(null);
  const consumedSwipe = useRef(false);
  useEffect(() => () => {if(longPressTimer.current) clearTimeout(longPressTimer.current);}, []);
  const androidMobile = useNativePhone();
  const isMultiSelected = useThreadStore((s) => s.selectedThreadIds.has(thread.id));
  const hasMultiSelect = useThreadStore((s) => s.selectedThreadIds.size > 0);
  const toggleThreadSelection = useThreadStore((s) => s.toggleThreadSelection);
  const selectThreadRange = useThreadStore((s) => s.selectThreadRange);
  const activeLabel = useActiveLabel();
  const emailDensity = useUIStore((s) => s.emailDensity);
  const searchQuery = useThreadStore((s) => s.searchQuery);
  const isSpam = thread.labelIds.includes("SPAM");
  const isDraft = thread.labelIds.includes("DRAFT");
  const previewId = useId();
  const previewRef = useRef<HTMLSpanElement>(null);
  const canSummarize = summarize && emailDensity !== "compact" && !isSpam && !isDraft && !searchQuery?.trim();
  const { accountId, id, subject, lastMessageAt, messageCount } = thread;
  const summaryKey = JSON.stringify([accountId, id, lastMessageAt, messageCount]);
  const [previewSummary, setPreviewSummary] = useState<{ key: string; text: string }>();
  const summary = canSummarize && previewSummary?.key === summaryKey ? previewSummary.text : null;

  useEffect(() => {
    const preview = previewRef.current;
    if (!canSummarize || summary || !preview || typeof IntersectionObserver === "undefined") return;

    let request: AbortController | undefined;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) {
        request?.abort();
        request = undefined;
        return;
      }
      if (request) return;
      request = new AbortController();
      const { signal } = request;
      void import("@/services/ai/aiService")
        .then(({ summarizeInboxThread }) => signal.aborted ? null : summarizeInboxThread({ accountId, id, subject, lastMessageAt, messageCount }, signal))
        .then((text) => {
          if (text && !signal.aborted) setPreviewSummary({ key: summaryKey, text });
        })
        .catch(() => { /* Keep the message preview if generation fails. */ });
    });
    observer.observe(preview);
    return () => {
      observer.disconnect();
      request?.abort();
    };
  }, [canSummarize, summary, summaryKey, accountId, id, subject, lastMessageAt, messageCount]);

  // Read selectedThreadIds lazily for drag — avoids subscribing all cards to the Set reference
  const dragData: DragData = useMemo(() => ({
    threadIds: hasMultiSelect && isMultiSelected
      ? [...useThreadStore.getState().selectedThreadIds]
      : [thread.id],
    sourceLabel: activeLabel,
  }), [hasMultiSelect, isMultiSelected, thread.id, activeLabel]);

  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `thread-${thread.id}`,
    disabled: androidMobile,
    data: dragData,
  });

  const handleClick = (e: React.MouseEvent) => {
    if (consumedLongPress.current) {consumedLongPress.current=false;e.preventDefault();return;}
    if (swipeCompletion || (consumedSwipe.current && e.detail !== 0)) {
      consumedSwipe.current = false;
      e.preventDefault();
      return;
    }
    if (e.shiftKey) {
      e.preventDefault();
      selectThreadRange(thread.id);
    } else if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      toggleThreadSelection(thread.id);
    } else if (hasMultiSelect) {
      toggleThreadSelection(thread.id);
    } else {
      onClick(thread);
    }
  };

  const handleContextMenu = onContextMenu
    ? (e: React.MouseEvent) => onContextMenu(e, thread.id)
    : undefined;

  const handleStarClick = async (e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    try {
      const { starThread } = await import("@/services/emailActions");
      await starThread(thread.accountId, thread.id, [], !thread.isStarred);
    } catch (err) {
      console.error("Failed to toggle star:", err);
    }
  };

  const handleStarTouchStart = (e: React.TouchEvent) => {
    e.stopPropagation();
  };

  const handleStarTouchEnd = (e: React.TouchEvent) => {
    e.stopPropagation();
  };

  const handleStarKeyDown = async (e: React.KeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") {
      e.stopPropagation();
      e.preventDefault();
      try {
        const { starThread } = await import("@/services/emailActions");
        await starThread(thread.accountId, thread.id, [], !thread.isStarred);
      } catch (err) {
        console.error("Failed to toggle star:", err);
      }
    }
  };

  const handlePinClick = async (e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    const newPinned = !thread.isPinned;
    useThreadStore.getState().updateThread?.(thread.id, { isPinned: newPinned });
    try {
      const { pinThread, unpinThread } = await import("@/services/db/threads");
      const { useToastStore } = await import("@/stores/toastStore");
      if (newPinned) {
        await pinThread(thread.accountId, thread.id);
        useToastStore.getState().showToast?.({
          message: "Thread pinned to top",
          icon: <Pin size={14} className="text-accent fill-current -rotate-45 pin-animate" />,
        });
      } else {
        await unpinThread(thread.accountId, thread.id);
        useToastStore.getState().showToast?.({
          message: "Thread unpinned",
          icon: <Pin size={14} className="text-text-tertiary" />,
        });
      }
    } catch (err) {
      console.error("Failed to toggle pin:", err);
      useThreadStore.getState().updateThread?.(thread.id, { isPinned: !newPinned });
    }
  };

  const handlePinTouchStart = (e: React.TouchEvent) => {
    e.stopPropagation();
  };

  const handlePinTouchEnd = (e: React.TouchEvent) => {
    e.stopPropagation();
  };

  const handlePinKeyDown = async (e: React.KeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") {
      e.stopPropagation();
      e.preventDefault();
      const newPinned = !thread.isPinned;
      useThreadStore.getState().updateThread?.(thread.id, { isPinned: newPinned });
      try {
        const { pinThread, unpinThread } = await import("@/services/db/threads");
        const { useToastStore } = await import("@/stores/toastStore");
        if (newPinned) {
          await pinThread(thread.accountId, thread.id);
          useToastStore.getState().showToast?.({
            message: "Thread pinned to top",
            icon: <Pin size={14} className="text-accent fill-current -rotate-45 pin-animate" />,
          });
        } else {
          await unpinThread(thread.accountId, thread.id);
          useToastStore.getState().showToast?.({
            message: "Thread unpinned",
            icon: <Pin size={14} className="text-text-tertiary" />,
          });
        }
      } catch (err) {
        console.error("Failed to toggle pin:", err);
        useThreadStore.getState().updateThread?.(thread.id, { isPinned: !newPinned });
      }
    }
  };

  const initial = (
    thread.fromName?.[0] ??
    thread.fromAddress?.[0] ??
    "?"
  ).toUpperCase();

  const isExiting = swipeCompletion === "exit";
  const swipeThreshold = androidMobile ? 104 : 75;
  const swipeReady = Math.abs(touchOffset) > swipeThreshold;
  const touchOffsetRef = useRef(0);
  const touchStartYRef = useRef<number | null>(null);
  const touchStartXRef = useRef<number | null>(null);
  const swipeAxisRef = useRef<"horizontal" | null>(null);
  const pendingSwipe = useRef<{ run: () => Promise<void>; timeout: ReturnType<typeof setTimeout> } | null>(null);

  useEffect(() => () => {
    if (pendingSwipe.current) {
      clearTimeout(pendingSwipe.current.timeout);
      pendingSwipe.current = null;
    }
  }, []);

  const resetSwipe = () => {
    touchOffsetRef.current = 0;
    setTouchOffset(0);
    setSwipeCompletion(null);
  };

  const finishSwipe = () => {
    const pending = pendingSwipe.current;
    if (!pending) return;
    pendingSwipe.current = null;
    clearTimeout(pending.timeout);
    void pending.run();
  };

  const handleTouchStart = (e: React.TouchEvent) => {
    if (swipeCompletion || pendingSwipe.current) return;
    consumedSwipe.current = false;
    consumedLongPress.current = false;
    if (androidMobile && (e.target as HTMLElement).closest('[role="checkbox"], [role="button"]')) return;
    if (androidMobile && !(e.target as HTMLElement).closest('[role="checkbox"], [role="button"]')) {
      longPressTimer.current = setTimeout(()=>{consumedLongPress.current=true;toggleThreadSelection(thread.id);setTouchOffset(0);},500);
    }
    if (androidMobile && (isDraft || activeLabel === "trash" || hasMultiSelect)) {
      if (longPressTimer.current) clearTimeout(longPressTimer.current);
      return;
    }
    touchStartYRef.current = e.touches[0]?.clientY ?? null;
    touchStartXRef.current = e.touches[0]?.clientX ?? null;
    swipeAxisRef.current = null;
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (touchStartXRef.current === null) return;
    if (e.touches.length > 1) {
      if (longPressTimer.current) clearTimeout(longPressTimer.current);
      touchStartXRef.current = null;
      touchStartYRef.current = null;
      swipeAxisRef.current = null;
      resetSwipe();
      return;
    }
    const currentX = e.touches[0]?.clientX ?? 0;
    const currentY = e.touches[0]?.clientY ?? 0;
    const diff = currentX - touchStartXRef.current;
    const absX = Math.abs(diff);
    const absY = touchStartYRef.current !== null ? Math.abs(currentY - touchStartYRef.current) : 0;
    if (longPressTimer.current && (absX > 10 || absY > 10)) clearTimeout(longPressTimer.current);

    if (swipeAxisRef.current === null) {
      if (absY > VERTICAL_SCROLL_CANCEL_PX && absX <= absY * HORIZONTAL_SWIPE_RATIO) {
        if (longPressTimer.current) clearTimeout(longPressTimer.current);
        touchStartXRef.current = null;
        touchStartYRef.current = null;
        resetSwipe();
        return;
      }
      if (absX < SWIPE_DEADZONE_PX || absX <= absY * HORIZONTAL_SWIPE_RATIO) {
        return;
      }
      swipeAxisRef.current = "horizontal";
    }

    const offset = Math.max(-120, Math.min(120, diff));
    touchOffsetRef.current = offset;
    setTouchOffset(offset);
  };

  const performSwipeAction = async (direction: "exit" | "star") => {
    if (direction === "exit") {
      if (isDraft || activeLabel === "drafts") {
        try {
          const { deleteThread } = await import("@/services/db/threads");
          await deleteThread(thread.accountId, thread.id);
          useThreadStore.getState().removeThreads?.([thread.id]);
          const { useToastStore } = await import("@/stores/toastStore");
          useToastStore.getState().showToast({
            message: "Draft discarded",
            icon: <Trash2 size={15} className="text-red-500 shrink-0" aria-hidden="true" />,
          });
          window.dispatchEvent(new CustomEvent("suitemail-sync-done"));
          window.dispatchEvent(new CustomEvent("draft-count-changed"));
        } catch (err) {
          console.error("Failed to discard draft on swipe:", err);
          resetSwipe();
        }
      } else if (activeLabel === "trash") {
        try {
          const { permanentDeleteThread } = await import("@/services/emailActions");
          await permanentDeleteThread(thread.accountId, thread.id, []);
        } catch (err) {
          console.error("Failed to delete permanently on swipe:", err);
          resetSwipe();
        }
      } else {
        try {
          const { archiveThread } = await import("@/services/emailActions");
          await archiveThread(thread.accountId, thread.id, []);
        } catch (err) {
          console.error("Failed to archive on swipe:", err);
          resetSwipe();
        }
      }
    } else {
      resetSwipe();
      try {
        const { starThread } = await import("@/services/emailActions");
        await starThread(thread.accountId, thread.id, [], !thread.isStarred);
      } catch (err) {
        console.error("Failed to star on swipe:", err);
      }
    }
  };

  const handleTouchEnd = () => {
    if (longPressTimer.current) clearTimeout(longPressTimer.current);
    if (touchStartXRef.current === null) return;
    touchStartXRef.current = null;
    touchStartYRef.current = null;
    swipeAxisRef.current = null;

    const finalOffset = touchOffsetRef.current;
    if (consumedLongPress.current || Math.abs(finalOffset) <= swipeThreshold) {
      resetSwipe();
      return;
    }

    const direction = finalOffset < 0 ? "exit" : "star";
    consumedSwipe.current = true;
    setSwipeCompletion(direction);
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
      void performSwipeAction(direction);
      return;
    }

    pendingSwipe.current = {
      run: () => performSwipeAction(direction),
      // The transition can be skipped if the browser never paints the drag offset.
      timeout: setTimeout(finishSwipe, SWIPE_TRANSITION_MS + 50),
    };
  };

  const handleTouchCancel = () => {
    if (longPressTimer.current) clearTimeout(longPressTimer.current);
    if (touchStartXRef.current === null) return;
    touchStartXRef.current = null;
    touchStartYRef.current = null;
    swipeAxisRef.current = null;
    resetSwipe();
  };

  return (
    <div
      className={`relative overflow-hidden touch-pan-y touch-pinch-zoom border-b border-border-secondary transition-all duration-200 ease-out ${
        isExiting ? "max-h-0 opacity-0 pointer-events-none" : "max-h-48 opacity-100"
      }`}
    >
      {touchOffset !== 0 && (
        <div
          className={`absolute inset-0 flex items-center px-4 transition-all duration-150 ${
            touchOffset > 0
              ? `justify-start ${
                  swipeReady
                    ? "bg-amber-500 text-white shadow-inner font-semibold"
                    : "bg-amber-500/20 text-amber-500 font-medium"
                }`
              : (isDraft || activeLabel === "drafts" || activeLabel === "trash")
                ? `justify-end ${
                    swipeReady
                      ? "bg-red-600 text-white shadow-inner font-semibold"
                      : "bg-red-500/25 text-red-600 dark:text-red-400 font-medium"
                  }`
                : `justify-end ${
                    swipeReady
                      ? "bg-emerald-600 text-white dark:bg-emerald-500 shadow-inner font-semibold"
                      : "bg-emerald-500/20 text-emerald-500 font-medium"
                  }`
          }`}
        >
          {touchOffset > 0 ? (
            <div className="flex items-center gap-2 text-xs">
              <Star
                size={16}
                className={`transition-transform duration-150 ${
                  swipeReady ? "scale-125" : "scale-100"
                } ${thread.isStarred ? "" : "fill-current"}`}
              />
              <span>{thread.isStarred ? "Unstar" : "Star"}</span>
            </div>
          ) : (isDraft || activeLabel === "drafts") ? (
            <div className="flex items-center gap-2 text-xs font-semibold">
              <Trash2
                size={16}
                className={`transition-transform duration-150 ${
                  swipeReady ? "scale-125" : "scale-100"
                }`}
              />
              <span>Discard draft</span>
            </div>
          ) : activeLabel === "trash" ? (
            <div className="flex items-center gap-2 text-xs">
              <Trash2
                size={16}
                className={`transition-transform duration-150 ${
                  swipeReady ? "scale-125" : "scale-100"
                }`}
              />
              <span>Delete permanently</span>
            </div>
          ) : (
            <div className="flex items-center gap-2 text-xs">
              <Archive
                size={16}
                className={`transition-transform duration-150 ${
                  swipeReady ? "scale-125 -translate-y-0.5" : "scale-100"
                }`}
              />
              <span>Archive</span>
            </div>
          )}
        </div>
      )}

      <button
        ref={setNodeRef}
        {...(androidMobile ? {} : attributes)}
        {...(androidMobile ? {} : listeners)}
        onClick={handleClick}
        onContextMenu={handleContextMenu}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchCancel}
        onTransitionEnd={(e) => {
          if (e.target === e.currentTarget && e.propertyName === "transform") finishSwipe();
        }}
        style={{
          transform: isExiting
            ? "translateX(-100%)"
            : swipeCompletion === "star"
              ? "translateX(0)"
              : touchOffset ? `translateX(${touchOffset}px)` : undefined,
          transition: swipeCompletion || touchOffset === 0 ? `transform ${SWIPE_TRANSITION_MS}ms ease-out` : "none",
        }}
        aria-label={`${isDraft ? "Draft: " : thread.isRead ? "" : "Unread email from "}${thread.fromName ?? thread.fromAddress ?? "Unknown"}: ${thread.subject ?? "(No subject)"}`}
        aria-describedby={summary ? previewId : undefined}
        aria-selected={isSelected || isMultiSelected}
        className={`w-full text-left group hover-lift press-scale border-l-2 transition-colors ${
          isMultiSelected || !thread.isRead || thread.isPinned ? "border-l-accent" : "border-l-transparent"
        } ${
          emailDensity === "compact" ? "px-3 py-1.5" : emailDensity === "spacious" ? "px-4 py-4" : "px-3.5 sm:px-4 py-3.5 sm:py-3"
        } ${
          isDragging
            ? "opacity-50"
            : isMultiSelected
              ? "bg-accent/10 dark:bg-accent/15"
              : isSelected
                ? "bg-bg-selected"
                : thread.isPinned
                  ? "bg-accent/[0.03] hover:bg-accent/[0.06] dark:bg-accent/[0.05] dark:hover:bg-accent/[0.08]"
                  : !thread.isRead
                    ? "bg-bg-primary/95 dark:bg-bg-primary/40 bg-gradient-to-r from-accent/[0.06] via-accent/[0.02] to-transparent hover:bg-bg-hover shadow-[inset_0_1px_0_0_rgba(255,255,255,0.05)]"
                    : "bg-transparent hover:bg-bg-hover/70"
        } ${isSpam ? "bg-red-500/8 dark:bg-red-500/10" : ""}`}
      >
      <div className="flex items-start gap-3">
        {/* Avatar / Select Checkbox Handle */}
        <div
          role="checkbox"
          aria-checked={isMultiSelected}
          aria-label={isMultiSelected ? "Deselect conversation" : "Select conversation"}
          title={isMultiSelected ? "Deselect conversation" : "Select conversation"}
          onClick={(e) => {
            e.stopPropagation();
            toggleThreadSelection(thread.id);
          }}
          className="relative shrink-0 cursor-pointer group/avatar"
        >
          <div
            className={`rounded-full flex items-center justify-center font-medium transition-all ${
              emailDensity === "compact" ? "w-7 h-7 text-xs" : emailDensity === "spacious" ? "w-10 h-10 text-sm" : "w-9 h-9 text-sm"
            } ${
              isMultiSelected
                ? "bg-accent text-white shadow-sm ring-2 ring-accent/30 scale-100"
                : isDraft
                  ? "bg-amber-500/15 text-amber-700 dark:text-amber-400 border border-amber-500/25 shadow-2xs"
                  : thread.isRead
                    ? "bg-text-tertiary/20 text-text-tertiary dark:bg-text-tertiary/30 dark:text-text-secondary group-hover/avatar:ring-2 group-hover/avatar:ring-accent/40"
                    : "bg-accent text-white shadow-sm ring-2 ring-accent/20 group-hover/avatar:ring-accent/50"
            }`}
          >
            {isMultiSelected ? (
              <Check size={emailDensity === "compact" ? 14 : 16} className="stroke-[2.5]" />
            ) : (
              <>
                <span className="group-hover/avatar:hidden">
                  {isDraft ? <FileEdit size={emailDensity === "compact" ? 12 : 14} className="stroke-[2.2]" /> : initial}
                </span>
                <span className="hidden group-hover/avatar:flex items-center justify-center text-accent dark:text-white">
                  <Check size={emailDensity === "compact" ? 12 : 14} className="stroke-[2.5]" />
                </span>
              </>
            )}
          </div>
          {!thread.isRead && !isMultiSelected && !androidMobile && (
            <span
              className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-accent ring-2 ring-bg-primary dark:ring-slate-900 shadow-xs"
              aria-hidden="true"
            />
          )}
        </div>

        {/* Content */}
        <div className="flex-1 min-w-0">
          {/* First row: sender + unread dot + date */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0">
              {isDraft ? (
                <span
                  data-testid="draft-badge"
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[0.6875rem] font-bold uppercase tracking-wider bg-amber-500/15 text-amber-700 dark:text-amber-400 border border-amber-500/30 shrink-0 shadow-2xs"
                >
                  <FileEdit size={10} className="stroke-[2.5]" />
                  Draft
                </span>
              ) : !thread.isRead ? (
                <span
                  data-testid="unread-dot"
                  className="w-2.5 h-2.5 rounded-full bg-accent shrink-0 shadow-[0_0_8px_rgba(79,70,229,0.7)] dark:shadow-[0_0_10px_rgba(129,140,248,0.8)] ring-2 ring-accent/30 dark:ring-accent/40"
                  title="Unread"
                  aria-hidden="true"
                />
              ) : null}
              <span
                className={`text-sm leading-snug truncate ${
                  isDraft
                    ? "font-medium text-text-primary"
                    : thread.isRead
                      ? "font-normal text-text-secondary"
                      : "font-bold text-text-primary tracking-tight"
                }`}
              >
                {isDraft && thread.toAddresses ? (
                  <span className="inline-flex items-center gap-1">
                    <span className="text-text-tertiary font-normal">To:</span>
                    <span>{highlightMatch(thread.toAddresses, searchQuery)}</span>
                  </span>
                ) : (
                  highlightMatch(thread.fromName ?? thread.fromAddress ?? "Draft", searchQuery)
                )}
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {thread.isPinned && (
                <span
                  data-testid="thread-pinned-badge"
                  className="inline-flex items-center gap-1 text-[10px] font-semibold text-accent bg-accent/15 dark:bg-accent/25 px-2 py-0.5 rounded-full border border-accent/25 shadow-2xs shrink-0"
                  title="Pinned"
                >
                  <Pin size={10} className="fill-current -rotate-45 pin-animate text-accent" />
                  <span>Pinned</span>
                </span>
              )}
              {(activeLabel === "snoozed" || thread.labelIds.includes("SNOOZED")) && (
                <span
                  className="inline-flex items-center gap-1 text-[10px] font-medium text-accent bg-accent/10 dark:bg-accent/20 px-1.5 py-0.5 rounded-full border border-accent/20 shadow-xs"
                  title="Snoozed"
                >
                  <Clock size={9} />
                  <span>Snoozed</span>
                </span>
              )}
              <span
                className={`text-xs whitespace-nowrap transition-colors ${
                  thread.isRead
                    ? "text-text-tertiary font-normal"
                    : "font-semibold text-accent dark:text-accent-hover"
                }`}
              >
                {formatRelativeDate(thread.lastMessageAt)}
              </span>

              {/* Quick Pin toggle (44x44dp mobile touch target) */}
              <span
                data-thread-pin-toggle role="button"
                tabIndex={0}
                aria-label={thread.isPinned ? "Unpin thread" : "Pin thread"}
                title={thread.isPinned ? "Unpin thread" : "Pin thread"}
                onClick={handlePinClick}
                onKeyDown={handlePinKeyDown}
                onTouchStart={handlePinTouchStart}
                onTouchEnd={handlePinTouchEnd}
                className={`min-w-[44px] min-h-[44px] sm:min-w-[28px] sm:min-h-[28px] -my-2.5 sm:-my-1 rounded-full transition-all duration-150 cursor-pointer flex items-center justify-center touch-manipulation active:scale-75 ${
                  thread.isPinned
                    ? "text-accent bg-accent/15 hover:bg-accent/25 active:bg-accent/30 shadow-2xs"
                    : "opacity-60 sm:opacity-0 sm:group-hover:opacity-60 hover:!opacity-100 focus:opacity-100 text-text-tertiary hover:text-accent hover:bg-bg-tertiary active:bg-accent/15 active:text-accent"
                }`}
              >
                <Pin
                  size={15}
                  className={`transition-transform duration-200 ${
                    thread.isPinned
                      ? "fill-current -rotate-45 pin-animate text-accent"
                      : "group-hover:-rotate-12"
                  }`}
                />
              </span>

              {/* Star toggle (44x44dp mobile touch target) */}
              <span
                role="button"
                tabIndex={0}
                aria-label={thread.isStarred ? "Unstar" : "Star"}
                aria-pressed={thread.isStarred}
                title={thread.isStarred ? "Unstar (s)" : "Star (s)"}
                onClick={handleStarClick}
                onKeyDown={handleStarKeyDown}
                onTouchStart={handleStarTouchStart}
                onTouchEnd={handleStarTouchEnd}
                className={`min-w-[44px] min-h-[44px] sm:min-w-[28px] sm:min-h-[28px] -mr-2 sm:-mr-0.5 -my-2.5 sm:-my-1 rounded-full transition-all duration-150 cursor-pointer flex items-center justify-center touch-manipulation active:scale-75 ${
                  thread.isStarred
                    ? "text-amber-500 dark:text-amber-400 hover:text-amber-600 dark:hover:text-amber-300 hover:bg-amber-500/15 active:bg-amber-500/25"
                    : "opacity-60 sm:opacity-0 sm:group-hover:opacity-60 hover:!opacity-100 focus:opacity-100 text-text-tertiary hover:text-amber-500 hover:bg-bg-tertiary active:bg-amber-500/10 active:text-amber-500"
                }`}
              >
                <Star
                  size={16}
                  className={`transition-all duration-200 ${
                    thread.isStarred
                      ? "fill-amber-400 text-amber-500 dark:text-amber-400 star-animate drop-shadow-[0_0_8px_rgba(245,158,11,0.6)]"
                      : "hover:scale-110 active:scale-95"
                  }`}
                />
              </span>
            </div>
          </div>

          {/* Subject */}
          <div
            className={`text-sm leading-snug truncate mt-1 sm:mt-0.5 ${
              isDraft
                ? "italic text-text-primary font-medium"
                : thread.isRead
                  ? "font-normal text-text-secondary/85"
                  : "font-bold text-text-primary"
            }`}
          >
            {highlightMatch(thread.subject ?? "(No subject)", searchQuery)}
          </div>

          {/* Preview + indicators */}
          <div className={`flex items-start gap-1.5 mt-1 sm:mt-0.5 ${emailDensity === "compact" ? "hidden" : ""}`}>
            <span
              id={previewId}
              ref={previewRef}
              className={`text-xs leading-relaxed line-clamp-3 min-h-[1lh] min-w-0 flex-1 [overflow-wrap:anywhere] ${
                thread.isRead ? "text-text-tertiary" : "text-text-secondary font-medium"
              }`}
            >
              {summary ?? highlightMatch(thread.snippet, searchQuery)}
            </span>
            {showCategoryBadge && category && category !== "Primary" && CATEGORY_COLORS[category] && (
              <span className={`shrink-0 text-[0.625rem] px-1.5 rounded-full leading-normal ${CATEGORY_COLORS[category]}`}>
                {category}
              </span>
            )}
            {hasFollowUp && (
              <span className="shrink-0 text-accent" title="Follow-up reminder set">
                <BellRing size={12} />
              </span>
            )}
            {thread.isMuted && (
              <span className="shrink-0 text-warning" title="Muted">
                <VolumeX size={12} />
              </span>
            )}
            {thread.isPinned && (
              <span className="shrink-0 text-accent" title="Pinned">
                <Pin size={11} className="fill-current -rotate-45" />
              </span>
            )}
            {thread.hasAttachments && (
              <span className="shrink-0 text-text-tertiary" title="Has attachments">
                <Paperclip size={12} />
              </span>
            )}
            {thread.messageCount > 1 && (
              <span className="text-xs text-text-tertiary shrink-0 bg-bg-tertiary rounded-full px-1.5">
                {thread.messageCount}
              </span>
            )}
          </div>
        </div>
      </div>

      </button>
    </div>
  );
});
