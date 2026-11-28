import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  ensureThreadAvailable: vi.fn(),
  getThreadById: vi.fn(),
  navigateToLabel: vi.fn(),
}));

vi.mock("@/services/threadAvailability", () => ({ ensureThreadAvailable: mocks.ensureThreadAvailable }));
vi.mock("@/services/db/threads", () => ({ getThreadById: mocks.getThreadById }));
vi.mock("@/router/navigate", () => ({ navigateToLabel: mocks.navigateToLabel }));

import { ThreadLoadingState } from "./ThreadLoadingState";
import { useAccountStore } from "@/stores/accountStore";
import { rememberThreadHint } from "@/services/notifications/openHints";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  mocks.getThreadById.mockResolvedValue(undefined);
  useAccountStore.setState({ accounts: [{ id: "a1", email: "me@example.com", displayName: null, avatarUrl: null, isActive: true, provider: "gmail_api" }] });
});
afterEach(() => vi.useRealTimers());

describe("ThreadLoadingState", () => {
  it("shows a spinner, 'Loading message…', and the notification's subject and account", () => {
    rememberThreadHint("a1", "t1", { subject: "Quarterly report", fromAddress: "boss@example.com" });
    mocks.ensureThreadAvailable.mockReturnValue(new Promise(() => {}));
    render(<ThreadLoadingState accountId="a1" threadId="t1" onReady={vi.fn()} />);

    expect(screen.getByRole("status")).toHaveTextContent("Loading message…");
    expect(screen.getByTestId("thread-loading-subject")).toHaveTextContent("Quarterly report");
    expect(screen.getByRole("status")).toHaveTextContent("boss@example.com");
    expect(screen.getByRole("status")).toHaveTextContent("me@example.com");
    expect(mocks.ensureThreadAvailable).toHaveBeenCalledWith("a1", "t1");
  });

  it("works without any notification payload", () => {
    mocks.ensureThreadAvailable.mockReturnValue(new Promise(() => {}));
    render(<ThreadLoadingState accountId="a1" threadId="no-hint" onReady={vi.fn()} />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading message…");
    expect(screen.queryByTestId("thread-loading-subject")).toBeNull();
  });

  it("Back leaves for the inbox while loading", () => {
    mocks.ensureThreadAvailable.mockReturnValue(new Promise(() => {}));
    render(<ThreadLoadingState accountId="a1" threadId="t1" onReady={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(mocks.navigateToLabel).toHaveBeenCalledWith("inbox");
  });

  it("calls onReady as soon as the thread is available", async () => {
    const pending = deferred<"ready" | "gone">();
    mocks.ensureThreadAvailable.mockReturnValue(pending.promise);
    const onReady = vi.fn();
    render(<ThreadLoadingState accountId="a1" threadId="t1" onReady={onReady} />);
    expect(onReady).not.toHaveBeenCalled();
    await act(async () => { pending.resolve("ready"); });
    expect(onReady).toHaveBeenCalledOnce();
  });

  it("swaps when a sync cycle stores the thread before the targeted fetch returns", async () => {
    mocks.ensureThreadAvailable.mockReturnValue(new Promise(() => {}));
    const onReady = vi.fn();
    render(<ThreadLoadingState accountId="a1" threadId="t1" onReady={onReady} />);
    mocks.getThreadById.mockResolvedValue({ id: "t1", is_filtered: 1 });
    await act(async () => { window.dispatchEvent(new Event("suitemail-sync-progress")); });
    await waitFor(() => expect(onReady).toHaveBeenCalledOnce());
  });

  it("ignores sync events while the thread is stored but not filtered yet", async () => {
    mocks.ensureThreadAvailable.mockReturnValue(new Promise(() => {}));
    const onReady = vi.fn();
    render(<ThreadLoadingState accountId="a1" threadId="t1" onReady={onReady} />);
    mocks.getThreadById.mockResolvedValue({ id: "t1", is_filtered: 0 });
    await act(async () => { window.dispatchEvent(new Event("suitemail-sync-done")); });
    expect(onReady).not.toHaveBeenCalled();
  });

  it("shows 'Couldn’t load this message' with Retry and Go to inbox after the timeout", async () => {
    vi.useFakeTimers();
    mocks.ensureThreadAvailable.mockReturnValue(new Promise(() => {}));
    render(<ThreadLoadingState accountId="a1" threadId="t1" onReady={vi.fn()} timeoutMs={25_000} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(24_999); });
    expect(screen.getByRole("status")).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(2); });
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t load this message");
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Go to inbox" }));
    expect(mocks.navigateToLabel).toHaveBeenCalledWith("inbox");
  });

  it("shows the failed state when the fetch errors, and Retry fetches again", async () => {
    mocks.ensureThreadAvailable.mockRejectedValueOnce(new Error("offline")).mockReturnValue(new Promise(() => {}));
    render(<ThreadLoadingState accountId="a1" threadId="t1" onReady={vi.fn()} />);
    expect(await screen.findByText("Couldn’t load this message")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Loading message…");
    expect(mocks.ensureThreadAvailable).toHaveBeenCalledTimes(2);
  });

  it("tells the user a message deleted on the server is gone, without Retry", async () => {
    mocks.ensureThreadAvailable.mockResolvedValue("gone");
    const onReady = vi.fn();
    render(<ThreadLoadingState accountId="a1" threadId="t1" onReady={onReady} />);
    expect(await screen.findByText("This message is no longer available")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(onReady).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Go to inbox" }));
    expect(mocks.navigateToLabel).toHaveBeenCalledWith("inbox");
  });

  it("does not report ready after unmounting", async () => {
    const pending = deferred<"ready" | "gone">();
    mocks.ensureThreadAvailable.mockReturnValue(pending.promise);
    const onReady = vi.fn();
    const { unmount } = render(<ThreadLoadingState accountId="a1" threadId="t1" onReady={onReady} />);
    unmount();
    await act(async () => { pending.resolve("ready"); });
    expect(onReady).not.toHaveBeenCalled();
  });
});
