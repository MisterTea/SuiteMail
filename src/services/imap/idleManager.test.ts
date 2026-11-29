import { afterEach, describe, expect, it, vi } from "vitest";
import { startAllIdle, stopAllIdle, stopAccountIdle } from "./idleManager";
import type { DbAccount } from "../db/accounts";
import { getAccount } from "../db/accounts";
import { platformInvoke } from "@/platform";
import { requestMailboxSync } from "../gmail/syncManager";

vi.mock("@/platform", () => ({ platformInvoke: vi.fn() }));
vi.mock("../db/accounts", () => ({ getAccount: vi.fn() }));
vi.mock("../gmail/syncManager", () => ({ requestMailboxSync: vi.fn() }));
vi.mock("../oauth/oauthTokenManager", () => ({ ensureFreshToken: vi.fn() }));

const account = {
  id: "imap-account",
  provider: "imap",
  is_active: 1,
  imap_host: "imap.example.test",
  imap_password: "test-only",
  email: "person@example.test",
} as DbAccount;

afterEach(() => {
  stopAllIdle();
  vi.resetAllMocks();
});

describe("IMAP IDLE lifecycle", () => {
  it("delivers mailbox changes and ignores an event after an account is removed", async () => {
    vi.mocked(getAccount).mockResolvedValue(account);
    let finishWait: (status: unknown) => void = () => {};
    vi.mocked(platformInvoke)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ revision: 1, state: "watching" })
      .mockImplementationOnce(() => new Promise((resolve) => { finishWait = resolve; }))
      .mockResolvedValue(null);

    startAllIdle([account, { ...account, id: "gmail", provider: "gmail_api" }]);
    await vi.waitFor(() => expect(platformInvoke).toHaveBeenCalledTimes(3));
    expect(requestMailboxSync).toHaveBeenCalledExactlyOnceWith(account.id);
    expect(getAccount).toHaveBeenCalledExactlyOnceWith(account.id);

    stopAccountIdle(account.id);
    finishWait({ revision: 2, state: "watching" });
    await vi.waitFor(() => expect(platformInvoke).toHaveBeenCalledWith("imap_idle_stop", expect.objectContaining({ id: expect.any(String) })));
    expect(requestMailboxSync).toHaveBeenCalledTimes(1);
  });

  it("leaves unsupported accounts on polling", async () => {
    vi.mocked(getAccount).mockResolvedValue(account);
    vi.mocked(platformInvoke).mockResolvedValueOnce(null).mockResolvedValueOnce({ revision: 1, state: "unsupported" })
      .mockResolvedValue(null);
    startAllIdle([account]);
    await vi.waitFor(() => expect(platformInvoke).toHaveBeenCalledTimes(3));
    expect(requestMailboxSync).not.toHaveBeenCalled();
  });
});
