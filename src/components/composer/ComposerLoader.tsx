import { lazy, Suspense, useEffect, useState } from "react";
import { useComposerStore } from "@/stores/composerStore";

const Composer = lazy(() => import("./Composer").then((module) => ({ default: module.Composer })));

export function ComposerLoader() {
  const isOpen = useComposerStore((state) => state.isOpen);
  const [hasOpened, setHasOpened] = useState(isOpen);

  useEffect(() => {
    if (isOpen) setHasOpened(true);
  }, [isOpen]);

  if (!isOpen && !hasOpened) return null;

  // Keep the composer mounted so it can finish its close transition.
  return (
    <Suspense fallback={null}>
      <Composer />
    </Suspense>
  );
}
