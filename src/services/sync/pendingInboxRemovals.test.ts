import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  PENDING_INBOX_REMOVAL_GRACE_MS,
  beginPendingInboxRemoval,
  finishPendingInboxRemoval,
  clearPendingInboxRemoval,
  isPendingInboxRemoval,
  resetPendingInboxRemovals,
} from "./pendingInboxRemovals";

describe("pendingInboxRemovals", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetPendingInboxRemovals();
  });

  afterEach(() => {
    resetPendingInboxRemovals();
    vi.useRealTimers();
  });

  it("marks a thread as pending while in flight and keeps it pending during the grace window", () => {
    beginPendingInboxRemoval("acct-1", "t1");
    expect(isPendingInboxRemoval("acct-1", "t1")).toBe(true);
    expect(isPendingInboxRemoval("acct-2", "t1")).toBe(false);

    // Still pending indefinitely while in flight
    vi.advanceTimersByTime(PENDING_INBOX_REMOVAL_GRACE_MS * 5);
    expect(isPendingInboxRemoval("acct-1", "t1")).toBe(true);

    // Transitions to grace window on success
    finishPendingInboxRemoval("acct-1", "t1", "succeeded");
    expect(isPendingInboxRemoval("acct-1", "t1")).toBe(true);

    vi.advanceTimersByTime(PENDING_INBOX_REMOVAL_GRACE_MS - 1);
    expect(isPendingInboxRemoval("acct-1", "t1")).toBe(true);

    vi.advanceTimersByTime(1);
    expect(isPendingInboxRemoval("acct-1", "t1")).toBe(false);
  });

  it("clears immediately on permanent failure", () => {
    beginPendingInboxRemoval("acct-1", "t1");
    expect(isPendingInboxRemoval("acct-1", "t1")).toBe(true);

    finishPendingInboxRemoval("acct-1", "t1", "failed");
    expect(isPendingInboxRemoval("acct-1", "t1")).toBe(false);
  });

  it("clears immediately when clearPendingInboxRemoval is called (e.g. Undo)", () => {
    beginPendingInboxRemoval("acct-1", "t1");
    finishPendingInboxRemoval("acct-1", "t1", "succeeded");
    expect(isPendingInboxRemoval("acct-1", "t1")).toBe(true);

    clearPendingInboxRemoval("acct-1", "t1");
    expect(isPendingInboxRemoval("acct-1", "t1")).toBe(false);
  });

  it("tracks overlapping in-flight operations on the same thread", () => {
    beginPendingInboxRemoval("acct-1", "t1");
    beginPendingInboxRemoval("acct-1", "t1");

    finishPendingInboxRemoval("acct-1", "t1", "failed");
    // Second operation is still in flight
    expect(isPendingInboxRemoval("acct-1", "t1")).toBe(true);

    finishPendingInboxRemoval("acct-1", "t1", "succeeded");
    expect(isPendingInboxRemoval("acct-1", "t1")).toBe(true);

    vi.advanceTimersByTime(PENDING_INBOX_REMOVAL_GRACE_MS);
    expect(isPendingInboxRemoval("acct-1", "t1")).toBe(false);
  });
});
