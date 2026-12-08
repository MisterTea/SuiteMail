import { Archive, Star, Trash2 } from "lucide-react";

interface ThreadSwipeBackdropProps {
  touchOffset: number;
  swipeReady: boolean;
  isStarred: boolean;
  isDraft: boolean;
  activeLabel: string;
}

export function ThreadSwipeBackdrop({
  touchOffset,
  swipeReady,
  isStarred,
  isDraft,
  activeLabel,
}: ThreadSwipeBackdropProps) {
  if (touchOffset === 0) return null;

  return (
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
            } ${isStarred ? "" : "fill-current"}`}
          />
          <span>{isStarred ? "Unstar" : "Star"}</span>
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
  );
}
