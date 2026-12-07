import { useLayoutEffect, useRef } from "react";

export function useScrollReset(view: string | null) {
  const scrollRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [view]);

  return scrollRef;
}
