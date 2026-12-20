import { describe, it, expect, vi, beforeEach } from "vitest";

const store = new Map<string, string>();
const mockDb = {
  select: vi.fn(async (_sql: string, params?: unknown[]) => {
    const key = String(params?.[0] ?? "");
    return store.has(key) ? [{ value: store.get(key)! }] : [];
  }),
  execute: vi.fn(async (_sql: string, params?: unknown[]) => {
    const key = String(params?.[0] ?? "");
    const value = String(params?.[1] ?? "");
    store.set(key, value);
  }),
};

vi.mock("./connection", () => ({
  getDb: vi.fn(async () => mockDb),
}));

import { addSettingChangeListener, setSetting } from "./settings";

describe("settings DB helpers", () => {
  beforeEach(() => {
    store.clear();
    vi.clearAllMocks();
  });

  it("notifies listeners only when a setting value actually changes", async () => {
    const listener = vi.fn();
    const unsub = addSettingChangeListener(listener);
    try {
      await setSetting("undo_send_delay_seconds", "5");
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenLastCalledWith({ key: "undo_send_delay_seconds", value: "5" });
      expect(mockDb.execute).toHaveBeenCalledTimes(1);

      // Writing the exact same value again is a no-op and must not notify listeners
      await setSetting("undo_send_delay_seconds", "5");
      expect(listener).toHaveBeenCalledTimes(1);
      expect(mockDb.execute).toHaveBeenCalledTimes(1);

      // Writing a new value updates DB and notifies listeners
      await setSetting("undo_send_delay_seconds", "10");
      expect(listener).toHaveBeenCalledTimes(2);
      expect(listener).toHaveBeenLastCalledWith({ key: "undo_send_delay_seconds", value: "10" });
      expect(mockDb.execute).toHaveBeenCalledTimes(2);
    } finally {
      unsub();
    }
  });

  it("respects skipNotify when writing a new or changed value", async () => {
    const listener = vi.fn();
    const unsub = addSettingChangeListener(listener);
    try {
      await setSetting("pgp_fingerprint", "abc123", { skipNotify: true });
      expect(listener).not.toHaveBeenCalled();
      expect(store.get("pgp_fingerprint")).toBe("abc123");
    } finally {
      unsub();
    }
  });
});
