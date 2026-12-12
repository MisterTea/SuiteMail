import { useEffect, useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import { useNativePhone } from "@/hooks/useNativePhone";
import { useAccountStore } from "@/stores/accountStore";
import { useThreadStore, type Thread } from "@/stores/threadStore";
import { useToastStore } from "@/stores/toastStore";
import { archiveThread, permanentDeleteThread, starThread } from "@/services/emailActions";
import { deleteThread } from "@/services/db/threads";

export const SWIPE_TRANSITION_MS = 200;
const SWIPE_DEADZONE_PX = 24;
const VERTICAL_SCROLL_CANCEL_PX = 12;
const HORIZONTAL_SWIPE_RATIO = 1.5;

export type SwipeDirection = "exit" | "star";
export type SwipeOutcome = "archived" | "discarded" | "deleted" | "starred";

export interface UseThreadSwipeOptions {
  thread: Thread;
  activeLabel: string;
  disabled?: boolean;
  /** Keep row visible by resetting swipe state after archive instead of leaving it collapsed (e.g. All Mail / Starred / Sent in unified view). */
  resetOnArchive?: boolean;
  onActionComplete?: (direction: SwipeDirection, outcome: SwipeOutcome) => void;
}

export function useThreadSwipe({
  thread,
  activeLabel,
  disabled = false,
  resetOnArchive = false,
  onActionComplete,
}: UseThreadSwipeOptions) {
  const consumedContextMenu = useRef(false);
  const [touchOffset, setTouchOffset] = useState(0);
  const [swipeCompletion, setSwipeCompletion] = useState<SwipeDirection | null>(null);
  const consumedSwipe = useRef(false);
  const androidMobile = useNativePhone();
  const isGmail = useAccountStore(
    (s) => s.accounts.find((a) => a.id === thread.accountId)?.provider === "gmail_api",
  );
  const isDraft = thread.labelIds.includes("DRAFT");
  const canSwipeToExit = activeLabel !== "trash" || !isGmail;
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

  const cancelSwipeForContextMenu = () => {
    if (touchStartXRef.current !== null) {
      consumedContextMenu.current = true;
      resetSwipe();
    }
  };

  const shouldSuppressClick = (e: React.MouseEvent): boolean => {
    if (consumedContextMenu.current) {
      consumedContextMenu.current = false;
      e.preventDefault();
      return true;
    }
    if (swipeCompletion || (consumedSwipe.current && e.detail !== 0)) {
      consumedSwipe.current = false;
      e.preventDefault();
      return true;
    }
    return false;
  };

  const handleTouchStart = (e: React.TouchEvent) => {
    if (swipeCompletion || pendingSwipe.current) return;
    consumedSwipe.current = false;
    consumedContextMenu.current = false;
    if (androidMobile && (e.target as HTMLElement).closest('[role="checkbox"], [role="button"]')) return;
    if (androidMobile && (isDraft || activeLabel === "trash" || disabled)) {
      return;
    }
    touchStartYRef.current = e.touches[0]?.clientY ?? null;
    touchStartXRef.current = e.touches[0]?.clientX ?? null;
    swipeAxisRef.current = null;
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (touchStartXRef.current === null) return;
    if (e.touches.length > 1) {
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

    if (swipeAxisRef.current === null) {
      if (absY > VERTICAL_SCROLL_CANCEL_PX && absX <= absY * HORIZONTAL_SWIPE_RATIO) {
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

    const maxOffset = e.currentTarget.clientWidth;
    const minOffset = canSwipeToExit ? (maxOffset > 0 ? -maxOffset : -Infinity) : 0;
    const upperOffset = maxOffset > 0 ? maxOffset : Infinity;
    const offset = Math.max(minOffset, Math.min(upperOffset, diff));
    touchOffsetRef.current = offset;
    setTouchOffset(offset);
  };

  const performSwipeAction = async (direction: SwipeDirection) => {
    if (direction === "exit") {
      if (isDraft || activeLabel === "drafts") {
        try {
          await deleteThread(thread.accountId, thread.id);
          useThreadStore.getState().removeThreads?.([thread.id]);
          useToastStore.getState().showToast({
            message: "Draft discarded",
            icon: <Trash2 size={15} className="text-red-500 shrink-0" aria-hidden="true" />,
          });
          window.dispatchEvent(new CustomEvent("suitemail-sync-done"));
          window.dispatchEvent(new CustomEvent("draft-count-changed"));
          onActionComplete?.("exit", "discarded");
        } catch (err) {
          console.error("Failed to discard draft on swipe:", err);
          resetSwipe();
        }
      } else if (activeLabel === "trash") {
        try {
          const result = await permanentDeleteThread(thread.accountId, thread.id, []);
          if (!result.success) {
            resetSwipe();
          } else {
            onActionComplete?.("exit", "deleted");
          }
        } catch (err) {
          console.error("Failed to delete permanently on swipe:", err);
          resetSwipe();
        }
      } else {
        try {
          await archiveThread(thread.accountId, thread.id, []);
          onActionComplete?.("exit", "archived");
          if (resetOnArchive) resetSwipe();
        } catch (err) {
          console.error("Failed to archive on swipe:", err);
          resetSwipe();
        }
      }
    } else {
      resetSwipe();
      try {
        await starThread(thread.accountId, thread.id, [], !thread.isStarred);
        onActionComplete?.("star", "starred");
      } catch (err) {
        console.error("Failed to star on swipe:", err);
      }
    }
  };

  const handleTouchEnd = () => {
    if (touchStartXRef.current === null) return;
    touchStartXRef.current = null;
    touchStartYRef.current = null;
    swipeAxisRef.current = null;

    const finalOffset = touchOffsetRef.current;
    if (consumedContextMenu.current || Math.abs(finalOffset) <= swipeThreshold) {
      resetSwipe();
      return;
    }

    const direction: SwipeDirection = finalOffset < 0 ? "exit" : "star";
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
    if (touchStartXRef.current === null) return;
    touchStartXRef.current = null;
    touchStartYRef.current = null;
    swipeAxisRef.current = null;
    resetSwipe();
  };

  const handleTransitionEnd = (e: React.TransitionEvent) => {
    if (e.target === e.currentTarget && e.propertyName === "transform") {
      finishSwipe();
    }
  };

  const swipeStyle: React.CSSProperties = {
    transform: isExiting
      ? "translateX(-100%)"
      : swipeCompletion === "star"
        ? "translateX(0)"
        : touchOffset
          ? `translateX(${touchOffset}px)`
          : undefined,
    transition: swipeCompletion || touchOffset === 0 ? `transform ${SWIPE_TRANSITION_MS}ms ease-out` : "none",
  };

  const containerClassName = `relative overflow-hidden select-none [-webkit-touch-callout:none] touch-pan-y touch-pinch-zoom border-b border-border-secondary transition-all duration-200 ease-out ${
    isExiting ? "max-h-0 opacity-0 pointer-events-none" : "max-h-48 opacity-100"
  }`;

  return {
    touchOffset,
    swipeCompletion,
    isExiting,
    swipeReady,
    isDraft,
    androidMobile,
    cancelSwipeForContextMenu,
    shouldSuppressClick,
    containerClassName,
    swipeStyle,
    handlers: {
      onTouchStart: handleTouchStart,
      onTouchMove: handleTouchMove,
      onTouchEnd: handleTouchEnd,
      onTouchCancel: handleTouchCancel,
      onTransitionEnd: handleTransitionEnd,
    },
  };
}
