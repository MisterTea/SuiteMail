import { lazy, Suspense } from "react";
import type { ComponentProps } from "react";
import { MessageSkeleton } from "@/components/ui/Skeleton";

const ThreadView = lazy(() => import("./ThreadView").then((module) => ({ default: module.ThreadView })));

export function ThreadViewLoader(props: ComponentProps<typeof ThreadView>) {
  return (
    <Suspense fallback={<MessageSkeleton />}>
      <ThreadView {...props} />
    </Suspense>
  );
}
