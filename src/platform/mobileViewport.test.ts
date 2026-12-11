import { afterEach, describe, expect, it } from "vitest";
import { installMobileViewport } from "./mobileViewport";

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
}

describe("installMobileViewport", () => {
  const originalWidth = window.innerWidth;
  const originalHeight = window.innerHeight;

  afterEach(() => {
    setViewport(originalWidth, originalHeight);
    delete document.documentElement.dataset.mobileKeyboard;
  });

  it("does not mark the keyboard open when rotating from portrait to landscape", () => {
    setViewport(412, 915);
    installMobileViewport();
    expect(document.documentElement.dataset.mobileKeyboard).toBe("closed");

    // Simulate rotating phone to landscape (width jumps, height shrinks)
    setViewport(915, 412);
    window.dispatchEvent(new Event("resize"));
    expect(document.documentElement.dataset.mobileKeyboard).toBe("closed");

    // Now simulate opening the soft keyboard in landscape (width stays 915, height drops)
    setViewport(915, 200);
    window.dispatchEvent(new Event("resize"));
    expect(document.documentElement.dataset.mobileKeyboard).toBe("open");
  });
});
