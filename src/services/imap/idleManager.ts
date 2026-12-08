import { platformInvoke } from "@/platform";
import type { DbAccount } from "../db/accounts";
import { getAccount } from "../db/accounts";
import { requestMailboxSync } from "../gmail/syncManager";
import { ensureFreshToken } from "../oauth/oauthTokenManager";
import { buildImapConfig } from "./imapConfigBuilder";

interface IdleSession {
  stop: () => void;
}

interface IdleStatus {
  revision: number;
  state: "connecting" | "watching" | "unsupported" | "disconnected" | "stopped";
}

const activeSessions = new Map<string, IdleSession>();

export function startAccountIdle(account: Pick<DbAccount, "id">): IdleSession {
  stopAccountIdle(account.id);
  let id: string | undefined;
  let stopped = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = 1_000;

  const stopNative = (watcher: string) =>
    platformInvoke("imap_idle_stop", { id: watcher }).catch(() => undefined);

  const run = async () => {
    try {
      const latest = await getAccount(account.id);
      if (stopped || !latest?.is_active || latest.provider !== "imap") return;
      const token = latest.auth_method === "oauth2" ? await ensureFreshToken(latest) : undefined;
      if (stopped) return;
      const watcher = crypto.randomUUID();
      id = watcher;
      try {
        await platformInvoke("imap_idle_start", { id: watcher, config: buildImapConfig(latest, token) });
        let revision = 0;
        while (!stopped) {
          const status = await platformInvoke<IdleStatus>("imap_idle_next", { id: watcher, revision });
          if (stopped || status.state === "unsupported") return;
          if (status.state === "disconnected" || status.state === "stopped") break;
          if (status.revision !== revision) {
            retryDelay = 1_000;
            requestMailboxSync(account.id);
            revision = status.revision;
          }
        }
      } finally {
        await stopNative(watcher);
        id = undefined;
      }
    } catch {
      // Regular polling remains available during connection or authentication failures.
    }
    if (!stopped) {
      retryTimer = setTimeout(() => void run(), retryDelay);
      retryDelay = Math.min(retryDelay * 2, 60_000);
    }
  };

  const session = {
    stop() {
      stopped = true;
      clearTimeout(retryTimer);
      if (id) void stopNative(id);
      activeSessions.delete(account.id);
    },
  };
  activeSessions.set(account.id, session);
  void run();
  return session;
}

export function stopAccountIdle(accountId: string): void {
  activeSessions.get(accountId)?.stop();
}

export function restartAccountIdle(accountId: string): void {
  if (activeSessions.has(accountId)) startAccountIdle({ id: accountId });
}

export function startAllIdle(accounts: DbAccount[]): void {
  const eligible = accounts.filter((account) => account.is_active && account.provider === "imap");
  const ids = new Set(eligible.map((account) => account.id));
  for (const accountId of activeSessions.keys()) {
    if (!ids.has(accountId)) stopAccountIdle(accountId);
  }
  for (const account of eligible) {
    if (!activeSessions.has(account.id)) startAccountIdle(account);
  }
}

export function stopAllIdle(): void {
  for (const session of activeSessions.values()) session.stop();
}
