import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AiCoreStartup } from "./AiCoreStartup";
import { platformInvoke } from "@/platform";
import { getActiveProviderName } from "@/services/ai/providerManager";
import { AICORE_READY_EVENT } from "@/services/ai/providers/aicoreProvider";
import { getSetting } from "@/services/db/settings";

vi.mock("@/platform", () => ({ platformInvoke: vi.fn() }));
vi.mock("@/services/ai/providerManager", () => ({ getActiveProviderName: vi.fn() }));
vi.mock("@/services/db/settings", () => ({ getSetting: vi.fn() }));

describe("Android startup setup", () => {
  const invoke = vi.mocked(platformInvoke);

  beforeEach(() => {
    invoke.mockReset();
    vi.mocked(getSetting).mockResolvedValue(null);
    vi.mocked(getActiveProviderName).mockResolvedValue("aicore");
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("requests setup and announces readiness", async () => {
    const ready = vi.fn();
    window.addEventListener(AICORE_READY_EVENT, ready, { once: true });
    invoke.mockResolvedValueOnce({ available: true, status: "available" });
    render(<AiCoreStartup />);
    await waitFor(() => expect(ready).toHaveBeenCalledOnce());
    expect(invoke.mock.calls).toEqual([["aicore_prepare"]]);
  });

  it("tracks a queued download until it becomes available", async () => {
    vi.useFakeTimers();
    const ready = vi.fn();
    window.addEventListener(AICORE_READY_EVENT, ready, { once: true });
    invoke.mockResolvedValueOnce({ available: false, status: "queued" })
      .mockResolvedValueOnce({ available: false, status: "downloading" })
      .mockResolvedValueOnce({ available: true, status: "available" });
    render(<AiCoreStartup />);
    await act(async () => {});
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(ready).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(ready).toHaveBeenCalledOnce();
    expect(invoke.mock.calls).toEqual([["aicore_prepare"], ["aicore_is_available"], ["aicore_is_available"]]);
  });

  it.each([["false", "aicore"], [null, "openai"]] as const)("skips setup with AI enabled %s and provider %s", async (enabled, provider) => {
    vi.mocked(getSetting).mockResolvedValue(enabled);
    vi.mocked(getActiveProviderName).mockResolvedValue(provider);
    render(<AiCoreStartup />);
    await act(async () => {});
    expect(invoke).not.toHaveBeenCalled();
  });
});
