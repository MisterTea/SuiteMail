import { create } from "zustand";
import { getLabelsForAccount, deleteLabel as dbDeleteLabel, updateLabelSortOrder } from "@/services/db/labels";
import { upsertLabel } from "@/services/db/labels";
import { getGmailClient } from "@/services/gmail/tokenManager";
import { useAccountStore } from "@/stores/accountStore";
import { getEmailProvider } from "@/services/email/providerFactory";

export interface Label {
  id: string;
  accountId: string;
  name: string;
  type: string;
  colorBg: string | null;
  colorFg: string | null;
  sortOrder: number;
}

// System labels that are already shown as nav items in the sidebar
const SYSTEM_LABEL_IDS = new Set([
  "INBOX",
  "SENT",
  "DRAFT",
  "TRASH",
  "SPAM",
  "STARRED",
  "UNREAD",
  "IMPORTANT",
  "SNOOZED",
  "CHAT",
  "FOCUSED",
]);

const CATEGORY_PREFIX = "CATEGORY_";

export function isSystemLabel(id: string): boolean {
  return SYSTEM_LABEL_IDS.has(id) || id.startsWith(CATEGORY_PREFIX);
}

interface LabelState {
  labels: Label[];
  isLoading: boolean;
  loadLabels: (accountId: string) => Promise<void>;
  clearLabels: () => void;
  createLabel: (accountId: string, name: string, color?: { textColor: string; backgroundColor: string }) => Promise<void>;
  updateLabel: (accountId: string, labelId: string, updates: { name?: string; color?: { textColor: string; backgroundColor: string } | null }) => Promise<void>;
  deleteLabel: (accountId: string, labelId: string) => Promise<void>;
  reorderLabels: (accountId: string, labelIds: string[]) => Promise<void>;
}

export const useLabelStore = create<LabelState>((set, get) => ({
  labels: [],
  isLoading: false,

  loadLabels: async (accountId: string) => {
    set({ isLoading: true });
    try {
      const dbLabels = await getLabelsForAccount(accountId);
      const labels: Label[] = dbLabels
        .filter((l) => !isSystemLabel(l.id))
        .map((l) => ({
          id: l.id,
          accountId: l.account_id,
          name: l.name,
          type: l.type,
          colorBg: l.color_bg,
          colorFg: l.color_fg,
          sortOrder: l.sort_order,
        }));
      set({ labels, isLoading: false });
    } catch (err) {
      console.error("Failed to load labels:", err);
      set({ isLoading: false });
    }
  },

  clearLabels: () => set({ labels: [], isLoading: false }),

  createLabel: async (accountId: string, name: string, color?: { textColor: string; backgroundColor: string }) => {
    const account = useAccountStore.getState().accounts.find((item) => item.id === accountId);
    if (account?.provider === "msgraph" || account?.provider === "ews") {
      const provider = await getEmailProvider(accountId);
      const folder = await provider.createFolder(name);
      await upsertLabel({
        id: folder.path,
        accountId,
        name: folder.name,
        type: "user",
        imapFolderPath: folder.path,
        colorBg: color?.backgroundColor ?? null,
        colorFg: color?.textColor ?? null,
      });
      await get().loadLabels(accountId);
      return;
    }
    const client = await getGmailClient(accountId);
    const gmailLabel = await client.createLabel(name, color);
    await upsertLabel({
      id: gmailLabel.id,
      accountId,
      name: gmailLabel.name,
      type: gmailLabel.type ?? "user",
      colorBg: gmailLabel.color?.backgroundColor ?? null,
      colorFg: gmailLabel.color?.textColor ?? null,
    });
    await get().loadLabels(accountId);
  },

  updateLabel: async (accountId: string, labelId: string, updates: { name?: string; color?: { textColor: string; backgroundColor: string } | null }) => {
    const account = useAccountStore.getState().accounts.find((item) => item.id === accountId);
    if (account?.provider === "msgraph" || account?.provider === "ews") {
      if (updates.name) {
        const provider = await getEmailProvider(accountId);
        await provider.renameFolder(labelId, updates.name);
      }
      const current = get().labels.find((label) => label.id === labelId);
      await upsertLabel({
        id: labelId,
        accountId,
        name: updates.name ?? current?.name ?? labelId,
        type: current?.type ?? "user",
        colorBg: updates.color === null ? null : (updates.color?.backgroundColor ?? current?.colorBg ?? null),
        colorFg: updates.color === null ? null : (updates.color?.textColor ?? current?.colorFg ?? null),
      });
      await get().loadLabels(accountId);
      return;
    }
    const current = get().labels.find((label) => label.id === labelId);
    const client = await getGmailClient(accountId);
    const gmailLabel = await client.updateLabel(labelId, updates);
    await upsertLabel({
      id: gmailLabel.id,
      accountId,
      name: gmailLabel.name,
      type: gmailLabel.type ?? current?.type ?? "user",
      colorBg: gmailLabel.color?.backgroundColor ?? null,
      colorFg: gmailLabel.color?.textColor ?? null,
    });
    await get().loadLabels(accountId);
  },

  deleteLabel: async (accountId: string, labelId: string) => {
    const account = useAccountStore.getState().accounts.find((item) => item.id === accountId);
    if (account?.provider === "msgraph" || account?.provider === "ews") {
      const provider = await getEmailProvider(accountId);
      await provider.deleteFolder(labelId);
      await dbDeleteLabel(accountId, labelId);
      await get().loadLabels(accountId);
      return;
    }
    const client = await getGmailClient(accountId);
    await client.deleteLabel(labelId);
    await dbDeleteLabel(accountId, labelId);
    await get().loadLabels(accountId);
  },

  reorderLabels: async (accountId: string, labelIds: string[]) => {
    const labelOrders = labelIds.map((id, index) => ({ id, sortOrder: index }));
    await updateLabelSortOrder(accountId, labelOrders);
    await get().loadLabels(accountId);
  },
}));
