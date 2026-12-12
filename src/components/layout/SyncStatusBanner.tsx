import { useState } from "react";
import { RefreshCw } from "lucide-react";
import { useAccountStore, type Account } from "@/stores/accountStore";
import { useUIStore, type AccountSyncProgress } from "@/stores/uiStore";
import { LARGE_SYNC_PROGRESS_THRESHOLD } from "@/services/gmail/sync";
import { SyncLogPopover } from "./SyncLogPopover";

function supportsMessageProgress(provider: Account["provider"]): boolean {
  return provider === "ews"
    || provider === "msgraph"
    || provider === "imap"
    || provider === "gmail"
    || provider === "gmail_api";
}

function hasVisibleMessageProgress(account: Account, progress: AccountSyncProgress | null | undefined): boolean {
  if (!progress || progress.phase !== "messages") return false;
  if (account.isActive && account.initialSyncPending) return false;
  if (!supportsMessageProgress(account.provider)) return false;
  return progress.total >= LARGE_SYNC_PROGRESS_THRESHOLD || progress.current > 0;
}

export function SyncStatusBanner({ hidden = false }: { hidden?: boolean }) {
  const accounts = useAccountStore((s) => s.accounts);
  const activeAccountId = useAccountStore((s) => s.activeAccountId);
  const accountSyncProgress = useUIStore((s) => s.accountSyncProgress);
  const [syncLogOpen, setSyncLogOpen] = useState(false);

  let syncingAccount: Account | undefined;
  let syncProgress: AccountSyncProgress | undefined;

  if (!hidden) {
    // Prefer the currently viewed mailbox if it has active message progress;
    // otherwise show whichever mailbox is currently syncing.
    const activeAccount = activeAccountId ? accounts.find((a) => a.id === activeAccountId) : undefined;
    const activeProgress = activeAccount ? accountSyncProgress[activeAccount.id] : undefined;
    if (activeAccount && activeProgress && hasVisibleMessageProgress(activeAccount, activeProgress)) {
      syncingAccount = activeAccount;
      syncProgress = activeProgress;
    } else {
      for (const acc of accounts) {
        const progress = accountSyncProgress[acc.id];
        if (progress && hasVisibleMessageProgress(acc, progress)) {
          syncingAccount = acc;
          syncProgress = progress;
          break;
        }
      }
    }
  }

  const hasLargeKnownSync = Boolean(
    syncingAccount && syncProgress && syncProgress.total >= LARGE_SYNC_PROGRESS_THRESHOLD,
  );
  const syncedMessageCount = syncingAccount && syncProgress ? syncProgress.current : 0;
  const largeSyncPercent = hasLargeKnownSync && syncProgress
    ? Math.min(100, Math.floor((syncProgress.current / syncProgress.total) * 100))
    : undefined;
  const showSyncProgressBar = hasLargeKnownSync
    || (syncedMessageCount >= LARGE_SYNC_PROGRESS_THRESHOLD && (syncProgress?.total ?? 0) === 0);
  const mailboxLabel = syncingAccount?.email || syncingAccount?.displayName || "";

  return (
    <>
      <div role="status">
        {syncingAccount && syncProgress && (hasLargeKnownSync || syncedMessageCount > 0) && (
          <div className="mt-1 space-y-1 max-w-[320px]">
            <button
              type="button"
              onClick={() => setSyncLogOpen(true)}
              className="flex items-center gap-1.5 text-xs font-medium text-text-secondary hover:text-text-primary underline-offset-2 hover:underline cursor-pointer text-left tabular-nums max-w-full"
              title="View sync activity log"
            >
              <RefreshCw size={12} aria-hidden="true" className="shrink-0 text-accent motion-safe:animate-spin" />
              <span className="truncate">
                {hasLargeKnownSync
                  ? `${mailboxLabel} ${syncProgress.current.toLocaleString()} of ${syncProgress.total.toLocaleString()} messages (${largeSyncPercent}%)`
                  : `${mailboxLabel} ${syncedMessageCount.toLocaleString()} ${syncedMessageCount === 1 ? "message" : "messages"} synced`}
              </span>
            </button>
            {showSyncProgressBar && (
              <div
                role="progressbar"
                aria-label="Syncing mail"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={largeSyncPercent}
                aria-valuetext={hasLargeKnownSync
                  ? `${syncProgress.current.toLocaleString()} of ${syncProgress.total.toLocaleString()} messages`
                  : undefined}
                className="h-1.5 w-full overflow-hidden rounded-full bg-accent/15"
              >
                <div
                  className={`h-full rounded-full bg-accent ${largeSyncPercent === undefined
                    ? "motion-safe:animate-pulse [.reduce-motion_&]:animate-none"
                    : "motion-safe:transition-[width] [.reduce-motion_&]:transition-none"}`}
                  style={{ width: largeSyncPercent === undefined ? "35%" : `${largeSyncPercent}%` }}
                />
              </div>
            )}
          </div>
        )}
      </div>
      {syncLogOpen ? <SyncLogPopover onClose={() => setSyncLogOpen(false)} /> : null}
    </>
  );
}
