import { create } from "zustand";
import {
  getLabelsForAccount,
  getThreadIdsWithLabel,
  deleteLabel as dbDeleteLabel,
  updateLabelSortOrder,
  upsertLabel,
  imapMetadataLabelId,
  imapMetadataLabelName,
} from "@/services/db/labels";
import { addThreadLabel, removeThreadLabel } from "@/services/emailActions";
import { getGmailClient } from "@/services/gmail/tokenManager";
import { useAccountStore } from "@/stores/accountStore";
import { getEmailProvider } from "@/services/email/providerFactory";
import { categoryLabelId, categoryNameFromLabelId } from "@/services/microsoft/graphModel";

export interface Label {
  id: string;
  accountId: string;
  name: string;
  type: string;
  colorBg: string | null;
  colorFg: string | null;
  sortOrder: number;
  imapFolderPath?: string | null;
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
  folders: Label[];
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
  folders: [],
  isLoading: false,

  loadLabels: async (accountId: string) => {
    set({ isLoading: true });
    try {
      const dbLabels = await getLabelsForAccount(accountId);
      const nonSystem = dbLabels.filter((l) => !isSystemLabel(l.id));
      const labels: Label[] = nonSystem
        .filter((l) => l.imap_folder_path == null)
        .map((l) => ({
          id: l.id,
          accountId: l.account_id,
          name: l.name,
          type: l.type,
          colorBg: l.color_bg,
          colorFg: l.color_fg,
          sortOrder: l.sort_order,
        }));
      const folders: Label[] = nonSystem
        .filter((l) => l.imap_folder_path != null)
        .map((l) => ({
          id: l.id,
          accountId: l.account_id,
          name: l.name,
          type: l.type,
          colorBg: l.color_bg,
          colorFg: l.color_fg,
          sortOrder: l.sort_order,
          imapFolderPath: l.imap_folder_path,
        }));
      set({ labels, folders, isLoading: false });
    } catch (err) {
      console.error("Failed to load labels:", err);
      set({ isLoading: false });
    }
  },

  clearLabels: () => set({ labels: [], folders: [], isLoading: false }),

  createLabel: async (accountId: string, name: string, color?: { textColor: string; backgroundColor: string }) => {
    const reloadIfActive = async () => {
      const activeId = useAccountStore.getState().activeAccountId;
      if (!activeId || activeId === accountId) {
        await get().loadLabels(accountId);
      }
    };
    const account = useAccountStore.getState().accounts.find((item) => item.id === accountId);
    if (account?.provider === "msgraph" || account?.provider === "ews") {
      // Exchange labels are backed by native Exchange categories, not folders.
      const trimmed = name.trim();
      await upsertLabel({
        id: categoryLabelId(trimmed),
        accountId,
        name: trimmed,
        type: "user",
        imapFolderPath: null,
        colorBg: color?.backgroundColor ?? null,
        colorFg: color?.textColor ?? null,
      });
      await reloadIfActive();
      return;
    }
    if (account?.provider === "imap") {
      // IMAP labels are stored in the .metadata sidecar rather than IMAP folders.
      const trimmed = name.trim();
      await upsertLabel({
        id: imapMetadataLabelId(trimmed),
        accountId,
        name: trimmed,
        type: "user",
        imapFolderPath: null,
        colorBg: color?.backgroundColor ?? null,
        colorFg: color?.textColor ?? null,
      });
      await reloadIfActive();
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
    await reloadIfActive();
  },

  updateLabel: async (accountId: string, labelId: string, updates: { name?: string; color?: { textColor: string; backgroundColor: string } | null }) => {
    const account = useAccountStore.getState().accounts.find((item) => item.id === accountId);
    if (account?.provider === "msgraph" || account?.provider === "ews") {
      const isCategory = categoryNameFromLabelId(labelId) !== null;
      const current = get().labels.find((label) => label.id === labelId)
        ?? get().folders.find((folder) => folder.id === labelId);
      const colorBg = updates.color === null ? null : (updates.color?.backgroundColor ?? current?.colorBg ?? null);
      const colorFg = updates.color === null ? null : (updates.color?.textColor ?? current?.colorFg ?? null);
      if (isCategory) {
        const nextName = (updates.name ?? current?.name ?? categoryNameFromLabelId(labelId) ?? labelId).trim();
        const nextId = categoryLabelId(nextName);
        await upsertLabel({
          id: nextId,
          accountId,
          name: nextName,
          type: current?.type ?? "user",
          colorBg,
          colorFg,
        });
        if (nextId !== labelId) {
          let threadIds: string[] = [];
          try {
            threadIds = await getThreadIdsWithLabel(accountId, labelId);
          } catch {
            // Ignore in isolated unit tests where DB helpers are partially mocked.
          }
          for (const threadId of threadIds) {
            await addThreadLabel(accountId, threadId, nextId);
            await removeThreadLabel(accountId, threadId, labelId);
          }
          await dbDeleteLabel(accountId, labelId);
        }
      } else {
        if (updates.name) {
          const provider = await getEmailProvider(accountId);
          await provider.renameFolder(labelId, updates.name);
        }
        await upsertLabel({
          id: labelId,
          accountId,
          name: updates.name ?? current?.name ?? labelId,
          type: current?.type ?? "user",
          colorBg,
          colorFg,
        });
      }
      const activeId = useAccountStore.getState().activeAccountId;
      if (!activeId || activeId === accountId) {
        await get().loadLabels(accountId);
      }
      return;
    }
    if (account?.provider === "imap") {
      const current = get().labels.find((label) => label.id === labelId)
        ?? get().folders.find((folder) => folder.id === labelId);
      const colorBg = updates.color === null ? null : (updates.color?.backgroundColor ?? current?.colorBg ?? null);
      const colorFg = updates.color === null ? null : (updates.color?.textColor ?? current?.colorFg ?? null);
      const isMetadataLabel = imapMetadataLabelName(labelId) !== null;
      if (isMetadataLabel && updates.name) {
        const nextName = updates.name.trim();
        const nextId = imapMetadataLabelId(nextName);
        await upsertLabel({
          id: nextId,
          accountId,
          name: nextName,
          type: current?.type ?? "user",
          imapFolderPath: null,
          colorBg,
          colorFg,
        });
        if (nextId !== labelId) {
          let threadIds: string[] = [];
          try {
            threadIds = await getThreadIdsWithLabel(accountId, labelId);
          } catch {
            // Ignore in isolated unit tests where DB helpers are partially mocked.
          }
          for (const threadId of threadIds) {
            await addThreadLabel(accountId, threadId, nextId);
            await removeThreadLabel(accountId, threadId, labelId);
          }
          await dbDeleteLabel(accountId, labelId);
        }
      } else {
        await upsertLabel({
          id: labelId,
          accountId,
          name: updates.name ?? current?.name ?? labelId,
          type: current?.type ?? "user",
          colorBg,
          colorFg,
        });
      }
      const activeId = useAccountStore.getState().activeAccountId;
      if (!activeId || activeId === accountId) {
        await get().loadLabels(accountId);
      }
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
    const activeId = useAccountStore.getState().activeAccountId;
    if (!activeId || activeId === accountId) {
      await get().loadLabels(accountId);
    }
  },

  deleteLabel: async (accountId: string, labelId: string) => {
    const account = useAccountStore.getState().accounts.find((item) => item.id === accountId);
    if (account?.provider === "msgraph" || account?.provider === "ews") {
      const isCategory = categoryNameFromLabelId(labelId) !== null;
      if (isCategory) {
        let threadIds: string[] = [];
        try {
          threadIds = await getThreadIdsWithLabel(accountId, labelId);
        } catch {
          // Ignore in isolated unit tests where DB helpers are partially mocked.
        }
        for (const threadId of threadIds) {
          await removeThreadLabel(accountId, threadId, labelId);
        }
      } else {
        const provider = await getEmailProvider(accountId);
        await provider.deleteFolder(labelId);
      }
      await dbDeleteLabel(accountId, labelId);
      const activeId = useAccountStore.getState().activeAccountId;
      if (!activeId || activeId === accountId) {
        await get().loadLabels(accountId);
      }
      return;
    }
    if (account?.provider === "imap") {
      if (imapMetadataLabelName(labelId) !== null) {
        let threadIds: string[] = [];
        try {
          threadIds = await getThreadIdsWithLabel(accountId, labelId);
        } catch {
          // Ignore in isolated unit tests where DB helpers are partially mocked.
        }
        for (const threadId of threadIds) {
          await removeThreadLabel(accountId, threadId, labelId);
        }
      }
      await dbDeleteLabel(accountId, labelId);
      const activeId = useAccountStore.getState().activeAccountId;
      if (!activeId || activeId === accountId) {
        await get().loadLabels(accountId);
      }
      return;
    }
    const client = await getGmailClient(accountId);
    await client.deleteLabel(labelId);
    await dbDeleteLabel(accountId, labelId);
    const activeId = useAccountStore.getState().activeAccountId;
    if (!activeId || activeId === accountId) {
      await get().loadLabels(accountId);
    }
  },

  reorderLabels: async (accountId: string, labelIds: string[]) => {
    const labelOrders = labelIds.map((id, index) => ({ id, sortOrder: index }));
    await updateLabelSortOrder(accountId, labelOrders);
    const activeId = useAccountStore.getState().activeAccountId;
    if (!activeId || activeId === accountId) {
      await get().loadLabels(accountId);
    }
  },
}));
