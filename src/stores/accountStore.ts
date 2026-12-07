import { create } from "zustand";
import { setSetting } from "../services/db/settings";

export interface Account {
  id: string;
  email: string;
  displayName: string | null;
  avatarUrl: string | null;
  isActive: boolean;
  provider?: string;
  initialSyncPending?: boolean;
}

/** True when at least one account can receive mail. Calendar-only CalDAV accounts do not count. */
export function hasMailAccount(accounts: Pick<Account, "provider">[]): boolean {
  return accounts.some((account) => account.provider !== "caldav");
}

interface AccountState {
  accounts: Account[];
  activeAccountId: string | null;
  setAccounts: (accounts: Account[], restoredId?: string | null) => void;
  setActiveAccount: (id: string) => void;
  addAccount: (account: Account) => void;
  removeAccount: (id: string) => void;
}

export const useAccountStore = create<AccountState>((set) => ({
  accounts: [],
  activeAccountId: null,

  setAccounts: (accounts, restoredId) => {
    const activeId = (restoredId && accounts.some((a) => a.id === restoredId))
      ? restoredId
      : accounts[0]?.id ?? null;
    set({ accounts, activeAccountId: activeId });
  },

  setActiveAccount: (activeAccountId) => {
    setSetting("active_account_id", activeAccountId).catch(() => {});
    set({ activeAccountId });
  },

  addAccount: (account) => {
    setSetting("active_account_id", account.id).catch(() => {});
    set((state) => ({
      accounts: state.accounts.some((existing) => existing.id === account.id)
        ? state.accounts.map((existing) => existing.id === account.id ? account : existing)
        : [...state.accounts, {
            ...account,
            initialSyncPending: account.isActive && account.provider !== "caldav" && account.provider !== "sandbox",
          }],
      activeAccountId: account.id,
    }));
  },

  removeAccount: (id) =>
    set((state) => {
      const accounts = state.accounts.filter((a) => a.id !== id);
      const nextActiveAccountId =
        state.activeAccountId === id
          ? (accounts.find((a) => a.provider !== "caldav")?.id ?? accounts[0]?.id ?? null)
          : state.activeAccountId;
      if (nextActiveAccountId !== state.activeAccountId) {
        setSetting("active_account_id", nextActiveAccountId ?? "").catch(() => {});
      }
      return {
        accounts,
        activeAccountId: nextActiveAccountId,
      };
    }),
}));
