import { describe, expect, it, vi, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { Capacitor } from "@capacitor/core";
import { isPhoneViewport, PHONE_VIEWPORT_MEDIA_QUERY } from "@/utils/viewport";
import { useNativePhone } from "./useNativePhone";

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
}

describe("isPhoneViewport", () => {
  const originalWidth = window.innerWidth;
  const originalHeight = window.innerHeight;

  afterEach(() => {
    setViewport(originalWidth, originalHeight);
  });

  it("returns true for portrait phones", () => {
    setViewport(412, 915);
    expect(isPhoneViewport()).toBe(true);
  });

  it("returns true for landscape phones", () => {
    setViewport(915, 412);
    expect(isPhoneViewport()).toBe(true);
    setViewport(956, 440);
    expect(isPhoneViewport()).toBe(true);
  });

  it("returns false for tablets in portrait and landscape", () => {
    setViewport(820, 1180);
    expect(isPhoneViewport()).toBe(false);
    setViewport(1180, 820);
    expect(isPhoneViewport()).toBe(false);
  });

  it("returns false for tablets in landscape even when the soft keyboard shrinks height", () => {
    setViewport(1180, 420);
    expect(isPhoneViewport()).toBe(false);
  });

  it("returns false for desktop windows", () => {
    setViewport(1440, 900);
    expect(isPhoneViewport()).toBe(false);
  });
});

describe("useNativePhone", () => {
  const originalMatchMedia = window.matchMedia;

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(window, "matchMedia", { value: originalMatchMedia, configurable: true });
  });

  it("uses the portrait+landscape phone media query on Android and updates on change", () => {
    vi.spyOn(Capacitor, "getPlatform").mockReturnValue("android");
    let matches = true;
    const listeners = new Set<() => void>();
    const matchMediaMock = vi.fn((query: string) => ({
      get matches() {
        return matches;
      },
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: (_event: string, cb: EventListenerOrEventListenerObject) => {
        if (typeof cb === "function") listeners.add(cb as () => void);
      },
      removeEventListener: (_event: string, cb: EventListenerOrEventListenerObject) => {
        if (typeof cb === "function") listeners.delete(cb as () => void);
      },
      dispatchEvent: vi.fn(() => true),
    }));
    Object.defineProperty(window, "matchMedia", { value: matchMediaMock, configurable: true });

    const { result } = renderHook(() => useNativePhone());
    expect(matchMediaMock).toHaveBeenCalledWith(PHONE_VIEWPORT_MEDIA_QUERY);
    expect(result.current).toBe(true);

    matches = false;
    act(() => {
      for (const cb of listeners) cb();
    });
    expect(result.current).toBe(false);
  });

  it("returns false on web/desktop regardless of viewport", () => {
    vi.spyOn(Capacitor, "getPlatform").mockReturnValue("web");
    const { result } = renderHook(() => useNativePhone());
    expect(result.current).toBe(false);
  });
});
