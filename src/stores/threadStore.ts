import { create } from "zustand";
import { getActiveVisibleThreadIds } from "@/services/mailListCursor";

export interface Thread {
  id: string;
  accountId: string;
  subject: string | null;
  snippet: string | null;
  lastMessageAt: number;
  messageCount: number;
  isRead: boolean;
  isStarred: boolean;
  isPinned: boolean;
  isMuted: boolean;
  hasAttachments: boolean;
  labelIds: string[];
  fromName: string | null;
  fromAddress: string | null;
  toAddresses?: string | null;
  isFiltered?: boolean;
}

interface ThreadState {
  threads: Thread[];
  threadMap: Map<string, Thread>;
  selectedThreadId: string | null;
  selectedThreadIds: Set<string>;
  isLoading: boolean;
  searchQuery: string;
  searchThreadIds: Set<string> | null; // null = no active search
  setThreads: (threads: Thread[]) => void;
  selectThread: (id: string | null) => void;
  toggleThreadSelection: (id: string) => void;
  selectThreadRange: (id: string) => void;
  clearMultiSelect: () => void;
  pruneSelection: (visibleIds: readonly string[]) => void;
  selectAll: () => void;
  selectAllFromHere: () => void;
  setLoading: (loading: boolean) => void;
  updateThread: (id: string, updates: Partial<Thread>) => void;
  removeThread: (id: string) => void;
  removeThreads: (ids: string[]) => void;
  setSearch: (query: string, threadIds: Set<string> | null) => void;
  clearSearch: () => void;
}

function getSelectableThreadIds(
  state: Pick<ThreadState, "threads" | "searchThreadIds">,
): readonly string[] {
  const activeVisible = getActiveVisibleThreadIds();
  if (activeVisible !== null) {
    return activeVisible;
  }
  if (state.searchThreadIds !== null) {
    return state.threads.filter((t) => state.searchThreadIds!.has(t.id)).map((t) => t.id);
  }
  return state.threads.map((t) => t.id);
}

export const useThreadStore = create<ThreadState>((set, get) => ({
  threads: [],
  threadMap: new Map(),
  selectedThreadId: null,
  selectedThreadIds: new Set(),
  isLoading: false,
  searchQuery: "",
  searchThreadIds: null,

  setThreads: (threads) => set({ threads, threadMap: new Map(threads.map((t) => [t.id, t])) }),
  selectThread: (selectedThreadId) => set({ selectedThreadId, selectedThreadIds: new Set() }),
  toggleThreadSelection: (id) =>
    set((state) => {
      const next = new Set(state.selectedThreadIds);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return { selectedThreadIds: next };
    }),
  selectThreadRange: (id) => {
    const state = get();
    const visibleIds = getSelectableThreadIds(state);
    // Find the anchor: last selected thread or the currently viewed thread
    const anchor = state.selectedThreadId ?? [...state.selectedThreadIds].pop();
    if (!anchor) {
      set({ selectedThreadIds: new Set([id]) });
      return;
    }
    const anchorIdx = visibleIds.indexOf(anchor);
    const targetIdx = visibleIds.indexOf(id);
    if (anchorIdx === -1 || targetIdx === -1) return;
    const start = Math.min(anchorIdx, targetIdx);
    const end = Math.max(anchorIdx, targetIdx);
    const rangeIds = visibleIds.slice(start, end + 1);
    set((s) => ({
      selectedThreadIds: new Set([...s.selectedThreadIds, ...rangeIds]),
    }));
  },
  clearMultiSelect: () => set({ selectedThreadIds: new Set() }),
  pruneSelection: (visibleIds) =>
    set((state) => {
      if (state.selectedThreadIds.size === 0) return state;
      const allowed = new Set(visibleIds);
      let changed = false;
      const next = new Set<string>();
      for (const id of state.selectedThreadIds) {
        if (allowed.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? { selectedThreadIds: next } : state;
    }),
  selectAll: () => {
    const visibleIds = getSelectableThreadIds(get());
    set({ selectedThreadIds: new Set(visibleIds) });
  },
  selectAllFromHere: () => {
    const state = get();
    const visibleIds = getSelectableThreadIds(state);
    const idx = state.selectedThreadId ? visibleIds.indexOf(state.selectedThreadId) : -1;
    const startIdx = idx === -1 ? 0 : idx;
    const ids = visibleIds.slice(startIdx);
    set((s) => ({
      selectedThreadIds: new Set([...s.selectedThreadIds, ...ids]),
    }));
  },
  setLoading: (isLoading) => set({ isLoading }),
  updateThread: (id, updates) =>
    set((state) => {
      const threads = state.threads.map((t) =>
        t.id === id ? { ...t, ...updates } : t,
      );
      const threadMap = new Map(state.threadMap);
      const existing = threadMap.get(id);
      if (existing) threadMap.set(id, { ...existing, ...updates });
      return { threads, threadMap };
    }),
  removeThread: (id) =>
    set((state) => {
      const threadMap = new Map(state.threadMap);
      threadMap.delete(id);
      const next = new Set(state.selectedThreadIds);
      next.delete(id);
      return {
        threads: state.threads.filter((t) => t.id !== id),
        threadMap,
        selectedThreadId: state.selectedThreadId === id ? null : state.selectedThreadId,
        selectedThreadIds: next,
      };
    }),
  removeThreads: (ids) =>
    set((state) => {
      const idsSet = new Set(ids);
      const threadMap = new Map(state.threadMap);
      for (const id of ids) threadMap.delete(id);
      const next = new Set(state.selectedThreadIds);
      for (const id of ids) next.delete(id);
      return {
        threads: state.threads.filter((t) => !idsSet.has(t.id)),
        threadMap,
        selectedThreadId: state.selectedThreadId && idsSet.has(state.selectedThreadId) ? null : state.selectedThreadId,
        selectedThreadIds: next,
      };
    }),
  setSearch: (query, threadIds) =>
    set((state) => {
      if (threadIds === null || state.selectedThreadIds.size === 0) {
        return { searchQuery: query, searchThreadIds: threadIds };
      }
      const next = new Set<string>();
      for (const id of state.selectedThreadIds) {
        if (threadIds.has(id)) next.add(id);
      }
      return { searchQuery: query, searchThreadIds: threadIds, selectedThreadIds: next };
    }),
  clearSearch: () => set({ searchQuery: "", searchThreadIds: null }),
}));
