import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getThreadById: vi.fn(),
  getAccount: vi.fn(),
  getGmailClient: vi.fn(),
  storeThreadBodies: vi.fn(),
  filterStoredThread: vi.fn(),
  syncMailboxForOpen: vi.fn(),
}));

vi.mock("./db/threads", () => ({ getThreadById: mocks.getThreadById }));
vi.mock("./db/accounts", () => ({ getAccount: mocks.getAccount }));
vi.mock("./gmail/tokenManager", () => ({ getGmailClient: mocks.getGmailClient }));
vi.mock("./gmail/sync", () => ({ storeThreadBodies: mocks.storeThreadBodies, filterStoredThread: mocks.filterStoredThread }));
vi.mock("./gmail/syncManager", () => ({ syncMailboxForOpen: mocks.syncMailboxForOpen }));

import { ensureThreadAvailable } from "./threadAvailability";

const visible = { id: "t1", is_filtered: 1 };
const unfiltered = { id: "t1", is_filtered: 0 };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getAccount.mockResolvedValue({ id: "a1", provider: "gmail_api" });
  mocks.getGmailClient.mockResolvedValue({ client: true });
});

describe("ensureThreadAvailable", () => {
  it("returns ready without any network when the thread is stored and filtered", async () => {
    mocks.getThreadById.mockResolvedValue(visible);
    await expect(ensureThreadAvailable("a1", "t1")).resolves.toBe("ready");
    expect(mocks.getGmailClient).not.toHaveBeenCalled();
    expect(mocks.syncMailboxForOpen).not.toHaveBeenCalled();
  });

  it("filters a stored thread that never was, locally", async () => {
    mocks.getThreadById.mockResolvedValue(unfiltered);
    mocks.filterStoredThread.mockResolvedValue(true);
    await expect(ensureThreadAvailable("a1", "t1")).resolves.toBe("ready");
    expect(mocks.filterStoredThread).toHaveBeenCalledWith("a1", "t1");
    expect(mocks.getGmailClient).not.toHaveBeenCalled();
  });

  it("still resolves ready when local filtering throws", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.getThreadById.mockResolvedValue(unfiltered);
    mocks.filterStoredThread.mockRejectedValue(new Error("boom"));
    await expect(ensureThreadAvailable("a1", "t1")).resolves.toBe("ready");
  });

  it("fetches just that Gmail thread through the normal storage pipeline when it is missing", async () => {
    mocks.getThreadById.mockResolvedValueOnce(undefined).mockResolvedValueOnce(visible);
    mocks.storeThreadBodies.mockResolvedValue(1);
    await expect(ensureThreadAvailable("a1", "t1")).resolves.toBe("ready");
    expect(mocks.storeThreadBodies).toHaveBeenCalledWith({ client: true }, "a1", ["t1"]);
  });

  it("filters a fetched thread that is stored but not yet visible", async () => {
    mocks.getThreadById.mockResolvedValueOnce(undefined).mockResolvedValueOnce(unfiltered);
    mocks.storeThreadBodies.mockResolvedValue(1);
    await expect(ensureThreadAvailable("a1", "t1")).resolves.toBe("ready");
    expect(mocks.filterStoredThread).toHaveBeenCalledWith("a1", "t1");
  });

  it("reports gone when Gmail no longer has the thread", async () => {
    mocks.getThreadById.mockResolvedValue(undefined);
    mocks.storeThreadBodies.mockResolvedValue(0);
    await expect(ensureThreadAvailable("a1", "t1")).resolves.toBe("gone");
  });

  it("propagates fetch failures so the caller can offer a retry", async () => {
    mocks.getThreadById.mockResolvedValue(undefined);
    mocks.storeThreadBodies.mockRejectedValue(new Error("offline"));
    await expect(ensureThreadAvailable("a1", "t1")).rejects.toThrow("offline");
  });

  it("runs a sync cycle for non-Gmail accounts and then looks again", async () => {
    mocks.getAccount.mockResolvedValue({ id: "a1", provider: "imap" });
    mocks.getThreadById.mockResolvedValueOnce(undefined).mockResolvedValueOnce(visible);
    mocks.syncMailboxForOpen.mockResolvedValue(undefined);
    await expect(ensureThreadAvailable("a1", "t1")).resolves.toBe("ready");
    expect(mocks.syncMailboxForOpen).toHaveBeenCalledWith("a1");
    expect(mocks.storeThreadBodies).not.toHaveBeenCalled();
  });

  it("reports gone when a sync cycle still doesn't produce the thread", async () => {
    mocks.getAccount.mockResolvedValue({ id: "a1", provider: "imap" });
    mocks.getThreadById.mockResolvedValue(undefined);
    mocks.syncMailboxForOpen.mockResolvedValue(undefined);
    await expect(ensureThreadAvailable("a1", "t1")).resolves.toBe("gone");
  });

  it("fails when the account no longer exists", async () => {
    mocks.getThreadById.mockResolvedValue(undefined);
    mocks.getAccount.mockResolvedValue(null);
    await expect(ensureThreadAvailable("a1", "t1")).rejects.toThrow(/no longer set up/);
  });
});
