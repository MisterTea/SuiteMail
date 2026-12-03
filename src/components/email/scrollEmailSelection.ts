const EDGE_SIZE = 40;
const MAX_SCROLL_SPEED = 720; // CSS pixels per second

export function scrollEmailSelection(iframe: HTMLIFrameElement, doc: Document) {
  const pane = iframe.closest<HTMLElement>("[data-thread-messages]");
  const host = iframe.ownerDocument;
  const view = host.defaultView;
  if (!pane || !view || !doc.caretRangeFromPoint) return;

  let pointerId: number | null = null;
  let pointer: { x: number; y: number } | null = null;
  let frameId = 0;
  let previousTime = 0;

  const stop = () => {
    pointerId = null;
    pointer = null;
    previousTime = 0;
    view.cancelAnimationFrame(frameId);
    frameId = 0;
  };

  const scrollFrame = (time: number) => {
    frameId = 0;
    const elapsed = previousTime ? Math.min(time - previousTime, 32) : 16;
    previousTime = time;
    const selection = doc.getSelection();
    if (!pointer || !selection?.anchorNode || selection.isCollapsed) return;

    const frame = iframe.getBoundingClientRect();
    const bounds = pane.getBoundingClientRect();
    const top = Math.max(0, bounds.top);
    const bottom = Math.min(view.innerHeight, bounds.bottom);
    if (bottom <= top) return;

    const edge = Math.min(EDGE_SIZE, (bottom - top) / 2);
    const strength = pointer.y < top + edge
      ? (pointer.y - (top + edge)) / edge
      : Math.max(0, (pointer.y - (bottom - edge)) / edge);
    if (strength === 0) return;

    const distance = Math.max(1, elapsed * MAX_SCROLL_SPEED / 1000 * Math.min(1, Math.abs(strength)));
    const delta = strength > 0
      ? Math.min(distance, Math.max(0, frame.bottom - bottom))
      : -Math.min(distance, Math.max(0, top - frame.top));
    const before = pane.scrollTop;
    pane.scrollTop += delta;
    if (pane.scrollTop === before) return;

    // The frame moves with the pane. Extend the native range to the text that
    // moved under the stationary pointer, keeping the original selection anchor.
    const moved = iframe.getBoundingClientRect();
    const x = Math.max(0, Math.min(moved.width - 1, pointer.x - moved.left));
    const hostY = Math.max(top, Math.min(bottom - 1, pointer.y));
    const y = Math.max(0, Math.min(moved.height - 1, hostY - moved.top));
    const caret = doc.caretRangeFromPoint(x, y);
    if (caret) selection.extend(caret.startContainer, caret.startOffset);
    frameId = view.requestAnimationFrame(scrollFrame);
  };

  const start = (event: PointerEvent) => {
    if (event.pointerType === "mouse" && event.button === 0) {
      stop();
      pointerId = event.pointerId;
    }
  };

  const move = (event: PointerEvent) => {
    if (pointerId === null || event.pointerId !== pointerId) return;
    if ((event.buttons & 1) === 0) {
      stop();
      return;
    }
    const frame = event.currentTarget === doc ? iframe.getBoundingClientRect() : null;
    pointer = { x: event.clientX + (frame?.left ?? 0), y: event.clientY + (frame?.top ?? 0) };
    if (!frameId) {
      previousTime = 0;
      frameId = view.requestAnimationFrame(scrollFrame);
    }
  };

  const blur = () => {
    // Focusing the message frame also fires blur on the parent window.
    if (!host.hasFocus()) stop();
  };

  doc.addEventListener("pointerdown", start, true);
  for (const target of [doc, host]) {
    target.addEventListener("pointermove", move, true);
    target.addEventListener("pointerup", stop, true);
    target.addEventListener("pointercancel", stop, true);
  }
  doc.addEventListener("dragstart", stop, true);
  view.addEventListener("blur", blur);
  doc.defaultView?.addEventListener("blur", blur);

  return () => {
    stop();
    doc.removeEventListener("pointerdown", start, true);
    for (const target of [doc, host]) {
      target.removeEventListener("pointermove", move, true);
      target.removeEventListener("pointerup", stop, true);
      target.removeEventListener("pointercancel", stop, true);
    }
    doc.removeEventListener("dragstart", stop, true);
    view.removeEventListener("blur", blur);
    doc.defaultView?.removeEventListener("blur", blur);
  };
}
