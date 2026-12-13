/**
 * The message list the user is looking at, in on-screen order.
 * Keyboard navigation and archive/delete advance use this instead of the
 * unsorted store, and move DOM focus onto the same row.
 */

let visibleIds: string[] = [];
let visibleListActive = false;

export function setVisibleMailList(ids: readonly string[]): void {
  visibleIds = [...ids];
  visibleListActive = true;
}

export function clearVisibleMailList(): void {
  visibleIds = [];
  visibleListActive = false;
}

export function getVisibleThreadIds(): readonly string[] {
  return visibleIds;
}

export function getActiveVisibleThreadIds(): readonly string[] | null {
  return visibleListActive ? visibleIds : null;
}

export function focusedListThreadId(): string | null {
  if (typeof document === "undefined") return null;
  const id = document.activeElement?.closest("[data-thread-id]")?.getAttribute("data-thread-id");
  return id && visibleIds.includes(id) ? id : null;
}

/** Next or previous id in `ids`. An unknown current id starts at the first (or last) row. */
export function neighborThreadId(
  ids: readonly string[],
  currentId: string | null,
  direction: 1 | -1,
): string | null {
  if (ids.length === 0) return null;
  const index = currentId ? ids.indexOf(currentId) : -1;
  if (index === -1) return direction === 1 ? ids[0]! : ids[ids.length - 1]!;
  const next = index + direction;
  if (next < 0 || next >= ids.length) return ids[index]!;
  return ids[next]!;
}

/** The row to open after `removedId` leaves the visible list. */
export function threadIdAfterRemoval(ids: readonly string[], removedId: string): string | null {
  const index = ids.indexOf(removedId);
  if (index === -1) return null;
  return ids[index + 1] ?? ids[index - 1] ?? null;
}

export function focusMailListThread(id: string): void {
  const run = () => {
    if (typeof document === "undefined") return;
    const row = document.querySelector(`[data-thread-id="${CSS.escape(id)}"]`);
    if (!(row instanceof HTMLElement)) return;
    const button = row.querySelector("button");
    if (button instanceof HTMLElement) button.focus({ preventScroll: true });
    row.scrollIntoView?.({ block: "nearest" });
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
  else run();
}
