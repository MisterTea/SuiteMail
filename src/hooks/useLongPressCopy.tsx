import { useCallback, useEffect, useRef } from "react";
import { Capacitor } from "@capacitor/core";
import { Copy } from "lucide-react";
import { useToastStore } from "@/stores/toastStore";
import { copyTextToClipboard } from "@/utils/clipboard";
import { extractEmailAddress } from "@/utils/emailUtils";

export const LONG_PRESS_DURATION_MS = 450;
const MOVE_CANCEL_THRESHOLD_PX = 10;
const POST_LONG_PRESS_SUPPRESS_MS = 600;

export interface LongPressCopyProps {
  "data-copy-email": string;
  onTouchStart: (e: React.TouchEvent) => void;
  onTouchMove: (e: React.TouchEvent) => void;
  onTouchEnd: () => void;
  onTouchCancel: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
  onClick: (e: React.MouseEvent) => void;
}

/**
 * Provides touch tap-and-hold handlers that copy an email address to the
 * clipboard and display a toast ("copied <address>"), while suppressing the
 * parent context menu and post-press synthetic click.
 *
 * Desktop mouse interactions (click, text selection, right-click context menu)
 * are left untouched.
 */
export function useLongPressCopyEmail() {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startPointRef = useRef<{ x: number; y: number } | null>(null);
  const touchActiveRef = useRef(false);
  const longPressTriggeredRef = useRef(false);
  const lastLongPressAtRef = useRef(0);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => clearTimer, [clearTimer]);

  const copyAddress = useCallback((address: string) => {
    void copyTextToClipboard(address).then((copied) => {
      if (!copied) return;
      useToastStore.getState().showToast({
        message: `copied ${address}`,
        icon: <Copy size={15} className="text-accent shrink-0" aria-hidden="true" />,
      });
    });
  }, []);

  const triggerLongPress = useCallback((address: string) => {
    clearTimer();
    longPressTriggeredRef.current = true;
    lastLongPressAtRef.current = Date.now();
    copyAddress(address);
  }, [clearTimer, copyAddress]);

  const consumeRecentLongPress = useCallback((): boolean => {
    if (
      longPressTriggeredRef.current ||
      (lastLongPressAtRef.current > 0 && Date.now() - lastLongPressAtRef.current < POST_LONG_PRESS_SUPPRESS_MS)
    ) {
      longPressTriggeredRef.current = false;
      lastLongPressAtRef.current = 0;
      return true;
    }
    return false;
  }, []);

  const getLongPressProps = useCallback((rawAddress?: string | null): Partial<LongPressCopyProps> => {
    if (!rawAddress) return {};
    const address = extractEmailAddress(rawAddress);
    if (!address) return {};

    return {
      "data-copy-email": address,
      onTouchStart: (e: React.TouchEvent) => {
        if (e.touches.length !== 1) {
          clearTimer();
          touchActiveRef.current = false;
          return;
        }
        const touch = e.touches[0]!;
        startPointRef.current = { x: touch.clientX, y: touch.clientY };
        touchActiveRef.current = true;
        longPressTriggeredRef.current = false;
        clearTimer();
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          triggerLongPress(address);
        }, LONG_PRESS_DURATION_MS);
      },
      onTouchMove: (e: React.TouchEvent) => {
        if (timerRef.current === null || !startPointRef.current) return;
        const touch = e.touches[0];
        if (!touch) {
          clearTimer();
          return;
        }
        const dx = touch.clientX - startPointRef.current.x;
        const dy = touch.clientY - startPointRef.current.y;
        if (Math.hypot(dx, dy) > MOVE_CANCEL_THRESHOLD_PX) {
          clearTimer();
        }
      },
      onTouchEnd: () => {
        clearTimer();
        touchActiveRef.current = false;
        startPointRef.current = null;
      },
      onTouchCancel: () => {
        clearTimer();
        touchActiveRef.current = false;
        startPointRef.current = null;
      },
      onContextMenu: (e: React.MouseEvent) => {
        const recentlyTriggered =
          lastLongPressAtRef.current > 0 &&
          Date.now() - lastLongPressAtRef.current < POST_LONG_PRESS_SUPPRESS_MS;
        if (!touchActiveRef.current && !recentlyTriggered && !Capacitor.isNativePlatform()) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        if (!longPressTriggeredRef.current && !recentlyTriggered) {
          triggerLongPress(address);
        }
      },
      onClick: (e: React.MouseEvent) => {
        if (consumeRecentLongPress()) {
          e.preventDefault();
          e.stopPropagation();
        }
      },
    };
  }, [clearTimer, consumeRecentLongPress, triggerLongPress]);

  return { getLongPressProps, consumeRecentLongPress };
}
