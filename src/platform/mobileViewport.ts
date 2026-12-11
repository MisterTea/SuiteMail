/** Keep native WebView content and overlays inside the visible keyboard viewport. */
export function installMobileViewport(): void {
  const root = document.documentElement;
  let largestHeight = window.innerHeight;
  let lastWidth = window.innerWidth;
  const update = () => {
    const width = window.innerWidth;
    if (Math.abs(width - lastWidth) > 100) {
      largestHeight = window.innerHeight;
      lastWidth = width;
    }
    const height = window.visualViewport?.height ?? window.innerHeight;
    const top = Math.max(0, window.visualViewport?.offsetTop ?? 0);
    largestHeight = Math.max(largestHeight, window.innerHeight);
    root.style.setProperty("--mobile-viewport-height", `${height}px`);
    root.style.setProperty("--mobile-viewport-top", `${top}px`);
    root.dataset.mobileKeyboard = largestHeight - height > 140 ? "open" : "closed";
  };
  window.addEventListener("resize", update);
  window.visualViewport?.addEventListener("resize", update);
  window.visualViewport?.addEventListener("scroll", update);
  window.addEventListener("orientationchange", () => {
    largestHeight = window.innerHeight;
    lastWidth = window.innerWidth;
    update();
  });
  update();
}
