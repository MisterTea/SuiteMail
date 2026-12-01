import { useCallback, useRef } from "react";
import { EmailList } from "./EmailList";
import { UnifiedMailbox } from "./UnifiedMailbox";
import { ReadingPane } from "./ReadingPane";
import { useUIStore } from "@/stores/uiStore";
import { useActiveLabel, useSelectedThreadId } from "@/hooks/useRouteNavigation";
import { navigateBack } from "@/router/navigate";
import { ErrorBoundary } from "@/components/ui/ErrorBoundary";

function ResizableEmailLayout({ showThread }: { showThread: boolean }) {
  const emailListWidth = useUIStore((s) => s.emailListWidth);
  const setEmailListWidth = useUIStore((s) => s.setEmailListWidth);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = listRef.current?.offsetWidth ?? emailListWidth;

    const handleMouseMove = (ev: MouseEvent) => {
      const delta = ev.clientX - startX;
      const newWidth = Math.min(800, Math.max(240, startWidth + delta));
      if (listRef.current) listRef.current.style.width = `${newWidth}px`;
    };

    const handleMouseUp = (ev: MouseEvent) => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      const delta = ev.clientX - startX;
      const finalWidth = Math.min(800, Math.max(240, startWidth + delta));
      setEmailListWidth(finalWidth);
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, [emailListWidth, setEmailListWidth]);

  return (
    <div data-mail-layout ref={containerRef} className="flex flex-1 min-w-0 flex-row pb-14 md:pb-0">
      <div
        className={`flex flex-col min-w-0 ${
          showThread ? "hidden md:flex" : "flex flex-1 md:flex-initial w-full md:w-auto"
        }`}
      >
        <EmailList width={emailListWidth} listRef={listRef} />
      </div>
      <div
        onMouseDown={handleMouseDown}
        className="hidden md:block w-1 cursor-col-resize bg-border-primary hover:bg-accent/50 active:bg-accent transition-colors shrink-0"
      />
      <div
        className={`flex flex-col min-w-0 flex-1 ${
          showThread ? "flex w-full" : "hidden md:flex"
        }`}
      >
        <ReadingPane />
      </div>
    </div>
  );
}

export function MailLayout() {
  const readingPanePosition = useUIStore((s) => s.readingPanePosition);
  const label = useActiveLabel();
  const showThread = Boolean(useSelectedThreadId());
  if (label === "unified") return <UnifiedMailbox />;

  if (readingPanePosition === "right") {
    return (
      <ErrorBoundary name="EmailLayout">
        <ResizableEmailLayout showThread={showThread} />
      </ErrorBoundary>
    );
  }

  const splitOnDesktop = readingPanePosition === "bottom";
  const listDisplay = showThread ? (splitOnDesktop ? "hidden md:flex" : "hidden") : "flex";
  const listSize = splitOnDesktop
    ? "flex-1 md:flex-none md:h-[40%] md:min-h-[200px] md:border-b md:border-border-primary"
    : "flex-1";
  return (
    <div data-mail-layout className="flex flex-1 min-w-0 min-h-0 flex-col pb-14 md:pb-0">
      <div className={`min-w-0 min-h-0 flex-col ${listDisplay} ${listSize}`}>
        <ErrorBoundary name="EmailList">
          <EmailList />
        </ErrorBoundary>
      </div>
      {(showThread || splitOnDesktop) && (
        <div className={`flex-1 min-w-0 min-h-0 flex-col ${showThread ? "flex" : "hidden md:flex"}`}>
          {!splitOnDesktop && (
            <button type="button" onClick={navigateBack} className="hidden md:block shrink-0 self-start px-4 py-2 text-sm text-accent">
              Back to list
            </button>
          )}
          <ErrorBoundary name="ReadingPane">
            <ReadingPane />
          </ErrorBoundary>
        </div>
      )}
    </div>
  );
}
