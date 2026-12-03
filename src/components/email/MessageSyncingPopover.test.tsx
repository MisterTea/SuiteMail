import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import {
  MessageSyncingPopover,
  MESSAGE_SYNCING_POPOVER_DELAY_MS,
} from "./MessageSyncingPopover";

afterEach(() => {
  vi.useRealTimers();
});

describe("MessageSyncingPopover", () => {
  it("stays hidden for the first 2 seconds and appears once the delay elapses", async () => {
    vi.useFakeTimers();
    render(<MessageSyncingPopover />);

    expect(screen.queryByTestId("message-syncing-popover")).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MESSAGE_SYNCING_POPOVER_DELAY_MS - 1);
    });
    expect(screen.queryByTestId("message-syncing-popover")).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Syncing and fetching message...",
    );
  });

  it("cleans up its timer when unmounted before the delay elapses", async () => {
    vi.useFakeTimers();
    const { unmount } = render(<MessageSyncingPopover />);
    unmount();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MESSAGE_SYNCING_POPOVER_DELAY_MS + 100);
    });
    expect(screen.queryByTestId("message-syncing-popover")).toBeNull();
  });
});
