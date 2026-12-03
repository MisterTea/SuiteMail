import { lazy, Suspense } from "react";
import type { ComponentProps } from "react";
import { MessageSkeleton } from "@/components/ui/Skeleton";
import { MessageSyncingPopover } from "./MessageSyncingPopover";

const ThreadView = lazy(() => import("./ThreadView").then((module) => ({ default: module.ThreadView })));

export function ThreadViewLoader(props: ComponentProps<typeof ThreadView>) {
  return (
    <Suspense
      fallback={
        <div className="relative flex flex-col h-full">
          <MessageSkeleton />
          <MessageSyncingPopover />
        </div>
      }
    >
      <ThreadView {...props} />
    </Suspense>
  );
}
